import type { Request, Response } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";

type RateLimitedRequest = Request & { rateLimit?: { resetTime?: Date } };

function retryHandler(action: string) {
  return (req: RateLimitedRequest, res: Response): void => {
    const retryAt = req.rateLimit?.resetTime ?? new Date(Date.now() + 60_000);
    const retryAfterSeconds = Math.max(1, Math.ceil((retryAt.getTime() - Date.now()) / 1_000));
    res.setHeader("Retry-After", String(retryAfterSeconds));
    res.status(429).json({
      code: "RATE_LIMITED",
      error: `${action} is temporarily limited. Your entries are still saved; retry after ${retryAt.toISOString()}.`,
      retryAt: retryAt.toISOString(),
      retryAfterSeconds,
    });
  };
}

function authenticatedOrIpKey(req: Request): string {
  // Clerk middleware can expose a callable accessor or a resolved auth object.
  type Identity = { userId?: string | null };
  const { auth } = req as unknown as { auth?: Identity | (() => Identity | null) };
  const userId = (typeof auth === "function" ? auth() : auth)?.userId;
  return userId ? `user:${userId}` : `ip:${ipKeyGenerator(req.ip ?? "")}`;
}

/**
 * Keep each action in a distinct in-memory store: public sign-up requests are
 * deliberately scarce, while an authenticated member can retry a photo upload
 * without image reads (or another account behind the same NAT) exhausting it.
 */
export function createOnboardingRateLimiters() {
  return {
    onboardingSubmission: rateLimit({
      windowMs: 60 * 60 * 1000,
      max: 5,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: authenticatedOrIpKey,
      handler: retryHandler("Sign-up submissions"),
    }),
    profileImageUpload: rateLimit({
      windowMs: 60 * 60 * 1000,
      max: 20,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: authenticatedOrIpKey,
      handler: retryHandler("Profile-photo uploads"),
    }),
    profileImageRead: rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 300,
      standardHeaders: true,
      legacyHeaders: false,
      handler: retryHandler("Profile-image reads"),
    }),
  };
}
