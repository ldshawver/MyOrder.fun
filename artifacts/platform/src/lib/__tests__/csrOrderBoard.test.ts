import { describe, expect, it } from "vitest";
import {
  csrArrivalLabel,
  csrDeliveryKind,
  csrElapsedLabel,
  csrFulfillmentKind,
  csrHandoffLabel,
  csrItemName,
  csrOrderLane,
  csrOrderSection,
  csrPaymentLabel,
  csrPromisedLabel,
  csrStatusLabel,
  quotedDropoffEta,
  sortOrdersOldestFirst,
} from "../csrOrderBoard";

describe("CSR order board", () => {
  it("keeps incoming, in process, and ready, and drops closed orders", () => {
    expect(csrOrderLane({ fulfillmentStatus: "submitted" })).toBe("incoming");
    expect(csrOrderLane({ fulfillmentStatus: null, status: "pending" })).toBe("incoming");
    expect(csrOrderLane({ fulfillmentStatus: "preparing" })).toBe("in_process");
    expect(csrOrderLane({ fulfillmentStatus: "in_progress" })).toBe("in_process");
    expect(csrOrderLane({ fulfillmentStatus: "ready" })).toBe("ready");
    expect(csrOrderLane({ fulfillmentStatus: "completed" })).toBeNull();
    expect(csrOrderLane({ fulfillmentStatus: "handed_off" })).toBeNull();
  });

  it("puts each open order in one section and leaves closed orders off the board", () => {
    const orders = [
      { id: 1, fulfillmentStatus: "submitted", assignedCsrUserId: null, assignedShiftId: null },
      { id: 2, fulfillmentStatus: "submitted", assignedCsrUserId: 9, assignedShiftId: 4 },
      { id: 3, fulfillmentStatus: "in_progress", assignedCsrUserId: 9, assignedShiftId: 4 },
      { id: 4, fulfillmentStatus: "ready", assignedCsrUserId: null, assignedShiftId: null },
      { id: 5, fulfillmentStatus: "completed", assignedCsrUserId: 9, assignedShiftId: 4 },
    ];
    expect(orders.map(csrOrderSection)).toEqual(["general", "in_progress", "in_progress", "ready", null]);
    expect(orders.map(csrStatusLabel)).toEqual(["General Queue", "Claim", "In progress", "Ready", "Closed"]);
    const placed = orders.filter(order => csrOrderSection(order) != null);
    expect(new Set(placed.map(order => order.id)).size).toBe(placed.length);
    expect(csrOrderSection({ fulfillmentStatus: "submitted", status: "submitted", assignedCsrUserId: 9, assignedShiftId: 4 })).toBe("in_progress");
    expect(csrOrderSection({ fulfillmentStatus: "ready", status: "ready", assignedCsrUserId: 9, assignedShiftId: 4 })).toBe("ready");
  });

  it("shows elapsed time, the promised ready time, and the delivery kind", () => {
    expect(csrElapsedLabel("2026-11-15T18:00:00Z", Date.parse("2026-11-15T18:12:00Z"))).toBe("12m elapsed");
    expect(csrElapsedLabel("2026-11-15T16:00:00Z", Date.parse("2026-11-15T18:05:00Z"))).toBe("2h 5m elapsed");
    expect(csrPromisedLabel("2026-11-15T18:10:00Z")).toMatch(/^Ready by /);
    expect(csrArrivalLabel("not-a-date")).toBeNull();
    expect(quotedDropoffEta({ dropoffEta: "2026-11-15T19:00:00Z" })).toBe("2026-11-15T19:00:00Z");
    expect(quotedDropoffEta(null)).toBeNull();
    expect(csrDeliveryKind("pickup")).toBe("pickup");
    expect(csrDeliveryKind("uber_direct")).toBe("uber");
    expect(csrDeliveryKind("csr_delivery")).toBe("personal");
    expect(csrDeliveryKind("shop_ship")).toBe("other");
  });

  it("sorts oldest to newest", () => {
    const sorted = sortOrdersOldestFirst([
      { id: 3, createdAt: "2026-11-06T02:00:00Z" },
      { id: 1, createdAt: "2026-11-06T00:00:00Z" },
      { id: 2, createdAt: "2026-11-06T01:00:00Z" },
    ]);
    expect(sorted.map(order => order.id)).toEqual([1, 2, 3]);
  });

  it("shows the Alavont product name and the payment instrument", () => {
    expect(csrItemName({ alavontName: " House Flower ", catalogItemName: "Lucifer name" })).toBe("House Flower");
    expect(csrItemName({ alavontName: "  ", catalogItemName: "Catalog" })).toBe("Catalog");
    expect(csrFulfillmentKind("pickup")).toBe("Pickup");
    expect(csrFulfillmentKind("csr_delivery")).toBe("Delivery");
    expect(csrHandoffLabel("pickup")).toBe("Customer picked up");
    expect(csrHandoffLabel("uber_direct")).toBe("Courier picked up");
    expect(csrPaymentLabel("cash")).toBe("Cash");
    expect(csrPaymentLabel("paypal", "debit")).toBe("Debit card");
    expect(csrPaymentLabel("paypal", "apple_pay")).toBe("Apple Pay");
    expect(csrPaymentLabel("paypal_card", "credit")).toBe("Credit card");
  });
});
