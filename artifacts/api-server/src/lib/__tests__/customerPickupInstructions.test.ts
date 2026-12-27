import { describe, expect, it } from "vitest";
import { parseStoredPickupSettings, readAssignedPickupInstructions, snapshotCustomerPickupInstructions } from "../customerPickupInstructions";
import { canShowCustomerPickupInstructions, customerOrderIsClosed } from "../customerOrderStatus";

const settings = {
  shiftLocationOptions: [{ id: "counter", pickupInstructionId: "door", address: "PRIVATE CSR LOCATION" }],
  pickupInstructionOptions: [{ id: "door", label: "Customers", instructions: "Use the side door.\nGeneral Queue" }],
};

describe("customer shift pickup instruction resolution", () => {
  it("snapshots only the selected customer-facing instruction and sanitized optional note", () => {
    const snapshot = snapshotCustomerPickupInstructions("counter", "Call on arrival.\nGeneral Que", settings);
    expect(snapshot).toEqual({ customerPickupInstructionId: "door", customerPickupInstructions: "Use the side door.\n\nCall on arrival." });
    expect(JSON.stringify(snapshot)).not.toContain("PRIVATE");
    expect(readAssignedPickupInstructions(snapshot, { ...settings, pickupInstructionOptions: [] })).toBe("Use the side door.\nCall on arrival.");
  });

  it("uses only an exact unambiguous legacy location mapping and never the private address", () => {
    expect(readAssignedPickupInstructions({ shiftLocationId: "counter" }, settings)).toBe("Use the side door.");
    expect(readAssignedPickupInstructions({ shiftLocationId: "missing" }, settings)).toBeNull();
    expect(readAssignedPickupInstructions({}, settings)).toBeNull();
    expect(readAssignedPickupInstructions({ shiftLocationId: "counter" }, { ...settings, pickupInstructionOptions: [] })).toBeNull();
    expect(readAssignedPickupInstructions({ shiftLocationId: "counter" }, { ...settings, shiftLocationOptions: [...settings.shiftLocationOptions, ...settings.shiftLocationOptions] })).toBeNull();
    expect(readAssignedPickupInstructions({ shiftLocationId: "counter", customerPickupInstructions: null }, settings)).toBeNull();
    expect(readAssignedPickupInstructions({ pickupNote: "Call when here." }, parseStoredPickupSettings({ shiftLocationOptions: "broken" }))).toBe("Call when here.");
  });

  it("requires pickup, an open parent and verified payment or cash-on-pickup", () => {
    const order = { status: "ready", fulfillmentStatus: "ready", purgedAt: null, deliveryMethod: "pickup", paymentStatus: "paid", paymentMethod: "paypal", selectedPaymentMethod: "paypal" };
    expect(canShowCustomerPickupInstructions(order)).toBe(true);
    expect(canShowCustomerPickupInstructions({ ...order, paymentStatus: "unpaid" })).toBe(false);
    expect(canShowCustomerPickupInstructions({ ...order, paymentStatus: "unpaid", selectedPaymentMethod: "cash" })).toBe(true);
    for (const method of ["csr_delivery", "uber_direct", "shipping", null]) expect(canShowCustomerPickupInstructions({ ...order, deliveryMethod: method })).toBe(false);
    for (const state of ["completed", "cancelled", "closed_for_payment_review", "refunded", "archived", "voided"]) {
      expect(customerOrderIsClosed({ ...order, status: state })).toBe(true);
      expect(canShowCustomerPickupInstructions({ ...order, status: state })).toBe(false);
    }
    expect(canShowCustomerPickupInstructions({ ...order, fulfillmentStatus: "reconciliation_required" })).toBe(false);
    expect(customerOrderIsClosed({ ...order, status: "ready" })).toBe(false);
  });
});
