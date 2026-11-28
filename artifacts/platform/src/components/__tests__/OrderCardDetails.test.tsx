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
