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
  unresolved provider attempts for the same member. The existing cash order
  path takes the same account lock and rejects unresolved digital payment;
  provider creation rejects conversion tokens already used by a placed order.
  The final order records the standard conversion key so stale cash clients
  cannot create a second order for that completed intent.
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

## Rollback gate and remaining staff QR migration

An old application cannot finalize a new reviewed financial snapshot or resolve
its credit hold correctly. The rollback controller must stop and verify all
payment writers, then run
`psql -X -v ON_ERROR_STOP=1 -f scripts/release/assert-digital-checkout-downgrade-safe.sql`
against the exact target database before replacing a reviewed-v1-capable API
with an older one. A failed check must reject downgrade and restore/retain the
reviewed-v1-capable writer, not mutate any attempt or credit ledger. The SQL
checks all tenants, including uninitiated preparations, unknown captures, and
unmatched digital credit holds. A compatible forward fix is preferred when
payment remains ambiguous. This is a required release-tooling adoption gate;
an old controller cannot enforce a check that it does not contain.

Ordinary stale customer clients may no longer use POST /orders to place a
digital order. The currently deployed staff-delegated Speed Order QR handoff
uses a pending legacy order and signed-in customer /pay/:orderId route. That
behavior is deliberately not silently disabled; migration to an owned attempt
handoff with customer consent, no pre-capture order/ticket, and safe staff
authority boundaries remains a distinct P0. Existing legacy order capture and
reconciliation remain supported. Do not claim all digital entry points are
order-free before capture until this staff QR replacement passes acceptance.

PayPal's [order status definition](https://developer.paypal.com/api/orders/v2/definitions/order_status/)
requires approval before capture. A stale unapproved callback must not claim
capture. The provider's [funding failure guidance](https://developer.paypal.com/platforms/checkout/standard/customize/handle-funding-failures)
recommends buyer restart after an explicit INSTRUMENT_DECLINED error. Only that
exact issue plus fresh verified merchant/order/amount/currency and no capture
allows cancellation of the declined attempt (including an APPROVED order
with that proof). The old attempt cannot issue another capture. The buyer
must explicitly cancel, obtain a new quote, and choose replacement payment.
Generic 422 or unknown transport outcome is not proof of decline; capture
remains durably fenced and recovery adopts only the provider's completed
capture. See [PayPal request idempotency](https://developer.paypal.com/api/rest/requests/).
