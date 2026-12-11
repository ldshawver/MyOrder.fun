import { CheckoutMappingError, TaxConfigurationError } from "./checkoutNormalizer";

export type CheckoutQuoteFailureCategory = "pickup_validation" | "server_pricing" | "tax_configuration" | "quote_unavailable";

/** A deliberately coarse category suitable for customer support and logs. */
export function checkoutQuoteFailureCategory(error: unknown): CheckoutQuoteFailureCategory {
  if (error instanceof TaxConfigurationError) return "tax_configuration";
  if (error instanceof CheckoutMappingError) return "server_pricing";
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith("PICKUP_")) return "pickup_validation";
  // Pricing validation intentionally has no item name or submitted price in
  // this category: those values are not safe to put in a shared log.
  if (/sale price|price.*(?:invalid|positive)|invalid.*price/i.test(message)) return "server_pricing";
  return "quote_unavailable";
}
