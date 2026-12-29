import { describe, expect, it } from "vitest";
import { classifyPaymentHold } from "../paymentHoldPreview";
import type { ProviderOrder } from "../provider";

const local = { providerOrderId: "order", amount: "10.00", currency: "USD", merchantId: "merchant", localCapture: false, paymentStatus: "unpaid" };
const remote: ProviderOrder = { id: "order", status: "VOIDED", amount: { value: "10.00", currency: "USD" }, payeeMerchantId: "merchant", noProviderAuthorization: true };
describe("inventory hold preview", () => {
  it("flags only independently merchant-verified terminal uncaptured orders for review", () => {
    expect(classifyPaymentHold(remote, local)).toBe("terminal_uncaptured_review_candidate");
    expect(classifyPaymentHold({ ...remote, payeeMerchantId: "different" }, local)).toBe("identity_mismatch");
    expect(classifyPaymentHold(remote, { ...local, merchantId: "" })).toBe("identity_mismatch");
    expect(classifyPaymentHold(remote, { ...local, amount: "11.00" })).toBe("identity_mismatch");
  });
  it.each(["CREATED", "APPROVED", "PAYER_ACTION_REQUIRED", "UNKNOWN"])("preserves a %s hold", status => {
    expect(classifyPaymentHold({ ...remote, status }, local)).toBe("unresolved_hold");
  });
  it("preserves authorization, payment and either local or provider capture evidence", () => {
    expect(classifyPaymentHold({ ...remote, noProviderAuthorization: undefined }, local)).toBe("unresolved_hold");
    expect(classifyPaymentHold({ ...remote, noProviderAuthorization: false }, local)).toBe("unresolved_hold");
    expect(classifyPaymentHold(remote, { ...local, localCapture: true })).toBe("paid_or_capture_hold");
    expect(classifyPaymentHold(remote, { ...local, paymentStatus: "paid" })).toBe("paid_or_capture_hold");
    expect(classifyPaymentHold({ ...remote, status: "COMPLETED" }, local)).toBe("paid_or_capture_hold");
    expect(classifyPaymentHold({ ...remote, capture: { orderId: "order", captureId: "capture", status: "PENDING", amount: remote.amount } }, local)).toBe("paid_or_capture_hold");
  });
});
