import { describe, expect, it } from "vitest";
import { acceptsRecoveryProof, type RecoveryContext, type RecoveryProof } from "../recoveryProof";

const ctx: RecoveryContext = {
  subject: "synthetic", session: "new", active: true,
  resetAt: 100, sessionStartedAt: 101, now: 110,
  enrolledBeforeReset: [{ id: "a", method: "totp" }, { id: "b", method: "passkey" }],
};
const proof: RecoveryProof = {
  subject: ctx.subject, session: ctx.session, method: "totp", factorId: "a", verifiedAt: 102,
};
describe("recovery proof eligibility", () => {
  it("accepts bound proof from either pre-enrolled method", () => {
    expect(acceptsRecoveryProof(ctx, proof)).toBe(true);
    expect(acceptsRecoveryProof(ctx, { ...proof, method: "passkey", factorId: "b" })).toBe(true);
  });
  it("rejects absent, email, backup and mismatched proof", () => {
    expect(acceptsRecoveryProof(ctx)).toBe(false);
    for (const change of [{ method: "email" }, { method: "backup_code" }, { method: "passkey" },
      { subject: "other" }, { session: "previous" }, { factorId: "new" },
      { verifiedAt: 100 }, { verifiedAt: 111 }, { verifiedAt: NaN }]) {
      expect(acceptsRecoveryProof(ctx, { ...proof, ...change } as RecoveryProof)).toBe(false);
    }
  });
  it("rejects expired, inactive, pre-reset and unenrolled contexts", () => {
    for (const change of [{ now: 600102 }, { active: false }, { sessionStartedAt: 99 },
      { enrolledBeforeReset: [] }, { resetAt: NaN }]) {
      expect(acceptsRecoveryProof({ ...ctx, ...change }, proof)).toBe(false);
    }
  });
});
