import { z } from "zod";

const cents = z.number().int().nonnegative().safe();
const pickup = z.object({ locationId: z.number().int().positive(), pickupAt: z.string().datetime(), mode: z.enum(["immediate", "scheduled"]), timeZone: z.string() });
const reviewed = z.object({
  schemaVersion: z.literal(1),
  grossSubtotalCents: cents, merchandiseCents: cents, taxableSubtotalCents: cents, nonTaxableSubtotalCents: cents,
  discountCents: cents, taxCents: cents, deliveryFeeCents: cents, tipCents: cents, totalCents: cents, creditCents: cents, dueCents: cents,
  taxSnapshot: z.record(z.string(), z.unknown()), cashDiscountSnapshot: z.record(z.string(), z.unknown()),
  pickup: pickup.nullable(), shippingAddress: z.string().nullable(),
  pickupSchedule: z.unknown(), deliveryQuote: z.record(z.string(), z.unknown()).nullable(), carrierQuote: z.record(z.string(), z.unknown()).nullable(),
  locationId: z.number().int().positive().nullable(), deliveryMethod: z.string(),
  couponDiscounts: z.array(cents),
  groupPlans: z.array(z.object({ key: z.string().min(1), provider: z.enum(["alavont", "lucifer_direct", "cj"]), method: z.enum(["pickup", "uber_direct", "csr_delivery", "standard_shipping", "carrier"]), lineIndexes: z.array(z.number().int().nonnegative()).min(1) })).min(1),
});
export type ReviewedDigitalFinancial = z.infer<typeof reviewed>;
export function readReviewedDigitalFinancial(value: unknown): ReviewedDigitalFinancial | null {
  const result = reviewed.safeParse(value);
  if (!result.success) return null;
  const f = result.data;
  if (f.taxableSubtotalCents + f.nonTaxableSubtotalCents !== f.merchandiseCents
    || f.grossSubtotalCents - f.discountCents !== f.merchandiseCents
    || f.merchandiseCents + f.taxCents + f.deliveryFeeCents + f.tipCents !== f.totalCents
    || f.creditCents + f.dueCents !== f.totalCents || f.dueCents <= 0) return null;
  return f;
}

/** Check the complete server plan before any irreversible provider call. */
export function reviewedQuoteMatchesLines(f: ReviewedDigitalFinancial, lines: Array<{ quantity: number; unit_price: number }>): boolean {
  const gross = lines.reduce((total, line) => total + Math.round(line.unit_price * 100) * line.quantity, 0);
  const indexes = f.groupPlans.flatMap(group => group.lineIndexes).sort((a, b) => a - b);
  const fees = Number(f.deliveryQuote?.feeCents ?? 0) + Number(f.carrierQuote?.feeCents ?? 0);
  return Number.isSafeInteger(gross) && gross === f.grossSubtotalCents
    && indexes.length === lines.length && indexes.every((value, index) => value === index)
    && new Set(f.groupPlans.map(group => group.key)).size === f.groupPlans.length
    && f.couponDiscounts.reduce((total, cents) => total + cents, 0) === f.discountCents
    && f.deliveryFeeCents === fees
    && f.groupPlans.every(group => group.method === "pickup"
      ? Boolean(f.pickup)
      : Boolean(f.shippingAddress?.trim()) && (group.method !== "carrier" || Boolean(f.carrierQuote))
        && (!["uber_direct", "csr_delivery"].includes(group.method) || Boolean(f.deliveryQuote)));
}
