import { describe, expect, it } from "vitest";
import { customerTracker, customerOrderStatusLabel, isCustomerOrderClosed } from "./orderTracker";

const placed = "2026-10-06T12:00:00Z";
const eta = "2026-10-06T12:30:00Z";
const order = { createdAt: placed, estimatedReadyAt: eta, status: "submitted", fulfillmentStatus: "in_progress" };

describe("customer order tracker", () => {
  it("derives estimated phases from createdAt, never reassignment time", () => {
    expect(customerTracker({ ...order, routedAt: "2026-10-06T12:25:00Z" }, Date.parse("2026-10-06T12:22:00Z")).phase).toBe("packaging");
    expect(customerTracker(order, Date.parse("2026-10-06T12:03:00Z")).phase).toBe("preparing");
  });
  it("shows finishing up after ETA without claiming staff marked Ready", () => {
    const result = customerTracker(order, Date.parse("2026-10-06T12:31:00Z"));
    expect(result.phase).toBe("overdue");
    expect(result.label).toMatch(/Finishing up/);
    expect(result.label).not.toMatch(/Ready for pickup/);
  });
  it("shows ready only after an authoritative Ready state, not a stale readyAt after reassignment", () => {
    expect(customerTracker({ ...order, readyAt: "2026-10-06T12:20:00Z" }, Date.parse("2026-10-06T12:21:00Z")).phase).not.toBe("ready");
    expect(customerTracker({ ...order, fulfillmentStatus: "ready" }, Date.parse("2026-10-06T12:21:00Z")).phase).toBe("ready");
  });
});

it("suppresses ready and ETA messages after review closure", () => {
  const result = customerTracker({ ...order, status: "closed_for_payment_review", fulfillmentStatus: "ready", readyAt: eta }, Date.parse(eta));
  expect(result.phase).toBe("payment_review"); expect(result.remainingMs).toBeNull(); expect(result.label).toBe("Closed for payment review");
});


it("keeps an open parent visible even when fulfillment was delivered, and suppresses stale ready states after closure", () => {
  expect(isCustomerOrderClosed("ready")).toBe(false);
  expect(isCustomerOrderClosed("shipped")).toBe(false);
  expect(customerTracker({ ...order, status: "ready", fulfillmentStatus: "completed" }, Date.parse(eta)).phase).toBe("awaiting_closeout");
  expect(customerTracker({ ...order, status: "cancelled", fulfillmentStatus: "ready", readyAt: eta }, Date.parse(eta)).phase).toBe("cancelled");
  expect(customerTracker({ ...order, status: "completed", fulfillmentStatus: "ready" }, Date.parse(eta)).phase).toBe("completed");
  expect(customerOrderStatusLabel({ ...order, status: "ready", fulfillmentStatus: "ready", paymentStatus: "unpaid", selectedPaymentMethod: "paypal", deliveryMethod: "pickup" })).toBe("Awaiting verified payment");
  expect(customerOrderStatusLabel({ ...order, status: "ready", fulfillmentStatus: "ready", paymentStatus: "unpaid", selectedPaymentMethod: "cash", deliveryMethod: "pickup" })).toBe("Ready for pickup");
});
