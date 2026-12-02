# Close for payment review

Implemented locally on `fix/close-orders-for-payment-review`. Not deployed. This change does not close any live checks.

## Use

An authorized supervisor/admin opens an unpaid local pickup order, expands **Edit order details**, enters a **Payment review reason**, acknowledges that payment is unresolved, then selects **Close for payment review**. The order leaves active operational work. Supervisors can find it under **Orders → Payment review archive**, open its details, add an audited note and check PayPal status without recording settlement. Customer history retains the order and clearly identifies payment review.

This is operational closure, not a payment, cancellation, write-off or refund. Financial settlement and stock disposition remain outstanding. There is deliberately no automatic reopen or general status-edit bypass. Courier, shipping and supplier-managed orders are rejected so external work cannot disappear from their supported workflow. Paid/settled orders are rejected.

## Implementation and security

- Dedicated strict API request accepts revision, reason and acknowledgement only. Existing authentication, approval, supervisor/admin authorization and tenant boundaries apply.
- Transactional audit records actor, reason, prior status and financial amounts. Shared tenant/order advisory locking and a row lock serialize with payment finalization. Stale revision checks prevent closing an order edited since viewing it. Replay returns the existing closure without duplicating an audit.
- Only operational status, routing status and modification time change. Payment status, totals, tax, credit, attempts, captures, cash ledger, fulfillment records, inventory and assignments remain intact. Closure sends no provider request or customer notification and triggers no printing or cash drawer.
- Closed-review state takes precedence over old fulfillment readiness. Payment creation/capture, customer credit application, cash closeout, item corrections, routing reassignment and fulfillment mutations cannot reopen it. Bulk stale cleanup rechecks eligibility under the same lock; the purge action rejects review evidence. Read-only provider reconciliation cannot mark it paid or trigger fulfillment. Existing signed webhook evidence handling is retained.
- No schema migration: order status is text. API specifications and generated client/validation types include the new status and dedicated endpoints; the generic status-edit input does not accept it.
- Stock holds retain their existing lifecycle, including normal expiry rules. This action does not reconcile, return, release or consume inventory.

## Verification

- First full API run: PASS, 1,865 passed; 167 existing tests skipped. After adding purge/bulk-cleanup guards, the final broad run had 1,865 passed, 167 skipped and one catalog-options test returning HTTP 405. All nine tests in that unchanged catalog-options file passed on its focused rerun. The final broad run is not described as entirely green.
- PASS: final focused API closure/state-machine/payment tests, 160 tests.
- PASS: focused UI action, customer messaging, tracker and Orders tests, 13 tests. Includes reason/acknowledgement gating, exact request fields, stale-response handling and read-only payment-status checks.
- PASS: API specification generation; workspace typecheck; lint and inventory write-lockdown; API and platform builds; whitespace check.
- Broad UI suite initially: 180 passed, six failed. The Orders assertion affected by the new archive route was updated and its affected suite passes. The other five failures are in unchanged catalog integrity/recommendation suites, previously reproduced on the base source. No unrelated catalog changes are included.
- NOT RUN: disposable PostgreSQL locking/rollback race tests, authenticated assembled-app staging flow and live provider reconciliation. No shared database or staging/production deployment was touched.

## Before release

Run actual PostgreSQL closure-versus-capture and closure-versus-fulfillment races, including audit failure rollback. Validate supervisor/customer isolation, archive pagination and mobile interaction in staging. Check that historical payment review remains visible to finance and excludes active fulfillment. Resolve or explicitly disposition existing catalog test failures through the normal release gates. Obtain deployment approval before staging or production promotion.

A rollback to older application code must account for records using the new status: older queue/status handlers do not understand its guards. Do not downgrade blindly after live adoption; preserve the records and deploy compatible guards first.
