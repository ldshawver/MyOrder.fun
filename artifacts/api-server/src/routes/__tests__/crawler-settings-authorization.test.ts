import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import supertest from "supertest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

let actor: { id: number; email: string; role: string; tenantId: number | null; status: string } | null;
let allowed: boolean;
let constraints: { sql: string; params: unknown[] }[];
const originalEnv = process.env.NODE_ENV;
vi.mock("../../lib/auth", () => ({
  requireAuth: (_req: express.Request, res: express.Response, next: express.NextFunction) => actor ? next() : res.status(401).json({ error: "Unauthorized" }),
  loadDbUser: (req: express.Request, _res: express.Response, next: express.NextFunction) => { if (actor) req.dbUser = actor as never; next(); },
  requireDbUser: (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
  requireApproved: (_req: express.Request, res: express.Response, next: express.NextFunction) => actor?.status === "approved" ? next() : res.status(403).json({ error: "Pending" }),
  writeAuditLog: vi.fn(),
}));
vi.mock("../../lib/roles", () => ({
  normalizeRole: (role: string) => role,
  hasPermission: vi.fn(async () => allowed),
}));
vi.mock("@workspace/db", async (importOriginal) => {
  // The ORM's table metadata is real; stub all DB calls and never connect.
  const env = process.env.NODE_ENV;
  process.env.NODE_ENV = "test";
  const schema = await importOriginal<typeof import("@workspace/db")>();
  process.env.NODE_ENV = env;
  const db = {
    select: () => ({
      from(table: unknown) {
        let rows: unknown[];
        return {
          where(condition: SQL) {
            const query = new PgDialect().sqlToQuery(condition);
            constraints.push(query);
            if (table === schema.globalCrawlerSettingsTable) rows = [{
              searchIndexingEnabled: true, searchFollowingEnabled: false, aiTrainingCrawlingEnabled: false,
              aiSearchCrawlingEnabled: false, imageIndexingEnabled: true, searchPreviewsEnabled: false,
              publicSitemapEnabled: false, fullCrawlerRestrictionEnabled: false, deindexingEnabled: false,
            }];
            else if (table === schema.tenantsTable) rows = [{ settings: { crawlerVisibility: {} } }];
            else rows = query.params.includes(17) ? [{ actorEmail: "own@example.test", createdAt: "2026-12-24" }] : [{ actorEmail: "other@example.test", createdAt: "2026-12-25" }];
            return { limit: async () => rows, orderBy: () => ({ limit: async () => rows }) };
          },
        };
      },
    }),
  };
  return { ...schema, db };
});
const path = "/api/settings/crawler-visibility";
async function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api", (await import("../tenant-settings")).default);
  return app;
}
beforeEach(() => {
  process.env.NODE_ENV = "production";
  actor = { id: 1, email: "admin@example.test", role: "admin", tenantId: 17, status: "approved" };
  allowed = true;
  constraints = [];
});
afterEach(() => { process.env.NODE_ENV = originalEnv; });
describe("crawler settings authorization and tenant privacy", () => {
  it("never exposes global settings or edits to non-global administrators", async () => {
    const app = await buildApp();
    expect((await supertest(app).get(path + "/global")).status).toBe(403);
    expect((await supertest(app).patch(path + "/global").send({ searchIndexingEnabled: true })).status).toBe(403);
    expect(constraints).toHaveLength(0);
  });
  it("only reads the actor's assigned tenant and audit history, regardless of query", async () => {
    const result = await supertest(await buildApp()).get(path + "?tenantId=66");
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ tenant: { searchIndexingEnabled: false }, effective: { searchIndexingEnabled: false }, permissionCeiling: { searchIndexingEnabled: true }, lastModified: { actorEmail: "own@example.test" } });
    expect(constraints).toEqual(expect.arrayContaining([expect.objectContaining({ params: ["tenant_crawler_settings", 17] })]));
    expect(constraints.some(q => q.params.includes(66))).toBe(false);
  });
  it("requires approval and actual tenant permissions and rejects tenant spoof in writes", async () => {
    const app = await buildApp();
    allowed = false;
    expect((await supertest(app).get(path)).status).toBe(403);
    expect((await supertest(app).patch(path).send({ searchIndexingEnabled: true })).status).toBe(403);
    allowed = true;
    expect((await supertest(app).patch(path).send({ searchIndexingEnabled: true, tenantId: 66 })).status).toBe(400);
    actor!.status = "pending";
    expect((await supertest(app).get(path)).status).toBe(403);
    actor = null;
    expect((await supertest(app).get(path)).status).toBe(401);
    expect(constraints).toHaveLength(0);
  });
  it("lets global admin manage globals without granting arbitrary tenant access", async () => {
    actor = { ...actor!, role: "global_admin", tenantId: null };
    const app = await buildApp();
    expect((await supertest(app).get(path + "?tenantId=17")).status).toBe(403);
    expect((await supertest(app).get(path + "/global")).status).toBe(200);
  });
});
