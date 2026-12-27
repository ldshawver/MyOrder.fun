#!/usr/bin/env bash
# Disposable synthetic PG16 schema guard test; no live application DB.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
name="myorder-alert-77-guard-test-$(date +%s)-$$"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
docker run -d --rm --network none --pull never --cpus=1 --memory=1g --name "$name" --label com.myorder.recovery-test=true -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=guard_test postgres:16-alpine >/dev/null
for i in $(seq 1 60); do docker exec "$name" pg_isready -h 127.0.0.1 -U postgres -d guard_test >/dev/null 2>&1 && break; sleep 1; done
pg(){ docker exec -i "$name" psql -h 127.0.0.1 -U postgres -d guard_test -X -v ON_ERROR_STOP=1 -At "$@"; }
pg <<'SQL' >/dev/null
CREATE TABLE tenants(id integer PRIMARY KEY);
CREATE TABLE users(id integer PRIMARY KEY,tenant_id integer NOT NULL REFERENCES tenants(id), UNIQUE(tenant_id,id));
CREATE TABLE orders(id integer PRIMARY KEY,tenant_id integer NOT NULL,customer_id integer,delivery_method text,status text,fulfillment_status text,ready_at timestamptz,purged_at timestamptz,completed_at timestamptz,cancelled_at timestamptz,voided_at timestamptz,archived_at timestamptz,handoff_completed_at timestamptz,payment_status text,selected_payment_method text,payment_method text,created_at timestamptz DEFAULT now(),UNIQUE(tenant_id,id));
ALTER TABLE users ADD COLUMN role text, ADD COLUMN status text, ADD COLUMN is_active boolean, ADD COLUMN clerk_id text, ADD COLUMN notification_preferences jsonb;
CREATE TABLE notifications(id bigserial PRIMARY KEY,user_id int,type text,title text,message text,resource_output text,resource_id int);
CREATE TABLE order_notification_events(tenant_id int,order_id int,event_type text);
CREATE TABLE order_fulfillment_groups(tenant_id int,order_id int,provider text,method text,status text);
CREATE TABLE digital_checkout_attempts(tenant_id int,customer_id int,finalized_order_id int,state text,checkout_snapshot jsonb);
CREATE TABLE customer_credit_ledger(tenant_id int,customer_id int,amount numeric,entry_type text,reason text);
CREATE TABLE lab_tech_shifts (tenant_id integer NOT NULL,id integer NOT NULL,UNIQUE(tenant_id,id));
CREATE TABLE order_notification_jobs(id integer PRIMARY KEY,tenant_id integer NOT NULL,recipient_user_id integer,state text NOT NULL,notification_type text NOT NULL,next_attempt_at timestamptz NOT NULL,
CONSTRAINT order_notification_jobs_notification_type_check CHECK(notification_type IN ('tuya_on','staff_sms')),
CONSTRAINT order_notification_jobs_state_check CHECK(state IN ('queued','processing','succeeded','skipped','failed','uncertain')));
INSERT INTO tenants VALUES(1);
INSERT INTO users VALUES(1,1);
SQL
for f in 0097_zappy_support_chat 0098_csr_claim_alerts 0099_zappy_scheduled_campaigns; do git show ${INTEGRATED_SOURCE_SHA:-447b0a43dabab92d99ee93e2985b105142e3720d}:lib/db/drizzle/$f.sql | pg -f - >/dev/null; done
pg -c "INSERT INTO support_threads(id,tenant_id,customer_id,subject,context_key) VALUES('00000000-0000-4000-8000-000000000001',1,1,'general','synthetic')" >/dev/null
pg -c "INSERT INTO support_messages(thread_id,request_id,sender,body) VALUES('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002','customer','synthetic')" >/dev/null

for f in 0100_zappy_adi_csr_handoff 0101_zappy_tenant_knowledge; do git show bdaee80ee7425a1116eba66744b7df4197e67928:lib/db/drizzle/$f.sql | pg -f - >/dev/null; done
guard(){ node --input-type=module -e "import {customerAlertSchemaSql} from './deploy/production-release.mjs';console.log('SELECT '+customerAlertSchemaSql($1))" | pg -f -; }
pg -c "INSERT INTO notifications(user_id,type,title,message) VALUES(1,'fixture','historic','synthetic'); INSERT INTO orders(id,tenant_id,customer_id,delivery_method,status,fulfillment_status,ready_at) VALUES(1,1,1,'pickup','ready','ready',now()); INSERT INTO customer_credit_ledger VALUES(1,1,3,'administrative_adjustment','synthetic')" >/dev/null
test "$(guard 76)" = t
test "$(guard 77)" = f
git show bdaee80ee7425a1116eba66744b7df4197e67928:lib/db/drizzle/0102_customer_order_credit_alerts.sql | pg -f - >/dev/null
echo "actual post migration $(guard 77)"
pg -c "SELECT pg_get_constraintdef(oid,true) FROM pg_constraint WHERE conrelid='customer_order_alert_jobs'::regclass; SELECT tgname,tgtype,tgattr,cardinality(tgattr) FROM pg_trigger WHERE tgname LIKE 'customer_%' AND NOT tgisinternal; SELECT pg_get_expr(indpred,indrelid) FROM pg_index WHERE indexrelid='customer_order_alert_due_idx'::regclass;"
test "$(guard 77)" = t
test "$(guard 76)" = f
test "$(pg -c 'SELECT count(*) FROM notifications')" = 1
test "$(pg -c 'SELECT count(*) FROM customer_order_alert_jobs')" = 0
pg -c "ALTER TABLE orders DISABLE TRIGGER customer_order_ready_alert" >/dev/null
test "$(guard 77)" = f
pg -c "ALTER TABLE orders ENABLE TRIGGER customer_order_ready_alert" >/dev/null
test "$(guard 77)" = t
pg -c "ALTER TABLE customer_order_alert_jobs DROP CONSTRAINT customer_order_alert_jobs_tenant_id_order_id_kind_key" >/dev/null
test "$(guard 77)" = f
echo "isolated 76/77 guard physical tests PASS"
