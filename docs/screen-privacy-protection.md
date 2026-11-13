# Screen Privacy Protection

Screen Privacy Protection is an opt-in, tenant-scoped browser capture lock. The database default is `off`, including for existing tenants.

## Policy modes

- `off`: capture signals never conceal application content.
- `sensitive`: protects checkout/cart, orders, dashboard, shift/POS, notifications, account/profile/credit, CSR settings, and administrative screens containing customer, inventory, employee, settings, receipt, closeout, or report data.
- `all`: protects every authenticated MyOrder.fun application screen inside the application shell. Public pages, sign-in, and registration are outside the protected shell.

Only an authenticated tenant administrator with `settings.manage_tenant` permission can update the policy. The API derives tenant and role context from the authenticated database user; request bodies cannot select a tenant or role. Changes are audited.

## Web/PWA detection boundary

The web detector observes `MediaStreamTrack` objects returned by `navigator.mediaDevices.getDisplayMedia()` when capture is initiated through MyOrder.fun's own browser capture workflow. It locks when a returned video track is live and does not unlock on button activation alone. **Check Again** re-reads the track's current `readyState`; the page is restored only when no tracked capture remains live.

The detector requests display video only (`audio: false`). It never requests webcam or microphone permission, scans processes, fingerprints software, or collects capture content. Audit events contain only the event type and application route.

The `CaptureDetectionAdapter` interface is the extension point for future native implementations using platform capture-state APIs.

## Unsupported capture methods

Web applications cannot detect:

- arbitrary external screen-recording applications;
- operating-system screenshot shortcuts or screenshots initiated outside MyOrder.fun;
- a camera pointed at the display;
- browser capture initiated by another application or tab;
- capture on browsers/devices that do not expose `getDisplayMedia` and track lifecycle events.

The UI states this limitation and does not claim that an unknown state proves recording.

## Operational behavior

The lock overlays rather than unmounts the application. Protected content becomes invisible, inert, and `aria-hidden`, while the accessible alert dialog remains keyboard-focusable. Active orders, form state, payment requests, POS connections, and background application work remain mounted and are not mutated or disconnected.

## Verification

Automated coverage includes disabled policy, active capture, concealment, active **Check Again**, ended-track restoration, unsupported and unknown states, sensitive/all route selection, responsive overlay classes, keyboard focus, accessibility exposure, tenant/permission guards, and preservation of mounted operational content.

The Settings > Privacy page includes **Run real browser capture test**. On a supported desktop browser, select a tab/window/screen in the browser picker, confirm the full-viewport lock, stop sharing using the browser's sharing indicator, return to MyOrder.fun, and select **Check Again**.
