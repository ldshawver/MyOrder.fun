# MyOrder.fun completion tracker

Last refreshed: 2026-11-23 UTC  
Authoritative baseline inspected: `origin/main` at `0fd1901`
Development branch: `release/all-owner-requests-20261123`

## Verified increments

### POS receipts, cash storage, and Speed Order categories (2026-11-27)

- Customer receipts enqueue after a paid order reaches completed status. Manual receipt printing uses the same eligibility. Order placement retains the Expo ticket, and old work jobs cannot dispatch.
- New orders snapshot the effective sale unit price and employee savings. The customer receipt shows these beside the charged item amounts. Incomplete print templates fall back to a receipt with item lines and an order total.
- CSR Settings lets each box choose a cash bag or drawer. Only completed cash receipts for a drawer-enabled box request a pulse, and the printer must also support the drawer.
- Speed Order category browsing and category results use the Alavont category field.
- Existing orders may lack the receipt pricing snapshot. Verification on a physical printer and live account diagnostics remain pending.

### Automatic seasonal holiday decorations (2026-11-26)

- Implemented ten themes across the guest catalog, signed-in catalog, product details, cart, checkout, and customer order pages. Product image accents use CSS overlays. Effects use built-in glyphs, ignore pointer input, and respect the system reduced-motion setting.
- Automatic scheduling starts one calendar month before each holiday, clamped to the last day of shorter months, and ends at midnight after the holiday in the tenant timezone. In overlaps, the nearest holiday takes precedence. Open pages refresh their shared decoration setting every five minutes.
- Settings → Holiday Decorations gives approved administrators and supervisors tenant-scoped controls for individual holidays, motion, local previews, and manual override. The override stays active until cleared. Settings saves check for concurrent edits and write an audit entry.
- Verified holiday date and timezone boundaries, admin roles, cross-tenant requests, shared catalog fetching, and existing catalog interactions. Chromium checks at 375px and 1440px confirmed stable layout, usable checkout controls, and reduced motion. Migration 0089 passed journal validation and ran against a disposable PostgreSQL engine.
- API and platform builds and type checks passed. Full-suite failures in the POS receipt contract, catalog field help and admin workspace tests, and PayPal callback contract also reproduce on the unchanged base commit `42908f77`.
- Staging validation and application of migration 0089 remain pending. Production rollout requires owner approval.

### Owner-request integration release candidate (2026-11-23)

- Added a mobile-first, tenant-scoped 3x3 Speed Order screen for CSR, supervisor, admin, and global-admin sessions. Customers have neither a route nor a navigation link.
- The screen loads the server-ranked tenant top nine and the existing same-tenant eligible-member search. The browser sends only catalog item IDs and quantities; catalog eligibility, member eligibility, tenant, price, inventory, tax, cash availability, pickup schedule, routing, and totals remain server-derived.
- Speed Order deliberately supports only configured cash tender and configured pickup. It reuses authenticated member conversion, durable checkout quote, order creation, and accountable cash-closeout paths. It does not restore guest checkout or claim PayPal, courier, carrier, or customer-credit delegation.
- The selected approved active customer is the checkout/order owner. Delegation is accepted only from an authenticated actor with both `speed_order.use` and `customers.view`, only for a customer in the actor's authorized tenant, and only on the established checkout endpoints. A separate `SPEED_ORDER_CREATED` audit records the staff actor.
- Loading, empty-top-nine, no-member, pickup-unavailable, error/retry, server-review, cash-tender, and completed-order states are represented for phone use. A failed cash closeout preserves the already-created order and the checkout replay token so retry does not duplicate it.
- Reconciliation evidence: onboarding branch content is present in this branch; PR #291 (`9a40566`) is the newer explicit sale-price implementation already on main; the stale shift-payout branch diverges before the current contractor inventory-accountability, immutable adjustment, closeout, and PostgreSQL constraint coverage. No stale sale-price or payout implementation was merged or substituted.
- The existing Expo font/readability increase and Expo-ticket-only automatic printing remain unchanged; work/prep ticket behavior was not broadened.

Owner-request validation matrix:

| Owner workflow | Implemented / repository-tested | Configured-environment validation | Post-launch external-provider validation |
| --- | --- | --- | --- |
| Customer catalog, cart, checkout, safe naming, pickup/delivery restrictions, server totals | Existing implementation and regression suites; final full gates recorded below | Validate tenant catalog, tax, pickup schedule, delivery configuration, and real device layout in supervised staging | PayPal, Uber Direct, carrier, Woo/CJ credentials and provider responses only where configured |
| Speed Order top nine, member selection, pickup cash order, role/tenant isolation | Implemented here; focused API/UI regressions plus full gates | Exercise CSR register/shift and supervisor flows with staging tenant members and inventory | None for the supported Speed Order cash/pickup path; no provider-backed Speed Order claim |
| CSR shift start, routing, accountable cash closeout, inventory/par/restock | Existing current-main implementation and tests, including newer contractor inventory accountability | Validate real tenant boxes, locations, starting cash, counts, and supervisor discrepancy workflow | Hardware/register operational rehearsal after launch as scheduled by owner |
| Receipts, reprints, Expo ticket readability and Expo-only automatic printing | Existing print tests; this integration does not alter print routing | Validate configured printer profiles and Expo device output in staging | Physical printer/hardware output after launch; not claimed locally |
| Supervisor closeout and reports | Existing implementation and test evidence | Validate authorized tenant staff and configured shifts in staging | Operational accounting review after real transactions |
| Catalog upload/edit and explicit sale pricing | Existing implementation; PR #291 retained, stale branch not merged | Validate representative tenant import and edited sale item in staging | External Woo/CJ publication only with configured credentials |
| Account approval and onboarding/profile completion | Integrated branch and existing focused tests | Validate Clerk email/profile/approval flow with staging identities | Email delivery/identity-provider behavior after deployment |
| Global role and tenant isolation | Existing authorization tests plus focused Speed Order boundary tests | Multi-tenant staging accounts and audit review | Ongoing production monitoring; no unsupported provider claim |

Local evidence for this increment and final broad gate:

- `pnpm --filter @workspace/api-server typecheck` and `pnpm --filter @workspace/platform typecheck` — passed.
- Focused ESLint for API server and platform — passed with zero warnings.
- Focused Speed Order Vitest — 3 files, 10 tests passed (top-nine policy, member-checkout boundary, and staff UI wiring).
- `pnpm run typecheck` — passed across libraries, API server, platform, mockup sandbox, and scripts.
- `pnpm run lint` — passed, including inventory lockdown; the existing mockup-sandbox warning remained within its unchanged 1/1 ratchet.
- `pnpm run build` — passed; generated API and platform artifacts contain the Speed Order checkout boundary and screen. Existing Vite sourcemap notices remained non-fatal.
- `pnpm run test` — passed the full API and safe-Compose suite, including the new Speed Order regressions.
- Release-controller/smoke contract gates — 113/113 passed across production release, staging feature release, safe-Compose release, and safe-Compose suites.
- `git diff --check` — passed.
- No deployment, migration, provider call, shared database mutation, or physical hardware test was performed.

### Local release-candidate gates and immediate-pickup quote binding (2026-11-23)

- Exact staging application candidate: `916d45434afd3dfa479291d809dac06f5d24d9c3` (`fix(checkout): preserve immediate pickup quote binding`). The following evidence was produced from that application tree before the evidence-only tracker commit.
- Corrected immediate-pickup checkout so order creation compares the immutable pickup time in the trusted durable quote when the customer did not select a scheduled time. A later server clock value no longer makes an otherwise matching immediate-pickup quote stale; tenant, customer, cart, totals, method, location, and quote-consumption checks remain server-authoritative.
- Updated stale regressions to cover the implemented carrier-aware grouping, unavailable catalogue lifecycle, combined trusted delivery fees, fulfillment-group route mock, and immediate pickup flow.
- The owner-required Expo font increase and Expo-ticket-only automatic order printing remain verified by the earlier 35-test print evidence in this tracker. Receipts and unrelated document types remain unchanged.
- No deployment, provider call, archive purge, or shared/production database mutation was performed.

Evidence:

- `pnpm run typecheck && pnpm run lint` — passed; inventory write lockdown passed. The existing mockup-sandbox one-warning ratchet remained within its unchanged ceiling.
- Focused Vitest after the fix — 4 files, 72 tests passed.
- `pnpm run test` — passed: API 185 files/1,667 tests passed with 19 files/151 tests intentionally skipped; safe Compose 20/20 passed.
- `pnpm run build` — passed for all buildable workspace packages. Existing sourcemap and bundle-size notices were non-fatal.
- `pnpm --filter @workspace/db db:validate-migrations` — repository inventory/journal passed: 93 SQL files, 62 executable entries, 31 historical/excluded. The disposable `push-force` database correctly reported `0/62` ledger rows; this is not historical or production migration evidence.
- Previously recorded PostgreSQL 17 integration evidence remains applicable and was not repeated: durable quote tenant/customer isolation, expiry, rollback, row locking and concurrent consumption; mixed-order atomicity and group/line isolation; CJ event isolation, rollback, locking and replay claiming.
- Release/rollback/smoke controller tests — 93/93 passed across production release, staging feature release, and safe-compose release suites.
- Focused ESLint on the five changed API files, `git diff --check`, and the commit-time lint ratchet — passed.

Staging handoff:

1. Build immutable API, Platform, and Migrator images from application commit `916d45434afd3dfa479291d809dac06f5d24d9c3`; record image digests, config digests, architecture, and revision labels.
2. Run the guarded staging preflight against the isolated staging target, validate exact migration lineage separately from this disposable push-force schema, retain a protected backup/restore rehearsal, and keep the current staging image digests as the rollback target.
3. Validate mixed Alavont/Lucifer Direct/CJ carts, immediate and scheduled pickup, trusted delivery/carrier paths configured for staging, cash rejection for courier/shipping groups, tenant/customer isolation, idempotent replay, inventory locking, derived group/parent status, Expo readability, Expo-only automatic ticketing, customer receipts, closeout, labels, and existing Alavont/CSR workflows.
4. Production remains gated on all staging checks, exact immutable image identities, production backup/restore and migration evidence, verified rollback identities, and supervised authorization. Credential-backed providers not configured on the staging path remain post-launch validation and are not claimed here.

### PayPal ambiguous HTTP mutation outcomes (2026-11-23)

- Classified HTTP 5xx responses to idempotent PayPal create, capture, and refund mutations as unknown outcomes because the provider may have committed the financial side effect before returning an error.
- Preserved definitive HTTP 422 declines, other HTTP rejection handling, and retryable read-only 5xx behavior. Callers retain the existing durable reconciliation state and PayPal idempotency identity for ambiguous mutations.
- This is synthetic mock-contract validation only. No PayPal credential-backed sandbox or live behavior is claimed.

Evidence:

- Focused Vitest: `paypal` provider — 1 file, 52 tests passed, including create, capture, and refund HTTP 5xx ambiguity plus read-only and definitive rejection classifications.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the PayPal provider and regression test with zero warnings — passed.
- `git diff --check` — passed.

### PayPal webhook verification result contract (2026-11-23)

- Restricted PayPal webhook verification responses to the reviewed `SUCCESS` and `FAILURE` results before they can influence authenticated event handling.
- Explicit provider verification failure remains a normal rejected signature, while missing, unknown, or non-string results now fail closed as invalid provider responses instead of being silently treated as ordinary verification failures.
- This is synthetic mock-contract validation only. No PayPal credential-backed sandbox or live webhook behavior is claimed.

Evidence:

- Focused Vitest: `paypal` provider — 1 file, 48 tests passed, including accepted success/failure results and rejection of malformed or unknown results.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the PayPal provider and regression test with zero warnings — passed.
- `git diff --check` — passed.

### PayPal OAuth token-lifetime contract (2026-11-23)

- Required a represented OAuth token lifetime, when supplied, to be a positive bounded integer before the access token can enter the in-memory cache.
- Zero, negative, fractional, non-finite, and excessive lifetimes now fail closed as invalid provider responses; the existing bounded fallback remains for valid minimal responses that omit the optional lifetime.
- This is synthetic mock-contract validation only. No PayPal credential-backed sandbox or live behavior is claimed.

Evidence:

- Focused Vitest: `paypal` provider — 1 file, 47 tests passed, including invalid represented OAuth lifetimes.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the PayPal provider and regression test with zero warnings — passed.
- `git diff --check` — passed.

### PayPal represented-money shape contract (2026-11-23)

- Required provider-represented order, capture, embedded-capture, and optional refund amounts to use a bounded non-negative decimal shape with at most two fractional digits and an uppercase three-letter currency code.
- Malformed numeric strings and currency codes now fail closed before entering local payment state or durable refund reconciliation. Valid but mismatched refund amounts remain preserved for the existing durable reconciliation path.
- This is synthetic mock-contract validation only. No PayPal credential-backed sandbox or live behavior is claimed.

Evidence:

- Focused Vitest: `paypal` provider — 1 file, 42 tests passed, including malformed order, capture, and refund monetary representations.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the PayPal provider and regression test with zero warnings — passed.
- `git diff --check` — passed.

### PayPal non-empty provider identity contract (2026-11-23)

- Required represented OAuth tokens and PayPal order, capture, related-order, and refund identities to contain non-whitespace data before they can enter local persistence or reconciliation.
- Blank provider identifiers now fail closed as invalid responses instead of becoming ambiguous durable keys or references.
- This is synthetic mock-contract validation only. No PayPal credential-backed sandbox or live behavior is claimed.

Evidence:

- Focused Vitest: `paypal` provider — 1 file, 36 tests passed, including rejection of blank order, capture, and refund identities.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the PayPal provider and regression test with zero warnings — passed.
- `git diff --check` — passed.

### PayPal lifecycle-state contract (2026-11-23)

- Restricted represented PayPal order and capture lifecycle values to the reviewed provider states before they can enter local payment or reconciliation logic.
- Unknown create, capture, embedded-capture, and capture-lookup states now fail closed as invalid provider responses instead of being propagated as authoritative provider state.
- This is synthetic mock-contract validation only. No PayPal credential-backed sandbox or live behavior is claimed.

Evidence:

- Focused Vitest: `paypal` provider — 1 file, 35 tests passed, including rejection of unknown order and capture lifecycle states.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the PayPal provider and regression test with zero warnings — passed.
- `git diff --check` — passed.

### PayPal singular financial representation binding (2026-11-23)

- Required create, order-lookup, and capture responses to represent exactly one purchase unit, matching the single server-authored purchase unit.
- Required represented capture collections to contain exactly one capture when present. Extra units or captures now fail closed instead of allowing the parser to select the first financial record and ignore ambiguous provider data.
- This is synthetic mock-contract validation only. No PayPal credential-backed sandbox or live behavior is claimed.

Evidence:

- Focused Vitest: `paypal` provider — 1 file, 34 tests passed, including rejection of extra represented purchase units and captures.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the PayPal provider and regression test with zero warnings — passed.
- `git diff --check` — passed.

### PayPal capture order identity binding (2026-11-23)

- Bound the represented capture response to the exact provider order requested by the server before returning a capture for local persistence.
- A syntactically valid capture response for a different PayPal order now fails closed as an invalid provider response; existing server-owned capture idempotency and durable reconciliation behavior remain unchanged.
- This is synthetic mock-contract validation only. No PayPal credential-backed sandbox or live behavior is claimed.

Evidence:

- Focused Vitest: `paypal` provider — 1 file, 33 tests passed, including mismatched capture-order identity.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the PayPal provider and regression test with zero warnings — passed.
- `git diff --check` — passed.

### PayPal create-order authority binding (2026-11-23)

- Bound the represented PayPal purchase unit to the exact server-authored internal order reference, amount, and currency before returning a provider order for local persistence.
- A syntactically valid create response that substitutes a different order reference or financial value now fails closed as an invalid provider response; existing server-owned request construction, idempotency identity, and approval-origin validation remain unchanged.
- This is synthetic mock-contract validation only. No PayPal credential-backed sandbox or live behavior is claimed.

Evidence:

- Focused Vitest: `paypal` provider — 1 file, 32 tests passed, including mismatched internal reference, amount, and currency representations.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the PayPal provider and regression test with zero warnings — passed.
- `git diff --check` — passed.

### PayPal read identity binding (2026-11-23)

- Bound order and capture lookup responses to the exact provider resource identity requested by the server. A syntactically valid response for a different PayPal order or capture now fails closed before reconciliation can attach it to local payment state.
- Existing server-owned lookup paths, response bounds, credential handling, and mutation idempotency behavior remain unchanged.
- This is synthetic mock-contract validation only. No PayPal credential-backed sandbox or live behavior is claimed.

Evidence:

- Focused Vitest: `paypal` provider — 1 file, 29 tests passed, including mismatched order and capture lookup identities.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the PayPal provider and regression test with zero warnings — passed.
- `git diff --check` — passed.

### PayPal ambiguous mutation outcome classification (2026-11-23)

- PayPal OAuth is now acquired before the payment request transport boundary, so authentication transport failures remain retryable provider errors and cannot be mistaken for an attempted payment mutation.
- Once idempotent create, capture, or refund work is handed to the transport, any connection rejection or timeout is classified as an unknown outcome. Callers must retain durable reconciliation state and use the existing PayPal idempotency identity rather than treating the mutation as definitely absent.
- Read-only provider lookup transport failures remain ordinary provider errors because they cannot create a remote financial side effect.
- This is synthetic mock-contract validation only. No PayPal credential-backed sandbox or live behavior is claimed.

Evidence:

- Focused Vitest: `paypal` provider — 1 file, 28 tests passed, including ambiguous mutating transport failure, pre-mutation OAuth failure, read-only lookup failure, idempotency headers, response bounds, and approval-origin validation.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the PayPal provider and regression test with zero warnings — passed.
- `git diff --check` — passed.

### PayPal approval redirect origin boundary (2026-11-23)

- Validated provider-supplied approval links before returning them to the browser. Sandbox orders may redirect only to the exact HTTPS `www.sandbox.paypal.com` origin, while live orders may redirect only to the exact HTTPS `www.paypal.com` origin.
- Rejected malformed URLs, cleartext URLs, lookalike subdomains, and unrelated hosts as invalid provider responses; server-owned API origins, amounts, and existing payment idempotency behavior remain unchanged.
- This is synthetic mock-contract validation only. No PayPal credential-backed sandbox or live behavior is claimed.

Evidence:

- Focused Vitest: `paypal` provider — 1 file, 26 tests passed, including configured sandbox/live approval origins and rejection of malicious redirect variants.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the PayPal provider and regression test with zero warnings — passed.
- `git diff --check` — passed.

### Bounded carrier adapter invocation (2026-11-23)

- Added a 15-second deadline around the reviewed server-side carrier quote adapter and passed an abort signal into the adapter contract so stalled provider work can be cancelled.
- A timed-out provider call fails closed with `CARRIER_PROVIDER_TIMEOUT` before quote validation or durable persistence; tenant, customer, cart, destination, pricing, and quote authority remain server-owned.
- This is synthetic mock-contract validation only. No production carrier selection or credential-backed carrier behavior is claimed.

Evidence:

- Focused Vitest: `carrierQuoteAdapter` — 1 file, 11 tests passed, including abort signaling, deterministic timeout classification, and proof that a stalled provider cannot persist a quote.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the carrier adapter and regression test with zero warnings — passed.
- `git diff --check` — passed.

### PostgreSQL CJ event reconciliation isolation and idempotency (2026-11-23)

- Added a disposable-database integration regression for durable CJ fulfillment events and verified the configured target is PostgreSQL 17.
- Verified the database rejects an event bound to another tenant's fulfillment, transaction rollback removes the event and restores fulfillment/group/parent state, and a row lock blocks a competing fulfillment writer.
- Verified two concurrent claims of one provider event identity produce exactly one durable event, then verified reconciliation-required provider, group, derived-parent, and processed-event state persists atomically.
- The disposable target initially lacked the latest CJ tables, so forward-only `0087_cj_fulfillment_events.sql` was applied transactionally before the passing test. This validates that migration SQL and the provisioned runtime schema only; it does not claim a historical migration ledger, production migration, or credential-backed provider behavior.

Evidence:

- `pnpm --filter @workspace/db exec tsx --test scripts/cj-fulfillment-events-postgres.test.ts` — 1 PostgreSQL integration test passed against PostgreSQL 17.
- `pnpm --filter @workspace/db exec tsc --noEmit` — passed.
- `git diff --check` — passed.
- Focused ESLint is unavailable for the standalone DB package because it has no ESLint dependency/configuration; the package TypeScript gate covers the added test.

### PostgreSQL mixed-order group atomicity and isolation (2026-11-23)

- Added a disposable-database integration regression for server-created mixed-order persistence and verified the configured target is PostgreSQL 17.
- Verified the database rejects a fulfillment group whose tenant differs from its parent order and rejects a line bound to a fulfillment group from a different parent order.
- Verified transaction rollback removes the parent order, group, and line together, while a committed mixed pickup/CJ shipping order retains two immutable groups with every line bound to its own group.
- The test creates uniquely named tenant/customer/catalog/order fixtures and removes them in cleanup. This validates the provisioned `push-force` runtime schema only; it does not claim a historical migration ledger or production migration evidence.

Evidence:

- `pnpm --filter @workspace/db exec tsx --test scripts/fulfillment-groups-postgres.test.ts` — 1 PostgreSQL integration test passed against PostgreSQL 17.
- `pnpm --filter @workspace/db exec tsc --noEmit` — passed.
- `git diff --check` — passed.
- Focused ESLint is unavailable for the standalone DB package because it has no ESLint dependency/configuration; the package TypeScript gate covers the added test.

### PostgreSQL durable checkout quote isolation and concurrency (2026-11-23)

- Added a disposable-database integration regression for the durable checkout quote authority boundary and verified the configured target is PostgreSQL 17.
- Verified tenant and customer cross-scope lookups fail closed, expired quotes cannot be selected, and a rolled-back consumption leaves the quote available.
- Verified row locks block a competing writer and that two concurrent conditional consumers produce exactly one success. A later replay cannot consume the quote again.
- The test creates uniquely named tenant/customer/quote fixtures and removes them in cleanup. This validates the provisioned `push-force` runtime schema only; it does not claim a historical migration ledger or production migration evidence.

Evidence:

- `pnpm --filter @workspace/db exec tsx --test scripts/checkout-quotes-postgres.test.ts` — 1 PostgreSQL integration test passed against PostgreSQL 17.
- `pnpm --filter @workspace/db exec tsc --noEmit` — passed.
- `git diff --check` — passed.
- Focused ESLint was unavailable for the standalone DB package because it has no ESLint dependency/configuration; the package TypeScript gate covers the added test.

### Bounded tenant-scoped CJ polling reconciliation (2026-11-23)

- Added a bounded server-only reconciliation service for pending or reconciliation-required CJ fulfillment identities. It selects at most 25 records from one trusted tenant scope and exposes no staff-authored status transition path.
- Provider polling loads only that tenant's encrypted Woo credentials and uses the existing DNS-checked, connect-time-pinned, timeout- and response-bounded transport.
- Strictly validates the provider order identity, supported status, and provider modification time, rejects identity mismatch, and routes every accepted snapshot through the same replay-safe event inbox, forward-only transition policy, CJ-only group mutation, and derived-parent transaction used by authenticated webhooks.
- Stable polling event identities make unchanged provider snapshots replay-safe, while `last_reconciled_at` records successful authoritative checks. Per-order provider failures remain isolated for a later bounded retry.
- This is synthetic contract validation only. No credential-backed CJ/Woo polling behavior is claimed.

Evidence:

- Focused Vitest: `cjFulfillmentReconciliation`, `cjFulfillmentEventProcessor`, and `cjFulfillmentEvents` — 3 files, 8 tests passed, covering strict snapshot parsing, Woo hold normalization, tenant/batch bounds, encrypted credential selection, pinned transport use, provider identity binding, durable event routing, and no staff impersonation path.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on reconciliation, event processing, and regression tests with zero warnings — passed.
- `git diff --check` — passed.

### Authenticated replay-safe CJ/Woo fulfillment events (2026-11-23)

- Extended the existing tenant-specific Woo HMAC boundary to accept signed `order.updated` events for mapped CJ fulfillment identities. Tenant scope comes only from the uniquely matched encrypted server configuration; event payloads cannot supply tenant, group, or parent-order authority.
- Added one transaction that locks the tenant/provider fulfillment identity, claims the payload-hashed event inbox, rejects event-ID payload mismatches, applies the forward-only CJ transition policy, updates only a CJ-owned group, derives the parent from every child group, and marks the event processed.
- Exact authenticated replays are idempotently acknowledged. Stale, regressive, conflicting terminal, hold, and failure states move the durable fulfillment/group/parent path to reconciliation rather than fabricating progress.
- Unmapped provider identities fail for retry and are never attached by payload data. Provider polling reconciliation and credential-backed CJ/Woo sandbox validation remain open; this is synthetic contract validation only.

Evidence:

- Focused Vitest: `cjFulfillmentEvents` and `cjFulfillmentEventProcessor` — 2 files, 6 tests passed, covering strict event authority, forward-only decisions, tenant signature routing, row locking, payload-hash replay checks, CJ-only group mutation, parent derivation, and atomic processed state.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the processor, signed webhook route, and regression test with zero warnings — passed.
- `git diff --check` — passed.

### CJ provider event transition policy (2026-11-23)

- Added a strict, bounded CJ event payload contract that accepts only provider event identity, type, order identity, status, and an optional offset-aware provider timestamp. Tenant and fulfillment authority cannot be supplied in the event payload.
- Mapped CJ states to the canonical fulfillment-group lifecycle. Provider hold/failure states escalate to reconciliation rather than fabricating successful fulfillment progress.
- Added forward-only event decisions: repeated status is idempotent, completed-to-refunded is allowed, and stale, regressive, or conflicting terminal events require reconciliation.
- This is synthetic policy validation only. Authenticated webhook ingestion, durable inbox claiming/payload-hash replay handling, transactional group/parent updates, and polling reconciliation remain open; no credential-backed CJ behavior is claimed.

Evidence:

- Focused Vitest: `cjFulfillmentEvents` — 1 file, 4 tests passed, covering strict payload authority, status mapping, forward/refund progress, idempotency, stale events, regressions, and terminal conflicts.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the policy and regression test with zero warnings — passed.
- `git diff --check` — passed.

### Durable CJ provider fulfillment event foundation (2026-11-23)

- Added forward-only migration `0087_cj_fulfillment_events.sql` and matching Drizzle schema for tenant/order/group-bound CJ provider order identities.
- Added a tenant-scoped, payload-hashed provider-event inbox with a unique provider event identity, immutable receipt timestamps, and explicit processing state needed for replay-safe event handling.
- Persisted bounded CJ provider and reconciliation states plus indexed reconciliation work. Composite foreign keys prevent an event or provider order from crossing tenant, parent-order, or server-created fulfillment-group boundaries.
- This increment establishes persistence only. Authenticated webhook ingestion, state transition policy, parent-status derivation, and provider polling reconciliation remain open; no credential-backed CJ behavior is claimed.

Evidence:

- Focused Vitest: `cj-fulfillment-schema-static` — 1 file, 1 test passed, covering tenant/order/group isolation, provider-order uniqueness, event idempotency, payload binding, and reconciliation state persistence.
- `pnpm run typecheck:libs` — passed.
- Focused ESLint on the regression test with zero warnings — passed.
- `git diff --check` — passed.

### Staff fulfillment-group authority and derived parent lifecycle (2026-11-23)

- Added a tenant/order/group-scoped staff transition path for server-created fulfillment groups. It row-locks the target group, applies the canonical lifecycle graph, derives the parent lifecycle from every child group, and persists the group and parent changes atomically.
- Staff may transition only Alavont and Lucifer Direct groups. CJ remains provider-managed, and the staff path fails closed rather than impersonating a CJ provider event.
- CSR transitions retain assigned active ready-shift authorization. Group completion retains payment-close and Uber-delivery completion gates; paid group cancellation remains restricted to the supported refund workflow.
- Group changes write a dedicated actor audit record and publish the derived parent update. Legacy parent fulfillment endpoints now reject grouped orders so child state cannot be bypassed.
- Provider-authenticated CJ event ingestion, event idempotency, and reconciliation remain open; this increment does not claim provider event behavior.

Evidence:

- Focused Vitest: `fulfillmentGroupLifecycle` — 1 file, 11 tests passed, covering provider ownership, legal transitions, mixed child-state parent derivation, tenant-scoped locking, audit, and legacy parent-mutation rejection source contracts.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the lifecycle policy, route, and regression test with zero warnings — passed.
- `git diff --check` — passed.

### Atomic Lucifer Direct carrier quote checkout binding (2026-11-23)

- Checkout quote creation now accepts an opaque carrier quote only for the server-derived Lucifer Direct group and revalidates tenant, customer, active lifecycle, expiry, trusted group cart fingerprint, and normalized destination address before including its fee in server totals.
- Carrier selection changes only the Lucifer Direct group; Alavont retains its existing pickup behavior and CJ remains customer-free standard shipping. Cash remains unavailable whenever the resulting cart contains carrier or shipping fulfillment.
- Order creation repeats the authority checks, requires the durable checkout snapshot to bind the same carrier quote and group plan, and atomically consumes the carrier quote beside the checkout quote, inventory/order work, and group persistence. A concurrent or replayed non-idempotent consumption cannot dispatch the same quote twice.
- The immutable carrier group stores the trusted full destination, durable quote identity, provider/service/fee/currency/expiry snapshot, and server-derived group amounts. No production carrier or credential-backed validation is claimed.

Evidence:

- Focused Vitest: `checkoutFulfillmentGroups` and `carrier-quotes-schema-static` — 2 files, 8 tests passed, covering carrier assignment only to Lucifer Direct, trusted mixed-cart grouping, cash policy, scoped quote validation, transactional consumption, and immutable group quote/destination persistence contracts.
- `pnpm run typecheck:libs` and `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the group planner, order route, and regressions with zero warnings — passed.
- `git diff --check` — passed.

### Authenticated Lucifer Direct carrier quote path (2026-11-23)

- Added a customer-checkout-authenticated carrier quote endpoint that re-normalizes the tenant catalog cart and selects only the server-derived Lucifer Direct group before invoking the carrier service.
- Tenant and customer scope come from authenticated server context; provider, group membership, current prices, cart fingerprint, and durable quote identity cannot be supplied by the client.
- The endpoint fails closed with `503 CARRIER_PROVIDER_UNAVAILABLE` until a reviewed process-level adapter is configured, and it returns only the existing bounded durable quote response.
- This increment does not select a production carrier, bind or consume a carrier quote during checkout, or claim credential-backed provider behavior.

Evidence:

- Focused Vitest: `carrierQuoteAdapter`, `checkoutFulfillmentGroups`, and `carrier-quotes-schema-static` — 3 files, 16 tests passed, covering fail-closed adapter configuration, trusted Lucifer Direct line selection, authenticated route registration, server scope, and no client provider authority.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the carrier service, grouping implementation, order route, and regressions with zero warnings — passed.
- `git diff --check` — passed.

### Trusted carrier adapter invocation and persistence boundary (2026-11-23)

- Added a server-only creation service that invokes a configured carrier adapter with the trusted cart fingerprint and destination, validates the response through the existing strict contract, and persists the resulting rate with authenticated tenant/customer scope.
- The adapter cannot author tenant, customer, cart, or destination authority. Invalid scope and malformed, expired, or otherwise rejected adapter responses fail before any durable write.
- The customer-facing result contains an opaque durable quote ID and the validated service, fee, currency, and expiry only.
- This increment does not expose a checkout route, select a production carrier, bind or consume a carrier quote, or claim credential-backed provider behavior.

Evidence:

- Focused Vitest: `carrierQuoteAdapter` — 1 file, 9 tests passed, including configured adapter invocation, trusted persistence, opaque identity, invalid scope, and no-write rejection behavior.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the adapter and regression test with zero warnings — passed.
- `git diff --check` — passed.

### Carrier adapter synthetic response contract (2026-11-23)

- Added a strict boundary for synthetic or sandbox Lucifer Direct carrier adapter responses before they can become durable checkout quote authority.
- Provider responses may supply only quote/service identity, fee, currency, expiry, and optional delivery estimate; the trusted server request context remains authoritative for the cart fingerprint and normalized destination snapshot.
- Rejected malformed or expanded payloads, negative/non-integer fees, invalid currency, unsafe configured provider identifiers, invalid destinations, expired quotes, and past delivery estimates.
- This increment validates the adapter response contract only. It does not call a carrier, persist a rate, bind checkout to a carrier quote, or claim credential-backed behavior.

Evidence:

- Focused Vitest: `carrierQuoteAdapter` — 1 file, 7 tests passed, covering accepted normalization and malformed, expanded, expired, and authority-crossing responses.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the adapter and regression test with zero warnings — passed.
- `git diff --check` — passed.

### Durable Lucifer Direct carrier quote authority foundation (2026-11-23)

- Added forward-only migration `0086_carrier_quotes.sql` and matching Drizzle schema for opaque carrier rates created only by a future trusted server adapter.
- Persisted tenant/customer scope, provider identity, immutable service and destination snapshots, cart fingerprint, fee, currency, expiry, and single-consumption state outside browser authority.
- Constrained non-negative fees, three-letter lowercase currency, valid lifecycle state, provider-quote uniqueness within a tenant, and indexed active checkout lookup scope.
- This increment does not create or validate carrier rates and does not claim any provider behavior. Checkout binding and a reviewed carrier adapter/mock contract remain open.

Evidence:

- Focused Vitest: `carrier-quotes-schema-static` — 1 file, 1 test passed, covering server-owned snapshots, tenant/customer lookup scope, expiry, uniqueness, and single-use lifecycle.
- `pnpm run typecheck:libs` — passed.
- Focused ESLint on the regression test with zero warnings — passed.
- Migration ledger inventory/journal classification — passed: 92 SQL files, 61 executable entries, 31 historical/excluded. The validator then stopped at its optional database comparison because the configured database lacks the repository baseline tables; no migration application is claimed.
- `git diff --check` — passed.

### Checkout quote binding for server-created fulfillment groups (2026-11-23)

- Checkout quote creation now plans fulfillment groups from trusted normalized catalog fields before accepting tender, rejecting cash for any courier or shipping group rather than deferring that decision until order creation.
- The durable quote snapshot and customer response include each server-created group's provider, method, and trimmed pickup or customer-address destination. The client supplies no authoritative group key, provider, or method.
- Order creation recomputes the same group choices from current trusted lines and requires an exact snapshot match, so changed destinations, group membership, methods, or providers stale the quote before payment/order persistence.
- The storefront now includes its current shipping address in quote requests, while the server enforces address-required/address-forbidden policy for mixed, delivery, shipping, and pickup-only quotes.

Evidence:

- Focused Vitest: `checkoutFulfillmentGroups` and `fulfillment-groups-schema-static` — 2 files, 4 tests passed, covering mixed pickup/shipping destination snapshots and the durable quote/order binding source contract.
- `pnpm --filter @workspace/api-server typecheck` and `pnpm --filter @workspace/platform typecheck` — passed.
- Focused ESLint on the API group planner, order route, storefront checkout, and regression tests with zero warnings — passed.
- `git diff --check` — passed.

### Server-created mixed-cart group writes (2026-11-23)

- Checkout now partitions normalized lines from trusted server catalog fields: Alavont local inventory, Lucifer Direct local inventory, and CJ/Woo supplier inventory. The client cannot submit a provider, inventory owner, origin, group key, or authoritative method.
- CJ lines are forced into customer-free `standard_shipping`; the selected eligible local method applies only to Alavont/Lucifer Direct groups. Cash is rejected whenever any group is courier or shipping, while existing Alavont pickup cash remains eligible.
- Order creation atomically inserts immutable group origin, destination, quote, fee/tip, allocated merchandise, tax, total, currency, and status snapshots, then binds every new order item to its server-created group inside the existing inventory/quote/idempotency transaction.
- Mixed pickup plus CJ shipping now requires a customer shipping address while preserving the local pickup destination snapshot and existing Alavont pickup scheduling behavior.

Evidence:

- Focused Vitest: `checkoutFulfillmentGroups` and `fulfillment-groups-schema-static` — 2 files, 3 tests passed, covering trusted mixed-cart partitioning, CJ shipping enforcement, cash eligibility, transactional group writes, and line binding.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the group planner, regression tests, and order route with zero warnings — passed.
- `git diff --check` — passed.

### Immutable mixed-cart fulfillment group persistence foundation (2026-11-23)

- Added forward-only migration `0085_order_fulfillment_groups.sql` and matching Drizzle schema for tenant/order-bound server-created fulfillment groups.
- Persisted immutable provider, inventory-owner, origin, method, destination, provider quote, merchandise, fee, tax, total, currency, tax, and status snapshots at group scope.
- Bound each grouped order line to both its parent order and group with a composite foreign key, preventing a line from referencing a group belonging to another order. The new line reference remains nullable solely to preserve historical orders during rollout.
- Constrained supported authoritative provider/method values and non-negative group amounts, including database enforcement that group total equals merchandise plus fee plus tax.
- This increment establishes persistence only; checkout grouping and writes are not yet enabled and remain first in the queue.

Evidence:

- Focused Vitest: `fulfillment-groups-schema-static` — 1 file, 1 test passed, covering tenant/order isolation, line/group order binding, provider/method policy, and legacy-history preservation.
- `pnpm run typecheck:libs` — passed.
- Focused ESLint on the regression test with zero warnings — passed.
- `git diff --check` — passed.
- Migration ledger inventory/journal classification — passed: 91 SQL files, 60 executable entries, 31 historical/excluded. Optional database comparison then stopped because the configured database is not the documented disposable baseline and lacks `users`, `tenants`, `orders`, `lab_tech_shifts`, and `print_jobs`; no PostgreSQL migration validation is claimed and the command was not retried.

### Server-authoritative catalog amount writes (2026-11-23)

- Applied one catalog amount policy to both admin create and update writes: base, comparison, regular, and employee prices must be greater than zero when supplied, while cost basis may be zero but not negative.
- Preserved nullable optional amounts and existing Alavont catalog fields while preventing a client from persisting zero or negative selling prices through the update path.

Evidence:

- Focused Vitest: `catalogPricing` — 1 file, 7 tests passed, including create/update route enforcement and every governed amount boundary.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the changed catalog pricing implementation, route, and regression test with zero warnings — passed.
- `git diff --check` — passed.

### PayPal bounded synthetic provider responses (2026-11-23)

- Bounded OAuth and authenticated PayPal JSON responses to 1 MiB, rejecting declared or streamed oversize bodies before provider data is trusted.
- Classified empty, malformed, array, and oversized provider payloads as invalid responses without exposing response bodies or credentials.
- This is synthetic mock-contract validation only. No PayPal credential-backed sandbox behavior is claimed.

Evidence:

- Focused Vitest: `paypal` provider — 1 file, 21 tests passed, including declared-oversize and malformed-body rejection.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the changed provider and regression test with zero warnings — passed.
- `git diff --check` — passed.

### Uber dispatch tenant isolation and synthetic path contract (2026-11-23)

- Bound the dispatch-time customer contact lookup to both the order tenant and customer identity, preventing a same-ID user in another tenant from supplying courier contact data.
- Encoded the server-owned Uber customer identity in the delivery-creation path consistently with quote, lookup, and cancellation requests.
- This is synthetic mock-contract validation only. No Uber credential-backed dispatch or sandbox behavior is claimed.

Evidence:

- Focused Vitest: `uberDirect` — 1 file, 11 tests passed, including the tenant/customer lookup source contract and encoded synthetic provider customer path.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the changed Uber provider, fulfillment, and regression test files with zero warnings — passed.
- `git diff --check` — passed.

### CJ/Woo provider mock contract and outbound credential boundary (2026-11-23)

- Routed the enabled WooCommerce order writer used for CJ Dropshipping synchronization through the existing DNS-checked, connect-time-pinned HTTPS transport. Unsafe origins, private/documentation addresses, redirects, oversized responses, and timeouts now fail closed before provider credentials can be forwarded.
- Extended the shared transport contract with bounded `GET`/`POST` request support while preserving the existing read-only integration callers.
- Removed untrusted provider response bodies from dispatch errors and now reject missing, non-integer, or non-positive provider order identities.
- This is synthetic mock-contract validation only. No CJ/Woo credential-backed dispatch or provider behavior is claimed.

Evidence:

- Focused Vitest: `wooSafeHttp` — 1 file, 37 tests passed, including a synthetic POST body contract and proof that the dispatch writer rejects a private origin before any global fetch call.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the changed transport, dispatch client, and regression test with zero warnings — passed.
- `git diff --check` — passed.

### Catalog lifecycle availability diagnostics (2026-11-23)

- Corrected the server-owned admin lifecycle projection so an explicitly unavailable catalog item reports `unavailable_hidden` instead of the misleading `customer_visible` state.
- Preserved the more restrictive archived and compliance-hold precedence, customer eligibility filtering, sellability behavior, and Alavont presentation fields.

Evidence:

- Focused Vitest: `catalog-customer-visibility` — 1 file, 30 tests passed, including tenant isolation, restricted-row filtering, optional-schema failure diagnostics, inventory availability, and the corrected unavailable lifecycle state.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the changed catalog route and regression test with zero warnings — passed.
- `git diff --check` — passed.

### Expo readability and affected-workflow-only printing (2026-11-23)

- Increased every operational Expo ticket text line to the thermal printer's double-height mode while retaining normal character width for item-name capacity; the order number remains double-width and double-height.
- Automatic order placement now queues the customer receipt (when authorized by the existing controls) and the affected order's Expo ticket only. It no longer creates the separate work/preparation ticket for that event.
- Preserved the explicit work-ticket document builder/catalogue for other authorized workflows, and did not change customer receipts, cash-closeout documents, labels, shift documents, or other document types.
- Preserved Alavont-only staff-ticket product identity and existing tenant, location, shift, routing, and idempotency behavior.

Evidence:

- Focused Vitest: `printDocuments` and `receipt-templates-routes` — 2 files, 35 tests passed. The render regression asserts all Expo operational text is `tall`/`large`, the encoded ESC/POS output contains double-height and double-size commands, both 50mm and 80mm layouts remain width-safe, and the automatic-order source contract includes Expo but excludes work/prep tickets.
- `pnpm --filter @workspace/api-server typecheck` — passed.
- Focused ESLint on the changed print implementation and tests with zero warnings — passed.
- `git diff --check` — passed.

### Durable tenant/customer-scoped checkout quotes (2026-11-23)

- Added forward-only migration `0084_durable_checkout_quotes.sql` and Drizzle schema for opaque, expiring checkout quote records.
- `/api/checkout/quote` persists the server-derived cart fingerprint, location, tax configuration, tax calculation, tender, fulfillment method, provider quote identity, and pickup selection. The existing `checkoutTaxQuoteToken` response field is preserved, but now carries an opaque database identity rather than client-portable financial authority.
- `/api/orders` requires the record to match the authenticated tenant and customer plus current server-recomputed catalog, tax, tender, fulfillment, delivery-quote, and pickup inputs.
- Order creation atomically changes the quote from `quoted` to `consumed` in the same transaction; concurrent or repeated non-idempotent consumption fails closed with `CHECKOUT_QUOTE_STALE`.
- Existing conversion snapshots and Alavont cart/order naming behavior were preserved.

Evidence:

- `pnpm run typecheck:libs` — pass.
- `pnpm --filter @workspace/api-server typecheck` — pass after referenced libraries were built.
- Focused Vitest: `durable-checkout-quotes-static`, `checkoutConversionGate`, and `order-endpoints-sse` — 3 files, 42 tests passed. This includes the Alavont-shaped SKU checkout regression.
- Focused ESLint on the changed order route and tests — pass with zero warnings.
- Migration ledger inventory/journal classification — pass: 90 SQL files, 59 executable entries, 31 historical/excluded. The command then correctly stopped before database comparison because `DATABASE_URL` is unset.
- PostgreSQL HTTP integration was not claimed: this checkout has no `DATABASE_URL`.

### Archived-catalog purge dry-run preparation (2026-11-23)

- Added a strictly read-only PostgreSQL report for archived catalog rows, with optional positive-integer tenant scope.
- Discovers catalog-reference columns from PostgreSQL metadata, safely quotes discovered identifiers, counts tenant-matched historical references, and blocks referenced rows from purge eligibility.
- Flags unprotected catalog-reference columns for historical-reference rehoming and manual schema-owner review.
- Added operator documentation that explicitly requires immutable snapshots, backup/restore rehearsal, rollback planning, and separate approval before any destructive purge.
- No deletion, update, production query, or destructive migration was executed.

Evidence:

- `pnpm --filter @workspace/scripts exec tsx --test src/catalog-archive-dry-run.test.ts` — 2 tests passed.
- `pnpm --filter @workspace/scripts typecheck` — passed.
- `git diff --check` — passed.
- Runtime PostgreSQL report execution remains open because the isolated checkout has no `DATABASE_URL`.

## Priority queue

1. Supervised staging release of exact application commit `916d45434afd3dfa479291d809dac06f5d24d9c3`, followed by the staging validation and evidence steps above. This worker does not deploy.
2. Production release only after every staging, migration, backup/restore, rollback, smoke, provider-path, and authorization gate required for the configured release has passed.

## Post-launch work (excluded from this candidate)

- Additional credential-backed or speculative provider-contract coverage beyond the configured staging path.
- Additional catalogue hardening and regression expansion not required by a staging defect.
- Archived-catalog cleanup, deletion, or historical-reference rehoming. No purge is authorized in this release.

## External validation still open

- PayPal/Uber credential-backed sandbox verification.
- PayPal/CJ/Uber credential-backed sandbox verification remains external; synthetic contracts may continue without credentials.


### Order-card and supervisor editing recovery (2026-12-01)

- Prepared card item quantities, names and line totals; date/time, selected tender and fulfillment badges; cash input and canonical closeout action. Staff queue includes all nonterminal orders, including unpaid digital orders; payment verification still gates fulfillment.
- Added supervisor/admin operational editing directly on cards and order detail, including closed-order correction notes and open-order ready time. Edits require a reason and expected revision, tenant scope, advisory/row locks, and an atomic before/after audit record. Closed order state and financial snapshots remain intact.
- Added supervisor access to the existing routing/ETA controls. Detail API contract accepts the operational in_progress state.
- Quantity changes, adding/removing items, tender switching, reopening financial settlement, and the six historical cash recoveries are NOT completed by this editor. They require an audited correction/replacement workflow, provider reconciliation where applicable, and accountable cash handling without rewriting finalized shift totals or immutable tax records.
- Production was verified still on c9fd457c when this work began. These source changes are not yet deployed; do not describe them as live until verified after staged release.


### Supervisor item, quantity and status corrections (V2.2.13 candidate)

- Added local-pickup unpaid-order product search, add/remove, editable quantities, tender selection, pickup selection and server-priced review directly in the order editor. Saving creates an audited replacement and cancels the original in one transaction, preserving the original items, prices and tax snapshots. No payment is collected by an edit.
- The canonical checkout conversion, quote, tax, catalog eligibility, employee pricing and inventory reservation pipeline remains authoritative. The original stock hold is released only inside the same transaction that reserves the replacement; a failure rolls back both. Original-order locks, expected revision checks, and persisted conversion-token replay prevent duplicate corrections and concurrent payment races.
- Added supervisor/admin cancel, void, archive, paid completion and reconciliation status controls with reason and confirmation. Cancellation/voiding require an unpaid order without collection/provider records; completion requires verified settlement and courier completion. Paid orders use the existing item refund workflow, now accessible in the same editor, with stable retry keys. Additional paid items use a new sale. Provider-dispatched, shipping, Customer Credit and paid historical records are protected from direct rewriting.
- These changes are not yet deployed. Database-backed rollback/concurrency checks and staged release verification are pending. No historical order was closed and no printer/drawer setting was changed by this feature work.


### Product correction search follow-up (V2.2.14 candidate)

- The production-schema read check found that option prices live on `catalog_items`, not `catalogue_options`. Corrected the query to use the catalog price while retaining the sellable option ID. Final checkout still recomputes sale/employee discounts and all totals.
- Moved the exact search query into a shared helper and added a PostgreSQL-backed test for returned options, pricing, tenant isolation and literal search input. This prevents the simulated-browser API fixture from masking a real query error.
- V2.2.13 source `6347bd6d` deployed successfully in run `46811851011`, but its product search needed this follow-up. Do not claim the add-products feature complete until this fix is verified and deployed.


### Supervisor correction production verification (2026-12-01 Pacific)

- V2.2.14 source `ad81a23ff019121d434b169a61e0f8f939c74baf`, tree `cc7b312f0ff2bc292a5f1662a9fdb40c79befe4f`, deployed successfully through workflow `46815013778` after staging `46813338655` and production preflight `46813954630` passed. This supersedes the candidate/pending deployment notes above for this feature.
- Production public health returned that exact source; live served assets contained V2.2.14, Products and quantities, Save corrected order, and Apply order status. Production smoke checks passed health, homepage, sign-in, POS shell, public catalog, authorization gates, and tenant PayPal readiness, with no sanitized log errors. The controller used its verified post-migration resume path and existing completed snapshot/restore checkpoints; this release adds no migration.
- Full API suite: 192 files and 1,823 tests passed; 159 tests skipped. PostgreSQL-backed correction tests exercise rollback, reservations, concurrency, tenant/customer isolation, and the exact catalog search helper. Browser tests using synthetic API fixtures passed product add/remove, quantity increase/decrease, option identity, review/save/navigation, status confirmation, mobile overflow, refund retry identity, and zero page errors. The search query was separately checked read-only against the production schema.
- Unpaid local-pickup corrections create an audited replacement and cancel the original. Paid, unresolved-provider, credit, shipping and dispatched orders retain financial/provider safeguards. No historical orders were settled by this deployment, and no printer/drawer setting or physical drawer operation was changed or verified.


### ADI-backed Zappy with live CSR assistance (requested 2026-12-01)

- Prepared `docs/ZAPPY_ADI_CSR_HANDOFF.md`: copyable ADI system instructions, staff inbox at the top of Orders, human takeover/pause/return, verified knowledge review, secure integration contract, and release acceptance checks.
- Not implemented or deployed by this documentation change. Inspected source still calls the existing AI provider; no ADI endpoint configuration or persisted customer/CSR messaging was found. Server inspection found an old `adi-handoff` directory and stopped `adi-myorder-validation-db`, not a confirmed running ADI API endpoint. Claude's actual service URL/protocol and branch remain integration dependencies. Do not invent a service port or mark this feature complete.


### Payment incident closure and customer amounts owed (2026-12-02; V2.2.15 candidate)

- At the owner's explicit direction, closed production ordering until further notice. The audited closure setting was saved with prior windows and verified through `/api/public/storefront-closure`. No orders, payments, cash totals or historical shifts were rewritten. Reopening requires the owner.
- Implemented separate `amount_owed` tracking, signed balance display, reason-required audited adjustments and debt-first repayment allocation. Existing reserved funds stay backed; refunds credited to the account reduce debt first. New order placement is blocked for every tender/delegated customer while debt remains, including debt added after quoting.
- Added migration 0091: default-zero nonnegative `customer_credit_accounts.amount_owed`; no existing balances are changed and no guessed debts are seeded. Added explicit customer/staff notices and stable retry identities.
- Local focused account/order tests, API/platform typechecks and lint passed. Broader API run had 1,831 passing tests and one printing connection reset; all 50 affected printing tests passed on rerun. Disposable PostgreSQL and assembled-app gate tests are required in CI before release. Staging and production migration/deployment remain pending; do not describe this as live.
- PayPal investigation is separate: some captured payments succeeded, some attempts remained CREATED/APPROVED, one provider capture was DECLINED, and multiple old provider references return NOT_FOUND. These do not prove absence of every real-world payment. Found that the unresolved-attempt rejection precedes the intended existing-session resume branch; recovery repair remains pending. Installing SDK v6 alone is not evidence of end-to-end correctness.


### PayPal retry/recovery repair (V2.2.16 candidate; not deployed)

- Reproduced the existing-session recovery bug with a behavioral test: a browser retry with a different local request key was rejected before the active-provider-order resume code could execute. The test fails on the prior source and passes on the repair.
- Resume only a server-owned CREATED attempt whose live provider GET confirms matching ID, amount, currency, environment and no capture. Recheck inventory reservations; reuse the same attempt/provider identity and never issue a second provider-create or capture during recovery. APPROVED, capturing, ambiguous, completed, unavailable or mismatched references remain protected for reconciliation; a 404 never authorizes a new charge.
- Browser storage failures no longer interrupt provider approval or hide an already-successful capture. Added a DOM approval-to-capture regression with storage blocked. Customer tracking no longer calls unpaid digital orders ready for pickup, even when historical fulfillment state says ready; paid, cash-on-pickup and cancellation behavior stays distinct.
- These are verified local regression repairs, not a claim that every historical failure has one cause or that SDK v6 end-to-end live/sandbox validation is complete. Store remains closed. No historical payment was retried, charged, marked paid or entered as debt.


### V2.2.15 production verification (2026-12-02)

- Source `9c7383d6822ffc8b658c83a80b611da021511dcc` deployed successfully in production workflow `46869584903` after staging migration/deploy `46868580112` and production preflight `46868586125` passed. Owner explicitly authorized migration 0091 on both environments. This supersedes the pending-deployment notes above for customer amounts owed.
- Fresh production snapshot, snapshot verification, isolated restore rehearsal, migration and physical schema checks passed. Direct read-only verification confirmed 66 journal rows, the non-null numeric amount_owed column defaulting to zero, 50 preserved credit accounts and no seeded debts. Public health returned the exact source. Served assets contained V2.2.15, Customer Credit & Amounts Owed, the server-balance-block code and Closed until further notice.
- Browser checks using synthetic API data passed negative entry, repayment, stable retry key, indefinite closure wording, mobile width 375 and no page errors. Real PostgreSQL/assembled-app debt tests and the complete source CI passed before release.
- Production remains closed until the owner authorizes reopening. No historical orders were settled, no PayPal payment was retried and no unsaved debt was invented. PayPal recovery repair remains a separate V2.2.16 candidate.


### V2.2.16 PayPal recovery production verification (2026-12-02)

- Source `97c221942b56032218fafffa41c9bd0867d6392a`, tree `e198e843d9b7090c8477ca62506d6b93ae1afd52`, deployed successfully in workflow `46878578031`. Source CI `46875201713`, staging deploy `46875585390`, immutable image build `46875297209`, and production preflight `46877353612` passed. This supersedes the V2.2.16 candidate/pending notes above for the scoped recovery repairs.
- Owner confirmed a real PayPal sandbox checkout completed and the staging order became Paid before production promotion. Automated backend and browser tests passed, including the retry regression (which fails on prior code), storage-blocked approval/capture, and unpaid customer pickup messaging.
- Production took a fresh snapshot, verified it, and completed an isolated restore rehearsal even though migration 0091 was already applied. Migration/physical schema validation and production smoke passed; no new migration was required. Public health returned the exact deployed source, with homepage/sign-in/POS shell/auth/ledger/log checks passing and tenant PayPal readiness verified.
- Served production assets were checked for V2.2.16, unpaid pickup restrictions, and amounts-owed UI. The public closure remains active until further notice. Customer amounts owed and the order block from V2.2.15 are retained. No historical payment was charged/retried or automatically classified as paid/cash/debt by this work.
- Historical missing provider references and delivered-but-unsettled orders still require matching against actual PayPal transactions or verified cash receipts. These specific application defects and a successful sandbox flow do not establish one cause for every historical checkout failure. Owner authorization is required to reopen the store.


### Close for payment review (2026-12-02; local candidate, not deployed)

- Added a reason-required, explicitly acknowledged supervisor/admin action for unpaid local pickup checks. It changes operational status/routing only, retaining financial totals, payment status, attempts, captures, credit, inventory records and assignments. Audit insertion and the closure share a transaction, tenant/order advisory lock and row lock; stale revisions are rejected and replay does not duplicate the audit.
- Review closures leave active queue/delayed work and remain accessible in the supervisor Orders → Payment review archive, with bounded cursor pagination. Customer views show unresolved payment review instead of pickup promises. Existing payment initiation, cash closeout, item correction, reassignment and fulfillment paths reject the closed state. Reconciliation reports provider status without settlement, stock movement or reopening; existing webhook evidence remains available.
- No new schema migration. No provider charge/refund, receipt/drawer trigger, live-order mutation or deployment performed. Existing reservation expiry rules continue; closure itself neither releases nor consumes stock. Courier/shipping/provider-managed orders and settled payments remain in their supported workflows.
- Verification and release limitations: see `docs/PAYMENT_REVIEW_CLOSURE.md`. Actual PostgreSQL concurrency/rollback and staging user-flow validation remain release gates, not completed local checks.


### V2.2.17 payment-review closure production verification (2026-12-02)

- Source `04f7b7ab28b7a9581f3c8960e14fae32fc17155f`, tree `6750fa5d5a5fe161eccbfb244ee8eb0ef92ab3ab`, deployed successfully in production workflow `46997469308` after source CI `46994930542`, image build `46995586794`, staging `46995320702` and production preflight `46996089369` passed. This supersedes the local candidate/not-deployed notes for this feature.
- Fresh production snapshot, snapshot verification, isolated restore rehearsal, schema verification and startup/smoke checks passed. No new migration was needed. Production health returned the exact source; served assets included V2.2.17, Close for payment review, the review archive and explicit acknowledgement.
- CI passed 1,893 API tests plus separate PostgreSQL tests, including all four new closure/concurrency/audit regressions. Staging origin identity and unauthenticated archive rejection were independently checked. Browser sign-in/Cloudflare challenges prevented a hands-on authenticated live-order interaction; no such interaction is claimed.
- Deployment did not close or settle any historical checks. Payment amounts, attempts, captures, cash and inventory records remain intact. See `PAYMENT_REVIEW_CLOSURE.md` for evidence, workflow links and limitations.


### Payment evidence and Payments v2 decline visibility (V2.2.18 candidate)

- Staff order cards, the review archive and authorized order details now show the recorded checkout label, available funding source, provider order reference, capture/transaction references and verified webhook capture references. Missing funding methods and references remain explicitly unknown. Provider order creation/approval is not shown as completed payment.
- Payment metadata is tenant scoped and staff only. Order-detail CSR exposure is limited to assigned or unassigned-general-queue work; customer responses omit the staff evidence. Reads are batched, locally sourced and bounded; rendering performs no provider call or financial mutation.
- Added the documented Payments v2 `PAYMENT.CAPTURE.DECLINED` and `PAYMENT.CAPTURE.PENDING` event names to verified processing. Capture identity/amount/currency are checked through the existing provider read. The event is recorded for reconciliation without charging, refunding, completing fulfillment or marking the order paid; delayed notifications cannot downgrade settled attempts.
- Private per-order production findings are kept outside the repository. They show where available evidence stops; unavailable historical provider references cannot be turned into verified payments by this change. SDK v6 callbacks and capture flow were compared with official documentation. No historical payment was retried, charged, refunded, settled or reclassified during the audit.
- Validation: local complete API suite 1,900 passed, 173 skipped; six card-rendering tests passed; workspace typecheck and lint passed. Added disposable PostgreSQL latest-attempt/tenant-isolation tests to CI. Release validation and rollout remain pending until separately recorded.
