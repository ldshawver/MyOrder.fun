import express, { type RequestHandler } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createAuthHandoffDiagnostics } from "../authHandoffDiagnostics";

type FixtureAuth = { userId: string | null; approved?: boolean; role?: string };

function clerkInitialization(auth: FixtureAuth): RequestHandler {
  return (req, _res, next) => { (req as typeof req & { fixtureAuth?: FixtureAuth }).fixtureAuth = auth; next(); };
}

function fixtureGetAuth(req: express.Request): FixtureAuth {
  const auth = (req as typeof req & { fixtureAuth?: FixtureAuth }).fixtureAuth;
  if (!auth) throw new Error("CLERK_MIDDLEWARE_REQUIRED");
  return auth;
}

function buildApp(auth: FixtureAuth, getAuth = fixtureGetAuth) {
  const app = express();
  // This mirrors production ordering: Clerk initialization, then diagnostics,
  // then the protected endpoint and its approval/role boundary.
  app.use(clerkInitialization(auth));
  app.use(createAuthHandoffDiagnostics(getAuth as never, { info: vi.fn(), warn: vi.fn() } as never));
  app.get("/api/users/me", (req, res) => {
    const current = fixtureGetAuth(req);
    if (!current.userId) return res.status(401).json({ code: "AUTHENTICATION_REQUIRED" });
    if (!current.approved || current.role !== "admin") return res.status(403).json({ code: "STAFF_ACCESS_DENIED" });
    return res.status(200).json({ role: current.role });
  });
  return app;
}

describe("auth handoff diagnostics", () => {
  it("preserves an unauthenticated 401 after Clerk initializes the request", async () => {
    const response = await request(buildApp({ userId: null })).get("/api/users/me");
    expect(response.status).toBe(401);
    expect(response.body.code).toBe("AUTHENTICATION_REQUIRED");
  });

  it("allows an authenticated approved staff request to return 200", async () => {
    const response = await request(buildApp({ userId: "staff", approved: true, role: "admin" })).get("/api/users/me").set("Authorization", "Bearer synthetic").set("X-MyOrder-Auth-Handoff", "bearer-attached");
    expect(response.status).toBe(200);
    expect(response.body.role).toBe("admin");
  });

  it("does not change the intended response when collection throws", async () => {
    const response = await request(buildApp({ userId: null }, () => { throw new Error("diagnostic failed"); })).get("/api/users/me");
    expect(response.status).toBe(401);
    expect(response.body.code).toBe("AUTHENTICATION_REQUIRED");
  });
});
