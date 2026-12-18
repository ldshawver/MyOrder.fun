import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const url = process.env.MYORDER_CHECKOUT_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite("order correction inventory and audit transactions (PostgreSQL 16)", () => {
  let model: typeof import("@workspace/db");
  let corrections: typeof import("../../lib/orderCorrections");
  let reservations: typeof import("../../lib/inventoryReservations");

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!/^(localhost|127\.0\.0\.1|::1)$/.test(parsed.hostname)
      || !/^myorder_p0_owner_approval_/.test(decodeURIComponent(parsed.pathname.slice(1)))) {
      throw new Error("Order correction tests require the disposable local checkout database");
    }
    process.env.DATABASE_URL = url;
    process.env.DB_SSL = "false";
    model = await import("@workspace/db");
    corrections = await import("../../lib/orderCorrections");
    reservations = await import("../../lib/inventoryReservations");
    const result = await model.pool.query("SELECT current_setting('server_version_num')::int AS version");
    expect(result.rows[0].version).toBeGreaterThanOrEqual(160000);
    expect(result.rows[0].version).toBeLessThan(170000);
  });
  afterAll(async () => { await model?.pool.end(); });

  async function fixture() {
    return model.db.transaction(async tx => {
      const unique = randomUUID();
      const [tenant] = await tx.insert(model.tenantsTable).values({ name: "Correction fixture", slug: `correction-${unique}`, status: "active" }).returning();
      const [actor] = await tx.insert(model.usersTable).values({ tenantId: tenant.id, clerkId: `correction-${unique}`,
        email: `${unique}@correction.invalid`, firstName: "Correction", lastName: "Fixture", role: "admin", status: "approved", isActive: true }).returning();
      const [product] = await tx.insert(model.catalogItemsTable).values({ tenantId: tenant.id, name: "Correction Item",
        price: "10.00", category: "Menu", merchantBrand: "alavont", isAvailable: true }).returning();
      const [location] = await tx.insert(model.inventoryLocationsTable).values({ tenantId: tenant.id,
        name: "Correction Front", type: "storefront", isActive: true }).returning();
      await tx.insert(model.inventoryBalancesTable).values({ tenantId: tenant.id, productId: product.id,
        locationId: location.id, quantityOnHand: "5", parLevel: "1" });
      const [source] = await tx.insert(model.ordersTable).values({ tenantId: tenant.id, customerId: actor.id,
        status: "ready", fulfillmentStatus: "ready", paymentStatus: "unpaid", selectedPaymentMethod: "cash", paymentMethod: "cash",
        subtotal: "20.00", total: "20.00", deliveryMethod: "pickup", taxSnapshot: { marker: "original immutable sale" } }).returning();
      const [item] = await tx.insert(model.orderItemsTable).values({ orderId: source.id, catalogItemId: product.id,
        catalogItemName: product.name, quantity: 2, unitPrice: "10.00", totalPrice: "20.00" }).returning();
      const held = await reservations.reserveCheckoutInventoryByOrderType(tx, tenant.id, source.id, product.id, 2, "ONLINE", item.id);
      expect(held).not.toBeNull();
      return { tenantId: tenant.id, source, actor, product, item,
        context: { orderId: source.id, expectedUpdatedAt: source.updatedAt.toISOString(), reason: "Customer revised the items" } };
    });
  }
  async function cashFixture() {
    const f = await fixture();
    const [shift] = await model.db.insert(model.labTechShiftsTable).values({
      tenantId: f.tenantId, techId: f.actor.id, boxAssignmentId: "fixture", paymentTotalsJson: { cash: 30, card: 5 },
    }).returning();
    await model.pool.query("UPDATE orders SET assigned_shift_id=$1, payment_status='paid', amount_tendered=20, change_given=0, remaining_tender_amount=20, taxable_subtotal=0, non_taxable_subtotal=20 WHERE id=$2", [shift.id,f.source.id]);
    await model.db.insert(model.cashLedgerEntriesTable).values({
      tenantId: f.tenantId, shiftId: shift.id, orderId: f.source.id, csrUserId: f.actor.id, actorUserId: f.actor.id,
      boxAssignmentId: "fixture", amount: "20", amountTendered: "20", changeGiven: "0",
      entryType: "cash_sale_closeout", idempotencyKey: randomUUID(),
    });
    const { correctExternalTender } = await import("../../lib/externalTender");
    const data = { provider: "Square", amount: "20.00", reason: "Wrong tender entered", reference: randomUUID(), confirmed: true };
    const post = (override = {}, actor = f.actor.id, tenant = f.tenantId) =>
      correctExternalTender(tenant, actor, f.source.id, { ...data, ...override });
    return { ...f, shift, post, data };
  }

  it("reclassifies once on concurrent identical requests without changing sale or inventory", async () => {
    const f = await cashFixture();
    const { pool } = model;
    const results = await Promise.all([f.post(), f.post()]);
    expect(results.map(r => r.status)).toEqual([200,200]);
    expect(results.filter(r => "replayed" in r && r.replayed)).toHaveLength(1);
    expect((await f.post({ reason: "Different request" })).status).toBe(409);
    expect((await pool.query("SELECT payment_method, payment_status, status, total FROM orders WHERE id=$1",[f.source.id])).rows)
      .toEqual([{ payment_method: "external_digital", payment_status: "paid", status: "ready", total: "20.00" }]);
    expect((await pool.query("SELECT payment_totals_json FROM lab_tech_shifts WHERE id=$1",[f.shift.id])).rows[0].payment_totals_json)
      .toEqual({ cash: 10, external_digital: 20, card: 5 });
    expect((await pool.query("SELECT sum(amount)::int AS net, count(*)::int AS entries FROM cash_ledger_entries WHERE order_id=$1",[f.source.id])).rows).toEqual([{ net: 0, entries: 2 }]);
    expect((await pool.query("SELECT status FROM inventory_reservations WHERE order_id=$1",[f.source.id])).rows).toEqual([{ status: "reserved" }]);
    expect((await pool.query("SELECT id FROM inventory_movements WHERE order_id=$1",[f.source.id])).rows).toHaveLength(0);
    const audits = await model.db.select().from(model.auditLogsTable);
    const records = audits.filter(row => row.tenantId === f.tenantId && row.action === "CASH_TO_EXTERNAL_DIGITAL");
    expect(records).toHaveLength(1);
    expect(records[0].metadata).toMatchObject({ from: "cash", to: "external_digital", provider: "Square", gatewayVerified: false });
    expect(JSON.stringify(records)).not.toContain(f.data.reference);
  });

  it("refuses unconfirmed, mismatched, cross-tenant, unauthorized, split, refunded and closed corrections", async () => {
    const f = await cashFixture(), other = await fixture();
    expect((await f.post({}, other.actor.id)).status).toBe(403);
    expect((await f.post({}, other.actor.id, other.tenantId)).status).toBe(404);
    expect((await f.post({ confirmed: false })).status).toBe(422);
    expect((await f.post({ amount: "19.00" })).status).toBe(409);
    const { pool } = model;
    await pool.query("UPDATE users SET role='csr' WHERE id=$1",[f.actor.id]);
    expect((await f.post()).status).toBe(403);
    await pool.query("UPDATE users SET role='admin' WHERE id=$1",[f.actor.id]);
    for (const status of ["unpaid","pending","partially_refunded","refunded"]) {
      await pool.query("UPDATE orders SET payment_status=$1 WHERE id=$2",[status,f.source.id]);
      expect((await f.post()).status).toBe(409);
    }
    await pool.query("UPDATE orders SET payment_status='paid',customer_credit_applied=1 WHERE id=$1",[f.source.id]);
    expect((await f.post()).status).toBe(409);
    await pool.query("UPDATE orders SET customer_credit_applied=0, status='completed' WHERE id=$1",[f.source.id]);
    expect((await f.post()).status).toBe(409);
    await pool.query("UPDATE orders SET status='ready',taxable_subtotal=20 WHERE id=$1",[f.source.id]);
    expect((await f.post()).status).toBe(409);
    await pool.query("UPDATE orders SET taxable_subtotal=0 WHERE id=$1",[f.source.id]);
    await pool.query("UPDATE lab_tech_shifts SET status='supervisor_pending' WHERE id=$1",[f.shift.id]);
    expect((await f.post()).status).toBe(409);
    expect((await pool.query("SELECT amount FROM cash_ledger_entries WHERE order_id=$1",[f.source.id])).rows).toEqual([{amount:"20.00"}]);
  });

  type Fixture = Awaited<ReturnType<typeof fixture>>;
  async function replace(input: Fixture, quantity: number, failAfterSave = false) {
    return model.db.transaction(async tx => {
      const previous = await corrections.prepareOrderCorrection(tx, input.tenantId, input.actor.id, input.context);
      const [replacement] = await tx.insert(model.ordersTable).values({ tenantId: input.tenantId, customerId: input.actor.id,
        status: "submitted", paymentStatus: "unpaid", paymentMethod: "cash", deliveryMethod: "pickup",
        subtotal: (quantity * 10).toFixed(2), total: (quantity * 10).toFixed(2) }).returning();
      const [item] = await tx.insert(model.orderItemsTable).values({ orderId: replacement.id, catalogItemId: input.product.id,
        catalogItemName: input.product.name, quantity, unitPrice: "10.00", totalPrice: (quantity * 10).toFixed(2) }).returning();
      const held = await reservations.reserveCheckoutInventoryByOrderType(tx, input.tenantId, replacement.id, input.product.id, quantity, "ONLINE", item.id);
      if (!held) throw new Error("Insufficient inventory for correction");
      await corrections.finishOrderCorrection(tx, { tenantId: input.tenantId, context: input.context, actor: input.actor,
        ip: null, source: previous.source, originalItems: previous.items, replacement });
      if (failAfterSave) throw new Error("Simulated failure before commit");
      return replacement;
    });
  }

  it("searches the real option schema with catalog pricing and tenant isolation", async () => {
    const left = await fixture();
    const right = await fixture();
    const result = await corrections.searchOrderCorrectionProducts(model.db, left.tenantId, "Correction");
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ id: left.product.id, price: 10 });
    expect(result[0].optionId).toBeGreaterThan(0);
    expect(result.some(item => item.id === right.product.id)).toBe(false);
    expect(await corrections.searchOrderCorrectionProducts(model.db, left.tenantId, "' OR 1=1 --")).toEqual([]);
  });

  it("commits the replacement, releases the original hold, and preserves original items and totals", async () => {
    const input = await fixture();
    const replacement = await replace(input, 3);
    const source = await model.pool.query("SELECT status,total,tax_snapshot FROM orders WHERE id=$1", [input.source.id]);
    expect(source.rows[0]).toMatchObject({ status: "cancelled", total: "20.00", tax_snapshot: { marker: "original immutable sale" } });
    const original = await model.pool.query("SELECT quantity,total_price FROM order_items WHERE order_id=$1", [input.source.id]);
    expect(original.rows[0]).toMatchObject({ quantity: 2, total_price: "20.00" });
    const held = await model.pool.query("SELECT order_id,status,quantity FROM inventory_reservations WHERE order_id=ANY($1::int[]) ORDER BY order_id", [[input.source.id, replacement.id]]);
    expect(held.rows.some(row => row.order_id === input.source.id && row.status === "reserved")).toBe(false);
    expect(held.rows.filter(row => row.order_id === replacement.id && row.status === "reserved").reduce((sum, row) => sum + Number(row.quantity), 0)).toBe(3);
    const audit = await model.pool.query("SELECT metadata FROM audit_logs WHERE tenant_id=$1 AND action='ORDER_REPLACED'", [input.tenantId]);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].metadata).toMatchObject({ replacementOrderId: replacement.id, originalTotal: "20.00", replacementTotal: "30.00" });
    expect((await model.pool.query("SELECT count(*)::int AS n FROM cash_ledger_entries WHERE tenant_id=$1", [input.tenantId])).rows[0].n).toBe(0);
  });
  it("rolls back both orders, audit and inventory holds when saving fails", async () => {
    const input = await fixture();
    await expect(replace(input, 3, true)).rejects.toThrow("Simulated failure");
    const orders = await model.pool.query("SELECT status FROM orders WHERE tenant_id=$1", [input.tenantId]);
    expect(orders.rows).toEqual([{ status: "ready" }]);
    const held = await model.pool.query("SELECT sum(quantity)::text AS quantity FROM inventory_reservations WHERE order_id=$1 AND status='reserved'", [input.source.id]);
    expect(Number(held.rows[0].quantity)).toBe(2);
    expect((await model.pool.query("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id=$1 AND action='ORDER_REPLACED'", [input.tenantId])).rows[0].n).toBe(0);
  });
  it("retains the original order and hold when the increased quantity is unavailable", async () => {
    const input = await fixture();
    await expect(replace(input, 6)).rejects.toThrow("Insufficient inventory");
    expect((await model.pool.query("SELECT status FROM orders WHERE id=$1", [input.source.id])).rows[0].status).toBe("ready");
    expect((await model.pool.query("SELECT count(*)::int AS n FROM orders WHERE tenant_id=$1", [input.tenantId])).rows[0].n).toBe(1);
    expect(Number((await model.pool.query("SELECT sum(quantity)::text AS q FROM inventory_reservations WHERE order_id=$1 AND status='reserved'", [input.source.id])).rows[0].q)).toBe(2);
  });
  it("allows only one concurrent correction against the same original revision", async () => {
    const input = await fixture();
    const results = await Promise.allSettled([replace(input, 3), replace(input, 4)]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    expect((await model.pool.query("SELECT count(*)::int AS n FROM orders WHERE tenant_id=$1", [input.tenantId])).rows[0].n).toBe(2);
    expect((await model.pool.query("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id=$1 AND action='ORDER_REPLACED'", [input.tenantId])).rows[0].n).toBe(1);
  });
  it("rejects cross-tenant and wrong-customer corrections without releasing stock", async () => {
    const input = await fixture();
    await expect(model.db.transaction(tx => corrections.prepareOrderCorrection(tx, input.tenantId + 100000, input.actor.id, input.context))).rejects.toThrow("Order not found");
    await expect(model.db.transaction(tx => corrections.prepareOrderCorrection(tx, input.tenantId, input.actor.id + 100000, input.context))).rejects.toThrow("Order not found");
    expect(Number((await model.pool.query("SELECT sum(quantity)::text AS q FROM inventory_reservations WHERE order_id=$1 AND status='reserved'", [input.source.id])).rows[0].q)).toBe(2);
  });
});
