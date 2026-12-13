import { describe, expect, it } from "vitest";
import { CheckoutMappingError, TaxConfigurationError } from "../checkoutNormalizer";
import { checkoutQuoteFailureCategory } from "../checkoutQuoteDiagnostics";

describe("checkoutQuoteFailureCategory", () => {
  it("keeps pickup, pricing, and tax failures coarse and safe", () => {
    expect(checkoutQuoteFailureCategory(new Error("PICKUP_TIME_UNAVAILABLE"))).toBe("pickup_validation");
    expect(checkoutQuoteFailureCategory(new Error("Active sale requires a sale price"))).toBe("server_pricing");
    expect(checkoutQuoteFailureCategory(new CheckoutMappingError(123, "item_unavailable"))).toBe("server_pricing");
    expect(checkoutQuoteFailureCategory(new TaxConfigurationError("No effective sales-tax configuration exists for this transaction location"))).toBe("tax_configuration");
  });

  it("does not expose arbitrary exception text as a category", () => {
    expect(checkoutQuoteFailureCategory(new Error("customer@example.test: internal failure"))).toBe("quote_unavailable");
  });
});
