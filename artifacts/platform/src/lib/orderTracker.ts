export type TrackerOrder = {
  createdAt: string;
  estimatedReadyAt?: string | null;
  readyAt?: string | null;
  fulfillmentStatus?: string | null;
  status: string;
  deliveryMethod?: string | null;
};

type CustomerStatusOrder = {
  status: string;
  fulfillmentStatus?: string | null;
  paymentStatus?: string | null;
  selectedPaymentMethod?: string | null;
  paymentMethod?: string | null;
  deliveryMethod?: string | null;
};

const closedParentStates = new Set([
  "completed", "complete", "closed", "delivered", "handed_off", "cancelled", "canceled",
  "refunded", "voided", "archived", "closed_for_payment_review", "pending_purge",
]);

function normalize(value: string | null | undefined) {
  return (value ?? "").trim().toLowerCase();
}

/** Only closure of the parent order removes the live tracker, not readiness,
 * courier handoff, or a completed individual fulfillment group. */
export function isCustomerOrderClosed(status: string) {
  return closedParentStates.has(normalize(status));
}

export function customerOrderNeedsPaymentConfirmation(order: CustomerStatusOrder): boolean {
  const tender = (order.selectedPaymentMethod ?? order.paymentMethod)?.replace(/^customer_credit\+/, "");
  return order.paymentStatus !== "paid" && !(order.paymentStatus === "unpaid" && tender === "cash");
}

export function customerOrderUnderReview(order: Pick<CustomerStatusOrder, "status" | "fulfillmentStatus">) {
  return [normalize(order.status), normalize(order.fulfillmentStatus)].some(state => state === "reconciliation_required" || state === "failed");
}

export function customerOrderStatusLabel(order: CustomerStatusOrder): string {
  const parent = normalize(order.status);
  const state = normalize(order.fulfillmentStatus) || parent;
  const terminalLabels: Record<string, string> = {
    completed: "Order completed", complete: "Order completed", closed: "Order closed", delivered: "Order delivered",
    handed_off: "Order completed", cancelled: "Order cancelled", canceled: "Order cancelled", voided: "Order voided",
    refunded: "Order refunded", archived: "Order archived", closed_for_payment_review: "Closed for payment review", pending_purge: "Order closed",
  };
  if (isCustomerOrderClosed(parent)) return terminalLabels[parent] ?? "Order closed";
  if (customerOrderUnderReview(order)) return "Order under review";
  if (customerOrderNeedsPaymentConfirmation(order)) return "Awaiting verified payment";
  if (["completed", "delivered", "complete", "handed_off"].includes(state)) return "Awaiting order closeout";
  if (state === "ready" || parent === "ready") return order.deliveryMethod === "pickup" ? "Ready for pickup" : "Ready for handoff";
  if (state === "shipped" || parent === "shipped") return "On the way";
  if (["in_progress", "preparing", "processing", "accepted"].includes(state)) return "Preparing your order";
  return "Order received";
}

export function customerTracker(order: TrackerOrder, serverNowMs: number) {
  const parent = normalize(order.status);
  const state = normalize(order.fulfillmentStatus) || parent;
  const delivery = !!order.deliveryMethod && order.deliveryMethod !== "pickup";
  if (isCustomerOrderClosed(parent)) {
    const label = customerOrderStatusLabel(order);
    if (parent === "closed_for_payment_review") return { phase: "payment_review", progress: 0, label, remainingMs: null };
    if (["completed", "complete", "delivered", "handed_off", "closed"].includes(parent)) return { phase: "completed", progress: 1, label, remainingMs: 0 };
    return { phase: "cancelled", progress: 0, label, remainingMs: null };
  }
  if (customerOrderUnderReview(order)) return { phase: "review", progress: 0, label: "Order under review", remainingMs: null };
  if (["completed", "delivered", "complete", "handed_off"].includes(state)) return { phase: "awaiting_closeout", progress: 1, label: "Awaiting order closeout", remainingMs: null };
  if (state === "shipped" || parent === "shipped") return { phase: "delivery", progress: 1, label: "On the way", remainingMs: null };
  // A historical ready timestamp must not override an authoritative status
  // change, e.g. reassignment or release to a new specialist.
  if (state === "ready" || parent === "ready") return { phase: "ready", progress: 1, label: delivery ? "Ready for delivery" : order.deliveryMethod === "pickup" ? "Ready for pickup" : "Ready for handoff", remainingMs: 0 };
  const created = Date.parse(order.createdAt);
  const eta = order.estimatedReadyAt ? Date.parse(order.estimatedReadyAt) : NaN;
  if (!Number.isFinite(created) || !Number.isFinite(eta) || !Number.isFinite(serverNowMs) || eta <= created) return { phase: "placed", progress: 0, label: "Order placed · estimated ready time pending", remainingMs: null };
  const progress = Math.max(0, Math.min(1, (serverNowMs - created) / (eta - created)));
  const remainingMs = Math.max(0, eta - serverNowMs);
  if (serverNowMs >= eta) return { phase: "overdue", progress: 1, label: "Finishing up · we'll notify you when it is ready", remainingMs: 0 };
  if (progress >= 0.7) return { phase: "packaging", progress, label: "Estimated progress: packaging your order", remainingMs };
  if (progress >= 0.1) return { phase: "preparing", progress, label: "Estimated progress: preparing your order", remainingMs };
  return { phase: "placed", progress, label: "Order placed", remainingMs };
}
