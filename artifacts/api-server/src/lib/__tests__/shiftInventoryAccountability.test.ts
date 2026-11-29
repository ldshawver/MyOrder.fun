import { describe, expect, it } from "vitest";
import { applyAccountabilityOffsets, calculateShiftInventoryAccountability, inventoryExceptionMatches } from "../shiftInventoryAccountability";

const row = (overrides: Record<string, unknown> = {}) => ({
  shiftInventoryItemId: 7, catalogItemId: 41, locationId: 3, itemName: "Exact variant", unitOfMeasure: "each",
  openingQuantity: "10", recordedSalesQuantity: "2", nonSaleMovementDelta: "1", countedQuantity: "6", retailPrice: "12.50",
  ...overrides,
});

describe("shift inventory accountability", () => {
  it("uses opening plus non-sale ledger activity minus recorded sales and values only shortages at 80% of retail", () => {
    expect(calculateShiftInventoryAccountability([row()])).toEqual({ blockers: [], total: "30.00", lines: [expect.objectContaining({
      expectedQuantity: "9", countedQuantity: "6", missingQuantity: "3", retailPrice: "12.50",
      discountRate: "0.200000", replacementRate: "0.800000", unitReplacementValue: "10.00", lineTotal: "30.00",
    })] });
  });

  it("does not charge overages", () => {
    expect(calculateShiftInventoryAccountability([row({ countedQuantity: "10" })])).toEqual({ lines: [], blockers: [], total: "0.00" });
  });

  it("blocks missing counts, exact variants, locations, and retail prices", () => {
    const result = calculateShiftInventoryAccountability([
      row({ countedQuantity: null }), row({ shiftInventoryItemId: 8, catalogItemId: null }),
      row({ shiftInventoryItemId: 9, locationId: null }), row({ shiftInventoryItemId: 10, retailPrice: "0" }),
    ]);
    expect(result.blockers.map(item => item.code)).toEqual([
      "PHYSICAL_COUNT_REQUIRED", "CATALOG_ITEM_REQUIRED", "LOCATION_REQUIRED", "RETAIL_PRICE_REQUIRED",
    ]);
  });

  it("defers only the selected missing and invalid counts while retaining verified shortages", () => {
    const result = calculateShiftInventoryAccountability([
      row(),
      row({ shiftInventoryItemId: 8, countedQuantity: null }),
      row({ shiftInventoryItemId: 9, openingQuantity: "0", countedQuantity: "-2" }),
    ]);
    expect(inventoryExceptionMatches(result.blockers, new Set([8, 9]), new Set([9]))).toBe(true);
    expect(inventoryExceptionMatches(result.blockers, new Set([8]), new Set([9]))).toBe(false);
    expect(inventoryExceptionMatches(result.blockers, new Set([7, 9]), new Set([9]))).toBe(false);
    expect(inventoryExceptionMatches(result.blockers, new Set([8, 9]), new Set())).toBe(true);
    expect(result.lines.map(line => line.shiftInventoryItemId)).toEqual([7]);
    expect(result.total).toBe("30.00");
  });

  it("keeps missing catalogue links and prices blocked during deferral", () => {
    for (const overrides of [{ catalogItemId: null }, { retailPrice: "0" }]) {
      const result = calculateShiftInventoryAccountability([row(overrides)]);
      expect(inventoryExceptionMatches(result.blockers, new Set([7]), new Set([7]))).toBe(false);
    }
  });

  it("allows the supervisor to defer a ledger discrepancy without charging a shortage", () => {
    const result = calculateShiftInventoryAccountability([row({ openingQuantity: "0" })]);
    expect(result.blockers).toMatchObject([{ code: "NEGATIVE_EXPECTED_INVENTORY" }]);
    expect(inventoryExceptionMatches(result.blockers, new Set([7]), new Set())).toBe(true);
    expect(inventoryExceptionMatches(result.blockers, new Set(), new Set())).toBe(false);
    expect(result.lines).toEqual([]);
    expect(result.total).toBe("0.00");
  });

  it("defers an apparent shortage affected by variant reconciliation without charging it", () => {
    const result = calculateShiftInventoryAccountability([row({ hasVariantReconciliation: true })]);
    expect(result.blockers).toMatchObject([{ code: "VARIANT_RECONCILIATION_REVIEW_REQUIRED" }]);
    expect(inventoryExceptionMatches(result.blockers, new Set([7]), new Set())).toBe(true);
    expect(result.lines).toEqual([]);
  });

  it("defers only the unpostable shortage and retains a separate verified charge", () => {
    const result = calculateShiftInventoryAccountability([
      row(),
      row({ shiftInventoryItemId: 8, shortageExceedsLedgerBalance: true }),
    ]);
    expect(result.blockers).toMatchObject([{ shiftInventoryItemId: 8, code: "SHORTAGE_LEDGER_REVIEW_REQUIRED" }]);
    expect(inventoryExceptionMatches(result.blockers, new Set([8]), new Set())).toBe(true);
    expect(inventoryExceptionMatches(result.blockers, new Set([7]), new Set())).toBe(false);
    expect(result.lines.map(line => line.shiftInventoryItemId)).toEqual([7]);
    expect(result.total).toBe("30.00");
  });

  it("accepts exact signed movement quantities at the PostgreSQL ledger scale", () => {
    const result = calculateShiftInventoryAccountability([
      row({ nonSaleMovementDelta: "1.000000000000" }),
      row({ shiftInventoryItemId: 8, nonSaleMovementDelta: "-1.125000000000" }),
      row({ shiftInventoryItemId: 9, nonSaleMovementDelta: "0.000100000000" }),
    ]);
    expect(result.lines.map(line => line.expectedQuantity)).toEqual(["9", "6.875"]);
    expect(result.blockers.map(blocker => blocker.shiftInventoryItemId)).toEqual([9]);
  });

  it("rounds fractional shortages deterministically and snapshots money", () => {
    const result = calculateShiftInventoryAccountability([row({ openingQuantity: "1.125", recordedSalesQuantity: "0", nonSaleMovementDelta: "0", countedQuantity: "0.625", retailPrice: "9.99" })]);
    expect(result.lines[0]).toMatchObject({ missingQuantity: "0.5", unitReplacementValue: "7.99", lineTotal: "4.00" });
  });

  it("applies offsets without exceeding payable and carries the audited remainder", () => {
    expect(applyAccountabilityOffsets("25.00", "10.00", "30.00")).toEqual({
      grossPayable: "25.00", priorOffsetApplied: "10.00", currentOffsetApplied: "15.00", netPayout: "0.00",
      priorRemainder: "0.00", currentRemainder: "15.00", totalRemainder: "15.00",
      remainderPolicy: "carry_forward_to_future_shift_payout",
    });
  });
});
