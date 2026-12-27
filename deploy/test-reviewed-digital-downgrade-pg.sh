#!/usr/bin/env bash
# Synthetic, isolated PostgreSQL test; does not connect to any application DB.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
guard=scripts/release/assert-digital-checkout-downgrade-safe.sql
name="myorder-reviewed-downgrade-test-$(date +%s)-$$"
log=$(mktemp); chmod 600 "$log"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true; rm -f "$log"' EXIT
docker run -d --rm --network none --pull never --cpus=1 --memory=1g --name "$name" --label com.myorder.recovery-test=true -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=guard_test postgres:16-alpine >/dev/null
for i in $(seq 1 60); do docker exec "$name" pg_isready -h 127.0.0.1 -U postgres -d guard_test >/dev/null 2>&1 && break; sleep 1; done
pg() { docker exec -i "$name" psql -h 127.0.0.1 -U postgres -d guard_test -X -v ON_ERROR_STOP=1 -At "$@"; }
pg <<'SQL' >/dev/null
CREATE TABLE public.digital_checkout_attempts(id integer PRIMARY KEY,checkout_snapshot jsonb NOT NULL,state text NOT NULL,finalized_order_id integer);
CREATE TABLE public.customer_credit_ledger(id integer PRIMARY KEY,idempotency_key text NOT NULL,tenant_id integer NOT NULL,account_id integer NOT NULL,customer_id integer NOT NULL,entry_type text NOT NULL,amount numeric(12,2) NOT NULL);
SQL
count=0
case_guard() {
 local title="$1" expected="$2" before after rc
 before=$(pg -c "SELECT md5((SELECT coalesce(jsonb_agg(a ORDER BY id),'[]')::text FROM digital_checkout_attempts a)||(SELECT coalesce(jsonb_agg(c ORDER BY id),'[]')::text FROM customer_credit_ledger c))")
 set +e; pg -f - < "$guard" >/dev/null 2>"$log"; rc=$?; set -e
 after=$(pg -c "SELECT md5((SELECT coalesce(jsonb_agg(a ORDER BY id),'[]')::text FROM digital_checkout_attempts a)||(SELECT coalesce(jsonb_agg(c ORDER BY id),'[]')::text FROM customer_credit_ledger c))")
 test "$before" = "$after"
 if [ "$expected" = pass ]; then test "$rc" -eq 0
 else test "$rc" -ne 0; grep -q 'DIGITAL_CHECKOUT_DOWNGRADE_BLOCKED' "$log"; fi
 count=$((count+1)); echo "$title: PASS"
}
case_guard empty pass
pg -c "INSERT INTO digital_checkout_attempts VALUES (1,'{}','prepared',NULL)" >/dev/null
case_guard "legacy attempt remains compatible" pass
pg -c "INSERT INTO digital_checkout_attempts VALUES (2,'{\"reviewedFinancial\":{}}','prepared',NULL)" >/dev/null
case_guard "reviewed prepared attempt blocks" block
for state in creating created approved capturing captured failed reconciliation_required; do
 pg -c "UPDATE digital_checkout_attempts SET state='$state' WHERE id=2" >/dev/null
 case_guard "reviewed $state blocks" block
done
pg -c "UPDATE digital_checkout_attempts SET state='finalized' WHERE id=2" >/dev/null
case_guard "finalized without order blocks" block
pg -c "UPDATE digital_checkout_attempts SET finalized_order_id=8 WHERE id=2" >/dev/null
case_guard "finalized with order passes" pass
pg -c "UPDATE digital_checkout_attempts SET state='cancelled',finalized_order_id=NULL WHERE id=2" >/dev/null
case_guard "cancelled reviewed attempt passes" pass
pg -c "INSERT INTO customer_credit_ledger VALUES(1,'digital-reserve:2',10,20,30,'reservation_hold',-5)" >/dev/null
case_guard "unresolved reservation blocks despite cancelled attempt" block
pg -c "INSERT INTO customer_credit_ledger VALUES(2,'digital-resolve:2',11,20,30,'reservation_release',5)" >/dev/null
case_guard "wrong tenant resolution blocks" block
pg -c "UPDATE customer_credit_ledger SET tenant_id=10,account_id=21 WHERE id=2" >/dev/null
case_guard "wrong account blocks" block
pg -c "UPDATE customer_credit_ledger SET account_id=20,customer_id=31 WHERE id=2" >/dev/null
case_guard "wrong customer blocks" block
pg -c "UPDATE customer_credit_ledger SET customer_id=30,amount=4 WHERE id=2" >/dev/null
case_guard "wrong amount blocks" block
pg -c "UPDATE customer_credit_ledger SET amount=5,entry_type='adjustment' WHERE id=2" >/dev/null
case_guard "wrong entry type blocks" block
pg -c "UPDATE customer_credit_ledger SET entry_type='reservation_release' WHERE id=2" >/dev/null
case_guard "matching release passes" pass
pg -c "UPDATE customer_credit_ledger SET entry_type='payment_consumption' WHERE id=2" >/dev/null
case_guard "matching consumption passes" pass
pg -c "DROP TABLE customer_credit_ledger" >/dev/null
set +e; pg -f - < "$guard" >/dev/null 2>"$log"; rc=$?; set -e
test "$rc" -ne 0
count=$((count+1)); echo "missing schema blocks: PASS"
echo "isolated PostgreSQL guard cases passed=$count; synthetic data unchanged by guard"
