# Staff payment evidence and declined-capture visibility

V2.2.18 candidate. This document describes application changes, not a certification that historical unpaid orders were paid.

Staff order cards and authorized order details display the checkout selection, recorded funding source when available, latest provider order ID, local capture/transaction references with their recorded state, and capture references from verified processed webhooks. An unknown funding source is shown explicitly: a generic PayPal checkout label cannot identify the wallet or card selected inside the provider experience. An order ID does not establish capture or receipt of money.

Evidence is read from local records only. Staff lists use batched queries, split into groups of 500 order IDs. Each query is tenant scoped and captures/events are restricted to the selected attempt IDs. Customer responses omit staff evidence; unrelated CSR detail lookups do not gain financial references. References are rendered as escaped text, including on narrow screens. API schemas and generated types describe the optional staff projection.

The deployed webhook allowlist recognised PAYMENT.CAPTURE.DENIED, while PayPal documents PAYMENT.CAPTURE.DECLINED for Payments v2 and DENIED for v1. The candidate recognises DECLINED and PENDING through the existing signature verification and authoritative capture lookup. It records the event and marks an unsettled attempt for review. It does not initiate a payment or refund, mark an order paid, move inventory or start fulfillment. Existing settled-attempt guards and replay handling remain in force.

## Verified flow and limits

- Wallet and Venmo: eligible payment session → server-created provider order → buyer approval callback → server capture → verified completed capture.
- Hosted card: secure hosted submit result bound to the expected provider order → server capture.
- Apple Pay: merchant validation → wallet confirmation → server capture.
- Google Pay: eligible wallet configuration → payment authorization callback → provider confirmation/payer action where required → server capture.
- The application uses CAPTURE intent. A separate AUTHORIZE integration has an authorization resource and a limited capture window. Transferring available PayPal balance to a bank is separate from completing a checkout.
- Initialization and unit tests do not prove what happened in a historical browser. A provider 404 with current credentials cannot establish the absence of a payment. Historical funding sources that were not retained cannot be guessed. Unavailable provider references require comparison with the merchant account and provider support.

## Verification

Local complete API suite: 1,900 passed, 173 skipped. Focused card rendering: six passed. Focused webhook tests check idempotent recording of signed v2 decline/pending events, no provider-create/capture call, no order update, and preservation of an already captured attempt after a delayed decline. Endpoint tests cover staff visibility, customer omission, other-tenant exclusion, unrelated CSR omission and explicit unknown data. Typecheck and lint passed. Disposable PostgreSQL tests in CI validate actual latest-attempt selection, capture/event references, tenant scoping and unchanged order accounting. Final CI and deployment evidence belongs in the completion tracker.

## Sources

- [JavaScript SDK v6 reference](https://developer.paypal.com/sdk/js/reference/)
- [Orders API flow](https://developer.paypal.com/api/rest/integration/orders-api/)
- [Payments v2 and v1 webhook event names](https://developer.paypal.com/api/rest/webhooks/event-names/)
- [Delayed authorization capture](https://developer.paypal.com/checkout/delay-capture/)
- [Transfers from PayPal to a bank](https://www.paypal.com/us/cshelp/article/how-do-i-get-money-out-of-my-paypal-account-help394)
