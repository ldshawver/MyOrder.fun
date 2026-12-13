import express from "express";
import { describe, expect, it } from "vitest";
import supertest from "supertest";
import { createOnboardingRateLimiters } from "../lib/onboardingRateLimits";

describe("onboarding rate-limit isolation", () => {
  it("completes the authenticated phone-and-photo step after image reads while throttling repeated sign-ups", async () => {
    const app = express();
    const limiters = createOnboardingRateLimiters();
    app.use((req, _res, next) => {
      (req as express.Request & { auth: { userId: string } }).auth = { userId: "profile-user" };
      next();
    });
    app.get("/api/profile-images/:id", limiters.profileImageRead, (_req, res) => res.status(200).send("image"));
    app.post("/api/profile-images", limiters.profileImageUpload, (_req, res) => res.status(201).json({ uploadId: "photo-id" }));
    app.patch("/api/users/me", (_req, res) => res.status(200).json({ profileCompletionRequired: false }));
    app.post("/api/onboarding/request", limiters.onboardingSubmission, (_req, res) => res.status(201).json({ ok: true }));

    const agent = supertest.agent(app);
    const imageId = "00000000-0000-4000-8000-000000000001";

    // A browser may re-read its selected/avatar image repeatedly. Those reads
    // must not make the next photo form submission look like abuse.
    for (let index = 0; index < 8; index += 1) {
      expect((await agent.get(`/api/profile-images/${imageId}`)).status).toBe(200);
    }
    expect((await agent.post("/api/profile-images")).status).toBe(201);
    expect((await agent.patch("/api/users/me")).body.profileCompletionRequired).toBe(false);

    // Sign-up submissions remain independently throttled and tell the client
    // exactly when it can retry, allowing it to retain already-entered fields.
    let limited: supertest.Response | undefined;
    for (let index = 0; index < 6; index += 1) {
      const response = await agent.post("/api/onboarding/request").send({});
      if (response.status === 429) limited = response;
    }
    expect(limited).toBeDefined();
    expect(limited?.headers["retry-after"]).toMatch(/^\d+$/);
    expect(limited?.body).toMatchObject({ code: "RATE_LIMITED" });
    expect(Date.parse(String(limited?.body.retryAt))).toBeGreaterThan(Date.now());
  });
});
