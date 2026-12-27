import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useAuth } from "@clerk/react";
import { Area, Bar, BarChart, CartesianGrid, ComposedChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { exportInventoryLocationCsv, renderInventoryLocationReport, type InventoryLocationReport } from "@/lib/inventoryLocationReport";
import { Input } from "@/components/ui/input";

type SalesRow = { date: string; orders: number; revenue: number };
type TaxTenderScope = "all" | "cash" | "digital";
type ReportPeriod = { timeZone: string; range: { from: string; to: string } };
type SalesTaxReport = {
  reporting: ReportPeriod; tenderScope: TaxTenderScope; missingTaxSnapshots: number;
  tenderSummaries: Array<{ kind: "cash" | "digital" | "other"; orders: number; salesBeforeTax: number; paymentsRecorded: number; taxCollected: number; taxRefunded: number; taxPayable: number }>;
  grossSales: number; discounts: number; taxableSales: number; nontaxableSales: number;
  salesTaxCalculated: number; salesTaxCollected: number; salesTaxRefunded: number; netSalesTaxLiability: number;
  discrepancy: number; reconciled: boolean;
  jurisdictions: Array<{ jurisdiction: string; taxRate: number; taxableAmount: number; taxCalculated: number; taxCollected: number; taxRefunded: number }>;
  transactions: Array<{ orderId: number; paymentMethod: string; total: number; taxCalculated: number; taxCollected: number; taxRefunded: number }>;
};

type ReportsSummary = {
  reporting: { timeZone: string; currency: string; range: { from: string; to: string }; comparison: { kind: string; from: string; to: string } };
  totals: { orderCount: number; paidOrderCount: number; grossSales: number; netSales: number; taxesCollected: number; discounts: number; revenue: number; averageOrderValue: number; activeShiftCount: number; discrepancyTotal: number };
  comparison: { grossSales: number; netSales: number; taxesCollected: number; discounts: number; revenue: number; averageOrderValue: number; cashSales: number; delta: { grossSales: number; netSales: number; taxesCollected: number; discounts: number; revenue: number; averageOrderValue: number } };
  salesTrend: SalesRow[];
  salesByCsr: Array<{ id: number | null; name: string; orders: number; revenue: number }>;
  hourOfDay: Array<{ hour: number; label: string; orders: number; revenue: number }>;
  weekdayTrend: Array<{ day: string; orders: number; revenue: number }>;
  paymentTrend: Array<{ method: string; orders: number; revenue: number }>;
  productPerformance: Array<{ name: string; category: string; quantity: number; revenue: number; cost: number; profit: number; costKnown: boolean }>;
  categoryPerformance: Array<{ category: string; quantity: number; revenue: number; cost: number; profit: number; costKnown: boolean }>;
  inventory: Array<{ name: string; onHand: string; available: string; locations: number }>;
  inventoryLocations: Array<{ product: string; location: string; onHand: string; available: string; par: string }>;
  suggestedOrder: Array<{ product: string; location: string; available: string; par: string; reorderPoint: string; transfer: string; orderQuantity: string }>;
  csrOptions: Array<{ id: number; name: string }>;
  workforce: Array<{ shiftId: number; name: string; status: string; revenue: number; orderCount: number; differenceAmount: number; depositAmount: number }>;
  xReport: { asOf: string; activeShiftCount: number; sales: ReportsSummary["totals"]; paymentTypes: Array<{ method: string; orders: number; revenue: number }>; cash: { sales: number; tendered: number; change: number }; resetsCounters: boolean };
  zReport: { range: { from: string; to: string }; sales: ReportsSummary["totals"]; paymentTypes: Array<{ method: string; orders: number; revenue: number }>; cash: { sales: number; tendered: number; change: number; shiftDifference: number; shiftDeposit: number }; resetsCounters: boolean };
  exceptions: Array<{ id: number; occurredAt: string; action: string; resourceType: string; resourceId: string; employee: string }>;
  receipts: Array<{ orderId: number; createdAt: string; total: number; paymentStatus: string; paymentMethod?: string | null }>;
};

const REPORTS = [
  { id: "sales", label: "Sales summary" },
  { id: "pmix", label: "Product mix (PMIX)" },
  { id: "x-report", label: "X-Report · mid-shift" },
  { id: "z-report", label: "Z-Report · end-of-day" },
  { id: "exceptions", label: "Sales exceptions & audit" },
  { id: "sales-tax", label: "Sales & use tax return" },
  { id: "time", label: "Time of day" },
  { id: "inventory", label: "Inventory on hand" },
  { id: "suggested", label: "Suggested order" },
  { id: "payments", label: "Payments" },
  { id: "workforce", label: "Workforce" },
  { id: "receipts", label: "Receipt reprints" },
] as const;
type ReportId = (typeof REPORTS)[number]["id"];
type SalesView = "time" | "product" | "csr";

const tooltipStyle = { background: "#111827", border: "1px solid #374151", borderRadius: 4, fontSize: 12, color: "#e5e7eb" };
const tick = { fill: "#94a3b8", fontSize: 11 };

function money(value: number) {
  return `$${Number(value || 0).toFixed(2)}`;
}
function qty(value: string | number) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: 2 }) : String(value);
}
function peak<T extends { orders: number }>(rows: T[]): T | undefined {
  return rows.reduce<T | undefined>((best, row) => (!best || row.orders > best.orders ? row : best), undefined);
}

function reportPeriodLabel(reporting: ReportPeriod) {
  const { from, to } = reporting.range;
  if (from === "1970-01-01" && to === "9999-12-31") return `All recorded dates · ${reporting.timeZone}`;
  return `${from} to ${to} · ${reporting.timeZone}`;
}

function printLetterReport(sheet: HTMLElement, title: string) {
  const preview = window.open("", "_blank");
  if (!preview) throw new Error("Allow pop-ups to open the report print preview.");
  preview.opener = null;
  preview.document.title = title;
  const styles = preview.document.createElement("style");
  styles.textContent = `
    @page { size: Letter portrait; margin: 0.45in; }
    body { color: #111; background: white; font: 11pt/1.4 Arial, sans-serif; margin: 0; }
    h2, h3, h4 { break-after: avoid; margin: 0.6em 0 0.25em; }
    p { margin: 0.25em 0; }
    table { width: 100%; border-collapse: collapse; margin: 0.6em 0; }
    thead { display: table-header-group; }
    th, td { padding: 4px 6px; text-align: left; vertical-align: top; border-bottom: 1px solid #aaa; overflow-wrap: anywhere; }
    tr { break-inside: avoid; }
    svg { max-width: 100%; }
    .recharts-wrapper { break-inside: avoid; max-width: 100%; }
    .recharts-wrapper text { fill: #222; }
    a { color: #111; }
  `;
  preview.document.head.append(styles);
  const copy = preview.document.importNode(sheet, true);
  copy.querySelectorAll("button, input, select, .recharts-tooltip-wrapper").forEach(node => node.remove());
  preview.document.body.append(copy);
  preview.focus();
  preview.requestAnimationFrame(() => { if (!preview.closed) preview.print(); });
}

export default function AdminReports() {
  const { getToken } = useAuth();
  const [data, setData] = useState<ReportsSummary | null>(null);
  const [salesTax, setSalesTax] = useState<SalesTaxReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [report, setReport] = useState<ReportId>("sales");
  const [salesView, setSalesView] = useState<SalesView>("time");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [csrId, setCsrId] = useState("");
  const [paymentMethod, setPaymentMethod] = useState("all");
  const [product, setProduct] = useState("");
  const [comparison, setComparison] = useState("previous_period");
  const [period, setPeriod] = useState("day");
  const [tenderScope, setTenderScope] = useState<TaxTenderScope>("all");
  const [loadedKey, setLoadedKey] = useState("");
  const requestVersion = useRef(0);
  const [reprintingOrderId, setReprintingOrderId] = useState<number | null>(null);
  const [reprintMessage, setReprintMessage] = useState<string | null>(null);

  const buildQuery = useCallback(() => {
    const params = new URLSearchParams();
    if (dateFrom) params.set("dateFrom", dateFrom);
    if (dateTo) params.set("dateTo", dateTo);
    if (csrId) params.set("csrId", csrId);
    params.set("report", report);
    if (report === "sales-tax") params.set("tenderScope", tenderScope);
    else if (report !== "exceptions" && paymentMethod !== "all") params.set("paymentMethod", paymentMethod);
    if (report !== "exceptions" && product.trim()) params.set("product", product.trim());
    params.set("comparison", comparison);
    if (period !== "custom") params.set("period", period);
    const q = params.toString();
    return q ? `?${q}` : "";
  }, [comparison, csrId, dateFrom, dateTo, paymentMethod, period, product, report, tenderScope]);

  const load = useCallback(async (signal?: AbortSignal) => {
    const version = ++requestVersion.current;
    const query = buildQuery();
    const path = report === "sales-tax" ? "/api/admin/reports/sales-tax" : "/api/admin/reports/summary";
    setLoading(true);
    setError(null);
    try {
      const token = await getToken();
      const res = await fetch(`${path}${query}`, { signal, headers: token ? { Authorization: `Bearer ${token}` } : {} });
      const body = await res.json().catch(() => ({}));
      if (signal?.aborted || version !== requestVersion.current) return;
      if (!res.ok) throw new Error(body.error ?? "Failed to load report");
      if (report === "sales-tax") setSalesTax(body as SalesTaxReport);
      else setData(body as ReportsSummary);
      setLoadedKey(query);
    } catch (error) {
      if (!signal?.aborted && version === requestVersion.current) {
        setError(error instanceof Error ? error.message : "Could not load report");
        setLoadedKey("");
      }
    } finally {
      if (!signal?.aborted && version === requestVersion.current) setLoading(false);
    }
  }, [buildQuery, getToken, report]);

  async function exportCsv() {
    const token = await getToken();
    const path = report === "sales-tax" ? "/api/admin/reports/sales-tax.csv" : "/api/admin/reports/export.csv";
    const res = await fetch(`${path}${buildQuery()}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!res.ok) throw new Error("Failed to export CSV");
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = report === "sales-tax" ? "myorder-sales-use-tax.csv" : "myorder-reports.csv";
    a.click();
    URL.revokeObjectURL(url);
  }

  async function reprintReceipt(orderId: number) {
    setReprintingOrderId(orderId);
    setReprintMessage(null);
    try {
      const token = await getToken();
      const response = await fetch(`/api/print/orders/${orderId}/receipt`, { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {} });
      const payload = await response.json().catch(() => ({})) as { error?: string; status?: string };
      if (!response.ok) throw new Error(payload.error ?? "Receipt reprint could not be queued.");
      setReprintMessage(payload.status === "completed" ? `Receipt #${orderId} printed.` : `Receipt #${orderId} was queued for printing.`);
    } catch (error) {
      setReprintMessage(error instanceof Error ? error.message : "Receipt reprint could not be queued.");
    } finally {
      setReprintingOrderId(null);
    }
  }

  useEffect(() => {
    if (report === "inventory") return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, report]);

  const title = REPORTS.find((item) => item.id === report)?.label ?? "Report";
  const range = data ? reportPeriodLabel(data.reporting) : "";
  const reportReady = !loading && !error && loadedKey === buildQuery();

  function handlePrint() {
    const sheet = document.getElementById("report-sheet");
    if (!sheet || !reportReady) return;
    try { printLetterReport(sheet, title); }
    catch (error) { setReprintMessage(error instanceof Error ? error.message : "Unable to open print preview."); }
  }

  return (
    <div className="space-y-6 max-w-7xl mx-auto">
      <div className="border-b border-border/50 pb-5 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Reports</h1>
          <p className="text-sm text-muted-foreground mt-1">Pick a report, review the chart, then print that report.</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-xs">
            <span className="block text-[10px] uppercase tracking-widest text-muted-foreground mb-1">Report</span>
            <select aria-label="Report" className="h-10 min-w-52 rounded-sm bg-background border border-input px-3 text-sm" value={report} onChange={(event) => setReport(event.target.value as ReportId)}>
              {REPORTS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </label>
          {report === "sales" && (
            <label className="text-xs">
              <span className="block text-[10px] uppercase tracking-widest text-muted-foreground mb-1">Show</span>
              <select aria-label="Sales breakdown" className="h-10 rounded-sm bg-background border border-input px-3 text-sm" value={salesView} onChange={(event) => setSalesView(event.target.value as SalesView)}>
                <option value="time">Time period</option>
                <option value="product">Product</option>
                <option value="csr">CSR</option>
              </select>
            </label>
          )}
          {report !== "inventory" && <>
          <Button onClick={handlePrint} disabled={!reportReady} className="rounded-sm">Print (US Letter)</Button>
          <Button variant="outline" disabled={!reportReady} onClick={() => exportCsv().catch(err => setReprintMessage(err.message))} className="rounded-sm">Export CSV</Button>
          <Button variant="outline" onClick={() => void load()} className="rounded-sm">Refresh</Button>
          </>}
        </div>
      </div>

      {reprintMessage && report !== "receipts" && <p role="status" className="text-sm">{reprintMessage}</p>}
      {report === "inventory" ? <InventoryOnHandReport /> : <>
      <Card className="rounded-sm border-border/50">
        <CardContent className="pt-4 grid grid-cols-1 md:grid-cols-6 gap-3 items-end">
          <div>
            <div className="text-[10px] uppercase tracking-widest text-muted-foreground mb-1">From</div>
            <Input type="date" value={dateFrom} onChange={(e) => { setDateFrom(e.target.value); setPeriod("custom"); }} className="rounded-sm" />
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-widest text-muted-foreground mb-1">Period</div>
            <select aria-label="Reporting period" className="h-9 w-full rounded-sm bg-background border border-input px-3 text-sm" value={period} onChange={(e) => { setPeriod(e.target.value); if (e.target.value !== "custom") { setDateFrom(""); setDateTo(""); } }}>
              <option value="custom">Custom dates</option><option value="day">Today</option><option value="week">This week</option><option value="month">This month</option><option value="quarter">This quarter</option><option value="year">This year</option>
            </select>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-widest text-muted-foreground mb-1">Compare to</div>
            <select aria-label="Comparison period" className="h-9 w-full rounded-sm bg-background border border-input px-3 text-sm" value={comparison} onChange={(e) => setComparison(e.target.value)}>
              <option value="previous_period">Previous equivalent period</option>
              <option value="prior_week">Same period last week</option>
              <option value="prior_day">Previous day</option>
              <option value="prior_year">Same period last year</option>
            </select>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-widest text-muted-foreground mb-1">To</div>
            <Input type="date" value={dateTo} onChange={(e) => { setDateTo(e.target.value); setPeriod("custom"); }} className="rounded-sm" />
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-widest text-muted-foreground mb-1">CSR</div>
            <select aria-label="CSR" className="h-9 w-full rounded-sm bg-background border border-input px-3 text-sm" value={csrId} onChange={(e) => setCsrId(e.target.value)}>
              <option value="">All CSRs</option>
              {(data?.csrOptions ?? []).map((csr) => <option key={csr.id} value={csr.id}>{csr.name}</option>)}
            </select>
          </div>
          {report === "sales-tax" ? <div>
            <label className="block text-xs font-medium" htmlFor="sales-tax-tender">Payment group</label>
            <select id="sales-tax-tender" className="h-9 w-full rounded-sm border border-input bg-background px-3 text-sm"
              value={tenderScope} onChange={event => setTenderScope(event.target.value as TaxTenderScope)}>
              <option value="all">Cash and digital (all tenders)</option>
              <option value="digital">Digital only</option>
              <option value="cash">Cash only</option>
            </select>
          </div> : report !== "exceptions" && <div>
            <div className="text-[10px] uppercase tracking-widest text-muted-foreground mb-1">Payment</div>
            <select aria-label="Payment method" className="h-9 w-full rounded-sm bg-background border border-input px-3 text-sm" value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value)}>
              <option value="all">All methods</option>
              <option value="cash">Cash</option>
              <option value="paypal">PayPal wallet</option>
              <option value="paypal_card">PayPal-processed card</option>
              <option value="customer_credit">Customer Credit</option>
            </select>
          </div>}
          {report !== "exceptions" && <div>
            <div className="text-[10px] uppercase tracking-widest text-muted-foreground mb-1">Product</div>
            <Input value={product} onChange={(e) => setProduct(e.target.value)} placeholder="Name contains" className="rounded-sm" />
          </div>}
          <Button onClick={() => void load()} className="rounded-sm">Apply Filters</Button>
        </CardContent>
      </Card>

      {loading || (!reportReady && !error) ? <div className="text-sm text-muted-foreground animate-pulse">Loading reports...</div> : error ? (
        <div className="text-sm text-destructive">{error}</div>
      ) : report === "sales-tax" && salesTax ? (
        <div id="report-sheet" className="space-y-4">
          <div><h2 className="text-xl font-semibold">Sales &amp; Use Tax Return</h2><p className="text-xs text-muted-foreground">{reportPeriodLabel(salesTax.reporting)} · {salesTax.tenderScope === "all" ? "All tenders" : salesTax.tenderScope === "cash" ? "Cash only" : "Digital only"}.</p></div>
          <SalesTaxReturnReport data={salesTax} />
        </div>
      ) : data && (
        <div id="report-sheet" className="space-y-4">
          <div>
            <h2 className="text-xl font-semibold">{title}{report === "sales" ? ` · ${salesView === "time" ? "time period" : salesView === "product" ? "product" : "CSR"}` : ""}</h2>
            <p className="text-xs text-muted-foreground">{range}.</p>
          </div>
          <ReportView report={report} salesView={salesView} data={data} onReprint={reprintReceipt} reprintingOrderId={reprintingOrderId} reprintMessage={reprintMessage} />
        </div>
      )}
      </>}
    </div>
  );
}

function InventoryOnHandReport() {
  const { getToken } = useAuth();
  const [locations, setLocations] = useState<Array<{ id: number; name: string }> | null>(null);
  const [locationId, setLocationId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const getReport = useCallback(async (location: string, signal?: AbortSignal) => {
    const token = await getToken();
    const query = location ? `?${new URLSearchParams({ locationId: location })}` : "";
    const response = await fetch(`/api/admin/inventory/location-report${query}`, {
      signal, headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) throw new Error("Could not load the on-hand inventory report.");
    return await response.json() as InventoryLocationReport;
  }, [getToken]);

  useEffect(() => {
    const controller = new AbortController();
    void getReport("", controller.signal).then(result => {
      if (!controller.signal.aborted) setLocations(result.locations.map(({ id, name }) => ({ id, name })));
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load locations.");
    });
    return () => controller.abort();
  }, [getReport]);

  async function runReport(action: "print" | "export") {
    const preview = action === "print" ? window.open("", "_blank") : null;
    if (action === "print" && !preview) {
      setError("Allow pop-ups to open the print preview.");
      return;
    }
    if (preview) {
      preview.opener = null;
      preview.document.body.textContent = "Preparing inventory report…";
    }
    setError(null);
    setBusy(true);
    try {
      const report = await getReport(locationId);
      if (preview) {
        if (preview.closed) return;
        preview.document.open();
        preview.document.write(renderInventoryLocationReport(report, !locationId));
        preview.document.close();
        preview.focus();
        preview.print();
      } else {
        const url = URL.createObjectURL(new Blob([exportInventoryLocationCsv(report)], { type: "text/csv;charset=utf-8" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = locationId ? `inventory-location-${locationId}.csv` : "inventory-all-locations.csv";
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (cause) {
      preview?.close();
      setError(cause instanceof Error ? cause.message : "Could not prepare the report.");
    } finally {
      setBusy(false);
    }
  }

  return <section aria-label="Inventory on hand" className="space-y-3 rounded-lg border bg-card p-4">
    <div className="flex flex-wrap items-end gap-3">
      <label className="text-sm">Location
        <select className="mt-1 block h-9 rounded-md border bg-background px-3" value={locationId}
          onChange={event => setLocationId(event.target.value)} disabled={busy || locations === null}>
          <option value="">All locations</option>
          {locations?.map(location => <option key={location.id} value={location.id}>{location.name}</option>)}
        </select>
      </label>
      <Button type="button" disabled={busy || locations === null} onClick={() => void runReport("print")}>Print</Button>
      <Button type="button" variant="outline" disabled={busy || locations === null} onClick={() => void runReport("export")}>Export CSV</Button>
    </div>
    <p className="text-sm text-muted-foreground">{locationId ? "80 mm receipt layout" : "US Letter (8.5 × 11) layout"} · On-hand quantity and PAR</p>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </section>;
}

function Numbers({ items }: { items: Array<[string, string | number]> }) {
  return (
    <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
      {items.map(([label, value]) => (
        <Card key={label} className="rounded-sm border-border/50">
          <CardContent className="pt-4">
            <div className="text-[10px] uppercase tracking-widest text-muted-foreground">{label}</div>
            <div className="text-xl font-bold mt-1">{value}</div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

function ChartBox({ children, height = "h-72" }: { children: ReactNode; height?: string }) {
  return <Card className="rounded-sm border-border/50"><CardContent className={`pt-4 ${height} w-full`}>{children}</CardContent></Card>;
}

function Table({ headers, rows }: { headers: string[]; rows: string[][] }) {
  return (
    <Card className="rounded-sm border-border/50">
      <CardContent className="pt-2 overflow-x-auto">
        {rows.length === 0 ? <div className="text-sm text-muted-foreground py-6">No rows for this report.</div> : (
          <table className="w-full text-sm">
            <thead><tr className="text-left text-[10px] uppercase tracking-widest text-muted-foreground">{headers.map((header) => <th key={header} className="py-2 pr-3 font-medium">{header}</th>)}</tr></thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={`${row[0]}-${index}`} className="border-t border-border/40">
                  {row.map((cell, cellIndex) => <td key={cellIndex} className={`py-2 pr-3 ${cellIndex === 0 ? "font-medium" : "font-mono"}`}>{cell}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </CardContent>
    </Card>
  );
}

function ReportView({ report, salesView, data, onReprint, reprintingOrderId, reprintMessage }: { report: ReportId; salesView: SalesView; data: ReportsSummary; onReprint: (orderId: number) => Promise<void>; reprintingOrderId: number | null; reprintMessage: string | null }) {
  if (report === "sales") return <SalesReport view={salesView} data={data} />;
  if (report === "pmix") return <PmixReport data={data} />;
  if (report === "x-report") return <ShiftReport title="X-Report · running shift totals" note="This is a running snapshot and does not reset any register counters." data={data.xReport} />;
  if (report === "z-report") return <ZReport data={data.zReport} />;
  if (report === "exceptions") return <ExceptionsReport data={data} />;
  if (report === "time") {
    const busyHour = peak(data.hourOfDay);
    const busyDay = peak(data.weekdayTrend);
    return (
      <div className="space-y-4">
        <Numbers items={[["Orders", data.totals.orderCount], ["Paid revenue", money(data.totals.revenue)], ["Busiest hour", busyHour ? `${busyHour.label} · ${busyHour.orders}` : "—"], ["Busiest day", busyDay ? `${busyDay.day} · ${busyDay.orders}` : "—"]]} />
        <ChartBox>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={data.hourOfDay}>
              <CartesianGrid strokeDasharray="3 3" stroke="#334155" />
              <XAxis dataKey="label" tick={tick} interval={1} />
              <YAxis allowDecimals={false} tick={tick} />
              <Tooltip contentStyle={tooltipStyle} />
              <Bar dataKey="orders" fill="#2dd4bf" name="Orders" radius={[3, 3, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </ChartBox>
        <ChartBox height="h-56">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={data.weekdayTrend}>
              <CartesianGrid strokeDasharray="3 3" stroke="#334155" />
              <XAxis dataKey="day" tick={tick} />
              <YAxis allowDecimals={false} tick={tick} />
              <Tooltip contentStyle={tooltipStyle} />
              <Bar dataKey="orders" fill="#fbbf24" name="Orders" radius={[3, 3, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </ChartBox>
      </div>
    );
  }
  if (report === "suggested") {
    const toBuy = data.suggestedOrder.reduce((sum, row) => sum + Number(row.orderQuantity || 0), 0);
    const chart = data.suggestedOrder.slice(0, 12).map((row) => ({ name: `${row.product} · ${row.location}`.slice(0, 32), order: Number(row.orderQuantity) }));
    return (
      <div className="space-y-4">
        <Numbers items={[["Lines to act on", data.suggestedOrder.length], ["Units to buy", qty(toBuy)], ["Can transfer", data.suggestedOrder.filter((row) => row.transfer).length], ["Products tracked", data.inventory.length]]} />
        <ChartBox height="h-96">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={chart} layout="vertical" margin={{ left: 24 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#334155" />
              <XAxis type="number" tick={tick} />
              <YAxis type="category" dataKey="name" width={160} tick={tick} />
              <Tooltip contentStyle={tooltipStyle} />
              <Bar dataKey="order" fill="#fbbf24" name="Order" radius={[0, 3, 3, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </ChartBox>
        <Table headers={["Product", "Location", "Available", "Reorder at", "Transfer", "Buy"]} rows={data.suggestedOrder.map((row) => [row.product, row.location, qty(row.available), qty(row.reorderPoint), row.transfer || "—", qty(row.orderQuantity)])} />
      </div>
    );
  }
  if (report === "payments") {
    return (
      <div className="space-y-4">
        <Numbers items={[["Paid orders", data.totals.paidOrderCount], ["Revenue", money(data.totals.revenue)], ["Average order", money(data.totals.averageOrderValue)], ["Methods", data.paymentTrend.length]]} />
        <ChartBox>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={data.paymentTrend}>
              <CartesianGrid strokeDasharray="3 3" stroke="#334155" />
              <XAxis dataKey="method" tick={tick} />
              <YAxis tick={tick} />
              <Tooltip contentStyle={tooltipStyle} />
              <Bar dataKey="revenue" fill="#2dd4bf" name="Revenue" radius={[3, 3, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </ChartBox>
        <Table headers={["Method", "Orders", "Revenue"]} rows={data.paymentTrend.map((row) => [row.method, String(row.orders), money(row.revenue)])} />
      </div>
    );
  }
  if (report === "workforce") {
    return (
      <div className="space-y-4">
        <Numbers items={[["Shifts", data.workforce.length], ["Active", data.totals.activeShiftCount], ["Shift revenue", money(data.workforce.reduce((sum, row) => sum + row.revenue, 0))], ["Discrepancy", money(data.totals.discrepancyTotal)]]} />
        <ChartBox height="h-96">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={data.workforce.slice(0, 16).map((row) => ({ name: row.name.slice(0, 18), revenue: row.revenue }))} layout="vertical" margin={{ left: 16 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#334155" />
              <XAxis type="number" tick={tick} />
              <YAxis type="category" dataKey="name" width={110} tick={tick} />
              <Tooltip contentStyle={tooltipStyle} />
              <Bar dataKey="revenue" fill="#2dd4bf" name="Revenue" radius={[0, 3, 3, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </ChartBox>
        <Table headers={["Shift", "Status", "Orders", "Revenue", "Deposit", "Difference"]} rows={data.workforce.map((row) => [`#${row.shiftId} ${row.name}`, row.status, String(row.orderCount), money(row.revenue), money(row.depositAmount), money(row.differenceAmount)])} />
      </div>
    );
  }
  return (
    <Card className="rounded-sm border-border/50">
      <CardHeader className="bg-muted/10 border-b border-border/50"><CardTitle className="text-sm uppercase tracking-wider">Receipt reprints</CardTitle></CardHeader>
      <CardContent className="pt-2 divide-y divide-border/40">
        {reprintMessage && <p className="py-3 text-xs text-muted-foreground" role="status">{reprintMessage}</p>}
        {data.receipts.length === 0 ? <div className="text-sm text-muted-foreground py-6">No orders in this filter.</div> : data.receipts.map((receipt) => (
          <div key={receipt.orderId} className="py-3 flex items-center justify-between gap-3">
            <div>
              <div className="text-sm font-medium">Order #{receipt.orderId}</div>
              <div className="text-xs text-muted-foreground">{new Date(receipt.createdAt).toLocaleString()} · {receipt.paymentStatus} · {receipt.paymentMethod ?? "cash"} · {money(receipt.total)}</div>
            </div>
            <Button size="sm" variant="outline" className="rounded-sm" disabled={reprintingOrderId !== null} onClick={() => void onReprint(receipt.orderId)} data-testid={`button-reprint-receipt-${receipt.orderId}`}>{reprintingOrderId === receipt.orderId ? "Queueing…" : "Reprint"}</Button>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function SalesReport({ view, data }: { view: SalesView; data: ReportsSummary }) {
  const topProduct = data.productPerformance[0];
  const topCsr = data.salesByCsr[0];
  return (
    <div className="space-y-4">
      <Numbers items={[
        ["Gross sales", money(data.totals.grossSales)],
        ["Net sales", money(data.totals.netSales)],
        ["Tax collected", money(data.totals.taxesCollected)],
        ["Discounts", money(data.totals.discounts)],
        ["Average order", money(data.totals.averageOrderValue)],
        [view === "csr" ? "Top CSR" : "Top product", view === "csr" ? (topCsr?.name ?? "—") : (topProduct?.name ?? "—")],
      ]} />
      <Table headers={["Comparison", "Gross", "Net", "Tax", "Discount", "Cash", "Average order"]} rows={[[
        `${data.reporting.comparison.from} to ${data.reporting.comparison.to}`,
        money(data.comparison.grossSales), money(data.comparison.netSales), money(data.comparison.taxesCollected), money(data.comparison.discounts), money(data.comparison.cashSales), money(data.comparison.averageOrderValue),
      ], ["Difference", money(data.comparison.delta.grossSales), money(data.comparison.delta.netSales), money(data.comparison.delta.taxesCollected), money(data.comparison.delta.discounts), "—", money(data.comparison.delta.averageOrderValue)]]} />
      {view === "time" && (
        <>
          <ChartBox>
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={data.salesTrend}>
                <CartesianGrid strokeDasharray="3 3" stroke="#334155" />
                <XAxis dataKey="date" tick={tick} />
                <YAxis yAxisId="orders" allowDecimals={false} tick={tick} />
                <YAxis yAxisId="revenue" orientation="right" tick={tick} />
                <Tooltip contentStyle={tooltipStyle} />
                <Bar yAxisId="orders" dataKey="orders" fill="#2dd4bf" name="Orders" radius={[3, 3, 0, 0]} />
                <Area yAxisId="revenue" dataKey="revenue" stroke="#fbbf24" fill="#fbbf24" fillOpacity={0.25} name="Revenue" />
              </ComposedChart>
            </ResponsiveContainer>
          </ChartBox>
          <Table headers={["Date", "Orders", "Revenue"]} rows={data.salesTrend.map((row) => [row.date, String(row.orders), money(row.revenue)])} />
        </>
      )}
      {view === "product" && (
        <>
          <ChartBox height="h-96">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data.productPerformance.slice(0, 12).map((row) => ({ name: row.name.slice(0, 28), revenue: row.revenue }))} layout="vertical" margin={{ left: 24 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#334155" />
                <XAxis type="number" tick={tick} />
                <YAxis type="category" dataKey="name" width={150} tick={tick} />
                <Tooltip contentStyle={tooltipStyle} />
                <Bar dataKey="revenue" fill="#2dd4bf" name="Revenue" radius={[0, 3, 3, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </ChartBox>
          <Table headers={["Product", "Sold", "Revenue"]} rows={data.productPerformance.map((row) => [row.name, qty(row.quantity), money(row.revenue)])} />
        </>
      )}
      {view === "csr" && (
        <>
          <ChartBox height="h-80">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data.salesByCsr.slice(0, 12).map((row) => ({ name: row.name.slice(0, 22), revenue: row.revenue, orders: row.orders }))}>
                <CartesianGrid strokeDasharray="3 3" stroke="#334155" />
                <XAxis dataKey="name" tick={tick} />
                <YAxis tick={tick} />
                <Tooltip contentStyle={tooltipStyle} />
                <Bar dataKey="revenue" fill="#fbbf24" name="Revenue" radius={[3, 3, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </ChartBox>
          <Table headers={["CSR", "Orders", "Revenue"]} rows={data.salesByCsr.map((row) => [row.name, String(row.orders), money(row.revenue)])} />
        </>
      )}
    </div>
  );
}

function PmixReport({ data }: { data: ReportsSummary }) {
  const costMissing = data.productPerformance.filter((row) => !row.costKnown).length;
  return <div className="space-y-4">
    <Numbers items={[["Products", data.productPerformance.length], ["Units sold", qty(data.productPerformance.reduce((sum, row) => sum + row.quantity, 0))], ["Revenue", money(data.productPerformance.reduce((sum, row) => sum + row.revenue, 0))], ["Missing costs", costMissing]]} />
    <p className="text-sm text-muted-foreground">PMIX makes high-cost ring-ins visible. Cost and profit use the current catalog cost basis; rows without a recorded cost are marked unavailable rather than estimated.</p>
    <Table headers={["Product", "Category", "Units", "Revenue", "Cost", "Profit"]} rows={data.productPerformance.map((row) => [row.name, row.category, qty(row.quantity), money(row.revenue), row.costKnown ? money(row.cost) : "Not recorded", row.costKnown ? money(row.profit) : "—"])} />
    <Table headers={["Category", "Units", "Revenue", "Cost", "Profit"]} rows={data.categoryPerformance.map((row) => [row.category, qty(row.quantity), money(row.revenue), row.costKnown ? money(row.cost) : "Not recorded", row.costKnown ? money(row.profit) : "—"])} />
  </div>;
}

type ShiftSnapshot = { asOf: string; activeShiftCount: number; sales: { paidOrderCount: number; revenue: number; taxesCollected: number; averageOrderValue: number }; paymentTypes: Array<{ method: string; orders: number; revenue: number }>; cash: { sales: number; tendered: number; change: number }; resetsCounters: boolean };
function ShiftReport({ title, note, data }: { title: string; note: string; data: ShiftSnapshot }) {
  return <div className="space-y-4"><p className="text-sm text-muted-foreground">{note} As of {new Date(data.asOf).toLocaleString()}.</p><Numbers items={[["Active shifts", data.activeShiftCount], ["Paid orders", data.sales.paidOrderCount], ["Sales", money(data.sales.revenue)], ["Tax", money(data.sales.taxesCollected)], ["Cash sales", money(data.cash.sales)], ["Change", money(data.cash.change)]]} /><Table headers={["Tender", "Orders", "Sales"]} rows={data.paymentTypes.map((row) => [row.method, String(row.orders), money(row.revenue)])} /><p className="text-xs text-muted-foreground">{title} is report-only; it never resets a drawer or counter.</p></div>;
}

function ZReport({ data }: { data: ReportsSummary["zReport"] }) {
  return <div className="space-y-4"><p className="text-sm text-muted-foreground">End-of-day reconciliation for {data.range.from} to {data.range.to}. This report does not reset any counters.</p><Numbers items={[["Paid orders", data.sales.paidOrderCount], ["Sales", money(data.sales.revenue)], ["Cash sales", money(data.cash.sales)], ["Deposits", money(data.cash.shiftDeposit)], ["Drawer difference", money(data.cash.shiftDifference)], ["Change", money(data.cash.change)]]} /><Table headers={["Tender", "Orders", "Sales"]} rows={data.paymentTypes.map((row) => [row.method, String(row.orders), money(row.revenue)])} /></div>;
}

function ExceptionsReport({ data }: { data: ReportsSummary }) {
  return <div className="space-y-4"><Numbers items={[["Exceptions", data.exceptions.length], ["Voids / refunds / comps / discounts", data.exceptions.length], ["Range", `${data.reporting.range.from} → ${data.reporting.range.to}`], ["Timezone", data.reporting.timeZone]]} /><Table headers={["When", "Action", "Record", "Employee"]} rows={data.exceptions.map((row) => [new Date(row.occurredAt).toLocaleString(), row.action, `${row.resourceType} ${row.resourceId}`, row.employee])} /></div>;
}

function SalesTaxReturnReport({ data }: { data: SalesTaxReport }) {
  return <div className="space-y-4">
    <h3 className="text-lg font-semibold">Sales and tax by payment group</h3>
    <Table headers={["Payment", "Orders", "Sales before tax", "Total paid", "Tax collected", "Tax refunded", "Tax payable"]}
      rows={data.tenderSummaries.map(row => [
        row.kind === "digital" ? "Digital" : row.kind === "cash" ? "Cash" : "Other / store credit",
        qty(row.orders), money(row.salesBeforeTax), money(row.paymentsRecorded),
        money(row.taxCollected), money(row.taxRefunded), money(row.taxPayable),
      ])} />
    <p className="text-sm text-muted-foreground">Sales are grouped by order date in the time zone shown. Cash and digital amounts exclude store credit used on split orders. Tax payable reflects recorded tax less refunds linked to the selected sales.</p>
    {data.missingTaxSnapshots > 0 && <p role="status" className="text-sm text-amber-700">
      {data.missingTaxSnapshots} orders lack a detailed tax snapshot. These totals use the tax recorded on those orders. Review them before filing.
    </p>}
    <Numbers items={[["Tax collected", money(data.salesTaxCollected)], ["Refund adjustments", money(data.salesTaxRefunded)], ["Sales tax payable", money(data.netSalesTaxLiability)], ["Reconciled", data.reconciled ? "Yes" : `No · ${money(data.discrepancy)}`]]} />
    {data.tenderScope === "all" && <Card className="rounded-sm border-border/50"><CardHeader><CardTitle className="text-sm">CDTFA-401-EZ working paper</CardTitle></CardHeader><CardContent className="space-y-2 text-sm"><p className="text-muted-foreground">Prepared from recorded sales-tax snapshots. Review eligibility, seller account details, use-tax purchases, exemptions, and local schedules with the official return before filing.</p><Table headers={["401-EZ line", "Description", "Amount / status"]} rows={[
      ["1", "Total gross sales", money(data.grossSales)],
      ["2", "Purchases subject to use tax", "Not recorded in sales ledger — complete from purchase records"],
      ["3", "Total sales and use-tax base", `${money(data.grossSales)} plus any line 2 amount`],
      ["4–10", "Deductions / exemptions", `Discounts ${money(data.discounts)}; nontaxable sales ${money(data.nontaxableSales)} — classify per return instructions`],
      ["Tax payable", "Recorded tax collected less refunds", money(data.netSalesTaxLiability)],
    ]} /><a className="text-sm underline" href="https://cdtfa.ca.gov/formspubs/cdtfa401ez.pdf" target="_blank" rel="noreferrer">Open the current CDTFA-401-EZ form</a></CardContent></Card>}
    <Card className="rounded-sm border-border/50"><CardHeader><CardTitle className="text-sm">Quarterly tax reserve</CardTitle></CardHeader><CardContent className="text-sm text-muted-foreground">Sales Tax Payable is the amount to reconcile before any reserve transfer. This application does not initiate, schedule, or confirm a PayPal savings transfer. Record a verified external transfer separately after accounting review.</CardContent></Card>
    <Table headers={["Jurisdiction", "Rate", "Taxable sales", "Tax collected", "Refunded", "Payable"]} rows={data.jurisdictions.map((row) => [row.jurisdiction, `${(row.taxRate * 100).toFixed(3)}%`, money(row.taxableAmount), money(row.taxCollected), money(row.taxRefunded), money(row.taxCollected - row.taxRefunded)])} />
    <Table headers={["Order", "Tender", "Sale", "Tax calculated", "Tax collected", "Tax refunded"]} rows={data.transactions.map((row) => [`#${row.orderId}`, row.paymentMethod, money(row.total), money(row.taxCalculated), money(row.taxCollected), money(row.taxRefunded)])} />
  </div>;
}
