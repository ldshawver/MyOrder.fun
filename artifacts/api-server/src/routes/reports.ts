import { Router, type IRouter } from "express";
import { and, desc, eq, gte, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import { auditLogsTable, catalogItemsTable, cashLedgerEntriesTable, db, labTechShiftsTable, orderItemsTable, ordersTable, orderTaxSnapshotsTable, paymentAttemptsTable, tenantSettingsTable, usersTable } from "@workspace/db";
import { requireAuth, loadDbUser, requireDbUser, requireApproved, requireRole } from "../lib/auth";
import { requireTenantContext } from "../lib/tenantContext";
import { buildSalesTaxReportFromRows, cashTaxMethods, digitalTaxMethods, type TaxTenderScope } from "../lib/salesTaxReport";
import {
  emptyHours,
  emptyWeekdays,
  hourInBusinessZone,
  inventoryRollup,
  suggestedOrderLines,
  weekdayInBusinessZone,
  type StockLocationRow,
} from "../lib/reportSeries";

const router: IRouter = Router();
const authChain = [requireAuth, loadDbUser, requireDbUser, requireApproved, requireRole("global_admin", "admin"), requireTenantContext] as const;
const REPORT_MAX_ROWS = 10_000;

class ReportTooLargeError extends Error {
  status = 413;
  constructor(resource: string) {
    super(`${resource} exceeds the ${REPORT_MAX_ROWS.toLocaleString()}-row report limit. Narrow the report filters and try again.`);
    this.name = "ReportTooLargeError";
  }
}

function requireCompleteReportRows<T>(rows: T[], resource: string): T[] {
  if (rows.length > REPORT_MAX_ROWS) throw new ReportTooLargeError(resource);
  return rows;
}

function money(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

type ComparisonKind = "previous_period" | "prior_week" | "prior_day" | "prior_year";
type PeriodPreset = "day" | "week" | "month" | "quarter" | "year";

type ReportFilters = {
  dateFrom?: string;
  dateTo?: string;
  csrId?: number;
  paymentMethod?: string;
  product?: string;
  comparison: ComparisonKind;
  period?: PeriodPreset;
};

function parseFilters(query: Record<string, unknown>): ReportFilters {
  const filters: ReportFilters = { comparison: "previous_period" };
  const parseDate = (value: unknown, name: string) => {
    if (typeof value !== "string" || !value) return undefined;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw Object.assign(new Error(`${name} must be a calendar date in YYYY-MM-DD format.`), { status: 400 });
    const [year, month, day] = value.split("-").map(Number);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) throw Object.assign(new Error(`${name} must be a valid calendar date.`), { status: 400 });
    return value;
  };
  filters.dateFrom = parseDate(query.dateFrom, "dateFrom");
  filters.dateTo = parseDate(query.dateTo, "dateTo");
  if (typeof query.csrId === "string" && query.csrId) {
    const n = Number(query.csrId);
    if (Number.isInteger(n) && n > 0) filters.csrId = n;
  }
  if (typeof query.paymentMethod === "string" && query.paymentMethod && query.paymentMethod !== "all") {
    filters.paymentMethod = query.paymentMethod;
  }
  if (typeof query.product === "string" && query.product.trim()) {
    filters.product = query.product.trim().toLowerCase();
  }
  if (query.comparison === "previous_period" || query.comparison === "prior_week" || query.comparison === "prior_day" || query.comparison === "prior_year") filters.comparison = query.comparison;
  if (query.period === "day" || query.period === "week" || query.period === "month" || query.period === "quarter" || query.period === "year") filters.period = query.period;
  return filters;
}

function localDateKey(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
    const value = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
    return `${value("year")}-${value("month")}-${value("day")}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function addCalendarDays(value: string, days: number): string {
  const result = new Date(`${value}T00:00:00.000Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}

function addCalendarYears(value: string, years: number): string {
  const result = new Date(`${value}T00:00:00.000Z`);
  result.setUTCFullYear(result.getUTCFullYear() + years);
  return result.toISOString().slice(0, 10);
}

function localMidnightUtc(value: string, timeZone: string): Date {
  const [year, month, day] = value.split("-").map(Number);
  const target = Date.UTC(year, month - 1, day, 0, 0, 0);
  let guess = target;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(guess));
    const part = (type: string) => Number(parts.find((item) => item.type === type)?.value ?? 0);
    const actual = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
    const adjustment = target - actual;
    if (adjustment === 0) return new Date(guess);
    guess += adjustment;
  }
  return new Date(guess);
}

function reportRange(filters: ReportFilters, timeZone: string) {
  const today = localDateKey(new Date(), timeZone);
  if (!filters.dateFrom && !filters.dateTo && filters.period) {
    const calendar = new Date(`${today}T00:00:00.000Z`);
    let from = today;
    let to = today;
    if (filters.period === "week") { from = addCalendarDays(today, -calendar.getUTCDay()); to = addCalendarDays(from, 6); }
    if (filters.period === "month") { from = `${today.slice(0, 7)}-01`; to = addCalendarDays(`${today.slice(0, 7)}-01`, new Date(Date.UTC(calendar.getUTCFullYear(), calendar.getUTCMonth() + 1, 0)).getUTCDate() - 1); }
    if (filters.period === "quarter") {
      const month = calendar.getUTCMonth(); const quarterMonth = Math.floor(month / 3) * 3;
      from = `${calendar.getUTCFullYear()}-${String(quarterMonth + 1).padStart(2, "0")}-01`;
      to = addCalendarDays(`${calendar.getUTCFullYear()}-${String(quarterMonth + 3).padStart(2, "0")}-01`, new Date(Date.UTC(calendar.getUTCFullYear(), quarterMonth + 3, 0)).getUTCDate() - 1);
    }
    if (filters.period === "year") { from = `${calendar.getUTCFullYear()}-01-01`; to = `${calendar.getUTCFullYear()}-12-31`; }
    filters = { ...filters, dateFrom: from, dateTo: to };
  }
  // Retain the established all-history report when callers have not selected
  // dates. The UI supplies a concrete period for comparison reporting.
  const hasExplicitRange = Boolean(filters.dateFrom || filters.dateTo);
  const from = filters.dateFrom ?? (hasExplicitRange ? today : "1970-01-01");
  const to = filters.dateTo ?? (hasExplicitRange ? from : "9999-12-31");
  if (from > to) throw Object.assign(new Error("Report start date must be on or before the end date."), { status: 400 });
  if (!hasExplicitRange) return { from, to, comparisonFrom: "1970-01-01", comparisonTo: "1969-12-31", days: 0 };
  const start = new Date(`${from}T00:00:00.000Z`).getTime();
  const end = new Date(`${to}T00:00:00.000Z`).getTime();
  const days = Math.floor((end - start) / 86_400_000) + 1;
  let comparisonFrom: string;
  let comparisonTo: string;
  if (filters.comparison === "prior_week") {
    comparisonFrom = addCalendarDays(from, -7); comparisonTo = addCalendarDays(to, -7);
  } else if (filters.comparison === "prior_day") {
    comparisonFrom = addCalendarDays(from, -1); comparisonTo = addCalendarDays(to, -1);
  } else if (filters.comparison === "prior_year") {
    comparisonFrom = addCalendarYears(from, -1); comparisonTo = addCalendarYears(to, -1);
  } else {
    comparisonFrom = addCalendarDays(from, -days); comparisonTo = addCalendarDays(from, -1);
  }
  return { from, to, comparisonFrom, comparisonTo, days };
}

type DateRange = { from: string; to: string };

function dateConditions(column: typeof ordersTable.createdAt | typeof auditLogsTable.createdAt | typeof labTechShiftsTable.clockedInAt | typeof cashLedgerEntriesTable.createdAt, range: DateRange, timeZone: string) {
  if (range.from > range.to) return sql`false`;
  if (range.from === "1970-01-01" && range.to === "9999-12-31") return undefined;
  return and(
    range.from === "1970-01-01" ? undefined : gte(column, localMidnightUtc(range.from, timeZone)),
    range.to === "9999-12-31" ? undefined : lt(column, localMidnightUtc(addCalendarDays(range.to, 1), timeZone)),
  );
}

async function loadReportSettings(tenantId: number) {
  const [settings] = await db.select({ timezone: tenantSettingsTable.timezone, currency: tenantSettingsTable.defaultCurrency })
    .from(tenantSettingsTable).where(eq(tenantSettingsTable.tenantId, tenantId)).limit(1);
  return { timeZone: settings?.timezone || "America/Los_Angeles", currency: settings?.currency || "USD" };
}

async function loadSalesExceptions(tenantId: number, range: DateRange, timeZone: string, csrId?: number) {
  return requireCompleteReportRows(await db.select({
    id: auditLogsTable.id, createdAt: auditLogsTable.createdAt, action: auditLogsTable.action,
    resourceType: auditLogsTable.resourceType, resourceId: auditLogsTable.resourceId, actorId: auditLogsTable.actorId,
  }).from(auditLogsTable).where(and(
    eq(auditLogsTable.tenantId, tenantId), dateConditions(auditLogsTable.createdAt, range, timeZone),
    sql`${auditLogsTable.action} ~* '(void|refund|comp|discount)'`,
    csrId ? eq(auditLogsTable.actorId, csrId) : undefined,
  )).orderBy(desc(auditLogsTable.createdAt), desc(auditLogsTable.id)).limit(REPORT_MAX_ROWS + 1), "Sales exceptions in the selected period");
}

type ReportOrder = Pick<typeof ordersTable.$inferSelect, "id" | "tenantId" | "createdAt" | "assignedCsrUserId" | "paymentMethod" | "paymentStatus" | "total" | "subtotal" | "grossSubtotal" | "discountTotal" | "tax">;
type ReportItem = { orderId: number; catalogItemId: number; catalogItemName: string; quantity: number; totalPrice: unknown; createdAt: Date };

function paymentReportLabel(order: ReportOrder, fundingSource: string | null | undefined): string {
  const method = order.paymentMethod ?? "cash";
  if (!method.includes("paypal")) return method === "customer_credit" ? "Customer credit" : method === "cash" ? "Cash" : method;
  switch (fundingSource) {
    case "paypal": return "PayPal";
    case "venmo": return "Venmo";
    case "apple_pay": return "Apple Pay";
    case "google_pay": return "Google Pay";
    case "credit": return "Credit card";
    case "debit": return "Debit card";
    default: return "Unspecified digital";
  }
}

function filterOrders<T extends ReportOrder>(orders: T[], filters: ReportFilters, range: { from: string; to: string }, timeZone: string): T[] {
  return orders.filter((order) => {
    const createdAt = localDateKey(new Date(order.createdAt), timeZone);
    if (createdAt < range.from || createdAt > range.to) return false;
    if (filters.csrId && order.assignedCsrUserId !== filters.csrId) return false;
    if (filters.paymentMethod && (order.paymentMethod ?? "cash") !== filters.paymentMethod) return false;
    return true;
  });
}

function filterOrdersByProduct<T extends ReportOrder>(orders: T[], items: ReportItem[], product: string | undefined): T[] {
  if (!product) return orders;
  const matchingOrderIds = new Set(items.filter((item) => item.catalogItemName.toLowerCase().includes(product)).map((item) => item.orderId));
  return orders.filter((order) => matchingOrderIds.has(order.id));
}

function salesTotals(orders: ReportOrder[]) {
  const paid = orders.filter((order) => order.paymentStatus === "paid");
  const netSales = paid.reduce((sum, order) => sum + money(order.subtotal), 0);
  const grossSales = paid.reduce((sum, order) => sum + money(order.grossSubtotal ?? order.subtotal), 0);
  const taxesCollected = paid.reduce((sum, order) => sum + money(order.tax), 0);
  const discounts = paid.reduce((sum, order) => sum + money(order.discountTotal), 0);
  const revenue = paid.reduce((sum, order) => sum + money(order.total), 0);
  return { orderCount: orders.length, paidOrderCount: paid.length, grossSales, netSales, taxesCollected, discounts, revenue, averageOrderValue: paid.length ? revenue / paid.length : 0 };
}

export function csvEscape(value: unknown): string {
  const raw = String(value ?? "");
  // Spreadsheet applications evaluate these prefixes as formulas. Preserve
  // the literal value in exports without mutating report data.
  const s = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function resultRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return ((result as { rows?: T[] } | undefined)?.rows ?? []);
}

function asBool(value: unknown): boolean {
  return value === true || value === "t" || value === "true";
}

function personName(user: { firstName?: string | null; lastName?: string | null } | undefined, id: number): string {
  const name = [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim();
  return name || `CSR #${id}`;
}

async function loadStockRows(tenantId: number): Promise<StockLocationRow[]> {
  const probe = resultRows<{ present: string | null }>(await db.execute(sql`SELECT to_regclass('public.inventory_balances') AS present`));
  if (!probe[0]?.present) return [];
  const rows = requireCompleteReportRows(resultRows<Record<string, unknown>>(await db.execute(sql`
    SELECT DISTINCT ON (ii.id, il.id)
      ii.id AS "inventoryItemId",
      cp.name AS "productName",
      co.label AS "optionLabel",
      il.id AS "locationId",
      il.name AS "locationName",
      COALESCE(b.quantity_on_hand, 0)::text AS "onHand",
      GREATEST(0, COALESCE(b.quantity_on_hand, 0) - COALESCE((
        SELECT SUM(r.quantity) FROM inventory_reservations r
        JOIN orders o ON o.id = r.order_id AND o.tenant_id = ii.tenant_id
        WHERE r.catalog_item_id = ii.catalog_item_id AND r.location_id = il.id AND r.status = 'reserved'
          AND (r.expires_at > now() OR EXISTS (
            SELECT 1 FROM payment_attempts pa
            WHERE pa.tenant_id = ii.tenant_id AND pa.order_id = r.order_id
              AND pa.state IN ('creating','created','approved','capturing','reconciliation_required')
          ))
      ), 0))::text AS available,
      COALESCE(p.par, 0)::text AS par,
      COALESCE(p.reorder_point, 0)::text AS "reorderPoint",
      COALESCE(p.preferred_reorder_quantity, 0)::text AS "preferredReorderQuantity",
      COALESCE(p.moq, 0)::text AS moq,
      il.is_active AS eligible
    FROM inventory_items ii
    JOIN catalogue_options co ON co.tenant_id = ii.tenant_id AND co.inventory_item_id = ii.id AND co.active = true
    JOIN catalogue_products cp ON cp.tenant_id = co.tenant_id AND cp.id = co.product_id AND cp.active = true
    JOIN catalog_items ci ON ci.tenant_id = co.tenant_id AND ci.id = co.catalog_item_id
    JOIN inventory_locations il ON il.tenant_id = ii.tenant_id
    LEFT JOIN inventory_balances b ON b.tenant_id = ii.tenant_id AND b.location_id = il.id
      AND b.product_id = ii.catalog_item_id AND b.inventory_kind = 'sellable_catalog'
      AND b.is_sellable = true AND b.quarantined_at IS NULL
    LEFT JOIN inventory_reorder_policies p ON p.tenant_id = ii.tenant_id AND p.location_id = il.id AND p.inventory_item_id = ii.id
    WHERE ii.tenant_id = ${tenantId}
      AND COALESCE(ci.is_woo_managed, false) = false
      AND COALESCE(ci.is_local_alavont, true) = true
      AND COALESCE(ci.metadata->>'safeOnlyDuplicate', 'false') <> 'true'
      AND COALESCE((ci.metadata->>'archived')::boolean, false) = false
    ORDER BY ii.id, il.id, co.id
    LIMIT ${REPORT_MAX_ROWS + 1}
  `)), "Inventory report rows");
  return rows.map((row): StockLocationRow => ({
    inventoryItemId: Number(row.inventoryItemId),
    productName: String(row.productName ?? "Item"),
    optionLabel: String(row.optionLabel ?? "Standard"),
    locationId: Number(row.locationId),
    locationName: String(row.locationName ?? "Location"),
    onHand: String(row.onHand ?? "0"),
    available: String(row.available ?? "0"),
    par: String(row.par ?? "0"),
    reorderPoint: String(row.reorderPoint ?? "0"),
    preferredReorderQuantity: String(row.preferredReorderQuantity ?? "0"),
    moq: String(row.moq ?? "0"),
    eligible: asBool(row.eligible),
  }));
}

async function buildReport(tenantId: number, query: Record<string, unknown>) {
  const filters = parseFilters(query);
  const { timeZone, currency } = await loadReportSettings(tenantId);
  const range = reportRange(filters, timeZone);
  const comparisonRange = { from: range.comparisonFrom, to: range.comparisonTo };
  const windowFor = (column: Parameters<typeof dateConditions>[0]): SQL | undefined => {
    const selected = dateConditions(column, range, timeZone);
    return selected ? or(selected, dateConditions(column, comparisonRange, timeZone)) : undefined;
  };
  const needsCatalog = !query.report || query.report === "sales" || query.report === "pmix";
  const [orders, shifts, catalog, audits, cashEntries] = await Promise.all([
    db.select({ id: ordersTable.id, tenantId: ordersTable.tenantId, createdAt: ordersTable.createdAt, assignedCsrUserId: ordersTable.assignedCsrUserId, paymentMethod: ordersTable.paymentMethod, paymentStatus: ordersTable.paymentStatus, total: ordersTable.total, subtotal: ordersTable.subtotal, grossSubtotal: ordersTable.grossSubtotal, discountTotal: ordersTable.discountTotal, tax: ordersTable.tax }).from(ordersTable).where(and(eq(ordersTable.tenantId, tenantId), windowFor(ordersTable.createdAt), filters.csrId ? eq(ordersTable.assignedCsrUserId, filters.csrId) : undefined)).orderBy(desc(ordersTable.createdAt)).limit(REPORT_MAX_ROWS + 1),
    db.select({ id: labTechShiftsTable.id, tenantId: labTechShiftsTable.tenantId, createdAt: labTechShiftsTable.createdAt, techId: labTechShiftsTable.techId, status: labTechShiftsTable.status, clockedInAt: labTechShiftsTable.clockedInAt, clockedOutAt: labTechShiftsTable.clockedOutAt, summary: labTechShiftsTable.summary, differenceAmount: labTechShiftsTable.differenceAmount, depositAmount: labTechShiftsTable.depositAmount }).from(labTechShiftsTable).where(and(eq(labTechShiftsTable.tenantId, tenantId), windowFor(labTechShiftsTable.clockedInAt))).orderBy(desc(labTechShiftsTable.createdAt)).limit(REPORT_MAX_ROWS + 1),
    needsCatalog ? db.select({ id: catalogItemsTable.id, name: catalogItemsTable.name, category: catalogItemsTable.category, costBasis: catalogItemsTable.costBasis }).from(catalogItemsTable).where(eq(catalogItemsTable.tenantId, tenantId)).limit(REPORT_MAX_ROWS + 1) : Promise.resolve([]),
    !query.report ? loadSalesExceptions(tenantId, range, timeZone, filters.csrId) : Promise.resolve([]),
    db.select({ id: cashLedgerEntriesTable.id, orderId: cashLedgerEntriesTable.orderId, shiftId: cashLedgerEntriesTable.shiftId, amount: cashLedgerEntriesTable.amount, amountTendered: cashLedgerEntriesTable.amountTendered, changeGiven: cashLedgerEntriesTable.changeGiven, entryType: cashLedgerEntriesTable.entryType, createdAt: cashLedgerEntriesTable.createdAt }).from(cashLedgerEntriesTable).where(and(eq(cashLedgerEntriesTable.tenantId, tenantId), windowFor(cashLedgerEntriesTable.createdAt))).orderBy(desc(cashLedgerEntriesTable.createdAt)).limit(REPORT_MAX_ROWS + 1),
  ]);
  const actorIds = [...new Set([
    ...orders.flatMap(order => order.assignedCsrUserId == null ? [] : [order.assignedCsrUserId]),
    ...shifts.map(shift => shift.techId), ...audits.map(audit => audit.actorId),
  ])];
  const orderIds = orders.map(order => order.id);
  const [users, paymentAttempts] = await Promise.all([
    actorIds.length ? db.select({ id: usersTable.id, tenantId: usersTable.tenantId, firstName: usersTable.firstName, lastName: usersTable.lastName, email: usersTable.email }).from(usersTable).where(and(eq(usersTable.tenantId, tenantId), inArray(usersTable.id, actorIds))).limit(REPORT_MAX_ROWS + 1) : Promise.resolve([]),
    orderIds.length ? db.select({ orderId: paymentAttemptsTable.orderId, fundingSource: paymentAttemptsTable.fundingSource, createdAt: paymentAttemptsTable.createdAt }).from(paymentAttemptsTable).where(and(eq(paymentAttemptsTable.tenantId, tenantId), eq(paymentAttemptsTable.state, "captured"), inArray(paymentAttemptsTable.orderId, orderIds))).orderBy(desc(paymentAttemptsTable.createdAt)).limit(REPORT_MAX_ROWS + 1) : Promise.resolve([]),
  ]);
  requireCompleteReportRows(orders, "Orders");
  requireCompleteReportRows(shifts, "Shifts");
  requireCompleteReportRows(users, "Users");
  requireCompleteReportRows(paymentAttempts, "Payment attempts");
  requireCompleteReportRows(catalog, "Catalog items");
  requireCompleteReportRows(cashEntries, "Cash ledger entries");
  // Order items have no tenant column. Resolve their IDs only through orders
  // already selected in the authenticated tenant scope.
  const items = orderIds.length
    ? requireCompleteReportRows(await db.select({ orderId: orderItemsTable.orderId, catalogItemId: orderItemsTable.catalogItemId, catalogItemName: orderItemsTable.catalogItemName, quantity: orderItemsTable.quantity, totalPrice: orderItemsTable.totalPrice, createdAt: orderItemsTable.createdAt }).from(orderItemsTable).where(inArray(orderItemsTable.orderId, orderIds)).orderBy(desc(orderItemsTable.createdAt)).limit(REPORT_MAX_ROWS + 1), "Order items")
    : [];

  const filteredOrders = filterOrdersByProduct(filterOrders(orders, filters, range, timeZone), items, filters.product);
  const allowedOrderIds = new Set(filteredOrders.map((order) => order.id));
  const paidOrderIds = new Set(filteredOrders.filter((order) => order.paymentStatus === "paid").map((order) => order.id));
  const filteredItems = items.filter((item) => {
    if (!paidOrderIds.has(item.orderId)) return false;
    if (filters.product && !item.catalogItemName.toLowerCase().includes(filters.product)) return false;
    return true;
  });
  const isInRange = (value: Date) => {
    const key = localDateKey(new Date(value), timeZone);
    return key >= range.from && key <= range.to;
  };
  const filteredShifts = shifts.filter((shift) => isInRange(shift.clockedInAt ?? shift.createdAt) && (!filters.csrId || shift.techId === filters.csrId));
  const paidOrders = filteredOrders.filter((order) => order.paymentStatus === "paid");
  const comparisonOrders = filterOrdersByProduct(filterOrders(orders, filters, { from: range.comparisonFrom, to: range.comparisonTo }, timeZone), items, filters.product).filter((order) => order.paymentStatus === "paid");
  const fundingByOrder = new Map<number, string | null>();
  for (const attempt of paymentAttempts) if (!fundingByOrder.has(attempt.orderId)) fundingByOrder.set(attempt.orderId, attempt.fundingSource);
  const sales = salesTotals(filteredOrders);
  const comparison = salesTotals(comparisonOrders);
  const byDay = new Map<string, { date: string; orders: number; revenue: number }>();
  for (const order of filteredOrders) {
    const key = localDateKey(new Date(order.createdAt), timeZone);
    const row = byDay.get(key) ?? { date: key, orders: 0, revenue: 0 };
    row.orders += 1;
    if (order.paymentStatus === "paid") row.revenue += money(order.total);
    byDay.set(key, row);
  }

  const byPayment = new Map<string, { method: string; orders: number; revenue: number }>();
  for (const order of paidOrders) {
    const method = paymentReportLabel(order, fundingByOrder.get(order.id));
    const row = byPayment.get(method) ?? { method, orders: 0, revenue: 0 };
    row.orders += 1;
    row.revenue += money(order.total);
    byPayment.set(method, row);
  }

  const catalogById = new Map(catalog.map((item) => [item.id, item]));
  const byProduct = new Map<string, { name: string; category: string; quantity: number; revenue: number; cost: number; profit: number; costKnown: boolean }>();
  for (const item of filteredItems) {
    const catalogItem = catalogById.get(item.catalogItemId);
    const unitCost = catalogItem?.costBasis == null ? null : money(catalogItem.costBasis);
    const row = byProduct.get(item.catalogItemName) ?? { name: item.catalogItemName, category: catalogItem?.category || "Uncategorized", quantity: 0, revenue: 0, cost: 0, profit: 0, costKnown: unitCost !== null };
    row.quantity += item.quantity;
    row.revenue += money(item.totalPrice);
    if (unitCost === null) row.costKnown = false;
    else {
      row.cost += unitCost * item.quantity;
      row.profit += money(item.totalPrice) - unitCost * item.quantity;
    }
    byProduct.set(item.catalogItemName, row);
  }

  const byCategory = new Map<string, { category: string; quantity: number; revenue: number; cost: number; profit: number; costKnown: boolean }>();
  for (const item of byProduct.values()) {
    const row = byCategory.get(item.category) ?? { category: item.category, quantity: 0, revenue: 0, cost: 0, profit: 0, costKnown: true };
    row.quantity += item.quantity; row.revenue += item.revenue; row.cost += item.cost; row.profit += item.profit; row.costKnown = row.costKnown && item.costKnown;
    byCategory.set(item.category, row);
  }

  const usersById = new Map(users.map((user) => [user.id, user]));
  const hours = emptyHours();
  const weekdays = emptyWeekdays();
  const byCsr = new Map<string, { id: number | null; name: string; orders: number; revenue: number }>();
  for (const order of filteredOrders) {
    const createdAt = new Date(order.createdAt);
    const hour = hours[hourInBusinessZone(createdAt)]!;
    const weekday = weekdays[weekdayInBusinessZone(createdAt)]!;
    hour.orders += 1;
    weekday.orders += 1;
    if (order.paymentStatus === "paid") {
      const paid = money(order.total);
      hour.revenue += paid;
      weekday.revenue += paid;
    }
    const csrKey = order.assignedCsrUserId == null ? "none" : String(order.assignedCsrUserId);
    const csr = byCsr.get(csrKey) ?? {
      id: order.assignedCsrUserId,
      name: order.assignedCsrUserId == null ? "Unassigned" : personName(usersById.get(order.assignedCsrUserId), order.assignedCsrUserId),
      orders: 0,
      revenue: 0,
    };
    csr.orders += 1;
    if (order.paymentStatus === "paid") csr.revenue += money(order.total);
    byCsr.set(csrKey, csr);
  }
  const csrIds = new Set<number>();
  for (const order of orders) if (order.assignedCsrUserId != null) csrIds.add(order.assignedCsrUserId);
  for (const shift of shifts) if (shift.techId != null) csrIds.add(shift.techId);
  const stock = ((!query.report || query.report === "suggested") ? await loadStockRows(tenantId) : []).filter((row) => {
    if (!filters.product) return true;
    return `${row.productName} ${row.optionLabel}`.toLowerCase().includes(filters.product);
  });
  const workforce = filteredShifts.map((shift) => {
    const user = usersById.get(shift.techId);
    const summary = (shift.summary ?? {}) as { totalRevenue?: number; orderCount?: number };
    return {
      shiftId: shift.id,
      userId: shift.techId,
      name: [user?.firstName, user?.lastName].filter(Boolean).join(" ") || user?.email || `User ${shift.techId}`,
      status: shift.status,
      clockedInAt: shift.clockedInAt,
      clockedOutAt: shift.clockedOutAt,
      revenue: money(summary.totalRevenue),
      orderCount: Number(summary.orderCount ?? 0),
      differenceAmount: money(shift.differenceAmount),
      depositAmount: money(shift.depositAmount),
    };
  });
  const shiftsById = new Map(shifts.map((shift) => [shift.id, shift]));
  const scopedCashEntries = (cashRange: { from: string; to: string }, orderIds: ReadonlySet<number>) => cashEntries.filter((entry) => {
    const date = localDateKey(new Date(entry.createdAt), timeZone);
    if (date < cashRange.from || date > cashRange.to) return false;
    if (filters.paymentMethod && filters.paymentMethod !== "cash") return false;
    if (filters.csrId && shiftsById.get(entry.shiftId ?? -1)?.techId !== filters.csrId) return false;
    return orderIds.has(entry.orderId);
  });
  const cashForRange = scopedCashEntries(range, allowedOrderIds);
  const cashCollected = cashForRange.reduce((sum, entry) => sum + money(entry.amount), 0);
  const cashTendered = cashForRange.reduce((sum, entry) => sum + money(entry.amountTendered), 0);
  const cashChange = cashForRange.reduce((sum, entry) => sum + money(entry.changeGiven), 0);
  const comparisonOrderIds = new Set(comparisonOrders.map((order) => order.id));
  const comparisonCash = scopedCashEntries({ from: range.comparisonFrom, to: range.comparisonTo }, comparisonOrderIds);
  const comparisonCashSales = comparisonCash.reduce((sum, entry) => sum + money(entry.amount), 0);
  const activeShifts = workforce.filter((shift) => shift.status === "active");
  const exceptions = audits.filter((entry) => isInRange(entry.createdAt) && /(void|refund|comp|discount)/i.test(entry.action)).map((entry) => ({
    id: entry.id,
    occurredAt: entry.createdAt,
    action: entry.action,
    resourceType: entry.resourceType ?? "record",
    resourceId: entry.resourceId ?? "",
    employee: personName(usersById.get(entry.actorId), entry.actorId),
  }));

  return {
    reporting: { timeZone, currency, range: { from: range.from, to: range.to }, comparison: { kind: filters.comparison, from: range.comparisonFrom, to: range.comparisonTo } },
    totals: {
      ...sales,
      activeShiftCount: filteredShifts.filter((shift) => shift.status === "active").length,
      discrepancyTotal: workforce.reduce((sum, row) => sum + row.differenceAmount, 0),
    },
    comparison: { ...comparison, cashSales: comparisonCashSales, delta: {
      grossSales: sales.grossSales - comparison.grossSales,
      netSales: sales.netSales - comparison.netSales,
      taxesCollected: sales.taxesCollected - comparison.taxesCollected,
      discounts: sales.discounts - comparison.discounts,
      revenue: sales.revenue - comparison.revenue,
      averageOrderValue: sales.averageOrderValue - comparison.averageOrderValue,
    } },
    salesTrend: Array.from(byDay.values()).sort((a, b) => a.date.localeCompare(b.date)),
    salesByCsr: Array.from(byCsr.values()).sort((a, b) => b.revenue - a.revenue),
    hourOfDay: hours,
    weekdayTrend: weekdays,
    paymentTrend: Array.from(byPayment.values()).sort((a, b) => b.revenue - a.revenue),
    productPerformance: Array.from(byProduct.values()).sort((a, b) => b.revenue - a.revenue),
    categoryPerformance: Array.from(byCategory.values()).sort((a, b) => b.revenue - a.revenue),
    inventory: inventoryRollup(stock),
    inventoryLocations: stock.filter((row) => row.eligible).map((row) => ({
      product: row.optionLabel === "Standard" ? row.productName : `${row.productName} — ${row.optionLabel}`,
      location: row.locationName,
      onHand: row.onHand,
      available: row.available,
      par: row.par,
    })),
    suggestedOrder: suggestedOrderLines(stock),
    csrOptions: [...csrIds].map((id) => ({ id, name: personName(usersById.get(id), id) })).sort((a, b) => a.name.localeCompare(b.name)),
    workforce,
    xReport: { asOf: new Date().toISOString(), activeShiftCount: activeShifts.length, sales, paymentTypes: Array.from(byPayment.values()), cash: { sales: cashCollected, tendered: cashTendered, change: cashChange }, resetsCounters: false },
    zReport: { range: { from: range.from, to: range.to }, sales, paymentTypes: Array.from(byPayment.values()), cash: { sales: cashCollected, tendered: cashTendered, change: cashChange, shiftDifference: workforce.reduce((sum, shift) => sum + shift.differenceAmount, 0), shiftDeposit: workforce.reduce((sum, shift) => sum + shift.depositAmount, 0) }, resetsCounters: false },
    exceptions,
    receipts: filteredOrders.map((order) => ({
      orderId: order.id,
      createdAt: order.createdAt,
      total: money(order.total),
      paymentStatus: order.paymentStatus,
      paymentMethod: order.paymentMethod,
    })),
  };
}

async function exceptionsReport(tenantId: number, query: Record<string, unknown>) {
  const { timeZone, currency } = await loadReportSettings(tenantId);
  const filters = parseFilters(query);
  const range = reportRange(filters, timeZone);
  const audits = await loadSalesExceptions(tenantId, range, timeZone, filters.csrId);
  const actorIds = [...new Set(audits.map(row => row.actorId))];
  const users = actorIds.length ? await db.select({
    id: usersTable.id, firstName: usersTable.firstName, lastName: usersTable.lastName,
  }).from(usersTable).where(and(eq(usersTable.tenantId, tenantId), inArray(usersTable.id, actorIds))) : [];
  const indexed = new Map(users.map(user => [user.id, user]));
  return {
    reporting: { timeZone, currency, range: { from: range.from, to: range.to } },
    exceptions: audits.map(row => ({
      id: row.id, occurredAt: row.createdAt, action: row.action,
      resourceType: row.resourceType ?? "record", resourceId: row.resourceId ?? "",
      employee: personName(indexed.get(row.actorId), row.actorId),
    })),
  };
}

router.get("/admin/reports/summary", ...authChain, async (req, res): Promise<void> => {
  try { res.json(await (req.query.report === "exceptions" ? exceptionsReport(req.authorizedTenantId!, req.query) : buildReport(req.authorizedTenantId!, req.query))); }
  catch (error) { res.status((error as { status?: number }).status ?? 500).json({ error: (error as Error).message }); }
});

router.get("/admin/reports/export.csv", ...authChain, async (req, res): Promise<void> => {
  try {
  if (req.query.report === "exceptions") {
    const report = await exceptionsReport(req.authorizedTenantId!, req.query);
    const lines = [
      ["occurred_at", "action", "resource_type", "resource_id", "employee"],
      ...report.exceptions.map(row => [row.occurredAt.toISOString(), row.action, row.resourceType, row.resourceId, row.employee]),
    ];
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=\"sales-exceptions.csv\"");
    res.send(`${lines.map(line => line.map(csvEscape).join(",")).join("\n")}\n`);
    return;
  }
  const report = await buildReport(req.authorizedTenantId!, req.query);
  const lines = [
    ["section", "name", "count", "revenue", "cost", "profit", "detail"].map(csvEscape).join(","),
    ["sales_summary", "gross_sales", "", report.totals.grossSales, "", "", "selected_period"].map(csvEscape).join(","),
    ["sales_summary", "net_sales", "", report.totals.netSales, "", "", "selected_period"].map(csvEscape).join(","),
    ["sales_summary", "taxes_collected", "", report.totals.taxesCollected, "", "", "selected_period"].map(csvEscape).join(","),
    ["sales_summary", "discounts", "", report.totals.discounts, "", "", "selected_period"].map(csvEscape).join(","),
    ["comparison", report.reporting.comparison.kind, "", report.comparison.revenue, "", "", `${report.reporting.comparison.from} to ${report.reporting.comparison.to}`].map(csvEscape).join(","),
    ...report.salesTrend.map(row => ["sales_trend", row.date, row.orders, row.revenue].map(csvEscape).join(",")),
    ...report.salesByCsr.map(row => ["sales_csr", row.name, row.orders, row.revenue].map(csvEscape).join(",")),
    ...report.hourOfDay.map(row => ["hour_of_day", row.label, row.orders, row.revenue].map(csvEscape).join(",")),
    ...report.weekdayTrend.map(row => ["weekday", row.day, row.orders, row.revenue].map(csvEscape).join(",")),
    ...report.paymentTrend.map(row => ["payment", row.method, row.orders, row.revenue].map(csvEscape).join(",")),
    ...report.productPerformance.map(row => ["product", row.name, row.quantity, row.revenue, row.costKnown ? row.cost : "", row.costKnown ? row.profit : "", row.costKnown ? "current_cost_basis" : "cost_not_recorded"].map(csvEscape).join(",")),
    ...report.categoryPerformance.map(row => ["category", row.category, row.quantity, row.revenue, row.costKnown ? row.cost : "", row.costKnown ? row.profit : "", row.costKnown ? "current_cost_basis" : "cost_not_recorded"].map(csvEscape).join(",")),
    ...report.inventory.map(row => ["inventory", row.name, row.available, row.onHand].map(csvEscape).join(",")),
    ...report.suggestedOrder.map(row => ["suggested_order", `${row.product} @ ${row.location}`, row.orderQuantity, row.transfer].map(csvEscape).join(",")),
    ...report.workforce.map(row => ["workforce", `${row.name} shift ${row.shiftId}`, row.orderCount, row.revenue].map(csvEscape).join(",")),
    ...report.exceptions.map(row => ["exception", row.action, "", "", "", "", `${row.occurredAt.toISOString()} · ${row.resourceType} ${row.resourceId} · ${row.employee}`].map(csvEscape).join(",")),
  ];
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", "attachment; filename=\"myorder-reports.csv\"");
  res.send(`${lines.join("\n")}\n`);
  } catch (error) { res.status((error as { status?: number }).status ?? 500).json({ error: (error as Error).message }); }
});

export async function salesTaxReport(tenantId: number, query: Record<string, unknown>) {
  const { timeZone, currency } = await loadReportSettings(tenantId);
  const filters = parseFilters(query);
  const range = reportRange(filters, timeZone);
  const tenderScope = query.tenderScope ?? "all";
  if (tenderScope !== "all" && tenderScope !== "cash" && tenderScope !== "digital") {
    throw Object.assign(new Error("Choose all, cash, or digital sales."), { status: 400 });
  }
  const locationId = typeof query.locationId === "string" && query.locationId ? Number(query.locationId) : null;
  if (locationId !== null && (!Number.isSafeInteger(locationId) || locationId < 1)) {
    throw Object.assign(new Error("Invalid report location."), { status: 400 });
  }
  const methods = tenderScope === "cash" ? cashTaxMethods : tenderScope === "digital" ? digitalTaxMethods : null;
  const rows = requireCompleteReportRows(await db.select({ order: ordersTable, tax: orderTaxSnapshotsTable })
    .from(ordersTable).leftJoin(orderTaxSnapshotsTable, and(
      eq(orderTaxSnapshotsTable.tenantId, ordersTable.tenantId), eq(orderTaxSnapshotsTable.orderId, ordersTable.id),
    )).where(and(
      eq(ordersTable.tenantId, tenantId), dateConditions(ordersTable.createdAt, range, timeZone),
      inArray(ordersTable.paymentStatus, ["paid", "refunded", "partially_refunded"]),
      methods ? inArray(sql<string>`lower(${ordersTable.paymentMethod})`, methods) : undefined,
      filters.paymentMethod ? eq(ordersTable.paymentMethod, filters.paymentMethod) : undefined,
      filters.csrId ? eq(ordersTable.assignedCsrUserId, filters.csrId) : undefined,
      locationId ? eq(orderTaxSnapshotsTable.locationId, locationId) : undefined,
      filters.product ? sql`EXISTS (
        SELECT 1 FROM order_items oi WHERE oi.order_id=${ordersTable.id}
          AND strpos(lower(oi.catalog_item_name), ${filters.product}) > 0
      )` : undefined,
    )).orderBy(desc(ordersTable.createdAt), desc(ordersTable.id)).limit(REPORT_MAX_ROWS + 1), "Sales-tax report rows");
  // Tax snapshots preserve original collected tax. Refund tax is an append-only
  // sum of completed return records rather than a mutation of that snapshot.
  const selectedOrderIds = rows.map(({ order }) => order.id);
  const refundRows = selectedOrderIds.length ? await db.execute(sql`SELECT rt.order_id, COALESCE(sum(rt.tax_amount),0)::numeric AS refunded
    FROM return_transactions rt
    WHERE rt.tenant_id=${tenantId} AND rt.status='completed' AND rt.order_id IN (${sql.join(selectedOrderIds.map(id => sql`${id}`), sql`, `)})
    ${locationId ? sql`AND EXISTS (SELECT 1 FROM order_tax_snapshots ots WHERE ots.tenant_id=rt.tenant_id AND ots.order_id=rt.order_id AND ots.location_id=${locationId})` : sql``}
    GROUP BY rt.order_id`) : { rows: [] };
  const refundedTaxByOrder = new Map((refundRows.rows as Array<{ order_id: number; refunded: string }>).map(row => [Number(row.order_id), Number(row.refunded)]));
  return {
    reporting: { timeZone, currency, range: { from: range.from, to: range.to } },
    ...buildSalesTaxReportFromRows(rows.map(({ order, tax }) => ({
      id: order.id, total: money(order.total), merchandiseSubtotal: money(order.subtotal), snapshotMissing: !tax,
      grossSales: money(tax?.grossSales ?? order.grossSubtotal ?? order.subtotal), discounts: money(tax?.discountAmount ?? order.discountTotal),
      taxableSales: money(tax?.taxableSubtotal ?? order.taxableSubtotal), nonTaxableSales: money(tax?.nonTaxableSubtotal ?? order.nonTaxableSubtotal),
      taxCalculated: money(tax?.taxCalculated ?? order.tax), taxCollected: money(tax?.taxCollected ?? order.tax),
      taxRefunded: refundedTaxByOrder.get(order.id) ?? 0, jurisdiction: tax?.jurisdiction ?? "UNSPECIFIED", taxRate: money(tax?.taxRate),
      paymentMethod: order.paymentMethod ?? "unknown", customerCreditApplied: money(order.customerCreditApplied),
      voided: Boolean(order.voidedAt), refundAmount: order.paymentStatus === "refunded" ? money(order.total) : 0,
    })), tenderScope satisfies TaxTenderScope),
  };
}

router.get("/admin/reports/sales-tax", ...authChain, async (req, res): Promise<void> => {
  try { res.json(await salesTaxReport(req.authorizedTenantId!, req.query)); }
  catch (error) { res.status((error as { status?: number }).status ?? 500).json({ error: (error as Error).message }); }
});

router.get("/admin/reports/sales-tax.csv", ...authChain, async (req, res): Promise<void> => {
  try {
    const report = await salesTaxReport(req.authorizedTenantId!, req.query);
    const { from, to } = report.reporting.range;
    const lines = [
      ["period_from", "period_to", "timezone", "tender_scope"],
      [from, to, report.reporting.timeZone, report.tenderScope],
      [],
      ["tender", "orders", "sales_before_tax", "payments_recorded", "tax_collected", "tax_refunded", "tax_payable"],
      ...report.tenderSummaries.map(row => [row.kind, row.orders, row.salesBeforeTax.toFixed(2), row.paymentsRecorded.toFixed(2), row.taxCollected.toFixed(2), row.taxRefunded.toFixed(2), row.taxPayable.toFixed(2)]),
      [],
      ["order_id", "payment_method", "total", "tax_calculated", "tax_collected", "tax_refunded"],
      ...report.transactions.map(row => [row.orderId, row.paymentMethod, row.total.toFixed(2), row.taxCalculated.toFixed(2), row.taxCollected.toFixed(2), row.taxRefunded.toFixed(2)]),
    ].map(line => line.map(csvEscape).join(","));
    res.setHeader("Content-Type", "text/csv; charset=utf-8"); res.setHeader("Content-Disposition", "attachment; filename=\"sales-tax-detail.csv\""); res.send(`${lines.join("\n")}\n`);
  } catch (error) { res.status((error as { status?: number }).status ?? 500).json({ error: (error as Error).message }); }
});

export default router;
