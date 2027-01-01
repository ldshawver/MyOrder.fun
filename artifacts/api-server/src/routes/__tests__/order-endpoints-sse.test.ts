/**
 * Task #12 — Endpoint-level tests for the order routing/hourglass surface.
 *
 * Verifies, via supertest against the mounted Express router:
 *   1. New customer order picks up the 30-minute default hourglass when no
 *      per-order override is supplied (POST /api/orders).
 *   2. Supervisor PATCH /api/orders/:id/eta updates promisedMinutes and
 *      stamps etaAdjustedBySupervisor=true.
 *   3. POST /api/orders/:id/accept emits an `order.updated` SSE event with
 *      reason="accepted" through the in-process event bus.
 *   4. POST /api/orders/:id/mark-ready emits an `order.ready` SSE event.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import supertest from "supertest";
import { GetOrderResponse } from "@workspace/api-zod";

const closureState = vi.hoisted(() => ({ windows: [] as Array<{ startsAt: string; endsAt: string; message: string }> }));
vi.mock("../../lib/storefrontClosures", async importOriginal => {
  const actual = await importOriginal<typeof import("../../lib/storefrontClosures")>();
  return { ...actual, loadStorefrontClosures: async () => ({ windows: closureState.windows, version: 0 }) };
});

const dbState: {
  orders: Array<Record<string, unknown>>;
  users: Array<Record<string, unknown>>;
  shifts: Array<Record<string, unknown>>;
  settings: Array<Record<string, unknown>>;
  tenants: Array<Record<string, unknown>>;
  catalog: Array<Record<string, unknown>>;
  inventoryLocations: Array<Record<string, unknown>>;
  pickupSchedules: Array<Record<string, unknown>>;
  inventoryBalances: Array<Record<string, unknown>>;
  taxSnapshots: Array<Record<string, unknown>>;
  uberQuotes: Array<Record<string, unknown>>;
  checkoutQuotes: Array<Record<string, unknown>>;
  fulfillmentGroups: Array<Record<string, unknown>>;
  disclaimerAcceptances: Array<Record<string, unknown>>;
  auditLogs: Array<Record<string, unknown>>;
  paymentAttempts: Array<Record<string, unknown>>;
  cashLedger: Array<Record<string, unknown>>;
  captures: Array<Record<string, unknown>>;
  webhookEvents: Array<Record<string, unknown>>;
} = { orders: [], users: [], shifts: [], settings: [], tenants: [], catalog: [], inventoryLocations: [], pickupSchedules: [], inventoryBalances: [], taxSnapshots: [], uberQuotes: [], checkoutQuotes: [], fulfillmentGroups: [], disclaimerAcceptances: [], auditLogs: [], paymentAttempts: [], cashLedger: [], captures: [], webhookEvents: [] };

let mockActor: Record<string, unknown> = {};
const reservationMocks = vi.hoisted(() => ({
  reserve: vi.fn(async (_executor: unknown, _tenantId: number, _orderId: number, _productId: number, quantity: string | number) => [{ locationId: 50, locationName: "Storefront", quantity: Number(quantity), remainingStock: 9 }]),
}));

vi.mock("../../lib/inventoryReservations", () => ({
  ensureInventoryReservationsTable: vi.fn(async () => undefined),
  reserveCheckoutInventoryByOrderType: reservationMocks.reserve,
  inspectCheckoutInventoryAvailability: vi.fn(async () => ({ hasInventoryRows: true, available: 10 })),
  confirmInventoryReservationsForOrder: vi.fn(async () => []),
  releaseInventoryReservationsForOrder: vi.fn(async () => 0),
}));

vi.mock("@clerk/express", () => ({
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  getAuth: vi.fn(() => ({ userId: "stub" })),
  clerkClient: { users: {} },
}));

function normalizeTestRole(role: string | undefined) {
  if (role === "global_admin") return "global_admin";
  if (role === "admin") return "admin";
  if (role === "supervisor") return "supervisor";
  if (
    role === "csr" ||
    role === "business_sitter" ||
    role === "sales_rep" ||
    role === "lab_tech" ||
    role === "lab_technician"
  ) return "csr";
  return "user";
}

vi.mock("../../lib/auth", () => ({
  normalizeRole: normalizeTestRole,
  evaluateAccountApproval: (_req: unknown, user: { status?: string; isActive?: boolean }) => ({ allowed: user.status === "approved" && user.isActive !== false }),
  requireAuth: (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
  loadDbUser: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    (req as unknown as { dbUser: Record<string, unknown> }).dbUser = mockActor;
    next();
  },
  requireDbUser: (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
  requireApproved: (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
  requireCustomerCheckoutAccess: (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
  requireRole: (...roles: string[]) => (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const u = (req as unknown as { dbUser?: { role: string } }).dbUser;
    const allowed = roles.map(normalizeTestRole);
    const actorRole = normalizeTestRole(u?.role);
    const hasRole = allowed.includes(actorRole) || (actorRole === "global_admin" && allowed.includes("admin"));
    if (!u || !hasRole) { res.status(403).json({ error: "Forbidden" }); return; }
    next();
  },
  writeAuditLog: vi.fn(async () => {}),
}));

vi.mock("../../lib/singleTenant", () => ({ getHouseTenantId: async () => 1 }));
vi.mock("../../payments/customerCredit", () => ({
  CustomerCreditError: class CustomerCreditError extends Error {
    constructor(public status: number, public code: string, message: string) { super(message); }
  },
  assertCustomerCanOrder: vi.fn(async () => undefined),
  getCustomerCreditBalance: vi.fn(async () => ({ balance: 0, reserved: 0, available: 0, amountOwed: 0 })),
  reserveCustomerCredit: vi.fn(async () => ({ appliedCents: 0 })),
  consumeCustomerCredit: vi.fn(async () => undefined),
  releaseCustomerCredit: vi.fn(async () => undefined),
}));
const uberQuoteCalls: Array<Record<string, unknown>> = [];
let mockUberQuoteSettingsComplete = true;
let mockPickupPhone = "+15555550101";
vi.mock("../../lib/uberDirect", async () => {
  const { UberDirectConfigError, UberPhoneValidationError, normalizeUberPhone } = await vi.importActual<typeof import("../../lib/uberDirect")>("../../lib/uberDirect");
  class UberAddressValidationError extends UberDirectConfigError {}
  class UberDirectApiError extends Error { status = 422; }
  return {
    hasUberDirectConfig: () => true,
    getConfiguredPickupAddress: () => "123 Pickup St, Test City, CA",
    getUberPickupAction: () => "default",
    createUberDeliveryQuote: async (input: Record<string, unknown>) => {
      uberQuoteCalls.push(input);
      return { id: "quote_safe_1", fee: 599, currency_type: "USD", pickup_action: "default", dropoff_eta: new Date(Date.now() + 30 * 60_000).toISOString(), duration: 1800, pickup_duration: 300, expires: new Date(Date.now() + 15 * 60_000).toISOString() };
    },
    normalizeUberAddress: (value: string) => {
      if (value === "3204 Auburn Blvd Sacramento CA 95821") {
        throw new UberAddressValidationError("Add commas after the street address and city. Example: 123 Main St, Sacramento, CA 95814.");
      }
      return { street_address: [value], city: "Test City", state: "CA", zip_code: "94105", country: "US" };
    },
    formatUberAddress: () => "500 Test Street, Test City, CA 94105, US",
    UberDirectConfigError,
    UberPhoneValidationError,
    normalizeUberPhone,
    UberAddressValidationError,
    UberDirectApiError,
  };
});
vi.mock("../../lib/uberDirectConfig", () => ({
  getUberDirectRuntimeConfig: async () => ({ tenantId: 1, environment: "sandbox", customerId: "customer-test", clientId: "client-test", clientSecret: "test-only" }),
  getUberDirectQuoteSettings: async () => mockUberQuoteSettingsComplete ? ({ pickupLocationId: 50, pickupAddress: { street_address: ["123 Synthetic Pickup St"], city: "Test City", state: "CA", zip_code: "94105", country: "US" }, pickupLatitude: 34.000001, pickupLongitude: -118.000001, externalStoreId: "synthetic-store-fixture", pickupWindowMinutes: 20, dropoffWindowMinutes: 60, pickupContact: { name: "Synthetic Store", phone: mockPickupPhone } }) : null,
  getUberDirectPickupContact: async () => null,
  isUberDirectDispatchEnabledForTenant: async () => false,
  verifyUberWebhookSignatureForAnyTenant: async () => false,
}));
vi.mock("../../lib/checkoutNormalizer", async () => {
  const { z } = await import("zod");
  class CheckoutMappingError extends Error {
    public readonly catalogItemId: number;
    public readonly reason: string;
    constructor(catalogItemId: number, reason: string, message?: string) {
      super(message ?? reason);
      this.name = "CheckoutMappingError";
      this.catalogItemId = catalogItemId;
      this.reason = reason;
    }
  }
  return {
    CheckoutMappingError,
    CartLineInput: z
      .object({ catalogItemId: z.number().int().positive(), quantity: z.number().int().positive() })
      .strict(),
    CHECKOUT_TAX_RATE: 0.08,
    normalizeCheckoutCart: async (items: Array<{ catalogItemId: number; quantity: number }> = [{ catalogItemId: 1, quantity: 1 }]) => (items.length ? items : [{ catalogItemId: 1, quantity: 1 }]).map((item) => ({
        catalog_item_id: item.catalogItemId,
        source_type: "local_mapped",
        merchant_brand: "alavont",
        catalog_display_name: "Alavont Internal",
        merchant_name: "Test LC",
        merchant_sku: `LC-${item.catalogItemId}`,
        display_name: "Safe Item",
        display_description: "Safe description",
        display_category: dbState.catalog.find(product => product.id === item.catalogItemId)?.category ?? "Safe category",
        display_image: "safe.png",
        merchant_brand_name: "Safe Brand",
        marketing_copy: "Safe copy",
        customer_safe_name: "Safe Item",
        customer_safe_description: "Safe description",
        customer_safe_category: "Safe category",
        customer_safe_image: "safe.png",
        upsell_copy: null,
        promo_badges: [],
        receipt_alavont_name: "Alavont Internal",
        receipt_lucifer_name: "Test LC",
        merchant_image_url: null,
        unit_price: 10,
        quantity: item.quantity,
        line_subtotal: 10 * item.quantity,
        alavont_id: null,
        woo_product_id: null,
        woo_variation_id: null,
        lab_name: null,
        receipt_name: null,
        label_name: null,
      })),
    computeBaseCheckoutTotals: (lines: Array<{ line_subtotal: number }>) => {
      const subtotal = lines.reduce((s, l) => s + l.line_subtotal, 0);
      return { subtotal, taxableSubtotal: subtotal, nonTaxableSubtotal: 0, tax: 0, total: subtotal, taxRate: 0, taxMode: "added", taxJurisdiction: "PENDING_TENDER", taxConfigurationId: -1 };
    },
    computeCheckoutTotals: (lines: Array<{ line_subtotal: number }>) => {
      const subtotal = lines.reduce((s, l) => s + l.line_subtotal, 0);
      const tax = parseFloat((subtotal * 0.08).toFixed(2));
      return { subtotal, taxableSubtotal: subtotal, nonTaxableSubtotal: 0, tax, total: subtotal + tax, taxRate: 0.08, taxMode: "added" };
    },
    getCheckoutTaxSettings: async () => ({ taxRate: 0.08, taxMode: "added", taxJurisdiction: "Synthetic test", taxConfigurationId: 1 }),
    buildMerchantPayloadLines: () => [],
    buildReceiptLines: () => [],
  };
});
vi.mock("../../lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../lib/checkoutConversionGate", async () => {
  const actual = await vi.importActual<typeof import("../../lib/checkoutConversionGate")>("../../lib/checkoutConversionGate");
  return {
    ...actual,
    requireVerifiedCheckoutConversion: vi.fn(async (input: { checkoutConversionToken?: unknown; snapshot?: unknown; requestedItems: Array<{ catalogItemId: number; quantity: number }> }) => {
      if (!input.checkoutConversionToken || !input.snapshot) throw new actual.CheckoutConversionRequiredError();
      const lines = await import("../../lib/checkoutNormalizer").then((m) => m.normalizeCheckoutCart(input.requestedItems));
      const totals = await import("../../lib/checkoutNormalizer").then((m) => m.computeCheckoutTotals(lines));
      return { lines, totals, conversionExpiresAt: new Date(Date.now() + 15 * 60_000), snapshot: input.snapshot };
    }),
  };
});

vi.mock("@workspace/db", () => {
  type Pred = ((row: Record<string, unknown>) => boolean) | null;
  const ordersTable = { __t: "orders", id: "id", tenantId: "tenantId", customerId: "customerId", assignedCsrUserId: "assignedCsrUserId", assignedShiftId: "assignedShiftId", routeSource: "routeSource", routedTo: "routedTo", routedAt: "routedAt", acceptedAt: "acceptedAt", estimatedReadyAt: "estimatedReadyAt", status: "status", fulfillmentStatus: "fulfillmentStatus", paymentIntentId: "paymentIntentId" };
  const usersTable = { __t: "users", id: "id", role: "role", firstName: "firstName", lastName: "lastName", email: "email", contactPhone: "contactPhone", notificationPreferences: "notificationPreferences" };
  const labTechShiftsTable = { __t: "shifts", id: "id", tenantId: "tenantId", techId: "techId", status: "status", boxAssignmentId: "boxAssignmentId", clockedInAt: "clockedInAt" };
  const adminSettingsTable = { __t: "admin_settings", tenantId: "tenantId", enabledProcessors: "enabledProcessors", cashDiscountEnabled: "cashDiscountEnabled", cashDiscountType: "cashDiscountType", cashDiscountValue: "cashDiscountValue", shiftLocationOptions: "shiftLocationOptions" };
  const customerDisclaimerAcceptancesTable = { __t: "customer_disclaimer_acceptances", tenantId: "tenantId", userId: "userId", disclaimerVersion: "disclaimerVersion" };
  const tenantsTable = { __t: "tenants", id: "id", name: "name", settings: "settings" };
  const orderItemsTable = { __t: "order_items", orderId: "orderId", catalogItemId: "catalogItemId" };
  const catalogItemsTable = { __t: "catalog", id: "id", tenantId: "tenantId" };
  const inventoryLocationsTable = { __t: "inventory_locations", id: "id", tenantId: "tenantId", name: "name", type: "type", isActive: "isActive", csrBoxId: "csrBoxId" };
  const locationPickupSchedulesTable = { __t: "pickup_schedules", tenantId: "tenantId", locationId: "locationId" };
  const inventoryBalancesTable = { __t: "inventory_balances", id: "id", tenantId: "tenantId", productId: "productId", locationId: "locationId", quantityOnHand: "quantityOnHand", inventoryKind: "inventoryKind", isSellable: "isSellable", quarantinedAt: "quarantinedAt", quarantinedByUserId: "quarantinedByUserId", quarantineReason: "quarantineReason" };
  const csrBoxesTable = { __t: "csr_boxes", id: "id", tenantId: "tenantId", slug: "slug", isActive: "isActive" };
  const generalQueueCashSessionsTable = { __t: "general_queue_cash_sessions", tenantId: "tenantId", status: "status", openedAt: "openedAt" };
  const orderTaxSnapshotsTable = { __t: "order_tax_snapshots", id: "id", tenantId: "tenantId", orderId: "orderId" };
  const uberDeliveryQuotesTable = { __t: "uber_quotes", id: "id", tenantId: "tenantId", customerId: "customerId", status: "status", expiresAt: "expiresAt" };
  const checkoutQuotesTable = { __t: "checkout_quotes", id: "id", tenantId: "tenantId", customerId: "customerId", status: "status", expiresAt: "expiresAt" };
  const orderFulfillmentGroupsTable = { __t: "fulfillment_groups", id: "id", tenantId: "tenantId", orderId: "orderId", status: "status", provider: "provider" };
  const carrierQuotesTable = { __t: "carrier_quotes", id: "id", tenantId: "tenantId", customerId: "customerId", status: "status", expiresAt: "expiresAt" };
  const auditLogsTable = { __t: "audit_logs" };
  const digitalCheckoutAttemptsTable = { __t: "digital_checkout_attempts", id: "id", tenantId: "tenantId", customerId: "customerId", state: "state" };
  const paymentAttemptsTable = { __t: "payment_attempts", providerOrderId: "providerOrderId", providerEnvironment: "providerEnvironment", fundingSource: "fundingSource", id: "id", tenantId: "tenantId", orderId: "orderId", state: "state", failureClass: "failureClass", reconciliationState: "reconciliationState" };
  const paymentCapturesTable = { __t: "payment_captures", providerCaptureId: "providerCaptureId", state: "state", id: "id", tenantId: "tenantId", paymentAttemptId: "paymentAttemptId" };
  const paymentWebhookEventsTable = { __t: "webhook_events", id: "id", tenantId: "tenantId", paymentAttemptId: "paymentAttemptId", providerCaptureId: "providerCaptureId", eventType: "eventType", processingState: "processingState" };
  const cashLedgerEntriesTable = { __t: "cash_ledger", id: "id", tenantId: "tenantId", orderId: "orderId", idempotencyKey: "idempotencyKey" };
  const orderItems: Array<Record<string, unknown>> = [];

  function tableFor(t: { __t: string }): Array<Record<string, unknown>> {
    if (t.__t === "orders") return dbState.orders;
    if (t.__t === "users") return dbState.users;
    if (t.__t === "shifts") return dbState.shifts;
    if (t.__t === "admin_settings") return dbState.settings;
    if (t.__t === "tenants") return dbState.tenants;
    if (t.__t === "order_items") return orderItems;
    if (t.__t === "catalog") return dbState.catalog;
    if (t.__t === "inventory_locations") return dbState.inventoryLocations;
    if (t.__t === "pickup_schedules") return dbState.pickupSchedules;
    if (t.__t === "inventory_balances") return dbState.inventoryBalances;
    if (t.__t === "csr_boxes") return [{ id: 71, tenantId: 1, slug: "sales-box-1", isActive: true }];
    if (t.__t === "general_queue_cash_sessions") return [];
    if (t.__t === "customer_disclaimer_acceptances") return dbState.disclaimerAcceptances;
    if (t.__t === "order_tax_snapshots") return dbState.taxSnapshots;
    if (t.__t === "uber_quotes") return dbState.uberQuotes;
    if (t.__t === "checkout_quotes") return dbState.checkoutQuotes;
    if (t.__t === "fulfillment_groups") return dbState.fulfillmentGroups;
    if (t.__t === "audit_logs") return dbState.auditLogs;
    if (t.__t === "digital_checkout_attempts") return []; // no active digital attempt in these legacy/cash route fixtures
    if (t.__t === "payment_attempts") return dbState.paymentAttempts;
    if (t.__t === "payment_captures") return dbState.captures;
    if (t.__t === "webhook_events") return dbState.webhookEvents;
    if (t.__t === "cash_ledger") return dbState.cashLedger;
    return [];
  }

  function matchesPredicate(row: Record<string, unknown>, predicate: unknown): boolean {
    if (!predicate) return true;
    if (Array.isArray(predicate)) return predicate.every((p) => matchesPredicate(row, p));
    const p = predicate as { col?: string; val?: unknown; vals?: unknown[]; op?: string; text?: string; values?: unknown[] };
    if (p.text?.includes("checkoutConversionToken")) {
      return (row.checkoutConversionSnapshot as { checkoutConversionToken?: unknown } | undefined)?.checkoutConversionToken === p.values?.at(-1);
    }
    if (p.vals) return p.vals.includes(row[p.col ?? ""]);
    if (p.op === "lt" && p.col) return Number(row[p.col]) < Number(p.val);
    if (p.op === "gt" && p.col) return row[p.col] instanceof Date && p.val instanceof Date && row[p.col] > p.val;
    if (p.col) return row[p.col] === p.val;
    return true;
  }

  const select = vi.fn((cols?: Record<string, unknown>) => {
    let pred: Pred = null;
    let target: { __t: string } | null = null;
    let joinUsers = false;
    const chain: Record<string, unknown> = {};
    chain.from = vi.fn((t: { __t: string }) => { target = t; return chain; });
    chain.innerJoin = vi.fn((t: { __t: string }) => { joinUsers = t.__t === "users"; return chain; });
    chain.where = vi.fn((p: unknown) => {
      pred = (row) => matchesPredicate(row, p);
      return chain;
    });
    const resolveRows = () => {
      if (!target) return [];
      const rows = tableFor(target)
        .map((row) => {
          if (!joinUsers || target?.__t !== "shifts") return row;
          const user = dbState.users.find((candidate) => candidate.id === row.techId) ?? {};
          return {
            ...row,
            userId: row.techId,
            shiftId: row.id,
            userTenantId: user.tenantId,
            userIsActive: user.isActive,
            userStatus: user.status,
            role: user.role,
          };
        })
        .filter(r => pred ? pred(r) : true);
      if (!cols) return rows;
      if (joinUsers && target.__t === "shifts") {
        return rows.map((row) => Object.fromEntries(
          Object.keys(cols).map((alias) => [alias, row[alias]]),
        ));
      }
      return rows.map((row) => Object.fromEntries(
        Object.entries(cols).map(([alias, column]) => [alias, row[String(column)]]),
      ));
    };
    chain.orderBy = vi.fn(() => {
      // orderBy is chainable (e.g. .orderBy().limit()) but also awaitable
      const p = Promise.resolve(resolveRows()) as unknown as Record<string, unknown>;
      p.limit = vi.fn((n: number) => Promise.resolve(resolveRows().slice(0, n)));
      p.for = vi.fn(() => Promise.resolve(resolveRows()));
      return p;
    });
    chain.limit = vi.fn(() => Promise.resolve(resolveRows()));
    chain.groupBy = vi.fn(() => Promise.resolve([]));
    chain.for = vi.fn(() => chain);
    void cols;
    (chain as Record<string, unknown>).then = (resolve: (v: unknown) => unknown) =>
      resolve(resolveRows());
    return chain;
  });

  const insert = vi.fn((t: { __t: string }) => ({
    values: (vals: Record<string, unknown>) => {
      if (t.__t === "audit_logs") {
        dbState.auditLogs.push({ id: dbState.auditLogs.length + 1, ...vals });
        return Promise.resolve();
      }
      if (t.__t === "checkout_quotes") {
        dbState.checkoutQuotes.push({ createdAt: new Date(), status: "quoted", ...vals });
        return Promise.resolve();
      }
      return {
        returning: async () => {
          const now = new Date();
          const row = {
            id: tableFor(t).length + 100,
            createdAt: now, updatedAt: now,
            notes: "", paymentStatus: "unpaid",
            ...vals,
          };
          if (row.notes === null) row.notes = "";
          tableFor(t).push(row);
          return [row];
        },
      };
    },
  }));

  const update = vi.fn((t: { __t: string }) => {
    let setVals: Record<string, unknown> = {};
    let pred: Pred = null;
    const chain: Record<string, unknown> = {};
    chain.set = vi.fn((v: Record<string, unknown>) => { setVals = v; return chain; });
    chain.where = vi.fn((p: unknown) => {
      pred = (row) => matchesPredicate(row, p);
      return chain;
    });
    const apply = () => {
      const out: Array<Record<string, unknown>> = [];
      for (const row of tableFor(t)) {
        if (pred && pred(row)) {
          Object.assign(row, setVals);
          out.push(row);
        }
      }
      return out;
    };
    chain.returning = vi.fn(async () => apply());
    chain.then = (resolve: (rows: Array<Record<string, unknown>>) => unknown) => Promise.resolve(apply()).then(resolve);
    return chain;
  });

  const checkoutOptionRow = {
    optionId: 17,
    inventoryItemId: 1,
    inventoryCatalogItemId: 1,
    consumptionQuantity: "1",
    locationEvaluation: "COMBINED_LOCATIONS",
    productName: "Test product",
    label: "Standard",
    optionValues: {},
    sku: "TEST-1",
    barcode: null,
    wooProductId: null,
    wooVariationId: null,
    baseUnit: "unit",
  };
  const execute = vi.fn((query: { text?: string }) => {
    const text = query?.text ?? "";
    if (text.includes('SELECT co.id AS "optionId"')) return Promise.resolve({ rows: [checkoutOptionRow] });
    return Promise.resolve({ rows: [{ id: "test-event", version: 1 }] });
  });

  return {
    db: { execute, select, insert, update, delete: vi.fn(), transaction: vi.fn(async (fn) => fn({ select, insert, update, execute })) },
    ordersTable, usersTable, labTechShiftsTable, adminSettingsTable, tenantsTable, orderItemsTable, catalogItemsTable, inventoryLocationsTable, locationPickupSchedulesTable, inventoryBalancesTable, csrBoxesTable, generalQueueCashSessionsTable, customerDisclaimerAcceptancesTable, orderTaxSnapshotsTable, uberDeliveryQuotesTable, checkoutQuotesTable, orderFulfillmentGroupsTable, carrierQuotesTable, auditLogsTable, digitalCheckoutAttemptsTable, paymentAttemptsTable, paymentCapturesTable, paymentWebhookEventsTable, cashLedgerEntriesTable,
    orderNotesTable: { __t: "order_notes" },
  };
});

vi.mock("drizzle-orm", () => ({
  eq: vi.fn((col, val) => ({ col, val })),
  gt: vi.fn((col, val) => ({ col, val, op: "gt" })),
  lt: vi.fn((col, val) => ({ col, val, op: "lt" })),
  and: vi.fn((...a) => a),
  isNull: vi.fn((col) => ({ col, val: null })),
  inArray: vi.fn((col, vals) => ({ col, vals })),
  asc: vi.fn((c) => c),
  desc: vi.fn((c) => c),
  sql: Object.assign(vi.fn((parts: TemplateStringsArray, ...values: unknown[]) => ({ text: parts.join("?"), values })), { raw: vi.fn() }),
}));

import ordersRouter from "../orders";
import { db, orderItemsTable } from "@workspace/db";
import {
  publishOrderEvent as _pub,
  subscribe,
  _resetBus,
  type OrderEvent,
} from "../../lib/orderEvents";
void _pub;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as Record<string, unknown>).log = {
      info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
    };
    next();
  });
  app.use("/api", ordersRouter);
   
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error("TEST ERR:", err.stack);
    res.status(500).json({ err: err.message, stack: err.stack });
  });
  return app;
}


const convertedItems = [{ catalogItemId: 1, quantity: 1 }];
const alavontShapedSkuRegressionItems = [{ catalogItemId: 440, quantity: 1 }];
const checkoutConfirmation = {
  acceptedAllSalesFinal: true,
  confirmedAt: "2026-06-24T00:00:00.000Z",
  legalDisclaimerText: "All sales are final.",
};

async function convertedCheckoutPayload(app = buildApp(), couponCode?: string, items = convertedItems) {
  const converted = await supertest(app)
    .post("/api/cart/convert")
    .send({ items, confirmation: checkoutConfirmation });
  expect(converted.status, converted.text).toBe(200);
  const quote = await supertest(app)
    .post("/api/checkout/quote")
    .send({ items, paymentMethod: "cash", couponCode });
  expect(quote.status, quote.text).toBe(200);
  const { conversionToken, ...checkoutConversionSnapshot } = converted.body as Record<string, unknown> & { conversionToken: string };
  return {
    items,
    checkoutConfirmation: { ...checkoutConfirmation, paymentMethod: "cash", checkoutTaxQuoteToken: quote.body.checkoutTaxQuoteToken },
    checkoutConversionToken: conversionToken,
    checkoutConversionSnapshot,
  };
}

async function createConvertedOrder(app = buildApp()) {
  const payload = await convertedCheckoutPayload(app);
  const res = await supertest(app)
    .post("/api/orders")
    .send({ ...payload, notes: "" });
  expect([200, 201]).toContain(res.status);
  return dbState.orders[0]!;
}

function captureEvents(role: string, userId: number): { received: OrderEvent[]; teardown: () => void } {
  const received: OrderEvent[] = [];
  const fakeRes = {
    write: vi.fn((s: string) => {
      const m = s.match(/^data: (.+)\n\n$/);
      if (m) {
        try { received.push(JSON.parse(m[1]!) as OrderEvent); } catch { /* */ }
      }
      return true;
    }),
  } as unknown as import("express").Response;
  const teardown = subscribe({ res: fakeRes, tenantId: 1, userId, role });
  return { received, teardown };
}

beforeEach(() => {
  // The server-priced checkout plan resolves the selected catalogue option
  // before opening its order transaction. Keep this in-memory route fixture
  // aligned with that production query after each test resets mock behavior.
  vi.mocked(db.execute).mockImplementation(async (query) => {
    const text = (query as { text?: string }).text ?? "";
    if (text.includes('SELECT co.id AS "optionId"')) {
      return {
        rows: [{
          optionId: 17,
          inventoryItemId: 1,
          inventoryCatalogItemId: 1,
          consumptionQuantity: "1",
          locationEvaluation: "COMBINED_LOCATIONS",
        }],
      } as never;
    }
    return { rows: [{ id: "test-event", version: 1 }] } as never;
  });
  closureState.windows = [];
  dbState.orders = [];
  dbState.auditLogs = [];
  dbState.paymentAttempts = [];
  dbState.cashLedger = [];
  dbState.captures = [];
  dbState.webhookEvents = [];
  dbState.users = [
    { id: 5, clerkId: "cust", email: "c@x.com", firstName: "Cust", lastName: "A", contactPhone: "+15555550102", role: "user", status: "approved", tenantId: 1 },
    { id: 7, clerkId: "csr", email: "csr@x.com", firstName: "Cs", lastName: "R", role: "csr", status: "approved", isActive: true, tenantId: 1 },
    { id: 9, clerkId: "admin", email: "admin@x.com", firstName: "Ad", lastName: "Min", role: "admin", status: "approved", isActive: true, tenantId: 1 },
  ];
  dbState.shifts = [];
  dbState.settings = [{
    id: 1, tenantId: 1, orderRoutingRule: "round_robin", defaultEtaMinutes: 30, customerDisclaimerVersion: 1, enabledProcessors: ["cash", "paypal"],
  }];
  dbState.tenants = [{ id: 1, name: "Test Tenant" }];
  dbState.catalog = [{ id: 1, name: "Alavont Internal", price: "10.00", isAvailable: true, tenantId: 1 }];
  dbState.inventoryLocations = [{ id: 50, tenantId: 1, name: "Storefront", type: "storefront", isActive: true, csrBoxId: null }];
  dbState.pickupSchedules = [{
    id: 80,
    tenantId: 1,
    locationId: 50,
    timeZone: "UTC",
    weeklyHours: [0, 1, 2, 3, 4, 5, 6].map(dayOfWeek => ({ dayOfWeek, intervals: [{ open: "00:00", close: "23:59" }] })),
    exceptions: [],
    slotMinutes: 30,
    maxAdvanceDays: 14,
    version: 1,
    updatedAt: new Date("2026-10-30T00:00:00.000Z"),
  }];
  dbState.inventoryBalances = [{ id: 60, tenantId: 1, productId: 1, locationId: 50, quantityOnHand: 10, inventoryKind: "sellable_catalog", isSellable: true, quarantinedAt: null }];
  dbState.uberQuotes = [];
  dbState.checkoutQuotes = [];
  dbState.fulfillmentGroups = [];
  dbState.disclaimerAcceptances = [{ id: 70, tenantId: 1, userId: 5, disclaimerVersion: 1, acceptedAt: new Date() }];
  mockActor = {};
  reservationMocks.reserve.mockClear();
  uberQuoteCalls.length = 0;
  mockUberQuoteSettingsComplete = true;
  mockPickupPhone = "+15555550101";
  _resetBus();
});

describe("cart quantity availability", () => {
  it("validates the desired quantity for the selected option through the inventory gate", async () => {
    mockActor = dbState.users[0]!;
    const api = supertest(buildApp());
    vi.mocked(db.execute).mockImplementation(async (query) => {
      const text = (query as { text?: string }).text ?? "";
      const rows = text.includes('SELECT co.catalog_item_id AS "catalogItemId"') ? [{ catalogItemId: 1 }]
        : text.includes('SELECT ii.catalog_item_id AS "inventoryCatalogItemId"') ? [{ inventoryCatalogItemId: 1, consumptionQuantity: "1" }]
        : [];
      return { rows } as never;
    });
    try {
      const available = await api.post("/api/cart/availability").send({ optionId: 17, quantity: 5 });
      expect(available.status, available.text).toBe(200);
      expect(available.body.available).toBe(true);

      const unavailable = await api.post("/api/cart/availability").send({ optionId: 17, quantity: 11 });
      expect(unavailable.status, unavailable.text).toBe(409);
      expect(unavailable.body.error).toContain("enough local inventory");
    } finally {
      vi.mocked(db.execute).mockResolvedValue(undefined as never);
    }
    const malformed = await api.post("/api/cart/availability").send({ optionId: 17, catalogItemId: 1, quantity: 5 });
    expect(malformed.status, malformed.text).toBe(400);
  });
});

describe("checkout conversion enforcement on order/provider API routes", () => {
  it("quotes and persists the Pharmacy coupon from server-owned catalog and quote data", async () => {
    mockActor = dbState.users[0]!;
    const app = buildApp();
    const unavailable = await supertest(app).post("/api/checkout/quote")
      .send({ items: convertedItems, paymentMethod: "cash", couponCode: "PHARMACY1" });
    expect(unavailable.status).toBe(422);
    dbState.catalog[0]!.category = "Pharmacy";
    const payload = await convertedCheckoutPayload(app, " pharmacy1 ", [{ catalogItemId: 1, quantity: 5 }]);
    expect(dbState.checkoutQuotes[0]?.quoteSnapshot).toMatchObject({ coupon: { code: "PHARMACY1", amountCents: 500 } });
    const response = await supertest(app).post("/api/orders").send(payload);
    expect(response.status, response.text).toBe(201);
    expect(dbState.orders[0]).toMatchObject({
      grossSubtotal: "50.00", discountTotal: "5.00", total: "45.00",
      taxSnapshot: { coupon: { code: "PHARMACY1", amountCents: 500 }, lineTaxAllocations: [{ discountCents: 500 }] },
    });
  });

  it("allows checkout without a discount when the saved coupon is not yet eligible", async () => {
    mockActor = dbState.users[0]!;
    const response = await supertest(buildApp()).post("/api/checkout/quote")
      .send({ items: convertedItems, paymentMethod: "cash", couponCode: "PHARMACY1", applyCouponIfEligible: true });
    expect(response.status, response.text).toBe(200);
    expect(response.body).toMatchObject({ merchandiseSubtotal: 10, couponPending: true });
    expect(response.body.coupon).toBeUndefined();
  });

  it("rejects a coupon quote when the current catalog no longer qualifies", async () => {
    mockActor = dbState.users[0]!;
    const app = buildApp();
    dbState.catalog[0]!.category = "Pharmacy";
    const payload = await convertedCheckoutPayload(app, "PHARMACY1", [{ catalogItemId: 1, quantity: 5 }]);
    dbState.catalog[0]!.category = "Other";
    const response = await supertest(app).post("/api/orders").send(payload);
    expect(response.status, response.text).toBe(409);
    expect(dbState.orders).toHaveLength(0);
  });

  it("rejects client-selected fulfillment locations on order creation", async () => {
    mockActor = dbState.users[0]!;
    const app = buildApp();
    const payload = await convertedCheckoutPayload(app);
    const response = await supertest(app).post("/api/orders").send({ ...payload, locationId: 999 });
    expect(response.status).toBe(400);
    expect(dbState.orders).toHaveLength(0);
  });

  it("keeps customer order history scoped to the authenticated tenant and customer despite modified IDs", async () => {
    mockActor = dbState.users[0]!;
    dbState.orders.push(
      { id: 92, tenantId: 1, customerId: 5, status: "confirmed", createdAt: new Date("2026-01-01T00:00:00Z"), total: "10.00" },
      { id: 93, tenantId: 1, customerId: 99, status: "confirmed", createdAt: new Date("2026-01-02T00:00:00Z"), total: "20.00" },
      { id: 94, tenantId: 2, customerId: 5, status: "confirmed", createdAt: new Date("2026-01-03T00:00:00Z"), total: "30.00" },
    );

    const app = buildApp();
    expect((await supertest(app).get("/api/orders?tenantId=2")).status).toBe(403);
    const history = await supertest(app).get("/api/orders?tenantId=1&customerId=99");
    expect(history.status).toBe(200);
    expect(history.body.orders).toEqual([]);

    expect((await supertest(app).get("/api/orders/93")).status).toBe(404);
    expect((await supertest(app).get("/api/orders/94")).status).toBe(404);
  });

  it("hides courier status from another customer and another tenant", async () => {
    mockActor = dbState.users[0]!;
    dbState.orders.push({ id: 91, tenantId: 1, customerId: 99, deliveryMethod: "uber_direct" });
    const app = buildApp();
    expect((await supertest(app).get("/api/orders/91/courier")).status).toBe(404);
    dbState.orders[0] = { id: 91, tenantId: 2, customerId: 5, deliveryMethod: "uber_direct" };
    expect((await supertest(app).get("/api/orders/91/courier")).status).toBe(404);
  });

  it("offers enabled Cash but marks PayPal unavailable when the provider is disabled", async () => {
    mockActor = dbState.users[0]!;
    const converted = await supertest(buildApp())
      .post("/api/cart/convert")
      .send({ items: convertedItems, confirmation: checkoutConfirmation });

    expect(converted.status, converted.text).toBe(200);
    expect(converted.body.converted.paymentMethods).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "cash" }),
      expect.objectContaining({ id: "paypal", available: false }),
    ]));
  });

  it("omits Cash when the tenant disables it and rejects a forged Cash checkout", async () => {
    mockActor = dbState.users[0]!;
    dbState.settings[0]!.enabledProcessors = ["paypal"];
    const converted = await supertest(buildApp())
      .post("/api/cart/convert")
      .send({ items: convertedItems, confirmation: checkoutConfirmation });
    expect(converted.status, converted.text).toBe(200);
    expect(converted.body.converted.paymentMethods).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: "cash" })]));

    const conversionToken = converted.body.conversionToken as string;
    const checkoutConversionSnapshot = { ...converted.body } as Record<string, unknown>;
    for (const field of ["conversionToken", "checkoutConversionToken", "conversionExpiresAt", "snapshotHash"]) delete checkoutConversionSnapshot[field];
    const order = await supertest(buildApp()).post("/api/orders").send({
      items: convertedItems,
      checkoutConversionToken: conversionToken,
      checkoutConversionSnapshot,
      checkoutConfirmation: { ...checkoutConfirmation, paymentMethod: "cash" },
    });
    expect(order.status).toBe(422);
    expect(dbState.orders).toHaveLength(0);
  });

  it("rejects PayPal order creation while global payment configuration is disabled", async () => {
    mockActor = dbState.users[0]!;
    const converted = await supertest(buildApp())
      .post("/api/cart/convert")
      .send({ items: convertedItems, confirmation: checkoutConfirmation });
    const conversionToken = converted.body.conversionToken as string;
    const checkoutConversionSnapshot = { ...converted.body } as Record<string, unknown>;
    for (const field of ["conversionToken", "checkoutConversionToken", "conversionExpiresAt", "snapshotHash"]) delete checkoutConversionSnapshot[field];
    const order = await supertest(buildApp()).post("/api/orders").send({
      items: convertedItems,
      checkoutConversionToken: conversionToken,
      checkoutConversionSnapshot,
      checkoutConfirmation: { ...checkoutConfirmation, paymentMethod: "paypal" },
    });
    expect(order.status).toBe(422);
    expect(order.body.error).toMatch(/PayPal checkout is unavailable/);
    expect(dbState.orders).toHaveLength(0);
  });

  it("returns no selectable pickup slots during a store closure", async () => {
    mockActor = dbState.users[0]!;
    const app = buildApp();
    const before = await supertest(app).get("/api/orders/pickup-availability");
    expect(before.status, before.text).toBe(200);
    expect(before.body.locations[0].slots.length).toBeGreaterThan(0);

    closureState.windows = [{
      startsAt: new Date(Date.now() - 60_000).toISOString(),
      endsAt: new Date(Date.now() + 60_000).toISOString(),
      message: "Closed for Thanksgiving",
    }];
    const closed = await supertest(app).get("/api/orders/pickup-availability");
    expect(closed.status, closed.text).toBe(200);
    expect(closed.body.locations[0]).toMatchObject({
      configured: true, openNow: false, immediateAvailable: false, message: "Closed for Thanksgiving", slots: [],
    });
  });

  it("rejects checkout after a supervisor closes the store, even with a previously issued quote", async () => {
    mockActor = dbState.users[0]!;
    const app = buildApp();
    const payload = await convertedCheckoutPayload(app);
    closureState.windows = [{ startsAt: new Date(Date.now() - 60_000).toISOString(),
      endsAt: new Date(Date.now() + 60_000).toISOString(), message: "We’re closed for the holidays." }];
    const result = await supertest(app).post("/api/orders").send(payload);
    expect(result.status, result.text).toBe(409);
    expect(result.body).toMatchObject({ code: "STOREFRONT_CLOSED", error: "We’re closed for the holidays." });
    expect(dbState.orders).toHaveLength(0);
  });

  it("POST /api/cart/convert returns conversionToken and POST /api/orders accepts converted Cash checkout", async () => {
    mockActor = dbState.users[0]!;
    const app = buildApp();
    const converted = await supertest(app)
      .post("/api/cart/convert")
      .send({ items: convertedItems, confirmation: checkoutConfirmation });

    expect(converted.status, converted.text).toBe(200);
    expect(converted.body.conversionToken).toEqual(expect.any(String));
    const quote = await supertest(app).post("/api/checkout/quote").send({ items: convertedItems, paymentMethod: "cash" });
    expect(quote.status, quote.text).toBe(200);

    const { conversionToken, checkoutConversionToken, conversionExpiresAt, snapshotHash, ...checkoutConversionSnapshot } = converted.body as Record<string, unknown> & { conversionToken: string };
    const res = await supertest(app)
      .post("/api/orders")
      .send({
        items: convertedItems,
        notes: "",
        paymentMethod: "cash",
        selectedPaymentMethod: "cash",
        checkoutConversionToken: conversionToken,
        checkoutConversionSnapshot,
        checkoutConfirmation: { ...checkoutConfirmation, paymentMethod: "cash", checkoutTaxQuoteToken: quote.body.checkoutTaxQuoteToken },
      });

    expect([200, 201]).toContain(res.status);
    expect(dbState.orders).toHaveLength(1);
    expect(reservationMocks.reserve).toHaveBeenCalledWith(expect.anything(), 1, expect.any(Number), 1, "1.000000", "ONLINE", expect.any(Number), "COMBINED_LOCATIONS");
    expect(dbState.orders[0]).toEqual(expect.objectContaining({ paymentMethod: "cash", paymentStatus: "unpaid" }));
    expect(checkoutConversionToken).toEqual(expect.any(String));
    expect(conversionExpiresAt).toEqual(expect.any(String));
    expect(snapshotHash).toEqual(expect.any(String));
  });


  it("POST /api/cart/convert accepts catalogItemId 440 and POST /api/orders creates Cash order with safe merchant SKU", async () => {
    mockActor = dbState.users[0]!;
    const app = buildApp();
    dbState.catalog.push({ id: 440, name: "Catalog 440", price: "10.00", isAvailable: true, tenantId: 1 });
    dbState.inventoryBalances.push({ id: 61, tenantId: 1, productId: 440, locationId: 50, quantityOnHand: 10, inventoryKind: "sellable_catalog", isSellable: true, quarantinedAt: null });
    const converted = await supertest(app)
      .post("/api/cart/convert")
      .send({ items: alavontShapedSkuRegressionItems, confirmation: checkoutConfirmation });

    expect(converted.status, converted.text).toBe(200);
    expect(converted.body.cartSnapshot[0].merchantSku).toBe("LC-440");
    expect(converted.body.cartSnapshot[0].merchantSku).not.toMatch(/ALV|ALAVONT/i);
    const quote = await supertest(app).post("/api/checkout/quote").send({ items: alavontShapedSkuRegressionItems, paymentMethod: "cash" });
    expect(quote.status, quote.text).toBe(200);

    const { conversionToken, checkoutConversionToken, conversionExpiresAt, snapshotHash, ...checkoutConversionSnapshot } = converted.body as Record<string, unknown> & { conversionToken: string };
    const order = await supertest(app)
      .post("/api/orders")
      .send({
        items: alavontShapedSkuRegressionItems,
        notes: "",
        paymentMethod: "cash",
        selectedPaymentMethod: "cash",
        checkoutConversionToken: conversionToken,
        checkoutConversionSnapshot,
        checkoutConfirmation: { ...checkoutConfirmation, paymentMethod: "cash", checkoutTaxQuoteToken: quote.body.checkoutTaxQuoteToken },
      });

    expect([200, 201], order.text).toContain(order.status);
    expect(dbState.orders).toHaveLength(1);
    expect(dbState.orders[0]).toEqual(expect.objectContaining({ paymentMethod: "cash", paymentStatus: "unpaid" }));
    expect(checkoutConversionToken).toEqual(expect.any(String));
    expect(conversionExpiresAt).toEqual(expect.any(String));
    expect(snapshotHash).toEqual(expect.any(String));
  });

  it("POST /api/orders rejects unconverted carts with 422", async () => {
    mockActor = dbState.users[0]!;
    const res = await supertest(buildApp())
      .post("/api/orders")
      .send({
        items: [{ catalogItemId: 1, quantity: 1 }],
        checkoutConfirmation: { acceptedAllSalesFinal: true, confirmedAt: new Date().toISOString(), legalDisclaimerText: "All sales are final.", paymentMethod: "cash" },
      });

    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/prepared/i);
  });

  it("POST /api/orders/delivery-quote rejects unconverted provider payloads with 422", async () => {
    mockActor = dbState.users[0]!;
    const res = await supertest(buildApp())
      .post("/api/orders/delivery-quote")
      .send({ items: [{ catalogItemId: 1, quantity: 1 }], dropoffAddress: "456 Dropoff St, Test City, CA", pickupLocationId: 50 });

    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/prepared/i);
    expect(uberQuoteCalls).toHaveLength(0);
  });

  it("POST /api/orders/delivery-quote accepts converted carts and sends Safe provider payload fields only", async () => {
    mockActor = dbState.users[0]!;
    const items = [{ catalogItemId: 1, quantity: 1 }];
    const confirmation = { acceptedAllSalesFinal: true as const, confirmedAt: new Date().toISOString(), legalDisclaimerText: "All sales are final." };
    const preview = await supertest(buildApp()).post("/api/orders/preview-conversion").send({ items, confirmation });
    expect(preview.status).toBe(200);

    const res = await supertest(buildApp())
      .post("/api/orders/delivery-quote")
      .send({
        items,
        dropoffAddress: "456 Dropoff St, Test City, CA",
        checkoutConversionToken: preview.body.checkoutConversionToken,
        checkoutConversionSnapshot: preview.body,
        checkoutConfirmation: confirmation,
        pickupLocationId: 50,
      });

    expect(res.status).toBe(200);
    expect(res.body.provider).toBe("uber_direct");
    expect(uberQuoteCalls).toHaveLength(1);
    expect(uberQuoteCalls[0]).toMatchObject({ manifestTotalValue: 1000, pickupLatitude: 34.000001, pickupLongitude: -118.000001, externalStoreId: "synthetic-store-fixture" });
    const payloadText = JSON.stringify(uberQuoteCalls[0]);
    expect(payloadText).not.toContain("Test LC");
    expect(payloadText).not.toContain("LC-TEST");
  });

  it.each([
    ["(916) 555-0123", "916.555.0124", 200, undefined],
    ["", "916.555.0124", 422, "DELIVERY_CONTACT_PHONE_INVALID"],
    ["416-555-0123 ext 7", "916.555.0124", 422, "DELIVERY_CONTACT_PHONE_INVALID"],
    ["(916) 555-0123", "", 503, "DELIVERY_PICKUP_PHONE_INVALID"],
  ] as const)("POST delivery quote validates both saved contacts: %s %s", async (customerPhone, pickupPhone, status, code) => {
    mockActor = { ...dbState.users[0]!, contactPhone: customerPhone };
    mockPickupPhone = pickupPhone;
    const items = [{ catalogItemId: 1, quantity: 1 }];
    const confirmation = { acceptedAllSalesFinal: true as const, confirmedAt: new Date().toISOString(), legalDisclaimerText: "All sales are final." };
    const preview = await supertest(buildApp()).post("/api/orders/preview-conversion").send({ items, confirmation });
    const result = await supertest(buildApp()).post("/api/orders/delivery-quote").send({
      items, dropoffAddress: "456 Synthetic Dropoff St, Test City, CA",
      checkoutConversionToken: preview.body.checkoutConversionToken,
      checkoutConversionSnapshot: preview.body, checkoutConfirmation: confirmation, pickupLocationId: 50,
    });
    expect(result.status).toBe(status);
    if (status === 200) {
      expect(uberQuoteCalls).toHaveLength(1);
      expect(uberQuoteCalls[0]).toMatchObject({ pickupPhoneNumber: "+19165550124", dropoffPhoneNumber: "+19165550123" });
    } else {
      expect(result.body.error).toBe(code);
      expect(uberQuoteCalls).toHaveLength(0);
      expect(JSON.stringify(result.body)).not.toContain("916.555.0124");
    }
  });

  it("POST /api/orders/delivery-quote returns a customer-correctable 422 before calling Uber", async () => {
    mockActor = dbState.users[0]!;
    const items = [{ catalogItemId: 1, quantity: 1 }];
    const confirmation = { acceptedAllSalesFinal: true as const, confirmedAt: new Date().toISOString(), legalDisclaimerText: "All sales are final." };
    const preview = await supertest(buildApp()).post("/api/orders/preview-conversion").send({ items, confirmation });

    const res = await supertest(buildApp())
      .post("/api/orders/delivery-quote")
      .send({
        items,
        dropoffAddress: "3204 Auburn Blvd Sacramento CA 95821",
        checkoutConversionToken: preview.body.checkoutConversionToken,
        checkoutConversionSnapshot: preview.body,
        checkoutConfirmation: confirmation,
        pickupLocationId: 50,
      });

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: "DELIVERY_ADDRESS_FORMAT", message: expect.stringContaining("Add commas") });
    expect(uberQuoteCalls).toHaveLength(0);
  });

  it("POST /api/orders/delivery-quote fails before the provider when authoritative quote configuration is missing", async () => {
    mockActor = dbState.users[0]!;
    mockUberQuoteSettingsComplete = false;
    const items = [{ catalogItemId: 1, quantity: 1 }];
    const confirmation = { acceptedAllSalesFinal: true as const, confirmedAt: new Date().toISOString(), legalDisclaimerText: "All sales are final." };
    const preview = await supertest(buildApp()).post("/api/orders/preview-conversion").send({ items, confirmation });
    const res = await supertest(buildApp()).post("/api/orders/delivery-quote").send({ items, dropoffAddress: "456 Synthetic Dropoff St, Test City, CA", checkoutConversionToken: preview.body.checkoutConversionToken, checkoutConversionSnapshot: preview.body, checkoutConfirmation: confirmation, pickupLocationId: 50 });
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/settings are incomplete/i);
    expect(uberQuoteCalls).toHaveLength(0);
  });
});

describe("POST /api/orders — customer hourglass default 30 min", () => {
  it("stamps a 30-minute estimatedReadyAt and promisedMinutes=30 from defaults", async () => {
    mockActor = dbState.users[0]!; // customer
    const before = Date.now();
    const app = buildApp();
    const payload = await convertedCheckoutPayload(app);
    const res = await supertest(app)
      .post("/api/orders")
      .send({ ...payload, notes: "" });
    expect([200, 201]).toContain(res.status);
    const inserted = dbState.orders[0]!;
    expect(inserted.promisedMinutes).toBe(30);
    const eta = new Date(inserted.estimatedReadyAt as Date).getTime();
    expect(eta).toBeGreaterThanOrEqual(before + 25 * 60_000);
    expect(eta).toBeLessThanOrEqual(before + 35 * 60_000 + 1000);
  });
});

describe("PATCH /api/orders/:id/eta — admin extends the hourglass", () => {
  it("updates promisedMinutes, recomputes estimatedReadyAt, and flags etaAdjustedBySupervisor", async () => {
    mockActor = dbState.users[0]!;
    const orderId = (await createConvertedOrder()).id as number;

    mockActor = dbState.users[2]!; // admin
    const before = Date.now();
    const res = await supertest(buildApp())
      .patch(`/api/orders/${orderId}/eta`)
      .send({ promisedMinutes: 75 });
    expect(res.status).toBe(200);
    const row = dbState.orders[0]!;
    expect(row.promisedMinutes).toBe(75);
    expect(row.etaAdjustedBySupervisor).toBe(true);
    const eta = new Date(row.estimatedReadyAt as Date).getTime();
    expect(eta).toBeGreaterThanOrEqual(before + 70 * 60_000);
    expect(eta).toBeLessThanOrEqual(before + 80 * 60_000 + 1000);
  });
});

describe("SSE event emission via the live route handlers", () => {
  it("POST /api/orders/:id/accept emits order.updated with reason='accepted' to admin subscribers", async () => {
    mockActor = dbState.users[0]!;
    const orderId = (await createConvertedOrder()).id as number;

    const adminCapture = captureEvents("admin", 999);
    dbState.shifts = [{ id: 77, tenantId: 1, techId: 7, status: "active", clockedInAt: new Date(), boxAssignmentId: "sales-box-1", setupJson: { inventoryConfirmed: true, parLevelsConfirmed: true, printerAssigned: true } }];
    mockActor = dbState.users[1]!; // CSR accepts
    const res = await supertest(buildApp())
      .post(`/api/orders/${orderId}/accept`)
      .send({});
    expect(res.status).toBe(200);
    adminCapture.teardown();
    const updated = adminCapture.received.find(e => e.type === "order.updated");
    expect(updated).toBeDefined();
    expect((updated as { reason: string }).reason).toBe("accepted");
    expect((updated as { fulfillmentStatus: string }).fulfillmentStatus).toBe("in_progress");
  });

  it("POST /api/orders/:id/mark-ready emits an order.ready SSE event", async () => {
    mockActor = dbState.users[0]!;
    const orderId = (await createConvertedOrder()).id as number;

    const adminCapture = captureEvents("admin", 999);
    mockActor = dbState.users[2]!; // admin
    const res = await supertest(buildApp())
      .post(`/api/orders/${orderId}/mark-ready`)
      .send({});
    expect(res.status).toBe(200);
    adminCapture.teardown();
    const ready = adminCapture.received.find(e => e.type === "order.ready");
    expect(ready).toBeDefined();
    expect((ready as { orderId: number }).orderId).toBe(orderId);
  });

  it("POST /api/orders/:id/accept rejects orders not in submitted state with 409", async () => {
    mockActor = dbState.users[0]!;
    const orderId = (await createConvertedOrder()).id as number;
    dbState.orders[0]!.fulfillmentStatus = "preparing";
    dbState.shifts = [{ id: 77, tenantId: 1, techId: 7, status: "active", clockedInAt: new Date(), boxAssignmentId: "sales-box-1", setupJson: { inventoryConfirmed: true, parLevelsConfirmed: true, printerAssigned: true } }];
    mockActor = dbState.users[1]!;
    const res = await supertest(buildApp())
      .post(`/api/orders/${orderId}/accept`)
      .send({});
    expect(res.status).toBe(409);
  });

  it("POST /api/orders/:id/mark-ready is forbidden for CSRs", async () => {
    mockActor = dbState.users[0]!;
    const orderId = (await createConvertedOrder()).id as number;

    mockActor = dbState.users[1]!; // CSR
    const res = await supertest(buildApp())
      .post(`/api/orders/${orderId}/mark-ready`)
      .send({});
    expect(res.status).toBe(403);
  });

  it("admin surfaces are not accessible to csr", async () => {
    const sitter = { id: 7, role: "business_sitter", email: "s@x", firstName: "S", lastName: "Sitter" };
    dbState.users.push(sitter);
    mockActor = sitter;
    const app = buildApp();
    const delayed = await supertest(app).get("/api/orders/delayed");
    const csrs = await supertest(app).get("/api/orders/active-csrs");
    expect(delayed.status).toBe(403);
    expect(csrs.status).toBe(403);
  });
});

it.each(["in_progress", "reconciliation_required"])("accepts the operational %s state in order and fulfillment responses", state => {
  expect(GetOrderResponse.shape.status.parse(state)).toBe(state);
  expect(GetOrderResponse.shape.fulfillmentStatus.parse(state)).toBe(state);
});

describe("order completion authorization", () => {
  it("completes a paid, ready pickup once and treats a duplicate close as idempotent", async () => {
    dbState.orders.push({ id: 48, tenantId: 1, customerId: 5, status: "ready", fulfillmentStatus: "ready", paymentStatus: "paid", paymentMethod: "cash", total: "1.09", customerCreditApplied: "0.00", deliveryMethod: "pickup" });
    mockActor = dbState.users[2]!;
    const app = buildApp();
    expect((await supertest(app).post("/api/orders/48/complete").send({})).status).toBe(200);
    expect(dbState.orders[0]!.status).toBe("completed");
    expect((await supertest(app).post("/api/orders/48/complete").send({})).status).toBe(200);
    expect(dbState.orders[0]!.status).toBe("completed");
  });

  it("rejects an unpaid ready pickup", async () => {
    dbState.orders.push({ id: 48, tenantId: 1, customerId: 5, status: "ready", fulfillmentStatus: "ready", paymentStatus: "unpaid", paymentMethod: "cash", total: "1.09", deliveryMethod: "pickup" });
    mockActor = dbState.users[2]!;
    expect((await supertest(buildApp()).post("/api/orders/48/complete").send({})).status).toBe(409);
    expect(dbState.orders[0]!.status).toBe("ready");
  });

  it("does not let another tenant close a paid ready order", async () => {
    dbState.orders.push({ id: 48, tenantId: 2, customerId: 5, status: "ready", fulfillmentStatus: "ready", paymentStatus: "paid", paymentMethod: "cash", total: "1.09" });
    mockActor = dbState.users[2]!; // Tenant 1 admin
    const response = await supertest(buildApp()).post("/api/orders/48/complete").send({});
    expect(response.status).toBe(404);
    expect(dbState.orders[0]!.status).toBe("ready");
  });

  it("does not let a customer close a paid ready order", async () => {
    dbState.orders.push({ id: 48, tenantId: 1, customerId: 5, status: "ready", fulfillmentStatus: "ready", paymentStatus: "paid", paymentMethod: "cash", total: "1.09" });
    mockActor = dbState.users[0]!; // Customer, not staff
    const response = await supertest(buildApp()).post("/api/orders/48/complete").send({});
    expect(response.status).toBe(403);
    expect(dbState.orders[0]!.status).toBe("ready");
  });
});

describe("default-queue Admin start and CSR claim", () => {
  const unowned = () => ({
    id: 48, tenantId: 1, customerId: 5, status: "confirmed", fulfillmentStatus: "submitted",
    paymentStatus: "paid", paymentMethod: "cash", total: "1.09", deliveryMethod: "pickup",
    routeSource: "supervisor_override", routedTo: "csr_shift", // legacy stale routing label
    assignedCsrUserId: null, assignedShiftId: null, acceptedAt: null,
  });

  it("lets a Tenant 1 Admin start an unowned default-queue order without a shift and audits that Admin", async () => {
    dbState.orders.push(unowned());
    mockActor = dbState.users[2]!;
    const response = await supertest(buildApp()).post("/api/orders/48/fulfillment").send({ fulfillmentStatus: "in_progress" });
    expect(response.status).toBe(200);
    expect(dbState.orders[0]).toMatchObject({ status: "in_progress", fulfillmentStatus: "in_progress", assignedCsrUserId: null, assignedShiftId: null, routedTo: "default_queue" });
    expect(dbState.auditLogs).toContainEqual(expect.objectContaining({ action: "ORDER_STARTED_BY_ADMIN", actorId: 9, actorRole: "admin", tenantId: 1, resourceId: "48" }));
  });

  it("also accepts the prior Admin claim-button request without inventing a CSR shift", async () => {
    dbState.orders.push(unowned());
    mockActor = dbState.users[2]!;
    expect((await supertest(buildApp()).post("/api/orders/48/claim").send({})).status).toBe(200);
    expect(dbState.orders[0]!.assignedShiftId).toBeNull();
  });

  it("requires an eligible active shift for a CSR claim", async () => {
    dbState.orders.push({ ...unowned(), routeSource: "active_csr", assignedCsrUserId: 7, assignedShiftId: 77 });
    mockActor = dbState.users[1]!;
    expect((await supertest(buildApp()).post("/api/orders/48/claim").send({})).status).toBe(403);
    dbState.shifts.push({ id: 77, tenantId: 1, techId: 7, status: "active", clockedInAt: new Date(), clockedOutAt: null, boxAssignmentId: "sales-box-1", setupJson: {} });
    expect((await supertest(buildApp()).post("/api/orders/48/claim").send({})).status).toBe(200);
    expect(dbState.orders[0]!.assignedCsrUserId).toBe(7);
  });

  it("does not expose another tenant's order or allow a customer to start", async () => {
    dbState.orders.push({ ...unowned(), tenantId: 2 });
    mockActor = dbState.users[2]!;
    expect((await supertest(buildApp()).post("/api/orders/48/claim").send({})).status).toBe(404);
    dbState.orders[0]!.tenantId = 1;
    mockActor = dbState.users[0]!;
    expect((await supertest(buildApp()).post("/api/orders/48/claim").send({})).status).toBe(403);
    expect(dbState.auditLogs).toHaveLength(0);
  });

  it("does not take an assigned or specialized order from another worker", async () => {
    dbState.orders.push({ ...unowned(), assignedCsrUserId: 7, assignedShiftId: 77 });
    mockActor = dbState.users[2]!;
    expect((await supertest(buildApp()).post("/api/orders/48/fulfillment").send({ fulfillmentStatus: "in_progress" })).status).toBe(409);
    dbState.orders[0] = { ...unowned(), routeSource: "active_csr" };
    expect((await supertest(buildApp()).post("/api/orders/48/claim").send({})).status).toBe(409);
    expect(dbState.auditLogs).toHaveLength(0);
  });

  it("does not let Admin privilege skip fulfillment or payment completion rules", async () => {
    dbState.orders.push(unowned());
    mockActor = dbState.users[2]!;
    const app = buildApp();
    expect((await supertest(app).post("/api/orders/48/complete").send({})).status).toBe(409);
    expect((await supertest(app).post("/api/orders/48/claim").send({})).status).toBe(200);
    expect((await supertest(app).post("/api/orders/48/complete").send({})).status).toBe(409);
    dbState.orders[0]!.paymentStatus = "unpaid";
    expect((await supertest(app).post("/api/orders/48/prepare").send({})).status).toBe(200);
    expect((await supertest(app).post("/api/orders/48/ready").send({})).status).toBe(200);
    expect((await supertest(app).post("/api/orders/48/complete").send({})).status).toBe(409);
  });
});


describe("cash closeout rechecks current catalog eligibility", () => {
  it.each([
    ["archived", { metadata: { archived: true } }],
    ["compliance hold", { metadata: { complianceHold: true } }],
    ["not for sale", { isAvailable: false }],
    ["active", {}],
  ])("checks %s products before accepting cash", async (state, patch) => {
    mockActor = dbState.users[2]!;
    // This actor has an accountable active shift. The eligibility assertions
    // therefore exercise the post-authorization catalog guard.
    dbState.shifts = [{ id: 81, tenantId: 1, techId: 9, status: "active", boxAssignmentId: "sales-box-1", clockedInAt: new Date() }];
    const orderId = 9001;
    dbState.orders = [{
      id: orderId, tenantId: 1, customerId: 5, assignedCsrUserId: 9, assignedShiftId: 81,
      status: "pending", paymentStatus: "unpaid", selectedPaymentMethod: "cash",
      total: "10.00", remainingTenderAmount: "10.00",
    }];
    Object.assign(dbState.catalog[0]!, patch);
    await db.insert(orderItemsTable).values({ orderId, catalogItemId: 1, quantity: 1 } as never).returning();
    vi.mocked(db.update).mockClear();
    const response = await supertest(buildApp()).post(`/api/orders/${orderId}/closeout`)
      // Supply the authoritative tender so this reaches the post-authorization
      // catalog eligibility guard instead of failing on insufficient cash.
      .send({ paymentMethod: "cash", amountTendered: state === "active" ? 0 : 10, idempotencyKey: "catalog-cash-check" });
    expect(response.status, response.text).toBe(state === "active" ? 422 : 409);
    expect(response.body.error).toBe(state === "active"
      ? "Amount tendered is insufficient"
      : "One or more order items are no longer available for purchase");
    expect(db.update).not.toHaveBeenCalled();
    expect(dbState.orders[0]!.paymentStatus).toBe("unpaid");
  });
});


describe("supervisor order details editing", () => {
  const revision = "2026-11-30T20:00:00.000Z";
  function existingOrder(status = "submitted", tenantId = 1) {
    const row = { id: 900, tenantId, customerId: 5, status, paymentStatus: "unpaid",
      paymentMethod: "paypal", selectedPaymentMethod: "paypal", subtotal: "20.00", tax: "1.50",
      total: "21.50", customerCreditApplied: "0.00", discountTotal: "0.00", nonTaxableSubtotal: "0.00",
      notes: "Original note", promisedMinutes: 30, estimatedReadyAt: null,
      createdAt: new Date(revision), updatedAt: new Date(revision) };
    dbState.orders.push(row); return row;
  }
  function edit(body: Record<string, unknown> = {}) {
    return supertest(buildApp()).patch("/api/admin/orders/900/details")
      .send({ expectedUpdatedAt: revision, reason: "Customer called", notes: "Updated note", ...body });
  }
  it.each(["admin", "supervisor", "global_admin"])("allows %s to edit operational details with an audit trail", async role => {
    mockActor = { ...dbState.users[2], role };
    const order = existingOrder();
    const result = await edit({ promisedMinutes: 45 });
    expect(result.status, result.text).toBe(200);
    expect(order.notes).toBe("Updated note");
    expect(order.promisedMinutes).toBe(45);
    expect([order.total, order.subtotal, order.tax, order.paymentMethod]).toEqual(["21.50", "20.00", "1.50", "paypal"]);
    expect(dbState.auditLogs).toHaveLength(1);
    expect(dbState.auditLogs[0]).toMatchObject({ tenantId: 1, actorId: 9, action: "ORDER_DETAILS_EDITED",
      metadata: { reason: "Customer called", before: { notes: "Original note" }, after: { notes: "Updated note" } } });
  });
  it.each(["user", "csr"])("rejects %s", async role => {
    mockActor = { ...dbState.users[1], role }; existingOrder();
    expect((await edit()).status).toBe(403);
    expect(dbState.auditLogs).toHaveLength(0);
  });
  it("cannot edit a different tenant's order", async () => {
    mockActor = dbState.users[2]!; const order = existingOrder("submitted", 2);
    expect((await edit()).status).toBe(404);
    expect(order.notes).toBe("Original note");
  });
  it("rejects stale edits without overwriting another operator", async () => {
    mockActor = dbState.users[2]!; const order = existingOrder();
    expect((await edit({ expectedUpdatedAt: "2026-11-30T19:00:00.000Z" })).status).toBe(409);
    expect(order.notes).toBe("Original note");
    expect(dbState.auditLogs).toHaveLength(0);
  });
  it.each([{ total: 1 }, { paymentMethod: "cash" }, { status: "completed" }, { items: [] },
    { promisedMinutes: 0 }, { promisedMinutes: 1.5 }, { promisedMinutes: 1441 }, { reason: " " }])(
    "rejects unsafe or invalid fields %j", async fields => {
      mockActor = dbState.users[2]!; const order = existingOrder();
      expect((await edit(fields)).status).toBe(422);
      expect(order.notes).toBe("Original note");
    });
  it("allows a correction note on a closed order while preserving the closed state", async () => {
    mockActor = dbState.users[2]!; const order = existingOrder("completed");
    expect((await edit()).status).toBe(200);
    expect(order.status).toBe("completed");
  });
  it("rejects changing the ready time of a closed order", async () => {
    mockActor = dbState.users[2]!; const order = existingOrder("completed");
    expect((await edit({ promisedMinutes: 5 })).status).toBe(409);
    expect(order.notes).toBe("Original note");
  });
});


describe("supervisor order status corrections", () => {
  const revision = "2026-12-01T20:00:00.000Z";
  function original(tenantId = 1) {
    const order = { id: 910, tenantId, customerId: 5, status: "ready", fulfillmentStatus: "ready", paymentStatus: "unpaid",
      total: "20.00", subtotal: "20.00", tax: "0.00", customerCreditApplied: "0.00", paymentMethod: "cash",
      createdAt: new Date(revision), updatedAt: new Date(revision) };
    dbState.orders.push(order); return order;
  }
  const requestChange = (status: string, extra = {}) => supertest(buildApp()).patch("/api/admin/orders/910/state")
    .send({ status, expectedUpdatedAt: revision, reason: "Customer requested change", ...extra });
  it.each(["supervisor", "admin", "global_admin"])("lets %s cancel an unpaid order with an audit trail", async role => {
    mockActor = { ...dbState.users[2], role }; const order = original();
    const response = await requestChange("cancelled");
    expect(response.status, response.text).toBe(200);
    expect(order.status).toBe("cancelled");
    expect(dbState.auditLogs[0]).toMatchObject({ action: "ORDER_STATUS_CHANGED", actorId: 9,
      metadata: { newStatus: "cancelled", reason: "Customer requested change" } });
  });
  it.each(["voided", "archived"])("stores the requested %s status and stamps it", async status => {
    mockActor = { ...dbState.users[2], role: "supervisor" }; original();
    const response = await requestChange(status);
    expect(response.status, response.text).toBe(200);
    expect(response.body.status).toBe(status);
    expect(dbState.orders[0]?.[status === "voided" ? "voidedByUserId" : "archivedByUserId"]).toBe(9);
  });
  it.each(["user", "csr"])("rejects %s", async role => {
    mockActor = { ...dbState.users[1], role }; original();
    expect((await requestChange("cancelled")).status).toBe(403);
    expect(dbState.orders[0]?.status).toBe("ready");
  });
  it("blocks a cross-tenant order", async () => {
    mockActor = dbState.users[2]!; original(2);
    expect((await requestChange("voided")).status).toBe(404);
  });
  it("rejects stale edits", async () => {
    mockActor = dbState.users[2]!; original();
    expect((await requestChange("voided", { expectedUpdatedAt: "2026-11-30T20:00:00.000Z" })).status).toBe(409);
    expect(dbState.auditLogs).toHaveLength(0);
  });
  it.each(["cancelled", "voided", "archived"])("blocks %s on a paid order", async status => {
    mockActor = dbState.users[2]!; const order = original(); order.paymentStatus = "paid";
    expect((await requestChange(status)).status).toBe(409);
    expect(order.status).toBe("ready");
  });
  it("completes settled ready local groups together with the order", async () => {
    mockActor = dbState.users[2]!; const order = original(); order.paymentStatus = "paid";
    dbState.fulfillmentGroups.push({ id: 1, tenantId: 1, orderId: 910, provider: "alavont", status: "ready" });
    const response = await requestChange("completed");
    expect(response.status, response.text).toBe(200);
    expect(order.status).toBe("completed");
    expect(dbState.fulfillmentGroups[0]?.status).toBe("completed");
  });
  it("does not manually complete supplier progress", async () => {
    mockActor = dbState.users[2]!; const order = original(); order.paymentStatus = "paid";
    dbState.fulfillmentGroups.push({ id: 1, tenantId: 1, orderId: 910, provider: "cj", status: "ready" });
    expect((await requestChange("completed")).status).toBe(409);
    expect(order.status).toBe("ready");
    expect(dbState.fulfillmentGroups[0]?.status).toBe("ready");
  });
  it("blocks status changes that would fake a refund or payment", async () => {
    mockActor = dbState.users[2]!; original();
    expect((await requestChange("refunded")).status).toBe(422);
    expect((await requestChange("completed")).status).toBe(409);
  });
  it("requires reconciliation when any provider attempt exists", async () => {
    mockActor = dbState.users[2]!; original();
    dbState.paymentAttempts.push({ id: 1, tenantId: 1, orderId: 910, state: "approved" });
    const response = await requestChange("cancelled");
    expect(response.status, response.text).toBe(409);
    expect(response.body.error).toContain("Reconcile");
    expect(dbState.orders[0]?.status).toBe("ready");
  });
  it("allows cancellation after a provider-confirmed void with no capture or collection", async () => {
    mockActor = dbState.users[2]!; const order = original();
    dbState.paymentAttempts.push({ id: 1, tenantId: 1, orderId: 910, state: "failed", failureClass: "provider_voided", reconciliationState: "resolved" });
    const response = await requestChange("voided");
    expect(response.status, response.text).toBe(200);
    expect(order.status).toBe("voided");
  });
  it("rejects a voided-attempt flag when a capture record still exists", async () => {
    mockActor = dbState.users[2]!; const order = original();
    dbState.paymentAttempts.push({ id: 1, tenantId: 1, orderId: 910, state: "failed", failureClass: "provider_voided", reconciliationState: "resolved" });
    dbState.captures.push({ id: 1, tenantId: 1, paymentAttemptId: 1 });
    expect((await requestChange("voided")).status).toBe(409);
    expect(order.status).toBe("ready");
  });
  it("blocks cancellation when a legacy provider reference exists without an attempt row", async () => {
    mockActor = dbState.users[2]!; original(); dbState.orders[0]!.paymentIntentId = "legacy-provider-reference";
    expect((await requestChange("voided")).status).toBe(409);
    expect(dbState.orders[0]?.status).toBe("ready");
  });
  it("rejects an inconsistent unpaid flag when a cash collection exists", async () => {
    mockActor = dbState.users[2]!; original();
    dbState.cashLedger.push({ id: 1, tenantId: 1, orderId: 910 });
    expect((await requestChange("voided")).status).toBe(409);
  });
  it("does not duplicate the audit record when the requested status already matches", async () => {
    mockActor = dbState.users[2]!; original();
    expect((await requestChange("cancelled")).status).toBe(200);
    expect((await requestChange("cancelled")).status).toBe(200);
    expect(dbState.auditLogs).toHaveLength(1);
  });
  it("blocks the retired raw status overwrite from bypassing payment checks", async () => {
    mockActor = dbState.users[2]!; const order = original();
    const response = await supertest(buildApp()).patch("/api/orders/910").send({ status: "completed" });
    expect(response.status).toBe(409);
    expect(order.status).toBe("ready");
  });
  it("requires reconciliation on the legacy cancellation endpoint too", async () => {
    mockActor = dbState.users[2]!; const order = original();
    dbState.paymentAttempts.push({ id: 2, tenantId: 1, orderId: 910, state: "approved" });
    const response = await supertest(buildApp()).post("/api/orders/910/cancel").send({ reason: "Customer cancelled" });
    expect(response.status, response.text).toBe(409);
    expect(order.status).toBe("ready");
  });
  it("cannot manufacture a refund through the legacy fulfillment endpoint", async () => {
    mockActor = dbState.users[2]!; const order = original(); order.paymentStatus = "paid"; order.status = "completed";
    const response = await supertest(buildApp()).post("/api/orders/910/fulfillment").send({ fulfillmentStatus: "refunded", reason: "Test correction" });
    expect(response.status, response.text).toBe(409);
    expect(order.status).toBe("completed");
    expect(order.paymentStatus).toBe("paid");
  });
  it("rejects a correction header from a customer without delegating staff authority", async () => {
    mockActor = dbState.users[0]!;
    const response = await supertest(buildApp()).post("/api/cart/convert")
      .set("X-Order-Correction", encodeURIComponent(JSON.stringify({ orderId: 910, expectedUpdatedAt: revision, reason: "change" })))
      .send({ items: [{ catalogItemId: 1, quantity: 1 }] });
    expect(response.status, response.text).toBe(403);
  });
});


describe("supervisor item correction checkout", () => {
  const revision = "2026-12-01T20:00:00.000Z";
  const context = { orderId: 920, expectedUpdatedAt: revision, reason: "Correct customer quantities" };
  function source(tenantId = 1, customerId = 5) {
    dbState.users[0]!.isActive = true;
    const order = { id: 920, tenantId, customerId, status: "ready", paymentStatus: "unpaid", deliveryMethod: "pickup",
      total: "20.00", subtotal: "20.00", customerCreditApplied: "0.00", paymentMethod: "cash", taxSnapshot: { marker: "original" },
      createdAt: new Date(revision), updatedAt: new Date(revision) };
    dbState.orders.push(order); return order;
  }
  function delegated(body: unknown, raw = encodeURIComponent(JSON.stringify(context))) {
    return supertest(buildApp()).post("/api/orders").set("X-Speed-Order-Member-Id", "5").set("X-Order-Correction", raw).send(body);
  }
  it("creates a server-priced replacement and replays the identical correction without duplicating it", async () => {
    const original = source();
    mockActor = dbState.users[0]!;
    const payload = await convertedCheckoutPayload(buildApp(), undefined, [{ catalogItemId: 1, quantity: 3 }]);
    mockActor = { ...dbState.users[2], role: "global_admin" };
    const response = await delegated(payload);
    expect(response.status, response.text).toBe(201);
    expect(response.body.total).toBe(30);
    expect(original.status).toBe("cancelled");
    expect(original.total).toBe("20.00");
    expect(original.taxSnapshot).toEqual({ marker: "original" });
    const repeated = await delegated(payload);
    expect(repeated.status, repeated.text).toBe(200);
    expect(repeated.body.id).toBe(response.body.id);
    expect(dbState.orders).toHaveLength(2);
    expect(dbState.auditLogs.filter(row => row.action === "ORDER_REPLACED")).toHaveLength(1);
  });
  it("binds correction replay to the original order, reason and revision", async () => {
    source(); mockActor = dbState.users[0]!;
    const payload = await convertedCheckoutPayload();
    mockActor = { ...dbState.users[2], role: "global_admin" };
    expect((await delegated(payload)).status).toBe(201);
    const changed = await delegated(payload, encodeURIComponent(JSON.stringify({ ...context, reason: "Different correction intent" })));
    expect(changed.status, changed.text).toBe(409);
    expect(dbState.orders).toHaveLength(2);
  });
  it.each([[2, 5], [1, 99]])("rejects wrong tenant/customer source %j", async (tenantId, customerId) => {
    source(tenantId, customerId); mockActor = { ...dbState.users[2], role: "global_admin" };
    expect((await delegated({})).status).toBe(404);
    expect(dbState.orders[0]?.status).toBe("ready");
  });
  it("rejects malformed correction metadata before checkout", async () => {
    source(); mockActor = { ...dbState.users[2], role: "global_admin" };
    expect((await delegated({}, "%not-valid-json")).status).toBe(422);
    expect((await delegated({}, encodeURIComponent(JSON.stringify({ ...context, total: 0 })))).status).toBe(422);
  });
});


describe("supervisor operational closure for payment review", () => {
  const revision = "2026-12-01T20:00:00.000Z";
  function order(overrides: Record<string, unknown> = {}) {
    const row = { id: 920, tenantId: 1, customerId: 5, status: "ready", fulfillmentStatus: "ready", paymentStatus: "unpaid",
      paymentMethod: "paypal", selectedPaymentMethod: "paypal", total: "21.50", subtotal: "20.00", tax: "1.50",
      customerCreditApplied: "4.00", remainingTenderAmount: "17.50", assignedCsrUserId: 7, assignedShiftId: 37,
      deliveryMethod: "pickup", createdAt: new Date(revision), updatedAt: new Date(revision), ...overrides };
    dbState.orders.push(row); return row;
  }
  const close = (extra = {}) => supertest(buildApp()).post("/api/admin/orders/920/close-payment-review")
    .send({ expectedUpdatedAt: revision, reason: "Close active work while reviewing payment evidence", acknowledgeUnresolvedPayment: true, ...extra });
  it.each(["supervisor", "admin", "global_admin"])("allows %s without changing a payment, amount, stock or fulfillment record", async role => {
    mockActor = { ...dbState.users[2], role }; const row = order(); const before = structuredClone(row);
    dbState.paymentAttempts.push({ id: 5, tenantId: 1, orderId: 920, state: "capturing" });
    dbState.captures.push({ id: 8, tenantId: 1, paymentAttemptId: 5, state: "completed" });
    const groups = { id: 11, tenantId: 1, orderId: 920, provider: "alavont", method: "pickup", status: "ready" };
    dbState.fulfillmentGroups.push(groups);
    const result = await close();
    expect(result.status, result.text).toBe(200);
    expect(result.body.status).toBe("closed_for_payment_review");
    expect(row).toMatchObject({ ...before, status: "closed_for_payment_review", updatedAt: expect.any(Date) });
    expect(row.paymentStatus).toBe("unpaid"); expect(row.total).toBe("21.50");
    expect(dbState.paymentAttempts[0]?.state).toBe("capturing"); expect(dbState.captures[0]?.state).toBe("completed");
    expect(groups.status).toBe("ready"); expect(dbState.cashLedger).toHaveLength(0);
    expect(dbState.auditLogs).toHaveLength(1);
    expect(dbState.auditLogs[0]).toMatchObject({ tenantId: 1, actorId: 9, action: "ORDER_CLOSED_FOR_PAYMENT_REVIEW", metadata: { priorStatus: "ready", paymentUnresolved: true, total: "21.50", remainingTenderAmount: "17.50", inventoryReservationsRetained: true } });
  });
  it.each(["user", "csr"])("denies %s", async role => {
    mockActor = { ...dbState.users[2], role }; const row = order();
    expect((await close()).status).toBe(403); expect(row.status).toBe("ready"); expect(dbState.auditLogs).toHaveLength(0);
  });
  it("does not expose another tenant's order", async () => {
    mockActor = dbState.users[2]!; order({ tenantId: 2 });
    expect((await close()).status).toBe(404); expect(dbState.auditLogs).toHaveLength(0);
  });
  it.each([{ reason: " " }, { acknowledgeUnresolvedPayment: false }, { paymentStatus: "paid" }, { total: 0 }])("rejects missing confirmation and mass assignment: %s", async extra => {
    mockActor = dbState.users[2]!; const row = order();
    expect((await close(extra)).status).toBe(422); expect(row.status).toBe("ready"); expect(dbState.auditLogs).toHaveLength(0);
  });
  it("rejects stale changes", async () => {
    mockActor = dbState.users[2]!; order();
    expect((await close({ expectedUpdatedAt: "2025-01-01T00:00:00.000Z" })).status).toBe(409);
    expect(dbState.auditLogs).toHaveLength(0);
  });
  it.each([{ paymentStatus: "paid" }, { status: "cancelled" }, { deliveryMethod: "uber_direct" }])("preserves settled, terminal and courier workflows: %s", async state => {
    mockActor = dbState.users[2]!; order(state);
    expect((await close()).status).toBe(409); expect(dbState.auditLogs).toHaveLength(0);
  });
  it("does not hide supplier work", async () => {
    mockActor = dbState.users[2]!; order(); dbState.fulfillmentGroups.push({ tenantId: 1, orderId: 920, provider: "cj", method: "shipping", status: "submitted" });
    expect((await close()).status).toBe(409); expect(dbState.auditLogs).toHaveLength(0);
  });
  it("replays without a second audit or monetary change", async () => {
    mockActor = dbState.users[2]!; order();
    expect((await close()).status).toBe(200); expect((await close()).status).toBe(200);
    expect(dbState.auditLogs).toHaveLength(1);
  });
  it("rejects reopening by the supervisor status editor or the legacy ready endpoint", async () => {
    mockActor = dbState.users[2]!; order({ status: "closed_for_payment_review" });
    expect((await supertest(buildApp()).patch("/api/admin/orders/920/state").send({ status: "cancelled", expectedUpdatedAt: revision, reason: "Change status" })).status).toBe(409);
    expect((await supertest(buildApp()).post("/api/orders/920/mark-ready").send({})).status).toBe(409);
    expect(dbState.orders[0]?.status).toBe("closed_for_payment_review");
  });
  it("lists only the tenant's review closures with a bounded continuation cursor", async () => {
    mockActor = dbState.users[2]!;
    order({ id: 925, status: "closed_for_payment_review" });
    order({ id: 924, status: "closed_for_payment_review" });
    order({ id: 923, status: "closed_for_payment_review", tenantId: 2 });
    order({ id: 922, status: "ready" });
    order({ id: 921, status: "closed_for_payment_review" });
    const first = await supertest(buildApp()).get("/api/admin/orders/payment-review?limit=1");
    expect(first.status, first.text).toBe(200);
    expect(first.body.orders.map((row: { id: number }) => row.id)).toEqual([925]);
    expect(first.body.nextBeforeId).toBe(925);
    const next = await supertest(buildApp()).get("/api/admin/orders/payment-review?limit=10&beforeId=925");
    expect(next.status, next.text).toBe(200);
    expect(next.body.orders.map((row: { id: number }) => row.id)).toEqual([924, 921]);
    expect(next.body.nextBeforeId).toBeNull();
    expect((await supertest(buildApp()).get("/api/admin/orders/payment-review?limit=101")).status).toBe(422);
    mockActor = { ...dbState.users[2], role: "csr" };
    expect((await supertest(buildApp()).get("/api/admin/orders/payment-review")).status).toBe(403);
  });

  it("retains review evidence when an administrator requests purge", async () => {
    mockActor = { ...dbState.users[2], role: "global_admin" };
    const row = order({ status: "closed_for_payment_review" });
    const response = await supertest(buildApp()).post("/api/orders/920/purge").send({ mode: "immediate" });
    expect(response.status, response.text).toBe(409);
    expect(row.status).toBe("closed_for_payment_review");
    expect(row).not.toHaveProperty("purgedAt");
  });

});


describe("staff-only order payment references", () => {
  function seed() {
    dbState.orders.push({ id: 930, tenantId: 1, customerId: 5, status: "submitted", paymentStatus: "unpaid", selectedPaymentMethod: "paypal", paymentMethod: "paypal", total: "20.00", subtotal: "20.00", discountTotal: "0.00", nonTaxableSubtotal: "0.00", customerCreditApplied: "0.00", createdAt: new Date(), updatedAt: new Date() });
    dbState.paymentAttempts.push({ id: 10, tenantId: 1, orderId: 930, providerOrderId: "ORDER-OLDER", state: "created" }, { id: 11, tenantId: 1, orderId: 930, providerOrderId: "ORDER-LATEST", providerEnvironment: "live", fundingSource: "venmo", state: "captured" }, { id: 99, tenantId: 2, orderId: 930, providerOrderId: "OTHER-TENANT", state: "created" });
    dbState.captures.push({ id: 20, tenantId: 1, paymentAttemptId: 11, providerCaptureId: "TRANSACTION-1", state: "completed" }, { id: 21, tenantId: 2, paymentAttemptId: 11, providerCaptureId: "OTHER-TRANSACTION", state: "completed" });
  }
  it("shows the latest local provider/capture references to authorized staff", async () => {
    seed(); mockActor = dbState.users[2]!;
    const response = await supertest(buildApp()).get("/api/orders/930");
    expect(response.status, response.text).toBe(200);
    expect(response.body.paymentEvidence).toEqual({ providerOrderId: "ORDER-LATEST", attemptState: "captured", recordedFundingSource: "venmo", environment: "live", captures: [{ id: "TRANSACTION-1", state: "completed" }], captureEvents: [], captureHistoryLimited: false });
    expect(response.text).not.toContain("OTHER-TENANT"); expect(response.text).not.toContain("OTHER-TRANSACTION");
    expect(dbState.orders[0]?.paymentStatus).toBe("unpaid");
  });
  it("does not expose staff payment evidence to the customer or another tenant", async () => {
    seed(); mockActor = dbState.users[0]!;
    const own = await supertest(buildApp()).get("/api/orders/930");
    expect(own.status, own.text).toBe(200); expect(own.body).not.toHaveProperty("paymentEvidence");
    mockActor = { ...dbState.users[2], tenantId: 2 };
    expect((await supertest(buildApp()).get("/api/orders/930")).status).toBe(404);
  });
  it("keeps an unknown funding method and missing capture explicit", async () => {
    seed(); mockActor = dbState.users[2]!; dbState.paymentAttempts = dbState.paymentAttempts.slice(0, 1); dbState.captures = [];
    const response = await supertest(buildApp()).get("/api/orders/930");
    expect(response.status, response.text).toBe(200);
    expect(response.body.paymentEvidence).toMatchObject({ providerOrderId: "ORDER-OLDER", recordedFundingSource: null, captures: [] });
  });
  it("does not add payment references to a CSR's unrelated order lookup", async () => {
    seed(); dbState.orders[0]!.assignedCsrUserId = 700; dbState.orders[0]!.assignedShiftId = 800;
    mockActor = { ...dbState.users[2], role: "csr" };
    const response = await supertest(buildApp()).get("/api/orders/930");
    expect(response.status, response.text).toBe(200); expect(response.body).not.toHaveProperty("paymentEvidence");
  });

});
