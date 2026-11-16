import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { cashPaymentUpdate } from "../cashSettlement";
import { cashDrawerPlan } from "../cashDrawerRequest";
import { initialPickupReadyAt, quoteDurationMinutes, startedPickupReadyAt } from "../customerReadyClock";

describe("cash payment settlement", () => {
  it("records tender and change without completing fulfillment", () => {
    const patch = cashPaymentUpdate({ dueCents: 1050, tenderedCents: 2000, changeCents: 950, creditCents: 0 });
    expect(patch).toEqual({
      paymentStatus: "paid",
      paymentMethod: "cash",
      selectedPaymentMethod: "cash",
      amountTendered: "20.00",
      changeGiven: "9.50",
      remainingTenderAmount: "10.50",
      paymentToken: null,
    });
    expect(patch).not.toHaveProperty("status");
    expect(patch).not.toHaveProperty("fulfillmentStatus");
    expect(patch).not.toHaveProperty("routingStatus");
    expect(cashPaymentUpdate({ dueCents: 500, tenderedCents: 500, changeCents: 0, creditCents: 100 }).paymentMethod).toBe("customer_credit+cash");
  });

  it("asks for the drawer once, and skips the bridge when printing is off or the payment is a replay", () => {
    expect(cashDrawerPlan({ idempotentReplay: false, printEnabled: false })).toEqual({ request: true, dispatch: false, reason: "print_disabled" });
    expect(cashDrawerPlan({ idempotentReplay: true, printEnabled: true })).toEqual({ request: false, dispatch: false, reason: null });
    expect(cashDrawerPlan({ idempotentReplay: false, printEnabled: true }).dispatch).toBe(true);
    const orders = readFileSync(resolve(import.meta.dirname, "../../routes/orders.ts"), "utf8");
    const start = orders.indexOf("POST /api/orders/:id/closeout");
    const block = orders.slice(start, orders.indexOf("mark-ready", start));
    expect(block).toContain("cashPaymentUpdate");
    expect(block).toContain("cashDrawerPlan");
    expect(block).toContain("idempotentReplay: outcome.idempotent");
    expect(block).not.toContain('fulfillmentStatus: order.deliveryMethod');
    expect(block).not.toContain('routingStatus: "closed"');
    const drawer = readFileSync(resolve(import.meta.dirname, "../printService.ts"), "utf8");
    const kick = drawer.slice(drawer.indexOf("export async function requestPosCashDrawer"), drawer.indexOf("export async function dispatchReceiptJob"));
    expect(kick).toContain("openCashDrawer: true");
    expect(kick).toContain("CASH SALE");
    expect(kick).not.toMatch(/1b7000|\\x1b\\x70/i);
  });
});

describe("customer ready clock", () => {
  it("uses 30 minutes from placement and 15 minutes from the start event", () => {
    const placed = new Date("2026-10-06T12:00:00Z");
    expect(initialPickupReadyAt(placed).toISOString()).toBe("2026-10-06T12:30:00.000Z");
    expect(startedPickupReadyAt(new Date("2026-10-06T12:10:00Z")).toISOString()).toBe("2026-10-06T12:25:00.000Z");
    expect(quoteDurationMinutes({ duration: 18, dropoffEta: "2026-10-06T12:20:00Z" })).toBe(18);
    expect(quoteDurationMinutes({ dropoffEta: "2026-10-06T12:20:00Z" })).toBeNull();
  });
});
