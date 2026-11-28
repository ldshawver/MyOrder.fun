/** Opening count for a CSR box. Use the staff count when supplied. Live stock provides the starting suggestion. */
export function shiftOpeningQuantity(input: {
  liveOnHand?: number | null;
  confirmedCount?: number | null;
  templateDefault?: number | null;
}): number {
  if (input.confirmedCount != null && Number.isFinite(input.confirmedCount) && input.confirmedCount >= 0) return input.confirmedCount;
  if (input.liveOnHand != null && Number.isFinite(input.liveOnHand)) return input.liveOnHand;
  const fallback = Number(input.templateDefault ?? 0);
  return Number.isFinite(fallback) ? fallback : 0;
}
