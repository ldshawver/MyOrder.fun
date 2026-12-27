-- Only fresh order-created events enqueue the new claim-alert channels.
-- Keep historical job evidence and skip queued legacy SMS in the new worker.
ALTER TABLE order_notification_jobs DROP CONSTRAINT order_notification_jobs_notification_type_check;
--> statement-breakpoint
ALTER TABLE order_notification_jobs ADD CONSTRAINT order_notification_jobs_notification_type_check
  CHECK (notification_type IN ('tuya_on', 'staff_sms', 'csr_claim_push', 'csr_claim_sms'));
--> statement-breakpoint
ALTER TABLE order_notification_jobs ADD COLUMN recipient_shift_id integer;
--> statement-breakpoint
ALTER TABLE order_notification_jobs ADD CONSTRAINT order_notification_jobs_recipient_shift_fk
  FOREIGN KEY (tenant_id, recipient_shift_id) REFERENCES lab_tech_shifts(tenant_id, id);
--> statement-breakpoint
ALTER TABLE order_notification_jobs ADD CONSTRAINT order_notification_jobs_csr_recipient_check
  CHECK (notification_type NOT IN ('csr_claim_push','csr_claim_sms')
    OR (recipient_user_id IS NOT NULL AND recipient_shift_id IS NOT NULL));
--> statement-breakpoint
-- Separate in-flight states keep prior worker binaries from treating new
-- claim jobs as legacy immediate SMS during an application rollback.
ALTER TABLE order_notification_jobs DROP CONSTRAINT order_notification_jobs_state_check;
--> statement-breakpoint
ALTER TABLE order_notification_jobs ADD CONSTRAINT order_notification_jobs_state_check
  CHECK (state IN ('queued','processing','claim_queued','claim_processing','succeeded','skipped','failed','uncertain'));
--> statement-breakpoint
ALTER TABLE order_notification_jobs ADD CONSTRAINT order_notification_jobs_claim_state_check
  CHECK (CASE WHEN notification_type IN ('csr_claim_push','csr_claim_sms')
    THEN state NOT IN ('queued','processing') ELSE state NOT IN ('claim_queued','claim_processing') END);
--> statement-breakpoint
CREATE INDEX order_notification_jobs_claim_due_idx ON order_notification_jobs(next_attempt_at,id)
  WHERE state IN ('claim_queued','claim_processing');
