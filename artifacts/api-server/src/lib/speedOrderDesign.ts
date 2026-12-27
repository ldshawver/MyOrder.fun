/** Register appearance only. Stored in the existing tenant settings JSONB. */
export const SPEED_ORDER_DESIGNS_KEY = "speedOrderDesigns";

// These are built-in, bundled Lucide icons, not external URLs or markup.
export const SPEED_ORDER_ICONS = [
  "star", "heart", "zap", "flame", "sparkles", "crown", "gift", "tag", "badge-check",
  "shopping-bag", "shopping-basket", "package", "boxes", "coffee", "cup-soda",
  "wine", "pizza", "sandwich", "cookie", "cake-slice", "ice-cream-cone", "apple",
  "leaf", "flower", "droplet", "pill", "bottle", "gem", "shirt", "watch",
  "headphones", "smartphone", "camera", "wrench", "truck", "sun", "moon",
] as const;

export type SpeedOrderIcon = typeof SPEED_ORDER_ICONS[number];
export type SpeedOrderDesign = {
  color: string | null;
  icon: SpeedOrderIcon | null;
  showThumbnail: boolean;
};

export function parseSpeedOrderDesign(value: unknown): SpeedOrderDesign | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).length !== 3 || !["color", "icon", "showThumbnail"].every(key => Object.hasOwn(raw, key))) return undefined;
  const { color, icon, showThumbnail } = raw;
  if (color !== null && (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color))) return undefined;
  if (icon !== null && (typeof icon !== "string" || !SPEED_ORDER_ICONS.some(allowed => allowed === icon))) return undefined;
  if (typeof showThumbnail !== "boolean") return undefined;
  return { color: color === null ? null : color.toLowerCase(), icon: icon as SpeedOrderIcon | null, showThumbnail };
}

export function parseSpeedOrderDesigns(value: unknown, slotCount: number): Record<number, SpeedOrderDesign> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<number, SpeedOrderDesign> = {};
  for (let slot = 0; slot < slotCount; slot++) {
    const design = parseSpeedOrderDesign((value as Record<number, unknown>)[slot]);
    if (design) result[slot] = design;
  }
  return result;
}
