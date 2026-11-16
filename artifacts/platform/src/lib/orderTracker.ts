export const INITIAL_READY_MS = 30 * 60 * 1000;
export const STARTED_READY_MS = 15 * 60 * 1000;
export const COMPLETION_VISIBLE_MS = 15 * 60 * 1000;

export type TrackerOrder = {
  createdAt: string;
  acceptedAt?: string | null;
  estimatedReadyAt?: string | null;
  etaAdjustedBySupervisor?: boolean | null;
  readyAt?: string | null;
  completedAt?: string | null;
  fulfillmentStatus?: string | null;
  status: string;
  deliveryMethod?: string | null;
  departedAt?: string | null;
  arrived?: boolean | null;
  courierStatus?: string | null;
  quoteDurationMinutes?: number | null;
  liveArrivalAt?: string | null;
};

export type CustomerPhase =
  | "placed"
  | "preparing"
  | "packaging"
  | "ready_pickup"
  | "courier_pickup"
  | "en_route"
  | "arriving"
  | "delivered"
  | "cancelled"
  | "settled";

const CANCELLED = new Set(["cancelled", "canceled", "voided", "refunded", "archived"]);
const EN_ROUTE = new Set(["dropoff", "picked_up", "pickup_complete"]);
const ARRIVING = new Set(["arriving", "dropoff_imminent", "courier_imminent"]);

function parsedMs(value?: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function isDeliveryMethod(method?: string | null): boolean {
  return method === "uber_direct" || method === "csr_delivery" || method === "manual_delivery";
}

/** Pickup readiness. Supervisor adjustments win. Otherwise 30 minutes, then 15 from Start Order. */
export function pickupReadyMs(order: TrackerOrder): number | null {
  if (order.etaAdjustedBySupervisor) {
    const adjusted = parsedMs(order.estimatedReadyAt);
    if (adjusted != null) return adjusted;
  }
  const accepted = parsedMs(order.acceptedAt);
  if (accepted != null) return accepted + STARTED_READY_MS;
  const created = parsedMs(order.createdAt);
  if (created != null) return created + INITIAL_READY_MS;
  return null;
}

/**
 * Delivery arrival adds the quoted trip once, on top of pickup readiness.
 * A live courier arrival replaces that sum. It is not added again.
 */
export function arrivalMs(order: TrackerOrder, readyMs: number | null): number | null {
  if (!isDeliveryMethod(order.deliveryMethod)) return null;
  const live = parsedMs(order.liveArrivalAt);
  if (live != null) return live;
  const minutes = order.quoteDurationMinutes;
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return null;
  const base = parsedMs(order.readyAt) ?? readyMs;
  if (base == null) return null;
  return base + Math.round(minutes * 60_000);
}

export function customerOrderIsCurrent(order: {
  status?: string | null;
  fulfillmentStatus?: string | null;
  completedAt?: string | null;
}, nowMs: number): boolean {
  const state = (order.fulfillmentStatus ?? order.status ?? "").toLowerCase();
  if (CANCELLED.has(state)) return false;
  if (state === "completed" || state === "delivered") {
    const done = parsedMs(order.completedAt);
    if (done == null) return false;
    return nowMs - done < COMPLETION_VISIBLE_MS;
  }
  return true;
}

export function customerTracker(order: TrackerOrder, serverNowMs: number) {
  const state = (order.fulfillmentStatus ?? order.status ?? "").toLowerCase();
  const delivery = isDeliveryMethod(order.deliveryMethod);
  const readyAt = pickupReadyMs(order);
  const arrival = arrivalMs(order, readyAt);
  const courier = (order.courierStatus ?? "").toLowerCase();
  const clocks = {
    pickupReadyAt: readyAt == null ? null : new Date(readyAt).toISOString(),
    arrivalAt: arrival == null ? null : new Date(arrival).toISOString(),
  };

  if (CANCELLED.has(state) || courier === "canceled" || courier === "cancelled") {
    return { ...clocks, phase: "cancelled" as const, progress: 0, label: "Order cancelled", remainingMs: null, visible: false };
  }

  if (state === "completed" || state === "delivered" || courier === "delivered") {
    const done = parsedMs(order.completedAt) ?? parsedMs(order.readyAt);
    const held = done != null && Number.isFinite(serverNowMs) && serverNowMs - done < COMPLETION_VISIBLE_MS;
    return {
      ...clocks,
      phase: held ? "delivered" as const : "settled" as const,
      progress: 1,
      label: delivery ? "Delivered" : "Picked up",
      remainingMs: 0,
      visible: held,
    };
  }

  let phase: CustomerPhase = "placed";
  let label = "Preparing";
  if (ARRIVING.has(courier) || (order.arrived === true && delivery)) {
    phase = "arriving";
    label = "Driver arriving";
  } else if (EN_ROUTE.has(courier) || order.departedAt) {
    phase = "en_route";
    label = "Driver en route";
  } else if (state === "ready" || order.readyAt) {
    phase = delivery ? "courier_pickup" : "ready_pickup";
    label = delivery ? "Ready for courier pickup" : "Ready for pickup";
  } else if (state === "preparing") {
    phase = "packaging";
    label = "Packaging";
  } else if (order.acceptedAt || state === "in_progress" || state === "processing" || state === "accepted") {
    phase = "preparing";
    label = "Preparing";
  }

  const countdownTarget = phase === "en_route" || phase === "arriving" ? (arrival ?? readyAt) : readyAt;
  let remainingMs: number | null = null;
  let progress = 0;
  if (countdownTarget != null && Number.isFinite(serverNowMs)) {
    remainingMs = Math.max(0, countdownTarget - serverNowMs);
    const start = parsedMs(order.acceptedAt) ?? parsedMs(order.createdAt);
    if (start != null && countdownTarget > start) {
      progress = Math.max(0, Math.min(1, (serverNowMs - start) / (countdownTarget - start)));
    }
  }
  if (phase === "ready_pickup" || phase === "courier_pickup") {
    remainingMs = 0;
    progress = 1;
  }
  return { ...clocks, phase, progress, label, remainingMs, visible: true };
}
