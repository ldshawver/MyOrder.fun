import { randomUUID } from "node:crypto";
import express, { type RequestHandler } from "express";
import supertest from "supertest";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const provider = vi.hoisted(() => vi.fn());
vi.mock("../../lib/zappyAiProvider", () => ({ postChatCompletion: provider }));

type Actor = NonNullable<Express.Request["dbUser"]>;
const actors = new Map<string, Actor>();
const attachTestActor: RequestHandler = (req, res, next) => {
  const actor = actors.get(req.get("x-test-actor") ?? "");
  if (!actor) { res.status(401).json({ error: "Sign-in required" }); return; }
  req.dbUser = actor;
  next();
};

vi.mock("../../lib/auth", () => ({
  requireAuth: ((req, res, next) => attachTestActor(req, res, next)) satisfies RequestHandler,
  loadDbUser: ((_req, _res, next) => next()) satisfies RequestHandler,
  requireDbUser: ((_req, _res, next) => next()) satisfies RequestHandler,
  requireApproved: ((req, res, next) => {
    if (req.dbUser?.status !== "approved") { res.status(403).json({ error: "Approval required" }); return; }
    next();
  }) satisfies RequestHandler,
}));

const databaseUrl = process.env.MYORDER_CHECKOUT_DATABASE_URL;
describe.skipIf(!databaseUrl)("Zappy support chat on PostgreSQL", () => {
  const app = express();
  const http = supertest(app);
  let database: typeof import("@workspace/db") | undefined;
  let tenantIds: number[] = [];
  const api = "/api/support-chat";
  const post = (actor: string, path: string) => http.post(api + path).set("x-test-actor", actor).set("Authorization", "Bearer chat-test");
  const get = (actor: string, path: string) => http.get(api + path).set("x-test-actor", actor);

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || !url.pathname.startsWith("/myorder_p0_owner_approval_")) {
      throw new Error("Expected a local disposable MyOrder database");
    }
    process.env.DATABASE_URL = databaseUrl;
    process.env.DB_SSL = "false";
    database = await import("@workspace/db");
    const { db, tenantsTable, usersTable } = database;
    const [store, otherStore] = await db.insert(tenantsTable).values([
      { name: "Zappy chat fixture", slug: `chat-${randomUUID()}`, status: "active" },
      { name: "Zappy other tenant", slug: `chat-${randomUUID()}`, status: "active" },
    ]).returning();
    tenantIds = [store.id, otherStore.id];
    for (const [name, role, tenantId, status] of [
      ["customer", "user", store.id, "approved"],
      ["otherCustomer", "user", store.id, "approved"],
      ["pending", "user", store.id, "pending"],
      ["csr", "csr", store.id, "approved"],
      ["secondCsr", "csr", store.id, "approved"],
      ["otherCsr", "csr", otherStore.id, "approved"],
    ] as const) {
      const [actor] = await db.insert(usersTable).values({ clerkId: `test_${randomUUID()}`, role, tenantId, status }).returning();
      actors.set(name, actor);
    }
    app.use(express.json());
    app.use("/api", (await import("../support-chat")).default);
  });

  afterAll(async () => {
    if (!database || !tenantIds.length) return;
    const { db, supportThreads, usersTable, tenantsTable, pool } = database;
    await db.delete(supportThreads).where(inArray(supportThreads.tenantId, tenantIds));
    await db.delete(usersTable).where(inArray(usersTable.tenantId, tenantIds));
    await db.delete(tenantsTable).where(inArray(tenantsTable.id, tenantIds));
    await pool.end();
  });

  it("persists one thread, hands off on AI outage, and keeps the CSR reply in the customer transcript", async () => {
    provider.mockRejectedValueOnce(new Error("test provider unavailable"));
    await http.get(api + "/staff").expect(401);
    await get("pending", "/customer?subject=general").expect(403);
    await get("customer", "/staff").expect(403);
    await post("customer", "/customer").send({ subject: "order", orderId: 2147483647 }).expect(404);
    const { body: { thread } } = await post("customer", "/customer").send({ subject: "checkout" }).expect(200);
    const repeatedOpen = await post("customer", "/customer").send({ subject: "checkout" }).expect(200);
    expect(repeatedOpen.body.thread.id).toBe(thread.id);

    const message = { requestId: randomUUID(), body: "Can someone help me finish checkout?" };
    const sent = await post("customer", `/customer/${thread.id}/messages`).send(message).expect(200);
    expect(sent.body.thread.state).toBe("queued");
    const replay = await post("customer", `/customer/${thread.id}/messages`).send(message).expect(200);
    expect(replay.body.messages).toHaveLength(1);
    await post("otherCustomer", `/customer/${thread.id}/messages`).send(message).expect(404);
    expect((await get("otherCsr", "/staff").expect(200)).body.threads).toEqual([]);
    await post("otherCsr", `/staff/${thread.id}/claim`).send({}).expect(409);

    const claims = await Promise.all(["csr", "secondCsr"].map(async actor => ({
      actor, response: await post(actor, `/staff/${thread.id}/claim`).send({}),
    })));
    expect(claims.map(({ response }) => response.status).sort()).toEqual([200, 409]);
    const winner = claims.find(({ response }) => response.status === 200)!.actor;
    const loser = claims.find(({ response }) => response.status === 409)!.actor;
    await get(loser, `/staff/${thread.id}`).expect(404);
    const reply = { requestId: randomUUID(), body: "I can help with that." };
    await post(winner, `/staff/${thread.id}/messages`).send(reply).expect(200);
    await post(winner, `/staff/${thread.id}/messages`).send(reply).expect(200);
    const customer = await get("customer", "/customer?subject=checkout").expect(200);
    expect(customer.body.messages.map((entry: { sender: string; body: string }) => [entry.sender, entry.body])).toEqual([
      ["customer", message.body], ["staff", reply.body],
    ]);
    await post(winner, `/staff/${thread.id}/close`).send({}).expect(200);
    const { db, supportThreads } = database!;
    const [closed] = await db.select().from(supportThreads).where(and(eq(supportThreads.id, thread.id), eq(supportThreads.tenantId, tenantIds[0])));
    expect(closed.state).toBe("closed");
  });

  it("does not append a late Zappy answer after a customer requests a CSR", async () => {
    let release!: (value: unknown) => void;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    provider.mockImplementationOnce(() => {
      markStarted();
      return new Promise(resolve => { release = resolve; });
    });
    const { body: { thread } } = await post("customer", "/customer").send({ subject: "general" }).expect(200);
    const sending = post("customer", `/customer/${thread.id}/messages`)
      .send({ requestId: randomUUID(), body: "Please help." }).expect(200).then(result => result);
    await started;
    try {
      await post("customer", `/customer/${thread.id}/handoff`).send({}).expect(200);
    } finally {
      release({ choices: [{ message: { content: "Late AI reply" } }] });
    }
    expect((await sending).body.messages.map((entry: { sender: string }) => entry.sender)).toEqual(["customer"]);
  });
});
