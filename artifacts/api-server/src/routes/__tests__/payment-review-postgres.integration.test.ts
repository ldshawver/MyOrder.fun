import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
const url = process.env.MYORDER_CHECKOUT_DATABASE_URL;
const suite = url ? describe : describe.skip;
suite("operational payment review closure (disposable PostgreSQL)", () => {
  let model: typeof import("@workspace/db");
  let close: typeof import("../../lib/closeOrderForPaymentReview").closeOrderForPaymentReview;
  beforeAll(async () => {
    const target = new URL(url!);
    if (!/^(localhost|127\.0\.0\.1|::1)$/.test(target.hostname) || !/^myorder_p0_owner_approval_/.test(target.pathname.slice(1))) throw new Error("Requires disposable local checkout database");
    process.env.DATABASE_URL = url; process.env.DB_SSL = "false";
    model = await import("@workspace/db");
    close = (await import("../../lib/closeOrderForPaymentReview")).closeOrderForPaymentReview;
  });
  afterAll(async () => { await model?.pool.end(); });
  async function fixture() {
    const key = randomUUID();
    const [tenant] = await model.db.insert(model.tenantsTable).values({ name: "Review fixture", slug: `review-${key}`, status: "active" }).returning();
    const [actor] = await model.db.insert(model.usersTable).values({ tenantId: tenant.id, clerkId: `review-${key}`, email: `${key}@review.invalid`, role: "admin", status: "approved", isActive: true }).returning();
    const [order] = await model.db.insert(model.ordersTable).values({ tenantId: tenant.id, customerId: actor.id, status: "ready", fulfillmentStatus: "ready", paymentStatus: "unpaid", paymentMethod: "paypal", selectedPaymentMethod: "paypal", deliveryMethod: "pickup", subtotal: "20.00", total: "20.00", remainingTenderAmount: "20.00" }).returning();
    return { tenantId: tenant.id, id: order.id, actor, expectedUpdatedAt: order.updatedAt.toISOString(), reason: "Keep unresolved evidence for review", ip: null };
  }
  it("serializes duplicate closures and writes one audit without changing money", async () => {
    const f = await fixture();
    const results = await Promise.all([model.db.transaction(tx => close(tx, f)), model.db.transaction(tx => close(tx, f))]);
    expect(results.filter(r => r.changed)).toHaveLength(1);
    const row = (await model.pool.query("SELECT status,payment_status,total,fulfillment_status FROM orders WHERE id=$1", [f.id])).rows[0];
    expect(row).toMatchObject({ status: "closed_for_payment_review", payment_status: "unpaid", total: "20.00", fulfillment_status: "ready" });
    expect((await model.pool.query("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id=$1 AND action='ORDER_CLOSED_FOR_PAYMENT_REVIEW'", [f.tenantId])).rows[0].n).toBe(1);
  });
  it("rolls back the order when audit persistence fails", async () => {
    const f = await fixture();
    await expect(model.db.transaction(tx => close(tx, { ...f, actor: { ...f.actor, id: 2147483647 } }))).rejects.toThrow();
    expect((await model.pool.query("SELECT status FROM orders WHERE id=$1", [f.id])).rows[0].status).toBe("ready");
    expect((await model.pool.query("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id=$1", [f.tenantId])).rows[0].n).toBe(0);
  });
  it("waits for in-flight settlement and rejects closing the now-paid order", async () => {
    const f = await fixture(); const client = await model.pool.connect();
    try {
      await client.query("BEGIN"); await client.query("SELECT pg_advisory_xact_lock($1,$2)", [f.tenantId, f.id]);
      await client.query("UPDATE orders SET payment_status='paid' WHERE id=$1", [f.id]);
      let finished = false;
      const pending = model.db.transaction(tx => close(tx, f)).then(() => { finished = true; return null; }, error => { finished = true; return error; });
      await new Promise(resolve => setTimeout(resolve, 100)); expect(finished).toBe(false);
      await client.query("COMMIT");
      expect(await pending).toMatchObject({ status: 409 });
      expect((await model.pool.query("SELECT status,payment_status FROM orders WHERE id=$1", [f.id])).rows[0]).toMatchObject({ status: "ready", payment_status: "paid" });
    } finally { await client.query("ROLLBACK"); client.release(); }
  });
  it("rejects capture against a real review-closed row before any provider request", async () => {
    const f = await fixture();
    const [attempt] = await model.db.insert(model.paymentAttemptsTable).values({ tenantId: f.tenantId, orderId: f.id, provider: "paypal", providerEnvironment: "sandbox", providerOrderId: `P-${randomUUID()}`, idempotencyKey: randomUUID(), requestedAmount: "20.00", requestedCurrency: "USD", state: "approved" }).returning();
    await model.db.transaction(tx => close(tx, f));
    const captureOrder = vi.fn(); const finalize = vi.fn();
    const { PaymentService } = await import("../../payments/service");
    await expect(new PaymentService({ environment: "sandbox" } as never, { captureOrder } as never).capture({ tenantId: f.tenantId, customerId: f.actor.id, orderId: f.id, attemptId: attempt.id, idempotencyKey: randomUUID(), finalize })).rejects.toMatchObject({ code: "INVALID_ORDER_STATE" });
    expect(captureOrder).not.toHaveBeenCalled(); expect(finalize).not.toHaveBeenCalled();
  });
});
