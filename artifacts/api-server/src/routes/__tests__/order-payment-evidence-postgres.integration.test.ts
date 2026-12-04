import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
const url = process.env.MYORDER_CHECKOUT_DATABASE_URL;
const suite = url ? describe : describe.skip;
suite("tenant-scoped payment references (PostgreSQL)", () => {
  let model: typeof import("@workspace/db");
  let load: typeof import("../../lib/orderPaymentEvidence").loadOrderPaymentEvidence;
  beforeAll(async () => {
    const target = new URL(url!);
    if (!/^(localhost|127\.0\.0\.1|::1)$/.test(target.hostname) || !/^myorder_p0_owner_approval_/.test(target.pathname.slice(1))) throw new Error("Requires disposable local checkout database");
    process.env.DATABASE_URL = url; process.env.DB_SSL = "false";
    model = await import("@workspace/db"); load = (await import("../../lib/orderPaymentEvidence")).loadOrderPaymentEvidence;
  });
  afterAll(async () => { await model?.pool.end(); });
  async function fixture() {
    const key = randomUUID();
    const [tenant] = await model.db.insert(model.tenantsTable).values({ name: "Evidence fixture", slug: `evidence-${key}`, status: "active" }).returning();
    const [actor] = await model.db.insert(model.usersTable).values({ tenantId: tenant.id, clerkId: `evidence-${key}`, email: `${key}@evidence.invalid`, role: "admin", status: "approved", isActive: true }).returning();
    const [order] = await model.db.insert(model.ordersTable).values({ tenantId: tenant.id, customerId: actor.id, status: "submitted", paymentStatus: "unpaid", paymentMethod: "paypal", selectedPaymentMethod: "paypal", subtotal: "20.00", total: "20.00" }).returning();
    return { tenant, order };
  }
  it("returns the latest attempt and capture references without changing unpaid accounting", async () => {
    const { tenant, order } = await fixture();
    const base = { tenantId: tenant.id, orderId: order.id, provider: "paypal", providerEnvironment: "sandbox", requestedAmount: "20.00", requestedCurrency: "USD" };
    await model.db.insert(model.paymentAttemptsTable).values({ ...base, providerOrderId: `OLD-${randomUUID()}`, idempotencyKey: randomUUID(), state: "failed" });
    const [latest] = await model.db.insert(model.paymentAttemptsTable).values({ ...base, providerOrderId: `LATEST-${randomUUID()}`, idempotencyKey: randomUUID(), state: "captured", fundingSource: "apple_pay" }).returning();
    const [capture] = await model.db.insert(model.paymentCapturesTable).values({ tenantId: tenant.id, paymentAttemptId: latest.id, provider: "paypal", providerEnvironment: "sandbox", providerCaptureId: `CAP-${randomUUID()}`, amount: "20.00", currency: "USD", state: "completed" }).returning();
    const eventCaptureId = `DECLINED-${randomUUID()}`;
    await model.db.insert(model.paymentWebhookEventsTable).values({ provider: "paypal", providerEnvironment: "sandbox", providerEventId: `WH-${randomUUID()}`, eventType: "PAYMENT.CAPTURE.DECLINED", tenantId: tenant.id, paymentAttemptId: latest.id, providerOrderId: latest.providerOrderId, providerCaptureId: eventCaptureId, processingState: "processed" });
    const evidence = (await load(tenant.id, [order.id])).get(order.id)!;
    expect(evidence).toMatchObject({ providerOrderId: latest.providerOrderId, attemptState: "captured", recordedFundingSource: "apple_pay", captures: [{ id: capture.providerCaptureId, state: "completed" }] });
    expect(evidence.captureEvents).toEqual([{ id: eventCaptureId, eventType: "PAYMENT.CAPTURE.DECLINED" }]);
    expect((await model.pool.query("SELECT payment_status,total FROM orders WHERE id=$1", [order.id])).rows[0]).toEqual({ payment_status: "unpaid", total: "20.00" });
    const foreign = await fixture();
    expect((await load(foreign.tenant.id, [order.id])).get(order.id)).toMatchObject({ providerOrderId: null, captures: [] });
  });
  it("preserves unknown funding and absent references instead of guessing a wallet or transaction", async () => {
    const { tenant, order } = await fixture();
    const evidence = (await load(tenant.id, [order.id])).get(order.id)!;
    expect(evidence).toMatchObject({ providerOrderId: null, recordedFundingSource: null, attemptState: null, captures: [] });
    expect(await load(tenant.id, [])).toEqual(new Map());
  });
});
