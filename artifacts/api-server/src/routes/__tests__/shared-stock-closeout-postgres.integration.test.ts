import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const url = process.env.MYORDER_CHECKOUT_DATABASE_URL;
// CI sets this guard so a missing fixture becomes a hard failure rather than
// a green, skipped test run.
const suite = url || process.env.MYORDER_REQUIRE_SHARED_STOCK_POSTGRES === "1" ? describe : describe.skip;

/**
 * This deliberately uses the assembled checkout-schema fixture.  The unit
 * attribution test cannot prove row locks, valuation locks, or transaction
 * rollback across the reservation and sale ledgers.
 */
suite("shared-stock reservations and closeout (PostgreSQL 16)", () => {
  let model: typeof import("@workspace/db");
  let reservations: typeof import("../../lib/inventoryReservations");
  let ledger: typeof import("../../lib/inventoryMovementLedger");

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!/^(localhost|127\.0\.0\.1|::1)$/.test(parsed.hostname) || !/^myorder_p0_owner_approval_/.test(parsed.pathname.slice(1))) {
      throw new Error("Shared-stock tests require the disposable checkout PostgreSQL database");
    }
    process.env.DATABASE_URL = url;
    process.env.DB_SSL = "false";
    model = await import("@workspace/db");
    reservations = await import("../../lib/inventoryReservations");
    ledger = await import("../../lib/inventoryMovementLedger");
    const version = await model.pool.query<{ version: number }>("SELECT current_setting('server_version_num')::int AS version");
    expect(version.rows[0]!.version).toBeGreaterThanOrEqual(160000);
    expect(version.rows[0]!.version).toBeLessThan(170000);
  });
  afterAll(async () => { await model?.pool.end(); });

  async function fixture(stock = "7") {
    const id = randomUUID();
    return model.db.transaction(async tx => {
      const [tenant] = await tx.insert(model.tenantsTable).values({ name: `Shared ${id}`, slug: `shared-${id}`, status: "active" }).returning();
      const [actor] = await tx.insert(model.usersTable).values({ tenantId: tenant.id, clerkId: `shared-${id}`, email: `${id}@invalid.test`, firstName: "Shared", lastName: "Stock", role: "admin", status: "approved", isActive: true }).returning();
      const [product] = await tx.insert(model.catalogItemsTable).values({ tenantId: tenant.id, name: "Shared grams", category: "Menu", price: "10", isAvailable: true }).returning();
      const [location] = await tx.insert(model.inventoryLocationsTable).values({ tenantId: tenant.id, type: "storefront", name: `Shared ${id}`, isActive: true }).returning();
      await tx.insert(model.inventoryBalancesTable).values({ tenantId: tenant.id, productId: product.id, locationId: location.id, quantityOnHand: stock, parLevel: "0" });
      // Use the fixture transaction: a pool-level query cannot see the newly
      // inserted tenant until this transaction commits.
      await tx.execute(sql`INSERT INTO inventory_valuation_states(tenant_id,inventory_entity_type,catalog_item_id,cost_status,known_quantity,average_unit_cost,inventory_value)
        VALUES(${tenant.id},'catalog',${product.id},'known',${stock}::numeric,2,${stock}::numeric*2)`);
      const order = async () => {
        const [row] = await model.db.insert(model.ordersTable).values({ tenantId: tenant.id, customerId: actor.id, status: "ready", fulfillmentStatus: "ready", paymentStatus: "unpaid", paymentMethod: "cash", selectedPaymentMethod: "cash", subtotal: "10", total: "10" }).returning();
        const [item] = await model.db.insert(model.orderItemsTable).values({ orderId: row.id, catalogItemId: product.id, catalogItemName: product.name, quantity: 1, unitPrice: "10", totalPrice: "10" }).returning();
        return { row, item };
      };
      return { tenant, actor, product, location, order };
    });
  }

  it("reports shared-stock deductions, fractional ledger exceptions, and protected expiry without modifying records", async () => {
    const f = await fixture("20");
    const authority = await import("../../lib/inventoryAuthority");
    const variant = (await model.db.insert(model.catalogItemsTable).values({ tenantId: f.tenant.id, name: "Retail variant", category: "Menu", price: "10", isAvailable: true }).returning())[0]!;
    const verified = await f.order();
    await model.pool.query("UPDATE order_items SET catalog_item_id=$1 WHERE id=$2", [variant.id, verified.item.id]);
    await model.db.transaction(tx => reservations.reserveCheckoutInventoryByOrderType(tx, f.tenant.id, verified.row.id, f.product.id, "3.5", "ONLINE", verified.item.id, "PER_LOCATION"));
    const deductions = await model.db.transaction(tx => reservations.confirmInventoryReservationsForOrder(tx, f.tenant.id, verified.row.id, { id: f.actor.id, email: f.actor.email, role: "admin" }));
    await model.pool.query("UPDATE order_items SET inventory_deductions=$1::jsonb WHERE id=$2", [JSON.stringify(deductions), verified.item.id]);
    const historical = await f.order();
    await model.pool.query("UPDATE order_items SET catalog_item_id=$1, inventory_deductions=$2::jsonb WHERE id=$3", [variant.id, JSON.stringify([{ locationId: f.location.id, quantity: 0.125 }]), historical.item.id]);
    const missing = await model.pool.query("INSERT INTO inventory_reservations(order_id,order_item_id,catalog_item_id,location_id,quantity,status,idempotency_key,expires_at) VALUES($1,$2,$3,$4,.125,'confirmed',$5,now()) RETURNING id", [historical.row.id,historical.item.id,f.product.id,f.location.id,`audit-missing-${historical.row.id}`]);
    const protectedOrder = await f.order(); const expiredOrder = await f.order();
    for (const order of [protectedOrder, expiredOrder]) {
      await model.pool.query("INSERT INTO inventory_reservations(order_id,order_item_id,catalog_item_id,location_id,quantity,status,idempotency_key,expires_at) VALUES($1,$2,$3,$4,.5,'reserved',$5,now()-interval '1 hour')", [order.row.id,order.item.id,f.product.id,f.location.id,`audit-expired-${order.row.id}`]);
    }
    await model.pool.query("INSERT INTO payment_attempts(tenant_id,order_id,provider,provider_environment,idempotency_key,requested_amount,requested_currency,state) VALUES($1,$2,'paypal','sandbox',$3,10,'USD','reconciliation_required')", [f.tenant.id, protectedOrder.row.id, `audit-payment-${protectedOrder.row.id}`]);
    const snapshot = async () => (await model.pool.query("SELECT id,status,quantity::text FROM inventory_reservations WHERE catalog_item_id=$1 ORDER BY id", [f.product.id])).rows;
    const before = await snapshot();
    const report = await authority.collectInventoryReconcileReport(f.tenant.id);
    expect(report.mismatchedDeductions).toEqual([]);
    expect(report.missingSaleMovements).toEqual([expect.objectContaining({ reservationId: missing.rows[0].id, orderItemId: historical.item.id, quantity: 0.125, quantityExact: "0.125000" })]);
    expect(report).toMatchObject({ expiredReservations: 2, paymentProtectedExpiredReservations: 1, expiredWithoutActivePaymentAttempt: 1 });
    expect(await snapshot()).toEqual(before);
  });

  it("serializes concurrent reservations so only one of two competing shared-stock holds succeeds", async () => {
    const f = await fixture("3.5"); const [left, right] = await Promise.all([f.order(), f.order()]);
    const held = await Promise.all([
      model.db.transaction(tx => reservations.reserveCheckoutInventoryByOrderType(tx, f.tenant.id, left.row.id, f.product.id, "3.5", "ONLINE", left.item.id, "PER_LOCATION")),
      model.db.transaction(tx => reservations.reserveCheckoutInventoryByOrderType(tx, f.tenant.id, right.row.id, f.product.id, "3.5", "ONLINE", right.item.id, "PER_LOCATION")),
    ]);
    expect(held.filter(Boolean)).toHaveLength(1);
    expect((await model.pool.query("SELECT COALESCE(SUM(quantity),0)::text AS q FROM inventory_reservations WHERE catalog_item_id=$1 AND status='reserved'", [f.product.id])).rows[0]!.q).toBe("3.500000");
  });

  it("keeps an expired hold during delayed payment closeout and deducts its 3.5 g exactly once", async () => {
    const f = await fixture("4"); const order = await f.order();
    await model.db.transaction(tx => reservations.reserveCheckoutInventoryByOrderType(tx, f.tenant.id, order.row.id, f.product.id, "3.5", "ONLINE", order.item.id, "PER_LOCATION"));
    await model.pool.query("UPDATE inventory_reservations SET expires_at=now()-interval '1 hour' WHERE order_id=$1", [order.row.id]);
    await model.pool.query("INSERT INTO payment_attempts(tenant_id,order_id,provider,provider_environment,idempotency_key,requested_amount,requested_currency,state) VALUES($1,$2,'paypal','sandbox',$3,10,'USD','capturing')", [f.tenant.id, order.row.id, `shared-${order.row.id}`]);
    const actor = { id: f.actor.id, email: f.actor.email, role: "admin" };
    await model.db.transaction(tx => reservations.confirmInventoryReservationsForOrder(tx, f.tenant.id, order.row.id, actor));
    await model.db.transaction(tx => reservations.confirmInventoryReservationsForOrder(tx, f.tenant.id, order.row.id, actor));
    expect((await model.pool.query("SELECT quantity_on_hand::text AS q FROM inventory_balances WHERE tenant_id=$1 AND product_id=$2", [f.tenant.id, f.product.id])).rows[0]!.q).toBe("0.500000");
    expect((await model.pool.query("SELECT known_quantity::text AS q FROM inventory_valuation_states WHERE tenant_id=$1 AND catalog_item_id=$2", [f.tenant.id, f.product.id])).rows[0]!.q).toBe("0.500000000000");
    const sales = await model.pool.query("SELECT quantity_delta::text AS q FROM inventory_movements WHERE order_id=$1 AND movement_type='sale'", [order.row.id]);
    expect(sales.rows).toEqual([{ q: "-3.500000000000" }]);
  });

  it("rejects a closeout when physical shared stock exceeds recognized valuation and rolls back the hold", async () => {
    const f = await fixture("440"); const order = await f.order();
    await model.pool.query("UPDATE inventory_valuation_states SET known_quantity=.5, inventory_value=1, average_unit_cost=2 WHERE tenant_id=$1 AND catalog_item_id=$2", [f.tenant.id, f.product.id]);
    await model.db.transaction(tx => reservations.reserveCheckoutInventoryByOrderType(tx, f.tenant.id, order.row.id, f.product.id, "3.5", "ONLINE", order.item.id, "PER_LOCATION"));
    await expect(model.db.transaction(tx => reservations.confirmInventoryReservationsForOrder(tx, f.tenant.id, order.row.id, { id: f.actor.id, email: f.actor.email, role: "admin" }))).rejects.toMatchObject({ status: 409, detail: expect.objectContaining({ requiredQuantity: "3.500000", recognizedQuantity: "0.500000000000" }) });
    expect((await model.pool.query("SELECT quantity_on_hand::text AS q FROM inventory_balances WHERE tenant_id=$1 AND product_id=$2", [f.tenant.id, f.product.id])).rows[0]!.q).toBe("440.000000");
    expect((await model.pool.query("SELECT status FROM inventory_reservations WHERE order_id=$1", [order.row.id])).rows).toEqual([{ status: "reserved" }]);
    expect((await model.pool.query("SELECT count(*)::int AS n FROM inventory_movements WHERE order_id=$1", [order.row.id])).rows[0]!.n).toBe(0);
  });

  it("rolls back a receipt and accepts its retry only once", async () => {
    const f = await fixture("440");
    const args = [f.tenant.id, f.product.id];
    await model.pool.query("UPDATE inventory_valuation_states SET cost_status='unknown_baseline', known_quantity=0, average_unit_cost=NULL, inventory_value=NULL WHERE tenant_id=$1 AND catalog_item_id=$2", args);
    const command = {
      tenantId: f.tenant.id, actor: { id: f.actor.id, email: f.actor.email, role: "admin" },
      entityType: "catalog" as const, itemId: f.product.id, locationId: f.location.id,
      quantity: "4", unitCost: "3.25", reference: "fixture", idempotencyKey: `retry-${f.product.id}`,
    };
    const snapshot = async () => (await model.pool.query(
      "SELECT b.quantity_on_hand::float8 AS physical, v.known_quantity::float8 AS recognized, v.inventory_value::float8 AS value FROM inventory_balances b JOIN inventory_valuation_states v ON v.tenant_id=b.tenant_id AND v.catalog_item_id=b.product_id WHERE b.tenant_id=$1 AND b.product_id=$2", args,
    )).rows;
    await expect(model.db.transaction(async tx => {
      await ledger.postInventoryReceipt(tx, command);
      throw new Error("fixture rollback");
    })).rejects.toThrow("fixture rollback");
    expect(await snapshot()).toEqual([{ physical: 440, recognized: 0, value: null }]);
    const post = (quantity: string) => model.db.transaction(tx => ledger.postInventoryReceipt(tx, { ...command, quantity }));
    const first = await post("4");
    const replay = await post("4");
    expect(first.receipt?.id).toBeDefined();
    expect(replay.receipt?.id).toBe(first.receipt?.id);
    await expect(post("5")).rejects.toMatchObject({ status: 409 });
    expect(await snapshot()).toEqual([{ physical: 444, recognized: 4, value: 13 }]);
  });

  it("uses a costed receipt for closeout without assigning a cost to older unknown stock", async () => {
    const f = await fixture("440");
    await model.pool.query("UPDATE inventory_valuation_states SET cost_status='unknown_baseline', known_quantity=0, average_unit_cost=NULL, inventory_value=NULL WHERE tenant_id=$1 AND catalog_item_id=$2", [f.tenant.id, f.product.id]);
    const actor = { id: f.actor.id, email: f.actor.email, role: "admin" };
    await model.db.transaction(tx => ledger.postInventoryReceipt(tx, {
      tenantId: f.tenant.id, actor, entityType: "catalog", itemId: f.product.id, locationId: f.location.id,
      quantity: "336", unitCost: "3.24", reference: "documented 336 g receipt", idempotencyKey: `receipt-${f.product.id}`,
    }));
    const valuation = await model.pool.query("SELECT known_quantity::text AS q, average_unit_cost::text AS cost, inventory_value::text AS value FROM inventory_valuation_states WHERE tenant_id=$1 AND catalog_item_id=$2", [f.tenant.id, f.product.id]);
    expect(valuation.rows[0]).toEqual({ q: "336.000000000000", cost: "3.240000000000", value: "1088.640000000000" });
    expect((await model.pool.query("SELECT quantity_on_hand::text AS q FROM inventory_balances WHERE tenant_id=$1 AND product_id=$2", [f.tenant.id, f.product.id])).rows[0]!.q).toBe("776.000000");

    const order = await f.order();
    await model.db.transaction(tx => reservations.reserveCheckoutInventoryByOrderType(tx, f.tenant.id, order.row.id, f.product.id, "3.5", "ONLINE", order.item.id, "PER_LOCATION"));
    await model.db.transaction(tx => reservations.confirmInventoryReservationsForOrder(tx, f.tenant.id, order.row.id, actor));
    await model.db.transaction(tx => reservations.confirmInventoryReservationsForOrder(tx, f.tenant.id, order.row.id, actor));
    expect((await model.pool.query("SELECT known_quantity::text AS q FROM inventory_valuation_states WHERE tenant_id=$1 AND catalog_item_id=$2", [f.tenant.id, f.product.id])).rows[0]!.q).toBe("332.500000000000");
    expect((await model.pool.query("SELECT quantity_on_hand::text AS q FROM inventory_balances WHERE tenant_id=$1 AND product_id=$2", [f.tenant.id, f.product.id])).rows[0]!.q).toBe("772.500000");
    expect((await model.pool.query("SELECT count(*)::int AS n FROM inventory_movements WHERE order_id=$1 AND movement_type='sale'", [order.row.id])).rows[0]!.n).toBe(1);
  });
});
