/** Accept an explicitly international number or a local NANP number for a US/CA venue.
 * Syntax validation only, not proof of number ownership or reachability. */
export function deliveryContactPhone(value: unknown, country = "US"): string | null {
  if (typeof value !== "string" || value.length > 64) return null;
  const trimmed = value.trim();
  if (!/^\+?[0-9 ().-]+$/.test(trimmed)) return null;
  const digits = trimmed.replace(/[ ().-]/g, "");
  const nanp = ["US", "CA"].includes(country.toUpperCase());
  const normalized = digits.startsWith("+") ? digits
    : nanp && /^\d{10}$/.test(digits) ? "+1" + digits
    : nanp && /^1\d{10}$/.test(digits) ? "+" + digits
    : null;
  if (!normalized || !/^\+[1-9]\d{7,14}$/.test(normalized)) return null;
  if (normalized.startsWith("+1") && !/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(normalized)) return null;
  return normalized;
}
