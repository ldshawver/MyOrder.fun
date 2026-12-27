import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const orders = readFileSync(new URL("../orders.ts", import.meta.url), "utf8");
const speedOrder = readFileSync(new URL("../speed-order.ts", import.meta.url), "utf8");

describe("Speed Order member checkout boundary", () => {
  it("scopes approval middleware so customer checkout routes are not intercepted", () => {
    expect(speedOrder).toContain('router.use("/speed-order", requireAuth, loadDbUser, requireDbUser, requireApproved, requireTenantContext)');
    expect(speedOrder).not.toContain("router.use(requireAuth, loadDbUser, requireDbUser, requireApproved, requireTenantContext)");
  });

  it("allows staff browsing while keeping pin management separate", () => {
    expect(speedOrder).toContain('router.get("/speed-order/categories", requirePermission("speed_order.use")');
    expect(speedOrder).toContain('router.get("/speed-order/category-items", requirePermission("speed_order.use")');
    expect(speedOrder).toContain('router.put("/speed-order/pins", requirePermission("speed_order.pin")');
    expect(speedOrder).toContain("btrim(${catalogItemsTable.alavontCategory})");
    expect(speedOrder).toContain("browseEligible(tenantId), eq(browseCategory, category), gt(catalogItemsTable.id, Number(after))");
  });

  it("limits button designs to authorized tenant pin managers and audits the changed position", () => {
    const designRoute = speedOrder.slice(speedOrder.indexOf('router.put("/speed-order/design/:slot"'), speedOrder.indexOf('router.put("/speed-order/pins"'));
    expect(designRoute).toContain('requirePermission("speed_order.pin")');
    expect(designRoute).toContain("req.authorizedTenantId!");
    expect(designRoute).toContain("parseSpeedOrderDesign(req.body)");
    expect(designRoute).toContain("WHERE id = ${tenantId}");
    expect(designRoute).toContain('action: "speed_order.design_updated"');
    expect(designRoute).toContain("jsonb_build_object");
    expect(designRoute).not.toContain("loadSellable");
  });

  it("requires Speed Order and customer-view permissions before delegation", () => {
    expect(orders).toContain('hasPermission(staff, "speed_order.use", tenantId)');
    expect(orders).toContain('hasPermission(staff, "customers.view", tenantId)');
  });

  it("limits the POS register catalogue to tenant-local MyOrder items", () => {
    expect(speedOrder).toContain("eq(catalogItemsTable.isLocalAlavont, true)");
    expect(speedOrder).toContain("eq(catalogItemsTable.isWooManaged, false)");
    expect(speedOrder).toContain("myOrderCatalogue(tenantId)");
  });

  it("limits checkout ownership to an eligible customer in the actor tenant", () => {
    expect(orders).toContain("eq(usersTable.tenantId, tenantId)");
    expect(orders).toContain('eq(usersTable.status, "approved")');
    expect(orders).toContain("eq(usersTable.isActive, true)");
    expect(orders).toContain("lower(${usersTable.role}) IN ('user', 'customer')");
  });

  it("allows the Guest account only through same-tenant staff cash pickup", () => {
    expect(speedOrder).toContain('router.post("/speed-order/guest", requirePermission("speed_order.use")');
    expect(speedOrder).toContain("onConflictDoNothing({ target: usersTable.clerkId })");
    expect(orders).toContain("evaluateAccountApproval(req, staff).allowed");
    expect(orders).toContain("Guest supports cash pickup only");
    expect(orders).toContain('req.get("x-speed-order-guest-terms-version") !== String(terms.version ?? 1)');
    expect(orders).toContain('const orderType = isSpeedOrderGuest ? "WALK_IN"');
  });

  it("retains the authenticated staff actor for an explicit order audit", () => {
    expect(orders).toContain("speedOrderStaffActors.set(req, staff)");
    expect(orders).toContain('action: "SPEED_ORDER_CREATED"');
    expect(orders).toContain("metadata: { customerId: actor.id");
  });
});
