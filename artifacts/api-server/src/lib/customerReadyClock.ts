/** Customer pickup window. Thirty minutes from placement, then fifteen from Start Order. */
export const INITIAL_READY_MINUTES = 30;
export const STARTED_READY_MINUTES = 15;

export function initialPickupReadyAt(from: Date): Date {
  return new Date(from.getTime() + INITIAL_READY_MINUTES * 60_000);
}

export function startedPickupReadyAt(from: Date): Date {
  return new Date(from.getTime() + STARTED_READY_MINUTES * 60_000);
}

/** Uber trip minutes from a trusted quote. Checkout dropoff timestamps are not added again. */
export function quoteDurationMinutes(snapshot: unknown): number | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  const duration = (snapshot as { duration?: unknown }).duration;
  if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) return null;
  return duration;
}
