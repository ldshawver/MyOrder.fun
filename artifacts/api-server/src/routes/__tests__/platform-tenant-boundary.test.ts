/* eslint-disable @typescript-eslint/no-explicit-any */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import supertest from "supertest";

const fixture = vi.hoisted(() => ({
  actor: null as null | { id: number; clerkId: string; email: string; role: string; tenantId: number | null; status: string; approvedByClerkId?: string | null; approvedAt?: Date | null },
  authenticated: true,
  recent: true,
  tenants: [] as Array<Record<string, any>>,
  users: [] as Array<Record<string, any>>,
  orders: [] as Array<Record<string, any>>,
  items: [] as Array<Record<string, any>>,
  paymentAttempts: [] as Array<Record<string, any>>,
  shifts: [] as Array<Record<string, any>>,
  catalog: [] as Array<Record<string, any>>,
  cashEntries: [] as Array<Record<string, any>>,
  settings: [] as Array<Record<string, any>>,
  taxRows: [] as Array<{ order: Record<string, any>; tax: Record<string, any> }>,
  onboarding: [] as Array<Record<string, any>>,
  audits: [] as Array<Record<string, any>>,
  insertCalls: [] as Array<{ table: string; row: Record<string, any> }>,
  updateCalls: [] as Array<{ table: string; row: Record<string, any> }>,
  selectCalls: [] as string[],
  failUserUpdate: false,
}));

vi.mock("../../lib/profileImageStore", () => ({
  assertTemporaryProfileImage: vi.fn(async () => undefined),
  cleanupTemporaryProfileImages: vi.fn(async () => undefined),
  finalizeProfileImage: vi.fn(async () => undefined),
  readProfileImage: vi.fn(async () => Buffer.from("safe-image")),
  storeTemporaryProfileImage: vi.fn(async () => "f2862f21-4f21-48f2-8cad-79bde3f2c2c3"),
}));

vi.mock("../../lib/auth", () => {
  const pass = (_req: express.Request, _res: express.Response, next: express.NextFunction) => next();
  const role = (value: unknown) => value === "tenant_admin" ? "admin" : value;
  return {
    requireAuth: (_req: express.Request, res: express.Response, next: express.NextFunction) => fixture.authenticated ? next() : res.status(401).json({ error: "Authentication required" }),
    loadDbUser: (req: express.Request, _res: express.Response, next: express.NextFunction) => { (req as express.Request & { dbUser?: unknown }).dbUser = fixture.actor; next(); },
    requireDbUser: pass,
    requireApproved: (_req: express.Request, res: express.Response, next: express.NextFunction) => fixture.actor?.status === "approved" ? next() : res.status(403).json({ error: "Account pending approval" }),
    requireRole: (...allowed: string[]) => (_req: express.Request, res: express.Response, next: express.NextFunction) => {
      const current = role(fixture.actor?.role);
      return current && (allowed.includes(current) || (current === "global_admin" && allowed.includes("admin"))) ? next() : res.status(403).json({ error: "Forbidden" });
    },
    requireRecentOwnerAuth: (_req: express.Request, res: express.Response, next: express.NextFunction) => fixture.recent ? next() : res.status(403).json({ error: "Recent authentication required" }),
    writeAuditLog: vi.fn(async () => undefined),
  };
});

vi.mock("@workspace/db", () => {
  const col = (table: string, field: string) => `${table}.${field}`;
  const tenantsTable = { id: col("tenants", "id"), status: col("tenants", "status"), createdAt: col("tenants", "createdAt") };
  const usersTable = { id: col("users", "id"), clerkId: col("users", "clerkId"), tenantId: col("users", "tenantId"), status: col("users", "status"), role: col("users", "role"), email: col("users", "email") };
  const ordersTable = { id: col("orders", "id"), tenantId: col("orders", "tenantId"), createdAt: col("orders", "createdAt"), total: col("orders", "total"), paymentStatus: col("orders", "paymentStatus"), paymentMethod: col("orders", "paymentMethod"), assignedCsrUserId: col("orders", "assignedCsrUserId") };
  const orderItemsTable = { orderId: col("items", "orderId"), createdAt: col("items", "createdAt"), catalogItemName: col("items", "catalogItemName"), quantity: col("items", "quantity"), totalPrice: col("items", "totalPrice") };
  const paymentAttemptsTable = { tenantId: col("payment_attempts", "tenantId"), orderId: col("payment_attempts", "orderId"), fundingSource: col("payment_attempts", "fundingSource"), createdAt: col("payment_attempts", "createdAt"), state: col("payment_attempts", "state") };
  const catalogItemsTable = { id: col("catalog", "id"), tenantId: col("catalog", "tenantId"), name: col("catalog", "name"), category: col("catalog", "category"), costBasis: col("catalog", "costBasis") };
  const cashLedgerEntriesTable = { id: col("cash_entries", "id"), tenantId: col("cash_entries", "tenantId"), orderId: col("cash_entries", "orderId"), shiftId: col("cash_entries", "shiftId"), amount: col("cash_entries", "amount"), amountTendered: col("cash_entries", "amountTendered"), changeGiven: col("cash_entries", "changeGiven"), entryType: col("cash_entries", "entryType"), createdAt: col("cash_entries", "createdAt") };
  const tenantSettingsTable = { tenantId: col("settings", "tenantId"), timezone: col("settings", "timezone"), defaultCurrency: col("settings", "currency") };
  const orderTaxSnapshotsTable = { tenantId: col("tax_rows", "tenantId"), orderId: col("tax_rows", "orderId"), locationId: col("tax_rows", "locationId") };
  const labTechShiftsTable = { id: col("shifts", "id"), tenantId: col("shifts", "tenantId"), techId: col("shifts", "techId"), createdAt: col("shifts", "createdAt"), status: col("shifts", "status"), summary: col("shifts", "summary"), differenceAmount: col("shifts", "differenceAmount"), depositAmount: col("shifts", "depositAmount"), clockedInAt: col("shifts", "clockedInAt"), clockedOutAt: col("shifts", "clockedOutAt") };
  const onboardingRequestsTable = { id: col("onboarding", "id"), createdAt: col("onboarding", "createdAt"), status: col("onboarding", "status"), companyName: col("onboarding", "companyName"), contactEmail: col("onboarding", "contactEmail"), tenantId: col("onboarding", "tenantId") };
  const auditLogsTable = { id: col("audits", "id"), tenantId: col("audits", "tenantId"), createdAt: col("audits", "createdAt"), action: col("audits", "action"), resourceType: col("audits", "resourceType"), resourceId: col("audits", "resourceId"), actorId: col("audits", "actorId") };
  const dataFor = (table: any) => table === tenantsTable ? fixture.tenants : table === usersTable ? fixture.users : table === ordersTable ? fixture.orders : table === orderItemsTable ? fixture.items : table === paymentAttemptsTable ? fixture.paymentAttempts : table === catalogItemsTable ? fixture.catalog : table === cashLedgerEntriesTable ? fixture.cashEntries : table === tenantSettingsTable ? fixture.settings : table === labTechShiftsTable ? fixture.shifts : table === onboardingRequestsTable ? fixture.onboarding : table === auditLogsTable ? fixture.audits : [];
  const nameFor = (table: any) => table === tenantsTable ? "tenants" : table === usersTable ? "users" : table === ordersTable ? "orders" : table === orderItemsTable ? "items" : table === paymentAttemptsTable ? "payment_attempts" : table === catalogItemsTable ? "catalog" : table === cashLedgerEntriesTable ? "cash_entries" : table === tenantSettingsTable ? "settings" : table === labTechShiftsTable ? "shifts" : table === onboardingRequestsTable ? "onboarding" : table === auditLogsTable ? "audits" : "unknown";
  const match = (row: Record<string, any>, condition: any) => {
    if (!condition) return true;
    if (Array.isArray(condition)) return condition.every((item) => match(row, item));
    if (condition.op === "eq") return row[condition.field.split(".")[1]!] === condition.value;
    if (condition.op === "in") {
      if (typeof condition.field === "string") return condition.value.includes(row[condition.field.split(".")[1]!]);
      if (condition.field.strings?.[0] === "lower(") return condition.value.includes(String(row[condition.field.values[0].split(".")[1]!]).toLowerCase());
    }
    if (condition.op === "gte") return row[condition.field.split(".")[1]!] >= condition.value;
    if (condition.op === "lt") return row[condition.field.split(".")[1]!] < condition.value;
    if (condition.op === "and") return condition.conditions.every((item: any) => match(row, item));
    if (condition.op === "or") return condition.conditions.some((item: any) => match(row, item));
    if (condition.strings?.join("") === "false") return false;
    if (condition.strings?.join("").includes("~*")) return /void|refund|comp|discount/i.test(row.action);
    return true;
  };
  const db: any = {
    execute: vi.fn(async () => ({ rows: [] })),
    select: (selection?: any) => {
      let table: any; let condition: any;
      const builder: any = {
        from(value: any) { table = value; fixture.selectCalls.push(nameFor(table)); return builder; },
        where(value: any) { condition = value; return builder; },
        orderBy() { return builder; },
        limit(value: number) { return Promise.resolve(result().slice(0, value)); },
        innerJoin() { return builder; },
        leftJoin() { return builder; },
        then(resolve: (rows: any[]) => unknown, reject: (error: unknown) => unknown) { return Promise.resolve(result()).then(resolve, reject); },
      };
      const result = () => {
        if (selection?.order && selection?.tax) return fixture.taxRows.filter(({ order }) => match(order, condition));
        const rows = dataFor(table).filter((row: Record<string, any>) => match(row, condition));
        if (selection?.count) return [{ count: rows.length }];
        return rows;
      };
      return builder;
    },
    insert: (table: any) => ({ values: (row: Record<string, any>) => {
      const name = nameFor(table); fixture.insertCalls.push({ table: name, row });
      let inserted: Record<string, any>[];
      if (table === tenantsTable) { const tenant = { id: 30 + fixture.tenants.length, createdAt: new Date(), ...row }; fixture.tenants.push(tenant); inserted = [tenant]; }
      else if (table === auditLogsTable) { fixture.audits.push({ id: fixture.audits.length + 1, createdAt: new Date(), ...row }); inserted = [fixture.audits.at(-1)!]; }
      else if (table === onboardingRequestsTable) { const request = { id: 400 + fixture.onboarding.length, createdAt: new Date(), updatedAt: new Date(), ...row }; fixture.onboarding.push(request); inserted = [request]; }
      else if (table === usersTable) { const user = { id: 100 + fixture.users.length, ...row }; fixture.users.push(user); inserted = [user]; }
      else inserted = [row];
      return { returning: async () => inserted, then: (resolve: (rows: any[]) => unknown, reject: (error: unknown) => unknown) => Promise.resolve(inserted).then(resolve, reject) };
    } }),
    update: (table: any) => ({ set: (row: Record<string, any>) => ({ where: (condition: any) => ({ returning: async () => {
      const name = nameFor(table); fixture.updateCalls.push({ table: name, row });
      if (table === usersTable && fixture.failUserUpdate) throw new Error("fixture profile update failure");
      const target = dataFor(table).find((item: Record<string, any>) => match(item, condition));
      if (!target) return [];
      Object.assign(target, row);
      return [target];
    } }) }) }),
    transaction: async (work: (tx: any) => Promise<any>) => {
      const snapshots = [fixture.users, fixture.onboarding, fixture.audits].map((rows) => structuredClone(rows));
      try { return await work(db); }
      catch (err) {
        [fixture.users, fixture.onboarding, fixture.audits].forEach((rows, index) => { rows.splice(0, rows.length, ...snapshots[index]!); });
        throw err;
      }
    },
  };
  return { db, tenantsTable, usersTable, ordersTable, orderItemsTable, orderTaxSnapshotsTable, paymentAttemptsTable, catalogItemsTable, cashLedgerEntriesTable, tenantSettingsTable, labTechShiftsTable, onboardingRequestsTable, auditLogsTable };
});

vi.mock("drizzle-orm", () => ({
  eq: (field: string, value: unknown) => ({ op: "eq", field, value }),
  inArray: (field: string, value: unknown[]) => ({ op: "in", field, value }),
  and: (...conditions: unknown[]) => ({ op: "and", conditions }),
  or: (...conditions: unknown[]) => ({ op: "or", conditions }),
  count: () => ({ count: true }),
  desc: (field: unknown) => field,
  gte: (field: string, value: unknown) => ({ op: "gte", field, value }),
  lt: (field: string, value: unknown) => ({ op: "lt", field, value }),
  lte: (field: string, value: unknown) => ({ op: "lte", field, value }),
  sql: Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values }), { raw: (value: string) => ({ raw: value }), join: (values: unknown[], separator: unknown) => ({ values, separator }) }),
}));

import adminRouter from "../admin";
import auditRouter from "../audit";
import onboardingRouter from "../onboarding";
import reportsRouter, { csvEscape, salesTaxReport } from "../reports";

const platformCases = [
  { name: "stats", method: "get", path: "/api/admin/stats" },
  { name: "audit", method: "get", path: "/api/audit" },
  { name: "onboarding list", method: "get", path: "/api/onboarding/requests" },
  { name: "onboarding detail", method: "get", path: "/api/onboarding/requests/202" },
  { name: "onboarding update", method: "patch", path: "/api/onboarding/requests/202", body: { status: "rejected", reviewNotes: "Denied fixture request" } },
] as const;

function app(router?: express.Router) {
  const server = express(); server.use(express.json());
  if (router) server.use("/api", router);
  server.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(500).json({ error: error instanceof Error ? error.message : String(error) }));
  return server;
}

function routeFor(item: typeof platformCases[number]) {
  return item.path.includes("onboarding") ? onboardingRouter : item.path === "/api/audit" ? auditRouter : adminRouter;
}

function request(server: express.Express, item: typeof platformCases[number]) {
  const call = (supertest(server) as any)[item.method](item.path);
  return "body" in item ? call.send(item.body) : call;
}

beforeEach(() => {
  fixture.actor = { id: 1, clerkId: "tenant-a-admin", email: "a-admin@test.invalid", role: "tenant_admin", tenantId: 1, status: "approved", approvedByClerkId: "owner", approvedAt: new Date("2026-01-01T00:00:00Z") };
  fixture.authenticated = true; fixture.recent = true;
  fixture.tenants = [{ id: 1, name: "Tenant A", slug: "tenant-a", status: "active", contactEmail: "a@test.invalid", createdAt: new Date() }, { id: 2, name: "Tenant B", slug: "tenant-b", status: "active", contactEmail: "b@test.invalid", createdAt: new Date() }];
  fixture.users = [
    { id: 1, clerkId: "tenant-a-admin", email: "a-admin@test.invalid", firstName: "Tenant", lastName: "A", role: "tenant_admin", tenantId: 1, status: "approved" },
    { id: 2, clerkId: "applicant-b", email: "contact-b@private.invalid", firstName: "Applicant", lastName: "B", role: "user", tenantId: null, status: "pending", approvedByClerkId: null, approvedAt: null },
  ];
  fixture.settings = [{ tenantId: 1, timezone: "America/Los_Angeles", currency: "USD" }, { tenantId: 2, timezone: "America/Los_Angeles", currency: "USD" }];
  fixture.catalog = [{ id: 501, tenantId: 1, name: "A item", category: "A", costBasis: "5.00" }, { id: 601, tenantId: 2, name: "B confidential item", category: "B", costBasis: "800.00" }];
  fixture.cashEntries = [{ id: 1, tenantId: 1, orderId: 101, shiftId: 11, amount: "15.00", amountTendered: "15.00", changeGiven: "0.00", entryType: "cash_sale_closeout", createdAt: new Date("2026-03-01T00:00:00Z") }];
  fixture.taxRows = [];
  fixture.orders = [
    { id: 101, tenantId: 1, createdAt: new Date("2026-03-01T00:00:00Z"), total: "15.00", subtotal: "15.00", grossSubtotal: "15.00", discountTotal: "0", tax: "0", paymentStatus: "paid", paymentMethod: "cash", assignedCsrUserId: 1 },
    { id: 201, tenantId: 2, createdAt: new Date("2026-03-01T00:00:00Z"), total: "900.00", subtotal: "900.00", grossSubtotal: "900.00", discountTotal: "0", tax: "0", paymentStatus: "paid", paymentMethod: "paypal", assignedCsrUserId: 2 },
  ];
  fixture.items = [
    { orderId: 101, catalogItemId: 501, createdAt: new Date(), catalogItemName: "A item", quantity: 1, totalPrice: "15.00" },
    { orderId: 201, catalogItemId: 601, createdAt: new Date(), catalogItemName: "B confidential item", quantity: 1, totalPrice: "900.00" },
  ];
  fixture.paymentAttempts = [
    { tenantId: 1, orderId: 101, fundingSource: "cash", state: "captured", createdAt: new Date("2026-03-01T00:00:00Z") },
    { tenantId: 2, orderId: 201, fundingSource: "paypal", state: "captured", createdAt: new Date("2026-03-01T00:00:00Z") },
  ];
  fixture.shifts = [
    { id: 11, tenantId: 1, techId: 1, createdAt: new Date(), status: "active", summary: { totalRevenue: 15, orderCount: 1 }, differenceAmount: "0", depositAmount: "0" },
    { id: 22, tenantId: 2, techId: 2, createdAt: new Date(), status: "active", summary: { totalRevenue: 900, orderCount: 1 }, differenceAmount: "90", depositAmount: "900" },
  ];
  fixture.onboarding = [{ id: 202, companyName: "Tenant B Confidential LLC", contactName: "B Contact", contactEmail: "contact-b@private.invalid", businessType: "retail", status: "submitted", tenantId: null, createdAt: new Date(), updatedAt: new Date() }];
  fixture.audits = [{ id: 1, createdAt: new Date(), tenantId: 2, actorId: 2, actorEmail: "b-person@private.invalid", actorRole: "admin", action: "tenant-b-private-action", resourceType: "order", resourceId: "201", metadata: { privateMarker: "TENANT_B_SECRET" }, ipAddress: "203.0.113.20" }];
  fixture.insertCalls = []; fixture.updateCalls = []; fixture.selectCalls = [];
  fixture.failUserUpdate = false;
});

describe("platform-only authorization boundary", () => {
  it.each(platformCases)("denies tenant_admin on $name without querying or mutating platform data", async (item) => {
    const before = JSON.stringify({ tenants: fixture.tenants, users: fixture.users, onboarding: fixture.onboarding, audits: fixture.audits });
    const response = await request(app(routeFor(item)), item);
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toMatch(/Tenant B Confidential|contact-b@|TENANT_B_SECRET|203\.0\.113\.20/);
    expect(JSON.stringify({ tenants: fixture.tenants, users: fixture.users, onboarding: fixture.onboarding, audits: fixture.audits })).toBe(before);
  });

  it.each(platformCases)("allows global_admin on $name", async (item) => {
    fixture.actor = { id: 99, clerkId: "platform-admin", email: "platform@test.invalid", role: "global_admin", tenantId: null, status: "approved", approvedByClerkId: "owner", approvedAt: new Date() };
    const response = await request(app(routeFor(item)), item);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
  });

  it.each(platformCases)("denies ordinary users on $name", async (item) => {
    fixture.actor = { id: 4, clerkId: "ordinary", email: "user@test.invalid", role: "user", tenantId: 1, status: "approved" };
    expect((await request(app(routeFor(item)), item)).status).toBe(403);
  });

  it.each(platformCases)("denies unapproved users on $name", async (item) => {
    fixture.actor = { id: 4, clerkId: "pending", email: "pending@test.invalid", role: "global_admin", tenantId: null, status: "pending" };
    expect((await request(app(routeFor(item)), item)).status).toBe(403);
  });

  it.each(platformCases)("denies unauthenticated requests to $name", async (item) => {
    fixture.authenticated = false;
    expect((await request(app(routeFor(item)), item)).status).toBe(401);
  });
});

describe("tenant report isolation", () => {
  it("renders formula-shaped CSV values as literal text", () => {
    expect(csvEscape("=SUM(A1:A2)")).toBe("'=SUM(A1:A2)");
    expect(csvEscape("+1")).toBe("'+1");
    expect(csvEscape("ordinary text")).toBe("ordinary text");
  });

  it("returns only tenant A financial, item, shift, and user-derived report data", async () => {
    const response = await supertest(app(reportsRouter)).get("/api/admin/reports/summary");
    expect(response.status).toBe(200);
    expect(response.body.totals).toMatchObject({ orderCount: 1, paidOrderCount: 1, revenue: 15, activeShiftCount: 1, discrepancyTotal: 0 });
    expect(JSON.stringify(response.body)).not.toMatch(/B confidential|900|contact-b@|TENANT_B_SECRET/);
    expect(fixture.selectCalls.filter((table) => ["orders", "items", "payment_attempts", "shifts", "users"].includes(table))).toEqual(expect.arrayContaining(["orders", "items", "payment_attempts", "shifts", "users"]));

    const csv = await supertest(app(reportsRouter)).get("/api/admin/reports/export.csv");
    expect(csv.status).toBe(200);
    expect(csv.text).toContain("15");
    expect(csv.text).not.toMatch(/900|B confidential|contact-b@/);
  });

  it("provides a tenant-scoped PMIX cost basis for paid orders only and a prior-period comparison", async () => {
    const pendingAt = new Date("2026-03-01T01:00:00.000Z");
    fixture.orders.push({ ...fixture.orders[0], id: 109, createdAt: pendingAt, paymentStatus: "pending" });
    fixture.items.push({ ...fixture.items[0], orderId: 109, createdAt: pendingAt, quantity: 2, totalPrice: "30.00" });
    const response = await supertest(app(reportsRouter)).get("/api/admin/reports/summary?dateFrom=2026-02-28&dateTo=2026-02-28&period=day&comparison=prior_year");
    expect(response.status).toBe(200);
    expect(response.body.reporting).toMatchObject({ timeZone: "America/Los_Angeles", range: { from: "2026-02-28", to: "2026-02-28" }, comparison: { kind: "prior_year" } });
    expect(response.body.totals).toMatchObject({ grossSales: 15, netSales: 15, taxesCollected: 0, discounts: 0, revenue: 15 });
    expect(response.body.productPerformance).toEqual(expect.arrayContaining([expect.objectContaining({ name: "A item", category: "A", quantity: 1, revenue: 15, cost: 5, profit: 10, costKnown: true })]));
    expect(response.body.categoryPerformance).toEqual(expect.arrayContaining([expect.objectContaining({ category: "A", revenue: 15, cost: 5, profit: 10 })]));
    expect(response.body.comparison.revenue).toBe(0);
    expect(JSON.stringify(response.body)).not.toMatch(/B confidential|800|900/);
  });

  it("scopes Z cash and shift reconciliation plus comparisons to the same selected filters", async () => {
    const selectedAt = new Date("2026-03-01T18:00:00.000Z"); // Mar 1 in Los Angeles
    const comparisonAt = new Date("2026-02-28T18:00:00.000Z");
    fixture.orders = [
      { id: 301, tenantId: 1, createdAt: selectedAt, total: "10", subtotal: "10", grossSubtotal: "10", discountTotal: "0", tax: "0", paymentStatus: "paid", paymentMethod: "cash", assignedCsrUserId: 1 },
      { id: 302, tenantId: 1, createdAt: selectedAt, total: "90", subtotal: "90", grossSubtotal: "90", discountTotal: "0", tax: "0", paymentStatus: "paid", paymentMethod: "cash", assignedCsrUserId: 1 },
      { id: 303, tenantId: 1, createdAt: comparisonAt, total: "8", subtotal: "8", grossSubtotal: "8", discountTotal: "0", tax: "0", paymentStatus: "paid", paymentMethod: "cash", assignedCsrUserId: 1 },
    ];
    fixture.items = [
      { orderId: 301, catalogItemId: 501, createdAt: selectedAt, catalogItemName: "Selected", quantity: 1, totalPrice: "10" },
      { orderId: 302, catalogItemId: 501, createdAt: selectedAt, catalogItemName: "Other", quantity: 1, totalPrice: "90" },
      { orderId: 303, catalogItemId: 501, createdAt: comparisonAt, catalogItemName: "Selected", quantity: 1, totalPrice: "8" },
    ];
    fixture.shifts = [
      { id: 31, tenantId: 1, techId: 1, createdAt: selectedAt, clockedInAt: selectedAt, status: "clocked_out", summary: {}, differenceAmount: "2", depositAmount: "20" },
      { id: 32, tenantId: 1, techId: 1, createdAt: new Date("2026-03-02T18:00:00.000Z"), clockedInAt: new Date("2026-03-02T18:00:00.000Z"), status: "clocked_out", summary: {}, differenceAmount: "99", depositAmount: "99" },
    ];
    fixture.cashEntries = [
      { id: 31, tenantId: 1, orderId: 301, shiftId: 31, amount: "10", amountTendered: "10", changeGiven: "0", entryType: "cash_sale_closeout", createdAt: selectedAt },
      { id: 32, tenantId: 1, orderId: 302, shiftId: 31, amount: "90", amountTendered: "90", changeGiven: "0", entryType: "cash_sale_closeout", createdAt: selectedAt },
      { id: 33, tenantId: 1, orderId: 303, shiftId: 31, amount: "8", amountTendered: "8", changeGiven: "0", entryType: "cash_sale_closeout", createdAt: comparisonAt },
      { id: 34, tenantId: 1, orderId: 999, shiftId: 32, amount: "99", amountTendered: "99", changeGiven: "0", entryType: "cash_sale_closeout", createdAt: new Date("2026-03-02T18:00:00.000Z") },
    ];
    const response = await supertest(app(reportsRouter)).get("/api/admin/reports/summary?dateFrom=2026-03-01&dateTo=2026-03-01&csrId=1&paymentMethod=cash&product=Selected&comparison=prior_day");
    expect(response.status).toBe(200);
    expect(response.body.totals).toMatchObject({ revenue: 10, discrepancyTotal: 2 });
    expect(response.body.zReport.cash).toMatchObject({ sales: 10, shiftDeposit: 20, shiftDifference: 2 });
    expect(response.body.comparison).toMatchObject({ revenue: 8, cashSales: 8 });
  });

  it("keeps unrelated audit history out of financial reports and applies the exceptions cap after filtering", async () => {
    const selectedAt = new Date("2026-03-01T18:00:00.000Z");
    const olderAt = new Date("2026-02-28T18:00:00.000Z");
    fixture.audits = Array.from({ length: 10_001 }, (_, id) => ({
      id, tenantId: 1, actorId: 1, resourceType: "order", resourceId: "101",
      createdAt: id % 2 ? olderAt : selectedAt, action: id % 2 ? "order_refund" : "staff_login",
    }));
    fixture.audits.push({
      id: 10_002, tenantId: 1, actorId: 1, resourceType: "order", resourceId: "101",
      createdAt: selectedAt, action: "order_void",
    });
    const server = app(reportsRouter);
    const filters = "dateFrom=2026-03-01&dateTo=2026-03-01";
    for (const report of ["x-report", "z-report", "pmix", "sales"]) {
      const response = await supertest(server).get(`/api/admin/reports/summary?${filters}&report=${report}`);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
    }
    expect(fixture.selectCalls).not.toContain("audits");
    const response = await supertest(server).get(`/api/admin/reports/summary?${filters}&report=exceptions`);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.exceptions).toHaveLength(1);
    expect(JSON.stringify(response.body)).toContain("order_void");
    const csv = await supertest(server).get(`/api/admin/reports/export.csv?${filters}&report=exceptions`);
    expect(csv.status).toBe(200);
    expect(csv.text).toContain("order_void");
    expect(csv.text).not.toContain("order_refund");
  });

  it("filters tax snapshots by the tenant-local day instead of UTC boundaries", async () => {
    fixture.taxRows = [
      { order: { id: 401, tenantId: 1, createdAt: new Date("2026-03-01T07:59:59.000Z"), paymentStatus: "paid", total: "10", paymentMethod: "cash", customerCreditApplied: "0", voidedAt: null }, tax: { grossSales: "10", discountAmount: "0", taxableSubtotal: "10", nonTaxableSubtotal: "0", taxCalculated: "0.88", taxCollected: "0.88", jurisdiction: "Sacramento", taxRate: "0.0875" } },
      { order: { id: 402, tenantId: 1, createdAt: new Date("2026-03-01T08:00:00.000Z"), paymentStatus: "paid", total: "20", paymentMethod: "cash", customerCreditApplied: "0", voidedAt: null }, tax: { grossSales: "20", discountAmount: "0", taxableSubtotal: "20", nonTaxableSubtotal: "0", taxCalculated: "1.75", taxCollected: "1.75", jurisdiction: "Sacramento", taxRate: "0.0875" } },
    ];
    const report = await salesTaxReport(1, { dateFrom: "2026-02-28", dateTo: "2026-02-28" });
    expect(report.transactions).toHaveLength(1);
    expect(report.transactions[0]).toMatchObject({ orderId: 401, taxCollected: 0.88 });
    expect(report.grossSales).toBe(10);
  });

  it("rejects impossible reporting dates instead of normalizing them", async () => {
    const response = await supertest(app(reportsRouter)).get("/api/admin/reports/summary?dateFrom=2026-02-30&dateTo=2026-02-30");
    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/valid calendar date/i);
  });

  it("rejects client-selected foreign tenant context", async () => {
    const response = await supertest(app(reportsRouter)).get("/api/admin/reports/export.csv?tenantId=2");
    expect(response.status).toBe(403);
    expect(response.text).not.toContain("900.00");
  });

  it("requires an explicit tenant scope for global_admin reports", async () => {
    fixture.actor = { id: 99, clerkId: "platform-admin", email: "platform@test.invalid", role: "global_admin", tenantId: null, status: "approved" };
    const unscoped = await supertest(app(reportsRouter)).get("/api/admin/reports/summary");
    expect(unscoped.status).toBe(403);

    const response = await supertest(app(reportsRouter)).get("/api/admin/reports/summary?tenantId=1");
    expect(response.status).toBe(200);
    expect(response.body.totals).toMatchObject({ orderCount: 1, revenue: 15, activeShiftCount: 1, discrepancyTotal: 0 });
    expect(JSON.stringify(response.body)).not.toContain("B confidential item");
  });
});

describe("onboarding tenant approval stays separate from account approval", () => {
  it("does not mutate user role/status/provenance when global admin approves a tenant request", async () => {
    fixture.actor = { id: 99, clerkId: "platform-admin", email: "platform@test.invalid", role: "global_admin", tenantId: null, status: "approved", approvedByClerkId: "owner", approvedAt: new Date() };
    const userBefore = structuredClone(fixture.users[1]);
    const response = await supertest(app(onboardingRouter)).patch("/api/onboarding/requests/202").send({ status: "approved" });
    expect(response.status).toBe(200);
    expect(fixture.users[1]).toEqual(userBefore);
    expect(fixture.updateCalls.map((call) => call.table)).toEqual(["onboarding"]);
    expect(fixture.insertCalls.map((call) => call.table)).toEqual(expect.arrayContaining(["tenants", "audits"]));
    expect(fixture.audits.at(-1)).toMatchObject({ actorId: 99, tenantId: null, action: "UPDATE_ONBOARDING_REQUEST", metadata: { scope: "platform", newStatus: "approved", createdTenantId: expect.any(Number) } });
  });

  it("rejects client-supplied tenant, role, status, and provenance fields", async () => {
    fixture.actor = { id: 99, clerkId: "platform-admin", email: "platform@test.invalid", role: "global_admin", tenantId: null, status: "approved", approvedByClerkId: "owner", approvedAt: new Date() };
    const response = await supertest(app(onboardingRouter)).patch("/api/onboarding/requests/202").send({ status: "approved", tenantId: 2, role: "global_admin", approvedByClerkId: "attacker", approvedAt: "now" });
    expect(response.status).toBe(400);
    expect(fixture.insertCalls).toHaveLength(0);
    expect(fixture.updateCalls).toHaveLength(0);
  });

  it("requires recent authentication for onboarding approval and creates no tenant when stale", async () => {
    fixture.actor = { id: 99, clerkId: "platform-admin", email: "platform@test.invalid", role: "global_admin", tenantId: null, status: "approved" };
    fixture.recent = false;
    const response = await supertest(app(onboardingRouter)).patch("/api/onboarding/requests/202").send({ status: "approved" });
    expect(response.status).toBe(403);
    expect(fixture.tenants).toHaveLength(2);
    expect(fixture.updateCalls).toHaveLength(0);
  });
});

describe("verified member registration provisioning", () => {
  const email = "new-member@test.invalid";
  const body = {
    companyName: "Individual", contactName: "New Member", contactEmail: email,
    businessType: "customer", contactPhone: "530-555-0100", profileImageUploadId: "f2862f21-4f21-48f2-8cad-79bde3f2c2c3",
  };

  beforeEach(() => {
    fixture.actor = { id: 50, clerkId: "clerk-new-member", email, role: "user", tenantId: null, status: "pending" };
    fixture.users = [{ ...fixture.actor }];
    fixture.onboarding = [];
  });

  it("saves the phone and photo on the signed-in pending profile", async () => {
    const response = await supertest(app(onboardingRouter)).post("/api/onboarding/request").send(body);
    expect(response.status).toBe(200);
    expect(fixture.onboarding).toHaveLength(1);
    expect(fixture.users).toHaveLength(1);
    expect(fixture.users[0]).toMatchObject({ id: 50, email, role: "user", status: "pending", contactPhone: body.contactPhone, avatarUrl: `/api/profile-images/${body.profileImageUploadId}` });
  });

  it("treats repeated submissions as idempotent and creates no duplicate account", async () => {
    const server = app(onboardingRouter);
    const first = await supertest(server).post("/api/onboarding/request").send(body);
    const second = await supertest(server).post("/api/onboarding/request").send(body);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.id).toBe(first.body.id);
    expect(fixture.onboarding).toHaveLength(1);
    expect(fixture.users).toHaveLength(1);
  });

  it("rolls back interrupted provisioning and recovers on retry", async () => {
    fixture.failUserUpdate = true;
    const server = app(onboardingRouter);
    expect((await supertest(server).post("/api/onboarding/request").send(body)).status).toBe(500);
    expect(fixture.onboarding).toHaveLength(0);
    expect(fixture.users[0]?.contactPhone).toBeUndefined();
    fixture.failUserUpdate = false;
    expect((await supertest(server).post("/api/onboarding/request").send(body)).status).toBe(200);
    expect(fixture.onboarding).toHaveLength(1);
    expect(fixture.users).toHaveLength(1);
  });

  it("does not provision an unauthenticated or different-email identity", async () => {
    fixture.actor = { id: 51, clerkId: "another-member", email: "different@test.invalid", role: "user", tenantId: null, status: "pending" };
    expect((await supertest(app(onboardingRouter)).post("/api/onboarding/request").send(body)).status).toBe(403);
    fixture.authenticated = false;
    expect((await supertest(app(onboardingRouter)).post("/api/onboarding/request").send(body)).status).toBe(401);
    expect(fixture.onboarding).toHaveLength(0);
    expect(fixture.users).toHaveLength(1);
    expect(fixture.users[0]?.contactPhone).toBeUndefined();
  });
});
