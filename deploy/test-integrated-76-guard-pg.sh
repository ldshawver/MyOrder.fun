#!/usr/bin/env bash
# Disposable synthetic PG16 schema guard test; no live application DB.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
name="myorder-integrated-76-guard-test-$(date +%s)-$$"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
docker run -d --rm --network none --pull never --cpus=1 --memory=1g --name "$name" --label com.myorder.recovery-test=true -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=guard_test postgres:16-alpine >/dev/null
for i in $(seq 1 60); do docker exec "$name" pg_isready -h 127.0.0.1 -U postgres -d guard_test >/dev/null 2>&1 && break; sleep 1; done
pg(){ docker exec -i "$name" psql -h 127.0.0.1 -U postgres -d guard_test -X -v ON_ERROR_STOP=1 -At "$@"; }
pg <<'SQL' >/dev/null
CREATE TABLE tenants(id integer PRIMARY KEY);
CREATE TABLE users(id integer PRIMARY KEY,tenant_id integer NOT NULL REFERENCES tenants(id), UNIQUE(tenant_id,id));
CREATE TABLE orders(id integer PRIMARY KEY);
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
guard(){ node --input-type=module -e "import {integratedMigrationSchemaSql} from './deploy/production-release.mjs';console.log('SELECT '+integratedMigrationSchemaSql($1))" | pg -f -; }
for rows in 74 75 76; do
 [ "$rows" = 74 ] || {
  f=0100_zappy_adi_csr_handoff; [ "$rows" = 75 ] || f=0101_zappy_tenant_knowledge
  git show ${INTEGRATED_SOURCE_SHA:-447b0a43dabab92d99ee93e2985b105142e3720d}:lib/db/drizzle/$f.sql | pg -f - >/dev/null
 }
 for x in 74 75 76; do expected=f; [ "$rows" = "$x" ] && expected=t; actual=$(guard "$x"); echo "physical=$rows tested=$x expected=$expected actual=$actual"; [ "$actual" = "$expected" ]; done
done
test "$(pg -c "SELECT count(*) FROM support_threads")" = 1
test "$(pg -c "SELECT count(*) FROM support_messages")" = 1
test "$(pg -c "SELECT count(*) FROM support_escalation_jobs")" = 0
test "$(pg -c "SELECT count(*) FROM zappy_knowledge_revisions")" = 0
pg -c "ALTER TABLE support_escalation_jobs DROP CONSTRAINT support_escalation_jobs_once" >/dev/null
test "$(guard 76)" = f
echo "missing escalation dedup refused"
pg -c "ALTER TABLE support_escalation_jobs ADD CONSTRAINT support_escalation_jobs_once UNIQUE(thread_id,escalation_id,recipient_user_id,recipient_shift_id,channel)" >/dev/null
pg -c "ALTER TABLE zappy_knowledge_revisions DROP CONSTRAINT zappy_knowledge_revisions_pkey" >/dev/null
test "$(guard 76)" = f
echo "missing knowledge version key refused"
pg -c "ALTER TABLE zappy_knowledge_revisions ADD PRIMARY KEY(tenant_id,entry_id,version)" >/dev/null
pg -c "ALTER TABLE zappy_knowledge_revisions DROP CONSTRAINT zappy_knowledge_revisions_status_check; ALTER TABLE zappy_knowledge_revisions ADD CONSTRAINT zappy_knowledge_revisions_status_check CHECK(true)" >/dev/null
test "$(guard 76)" = f
echo "weakened same-name knowledge status check refused"

echo "isolated integrated physical boundary tests PASS"
