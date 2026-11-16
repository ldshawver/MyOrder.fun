import { describe, expect, it } from "vitest";
import { arrivalMs, customerOrderIsCurrent, customerTracker } from "./orderTracker";

const placed = "2026-10-06T12:00:00Z";
const order = { createdAt: placed, status: "submitted", fulfillmentStatus: "submitted" };

describe("customer order tracker", () => {
  it("starts a 30 minute pickup estimate and does not invent packaging from the clock", () => {
    const track = customerTracker(order, Date.parse("2026-10-06T12:00:00Z"));
    expect(track.phase).toBe("placed");
    expect(track.remainingMs).toBe(30 * 60 * 1000);
    expect(track.label).toBe("Preparing");
    expect(customerTracker({ ...order, estimatedReadyAt: "2026-10-06T12:10:00Z" }, Date.parse("2026-10-06T12:22:00Z")).phase).not.toBe("packaging");
  });

  it("recalculates pickup readiness to 15 minutes from Start Order", () => {
    const started = customerTracker({
      ...order,
      acceptedAt: "2026-10-06T12:10:00Z",
      fulfillmentStatus: "in_progress",
      status: "in_progress",
      estimatedReadyAt: "2026-10-06T12:30:00Z",
    }, Date.parse("2026-10-06T12:10:00Z"));
    expect(started.remainingMs).toBe(15 * 60 * 1000);
    expect(started.phase).toBe("preparing");
    expect(started.pickupReadyAt).toBe("2026-10-06T12:25:00.000Z");
  });

  it("adds the Uber trip once and lets a live arrival replace that sum", () => {
    const quoted = customerTracker({
      ...order,
      deliveryMethod: "uber_direct",
      quoteDurationMinutes: 20,
    }, Date.parse(placed));
    expect(quoted.remainingMs).toBe(30 * 60 * 1000);
    expect(quoted.arrivalAt).toBe("2026-10-06T12:50:00.000Z");
    const live = arrivalMs({
      ...order,
      deliveryMethod: "uber_direct",
      quoteDurationMinutes: 20,
      readyAt: "2026-10-06T12:20:00Z",
      liveArrivalAt: "2026-10-06T12:40:00Z",
    }, Date.parse("2026-10-06T12:30:00Z"));
    expect(live).toBe(Date.parse("2026-10-06T12:40:00Z"));
  });

  it("advances only from server status, courier status, or completion", () => {
    expect(customerTracker({ ...order, fulfillmentStatus: "preparing", status: "preparing" }, Date.parse(placed)).phase).toBe("packaging");
    expect(customerTracker({ ...order, fulfillmentStatus: "ready", status: "ready" }, Date.parse(placed)).phase).toBe("ready_pickup");
    expect(customerTracker({ ...order, deliveryMethod: "uber_direct", fulfillmentStatus: "ready", status: "ready", courierStatus: "dropoff" }, Date.parse(placed)).label).toBe("Driver en route");
    expect(customerTracker({ ...order, deliveryMethod: "uber_direct", fulfillmentStatus: "ready", status: "ready", courierStatus: "arriving" }, Date.parse(placed)).label).toBe("Driver arriving");
  });

  it("keeps a finished order visible for 15 minutes", () => {
    const done = { ...order, status: "completed", fulfillmentStatus: "completed", completedAt: "2026-10-06T12:00:00Z" };
    expect(customerOrderIsCurrent(done, Date.parse("2026-10-06T12:14:00Z"))).toBe(true);
    expect(customerOrderIsCurrent(done, Date.parse("2026-10-06T12:16:00Z"))).toBe(false);
    expect(customerTracker(done, Date.parse("2026-10-06T12:10:00Z")).visible).toBe(true);
    expect(customerTracker(done, Date.parse("2026-10-06T12:16:00Z")).phase).toBe("settled");
  });

  it("keeps a paid order current until fulfillment closes it", () => {
    expect(customerOrderIsCurrent({ ...order, status: "submitted" }, Date.parse(placed))).toBe(true);
  });
});
