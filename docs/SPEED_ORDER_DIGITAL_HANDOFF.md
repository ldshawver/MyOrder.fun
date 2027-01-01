# Staff-assisted digital payment handoff (#464)

This feature depends on the reviewed-v1 customer payment integrity changes
in PR #463. It must not be independently released against an older finalizer,
and does not alter that PR or deployment pins. No database migration is
necessary; versioned creator and consent evidence is stored in the existing
attempt snapshot.

## Security and order lifecycle
- Staff must have both Speed Order and customer-view permissions and select
  an approved active named member within the authorized tenant. Guest stays
  cash-only. Staff may prepare only a local pickup without customer credit or
  tip; audited creator identity is retained separately from member identity.
- The register creates only a member-owned reviewed attempt. No provider
  order, stock deduction, payment, order, expo ticket, notification or
  fulfillment is created while generating the QR.
- The QR points to a dedicated customer handoff. Clerk sign-in returns only
  to an explicitly validated numeric attempt destination, and the existing
  approved-member policy and tenant-scoped owner lookup apply.
- Only that member can see the reviewed items and amount, explicitly record
  customer final-sale consent, initiate the provider and capture. Staff review
  is not buyer consent. Both creator and consent actions are atomically audited.
- Creator-only register polling returns a status and an order ID only after
  verified finalization. No member identity or provider details are returned.
- An expired or unconsented uninitiated link may be abandoned by its creator
  under the same attempt lock. Staff cannot cancel a current consented,
  provider-started or ambiguous payment. The customer retains the existing
  owner cancellation and verified decline/reconciliation flow.
- Old /pay/:orderId links and legacy provider capture/reconciliation routes
  remain intact for historical orders. New direct legacy digital /orders
  placement is rejected even for staff; cash placement/closeout remains.

## Acceptance gates
Run exact disposable PG and mocked SDK/real Speed Order UI regression tests;
then isolated sandbox acceptance with a designated approved staging member,
actual supported devices and merchant capabilities. Never use actual customer
or live cards. The staging sandbox merchant identity and webhook must point
only to staging before any test capture. Confirm no order/expo until verified
capture, one paid order after capture, no cross-member/tenant or staff bypass,
guest cash, expiry/abandon, interrupted approval, decline and duplicate replay,
and legacy recovery. Exact candidate review, rollback guard, and explicit
production authorization are mandatory.
