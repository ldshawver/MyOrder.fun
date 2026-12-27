# Browser-origin and cookie-session request protection

## Incident evidence and limits

The live f2795d16 application configured credentialed CORS with
`origin: true`. Read-only public checks confirmed:
- GET /api/health with Origin https://untrusted-example.invalid returned
  200, Access-Control-Allow-Origin reflected that origin, and
  Access-Control-Allow-Credentials: true.
- OPTIONS /api/orders requesting POST with content-type,authorization
  returned 204 with the same arbitrary reflected origin and credentials.
- The trusted https://myorder.fun origin behaved identically.

No authenticated account-data disclosure or unauthorized mutation was
established. This fix removes the permissive policy and adds independent
browser provenance checks before mutation, rather than claiming a breach.

## Production, staging and development configuration

The API chooses its own fixed browser origin policy by NODE_ENV:
- production: https://myorder.fun only. The live ingress also declares
  www.myorder.fun, but public DNS did not resolve that hostname; it is
  not a currently verified browser origin. Add explicitly after any
  future domain rollout validation, not via arbitrary Host reflection.
- staging: https://staging.myorder.fun only (guarded behind Access).
- development/test: https://dev.myorder.fun and known loopback Vite
  5173 / Docker dev ingress 18081 origins (localhost and 127.0.0.1).
  Optional MYORDER_BROWSER_ORIGINS accepts comma-separated exact,
  canonical HTTPS or HTTP loopback origins only in dev/test.
- An unknown environment has no browser origin permission. A dev
  override is ignored in production and staging. No deployment-secret,
  Clerk, Cloudflare, database or migration configuration change is
  required for the current verified production/staging hostnames.

The existing PWA/register serves from the same MyOrder origin and keeps
its current authentication and tenant checks. Server/CI/print integration
requests without Origin, cookies or browser fetch metadata retain their
existing endpoint auth and signature enforcement; an Origin header is
never a credential.

## Boundary behavior

Foreign, opaque/null, lookalike and malformed explicit browser Origin
requests receive a non-cacheable 403 before Clerk proxy, body parser or
app route; no CORS permissions are returned. Trusted origins can receive
credentialed CORS and preflight. No-Origin health probes and integrations
receive no CORS headers. Cookie-bearing or clearly browser-mediated
unsafe methods require an exact permitted Origin, or an exact URL
origin from Referer when Origin is absent. A Bearer header cannot bypass this rule when any cookie is present;
Host and forwarded host never grant trust. Explicit cookie-free Bearer
requests still reach downstream token validation when Origin is absent,
including same-origin service clients with fetch metadata.

Clerk proxy is included in the same early boundary; its upstream CORS
headers are removed so the API owns response permission. OAuth GET
callback/navigation remains functional. The documented Apple form_post
navigation is narrowly permitted only on exact Clerk callback path,
Apple identity origin (or matching referrer if Origin absent), actual
document navigation and form encoding; no foreign CORS permission or
app-route bypass, and Clerk still validates OAuth code/state. Its raw
form content headers are preserved. See official documentation:
- https://clerk.com/docs/guides/dashboard/dns-domains/proxy-fapi
- https://clerk.com/docs/guides/development/making-requests
- https://developer.apple.com/documentation/signinwithapple/incorporating-sign-in-with-apple-into-other-platforms

Provider callbacks have no broad origin-policy exception. Cookie-free
server webhook requests without Origin reach their existing exact-path
signature checks (including raw bytes), and invalid signatures still fail.
No real payment/webhook or customer-account action is needed to test this.

## Acceptance

Run focused middleware/real assembled-app/Clerk proxy/webhook tests,
disposable checkout regression and full CI. Chromium loopback-only
regression: from artifacts/platform, pnpm exec playwright test
--config playwright.origin-policy.config.mjs. It confirms same-site,
different-origin cookies really reach the boundary and cannot read or
mutate data; trusted same-origin request succeeds.

After guarded staging, verify public host identity (if Access blocks
the unauthenticated test, test the exact guarded origin) and check:
- untrusted Origin GET /api/health and OPTIONS /api/orders return 403,
  no Access-Control-Allow-Origin/Credentials/Methods/Headers;
- allowed staging origin receives only its own ACAO and ACAC, and
  originless read-only health still returns 200;
- same-origin approved staging synthetic login/session touch and POS
  UI remain usable; test cookie mutation only against isolated fixtures,
  never a real customer/order; signed provider callbacks remain
  independently authenticated. Do not send real payments.

After explicitly authorized production release, repeat passive foreign
and trusted Origin health/preflight checks against the exact live build.
No authenticated data-access or financial write is needed for this proof.
