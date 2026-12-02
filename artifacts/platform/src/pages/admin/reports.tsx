import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useAuth } from "@clerk/react";
import { Area, Bar, BarChart, CartesianGrid, ComposedChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { exportInventoryLocationCsv, renderInventoryLocationReport, type InventoryLocationReport } from "@/lib/inventoryLocationReport";
import { Input } from "@/components/ui/input";

type SalesRow = { date: string; orders: number; revenue: number };

type ReportsSummary = {
  totals: { orderCount: number; paidOrderCount: number; revenue: number; averageOrderValue: number; activeShiftCount: number; discrepancyTotal: number };
  salesTrend: SalesRow[];
  salesByCsr: Array<{ id: number | null; name: string; orders: number; revenue: number }>;
  hourOfDay: Array<{ hour: number; label: string; orders: number; revenue: number }>;
  weekdayTrend: Array<{ day: string; orders: number; revenue: number }>;
  paymentTrend: Array<{ method: string; orders: number; revenue: number }>;
  productPerformance: Array<{ name: string; quantity: number; revenue: number }>;
  inventory: Array<{ name: string; onHand: string; available: string; locations: number }>;
  inventoryLocations: Array<{ product: string; location: string; onHand: string; available: string; par: string }>;
  suggestedOrder: Array<{ product: string; location: string; available: string; par: string; reorderPoint: string; transfer: string; orderQuantity: string }>;
  csrOptions: Array<{ id: number; name: string }>;
  workforce: Array<{ shiftId: number; name: string; status: string; revenue: number; orderCount: number; differenceAmount: number; depositAmount: number }>;
  receipts: Array<{ orderId: number; createdAt: string; total: number; paymentStatus: string; paymentMethod?: string | null }>;
};

const REPORTS = [
  { id: "sales", label: "Sales trends" },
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

export default function AdminReports() {
  const { getToken } = useAuth();
  const [data, setData] = useState<ReportsSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [report, setReport] = useState<ReportId>("sales");
  const [salesView, setSalesView] = useState<SalesView>("time");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [csrId, setCsrId] = useState("");
  const [paymentMethod, setPaymentMethod] = useState("all");
  const [product, setProduct] = useState("");
  const [reprintingOrderId, setReprintingOrderId] = useState<number | null>(null);
  const [reprintMessage, setReprintMessage] = useState<string | null>(null);

  const buildQuery = useCallback(() => {
    const params = new URLSearchParams();
    if (dateFrom) params.set("dateFrom", dateFrom);
    if (dateTo) params.set("dateTo", dateTo);
    if (csrId) params.set("csrId", csrId);
    if (paymentMethod !== "all") params.set("paymentMethod", paymentMethod);
    if (product.trim()) params.set("product", product.trim());
    const q = params.toString();
    return q ? `?${q}` : "";
  }, [csrId, dateFrom, dateTo, paymentMethod, product]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const token = await getToken();
    const res = await fetch(`/api/admin/reports/summary${buildQuery()}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? "Failed to load reports");
    setData(body);
    setLoading(false);
  }, [buildQuery, getToken]);

  async function exportCsv() {
    const token = await getToken();
    const res = await fetch(`/api/admin/reports/export.csv${buildQuery()}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!res.ok) throw new Error("Failed to export CSV");
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "myorder-reports.csv";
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

  useEffect(() => { if (report !== "inventory") load().catch(err => { setError(err.message); setLoading(false); }); }, [load, report]);

  const title = REPORTS.find((item) => item.id === report)?.label ?? "Report";
  const range = [dateFrom, dateTo].filter(Boolean).join(" to ") || "Latest orders";

  return (
    <div className="space-y-6 max-w-7xl mx-auto">
      <style>{`@media print {
        body * { visibility: hidden; }
        #report-sheet, #report-sheet * { visibility: visible; color: #111 !important; }
        #report-sheet { position: absolute; left: 0; top: 0; width: 100%; background: white !important; }
        #report-sheet svg * { color: inherit !important; }
      }`}</style>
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
          <Button onClick={() => window.print()} className="rounded-sm">Print</Button>
          <Button variant="outline" onClick={() => exportCsv().catch(err => setError(err.message))} className="rounded-sm">Export CSV</Button>
          <Button variant="outline" onClick={() => load().catch(err => setError(err.message))} className="rounded-sm">Refresh</Button>
          </>}
        </div>
      </div>

      {report === "inventory" ? <InventoryOnHandReport /> : <>
      <Card className="rounded-sm border-border/50">
        <CardContent className="pt-4 grid grid-cols-1 md:grid-cols-6 gap-3 items-end">
          <div>
            <div className="text-[10px] uppercase tracking-widest text-muted-foreground mb-1">From</div>
            <Input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="rounded-sm" />
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-widest text-muted-foreground mb-1">To</div>
            <Input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="rounded-sm" />
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-widest text-muted-foreground mb-1">CSR</div>
            <select aria-label="CSR" className="h-9 w-full rounded-sm bg-background border border-input px-3 text-sm" value={csrId} onChange={(e) => setCsrId(e.target.value)}>
              <option value="">All CSRs</option>
              {(data?.csrOptions ?? []).map((csr) => <option key={csr.id} value={csr.id}>{csr.name}</option>)}
            </select>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-widest text-muted-foreground mb-1">Payment</div>
            <select aria-label="Payment method" className="h-9 w-full rounded-sm bg-background border border-input px-3 text-sm" value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value)}>
              <option value="all">All methods</option>
              <option value="cash">Cash</option>
              <option value="paypal">PayPal wallet</option>
              <option value="paypal_card">PayPal-processed card</option>
              <option value="customer_credit">Customer Credit</option>
            </select>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-widest text-muted-foreground mb-1">Product</div>
            <Input value={product} onChange={(e) => setProduct(e.target.value)} placeholder="Name contains" className="rounded-sm" />
          </div>
          <Button onClick={() => load().catch(err => setError(err.message))} className="rounded-sm">Apply Filters</Button>
        </CardContent>
      </Card>

      {loading ? <div className="text-sm text-muted-foreground animate-pulse">Loading reports...</div> : error ? (
        <div className="text-sm text-destructive">{error}</div>
      ) : data && (
        <div id="report-sheet" className="space-y-4">
          <div>
            <h2 className="text-xl font-semibold">{title}{report === "sales" ? ` · ${salesView === "time" ? "time period" : salesView === "product" ? "product" : "CSR"}` : ""}</h2>
            <p className="text-xs text-muted-foreground">{range}. Sales times are Pacific. Inventory and suggested order use current stock. Sales use the latest 500 orders.</p>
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
        ["Orders", data.totals.orderCount],
        ["Revenue", money(data.totals.revenue)],
        ["Average order", money(data.totals.averageOrderValue)],
        [view === "csr" ? "Top CSR" : "Top product", view === "csr" ? (topCsr?.name ?? "—") : (topProduct?.name ?? "—")],
      ]} />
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
