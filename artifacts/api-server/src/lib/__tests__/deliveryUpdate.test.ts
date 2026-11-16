import { describe, expect, it } from "vitest";
import { deliveryUpdateLabel } from "../deliveryUpdate";

describe("delivery update label", () => {
  it("uses customer wording for personal delivery progress", () => {
    expect(deliveryUpdateLabel({ deliveryMethod: "csr_delivery", fulfillmentStatus: "ready" })).toBe("Your order is ready for delivery.");
    expect(deliveryUpdateLabel({ deliveryMethod: "manual_delivery", fulfillmentStatus: "ready", departed: true })).toBe("Your order is on the way to you.");
    expect(deliveryUpdateLabel({ deliveryMethod: "csr_delivery", fulfillmentStatus: "ready", departed: true, arrived: true })).toBe("Your order has arrived.");
    expect(deliveryUpdateLabel({ deliveryMethod: "csr_delivery", fulfillmentStatus: "completed" })).toBe("Delivered.");
    expect(deliveryUpdateLabel({ deliveryMethod: "uber_direct", fulfillmentStatus: "ready", courierStatus: "dropoff" })).toBe("Courier is on the way to you");
    expect(deliveryUpdateLabel({ deliveryMethod: "csr_delivery", fulfillmentStatus: "ready", departed: true })).not.toMatch(/specialist|CSR/i);
  });
});
