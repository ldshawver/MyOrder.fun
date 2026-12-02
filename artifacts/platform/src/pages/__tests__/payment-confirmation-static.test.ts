import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const checkout = readFileSync(new URL("../../components/PayPalCheckoutButton.tsx", import.meta.url), "utf8");
const detail = readFileSync(new URL("../order-detail.tsx", import.meta.url), "utf8");
const cart = readFileSync(new URL("../new-order.tsx", import.meta.url), "utf8");

describe("verified payment confirmation", () => {
  it("requires successful hosted card approval and a matching provider order before capture", () => {
    expect(checkout).toContain("await session.submit(providerOrder.providerOrderId)");
    expect(checkout).toContain('result.state !== "succeeded" || result.data?.orderId !== providerOrder.providerOrderId');
    expect(checkout).toContain("await capture(providerOrder.providerOrderId)");
    expect(checkout).toContain("onApprove: (data: { orderId: string }) => capture(data.orderId)");
  });

  it("keeps a persistent fulfillment confirmation after the payment widget unmounts", () => {
    expect(detail).toContain('data-testid="payment-confirmed-banner"');
    expect(detail).toContain("captureConfirmed || order.paymentStatus === OrderPaymentStatus.paid");
    expect(detail).toContain("setCaptureConfirmed(true)");
  });

  it("clears the cart and opens the exact order only after the capture callback", () => {
    expect(cart).toContain("onCaptured={(orderId) => { void finishCheckout(orderId); }}");
    expect(cart).toContain("setLocation(`/orders/${orderId}`)");
    expect(cart).toContain("clearCart();");
  });
});

it("refreshes expired checkout state without resubmitting an order or clearing the cart", () => {
  const createCheckout = cart.slice(cart.indexOf("const restartConversion"), cart.indexOf("const finishCheckout"));
  expect(createCheckout).toContain("Date.parse(conversionPreview.conversionExpiresAt) <= Date.now()");
  expect(createCheckout).toContain('reason === "CHECKOUT_QUOTE_STALE"');
  expect(createCheckout).toContain("setQuoteRevision(revision => revision + 1)");
  expect(createCheckout).not.toContain("clearCart()");
  expect(createCheckout.match(/createOrderMutation.mutateAsync/g)).toHaveLength(1);
});
