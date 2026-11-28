import express from "express";
import request from "supertest";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  session: vi.fn(),
  query: vi.fn(),
  user: vi.fn(),
}));

vi.mock("@clerk/express", () => ({
  getAuth: mocks.auth,
  clerkClient: { sessions: { getSession: mocks.session } },
}));
vi.mock("@workspace/db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: mocks.user }) }) }) },
  pool: { query: mocks.query },
  usersTable: { clerkId: undefined },
}));
vi.mock("../auth", () => ({ normalizeRole: (role: string) => role }));

import { staffSessionBoundary } from "../staffSession";

const app = express();
app.use(express.json());
app.use("/api", staffSessionBoundary);
app.all("/api/orders", (_req, res) => { res.json({ ok: true }); });

function staffPost(path: string) {
  return request(app).post(path).set("Authorization", "Bearer test").send({});
}

describe("staff session boundary", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("STAFF_SESSION_LOCK_ENABLED", "true");
    mocks.auth.mockReturnValue({ userId: "user_staff", sessionId: "sess_current" });
    mocks.user.mockResolvedValue([{ role: "csr" }]);
    mocks.query.mockResolvedValue({ rows: [] });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("leaves customer and disabled flows alone", async () => {
    mocks.user.mockResolvedValue([{ role: "user" }]);
    expect((await request(app).get("/api/orders")).status).toBe(200);
    vi.stubEnv("STAFF_SESSION_LOCK_ENABLED", "false");
    expect((await staffPost("/api/staff-session/claim")).body).toEqual({ required: false });
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("denies locked sessions on reads and writes without consulting Clerk", async () => {
    expect((await request(app).get("/api/orders")).body.code).toBe("STAFF_SESSION_LOCKED");
    expect((await request(app).post("/api/orders")).status).toBe(401);
    expect(mocks.session).not.toHaveBeenCalled();
  });

  it("checks protected requests without extending the timer", async () => {
    mocks.query.mockResolvedValue({ rows: [{ remainingMs: 30_000 }] });
    expect((await request(app).get("/api/orders")).status).toBe(200);
    expect((await request(app).post("/api/orders")).status).toBe(200);
    expect(mocks.query.mock.calls.every(([sql]) => sql.startsWith("SELECT"))).toBe(true);
  });

  it("only extends the active unexpired session and rejects cookie-only activity", async () => {
    expect((await request(app).post("/api/staff-session/activity").send({})).status).toBe(400);
    expect(mocks.query).not.toHaveBeenCalled();
    expect((await staffPost("/api/staff-session/activity")).status).toBe(401);
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringMatching(/UPDATE.*WHERE clerk_user_id = \$1 AND clerk_session_id = \$2/s),
      ["user_staff", "sess_current", 900_000],
    );
  });

  it("uses the trusted creation time and requires a strictly newer session for takeover", async () => {
    const createdAt = Date.now();
    mocks.session.mockResolvedValue({ userId: "user_staff", status: "active", createdAt });
    expect((await staffPost("/api/staff-session/claim")).status).toBe(401);
    expect(mocks.session).toHaveBeenCalledWith("sess_current");
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining("WHERE staff_active_sessions.session_started_at < EXCLUDED.session_started_at"),
      ["user_staff", "sess_current", new Date(createdAt), 120_000],
    );
  });

  it("does not reclaim or extend a matching session when another tab loads", async () => {
    mocks.query.mockResolvedValue({ rows: [{ remainingMs: 45_000 }] });
    expect((await staffPost("/api/staff-session/claim")).body).toEqual({ required: true, remainingMs: 45_000 });
    expect(mocks.session).not.toHaveBeenCalled();
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });
});
