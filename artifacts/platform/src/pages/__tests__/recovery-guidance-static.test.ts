import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("recovery readiness screens", () => {
  const app = readFileSync(new URL("../../App.tsx", import.meta.url), "utf8");
  const account = readFileSync(new URL("../account.tsx", import.meta.url), "utf8");
  it("preserves Clerk sign-in and redirect", () => {
    const signIn = app.slice(app.indexOf("function SignInPage"), app.indexOf("function SignUpPage"));
    expect(signIn).toContain("<SignIn");
    expect(signIn).toContain("forceRedirectUrl={orderId ?");
    expect(signIn).toContain("Forgot your password or locked out?");
    expect(signIn).toContain("Never share passwords, verification codes");
    expect(signIn).not.toContain("<input");
  });
  it("reports provider enrollment, not the app-local flag, and opens provider security settings", () => {
    expect(account).toContain("clerkUser.totpEnabled");
    expect(account).not.toContain("user.mfaEnabled");
    expect(account).toContain("disabled={!clerkLoaded || !clerkUser}");
    expect(account).toContain("onClick={() => openUserProfile()}");
    expect(account).not.toContain("/admin/mfa");
  });
});
