# Password recovery and privileged-account security (#412)

Phase 1 is a non-enforcing readiness improvement. It preserves Clerk sign-in,
MyOrder approval and role enforcement, existing staff-session claim order,
and customer checkout. Users see recovery guidance and can open Clerk-managed
security settings; enrollment status is reported by Clerk, not an app-local
flag. No credential is collected by MyOrder. This does not establish post-reset
independent-factor proof, force MFA or revoke sessions.

## Provider evidence and limits

- Clerk signed session factor verification age (fva) reports the age of each
  factor, not exact strategy or pre-reset enrollment identity. Reverification
  can downgrade second-factor requests to first-factor for users without MFA.
  Do not use the SDK helper alone to prove independent recovery verification.
- Installed backend SDK 3.2.8 exposes users.verifyTOTP, Boolean totpEnabled,
  and session creation time. Current TOTP verification is not proof that the
  factor existed before password reset. The typed User SDK here does not
  expose password-updated timestamp or enrolled TOTP identity.
- Existing MyOrder admin MFA setup/verify routes have no session-bound
  recovery proof; a database Boolean is not proof of Clerk second-factor use.
  Do not use these routes as the basis of privileged recovery enforcement.
- Verify whether Clerk-hosted reset actually revokes other sessions and sends
  password-change notice. A provider-supported custom reset can explicitly
  request other-session sign-out, but needs end-to-end acceptance.
- Verify Clerk Dashboard authenticator app, backup codes, supported passkey
  behavior and enforcement. Do not enable mandatory MFA for live users
  before verifying privileged enrollment and safe offline fallback.

## Configuration sequence

Confirm production Test mode is off (reserved test identities can otherwise
verify without real delivery). Keep testing inside the isolated test instance.
Do not disable any active user access without an owner's reviewed plan.
Verify ordinary customer and privileged login before and after any provider
configuration change. Enable authenticator apps and backup codes on the
isolated Clerk test instance for controlled recovery trials. Production
enforcement is a separate release.

Official provider references:
https://clerk.com/docs/guides/sessions/session-tokens
https://clerk.com/docs/guides/secure/reverification
https://clerk.com/docs/guides/secure/mfa-recovery
https://clerk.com/docs/guides/development/custom-flows/authentication/forgot-password
https://clerk.com/docs/guides/development/testing/test-against-production

## Acceptance before marking #412 complete

1. Use dedicated Clerk test-instance member and privileged users. Verify real
   authenticator enrollment, supported passkey, backup codes and controlled
   loss-of-factor recovery before deploying any enforcement.
2. Verify trusted provider reset event/time, factor enrollment identity/history
   and signed session identity. If Clerk cannot supply factor identity/history,
   implement independent server-verified enrollment with immutable history.
   Never trust client-supplied evidence or permit factor replacement after
   an email-only recovery.
3. Bind fresh method-specific evidence to authenticated user/session and reset.
   Check privileged entry points/mutations; retain existing approvals, tenant,
   role and staff-session boundaries. A valid email reset code cannot pass.
4. Test success/failure; email-only; factor created after reset; expired proof;
   cross-user/session replay; revoked session; provider error; approved
   controlled recovery. Confirm other sessions are revoked and password-change
   notification sent. Confirm normal customer sign-in and checkout unaffected.
5. Enable privileged enforcement in staging only after test enrollment and
   acceptance. Validate owner access and recovery fallback; obtain owner
   approval for exact pinned production release. No account, configuration
   or production setting changes belong to Phase 1.
