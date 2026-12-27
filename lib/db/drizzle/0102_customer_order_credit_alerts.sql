-- New customer notifications only; no existing order or credit backfill.
CREATE TABLE customer_order_alert_jobs (
  id bigserial PRIMARY KEY,
  tenant_id integer NOT NULL,
  order_id integer NOT NULL,
  customer_id integer NOT NULL,
  kind text NOT NULL CHECK(kind IN ('placed','ready','pickup_reminder','pickup_sms')),
  ready_at timestamptz,
  due_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','processing','succeeded','skipped','failed','uncertain')),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 20),
  lease_until timestamptz,
  failure_class text,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id,order_id,kind),
  FOREIGN KEY(tenant_id,order_id) REFERENCES orders(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY(tenant_id,customer_id) REFERENCES users(tenant_id,id) ON DELETE CASCADE,
  CHECK (kind='placed' OR ready_at IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX customer_order_alert_due_idx ON customer_order_alert_jobs(due_at,id) WHERE state IN ('queued','processing');
--> statement-breakpoint
-- The existing ORDER_CREATED event is committed only after the real cash
-- placement or verified digital finalizer, not a prepared digital attempt.
CREATE FUNCTION enqueue_customer_placed_alert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target orders%ROWTYPE; inserted_id bigint; notified integer;
BEGIN
  IF NEW.event_type <> 'ORDER_CREATED' THEN RETURN NEW; END IF;
  SELECT * INTO target FROM orders WHERE tenant_id=NEW.tenant_id AND id=NEW.order_id;
  IF NOT FOUND OR target.created_at < now()-interval '5 minutes' OR target.purged_at IS NOT NULL
    OR target.status NOT IN ('pending','submitted','confirmed')
    OR NOT COALESCE((target.payment_status='paid' OR (target.payment_status='unpaid' AND
      coalesce(target.selected_payment_method,target.payment_method) IN ('cash','customer_credit+cash'))),false) THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id=target.customer_id AND u.tenant_id=target.tenant_id
    AND u.role IN ('user','customer','normal_user') AND u.status='approved' AND u.is_active=true
    AND u.clerk_id NOT LIKE 'pending%') THEN RETURN NEW; END IF;
  INSERT INTO customer_order_alert_jobs(tenant_id,order_id,customer_id,kind,due_at,expires_at,state,completed_at)
    VALUES(target.tenant_id,target.id,target.customer_id,'placed',now(),now(),'skipped',now())
    ON CONFLICT DO NOTHING RETURNING id INTO inserted_id;
  IF inserted_id IS NULL THEN RETURN NEW; END IF;
  INSERT INTO notifications(user_id,type,title,message,resource_output,resource_id)
    SELECT u.id,'order_status','Order #'||target.id||' placed','Your order has been placed. Open your order for the latest status.','order',target.id
    FROM users u WHERE u.id=target.customer_id AND u.tenant_id=target.tenant_id
    AND u.notification_preferences->>'inAppAlerts' IS DISTINCT FROM 'false';
  GET DIAGNOSTICS notified=ROW_COUNT;
  IF notified=1 THEN UPDATE customer_order_alert_jobs SET state='succeeded' WHERE id=inserted_id; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER customer_order_placed_alert AFTER INSERT ON order_notification_events
FOR EACH ROW EXECUTE FUNCTION enqueue_customer_placed_alert();
--> statement-breakpoint
-- An actual open, wholly local pickup-ready parent, not a delivery leg or
-- partial/mixed group. Legacy orders without groups remain eligible.
CREATE FUNCTION customer_order_is_pickup_ready(o orders) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT coalesce((o.delivery_method='pickup' OR (o.delivery_method IS NULL AND EXISTS(
    SELECT 1 FROM digital_checkout_attempts d WHERE d.tenant_id=o.tenant_id AND d.customer_id=o.customer_id
      AND d.finalized_order_id=o.id AND d.state='finalized' AND d.checkout_snapshot->>'pickupAlertProvenance'='verified_pickup'
  ))) AND o.status='ready' AND o.fulfillment_status='ready'
    AND o.ready_at IS NOT NULL AND o.purged_at IS NULL AND o.completed_at IS NULL
    AND o.cancelled_at IS NULL AND o.voided_at IS NULL AND o.archived_at IS NULL
    AND o.handoff_completed_at IS NULL
    AND (o.payment_status='paid' OR (o.payment_status='unpaid' AND
      coalesce(o.selected_payment_method,o.payment_method) IN ('cash','customer_credit+cash')))
    AND NOT EXISTS (SELECT 1 FROM order_fulfillment_groups g WHERE g.tenant_id=o.tenant_id AND g.order_id=o.id
      AND (g.provider NOT IN ('alavont','lucifer_direct') OR g.method<>'pickup'
        OR g.status NOT IN ('submitted','in_progress','preparing','ready','completed')))
    AND (
      -- Legacy parent-level CSR/supervisor readiness leaves its single
      -- local pickup group at submitted/preparing; the explicit parent
      -- ready state is authoritative for that one group.
      NOT EXISTS (SELECT 1 FROM order_fulfillment_groups g WHERE g.tenant_id=o.tenant_id AND g.order_id=o.id)
      OR ((SELECT count(*) FROM order_fulfillment_groups g WHERE g.tenant_id=o.tenant_id AND g.order_id=o.id)=1
        AND EXISTS (SELECT 1 FROM order_fulfillment_groups g WHERE g.tenant_id=o.tenant_id AND g.order_id=o.id AND g.status<>'completed'))
      -- A multi-group order must genuinely finish all pickup groups.
      OR (NOT EXISTS (SELECT 1 FROM order_fulfillment_groups g WHERE g.tenant_id=o.tenant_id AND g.order_id=o.id AND g.status NOT IN ('ready','completed'))
        AND EXISTS (SELECT 1 FROM order_fulfillment_groups g WHERE g.tenant_id=o.tenant_id AND g.order_id=o.id AND g.status='ready'))
    ),false)
$$;
--> statement-breakpoint
-- Preserve the first real ready timestamp even if two staff readiness
-- updates race, or a supervisor repeats the mark-ready action.
CREATE FUNCTION preserve_customer_ready_timestamp() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status='ready' AND OLD.fulfillment_status='ready' AND OLD.ready_at IS NOT NULL
    AND NEW.status='ready' AND NEW.fulfillment_status='ready' THEN
    NEW.ready_at=OLD.ready_at;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER customer_order_preserve_ready BEFORE UPDATE OF status,fulfillment_status,ready_at ON orders
FOR EACH ROW EXECUTE FUNCTION preserve_customer_ready_timestamp();
--> statement-breakpoint
CREATE FUNCTION enqueue_customer_ready_alert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE inserted_id bigint; notified integer;
BEGIN
  IF NOT customer_order_is_pickup_ready(NEW)
    OR (OLD.status='ready' AND OLD.fulfillment_status='ready' AND OLD.ready_at IS NOT NULL)
    OR NEW.ready_at < now()-interval '5 minutes' OR NEW.ready_at > now()+interval '1 minute'
    OR NOT EXISTS (SELECT 1 FROM customer_order_alert_jobs j WHERE j.tenant_id=NEW.tenant_id AND j.order_id=NEW.id
       AND j.customer_id=NEW.customer_id AND j.kind='placed')
    OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id=NEW.customer_id AND u.tenant_id=NEW.tenant_id
      AND u.role IN ('user','customer','normal_user') AND u.status='approved' AND u.is_active=true AND u.clerk_id NOT LIKE 'pending%') THEN
    RETURN NEW;
  END IF;
  INSERT INTO customer_order_alert_jobs(tenant_id,order_id,customer_id,kind,ready_at,due_at,expires_at,state,completed_at)
    VALUES(NEW.tenant_id,NEW.id,NEW.customer_id,'ready',NEW.ready_at,NEW.ready_at,NEW.ready_at,'skipped',now())
    ON CONFLICT DO NOTHING RETURNING id INTO inserted_id;
  IF inserted_id IS NULL THEN RETURN NEW; END IF;
  INSERT INTO notifications(user_id,type,title,message,resource_output,resource_id)
    SELECT u.id,'order_status','Order #'||NEW.id||' is ready for pickup','Your order is ready. Open your order and follow the pickup instructions.','order',NEW.id
    FROM users u WHERE u.id=NEW.customer_id AND u.tenant_id=NEW.tenant_id
    AND u.notification_preferences->>'inAppAlerts' IS DISTINCT FROM 'false';
  GET DIAGNOSTICS notified=ROW_COUNT;
  IF notified=1 THEN UPDATE customer_order_alert_jobs SET state='succeeded' WHERE id=inserted_id; END IF;
  -- Bounded windows intentionally discard stale reminders after outages,
  -- preventing a historical reminder storm on restart.
  INSERT INTO customer_order_alert_jobs(tenant_id,order_id,customer_id,kind,ready_at,due_at,expires_at)
    VALUES(NEW.tenant_id,NEW.id,NEW.customer_id,'pickup_reminder',NEW.ready_at,NEW.ready_at+interval '10 minutes',NEW.ready_at+interval '20 minutes'),
          (NEW.tenant_id,NEW.id,NEW.customer_id,'pickup_sms',NEW.ready_at,NEW.ready_at+interval '20 minutes',NEW.ready_at+interval '40 minutes')
    ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER customer_order_ready_alert AFTER UPDATE OF status,fulfillment_status,ready_at ON orders
FOR EACH ROW EXECUTE FUNCTION enqueue_customer_ready_alert();
--> statement-breakpoint
-- Only actual new positive ledger adjustments/restorations, never a release
-- of an existing reservation or a replay of the same ledger entry.
CREATE FUNCTION notify_customer_credit_addition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.amount <= 0 OR NEW.entry_type NOT IN ('administrative_adjustment','refund_restoration') THEN RETURN NEW; END IF;
  INSERT INTO notifications(user_id,type,title,message,resource_output,resource_id)
    SELECT u.id,'payment_update','Customer Credit added: $'||to_char(NEW.amount,'FM9999999990.00'),
      'Credit adjustment: +$'||to_char(NEW.amount,'FM9999999990.00')||'. Reason: '||NEW.reason,'customer_credit',NULL
    FROM users u WHERE u.id=NEW.customer_id AND u.tenant_id=NEW.tenant_id
      AND u.role IN ('user','customer','normal_user') AND u.status='approved' AND u.is_active=true
      AND u.clerk_id NOT LIKE 'pending%' AND u.notification_preferences->>'inAppAlerts' IS DISTINCT FROM 'false';
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER customer_credit_added_alert AFTER INSERT ON customer_credit_ledger
FOR EACH ROW EXECUTE FUNCTION notify_customer_credit_addition();
