// Only call with server-verified evidence. Never deserialize proof from a request.
// This guard is additive. It cannot grant membership, a role, or an active session.
export type RecoveryProof = {
  subject: string;
  session: string;
  factorId: string;
  method: "totp" | "passkey";
  verifiedAt: number;
};

export type RecoveryContext = {
  subject: string;
  session: string;
  sessionStartedAt: number;
  resetAt: number;
  now: number;
  active: boolean;
  enrolledBeforeReset: readonly { id: string; method: RecoveryProof["method"] }[];
};

export function acceptsRecoveryProof(ctx: RecoveryContext, proof?: RecoveryProof): boolean {
  if (!proof || ctx.active !== true || !ctx.subject?.trim() || !ctx.session?.trim()) return false;
  if (proof.subject !== ctx.subject || proof.session !== ctx.session) return false;
  if (proof.method !== "totp" && proof.method !== "passkey") return false;
  if (!proof.factorId?.trim() || !Array.isArray(ctx.enrolledBeforeReset)) return false;
  const timeline = [ctx.resetAt, ctx.sessionStartedAt, proof.verifiedAt, ctx.now];
  if (!timeline.every(t => Number.isSafeInteger(t) && t > 0)) return false;
  if (ctx.sessionStartedAt < ctx.resetAt || proof.verifiedAt < ctx.sessionStartedAt ||
      proof.verifiedAt > ctx.now || ctx.now - proof.verifiedAt >= 10 * 60_000) return false;
  return ctx.enrolledBeforeReset.some(f => f.id === proof.factorId && f.method === proof.method);
}
