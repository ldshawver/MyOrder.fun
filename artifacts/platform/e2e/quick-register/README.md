# Speed Order · fixture preview

This branch contains a standalone interaction study. It does not mount a route on the live platform. Open index.html from the preview artifact for the register alone. Customer display pairing requires the isolated browser harness. No sale, charge, stock movement, approval, receipt or printer action exists in the fixture.

From artifacts/platform with workspace dependencies and Playwright Chromium installed, run

```sh
PLAYWRIGHT_BASE_URL=http://127.0.0.1 pnpm exec playwright test --no-deps --project=chromium --reporter=list e2e/quick-register/register.spec.mjs
```

The harness binds a random loopback port and injects a synthetic staff session into one browser context. A second context uses only an opaque display cookie. The customer view receives item names, counts, unit amounts and totals from a fixed product list. The thank-you transition is a test-only callback with no HTTP route. Never connect the fixture to production or expose it to a LAN.

## Register behavior

Use MyOrder local items only. Keep existing zero-based positions 0 through 8 and append 9 through 11. The sample editor adjusts memory only. For each view, reserve eligible pins, fill holes with remaining products by descending paid units over 30 days, break ties by ascending item ID, then show up to 12. The register uses synthetic ranks and a sample tax rate. Real taxes, availability, sales, membership and payment must come from the online service. The production nine-position API has not been changed.

Shift Info maps to /staff, Orders to /staff/orders, Zappy to /ai-concierge and CSR Settings to /csr-settings. The prototype shows those destinations without navigating outside the fixture.

## Before integration

Use the existing protected React route and server permissions. Keep the current sale as one source of truth. Authenticate the staff assignment on the server, scope the display to an active register and sale, require TLS and secure cookies, expire unused codes after 60 seconds, limit guesses and revoke on handoff, shift end or sign-out. Bind success solely to committed verified backend events. Cache only versioned public UI assets. No offline sales. Validate real terminations, multi-device reconnection, privacy and native resolution on isolated hardware before release.
