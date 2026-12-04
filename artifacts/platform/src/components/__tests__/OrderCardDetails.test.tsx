import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { OrderCardDetails } from "../OrderCardDetails";

it("shows the customer's selected tender and every fulfillment type on a split order", () => {
  const card = renderToStaticMarkup(<OrderCardDetails order={{
    selectedPaymentMethod: "cash", paymentMethod: "customer_credit+cash",
    fulfillmentGroups: [{ method: "pickup" }, { method: "uber_direct" }, { method: "pickup" }],
  }} />);
  expect(card).toContain("Payment: Cash");
  expect(card).toContain("Fulfillment: Pickup + Uber delivery");
});

it("uses recorded tender and fulfillment on older orders", () => {
  const card = renderToStaticMarkup(<OrderCardDetails order={{ paymentMethod: "paypal_card", deliveryMethod: "carrier" }} />);
  expect(card).toContain("Payment: Card");
  expect(card).toContain("Fulfillment: Shipping");
  expect(renderToStaticMarkup(<OrderCardDetails order={{ pickupLocationId: 1 }} />)).toContain("Fulfillment: Pickup");
});


it("distinguishes the checkout label, recorded source, order reference and capture transaction", () => {
  const card = renderToStaticMarkup(<OrderCardDetails order={{ selectedPaymentMethod: "paypal", paymentEvidence: { providerOrderId: "ORDER-123", attemptState: "captured", recordedFundingSource: "apple_pay", environment: "live", captures: [{ id: "CAPTURE-456", state: "completed" }], captureHistoryLimited: false } }} />);
  expect(card).toContain("Recorded funding method: Apple Pay");
  expect(card).toContain("Latest PayPal order ID:"); expect(card).toContain("ORDER-123");
  expect(card).toContain("Capture / transaction ID:"); expect(card).toContain("CAPTURE-456");
});
it("does not invent a wallet selection, transaction ID or successful payment", () => {
  const card = renderToStaticMarkup(<OrderCardDetails order={{ selectedPaymentMethod: "paypal", paymentEvidence: { providerOrderId: "ORDER-ONLY", attemptState: "created", recordedFundingSource: null, environment: "live", captures: [], captureHistoryLimited: false } }} />);
  expect(card).toContain("PayPal checkout (wallet/card not recorded)");
  expect(card).toContain("Not recorded — wallet/card cannot be determined");
  expect(card).toContain("Payment is not proven by an order ID");
});
it("escapes provider references instead of inserting markup", () => {
  const card = renderToStaticMarkup(<OrderCardDetails order={{ paymentEvidence: { providerOrderId: "<script>bad()</script>", attemptState: "failed", recordedFundingSource: null, environment: "live", captures: [], captureHistoryLimited: false } }} />);
  expect(card).not.toContain("<script>"); expect(card).toContain("&lt;script&gt;");
});

it("shows a webhook capture reference separately from a completed-capture ledger record", () => {
  const card = renderToStaticMarkup(<OrderCardDetails order={{ paymentEvidence: { providerOrderId: "ORDER-123", attemptState: "reconciliation_required", recordedFundingSource: null, environment: "live", captures: [], captureEvents: [{ id: "DECLINED-CAPTURE", eventType: "PAYMENT.CAPTURE.DECLINED" }], captureHistoryLimited: false } }} />);
  expect(card).toContain("Capture reference from webhook"); expect(card).toContain("DECLINED-CAPTURE"); expect(card).toContain("declined");
  expect(card).toContain("No capture recorded in the local payment ledger");
});
