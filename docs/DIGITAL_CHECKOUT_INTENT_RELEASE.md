# Attempt-native digital checkout integrity

Incident: old order-first checkout could return 409 on reused conversion token.
New customer checkout must never try to resume an old unpaid order as if it were
its prepared digital attempt. Reviewed quote, provider order, and final paid
order are distinct identities.

- Customer preparation follows existing approved-member checkout policy, including
  already-approved legacy members without provenance; no approval is written.
  Option IDs are normalized under the tenant. Staff-delegated checkout routes
  remain unchanged.
- Server quote now retains full reviewed cent amounts, tax/discount snapshots,
  pickup schedule, delivery and carrier quote identities, fulfillment groups,
  and selected catalog options. Preparation binds a current owned quote,
  verified conversion, server plan, and idempotency key. Changed intent cannot
  replay a different request under the same key.
- Provider order creation consumes owned checkout and delivery quotes, validates
  schedule/tax/closure and account debt, holds customer credit under the existing
  account lock with an immutable per-attempt ledger key, and blocks parallel
  unresolved provider attempts for the same member.
- Digital SDK lookups and buyer cancellation use digital attempt endpoints;
  historical order recovery retains legacy order endpoints. Changed cart/quote
  cannot silently reuse a provider order. Buyer-approved cancellation requires
  confirmed uncaptured provider state or a never-started preparation.
- Capture is durably claimed before provider write. A provider-verified capture,
  webhook, and reconciliation converge on one paid order. The resulting order
  receives reviewed gross/discount/tax/credit/fee/tip/fulfillment snapshots;
  mixed credit is consumed only on verified completion. No pending order or
  print job exists before verified capture.
- No schema migration is included; existing credit ledger supports nullable
  order references. Per-attempt reserve/resolve keys link the immutable hold
  to the final order via its payment consumption entry. Existing reports of
  pending credit and cancellation history should be reviewed in staging.

## Cutover and remaining release gates

This is a separately reviewed payment release; do not bundle unrelated PRs or
change pinned production tooling. Before cutover, confirm no unresolved old
preparations (old unbound preparations cannot initiate another payment; existing
captured attempts can still reconcile through historical snapshots). Do not
erase attempts or release ambiguous credit holds. An unknown provider creation
or capture outcome blocks new tender until provider reconciliation; a definitive
uncaptured cancellation permits a new reviewed quote.

Mocks and disposable PostgreSQL do not demonstrate PayPal merchant eligibility
or device wallet behavior. On isolated staging/PayPal sandbox, validate actual
PayPal, Venmo, Apple Pay, Google Pay, and hosted card on supported browsers;
verify $16.31-like exact quote, mixed credit, tip, discounts, pickup and Uber
delivery, carrier/supplier routing where enabled, reconciliation after interrupted
approval, and tax/credit/order reporting. Verify no order, expo, supplier order,
courier dispatch, or inventory deduction before capture. Use only test accounts,
test cards and synthetic orders. Confirm guest cash/legacy paid-order recovery
remaining unchanged. Do not deploy until exact candidate CI and staging pass
and owner approves production release.
