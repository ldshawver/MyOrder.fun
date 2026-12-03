import type { Order } from "@workspace/api-client-react";

const paymentLabels: Record<string, string> = {
  cash: "Cash",
  paypal: "PayPal",
  paypal_verified: "PayPal",
  venmo: "Venmo",
  credit: "Credit card",
  debit: "Debit card",
  paypal_card: "Card",
  card: "Card",
  google_pay: "Google Pay",
  apple_pay: "Apple Pay",
  customer_credit: "Customer credit",
  comp: "Comp",
};

type CardOrder = Pick<Order, "selectedPaymentMethod" | "paymentMethod" | "deliveryMethod" | "pickupLocationId" | "shippingAddress" | "paymentEvidence"> & {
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
  const paymentLabel = payment === "paypal" && order.paymentEvidence && !order.paymentEvidence.recordedFundingSource ? "PayPal checkout (wallet/card not recorded)" : payment?.split("+").map(method => Object.hasOwn(paymentLabels, method) ? paymentLabels[method] : method.replace(/_/g, " ")).join(" + ");
  const methods = order.fulfillmentGroups?.map(group => group.method).filter(Boolean) ?? [];
  if (!methods.length) {
    if (order.deliveryMethod) methods.push(order.deliveryMethod);
    else if (order.pickupLocationId) methods.push("pickup");
    else if (order.shippingAddress) methods.push("delivery");
  }
  const fulfillment = [...new Set(methods.map(fulfillmentLabel))].join(" + ");
  const evidence = order.paymentEvidence;
  const badge = "rounded-full border border-border/60 bg-background/50 px-2 py-0.5 text-xs";
  return <div className="mt-1 flex flex-wrap gap-1.5">
    <span className={badge}>Payment: {paymentLabel || "Not recorded"}</span>
    <span className={badge}>Fulfillment: {fulfillment || "Not recorded"}</span>
    {evidence && <div className="w-full space-y-1 break-words rounded border border-border/60 p-2 text-xs" data-testid="order-payment-evidence">
      <p>Recorded funding method: {evidence.recordedFundingSource ? paymentLabels[evidence.recordedFundingSource] ?? evidence.recordedFundingSource.replaceAll("_", " ") : "Not recorded — wallet/card cannot be determined"}</p>
      <p>Latest payment attempt: {evidence.attemptState?.replaceAll("_", " ") ?? "Not started"}{evidence.environment ? ` · ${evidence.environment}` : ""}</p>
      <p>Latest PayPal order ID: <span className="select-all font-mono">{evidence.providerOrderId ?? "Not created / not recorded"}</span></p>
      {evidence.captures.length ? evidence.captures.map(capture => <p key={capture.id}>Capture / transaction ID: <span className="select-all font-mono">{capture.id}</span> · {capture.state.replaceAll("_", " ")}</p>)
        : <p>No capture recorded in the local payment ledger. Payment is not proven by an order ID.</p>}
      {evidence.captureEvents?.map(event => <p key={`${event.id}:${event.eventType}`}>Capture reference from webhook: <span className="select-all font-mono">{event.id}</span> · {event.eventType.replace("PAYMENT.CAPTURE.", "").toLowerCase()}</p>)}
      {evidence.captureHistoryLimited && <p>Additional capture history exceeds this card’s display limit.</p>}
    </div>}
  </div>;
}
