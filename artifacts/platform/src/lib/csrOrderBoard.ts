export type CsrLane = "incoming" | "in_process" | "ready";

type LaneOrder = {
  fulfillmentStatus?: string | null;
  status?: string | null;
  createdAt?: string | Date | null;
};

export type CsrBoardSection = "general" | "in_progress" | "ready";

/** One open order belongs to one section. Closed orders are not on this board. */
export function csrOrderSection(order: LaneOrder & {
  assignedCsrUserId?: number | null;
  assignedShiftId?: number | null;
}): CsrBoardSection | null {
  const lane = csrOrderLane(order);
  if (lane === "ready") return "ready";
  if (lane === "in_process") return "in_progress";
  if (lane !== "incoming") return null;
  const unclaimed = order.assignedCsrUserId == null && order.assignedShiftId == null;
  return unclaimed ? "general" : "in_progress";
}

export function csrStatusLabel(order: LaneOrder & {
  assignedCsrUserId?: number | null;
  assignedShiftId?: number | null;
}): string {
  const section = csrOrderSection(order);
  if (section === "general") return "General Queue";
  if (section === "ready") return "Ready";
  if (section === "in_progress" && csrOrderLane(order) === "incoming") return "Claim";
  if (section === "in_progress") return "In progress";
  return "Closed";
}

export function csrElapsedLabel(createdAt: string | Date | null | undefined, nowMs: number): string | null {
  if (!createdAt) return null;
  const start = new Date(createdAt).getTime();
  if (!Number.isFinite(start)) return null;
  const minutes = Math.max(0, Math.floor((nowMs - start) / 60_000));
  if (minutes < 60) return `${minutes}m elapsed`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m elapsed`;
}

export function csrPromisedLabel(estimatedReadyAt: string | Date | null | undefined): string | null {
  if (!estimatedReadyAt) return null;
  const date = new Date(estimatedReadyAt);
  if (!Number.isFinite(date.getTime())) return null;
  return `Ready by ${date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
}

export function csrArrivalLabel(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

export function quotedDropoffEta(quote: unknown): string | null {
  if (!quote || typeof quote !== "object") return null;
  const eta = (quote as { dropoffEta?: unknown }).dropoffEta;
  return typeof eta === "string" && eta.trim() ? eta : null;
}

export type CsrDeliveryKind = "pickup" | "uber" | "personal" | "other";

export function csrDeliveryKind(method?: string | null): CsrDeliveryKind {
  if (!method || method === "pickup") return "pickup";
  if (method === "uber_direct") return "uber";
  if (method === "csr_delivery" || method === "manual_delivery") return "personal";
  return "other";
}

/** Incoming, in process, and ready share one board. Anything else has left the CSR screen. */
export function csrOrderLane(order: LaneOrder): CsrLane | null {
  const raw = order.fulfillmentStatus
    ?? (order.status === "pending" ? "submitted" : order.status === "processing" ? "preparing" : order.status);
  if (raw === "submitted" || raw === "pending") return "incoming";
  if (raw === "in_progress" || raw === "preparing") return "in_process";
  if (raw === "ready") return "ready";
  return null;
}

export function sortOrdersOldestFirst<T extends { createdAt?: string | Date | null }>(orders: T[]): T[] {
  return [...orders].sort((a, b) => {
    const aTime = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const bTime = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return aTime - bTime;
  });
}

/** CSR cards use the Alavont catalogue name captured on the line. */
export function csrItemName(item: { alavontName?: string | null; catalogItemName?: string | null }): string {
  const alavont = item.alavontName?.trim();
  if (alavont) return alavont;
  return item.catalogItemName?.trim() || "Item";
}

export function csrFulfillmentKind(deliveryMethod?: string | null): "Pickup" | "Delivery" {
  return !deliveryMethod || deliveryMethod === "pickup" ? "Pickup" : "Delivery";
}

export function csrHandoffLabel(deliveryMethod?: string | null): string {
  if (deliveryMethod === "uber_direct") return "Courier picked up";
  if (deliveryMethod && deliveryMethod !== "pickup") return "Dropped off";
  return "Customer picked up";
}

const FUNDING_CARD_LABELS: Record<string, string> = {
  apple_pay: "Apple Pay",
  google_pay: "Google Pay",
  venmo: "Venmo",
  debit: "Debit card",
  credit: "Credit card",
  card: "Card",
  paypal: "PayPal",
};

export function csrPaymentLabel(method?: string | null, fundingSource?: string | null): string {
  const value = (method ?? "cash").toLowerCase();
  const instrument = fundingSource ? FUNDING_CARD_LABELS[fundingSource.toLowerCase()] ?? null : null;
  if (value === "cash") return "Cash";
  if (value === "customer_credit") return "Store credit";
  if (value.includes("customer_credit") && value.includes("cash") && !instrument) return "Store credit + Cash";
  if (instrument && value.includes("customer_credit")) return `Store credit + ${instrument}`;
  if (instrument) return instrument;
  if (value === "paypal_card") return "Card";
  if (value === "paypal" || value.includes("paypal")) return "PayPal";
  return value.replace(/[+_]/g, " ");
}
