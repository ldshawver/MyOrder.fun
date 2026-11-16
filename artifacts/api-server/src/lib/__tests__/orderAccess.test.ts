import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const orders = readFileSync(resolve(import.meta.dirname, "../../routes/orders.ts"), "utf8");
const stage = readFileSync(resolve(import.meta.dirname, "../orderStage.ts"), "utf8");
const courier = readFileSync(resolve(import.meta.dirname, "../staffCourierDisplay.ts"), "utf8");

describe("customer order access", () => {
  it("lets a customer read only their own orders and stage, and keeps staff on the approval gate", () => {
    const gate = orders.slice(orders.indexOf("function isCustomerOwnOrderRead"), orders.indexOf("const ORDER_ROUTER_PREFIXES"));
    expect(gate).toContain('req.method !== "GET"');
    expect(gate).toContain('normalizeRole(req.dbUser?.role) !== "user"');
    expect(gate).toContain('req.path === "/orders"');
    expect(gate).toContain("\\/orders\\/\\d+\\/stage");
    expect(gate).toContain("requireCustomerSelfServiceAccess(req, res, next)");
    expect(gate).toContain("requireApproved(req, res, next)");
    expect(gate).toContain("requireCustomerCheckoutAccess(req, res, next)");
    const listStart = orders.indexOf('router.get("/orders",');
    const list = orders.slice(listStart, orders.indexOf('router.post("/orders"', listStart));
    expect(list).toContain("eq(ordersTable.customerId, actor.id)");
    const stageStart = orders.indexOf('router.get("/orders/:id/stage"');
    const stageRoute = orders.slice(stageStart, orders.indexOf('router.get("/orders/:id"', stageStart + 1));
    expect(stageRoute).toContain("order.customerId !== actor.id");
    expect(stageRoute).not.toMatch(/phoneNumber|licensePlate|vehicleInfo|courierPhone/);
    expect(stage).not.toMatch(/phoneNumber|licensePlate|vehicleInfo/);
    expect(courier).toContain("driverName");
    expect(courier).not.toMatch(/phoneNumber|licensePlate|vehicleInfo/);
  });

  it("keeps cash closeout on the existing staff role gate", () => {
    const closeout = orders.slice(orders.indexOf("POST /api/orders/:id/closeout"), orders.indexOf("mark-ready"));
    expect(closeout).toContain('requireRole("global_admin", "admin", "supervisor", "csr")');
    expect(closeout).toContain("cashPaymentUpdate");
    expect(closeout).not.toContain("fulfillmentStatus:");
  });
});
