-- Run with psql -X -v ON_ERROR_STOP=1 -f after ALL payment writers have
-- stopped, immediately before replacing an API with an unreviewed-v1 image.
-- Fail closed on unknown state or missing schema. This guard never writes.
BEGIN TRANSACTION READ ONLY;
DO $guard$
DECLARE
  unresolved_attempts bigint;
  unresolved_credit_holds bigint;
BEGIN
  SELECT count(*) INTO unresolved_attempts
  FROM public.digital_checkout_attempts
  WHERE checkout_snapshot ? 'reviewedFinancial'
    AND (state NOT IN ('finalized', 'cancelled') OR (state = 'finalized' AND finalized_order_id IS NULL));

  SELECT count(*) INTO unresolved_credit_holds
  FROM public.customer_credit_ledger hold
  WHERE hold.idempotency_key LIKE 'digital-reserve:%'
    AND NOT EXISTS (
      SELECT 1 FROM public.customer_credit_ledger resolution
      WHERE resolution.tenant_id = hold.tenant_id
        AND resolution.account_id = hold.account_id
        AND resolution.customer_id = hold.customer_id
        AND resolution.idempotency_key = replace(hold.idempotency_key, 'digital-reserve:', 'digital-resolve:')
        AND resolution.entry_type IN ('payment_consumption', 'reservation_release')
        AND abs(resolution.amount) = abs(hold.amount)
    );

  IF unresolved_attempts <> 0 OR unresolved_credit_holds <> 0 THEN
    RAISE EXCEPTION 'DIGITAL_CHECKOUT_DOWNGRADE_BLOCKED: % unresolved reviewed attempts; % unresolved credit holds', unresolved_attempts, unresolved_credit_holds;
  END IF;
END
$guard$;
ROLLBACK;
