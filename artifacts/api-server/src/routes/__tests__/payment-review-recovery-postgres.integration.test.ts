import { randomUUID } from "node:crypto";
import express from "express";
import supertest from "supertest";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ProviderCapture, ProviderOrder } from "../../payments/provider";

vi.mock("@clerk/express", () => ({
  getAuth: (req: express.Request) => ({ userId: req.get("x-test-subject") ?? null, sessionClaims: {} }),
  clerkClient: { users: { getUser: vi.fn(async () => ({ publicMetadata: {} })) } },
}));

const url = process.env.MYORDER_CHECKOUT_DATABASE_URL;
if (process.env.MYORDER_REQUIRE_RECOVERY_POSTGRES === "1" && !url) {
  throw new Error("The recovery CI job requires the disposable checkout database");
}

describe.skipIf(!url)("closed PayPal payment recovery (PostgreSQL)", () => {
  let model: typeof import("@workspace/db");
  let createRouter: typeof import("../paypal-payments").createPayPalRecoveryRouter;

  beforeAll(async () => {
    const target = new URL(url!);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)
      || !target.pathname.startsWith("/myorder_p0_owner_approval_")) {
      throw new Error("Requires a disposable local PostgreSQL fixture");
    }
    process.env.DATABASE_URL = url;
    process.env.DB_SSL = "false";
    vi.stubEnv("MYORDER_OWNER_CLERK_ID", "fixture-owner");
    model = await import("@workspace/db");
    ({ createPayPalRecoveryRouter: createRouter } = await import("../paypal-payments"));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await model?.pool.end();
  });

  async function fixture() {
    const key = randomUUID();
    const [tenant] = await model.db.insert(model.tenantsTable)
      .values({ name: "Recovery fixture", slug: `recovery-${key}`, status: "active" }).returning();
    const actor = async (role: "admin" | "user") => {
      const clerkId = `${role}-${key}`;
      const [row] = await model.db.insert(model.usersTable).values({
        tenantId: tenant.id, clerkId, email: `${clerkId}@recovery.invalid`, role,
        status: "approved", isActive: true, approvedAt: new Date(), approvedByClerkId: "fixture-owner",
        identityStatus: "verified", provisioningStatus: "active",
      }).returning();
      return row;
    };
    const admin = await actor("admin");
    const user = await actor("user");
    const [order] = await model.db.insert(model.ordersTable).values({
      tenantId: tenant.id, customerId: user.id, status: "closed_for_payment_review", fulfillmentStatus: "ready",
      paymentStatus: "unpaid", paymentMethod: "paypal", selectedPaymentMethod: "paypal", deliveryMethod: "pickup",
      subtotal: "20.00", total: "20.00", remainingTenderAmount: "20.00",
    }).returning();
    const capture: ProviderCapture = {
      orderId: `ORDER-${key}`, captureId: `CAPTURE-${key}`, status: "COMPLETED",
      amount: { value: "20.00", currency: "USD" },
    };
    await model.db.insert(model.paymentAttemptsTable).values({
      tenantId: tenant.id, orderId: order.id, provider: "paypal", providerEnvironment: "sandbox",
      providerOrderId: capture.orderId, idempotencyKey: key, requestedAmount: "20.00",
      requestedCurrency: "USD", state: "approved",
    });
    const remote: ProviderOrder = {
      id: capture.orderId, status: "COMPLETED", amount: capture.amount, capture, payeeMerchantId: "MERCHANT",
    };
    const provider = {
      getOrder: vi.fn(async () => remote), getCapture: vi.fn(async () => ({ ...capture })),
      createOrder: vi.fn(), captureOrder: vi.fn(), refundCapture: vi.fn(),
    };
    const factory = vi.fn(async () => ({ provider, trustedMerchantId: "MERCHANT" }));
    const app = express();
    app.use(express.json(), createRouter(factory));
    const send = (subject?: string, orderId = order.id) => {
      const request = supertest(app).post(`/admin/payments/paypal/orders/${orderId}/recover-closed-review`);
      if (subject) request.set("x-test-subject", subject);
      return request.send({ reason: "Verified existing PayPal capture" });
    };
    const complete = (subject?: string, body: Record<string, unknown> = { pickupConfirmed: true, reason: "Pickup confirmed in person" }, orderId = order.id) => {
      const request = supertest(app).post(`/admin/payments/paypal/orders/${orderId}/complete-inventory-review`);
      if (subject) request.set("x-test-subject", subject);
      return request.send(body);
    };
    const stock = async (confirmed = false) => {
      const [product] = await model.db.insert(model.catalogItemsTable).values({ tenantId: tenant.id, name: `Review stock ${key}`, category: "Menu", price: "1", isAvailable: true }).returning();
      const [location] = await model.db.insert(model.inventoryLocationsTable).values({ tenantId: tenant.id, type: "storefront", name: `Review ${key}`, isActive: true }).returning();
      await model.db.insert(model.inventoryBalancesTable).values({ tenantId: tenant.id, productId: product.id, locationId: location.id, quantityOnHand: "5", parLevel: "0" });
      await model.db.execute(sql`INSERT INTO inventory_valuation_states(tenant_id,inventory_entity_type,catalog_item_id,cost_status,known_quantity,average_unit_cost,inventory_value) VALUES(${tenant.id},'catalog',${product.id},'known',5,2,10)`);
      const [item] = await model.db.insert(model.orderItemsTable).values({ orderId: order.id, catalogItemId: product.id, catalogItemName: product.name, quantity: 1, unitPrice: "1", totalPrice: "1" }).returning();
      await model.db.execute(sql`INSERT INTO inventory_reservations(order_id,order_item_id,catalog_item_id,location_id,quantity,status,idempotency_key,expires_at) VALUES(${order.id},${item.id},${product.id},${location.id},1,${confirmed ? "confirmed" : "reserved"},${`review:${key}`},now()+interval '1 hour')`);
      return { product, location, item };
    };
    const snapshot = async () => (await model.pool.query(
      `SELECT status, payment_status, fulfillment_status,
         (SELECT count(*)::int FROM payment_captures WHERE tenant_id = $1) AS captures,
         (SELECT count(*)::int FROM payment_recovery_inventory_reviews WHERE tenant_id = $1) AS reviews,
         (SELECT count(*)::int FROM audit_logs WHERE tenant_id = $1 AND action = 'PAYPAL_PAYMENT_REVIEW_RECOVERED') AS audits
       FROM orders WHERE tenant_id = $1 AND id = $2`, [tenant.id, order.id],
    )).rows[0];
    return { tenant, order, admin, user, remote, provider, factory, send, complete, stock, snapshot };
  }

  it("records one payment, inventory review and audit across concurrent requests", async () => {
    const f = await fixture();
    const results = await Promise.all([f.send(f.admin.clerkId), f.send(f.admin.clerkId)]);
    expect(results.map(result => result.status)).toEqual([200, 200]);
    expect(results.map(result => result.body.status).sort()).toEqual(["already_recorded", "recorded"]);
    expect(f.factory).toHaveBeenCalledWith(f.tenant.id, "sandbox");
    expect(await f.snapshot()).toMatchObject({
      status: "closed_for_payment_review", payment_status: "paid", fulfillment_status: "ready",
      captures: 1, reviews: 1, audits: 1,
    });
    expect(f.provider.createOrder).not.toHaveBeenCalled();
    expect(f.provider.captureOrder).not.toHaveBeenCalled();
    expect(f.provider.refundCapture).not.toHaveBeenCalled();
  });

  it("rejects an unauthenticated user, an unprivileged user and a different tenant", async () => {
    const f = await fixture();
    const other = await fixture();
    expect((await f.send()).status).toBe(401);
    expect((await f.send(f.user.clerkId)).status).toBe(403);
    expect((await f.send(other.admin.clerkId)).body.error).toBe("RECOVERY_NOT_ELIGIBLE");
    expect(f.factory).not.toHaveBeenCalled();
    expect(await f.snapshot()).toMatchObject({ payment_status: "unpaid", captures: 0, reviews: 0, audits: 0 });
  });

  it("rejects merchant and capture identity mismatches before writing", async () => {
    const f = await fixture();
    f.remote.payeeMerchantId = "OTHER-MERCHANT";
    expect((await f.send(f.admin.clerkId)).body.error).toBe("CAPTURE_NOT_VERIFIED");
    f.remote.payeeMerchantId = "MERCHANT";
    f.provider.getCapture.mockResolvedValueOnce({ ...f.remote.capture!, captureId: "OTHER-CAPTURE" });
    expect((await f.send(f.admin.clerkId)).body.error).toBe("CAPTURE_MISMATCH");
    expect(await f.snapshot()).toMatchObject({ payment_status: "unpaid", captures: 0, reviews: 0, audits: 0 });
  });

  it("rolls back capture, inventory review and payment on audit failure", async () => {
    const f = await fixture();
    const constraint = "test_recovery_audit_failure";
    await model.pool.query(`ALTER TABLE audit_logs ADD CONSTRAINT ${constraint}
      CHECK (action <> 'PAYPAL_PAYMENT_REVIEW_RECOVERED') NOT VALID`);
    try {
      expect((await f.send(f.admin.clerkId)).status).toBe(502);
      expect(await f.snapshot()).toMatchObject({ payment_status: "unpaid", captures: 0, reviews: 0, audits: 0 });
    } finally {
      await model.pool.query(`ALTER TABLE audit_logs DROP CONSTRAINT ${constraint}`);
    }
  });

  it("requires pickup confirmation and completes the review once without PayPal calls", async () => {
    const f = await fixture(); await f.send(f.admin.clerkId); const stock = await f.stock(true);
    expect((await f.complete(f.user.clerkId)).status).toBe(403);
    expect((await f.complete(f.admin.clerkId, { reason: "missing pickup" })).status).toBe(502);
    const results = await Promise.all([f.complete(f.admin.clerkId), f.complete(f.admin.clerkId)]);
    expect(results.map(result => result.status)).toEqual([200, 200]);
    const movement = await model.pool.query("SELECT count(*)::int AS n FROM inventory_movements WHERE order_id=$1 AND movement_type='sale'", [f.order.id]);
    expect(movement.rows[0]!.n).toBe(1);
    const order = await model.pool.query("SELECT status,fulfillment_status FROM orders WHERE id=$1", [f.order.id]);
    expect(order.rows[0]).toEqual({ status: "completed", fulfillment_status: "completed" });
    expect(f.provider.getOrder).toHaveBeenCalledTimes(1);
    expect(f.provider.getCapture).toHaveBeenCalledTimes(1);
    expect(f.provider.createOrder).not.toHaveBeenCalled(); expect(f.provider.captureOrder).not.toHaveBeenCalled(); expect(f.provider.refundCapture).not.toHaveBeenCalled();
    expect((await model.pool.query("SELECT quantity_on_hand::text AS q FROM inventory_balances WHERE tenant_id=$1 AND product_id=$2", [f.tenant.id, stock.product.id])).rows[0]!.q).toBe("4.000000");
  });

  it("does not let another tenant complete a review or change its stock", async () => {
    const f = await fixture(); const other = await fixture(); await f.send(f.admin.clerkId); const stock = await f.stock();
    expect((await f.complete(other.admin.clerkId)).status).toBe(409);
    expect((await model.pool.query("SELECT status,fulfillment_status FROM orders WHERE id=$1", [f.order.id])).rows[0]).toEqual({ status: "closed_for_payment_review", fulfillment_status: "ready" });
    expect((await model.pool.query("SELECT quantity_on_hand::text AS q FROM inventory_balances WHERE tenant_id=$1 AND product_id=$2", [f.tenant.id, stock.product.id])).rows[0]!.q).toBe("5.000000");
    expect((await model.pool.query("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id=$1 AND action='PAYPAL_PAYMENT_REVIEW_INVENTORY_COMPLETED'", [f.tenant.id])).rows[0]!.n).toBe(0);
  });

  it("rolls back the movement, balance, review, order, and audit if completion audit write fails, then retries", async () => {
    const f = await fixture(); await f.send(f.admin.clerkId); const stock = await f.stock();
    const constraint = "test_inventory_review_completion_audit_failure";
    await model.pool.query(`ALTER TABLE audit_logs ADD CONSTRAINT ${constraint} CHECK (action <> 'PAYPAL_PAYMENT_REVIEW_INVENTORY_COMPLETED') NOT VALID`);
    try {
      expect((await f.complete(f.admin.clerkId)).status).toBe(502);
      expect((await model.pool.query("SELECT count(*)::int AS n FROM inventory_movements WHERE order_id=$1 AND movement_type='sale'", [f.order.id])).rows[0]!.n).toBe(0);
      expect((await model.pool.query("SELECT quantity_on_hand::text AS q FROM inventory_balances WHERE tenant_id=$1 AND product_id=$2", [f.tenant.id, stock.product.id])).rows[0]!.q).toBe("5.000000");
      expect((await model.pool.query("SELECT status,fulfillment_status FROM orders WHERE id=$1", [f.order.id])).rows[0]).toEqual({ status: "closed_for_payment_review", fulfillment_status: "ready" });
      expect((await model.pool.query("SELECT state FROM payment_recovery_inventory_reviews WHERE order_id=$1", [f.order.id])).rows[0]).toEqual({ state: "pending" });
    } finally { await model.pool.query(`ALTER TABLE audit_logs DROP CONSTRAINT ${constraint}`); }
    expect((await f.complete(f.admin.clerkId)).status).toBe(200);
    expect((await model.pool.query("SELECT count(*)::int AS n FROM inventory_movements WHERE order_id=$1 AND movement_type='sale'", [f.order.id])).rows[0]!.n).toBe(1);
  });
});
