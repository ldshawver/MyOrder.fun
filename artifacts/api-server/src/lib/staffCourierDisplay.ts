/** Staff-visible Uber facts. Names and arrival only. No phone, plate, location, or address. */
export function readUberCourierDisplay(payload: unknown): { driverName: string | null; arrivalAt: string | null } {
  if (!payload || typeof payload !== "object") return { driverName: null, arrivalAt: null };
  const record = payload as Record<string, unknown>;
  const courier = record.courier;
  let driverName: string | null = null;
  if (courier && typeof courier === "object") {
    const raw = (courier as { name?: unknown }).name;
    if (typeof raw === "string") {
      const name = raw.trim().replace(/\s+/g, " ");
      if (name.length >= 2 && name.length <= 80 && !/\d{3,}/.test(name)) driverName = name;
    }
  }
  const etaRaw = record.dropoff_eta ?? record.dropoffEta;
  const arrivalAt = typeof etaRaw === "string" && Number.isFinite(new Date(etaRaw).getTime())
    ? new Date(etaRaw).toISOString()
    : null;
  return { driverName, arrivalAt };
}

export function quotedArrival(snapshot: unknown): string | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  const eta = (snapshot as { dropoffEta?: unknown }).dropoffEta;
  return typeof eta === "string" && Number.isFinite(new Date(eta).getTime()) ? new Date(eta).toISOString() : null;
}
