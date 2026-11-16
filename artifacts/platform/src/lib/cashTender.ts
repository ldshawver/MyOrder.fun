const CASH_AMOUNT = /^\d{1,7}(\.\d{1,2})?$/;

/** Cents for a cash amount. Rejects blank, partial, and non-currency text. */
export function cashCents(value: string | number | null | undefined): number | null {
  const text = typeof value === "number"
    ? (Number.isFinite(value) ? value.toFixed(2) : "")
    : String(value ?? "").trim();
  if (!CASH_AMOUNT.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : null;
}

export function moneyLabel(value: string | number | null | undefined): string {
  const cents = cashCents(value);
  return cents == null ? "0.00" : (cents / 100).toFixed(2);
}

/** Change from the server amount due. Invalid and short tender cannot be confirmed. */
export function cashChangeDue(tendered: string, due: string | number | null | undefined): {
  valid: boolean;
  change: string | null;
  reason: "invalid" | "insufficient" | null;
} {
  const tenderedCents = cashCents(tendered);
  const dueCents = cashCents(due);
  if (tenderedCents == null || dueCents == null) return { valid: false, change: null, reason: "invalid" };
  if (tenderedCents < dueCents) return { valid: false, change: null, reason: "insufficient" };
  return { valid: true, change: ((tenderedCents - dueCents) / 100).toFixed(2), reason: null };
}
