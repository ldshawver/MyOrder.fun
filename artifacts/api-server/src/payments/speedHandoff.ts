import { z } from "zod";

export const SPEED_HANDOFF_CUSTOMER_TERMS = "All sales are final. I have reviewed the items, quantities, server pricing and pickup instructions, and authorize this checkout.";

const handoff = z.object({
  schemaVersion: z.literal(1),
  creatorUserId: z.number().int().positive(),
  createdAt: z.string().datetime(),
  consentAt: z.string().datetime().nullable(),
}).strict();
export type SpeedHandoff = z.infer<typeof handoff>;
export function readSpeedHandoff(snapshot: unknown): SpeedHandoff | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  const result = handoff.safeParse((snapshot as { speedHandoff?: unknown }).speedHandoff);
  return result.success ? result.data : null;
}
export function hasSpeedHandoff(snapshot: unknown): boolean {
  return !!snapshot && typeof snapshot === "object" && Object.hasOwn(snapshot, "speedHandoff");
}
