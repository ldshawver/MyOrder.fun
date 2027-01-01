import { describe, expect, it } from "vitest";
import { readReviewedDigitalFinancial, reviewedQuoteMatchesLines } from "../reviewedDigitalQuote";
const lines = [{ quantity: 1, unit_price: 20 }];
const quote = {
  schemaVersion: 1, grossSubtotalCents: 2000, merchandiseCents: 1750, taxableSubtotalCents: 1750, nonTaxableSubtotalCents: 0,
  discountCents: 250, taxCents: 175, deliveryFeeCents: 499, tipCents: 100, totalCents: 2524, creditCents: 200, dueCents: 2324,
  taxSnapshot: {}, cashDiscountSnapshot: {}, pickup: null, shippingAddress: "Synthetic address", pickupSchedule: null,
  deliveryQuote: { quoteId: "fixture", feeCents: 499 }, carrierQuote: null, locationId: 1, deliveryMethod: "csr_delivery",
  couponDiscounts: [250], groupPlans: [{ key: "alavont:csr_delivery", provider: "alavont", method: "csr_delivery", lineIndexes: [0] }],
};
describe("immutable reviewed digital quote", () => {
  it("binds the exact discounted, tax-inclusive fee, tip and credit amount to the reviewed fulfillment", () => {
    const reviewed = readReviewedDigitalFinancial(quote);
    expect(reviewed).not.toBeNull();
    expect(reviewedQuoteMatchesLines(reviewed!, lines)).toBe(true);
  });
  it("rejects a changed or incomplete plan and an inconsistent tender", () => {
    expect(readReviewedDigitalFinancial({ ...quote, dueCents: 2000 })).toBeNull();
    expect(readReviewedDigitalFinancial({ ...quote, taxCents: -1 })).toBeNull();
    expect(reviewedQuoteMatchesLines(readReviewedDigitalFinancial(quote)!, [{ quantity: 2, unit_price: 20 }])).toBe(false);
    expect(reviewedQuoteMatchesLines(readReviewedDigitalFinancial({ ...quote, deliveryQuote: null })!, lines)).toBe(false);
  });
});
