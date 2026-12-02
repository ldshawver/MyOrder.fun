import type { Order } from "@workspace/api-client-react";

const paymentLabels: Record<string, string> = {
  cash: "Cash",
  paypal: "PayPal",
  paypal_card: "Card",
  card: "Card",
  google_pay: "Google Pay",
  apple_pay: "Apple Pay",
  customer_credit: "Customer credit",
  comp: "Comp",
};

type CardOrder = Pick<Order, "selectedPaymentMethod" | "paymentMethod" | "deliveryMethod" | "pickupLocationId" | "shippingAddress"> & {
  fulfillmentGroups?: { method: string }[];
};

function fulfillmentLabel(method: string) {
  if (method === "pickup") return "Pickup";
  if (method === "uber_direct") return "Uber delivery";
  if (method === "shipping" || method === "carrier" || method === "carrier_shipping") return "Shipping";
  return "Delivery";
}

export function OrderCardDetails({ order }: { order: CardOrder }) {
  const payment = order.selectedPaymentMethod || order.paymentMethod;
  const paymentLabel = payment?.split("+").map(method => Object.hasOwn(paymentLabels, method) ? paymentLabels[method] : method.replace(/_/g, " ")).join(" + ");
  const methods = order.fulfillmentGroups?.map(group => group.method).filter(Boolean) ?? [];
  if (!methods.length) {
    if (order.deliveryMethod) methods.push(order.deliveryMethod);
    else if (order.pickupLocationId) methods.push("pickup");
    else if (order.shippingAddress) methods.push("delivery");
  }
  const fulfillment = [...new Set(methods.map(fulfillmentLabel))].join(" + ");
  const badge = "rounded-full border border-border/60 bg-background/50 px-2 py-0.5 text-xs";
  return <div className="mt-1 flex flex-wrap gap-1.5">
    <span className={badge}>Payment: {paymentLabel || "Not recorded"}</span>
    <span className={badge}>Fulfillment: {fulfillment || "Not recorded"}</span>
  </div>;
}
