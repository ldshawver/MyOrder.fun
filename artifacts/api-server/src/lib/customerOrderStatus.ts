import type { ordersTable } from "@workspace/db";
import { customerVisibleNote } from "./orderStage";

// Legacy delivered/handed_off/complete are terminal parent-order states (see
// orderStateMachine). A courier delivery update alone is not a parent closure.
export const CUSTOMER_CLOSED_ORDER_STATES = [
  "completed", "complete", "closed", "delivered", "handed_off", "cancelled", "canceled",
  "refunded", "voided", "archived", "closed_for_payment_review", "pending_purge",
];

export function customerOrderIsClosed(order: Pick<typeof ordersTable.$inferSelect, "status" | "purgedAt">): boolean {
  return !!order.purgedAt || CUSTOMER_CLOSED_ORDER_STATES.includes(order.status.trim().toLowerCase());
}

export function canShowCustomerPickupInstructions(order: Pick<typeof ordersTable.$inferSelect,
  "status" | "fulfillmentStatus" | "purgedAt" | "deliveryMethod" | "paymentStatus" | "selectedPaymentMethod" | "paymentMethod">): boolean {
  const tender = (order.selectedPaymentMethod ?? order.paymentMethod)?.replace(/^customer_credit\+/, "");
  return order.deliveryMethod === "pickup" && !customerOrderIsClosed(order)
    && ![order.status, order.fulfillmentStatus].some(state => state === "reconciliation_required" || state === "failed")
    && (order.paymentStatus === "paid" || (order.paymentStatus === "unpaid" && tender === "cash"));
}

function safeObject(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Lightweight owner-facing list view. Do not expose assigned staff identifiers,
 * pickup location configuration, payment tokens, courier origin or raw setup. */
export function customerOrderStatusView(order: typeof ordersTable.$inferSelect) {
  const schedule = safeObject(order.pickupScheduleSnapshot);
  const quote = safeObject(order.deliveryQuoteSnapshot);
  return {
    id: order.id,
    status: order.status,
    fulfillmentStatus: order.fulfillmentStatus ?? null,
    paymentStatus: order.paymentStatus,
    selectedPaymentMethod: order.selectedPaymentMethod ?? order.paymentMethod ?? null,
    paymentMethod: order.paymentMethod ?? null,
    total: Number(order.total),
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    serverNow: new Date(),
    pickupAt: order.pickupAt,
    pickupSchedule: schedule ? {
      mode: typeof schedule.mode === "string" ? schedule.mode : null,
      localLabel: typeof schedule.localLabel === "string" ? schedule.localLabel : null,
    } : null,
    estimatedReadyAt: order.estimatedReadyAt,
    readyAt: order.readyAt,
    deliveryMethod: order.deliveryMethod,
    deliveryFee: order.deliveryFee == null ? null : Number(order.deliveryFee),
    deliveryQuote: quote ? {
      dropoffEta: typeof quote.dropoffEta === "string" ? quote.dropoffEta : null,
      duration: typeof quote.duration === "number" && Number.isFinite(quote.duration) ? quote.duration : null,
    } : null,
    notes: customerVisibleNote(order.notes),
    trackingUrl: order.trackingUrl,
  };
}
