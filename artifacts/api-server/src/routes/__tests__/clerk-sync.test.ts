/**
 * Clerk ↔ app approval sync tests.
 *
 * Verifies:
 *  - PATCH /api/admin/users/:id/approval updates the DB AND pushes to Clerk.
 *  - PATCH /api/users/:id/status updates the DB AND pushes to Clerk.
 *  - PATCH /api/users/:id/role updates the DB AND pushes to Clerk.
 *  - GET /api/admin/users/pending returns only pending DB rows.
 *  - loadDbUser syncs safe status fields from Clerk but never lets Clerk role metadata override the DB role.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import supertest from "supertest";

let mockUserId: string | null = "admin-clerk-id";
let mockSessionClaims: Record<string, unknown> | undefined = undefined;

vi.mock("@clerk/express", () => {
  const updateUserMetadata = vi.fn(async () => ({}));
  const getUser = vi.fn(async () => ({ publicMetadata: {} }));
  return {
    clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
    getAuth: vi.fn(() => (mockUserId ? { userId: mockUserId, sessionClaims: mockSessionClaims } : {})),
    clerkClient: { users: { updateUserMetadata, getUser } },
  };
});

const dbState = {
  users: [] as Array<Record<string, unknown>>,
  onboardingRequests: [] as Array<Record<string, unknown>>,
  notifications: [] as Array<Record<string, unknown>>,
  audits: [] as Array<Record<string, unknown>>,
  failApprovalAudit: false,
  failApprovalUpdate: false,
};

vi.mock("@workspace/db", () => {
  const usersTable = {
    id: "id",
    clerkId: "clerkId",
    contactPhone: "contactPhone",
    status: "status",
    createdAt: "createdAt",
  };
  const onboardingRequestsTable = {};
  const notificationsTable = {};
  const auditLogsTable = {};

  type Pred = ((row: Record<string, unknown>) => boolean) | null;
  let lastPred: Pred = null;

  const select = vi.fn(() => {
    let pred: Pred = null;
    let table: keyof typeof dbState = "users";
    const chain: Record<string, unknown> = {};
    chain.from = vi.fn((t: unknown) => {
      if (t === onboardingRequestsTable) table = "onboardingRequests";
      else if (t === notificationsTable) table = "notifications";
      else if (t === auditLogsTable) table = "audits";
      else table = "users";
      return chain;
    });
    chain.where = vi.fn((p: { col?: string; val?: unknown }) => {
      pred = (row) => row[p.col ?? ""] === p.val;
      return chain;
    });
    chain.orderBy = vi.fn(() => Promise.resolve(dbState[table].filter((r) => (pred ? pred(r) : true))));
    chain.limit = vi.fn(() => Promise.resolve(dbState[table].filter((r) => (pred ? pred(r) : true))));
    // bare await chain.from(...).where(...) returns rows
    (chain as Record<string, unknown>).then = (resolve: (v: unknown) => unknown) =>
      resolve(dbState[table].filter((r) => (pred ? pred(r) : true)));
    return chain;
  });

  const update = vi.fn(() => {
    let setVals: Record<string, unknown> = {};
    let pred: Pred = null;
    const chain: Record<string, unknown> = {};
    chain.set = vi.fn((v: Record<string, unknown>) => { setVals = v; return chain; });
    chain.where = vi.fn((p: { col?: string; val?: unknown }) => {
      pred = (row) => row[p.col ?? ""] === p.val;
      return chain;
    });
    chain.returning = vi.fn(async () => {
      if (dbState.failApprovalUpdate) throw new Error("synthetic database update failure");
      const out: Array<Record<string, unknown>> = [];
      for (const row of dbState.users) {
        if (pred && pred(row)) {
          Object.assign(row, setVals);
          out.push(row);
        }
      }
      return out;
    });
    lastPred = pred;
    return chain;
  });

  const insert = vi.fn((target: unknown) => {
    const table: "notifications" | "audits" = target === auditLogsTable ? "audits" : "notifications";
    const chain: Record<string, unknown> = {};
    chain.values = vi.fn(async (v: Record<string, unknown>) => {
      if (table === "audits" && dbState.failApprovalAudit) throw new Error("synthetic audit constraint failure");
      dbState[table].push(v);
    });
    return chain;
  });

  const transaction = vi.fn(async (work: (tx: { update: typeof update; insert: typeof insert }) => Promise<unknown>) => {
    const snapshot = structuredClone({ users: dbState.users, audits: dbState.audits, notifications: dbState.notifications });
    try { return await work({ update, insert }); }
    catch (error) {
      dbState.users = snapshot.users;
      dbState.audits = snapshot.audits;
      dbState.notifications = snapshot.notifications;
      throw error;
    }
  });

  const delete_ = vi.fn();

  void lastPred;

  return {
    db: { execute: vi.fn(() => Promise.resolve()), select, update, insert, delete: delete_, transaction },
    usersTable,
    onboardingRequestsTable,
    notificationsTable,
    auditLogsTable,
  };
});

vi.mock("drizzle-orm", () => ({
  eq: vi.fn((col, val) => ({ col, val })),
  and: vi.fn((...args) => args),
  desc: vi.fn((col) => col),
  asc: vi.fn((col) => col),
  sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values })),
}));


vi.mock("../../lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

import { clerkClient } from "@clerk/express";
import usersRouter from "../users";
import { loadDbUser, requireAuth } from "../../lib/auth";

function buildApp(router: express.Router) {
  const app = express();
  app.use(express.json());
  app.use((req: express.Request, _res: express.Response, next: express.NextFunction) => {
    (req as unknown as Record<string, unknown>).log = {
      info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
    };
    next();
  });
  app.use("/api", router);
  return app;
}

function seedAdmin() {
  dbState.users.push({
    id: 1,
    clerkId: "admin-clerk-id",
    email: "admin@example.com",
    firstName: "Admin",
    lastName: "User",
    role: "admin",
    status: "approved",
    approvedByClerkId: "admin-clerk-id",
    approvedAt: new Date(),
    isActive: true,
    contactPhone: null,
    mfaEnabled: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

function seedGlobalAdmin() {
  dbState.users.push({
    id: 99, clerkId: "global-admin-clerk-id", email: "global@example.com",
    firstName: "Global", lastName: "Admin", role: "global_admin", status: "approved",
    isActive: true, approvedByClerkId: "global-admin-clerk-id", approvedAt: new Date(), contactPhone: null, mfaEnabled: false, createdAt: new Date(), updatedAt: new Date(),
  });
}

function seedPending(id: number, clerkId: string) {
  dbState.users.push({
    id,
    clerkId,
    email: `pending${id}@example.com`,
    firstName: "Pending",
    lastName: "User",
    role: "user",
    status: "pending",
    isActive: true,
    contactPhone: "+15551112222",
    mfaEnabled: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  dbState.users = [];
  dbState.onboardingRequests = [];
  dbState.notifications = [];
  dbState.audits = [];
  dbState.failApprovalAudit = false;
  dbState.failApprovalUpdate = false;
  mockUserId = "admin-clerk-id";
  mockSessionClaims = { fva: [1, -1] };
  process.env.MYORDER_OWNER_CLERK_ID = "admin-clerk-id";
});

describe("PATCH /api/admin/users/:id/approval", () => {
  it("rejects approval by an administrator who is not the configured owner", async () => {
    seedAdmin();
    seedPending(2, "pending-clerk-id");
    process.env.MYORDER_OWNER_CLERK_ID = "different-owner";
    // Keep the actor approved under the configured policy so this assertion
    // reaches the exact-subject owner check rather than failing provenance.
    dbState.users[0]!.approvedByClerkId = "different-owner";
    const app = buildApp(usersRouter);
    const res = await supertest(app)
      .patch("/api/admin/users/2/approval")
      .send({ approve: true, role: "user" });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("OWNER_AUTH_REQUIRED");
    expect(dbState.users.find((u) => u.id === 2)?.status).toBe("pending");
    expect(clerkClient.users.updateUserMetadata).not.toHaveBeenCalled();
  });

  it("requires recent authentication and returns a Clerk step-up hint without mutation", async () => {
    seedAdmin();
    seedPending(2, "pending-clerk-id");
    mockSessionClaims = { fva: [11, -1] };
    const res = await supertest(buildApp(usersRouter))
      .patch("/api/admin/users/2/approval")
      .send({ approve: true, role: "user" });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      code: "RECENT_AUTH_REQUIRED",
      clerk_error: { type: "forbidden", reason: "reverification-error", metadata: { reverification: { level: "first_factor", afterMinutes: 10 } } },
    });
    expect(dbState.users.find((u) => u.id === 2)?.status).toBe("pending");
    expect(clerkClient.users.updateUserMetadata).not.toHaveBeenCalled();
  });

  it("returns a safe request error for an invalid role before mutation", async () => {
    seedAdmin();
    seedPending(2, "pending-clerk-id");
    const res = await supertest(buildApp(usersRouter))
      .patch("/api/admin/users/2/approval")
      .send({ approve: true, role: "owner" });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: "INVALID_APPROVAL_REQUEST" });
    expect(dbState.users.find((u) => u.id === 2)?.status).toBe("pending");
  });

  it("uses the same unavailable response for missing and out-of-scope targets", async () => {
    seedAdmin();
    seedPending(2, "pending-clerk-id");
    dbState.users.find((user) => user.id === 1)!.tenantId = 1;
    Object.assign(dbState.users.find((user) => user.id === 2)!, { tenantId: 2 });
    const app = buildApp(usersRouter);
    const outOfScope = await supertest(app)
      .patch("/api/admin/users/2/approval")
      .send({ approve: true, role: "user" });
    expect(outOfScope.status).toBe(404);
    expect(outOfScope.body).toMatchObject({ code: "APPROVAL_TARGET_UNAVAILABLE" });
    expect(dbState.users.find((u) => u.id === 2)?.status).toBe("pending");
    const missing = await supertest(app)
      .patch("/api/admin/users/999/approval")
      .send({ approve: true, role: "user" });
    expect(missing.status).toBe(outOfScope.status);
    expect(missing.body.code).toBe(outOfScope.body.code);
  });

  it("denies an allowed-schema but unauthorized role without mutation", async () => {
    seedAdmin();
    seedPending(2, "pending-clerk-id");
    const res = await supertest(buildApp(usersRouter))
      .patch("/api/admin/users/2/approval")
      .send({ approve: true, role: "global_admin" });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("ROLE_ASSIGNMENT_DENIED");
    expect(dbState.users.find((u) => u.id === 2)?.status).toBe("pending");
  });

  it("approves a pending user, updates the DB, and pushes to Clerk", async () => {
    seedAdmin();
    seedPending(2, "pending-clerk-id");
    const app = buildApp(usersRouter);
    const res = await supertest(app)
      .patch("/api/admin/users/2/approval")
      .send({ approve: true, role: "csr" });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("approved");
    expect(res.body.role).toBe("csr");

    const dbRow = dbState.users.find((u) => u.id === 2)!;
    expect(dbRow.status).toBe("approved");
    expect(dbRow.role).toBe("csr");
    expect(dbState.audits).toEqual(expect.arrayContaining([expect.objectContaining({ action: "APPROVE_USER", resourceId: "2" })]));

    expect(clerkClient.users.updateUserMetadata).toHaveBeenCalledWith(
      "pending-clerk-id",
      { publicMetadata: expect.objectContaining({ status: "approved", role: "csr" }) },
    );
  });

  it("rolls back approval and provenance when its audit insert fails", async () => {
    seedAdmin();
    seedPending(2, "pending-clerk-id");
    dbState.failApprovalAudit = true;
    const res = await supertest(buildApp(usersRouter)).patch("/api/admin/users/2/approval").send({ approve: true, role: "user" });
    expect(res.status).toBe(500);
    expect(res.body.code).toBe("APPROVAL_PERSISTENCE_FAILED");
    expect(dbState.users.find((u) => u.id === 2)?.status).toBe("pending");
    expect(dbState.users.find((u) => u.id === 2)?.approvedByClerkId).toBeUndefined();
    expect(dbState.audits).toHaveLength(0);
    expect(clerkClient.users.updateUserMetadata).not.toHaveBeenCalled();
  });

  it("does not sync Clerk or report success when the database update fails", async () => {
    seedAdmin();
    seedPending(2, "pending-clerk-id");
    dbState.failApprovalUpdate = true;
    const res = await supertest(buildApp(usersRouter)).patch("/api/admin/users/2/approval").send({ approve: true, role: "user" });
    expect(res.status).toBe(500);
    expect(res.body.code).toBe("APPROVAL_PERSISTENCE_FAILED");
    expect(dbState.users.find((u) => u.id === 2)?.status).toBe("pending");
    expect(dbState.audits).toHaveLength(0);
    expect(clerkClient.users.updateUserMetadata).not.toHaveBeenCalled();
  });

  it("keeps the database approval and audit authoritative when Clerk metadata sync fails", async () => {
    seedAdmin();
    seedPending(2, "pending-clerk-id");
    vi.mocked(clerkClient.users.updateUserMetadata).mockRejectedValueOnce(new Error("synthetic Clerk outage"));
    const res = await supertest(buildApp(usersRouter)).patch("/api/admin/users/2/approval").send({ approve: true, role: "user" });
    expect(res.status).toBe(200);
    expect(dbState.users.find((u) => u.id === 2)?.status).toBe("approved");
    expect(dbState.users.find((u) => u.id === 2)?.approvedByClerkId).toBe("admin-clerk-id");
    expect(dbState.audits).toEqual(expect.arrayContaining([expect.objectContaining({ action: "APPROVE_USER", resourceId: "2" })]));
  });

  it("rejects a pending user, updates the DB, and pushes to Clerk", async () => {
    seedAdmin();
    seedPending(3, "pending-clerk-id-2");
    const app = buildApp(usersRouter);
    const res = await supertest(app)
      .patch("/api/admin/users/3/approval")
      .send({ approve: false });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("rejected");

    expect(clerkClient.users.updateUserMetadata).toHaveBeenCalledWith(
      "pending-clerk-id-2",
      { publicMetadata: expect.objectContaining({ status: "rejected" }) },
    );
  });

  it("returns 404 for an unknown user id", async () => {
    seedAdmin();
    const app = buildApp(usersRouter);
    const res = await supertest(app)
      .patch("/api/admin/users/999/approval")
      .send({ approve: true });
    expect(res.status).toBe(404);
  });
});

describe("GET /api/admin/users/pending", () => {
  it("returns only users with status='pending'", async () => {
    seedAdmin();
    seedPending(2, "p2");
    seedPending(3, "p3");
    dbState.users.push({
      id: 4, clerkId: "c4", email: "ok@x.com", firstName: null, lastName: null,
      role: "user", status: "approved", isActive: true, contactPhone: null,
      mfaEnabled: false, createdAt: new Date(), updatedAt: new Date(),
    });
    const app = buildApp(usersRouter);
    const res = await supertest(app).get("/api/admin/users/pending");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.users.map((u: { id: number }) => u.id).sort()).toEqual([2, 3]);
  });
});

describe("Admin route aliases", () => {
  it("PATCH /api/admin/users/:id/status cannot approve outside the owner approval endpoint", async () => {
    seedAdmin();
    seedPending(20, "alias-status-clerk-id");
    const app = buildApp(usersRouter);
    const res = await supertest(app)
      .patch("/api/admin/users/20/status")
      .send({ status: "approved" });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("USE_OWNER_APPROVAL_ENDPOINT");
    expect(dbState.users.find((u) => u.id === 20)?.status).toBe("pending");
    expect(clerkClient.users.updateUserMetadata).not.toHaveBeenCalled();
  });

  it("PATCH /api/admin/users/:id/role rejects CSRs with 403", async () => {
    dbState.users.push({
      id: 100, clerkId: "csr-clerk-id",
      email: "csr@example.com", firstName: "Care", lastName: "Rep",
      role: "csr", status: "approved", isActive: true, contactPhone: null,
      mfaEnabled: false, createdAt: new Date(), updatedAt: new Date(),
    });
    seedPending(22, "alias-role-csr-clerk-id");
    mockUserId = "csr-clerk-id";
    const app = buildApp(usersRouter);
    const res = await supertest(app)
      .patch("/api/admin/users/22/role")
      .send({ role: "user" });
    expect(res.status).toBe(403);
    expect(clerkClient.users.updateUserMetadata).not.toHaveBeenCalled();
  });

  it("PATCH /api/admin/users/:id/role lets tenant admins assign csr", async () => {
    seedAdmin();
    seedPending(21, "alias-role-clerk-id");
    const app = buildApp(usersRouter);
    const res = await supertest(app)
      .patch("/api/admin/users/21/role")
      .send({ role: "csr" });
    expect(res.status).toBe(200);
    expect(res.body.role).toBe("csr");
    expect(clerkClient.users.updateUserMetadata).toHaveBeenCalledWith(
      "alias-role-clerk-id",
      { publicMetadata: expect.objectContaining({ role: "csr" }) },
    );
  });

  it("only global_admin can assign global_admin role", async () => {
    seedAdmin();
    seedPending(23, "global-role-clerk-id");
    const app = buildApp(usersRouter);
    const res = await supertest(app)
      .patch("/api/admin/users/23/role")
      .send({ role: "global_admin" });
    expect(res.status).toBe(403);
  });

  it("global_admin can assign global_admin role", async () => {
    seedGlobalAdmin();
    process.env.MYORDER_OWNER_CLERK_ID = "global-admin-clerk-id";
    seedPending(24, "global-role-clerk-id-2");
    mockUserId = "global-admin-clerk-id";
    const app = buildApp(usersRouter);
    const res = await supertest(app)
      .patch("/api/admin/users/24/role")
      .send({ role: "global_admin" });
    expect(res.status).toBe(200);
    expect(res.body.role).toBe("global_admin");
  });
});

describe("PATCH /api/users/:id/status", () => {
  it("deactivating a user pushes 'deactivated' to Clerk publicMetadata", async () => {
    seedAdmin();
    seedPending(5, "deact-clerk-id");
    // Move to approved first to test deactivation
    dbState.users.find((u) => u.id === 5)!.status = "approved";
    const app = buildApp(usersRouter);
    const res = await supertest(app)
      .patch("/api/users/5/status")
      .send({ status: "deactivated" });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("deactivated");
    expect(clerkClient.users.updateUserMetadata).toHaveBeenCalledWith(
      "deact-clerk-id",
      { publicMetadata: expect.objectContaining({ status: "deactivated" }) },
    );
  });
});

describe("loadDbUser sync-on-read (DB role wins)", () => {
  it("reconciles a saved Clerk phone when the existing app customer has none", async () => {
    seedPending(6, "phone-reconciliation-clerk-id");
    const dbRow = dbState.users.find((u) => u.id === 6)!;
    dbRow.status = "approved";
    dbRow.tenantId = 1;
    dbRow.contactPhone = null;
    mockUserId = "phone-reconciliation-clerk-id";
    mockSessionClaims = {};
    vi.mocked(clerkClient.users.getUser).mockResolvedValue({
      id: "phone-reconciliation-clerk-id",
      emailAddresses: [{ id: "email_1", emailAddress: "customer@example.com", verification: { status: "verified" } }],
      primaryEmailAddressId: "email_1",
      phoneNumbers: [{ id: "phone_1", phoneNumber: "+15551234567" }],
      primaryPhoneNumberId: "phone_1",
      publicMetadata: {},
    } as never);

    const app = express();
    app.use(express.json());
    app.get("/whoami", requireAuth, loadDbUser, (req, res) => res.json({ phone: req.dbUser?.contactPhone }));

    const res = await supertest(app).get("/whoami");
    expect(res.status).toBe(200);
    expect(clerkClient.users.getUser).toHaveBeenCalledTimes(2);
    expect(res.body.phone).toBe("+15551234567");
    expect(dbRow.contactPhone).toBe("+15551234567");
  });

  it("does not treat Clerk publicMetadata.status as an approval decision", async () => {
    seedPending(7, "round-trip-clerk-id");
    mockUserId = "round-trip-clerk-id";
    // Clerk says approved, DB still says pending — the database approval state wins.
    mockSessionClaims = { publicMetadata: { status: "approved", role: "lab_tech" } };

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as Record<string, unknown>).log = {
        info: vi.fn(), warn: vi.fn(), error: vi.fn(),
      };
      next();
    });
    app.get("/whoami", requireAuth, loadDbUser, (req, res) => {
      res.json({ status: req.dbUser?.status, role: req.dbUser?.role });
    });

    const res = await supertest(app).get("/whoami");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("pending");
    expect(res.body.role).toBe("user");

    // DB status was reconciled; Clerk role metadata did not elevate the user.
    const dbRow = dbState.users.find((u) => u.id === 7)!;
    expect(dbRow.status).toBe("pending");
    expect(dbRow.role).toBe("user");
  });

  it("does not treat Clerk API publicMetadata.status as approval provenance", async () => {
    seedPending(17, "api-metadata-clerk-id");
    mockUserId = "api-metadata-clerk-id";
    mockSessionClaims = {};
    vi.mocked(clerkClient.users.getUser).mockResolvedValueOnce({
      publicMetadata: { status: "approved", role: "Customer Service Rep" },
    } as never);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as Record<string, unknown>).log = {
        info: vi.fn(), warn: vi.fn(), error: vi.fn(),
      };
      next();
    });
    app.get("/whoami", requireAuth, loadDbUser, (req, res) => {
      res.json({ status: req.dbUser?.status, role: req.dbUser?.role });
    });

    const res = await supertest(app).get("/whoami");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("pending");
    expect(res.body.role).toBe("user");

    const dbRow = dbState.users.find((u) => u.id === 17)!;
    expect(dbRow.status).toBe("pending");
    expect(dbRow.role).toBe("user");
  });

  it("Clerk metadata cannot downgrade global_admin to user", async () => {
    seedGlobalAdmin();
    mockUserId = "global-admin-clerk-id";
    mockSessionClaims = { publicMetadata: { status: "approved", role: "user" } };
    const app = express();
    app.use(express.json());
    app.get("/whoami", requireAuth, loadDbUser, (req, res) => res.json({ role: req.dbUser?.role }));
    const res = await supertest(app).get("/whoami");
    expect(res.status).toBe(200);
    expect(res.body.role).toBe("global_admin");
  });

  it.each(["admin", "supervisor", "csr"])("Clerk metadata cannot downgrade %s to user", async (role) => {
    dbState.users.push({ id: 30, clerkId: "staff-clerk-id", email: "s@example.com", firstName: "S", lastName: "T", role, status: "approved", isActive: true, contactPhone: null, mfaEnabled: false, createdAt: new Date(), updatedAt: new Date() });
    mockUserId = "staff-clerk-id";
    mockSessionClaims = { publicMetadata: { status: "approved", role: "user" } };
    const app = express();
    app.use(express.json());
    app.get("/whoami", requireAuth, loadDbUser, (req, res) => res.json({ role: req.dbUser?.role }));
    const res = await supertest(app).get("/whoami");
    expect(res.status).toBe(200);
    expect(res.body.role).toBe(role);
  });

  it("Clerk metadata cannot elevate user to global_admin", async () => {
    seedPending(31, "elevate-clerk-id");
    dbState.users.find((u) => u.id === 31)!.status = "approved";
    mockUserId = "elevate-clerk-id";
    mockSessionClaims = { publicMetadata: { status: "approved", role: "global_admin" } };
    const app = express();
    app.use(express.json());
    app.get("/whoami", requireAuth, loadDbUser, (req, res) => res.json({ role: req.dbUser?.role }));
    const res = await supertest(app).get("/whoami");
    expect(res.status).toBe(200);
    expect(res.body.role).toBe("user");
  });

  it("does nothing when Clerk metadata matches the DB", async () => {
    seedPending(8, "matching-clerk-id");
    dbState.users.find((u) => u.id === 8)!.status = "approved";
    dbState.users.find((u) => u.id === 8)!.role = "user";
    mockUserId = "matching-clerk-id";
    mockSessionClaims = { publicMetadata: { status: "approved", role: "user" } };

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as Record<string, unknown>).log = {
        info: vi.fn(), warn: vi.fn(), error: vi.fn(),
      };
      next();
    });
    app.get("/whoami", requireAuth, loadDbUser, (req, res) => {
      res.json({ status: req.dbUser?.status, role: req.dbUser?.role });
    });

    const res = await supertest(app).get("/whoami");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("approved");
  });
});
