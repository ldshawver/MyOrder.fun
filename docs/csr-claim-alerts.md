# Active-shift CSR claim alerts

New committed order-created events produce one immediate staff push and one
durable SMS escalation for the **same assigned active CSR sales-box shift**.
Cash orders may be unpaid; digital orders must be paid at creation. No
General Queue or administrator fallback ever receives these order alerts.
The worker rechecks payment/lifecycle, original assignment, shift, tenant,
staff permission and preferences before sending. A claim, cancellation,
reassignment or clock-out suppresses pending messages. SMS waits at least two
minutes after the initial push attempt finishes (even if the push provider is
unavailable). Provider timeouts/ambiguous responses never trigger automatic
duplicates. The browser alert contains no customer details; clicking opens
Orders. SMS contains only the order number and a prompt to claim.

## Configuration and acceptance

- Apply and verify migration 0098 under the guarded release process first.
  This preserves legacy rows, adds original recipient-shift identity and
  uses separate in-flight states so an older worker cannot treat these
  new jobs as immediate legacy SMS. Do not backfill old notification events.
- Configure server-side VAPID keys and subject; enable PUSH_ENABLED=true
  and ORDER_NOTIFICATION_WORKER_ENABLED=1 only in the approved production
  environment. CSR devices must grant notification permission and register
  their existing PWA push subscriptions. Open Account Settings → Notification Settings → Repair Push Notifications. On iOS, add MyOrder.fun to the Home Screen, open the installed icon, and grant permission there.
- Configure existing Twilio account, token, and sender, enable SMS_ENABLED=true,
  and enable SMS escalation under Admin > New order alerts. Each CSR must
  explicitly have SMS Texts enabled in account preferences and a valid
  E.164 contact number in Account Settings matching a verified phone number in Clerk (Manage Sign-in Security); the existing profile number by itself does not establish ownership. The Clerk phone enrollment feature must be configured and confirmed before SMS can work. Unverified or mismatched numbers and Clerk lookup failures are skipped. No credentials or destination numbers are printed. Staff can use Account Settings → Check CSR alert readiness to see shift, provider, preference, registered subscription, tenant SMS, and verified-phone readiness without revealing their phone.
- Existing Tuya light setting is independent; one tenant-scoped switch,
  on/off duration and scheduled pickup window are unchanged. No IoT pairing,
  color, sound, or hardware changes are included.
- Staging/dev keeps external side effects disabled. CI uses a disposable
  PostgreSQL schema with mocked providers. Before production approval,
  confirm configuration readiness and test using designated test devices
  and approved test messaging, never live customer orders or staff SMS.
- Rollback must keep the notification worker disabled until the previous
  runtime is verified: earlier binaries ignore the new claim in-flight
  states but would otherwise retain their original immediate/fallback SMS
  behavior for newly created orders.
