import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("orders card route guards", () => {
  const orders = readFileSync(resolve(import.meta.dirname, "../../routes/orders.ts"), "utf8");
  const queue = readFileSync(resolve(import.meta.dirname, "../../routes/shift-queue.ts"), "utf8");

  it("keeps personal delivery progress tenant-scoped and status-stable", () => {
    const start = orders.indexOf('"/orders/:id/delivery/personal-progress"');
    const route = orders.slice(start, orders.indexOf("handoff-checklist", start));
    expect(start).toBeGreaterThan(0);
    expect(route).toContain('requireRole("global_admin", "admin", "supervisor", "csr")');
    expect(route).toContain("eq(ordersTable.tenantId, tenantId)");
    expect(route).toContain('eq(ordersTable.fulfillmentStatus, "ready")');
    expect(route).toContain("handoffChecklist: decision.checklist");
    expect(route).not.toContain("paymentStatus:");
    expect(route).not.toContain("inventory");
    expect(route).toContain('metadata: { step }');
  });

  it("adds driver facts only for staff and still filters the courier row by tenant", () => {
    const start = orders.indexOf('"/orders/:id/courier"');
    const route = orders.slice(start, orders.indexOf('"/orders/:id/courier/request"'));
    expect(route).toContain("eq(ordersTable.tenantId, tenantId)");
    expect(route).toContain("eq(uberDeliveryFulfillmentsTable.tenantId, tenantId)");
    expect(route).toContain('if (role !== "user")');
    expect(route).toContain("readUberCourierDisplay");
    expect(route).not.toContain("phone_number");
    expect(route).not.toContain("license_plate");
  });

  it("lists completed orders only inside the actor tenant and active shift", () => {
    const start = queue.indexOf('"/shift-queue/completed"');
    const route = queue.slice(start, start + 900);
    expect(route).toContain('requirePermission("queue.view")');
    expect(route).toContain("eq(ordersTable.tenantId, tenantId)");
    expect(route).toContain("eq(ordersTable.assignedShiftId, shift.id)");
    expect(route).toContain('eq(labTechShiftsTable.techId, actor.id)');
  });
});
