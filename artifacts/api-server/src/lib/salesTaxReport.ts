export type TaxReportOrder = {
  id: number; total: number; grossSales: number; discounts: number; taxableSales: number; nonTaxableSales: number;
  taxCalculated: number; taxCollected: number; taxRefunded: number; jurisdiction: string; taxRate: number;
  merchandiseSubtotal?: number; snapshotMissing?: boolean;
  paymentMethod: string; customerCreditApplied: number; voided: boolean; refundAmount: number;
};

const round = (value: number) => Math.round(value * 100) / 100;

export const cashTaxMethods = ["cash", "customer_credit+cash", "cash+customer_credit"] as const;
const digitalBases = ["paypal", "paypal_card", "paypal_verified", "card", "credit_card", "debit_card", "venmo", "apple_pay", "google_pay", "stripe"];
export const digitalTaxMethods = digitalBases.flatMap(method => [method, `customer_credit+${method}`, `${method}+customer_credit`]);
type Tender = "cash" | "digital" | "other";
export type TaxTenderScope = "all" | Exclude<Tender, "other">;

function taxTender(method: string): Tender {
  const normalized = method.toLowerCase();
  if ((cashTaxMethods as readonly string[]).includes(normalized)) return "cash";
  if (digitalTaxMethods.includes(normalized)) return "digital";
  return "other";
}

export function buildSalesTaxReportFromRows(input: TaxReportOrder[], scope: TaxTenderScope = "all") {
  const rows = input.filter(row => !row.voided && (scope === "all" || taxTender(row.paymentMethod) === scope));
  const sum = (pick: (row: TaxReportOrder) => number) => round(rows.reduce((total, row) => total + pick(row), 0));
  const jurisdictionMap = new Map<string, { jurisdiction: string; taxRate: number; taxableAmount: number; taxCalculated: number; taxCollected: number; taxRefunded: number }>();
  for (const row of rows) {
    const key = `${row.jurisdiction}:${row.taxRate}`;
    const item = jurisdictionMap.get(key) ?? { jurisdiction: row.jurisdiction, taxRate: row.taxRate, taxableAmount: 0, taxCalculated: 0, taxCollected: 0, taxRefunded: 0 };
    item.taxableAmount = round(item.taxableAmount + row.taxableSales); item.taxCalculated = round(item.taxCalculated + row.taxCalculated);
    item.taxCollected = round(item.taxCollected + row.taxCollected); item.taxRefunded = round(item.taxRefunded + row.taxRefunded); jurisdictionMap.set(key, item);
  }
  const taxCalculated = sum(row => row.taxCalculated); const taxCollected = sum(row => row.taxCollected); const taxRefunded = sum(row => row.taxRefunded);
  const reconciliationDifference = round(taxCollected - taxRefunded - (taxCalculated - taxRefunded));
  const tender = (name: string) => sum(row => row.paymentMethod === name ? row.total : 0);
  const tenderSummaries = (["digital", "cash", "other"] as const).filter(kind => scope === "all" || kind === scope).map(kind => {
    const selected = rows.filter(row => taxTender(row.paymentMethod) === kind);
    const tenderSum = (pick: (row: TaxReportOrder) => number) =>
      selected.reduce((total, row) => total + Math.round(pick(row) * 100), 0) / 100;
    const credit = (row: TaxReportOrder) => kind === "other" ? 0 : row.customerCreditApplied;
    const taxCollected = tenderSum(row => row.taxCollected);
    const taxRefunded = tenderSum(row => row.taxRefunded);
    return {
      kind, orders: selected.length,
      salesBeforeTax: tenderSum(row => Math.max(0, (row.merchandiseSubtotal ?? row.grossSales - row.discounts) - credit(row))),
      paymentsRecorded: tenderSum(row => Math.max(0, row.total - credit(row))),
      taxCollected, taxRefunded, taxPayable: round(taxCollected - taxRefunded),
    };
  });
  return {
    tenderScope: scope, tenderSummaries, missingTaxSnapshots: rows.filter(row => row.snapshotMissing).length,
    grossSales: sum(row => row.grossSales), discounts: sum(row => row.discounts), taxableSales: sum(row => row.taxableSales),
    nontaxableSales: sum(row => row.nonTaxableSales), taxableAmount: sum(row => row.taxableSales), salesTaxCalculated: taxCalculated,
    salesTaxCollected: taxCollected, salesTaxRefunded: taxRefunded, netSalesTaxLiability: round(taxCollected - taxRefunded),
    cashSales: tender("cash"), paypalWalletSales: tender("paypal"), paypalCardSales: tender("paypal_card"),
    customerCreditApplied: sum(row => row.customerCreditApplied), splitTenderSales: sum(row => row.paymentMethod.includes("+customer_credit") || row.paymentMethod.startsWith("customer_credit+") ? row.total : 0),
    voids: input.filter(row => row.voided && (scope === "all" || taxTender(row.paymentMethod) === scope)).length, fullRefunds: rows.filter(row => row.refundAmount >= row.total && row.total > 0).length,
    partialRefunds: rows.filter(row => row.refundAmount > 0 && row.refundAmount < row.total).length,
    discrepancy: reconciliationDifference, reconciled: reconciliationDifference === 0,
    jurisdictions: [...jurisdictionMap.values()].sort((a, b) => a.jurisdiction.localeCompare(b.jurisdiction) || a.taxRate - b.taxRate),
    transactions: rows.map(row => ({ orderId: row.id, paymentMethod: row.paymentMethod, total: row.total, taxCalculated: row.taxCalculated, taxCollected: row.taxCollected, taxRefunded: row.taxRefunded })),
  };
}
