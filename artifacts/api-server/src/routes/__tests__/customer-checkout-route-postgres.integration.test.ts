/**
 * Regression: an approved, active, verified, provisioned customer whose row
 * predates approval provenance must be able to check out through the REAL
 * application (`../../app` — the production router composition and mount
 * order), not just through an isolated orders router or a policy helper.
 *
 * Production failure this guards against: POST /api/orders (and the other
 * customer checkout calls) returned 403 "Account approval provenance
 * required" because a router mounted earlier in routes/index.ts installed a
 * path-less `requireApproved` guard that ran before the orders router's
 * customer checkout policy could apply.
 *
 * Requires the full Drizzle schema in a disposable local PostgreSQL 16
 * database whose name starts with `myorder_p0_owner_approval_`. Set
 * MYORDER_CHECKOUT_DATABASE_URL to run it; it is skipped otherwise.
 */
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import supertest from "supertest";

type Identity = { clerkId: string; email: string };
const identities = vi.hoisted(() => ({
  debtCustomer: { clerkId: "checkout_debt_customer", email: "debt-customer@checkout.invalid" },
  trackingCustomer: { clerkId: "checkout_tracking_customer", email: "tracking-customer@checkout.invalid" },
  otherTrackingCustomer: { clerkId: "checkout_other_tracking", email: "other-tracking@checkout.invalid" },
  cashier: { clerkId: "checkout_cashier", email: "cashier@checkout.invalid" },
  legacyCustomer: { clerkId: "checkout_legacy_customer", email: "legacy-customer@checkout.invalid" },
  pendingCustomer: { clerkId: "checkout_pending_customer", email: "pending-customer@checkout.invalid" },
  inactiveCustomer: { clerkId: "checkout_inactive_customer", email: "inactive-customer@checkout.invalid" },
  unverifiedCustomer: { clerkId: "checkout_unverified_customer", email: "unverified-customer@checkout.invalid" },
  unprovisionedCustomer: { clerkId: "checkout_unprovisioned_customer", email: "unprovisioned-customer@checkout.invalid" },
  rejectedCustomer: { clerkId: "checkout_rejected_customer", email: "rejected-customer@checkout.invalid" },
  staffWithoutProvenance: { clerkId: "checkout_staff_no_provenance", email: "staff@checkout.invalid" },
  checkoutAdmin: { clerkId: "checkout_admin", email: "admin@checkout.invalid" },
}) as Record<string, Identity>);

const paypal = vi.hoisted(() => ({
  captureCalls: 0,
  sequence: 0,
  orderId: "DIGITAL-CHECKOUT-FIXTURE-ORDER-0",
  captureId: "DIGITAL-CHECKOUT-FIXTURE-CAPTURE-0",
  captured: false,
  amount: "20.00",
  awaitingApproval: false,
  captureFailure: null as null | "declined" | "unknown_outcome",
  providerCapturePending: false,
  reset() { this.sequence += 1; this.orderId = `DIGITAL-CHECKOUT-FIXTURE-ORDER-${this.sequence}`; this.captureId = `DIGITAL-CHECKOUT-FIXTURE-CAPTURE-${this.sequence}`; this.captureCalls = 0; this.captured = false; this.awaitingApproval = false; this.captureFailure = null; this.providerCapturePending = false; },
}));

vi.mock("../../payments/paypal", () => {
  class PayPalProviderError extends Error {
    constructor(public readonly failureClass: "declined" | "timeout" | "provider_error" | "invalid_response" | "unknown_outcome", message: string, public readonly providerIssue?: "INSTRUMENT_DECLINED" | "ORDER_NOT_APPROVED") { super(message); }
  }
  class PayPalProvider {
    async createOrder(input: { amount: { value: string; currency: string } }) {
      paypal.amount = input.amount.value;
      return { id: paypal.orderId, status: "CREATED", amount: input.amount, payeeMerchantId: "checkout-fixture-merchant" };
    }
    async getOrder(_id: string) {
      return { id: paypal.orderId, status: paypal.captured ? "COMPLETED" : paypal.awaitingApproval ? "CREATED" : "APPROVED", amount: { value: paypal.amount, currency: "USD" }, payeeMerchantId: "checkout-fixture-merchant", ...((paypal.captured || paypal.providerCapturePending) ? { capture: { orderId: paypal.orderId, captureId: paypal.captureId, status: paypal.providerCapturePending ? "PENDING" : "COMPLETED", amount: { value: paypal.amount, currency: "USD" } } } : {}) };
    }
    async captureOrder(_id: string, _requestId: string) {
      paypal.captureCalls += 1;
      if (paypal.captureFailure) throw new PayPalProviderError(paypal.captureFailure, "fixture payment failure", paypal.captureFailure === "declined" ? "INSTRUMENT_DECLINED" : undefined);
      paypal.captured = true;
      return { orderId: paypal.orderId, captureId: paypal.captureId, status: "COMPLETED", amount: { value: paypal.amount, currency: "USD" } };
    }
    async getCapture(_id: string) { return { orderId: paypal.orderId, captureId: paypal.captureId, status: "COMPLETED", amount: { value: paypal.amount, currency: "USD" } }; }
    async refundCapture() { throw new Error("not used in checkout fixture"); }
    async verifyWebhook() { return true; }
  }
  return { PayPalProvider, PayPalProviderError };
});

// Clerk is mocked to return a signed-in subject with NO organization claims
// and NO approval metadata: checkout must not depend on either.
vi.mock("@clerk/express", () => ({
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  getAuth: (req: { header(name: string): string | undefined }) => {
    const key = req.header("x-checkout-test-user");
    const identity = key ? identities[key] : undefined;
    if (!identity) return { userId: null, sessionClaims: {} };
    return { userId: identity.clerkId, sessionClaims: { email: identity.email } };
  },
  clerkClient: {
    users: {
      getUser: vi.fn(async (clerkId: string) => {
        const identity = Object.values(identities).find(candidate => candidate.clerkId === clerkId);
        if (!identity) throw new Error(`unknown checkout test identity: ${clerkId}`);
        return {
          id: identity.clerkId,
          emailAddresses: [{ id: `email_${clerkId}`, emailAddress: identity.email, verification: { status: "verified" } }],
          primaryEmailAddressId: `email_${clerkId}`,
          publicMetadata: {},
        };
      }),
      updateUser: vi.fn(),
      updateUserMetadata: vi.fn(),
    },
  },
}));

const databaseUrl = process.env.MYORDER_CHECKOUT_DATABASE_URL;
const pgSuite = databaseUrl ? describe : describe.skip;

pgSuite("customer checkout through the production route composition (PostgreSQL 16)", () => {
  let server: Server | undefined;
  let request: ReturnType<typeof supertest>;
  let dbModule: typeof import("@workspace/db");
  let tenantId: number;
  let otherTenantId: number;
  let catalogItemId: number;
  let specialCatalogItemId: number;
  let legacyCustomerId: number;
  let cashierId: number;
  let cashierShiftId: number;
  let disclaimerText: string;
  let pickupLocationId: number;

  // Independent synthetic buyer networks per scenario; real production
  // payment rate-limiting remains enabled and applies within each scenario.
  let scenarioIp = 0;
  beforeEach(() => { scenarioIp += 1; });
  const as = (who: keyof typeof identities) => ({
    get: (path: string) => request.get(path).set("x-checkout-test-user", who).set("X-Forwarded-For", `192.0.2.${scenarioIp}`),
    post: (path: string) => request.post(path).set("x-checkout-test-user", who).set("X-Forwarded-For", `192.0.2.${scenarioIp}`),
  });

  beforeAll(async () => {
    const parsed = new URL(databaseUrl!);
    if (!/^(localhost|127\.0\.0\.1|::1)$/.test(parsed.hostname) || !/^myorder_p0_owner_approval_/.test(decodeURIComponent(parsed.pathname.slice(1)))) {
      throw new Error("Refusing non-local database outside the disposable myorder_p0_owner_approval_ fixture");
    }
    process.env.DATABASE_URL = databaseUrl;
    process.env.DB_SSL = "false";
    process.env.MYORDER_OWNER_CLERK_ID = "checkout_owner_fixture";
    process.env.SETTINGS_ENC_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    dbModule = await import("@workspace/db");
    const { db, pool, tenantsTable, usersTable, adminSettingsTable, catalogItemsTable, inventoryLocationsTable, inventoryBalancesTable, csrBoxesTable, labTechShiftsTable } = dbModule;
    const version = await pool.query<{ version: number }>("SELECT current_setting('server_version_num')::int AS version");
    if (version.rows[0]!.version < 160000 || version.rows[0]!.version >= 170000) throw new Error("Expected PostgreSQL 16");
    // A deliberately failing trigger is installed by the rollback test. Clear
    // it first so an interrupted prior run cannot contaminate this disposable
    // fixture's ordinary checkout cases.
    await pool.query("DROP TRIGGER IF EXISTS checkout_finalizer_test_fail ON order_notification_events; DROP FUNCTION IF EXISTS checkout_finalizer_test_fail()");
    await pool.query("TRUNCATE TABLE tenants RESTART IDENTITY CASCADE");

    const [tenant] = await db.insert(tenantsTable).values({ name: "Checkout House", slug: "checkout-house", status: "active" }).returning();
    const [otherTenant] = await db.insert(tenantsTable).values({ name: "Checkout Other", slug: "checkout-other", status: "active" }).returning();
    tenantId = tenant.id;
    otherTenantId = otherTenant.id;
    process.env.MYORDER_SIGNUP_TENANT_ID = String(tenantId);

    disclaimerText = "All sales are final. Confirm this order before checkout.";
    await db.insert(adminSettingsTable).values({
      tenantId,
      customerDisclaimerText: disclaimerText,
      customerDisclaimerVersion: 1,
      enabledProcessors: ["cash", "customer_credit", "paypal"],
      wcEnabled: false,
    });
    const { saveTenantPayPalSettings } = await import("../../payments/tenantConfig");
    await saveTenantPayPalSettings(tenantId, {
      enabled: true,
      environment: "sandbox",
      clientId: "checkout-fixture-client",
      clientSecret: "checkout-fixture-secret",
      webhookId: "checkout-fixture-webhook",
      merchantId: "checkout-fixture-merchant",
    });

    // Fully valid customer whose row predates approval provenance: no
    // approver, no approval timestamp, no Clerk org membership anywhere.
    const customerRow = (clerkKey: keyof typeof identities, overrides: Record<string, unknown> = {}) => ({
      clerkId: identities[clerkKey].clerkId,
      email: identities[clerkKey].email,
      normalizedEmail: identities[clerkKey].email,
      firstName: "Checkout",
      lastName: String(clerkKey),
      role: "user",
      tenantId,
      status: "approved",
      isActive: true,
      identityStatus: "verified",
      provisioningStatus: "active",
      approvedByClerkId: null,
      approvedAt: null,
      ...overrides,
    });
    const inserted = await db.insert(usersTable).values([
      customerRow("legacyCustomer"),
      customerRow("debtCustomer"),
      customerRow("trackingCustomer"),
      customerRow("otherTrackingCustomer", { tenantId: otherTenantId, approvedByClerkId: "checkout_owner_fixture", approvedAt: new Date() }),
      customerRow("cashier", { role: "csr", approvedByClerkId: "checkout_owner_fixture", approvedAt: new Date() }),
      customerRow("pendingCustomer", { status: "pending" }),
      customerRow("inactiveCustomer", { isActive: false }),
      customerRow("unverifiedCustomer", { identityStatus: "verification_pending" }),
      customerRow("unprovisionedCustomer", { provisioningStatus: "pending" }),
      customerRow("rejectedCustomer", { status: "rejected" }),
      customerRow("staffWithoutProvenance", { role: "csr" }),
      customerRow("checkoutAdmin", { role: "admin", approvedByClerkId: "checkout_owner_fixture", approvedAt: new Date() }),
    ] as Array<typeof usersTable.$inferInsert>).returning();
    legacyCustomerId = inserted.find(row => row.clerkId === identities.legacyCustomer.clerkId)!.id;
    cashierId = inserted.find(row => row.clerkId === identities.cashier.clerkId)!.id;
    await pool.query(
      `INSERT INTO tax_configurations(tenant_id,jurisdiction,rate,sourcing_rule,effective_from,source_name,source_url,verified_at,verified_by_user_id)
       VALUES($1,'Fixture County',0.1,'tenant',CURRENT_DATE - 1,'fixture','https://example.invalid/tax',now(),$2)`,
      [tenantId, legacyCustomerId],
    );

    const [item] = await db.insert(catalogItemsTable).values({
      tenantId,
      name: "Checkout Item",
      description: "Internal description",
      category: "Internal",
      sku: "CHK-1",
      price: "20.00",
      stockQuantity: "3",
      inventoryAmount: "3",
      isAvailable: true,
      alavontName: "Checkout Item",
      alavontDescription: "Customer description",
      alavontCategory: "Menu",
      alavontId: "CHK-ALV-1",
      alavontInStock: true,
      luciferCruzName: "Merchant Checkout Item",
      luciferCruzDescription: "Merchant-safe description",
      luciferCruzCategory: "Merchant Goods",
      displayName: "Checkout Item",
      customerSafeName: "Merchant Checkout Item",
      customerSafeDescription: "Merchant-safe description",
      merchantName: "Merchant Checkout Item",
      merchantDescription: "Merchant-safe description",
      merchantCategory: "Merchant Goods",
      merchantSku: "CHK-MERCHANT-1",
      merchantBrand: "alavont",
      merchantProductSource: "local_mapped",
      merchantProcessingMode: "mapped_lucifer",
      receiptName: "Merchant Checkout Item",
      labelName: "Merchant Checkout Item",
      labName: "Checkout Item",
    }).returning();
    catalogItemId = item.id;
    const [location] = await db.insert(inventoryLocationsTable).values({ tenantId, type: "storefront", name: "Front", displayOrder: 1 }).returning();
    pickupLocationId = location.id;
    await db.insert(inventoryBalancesTable).values({ tenantId, productId: item.id, locationId: location.id, quantityOnHand: "3", parLevel: "1" });
    const [cashBox] = await db.insert(csrBoxesTable).values({ tenantId, slug: "sales-box-1", label: "CSR Sales Box 1", displayOrder: 2 }).returning();
    await db.insert(inventoryLocationsTable).values({ tenantId, type: "csr_box", csrBoxId: cashBox.id, name: "CSR Sales Box 1", displayOrder: 2 });
    const [cashierShift] = await db.insert(labTechShiftsTable).values({
      tenantId, techId: cashierId, status: "active", boxAssignmentId: cashBox.slug, cashBankStart: "100.00",
      setupJson: { boxAssignmentId: cashBox.slug, inventoryConfirmed: true, parLevelsConfirmed: true, printerAssigned: true },
    }).returning();
    cashierShiftId = cashierShift.id;
    // The database derives the storefront catalogue product/option and its
    // inventory item from the catalogue row; checkout requires them active.
    const option = await pool.query("SELECT 1 FROM catalogue_options co JOIN catalogue_products cp ON cp.id = co.product_id WHERE co.tenant_id = $1 AND co.catalog_item_id = $2 AND co.active AND cp.active AND co.inventory_item_id IS NOT NULL", [tenantId, item.id]);
    if (option.rowCount !== 1) throw new Error("Expected an active storefront catalogue option for the checkout fixture item");
    const [special] = await db.insert(catalogItemsTable).values({
      tenantId,
      name: "Checkout Special",
      description: "A composed checkout item",
      category: "Internal",
      sku: "CHK-SPECIAL-1",
      price: "30.00",
      stockQuantity: "99",
      inventoryAmount: "99",
      isAvailable: true,
      alavontName: "Checkout Special",
      alavontDescription: "Customer special description",
      alavontCategory: "Menu",
      alavontId: "CHK-SPECIAL-ALV-1",
      alavontInStock: true,
      luciferCruzName: "Merchant Checkout Special",
      luciferCruzDescription: "Merchant-safe special description",
      luciferCruzCategory: "Merchant Goods",
      displayName: "Checkout Special",
      customerSafeName: "Merchant Checkout Special",
      customerSafeDescription: "Merchant-safe special description",
      merchantName: "Merchant Checkout Special",
      merchantDescription: "Merchant-safe special description",
      merchantCategory: "Merchant Goods",
      merchantSku: "CHK-SPECIAL-MERCHANT-1",
      merchantBrand: "alavont",
      merchantProductSource: "local_mapped",
      merchantProcessingMode: "mapped_lucifer",
      receiptName: "Merchant Checkout Special",
      labelName: "Merchant Checkout Special",
      labName: "Checkout Special",
    }).returning();
    specialCatalogItemId = special.id;
    const specialOption = await pool.query("SELECT 1 FROM catalogue_options co JOIN catalogue_products cp ON cp.id = co.product_id WHERE co.tenant_id = $1 AND co.catalog_item_id = $2 AND co.active AND cp.active AND co.inventory_item_id IS NOT NULL", [tenantId, special.id]);
    if (specialOption.rowCount !== 1) throw new Error("Expected an active storefront catalogue option for the special fixture item");
    const { ensureSpecialComponentsTable } = await import("../../lib/specialComponents");
    await ensureSpecialComponentsTable();
    await pool.query("INSERT INTO catalogue_special_components(tenant_id, special_catalog_item_id, component_catalog_item_id, quantity, sort_order) VALUES($1,$2,$3,1,0)", [tenantId, special.id, item.id]);
    // Provide a noon pickup slot every day, including when CI runs at midnight.
    const allDay = Array.from({ length: 7 }, (_, dayOfWeek) => ({ dayOfWeek, intervals: [{ open: "00:00", close: "23:59" }] }));
    await pool.query(
      "INSERT INTO location_pickup_schedules(tenant_id,location_id,time_zone,weekly_hours,exceptions,slot_minutes,max_advance_days,version) VALUES($1,$2,'UTC',$3::jsonb,'[]'::jsonb,15,7,1)",
      [tenantId, location.id, JSON.stringify(allDay)],
    );

    const { default: app } = await import("../../app");
    server = app.listen(0);
    request = supertest(server);
  }, 60_000);

  afterAll(async () => {
    if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
    await dbModule?.pool.end();
  });

  async function assertDowngradeSafe() {
    const client = await dbModule.pool.connect();
    try { await client.query(readFileSync(new URL("../../../../../scripts/release/assert-digital-checkout-downgrade-safe.sql", import.meta.url), "utf-8")); }
    finally { await client.query("ROLLBACK"); client.release(); }
  }

  const confirmation = () => ({ acceptedAllSalesFinal: true as const, confirmedAt: new Date().toISOString(), legalDisclaimerText: disclaimerText });

  /**
   * Mirrors the storefront (platform/src/pages/new-order.tsx): convert the
   * cart, obtain the server tax quote, then POST /api/orders with both tokens.
   */
  async function placeOrder(who: keyof typeof identities, options: {
    catalogItemId?: number;
    quantity?: number;
    afterQuote?: () => Promise<void>;
    orderQuantity?: number;
    paymentMethod?: "cash" | "paypal" | "customer_credit";
    customerCreditAmount?: number;
    confirmation?: Record<string, unknown>;
    extra?: Record<string, unknown>;
  } = {}) {
    const itemId = options.catalogItemId ?? catalogItemId;
    const quantity = options.quantity ?? 1;
    const converted = await as(who).post("/api/cart/convert").send({ items: [{ catalogItemId: itemId, quantity }], confirmation: confirmation() });
    expect(converted.status, converted.text).toBe(200);
    const now = new Date();
    const pickupAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 12)).toISOString();
    // Keep the quote tender independent from the eventual legacy-provider
    // rejection test. Customer Credit is the one path whose quote must carry
    // its tender because its complete-credit validation is server-side.
    const quoteTender = options.paymentMethod === "customer_credit" ? "customer_credit" : "cash";
    const quote = await as(who).post("/api/checkout/quote").send({
      items: [{ catalogItemId: itemId, quantity }], paymentMethod: quoteTender, customerCreditAmount: options.customerCreditAmount, deliveryMethod: "pickup", pickupLocationId, pickupAt,
    });
    expect(quote.status, quote.text).toBe(200);
    await options.afterQuote?.();
    const confirmed = { ...confirmation(), paymentMethod: options.paymentMethod ?? "cash", customerCreditAmount: options.customerCreditAmount, checkoutTaxQuoteToken: quote.body.checkoutTaxQuoteToken, ...options.confirmation };
    return as(who).post("/api/orders").send({
      items: [{ catalogItemId: itemId, quantity: options.orderQuantity ?? quantity }],
      notes: "",
      checkoutConversionToken: converted.body.checkoutConversionToken,
      checkoutConversionSnapshot: converted.body,
      selectedPaymentMethod: options.paymentMethod ?? "cash",
      paymentMethod: options.paymentMethod ?? "cash",
      pickupLocationId,
      pickupAt,
      checkoutConfirmation: confirmed,
      ...options.extra,
    });
  }

  const digitalQuoteFixtures = new Map<string, string>();
  async function prepareDigitalCheckout(who: keyof typeof identities, options: {
    catalogItemId?: number; optionId?: number; quantity?: number; idempotencyKey?: string; credit?: number; tip?: number; notes?: string;
    alertQuote?: "pickup"|"delivery"|"missing"; paymentMethod?: "paypal"|"paypal_card";
    prepareItems?: unknown[]; prepareWho?: keyof typeof identities; staffMemberId?: number;
  } = {}) {
    const itemId = options.catalogItemId ?? catalogItemId;
    const quantity = options.quantity ?? 1;
    const items = [options.optionId === undefined ? { catalogItemId: itemId, quantity } : { optionId: options.optionId, quantity }];
    const paymentMethod = options.paymentMethod ?? "paypal";
    const converted = await as(who).post("/api/cart/convert").send({ items, confirmation: confirmation() });
    expect(converted.status, converted.text).toBe(200);
    const now = new Date();
    const pickupAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()+1,12)).toISOString();
    const {db,adminSettingsTable}=dbModule;
    const {eq}=await import("drizzle-orm");
    const [settings]=await db.select().from(adminSettingsTable).where(eq(adminSettingsTable.tenantId,tenantId));
    const prior=settings!.enabledProcessors;
    await db.update(adminSettingsTable).set({enabledProcessors:[...new Set([...(prior??[]),"paypal"])]}).where(eq(adminSettingsTable.tenantId,tenantId));
    const quoteKey=JSON.stringify([who,itemId,options.optionId,quantity,options.idempotencyKey,options.credit,options.tip,paymentMethod,options.alertQuote]);
    const quote=await (async()=>{
      try{const cached=digitalQuoteFixtures.get(quoteKey); if(cached)return {status:200,body:{checkoutTaxQuoteToken:cached},text:""}; const result=await as(who).post("/api/checkout/quote").send({items,paymentMethod,customerCreditAmount:options.credit,tipAmount:options.tip,deliveryMethod:"pickup",pickupLocationId,pickupAt}); if(result.status===200)digitalQuoteFixtures.set(quoteKey,result.body.checkoutTaxQuoteToken); return result;}
      finally{await db.update(adminSettingsTable).set({enabledProcessors:prior}).where(eq(adminSettingsTable.tenantId,tenantId));}
    })();
    expect(quote.status,quote.text).toBe(200);
    // Synthetic server-owned quote fixture for the delivery classification.
    // Do not invoke any external delivery API or change the live quote flow.
    if(options.alertQuote==="delivery")await dbModule.pool.query(`UPDATE checkout_quotes
      SET quote_snapshot=jsonb_set(jsonb_set(quote_snapshot,'{deliveryMethod}','"uber_direct"'),'{fulfillmentGroups}'::text[],'[{"provider":"alavont","method":"uber_direct"}]')
      WHERE id=$1 AND tenant_id=$2`,[quote.body.checkoutTaxQuoteToken,tenantId]);
    const preparation = as(options.prepareWho ?? who).post("/api/checkout/digital/prepare")
      .set("Idempotency-Key", options.idempotencyKey ?? "prepare-checkout-fixture-001");
    if (options.staffMemberId !== undefined) preparation.set("X-Speed-Order-Member-Id", String(options.staffMemberId));
    return preparation.send({
        items: options.prepareItems ?? items,
        paymentMethod,
        checkoutTaxQuoteToken: quote.body.checkoutTaxQuoteToken, notes: options.notes,
        checkoutConversionToken: converted.body.checkoutConversionToken,
        checkoutConversionSnapshot: converted.body,
        checkoutConfirmation: confirmation(),
      });
  }

  async function storedOrder(id: unknown) {
    const { db, ordersTable } = dbModule;
    const { eq } = await import("drizzle-orm");
    const [order] = await db.select().from(ordersTable).where(eq(ordersTable.id, Number(id)));
    return order;
  }

  it("repairs only the signed-in customer's delivery contact and obtains a normalized Uber quote through the actual application", async () => {
    const { db, pool, tenantSettingsTable, uberDirectSettingsTable } = dbModule;
    const { encrypt } = await import("../../lib/crypto");
    // For the courier fixture, use a distinct branded name that does not contain the internal product name.
    await pool.query("UPDATE catalog_items SET customer_safe_name = $1 WHERE id = $2", ["Synthetic Courier Goods", catalogItemId]);
    await db.insert(tenantSettingsTable).values({ tenantId, publicBusinessName: "Synthetic Store", supportPhone: "(916) 555-0124", businessAddressJson: { line1: "100 Synthetic Pickup St", city: "Test City", region: "CA", postalCode: "94105", country: "US" } });
    await db.insert(uberDirectSettingsTable).values({ tenantId, enabled: true, environment: "sandbox", customerId: "synthetic-quote-customer", clientId: "synthetic-quote-client", clientSecretCiphertext: encrypt("fixture-only"), pickupLocationId, pickupLatitude: "34.000000", pickupLongitude: "-118.000000", externalStoreId: "fixture-store", pickupWindowMinutes: 20, dropoffWindowMinutes: 60 });
    const patch = (who?: keyof typeof identities) => {
      const r = request.patch("/api/users/me/phone");
      return who ? r.set("x-checkout-test-user", who) : r;
    };
    let providerCalls = 0;
    const providerPayloads: Array<Record<string, unknown>> = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).includes("auth.uber.com/oauth/")) return new Response(JSON.stringify({ access_token: "synthetic-token", expires_in: 600 }), { status: 200 });
      if (String(input).endsWith("/v1/customers/synthetic-quote-customer/delivery_quotes")) {
        providerCalls++;
        providerPayloads.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ id: "synthetic-quote", fee: 599, currency_type: "USD", expires: new Date(Date.now() + 15 * 60_000).toISOString(), dropoff_eta: new Date(Date.now() + 45 * 60_000).toISOString(), duration: 45, pickup_duration: 5 }), { status: 200 });
      }
      throw new Error("Unexpected external network in synthetic fixture");
    });
    try {
      expect((await patch().send({ contactPhone: "9165550123" })).status).toBe(401);
      expect((await patch("trackingCustomer").send({ contactPhone: "9165550123", userId: legacyCustomerId })).status).toBe(422);
      expect((await patch("trackingCustomer").send({ contactPhone: "not valid" })).status).toBe(422);
      const items = [{ catalogItemId, quantity: 1 }];
      const c = confirmation();
      const preview = await as("trackingCustomer").post("/api/cart/convert").send({ items, confirmation: c });
      expect(preview.status).toBe(200);
      const quote = () => as("trackingCustomer").post("/api/orders/delivery-quote").send({ items, dropoffAddress: "200 Synthetic Dropoff St, Test City, CA 94105", pickupLocationId, checkoutConversionToken: preview.body.checkoutConversionToken ?? preview.body.conversionToken, checkoutConversionSnapshot: preview.body, checkoutConfirmation: c });
      const missing = await quote();
      expect(missing.status).toBe(422);
      expect(missing.body.error).toBe("DELIVERY_CONTACT_PHONE_INVALID");
      expect(providerCalls).toBe(0);
      const repaired = await patch("trackingCustomer").send({ contactPhone: "(916) 555-0123" });
      expect(repaired.status).toBe(200);
      expect(repaired.body.contactPhone).toBe("+19165550123");
      const contacts = await pool.query("SELECT clerk_id,contact_phone FROM users WHERE clerk_id = ANY($1)", [[identities.trackingCustomer.clerkId, identities.legacyCustomer.clerkId, identities.otherTrackingCustomer.clerkId]]);
      expect(contacts.rows.find(r => r.clerk_id === identities.trackingCustomer.clerkId)?.contact_phone).toBe("+19165550123");
      expect(contacts.rows.filter(r => r.clerk_id !== identities.trackingCustomer.clerkId).every(r => r.contact_phone === null)).toBe(true);
      await pool.query("UPDATE tenant_settings SET support_phone = NULL WHERE tenant_id = $1", [tenantId]);
      const missingMerchant = await quote();
      expect(missingMerchant.status).toBe(503);
      expect(missingMerchant.body.error).toBe("DELIVERY_PICKUP_PHONE_INVALID");
      expect(providerCalls).toBe(0);
      await pool.query("UPDATE tenant_settings SET support_phone = $1 WHERE tenant_id = $2", ["916.555.0124", tenantId]);
      const priced = await quote();
      expect(priced.status).toBe(200);
      expect(priced.body).toMatchObject({ fee: 5.99, provider: "uber_direct" });
      expect(providerCalls).toBe(1);
      expect(providerPayloads[0]).toMatchObject({ pickup_phone_number: "+19165550124", dropoff_phone_number: "+19165550123" });
      const records = await pool.query("SELECT customer_id,tenant_id FROM uber_delivery_quotes WHERE id=$1", [priced.body.quoteId]);
      expect(records.rows[0]?.tenant_id).toBe(tenantId);
    } finally {
      spy.mockRestore();
      await pool.query("DELETE FROM uber_delivery_quotes WHERE tenant_id = $1 AND provider_quote_id = $2", [tenantId, "synthetic-quote"]);
      await pool.query("DELETE FROM uber_direct_settings WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM tenant_settings WHERE tenant_id = $1", [tenantId]);
      await pool.query("UPDATE users SET contact_phone = NULL WHERE clerk_id = $1", [identities.trackingCustomer.clerkId]);
      await pool.query("UPDATE catalog_items SET customer_safe_name = $1 WHERE id = $2", ["Merchant Checkout Item", catalogItemId]);
    }
  });

  it("gates the automatic expo claim on cash acceptance or a matching committed capture", async () => {
    const { sql } = await import("drizzle-orm");
    const { expoIsDispatchable } = await import("../../lib/printService");
    // Shadow all four relations for one statement; never create a printable job.
    const result = await dbModule.db.execute(sql`
      WITH fixtures(id, tenant_id, status, payment_status, selected_payment_method, payment_method, payment_intent_id, customer_credit_applied, total) AS (
        VALUES (1,1,'submitted','unpaid','cash','cash',NULL,0,10),
               (2,1,'submitted','unpaid','paypal','paypal',NULL,0,10),
               (3,1,'confirmed','paid','paypal','paypal','ok',2,10),
               (4,1,'cancelled','paid','cash','cash',NULL,0,10),
               (5,1,'confirmed','paid','paypal','paypal','missing',0,10),
               (6,1,'submitted','failed','paypal','paypal',NULL,0,10),
               (7,1,'confirmed','paid','paypal','paypal','short',0,10),
               (8,1,'submitted','unpaid','cash','cash',NULL,0,10),
               (9,1,'closed_for_payment_review','paid','cash','cash',NULL,0,10),
               (10,1,'confirmed','paid','customer_credit','customer_credit',NULL,10,10)
      ), orders AS (
        SELECT *, 'pickup' AS delivery_method, '{"mode":"scheduled"}'::jsonb AS pickup_schedule_snapshot,
          now() + interval '2 hours' AS pickup_at FROM fixtures
      ), payment_attempts(id, tenant_id, order_id, state) AS (
        VALUES (30,1,3,'captured'),(70,1,7,'captured')
      ), payment_captures(payment_attempt_id, tenant_id, provider_capture_id, state, currency, amount) AS (
        VALUES (30,1,'ok','completed','USD',8),(70,1,'short','completed','USD',9)
      ), print_jobs AS (
        SELECT id AS order_id, tenant_id, 'expo_ticket' AS job_output, concat('expo_ticket:1:',id) AS idempotency_key,
          CASE WHEN id = 8 THEN '{}'::jsonb ELSE '{"placement":"v2"}'::jsonb END AS payload_json FROM orders
      )
      SELECT order_id FROM print_jobs WHERE ${expoIsDispatchable()} ORDER BY order_id
    `);
    expect(result.rows.map(row => row.order_id)).toEqual([1, 3, 10]);
  });

  it("blocks a debt added after quoting and keeps the block until full repayment", async () => {
    const acceptance = await as("debtCustomer").post("/api/customer/disclaimer/accept").send({ version: 1 });
    expect(acceptance.status, acceptance.text).toBe(201);
    const { pool } = dbModule;
    const { rows } = await pool.query("SELECT id FROM users WHERE tenant_id=$1 AND clerk_id=$2", [tenantId, identities.debtCustomer.clerkId]);
    const customerId = rows[0].id;
    const { adjustCustomerCredit } = await import("../../payments/customerCredit");
    const adjust = (amountCents: number) => dbModule.db.transaction(tx => adjustCustomerCredit(tx, { tenantId, customerId, actorUserId: legacyCustomerId, amountCents, reason: "Verified fixture debt", idempotencyKey: `debt-route-${crypto.randomUUID()}` }));
    const blocked = await placeOrder("debtCustomer", { afterQuote: async () => { await adjust(-100); } });
    expect(blocked.status, blocked.text).toBe(402);
    expect(blocked.body.error).toBe("CUSTOMER_BALANCE_DUE");
    expect((await pool.query("SELECT count(*)::int AS count FROM orders WHERE tenant_id=$1 AND customer_id=$2", [tenantId, customerId])).rows[0].count).toBe(0);
    await adjust(99);
    // Choose a valid pickup time so pickup validation cannot mask the debt gate.
    const now = new Date();
    const pickupAt = new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),now.getUTCDate()+1,12)).toISOString();
    const blockedQuote = await as("debtCustomer").post("/api/checkout/quote").send({items:[{catalogItemId,quantity:1}],paymentMethod:"cash",deliveryMethod:"pickup",pickupLocationId,pickupAt});
    expect(blockedQuote.status,blockedQuote.text).toBe(402);
    expect(blockedQuote.body.error).toBe("CUSTOMER_BALANCE_DUE");
    await adjust(1);
    const allowed = await placeOrder("debtCustomer");
    expect(allowed.status,allowed.text).toBe(201);
  });

  it("opens the configured staff drawer once without creating an order or cash entry", async () => {
    const { pool } = dbModule;
    const printing = await import("../../lib/printService");
    const route = vi.spyOn(printing, "drawerPrinter").mockResolvedValue({ id: 42 } as never);
    const pulse = vi.spyOn(printing, "pulseRegisterDrawer").mockResolvedValue(true);
    const [original] = (await pool.query("SELECT setup_json FROM lab_tech_shifts WHERE id=$1", [cashierShiftId])).rows;
    const counts = () => pool.query(`
      SELECT (SELECT COUNT(*) FROM orders WHERE tenant_id=$1) AS orders,
        (SELECT COUNT(*) FROM cash_ledger_entries WHERE tenant_id=$1) AS cash,
        (SELECT COUNT(*) FROM print_jobs WHERE tenant_id=$1) AS print
    `, [tenantId]);
    const path = "/api/speed-order/no-sale";
    const requestId = crypto.randomUUID();
    try {
      const before = await counts();
      const denied = await as("legacyCustomer").post(path).set("Authorization", "Bearer fixture").send({ requestId });
      expect(denied.status).toBe(403);
      expect(pulse).not.toHaveBeenCalled();
      await pool.query("UPDATE lab_tech_shifts SET setup_json=$2 WHERE id=$1", [cashierShiftId, { ...original.setup_json, cashStorage: "drawer" }]);
      const sent = await as("cashier").post(path).set("Authorization", "Bearer fixture").send({ requestId });
      expect(sent.status, sent.text).toBe(200);
      expect(route).toHaveBeenCalledWith(tenantId, expect.any(Number), cashierShiftId, { requireRegisterLocation: true });
      const replay = await as("cashier").post(path).set("Authorization", "Bearer fixture").send({ requestId });
      expect(replay.status, replay.text).toBe(409);
      expect(pulse).toHaveBeenCalledTimes(1);
      expect((await counts()).rows).toEqual(before.rows);
      const audit = await pool.query("SELECT action FROM audit_logs WHERE tenant_id=$1 AND resource_id=$2 ORDER BY id", [tenantId, requestId]);
      expect(audit.rows.map(row => row.action)).toEqual(["NO_SALE_DRAWER_CLAIMED", "NO_SALE_DRAWER_SENT"]);
    } finally {
      await pool.query("UPDATE lab_tech_shifts SET setup_json=$2 WHERE id=$1", [cashierShiftId, original.setup_json]);
      route.mockRestore();
      pulse.mockRestore();
    }
  });

  it("lets a fully valid customer without approval provenance or Clerk org claims complete checkout", async () => {
    const disclaimer = await as("legacyCustomer").get("/api/customer/disclaimer");
    expect(disclaimer.status, disclaimer.text).toBe(200);
    const accepted = await as("legacyCustomer").post("/api/customer/disclaimer/accept").send({ version: 1 });
    expect([200, 201], accepted.text).toContain(accepted.status);
    const pickup = await as("legacyCustomer").get("/api/orders/pickup-availability");
    expect(pickup.status, pickup.text).toBe(200);
    const availability = await as("legacyCustomer").post("/api/cart/availability").send({ catalogItemId, quantity: 1 });
    expect(availability.status, availability.text).toBe(200);

    const created = await placeOrder("legacyCustomer");
    expect(created.status, created.text).toBe(201);
    const orderId = created.body.id;
    const placedAlerts = await as("legacyCustomer").get("/api/notifications");
    expect(placedAlerts.status, placedAlerts.text).toBe(200);
    expect(placedAlerts.body.notifications.filter((n:{resourceType:string;resourceId:number;title:string}) =>
      n.resourceType==="order" && n.resourceId===orderId && n.title===`Order #${orderId} placed`)).toHaveLength(1);
    const unauthorizedDrawer = await as("legacyCustomer").post(`/api/orders/${orderId}/closeout`).send({ action: "open_cash_drawer" });
    expect(unauthorizedDrawer.status, unauthorizedDrawer.text).toBe(403);
    expect((await storedOrder(orderId)).paymentStatus).toBe("unpaid");
    for (const path of ["/api/orders", `/api/orders/${orderId}`, `/api/orders/${orderId}/stage`, `/api/orders/${orderId}/notes`]) {
      const response = await as("legacyCustomer").get(path);
      expect(response.status, response.text).toBe(200);
    }

    // Server-side pricing: the catalogue price is authoritative. Cash does
    // not add sales tax. Client totals are ignored.
    const order = await storedOrder(created.body.id);
    expect(order.tenantId).toBe(tenantId);
    expect(order.customerId).toBe(legacyCustomerId);
    expect(Number(order.subtotal)).toBe(20);
    expect(Number(order.tax)).toBe(0);
    expect(Number(order.total)).toBe(20);
    expect(order.paymentStatus).toBe("unpaid");
    const { db, orderItemsTable, usersTable } = dbModule;
    const { eq } = await import("drizzle-orm");
    const lines = await db.select().from(orderItemsTable).where(eq(orderItemsTable.orderId, order.id));
    expect(lines.map(line => [line.catalogItemId, line.quantity, Number(line.unitPrice)])).toEqual([[catalogItemId, 1, 20]]);

    // The fix must not fabricate approval provenance on the account.
    const [customer] = await db.select().from(usersTable).where(eq(usersTable.id, legacyCustomerId));
    expect(customer.approvedByClerkId).toBeNull();
    expect(customer.approvedAt).toBeNull();
    expect(customer.status).toBe("approved");
  });

  it("persists one reusable server-priced digital attempt with no pre-capture order side effects", async () => {
    const { pool } = dbModule;
    const accepted = await as("legacyCustomer").post("/api/customer/disclaimer/accept").send({ version: 1 });
    expect([200, 201], accepted.text).toContain(accepted.status);
    // The attempt-native route must honor the same verified legacy member
    // checkout policy as cash, not stamp approval provenance.
    const option = (await pool.query("SELECT id FROM catalogue_options WHERE tenant_id=$1 AND catalog_item_id=$2 AND active=true ORDER BY id LIMIT 1", [tenantId, catalogItemId])).rows[0].id;
    expect((await pool.query("SELECT approved_by_clerk_id FROM users WHERE id=$1", [legacyCustomerId])).rows[0].approved_by_clerk_id).toBeNull();
    const before = await pool.query<{ attempts: number; orders: number; staffTickets: number; notifications: number; printJobs: number; fulfillmentGroups: number; fulfillmentEvents: number }>(`
      SELECT
        (SELECT count(*)::int FROM digital_checkout_attempts WHERE tenant_id=$1) AS attempts,
        (SELECT count(*)::int FROM orders WHERE tenant_id=$1) AS orders,
        (SELECT count(*)::int FROM orders WHERE tenant_id=$1 AND assigned_csr_user_id IS NOT NULL) AS "staffTickets",
        (SELECT count(*)::int FROM notifications n JOIN users u ON u.id=n.user_id WHERE u.tenant_id=$1) AS notifications,
        (SELECT count(*)::int FROM print_jobs WHERE tenant_id=$1) AS "printJobs",
        (SELECT count(*)::int FROM order_fulfillment_groups WHERE tenant_id=$1) AS "fulfillmentGroups",
        (SELECT count(*)::int FROM cj_fulfillment_events WHERE tenant_id=$1) AS "fulfillmentEvents"`, [tenantId]);
    await expect(assertDowngradeSafe()).resolves.toBeUndefined();
    const staleClient = await placeOrder("legacyCustomer", { paymentMethod: "paypal" });
    expect(staleClient.status, staleClient.text).toBe(409);
    expect(staleClient.body.error).toBe("DIGITAL_CHECKOUT_PREPARATION_REQUIRED");
    const first = await prepareDigitalCheckout("legacyCustomer", { optionId: option });
    expect(first.status, first.text).toBe(201);
    const retry = await prepareDigitalCheckout("legacyCustomer", { optionId: option });
    expect(retry.status, retry.text).toBe(200);
    expect(retry.body).toMatchObject({ attemptId: first.body.attemptId, state: "prepared", replayed: true });
    const conflictingRetry = await prepareDigitalCheckout("legacyCustomer", { quantity: 2, optionId: option });
    expect(conflictingRetry.status, conflictingRetry.text).toBe(409);
    expect(conflictingRetry.body.error).toContain("Idempotency key");
    const after = await pool.query<typeof before.rows[0]>(`
      SELECT
        (SELECT count(*)::int FROM digital_checkout_attempts WHERE tenant_id=$1) AS attempts,
        (SELECT count(*)::int FROM orders WHERE tenant_id=$1) AS orders,
        (SELECT count(*)::int FROM orders WHERE tenant_id=$1 AND assigned_csr_user_id IS NOT NULL) AS "staffTickets",
        (SELECT count(*)::int FROM notifications n JOIN users u ON u.id=n.user_id WHERE u.tenant_id=$1) AS notifications,
        (SELECT count(*)::int FROM print_jobs WHERE tenant_id=$1) AS "printJobs",
        (SELECT count(*)::int FROM order_fulfillment_groups WHERE tenant_id=$1) AS "fulfillmentGroups",
        (SELECT count(*)::int FROM cj_fulfillment_events WHERE tenant_id=$1) AS "fulfillmentEvents"`, [tenantId]);
    expect(after.rows[0]).toEqual({ ...before.rows[0], attempts: before.rows[0]!.attempts + 1 });
    const plan = await pool.query<{ checkout_snapshot: { totals?: { total?: number }; checkoutPlan?: { lines?: unknown[] } }; stock_mapping_snapshot: unknown[] }>("SELECT checkout_snapshot, stock_mapping_snapshot FROM digital_checkout_attempts WHERE id=$1", [first.body.attemptId]);
    expect(plan.rows[0]?.checkout_snapshot.totals?.total).toBeGreaterThanOrEqual(20);
    expect(plan.rows[0]?.checkout_snapshot.checkoutPlan?.lines).toHaveLength(1);
    expect(plan.rows[0]?.stock_mapping_snapshot).toHaveLength(1);
    await expect(assertDowngradeSafe()).rejects.toThrow("DIGITAL_CHECKOUT_DOWNGRADE_BLOCKED");
    expect((await as("legacyCustomer").post(`/api/payments/paypal/attempts/${first.body.attemptId}/cancel`).send({})).status).toBe(200);
    await expect(assertDowngradeSafe()).resolves.toBeUndefined();
  });

  it("reads owned attempt amount and cancels only an uncaptured prepared provider order", async () => {
    const { pool } = dbModule;
    paypal.reset();
    paypal.awaitingApproval = true;
    const prepared = await prepareDigitalCheckout("legacyCustomer", { idempotencyKey: "wallet-cancel-regression-001" });
    expect(prepared.status, prepared.text).toBe(201);
    const id = prepared.body.attemptId;
    const path = `/api/payments/paypal/attempts/${id}`;
    expect((await as("legacyCustomer").get(path)).body).toMatchObject({ amount: expect.stringMatching(/^\d+\.\d{2}$/), currency: "USD", state: "prepared" });
    expect((await as("trackingCustomer").get(path)).status).toBe(404);
    expect((await as("trackingCustomer").post(path + "/cancel").send({})).status).toBe(404);
    expect((await as("legacyCustomer").post(path).send({ fundingSource: "google_pay" })).status).toBe(201);
    expect((await as("legacyCustomer").post(path).send({})).status).toBe(409);
    const earlyCapture = await as("legacyCustomer").post(path + "/capture").send({});
    expect(earlyCapture.status, earlyCapture.text).toBe(409);
    expect(earlyCapture.body.error).toBe("PAYMENT_APPROVAL_REQUIRED");
    paypal.awaitingApproval = false; paypal.providerCapturePending = true;
    const pendingCapture = await as("legacyCustomer").post(path + "/capture").send({});
    expect(pendingCapture.status, pendingCapture.text).toBe(409);
    expect(pendingCapture.body.error).toBe("PAYMENT_RECONCILIATION_REQUIRED");
    expect((await as("legacyCustomer").post(path + "/cancel").send({})).status).toBe(409);
    paypal.awaitingApproval = true; paypal.providerCapturePending = false;

    expect((await pool.query("SELECT state FROM digital_checkout_attempts WHERE id=$1", [id])).rows[0].state).toBe("created");
    expect(paypal.captureCalls).toBe(0);

    // Cash fallback with a new quote cannot create a second order while
    // the first payment may still settle.
    const cashWhilePending = await placeOrder("legacyCustomer");
    expect(cashWhilePending.status, cashWhilePending.text).toBe(409);
    expect(cashWhilePending.body.error).toBe("DIGITAL_PAYMENT_ALREADY_PENDING");
    expect((await as("legacyCustomer").post(path + "/cancel").send({})).body).toMatchObject({ status: "cancelled", replayed: false });
    expect((await as("legacyCustomer").post(path + "/cancel").send({})).body).toMatchObject({ status: "cancelled", replayed: true });
    expect((await as("legacyCustomer").post(path + "/capture").send({})).status).toBe(409);
    expect(paypal.captureCalls).toBe(0);
    expect((await pool.query("SELECT state,finalized_order_id FROM digital_checkout_attempts WHERE id=$1", [id])).rows[0]).toEqual({ state: "cancelled", finalized_order_id: null });
    paypal.reset();
  });

  it("prepares storefront option-ID wallet/card attempts without early orders and rejects malformed, foreign, or unauthorized option requests", async () => {
    const { pool } = dbModule;
    await pool.query("UPDATE users SET approved_by_clerk_id=$3, approved_at=now() WHERE tenant_id=$1 AND id=$2", [tenantId, legacyCustomerId, "checkout_owner_fixture"]);
    const accepted = await as("legacyCustomer").post("/api/customer/disclaimer/accept").send({ version: 1 });
    expect([200,201],accepted.text).toContain(accepted.status);
    const [option, otherOption] = (await pool.query<{id:number;catalog_item_id:number}>(
      "SELECT id,catalog_item_id FROM catalogue_options WHERE tenant_id=$1 AND catalog_item_id IN ($2,$3) AND active ORDER BY catalog_item_id", [tenantId,catalogItemId,specialCatalogItemId])).rows;
    expect(option!.catalog_item_id).toBe(catalogItemId);
    expect(otherOption!.catalog_item_id).toBe(specialCatalogItemId);
    const before = (await pool.query("SELECT (SELECT count(*)::int FROM digital_checkout_attempts WHERE tenant_id=$1) attempts,(SELECT count(*)::int FROM orders WHERE tenant_id=$1) orders,(SELECT count(*)::int FROM order_notification_events WHERE tenant_id=$1) events,(SELECT count(*)::int FROM print_jobs WHERE tenant_id=$1) prints,(SELECT count(*)::int FROM inventory_reservations ir JOIN orders o ON o.id=ir.order_id WHERE o.tenant_id=$1) reservations",[tenantId])).rows[0];
    const capturedBefore = paypal.captureCalls;
    const preparedAttemptIds: number[] = [];
    for (const paymentMethod of ["paypal", "paypal_card"] as const) {
      const response = await prepareDigitalCheckout("legacyCustomer", { optionId: option!.id, paymentMethod, idempotencyKey: `storefront-option-${paymentMethod}-fixture` });
      expect(response.status,response.text).toBe(201);
      preparedAttemptIds.push(response.body.attemptId);
      const stored = (await pool.query("SELECT funding_source,stock_mapping_snapshot,requested_amount,state FROM digital_checkout_attempts WHERE id=$1", [response.body.attemptId])).rows[0]!;
      expect(stored.stock_mapping_snapshot).toEqual([expect.objectContaining({ catalogItemId, optionId: option!.id, quantity:1 })]);
      expect(Number(stored.requested_amount)).toBe(22);
      expect(stored.state).toBe("prepared");
      expect(stored.funding_source).toBe(paymentMethod==="paypal_card"?"card":null);
      const replay = await prepareDigitalCheckout("legacyCustomer", { optionId: option!.id, paymentMethod, idempotencyKey: `storefront-option-${paymentMethod}-fixture` });
      expect(replay.status,replay.text).toBe(200);
      expect(replay.body.attemptId).toBe(response.body.attemptId);
    }
    // 0070 prevents simultaneous options for one catalogue identity, but
    // replacement over time must not reuse the old attempt even at same price.
    const replacementId = 2000000000;
    await pool.query("UPDATE catalogue_options SET id=$3 WHERE tenant_id=$1 AND id=$2", [tenantId,option!.id,replacementId]);
    try {
      const replacement = await prepareDigitalCheckout("legacyCustomer", { optionId:replacementId, paymentMethod:"paypal",idempotencyKey:"storefront-option-paypal-fixture" });
      expect(replacement.status,replacement.text).toBe(409);
      expect(replacement.body.error).toContain("Idempotency key");
    } finally {
      await pool.query("UPDATE catalogue_options SET id=$3 WHERE tenant_id=$1 AND id=$2", [tenantId,replacementId,option!.id]);
    }
    const valid = { optionId: option!.id, idempotencyKey: "storefront-option-denial-fixture" };
    const malformed = await prepareDigitalCheckout("legacyCustomer", { ...valid, prepareItems: [{optionId:option!.id,quantity:1,catalogItemId}] });
    expect(malformed.status,malformed.text).toBe(400);
    const missing = await prepareDigitalCheckout("legacyCustomer", { ...valid, prepareItems: [{optionId:2147483647,quantity:1}] });
    expect(missing.status,missing.text).toBe(404);
    const switched = await prepareDigitalCheckout("legacyCustomer", { ...valid, prepareItems: [{optionId:otherOption!.id,quantity:1}] });
    expect(switched.status,switched.text).toBe(422);
    expect(switched.body.error).toContain("Checkout needs to be prepared");
    const foreign = await prepareDigitalCheckout("legacyCustomer", { ...valid, prepareWho:"otherTrackingCustomer" });
    expect(foreign.status,foreign.text).toBe(404);
    await pool.query("UPDATE users SET approved_by_clerk_id=$2,approved_at=now() WHERE clerk_id=$1",[identities.trackingCustomer.clerkId,"checkout_owner_fixture"]);
    try {
      const wrongOwner = await prepareDigitalCheckout("legacyCustomer", { ...valid, prepareWho:"trackingCustomer" });
      expect(wrongOwner.status,wrongOwner.text).toBe(422);
    } finally {
      await pool.query("UPDATE users SET approved_by_clerk_id=NULL,approved_at=NULL WHERE clerk_id=$1",[identities.trackingCustomer.clerkId]);
    }
    const pending = await prepareDigitalCheckout("legacyCustomer", { ...valid, prepareWho:"pendingCustomer" });
    expect(pending.status,pending.text).toBe(403);
    const staff = await prepareDigitalCheckout("legacyCustomer", { ...valid, prepareWho:"cashier",staffMemberId:legacyCustomerId });
    expect(staff.status,staff.text).toBe(201);
    expect((await as("legacyCustomer").post(`/api/payments/paypal/attempts/${staff.body.attemptId}/cancel`).send({})).status).toBe(200);
    const after = (await pool.query("SELECT (SELECT count(*)::int FROM digital_checkout_attempts WHERE tenant_id=$1) attempts,(SELECT count(*)::int FROM orders WHERE tenant_id=$1) orders,(SELECT count(*)::int FROM order_notification_events WHERE tenant_id=$1) events,(SELECT count(*)::int FROM print_jobs WHERE tenant_id=$1) prints,(SELECT count(*)::int FROM inventory_reservations ir JOIN orders o ON o.id=ir.order_id WHERE o.tenant_id=$1) reservations",[tenantId])).rows[0];
    expect(after).toEqual({...before,attempts:before.attempts+3});
    expect(paypal.captureCalls).toBe(capturedBefore);
    for (const attemptId of preparedAttemptIds) {
      expect((await as("legacyCustomer").post(`/api/payments/paypal/attempts/${attemptId}/cancel`).send({})).status).toBe(200);
    }
  });

  it("prepares storefront option-ID wallet/card attempts without early orders and rejects malformed, foreign, or unauthorized option requests", async () => {
    const { pool } = dbModule;
    await pool.query("UPDATE users SET approved_by_clerk_id=$3, approved_at=now() WHERE tenant_id=$1 AND id=$2", [tenantId, legacyCustomerId, "checkout_owner_fixture"]);
    const accepted = await as("legacyCustomer").post("/api/customer/disclaimer/accept").send({ version: 1 });
    expect([200,201],accepted.text).toContain(accepted.status);
    const [option, otherOption] = (await pool.query<{id:number;catalog_item_id:number}>(
      "SELECT id,catalog_item_id FROM catalogue_options WHERE tenant_id=$1 AND catalog_item_id IN ($2,$3) AND active ORDER BY catalog_item_id", [tenantId,catalogItemId,specialCatalogItemId])).rows;
    expect(option!.catalog_item_id).toBe(catalogItemId);
    expect(otherOption!.catalog_item_id).toBe(specialCatalogItemId);
    const before = (await pool.query("SELECT (SELECT count(*)::int FROM digital_checkout_attempts WHERE tenant_id=$1) attempts,(SELECT count(*)::int FROM orders WHERE tenant_id=$1) orders,(SELECT count(*)::int FROM order_notification_events WHERE tenant_id=$1) events,(SELECT count(*)::int FROM print_jobs WHERE tenant_id=$1) prints,(SELECT count(*)::int FROM inventory_reservations ir JOIN orders o ON o.id=ir.order_id WHERE o.tenant_id=$1) reservations",[tenantId])).rows[0];
    const capturedBefore = paypal.captureCalls;
    for (const paymentMethod of ["paypal", "paypal_card"] as const) {
      const response = await prepareDigitalCheckout("legacyCustomer", { optionId: option!.id, paymentMethod, idempotencyKey: `storefront-option-${paymentMethod}-fixture` });
      expect(response.status,response.text).toBe(201);
      const stored = (await pool.query("SELECT funding_source,stock_mapping_snapshot,requested_amount,state FROM digital_checkout_attempts WHERE id=$1", [response.body.attemptId])).rows[0]!;
      expect(stored.stock_mapping_snapshot).toEqual([expect.objectContaining({ catalogItemId, optionId: option!.id, quantity:1 })]);
      expect(Number(stored.requested_amount)).toBe(20);
      expect(stored.state).toBe("prepared");
      expect(stored.funding_source).toBe(paymentMethod==="paypal_card"?"card":null);
      const replay = await prepareDigitalCheckout("legacyCustomer", { optionId: option!.id, paymentMethod, idempotencyKey: `storefront-option-${paymentMethod}-fixture` });
      expect(replay.status,replay.text).toBe(200);
      expect(replay.body.attemptId).toBe(response.body.attemptId);
    }
    // 0070 prevents simultaneous options for one catalogue identity, but
    // replacement over time must not reuse the old attempt even at same price.
    const replacementId = 2000000000;
    await pool.query("UPDATE catalogue_options SET id=$3 WHERE tenant_id=$1 AND id=$2", [tenantId,option!.id,replacementId]);
    try {
      const replacement = await prepareDigitalCheckout("legacyCustomer", { optionId:replacementId, paymentMethod:"paypal",idempotencyKey:"storefront-option-paypal-fixture" });
      expect(replacement.status,replacement.text).toBe(409);
      expect(replacement.body.error).toContain("Idempotency key");
    } finally {
      await pool.query("UPDATE catalogue_options SET id=$3 WHERE tenant_id=$1 AND id=$2", [tenantId,replacementId,option!.id]);
    }
    const valid = { optionId: option!.id, idempotencyKey: "storefront-option-denial-fixture" };
    const malformed = await prepareDigitalCheckout("legacyCustomer", { ...valid, prepareItems: [{optionId:option!.id,quantity:1,catalogItemId}] });
    expect(malformed.status,malformed.text).toBe(400);
    const missing = await prepareDigitalCheckout("legacyCustomer", { ...valid, prepareItems: [{optionId:2147483647,quantity:1}] });
    expect(missing.status,missing.text).toBe(404);
    const switched = await prepareDigitalCheckout("legacyCustomer", { ...valid, prepareItems: [{optionId:otherOption!.id,quantity:1}] });
    expect(switched.status,switched.text).toBe(422);
    expect(switched.body.error).toContain("Checkout needs to be prepared");
    const foreign = await prepareDigitalCheckout("legacyCustomer", { ...valid, prepareWho:"otherTrackingCustomer" });
    expect(foreign.status,foreign.text).toBe(404);
    await pool.query("UPDATE users SET approved_by_clerk_id=$2,approved_at=now() WHERE clerk_id=$1",[identities.trackingCustomer.clerkId,"checkout_owner_fixture"]);
    try {
      const wrongOwner = await prepareDigitalCheckout("legacyCustomer", { ...valid, prepareWho:"trackingCustomer" });
      expect(wrongOwner.status,wrongOwner.text).toBe(422);
    } finally {
      await pool.query("UPDATE users SET approved_by_clerk_id=NULL,approved_at=NULL WHERE clerk_id=$1",[identities.trackingCustomer.clerkId]);
    }
    const pending = await prepareDigitalCheckout("legacyCustomer", { ...valid, prepareWho:"pendingCustomer" });
    expect(pending.status,pending.text).toBe(403);
    const staff = await prepareDigitalCheckout("legacyCustomer", { ...valid, prepareWho:"cashier",staffMemberId:legacyCustomerId });
    expect(staff.status,staff.text).toBe(400);
    const after = (await pool.query("SELECT (SELECT count(*)::int FROM digital_checkout_attempts WHERE tenant_id=$1) attempts,(SELECT count(*)::int FROM orders WHERE tenant_id=$1) orders,(SELECT count(*)::int FROM order_notification_events WHERE tenant_id=$1) events,(SELECT count(*)::int FROM print_jobs WHERE tenant_id=$1) prints,(SELECT count(*)::int FROM inventory_reservations ir JOIN orders o ON o.id=ir.order_id WHERE o.tenant_id=$1) reservations",[tenantId])).rows[0];
    expect(after).toEqual({...before,attempts:before.attempts+2});
    expect(paypal.captureCalls).toBe(capturedBefore);
  });

  it("routes a verified capture, webhook retry, and reconciliation to one paid order", async () => {
    const { pool } = dbModule;
    paypal.reset();
    const printing = await import("../../lib/printService");
    const observedPaid: number[] = [];
    const expo = vi.spyOn(printing, "enqueueOrderPrintJobs").mockImplementation(async (order) => {
      const committed = await pool.query("SELECT payment_status FROM orders WHERE tenant_id=$1 AND id=$2", [tenantId, order.id]);
      if (committed.rows[0]?.payment_status === "paid") observedPaid.push(order.id);
    });
    try {
      await pool.query("UPDATE users SET approved_by_clerk_id=$3, approved_at=now() WHERE tenant_id=$1 AND id=$2", [tenantId, legacyCustomerId, "checkout_owner_fixture"]);
      const { adjustCustomerCredit } = await import("../../payments/customerCredit");
      await dbModule.db.transaction(tx => adjustCustomerCredit(tx, { tenantId, customerId: legacyCustomerId, actorUserId: cashierId, amountCents: 200, reason: "Disposable digital credit", idempotencyKey: "digital-credit-fixture" }));
      const option = (await pool.query<{id:number}>("SELECT id FROM catalogue_options WHERE tenant_id=$1 AND catalog_item_id=$2 AND active", [tenantId,catalogItemId])).rows[0]!;
      const prepared = await prepareDigitalCheckout("legacyCustomer", { optionId: option.id, credit: 2, tip: 1.25, notes: "Synthetic reviewed notes", idempotencyKey: "finalizer-route-fixture-001" });
      expect(prepared.status, prepared.text).toBe(201);
      const attemptId = prepared.body.attemptId as number;
      const created = await as("legacyCustomer").post(`/api/payments/paypal/attempts/${attemptId}`).send({});
      expect(created.status, created.text).toBe(201);
      expect(created.body.providerOrderId).toBe(paypal.orderId);
      expect((await pool.query("SELECT reserved_balance::text FROM customer_credit_accounts WHERE tenant_id=$1 AND customer_id=$2", [tenantId, legacyCustomerId])).rows[0]?.reserved_balance).toBe("2.00");

      await expect(assertDowngradeSafe()).rejects.toThrow("1 unresolved reviewed attempts; 1 unresolved credit holds");
      expect(expo).not.toHaveBeenCalled();
      const capture = await as("legacyCustomer").post(`/api/payments/paypal/attempts/${attemptId}/capture`).send({});
      expect(capture.status, capture.text).toBe(200);
      const event = { id: "WH-DIGITAL-FIXTURE-001", event_type: "PAYMENT.CAPTURE.COMPLETED", resource: { id: paypal.captureId, supplementary_data: { related_ids: { order_id: paypal.orderId } } } };
      const webhook = await request.post("/api/webhooks/paypal")
        .set("Content-Type", "application/json")
        .set("PayPal-Transmission-Id", "fixture-transmission")
        .set("PayPal-Transmission-Time", new Date().toISOString())
        .set("PayPal-Transmission-Sig", "fixture-signature")
        .set("PayPal-Cert-Url", "https://example.invalid/cert")
        .set("PayPal-Auth-Algo", "SHA256withRSA")
        .send(JSON.stringify(event));
      expect(webhook.status, webhook.text).toBe(200);
      const reconciled = await as("checkoutAdmin").post(`/api/admin/payments/paypal/attempts/${attemptId}/reconcile`).send({});
      expect(reconciled.status, reconciled.text).toBe(200);
      expect(reconciled.body.orderId).toBe(capture.body.orderId);
      const replay = await as("legacyCustomer").post(`/api/payments/paypal/attempts/${attemptId}/capture`).send({});
      expect(replay.status, replay.text).toBe(200);
      expect(replay.body).toMatchObject({ orderId: capture.body.orderId, replayed: true });
      expect(paypal.captureCalls).toBe(1);
      const paid = await storedOrder(capture.body.orderId);
      expect(Number(paid.total) - Number(paid.customerCreditApplied)).toBeCloseTo(Number(paypal.amount));
      await expect(assertDowngradeSafe()).resolves.toBeUndefined();
      expect(paid.customerCreditApplied).toBe("2.00");
      expect(paid.notes).toBe("Synthetic reviewed notes");
      const paidConversion = (paid.checkoutConversionSnapshot as { checkoutConversionToken?: string }).checkoutConversionToken;
      expect(paidConversion).toBeTruthy();
      const cashReplay = await placeOrder("legacyCustomer", { extra: { checkoutConversionToken: paidConversion } });
      expect(cashReplay.status, cashReplay.text).toBe(409);
      expect(cashReplay.body.error).toContain("already used");
      expect(paid.pickupLocationId).toBe(pickupLocationId);
      expect(Number((paid.checkoutConversionSnapshot as { tip?: { amount?: number } }).tip?.amount)).toBe(1.25);
      expect((await pool.query("SELECT balance::text,reserved_balance::text FROM customer_credit_accounts WHERE tenant_id=$1 AND customer_id=$2", [tenantId, legacyCustomerId])).rows[0]).toEqual({ balance: "0.00", reserved_balance: "0.00" });
      expect((await pool.query("SELECT count(*)::int AS count FROM order_fulfillment_groups WHERE order_id=$1", [paid.id])).rows[0]?.count).toBe(1);
      const counts = await pool.query<{ orders: number; captures: number; events: number }>(`
        SELECT (SELECT count(*)::int FROM orders WHERE id=$1 AND payment_status='paid') AS orders,
          (SELECT count(*)::int FROM payment_captures pc JOIN payment_attempts pa ON pa.id=pc.payment_attempt_id WHERE pa.order_id=$1) AS captures,
          (SELECT count(*)::int FROM order_notification_events WHERE order_id=$1) AS events`, [capture.body.orderId]);
      expect(counts.rows[0]).toEqual({ orders: 1, captures: 1, events: 1 });
      const placedAlerts=await as("legacyCustomer").get("/api/notifications");
      expect(placedAlerts.status,placedAlerts.text).toBe(200);
      expect(placedAlerts.body.notifications.filter((n:{resourceType:string;resourceId:number;title:string}) =>
        n.resourceType==="order" && n.resourceId===capture.body.orderId && n.title===`Order #${capture.body.orderId} placed`)).toHaveLength(1);
      const assignment = await pool.query(
        "SELECT assigned_csr_user_id, assigned_shift_id, route_source, fulfillment_status FROM orders WHERE tenant_id=$1 AND id=$2",
        [tenantId, capture.body.orderId],
      );
      expect(assignment.rows).toEqual([{
        assigned_csr_user_id: cashierId, assigned_shift_id: cashierShiftId,
        route_source: "active_csr", fulfillment_status: "submitted",
      }]);
      expect(observedPaid).toEqual([capture.body.orderId]);
      expect(expo).toHaveBeenCalledTimes(1);
      expect(expo).toHaveBeenCalledWith(expect.objectContaining({
        id: capture.body.orderId, tenantId, paymentStatus: "paid", placementExpoOnly: true, assignedShiftId: cashierShiftId,
      }));
    } finally { expo.mockRestore(); }
  });

  it("separates definitive instrument decline from uncertain capture and safely restarts only the former", async () => {
    const { pool } = dbModule;
    paypal.reset();
    paypal.captureFailure = "declined";
    const decline = await prepareDigitalCheckout("legacyCustomer", { idempotencyKey: "fixture-decline-restart-001" });
    expect(decline.status, decline.text).toBe(201);
    const path = `/api/payments/paypal/attempts/${decline.body.attemptId}`;
    expect((await as("legacyCustomer").post(path).send({})).status).toBe(201);
    const failed = await as("legacyCustomer").post(path + "/capture").send({});
    expect(failed.status, failed.text).toBe(409);
    expect(failed.body.error).toBe("PAYMENT_DECLINED_RESTART");
    expect((await as("legacyCustomer").post(path + "/capture").send({})).body.error).toBe("PAYMENT_DECLINED_RESTART");
    expect(paypal.captureCalls).toBe(1);
    expect((await as("legacyCustomer").post(path + "/cancel").send({})).status).toBe(200);
    expect((await pool.query("SELECT state, finalized_order_id FROM digital_checkout_attempts WHERE id=$1", [decline.body.attemptId])).rows[0]).toEqual({ state: "cancelled", finalized_order_id: null });
    await expect(assertDowngradeSafe()).resolves.toBeUndefined();
    paypal.reset();
    paypal.captureFailure = "unknown_outcome";
    const unknown = await prepareDigitalCheckout("legacyCustomer", { idempotencyKey: "fixture-unknown-capture-001" });
    expect(unknown.status, unknown.text).toBe(201);
    const unknownPath = `/api/payments/paypal/attempts/${unknown.body.attemptId}`;
    expect((await as("legacyCustomer").post(unknownPath).send({})).status).toBe(201);
    expect((await as("legacyCustomer").post(unknownPath + "/capture").send({})).status).toBe(502);
    expect((await as("legacyCustomer").post(unknownPath + "/capture").send({})).status).toBe(409);
    expect((await as("legacyCustomer").post(unknownPath + "/cancel").send({})).status).toBe(409);
    expect(paypal.captureCalls).toBe(1);
    expect((await pool.query("SELECT state, finalized_order_id FROM digital_checkout_attempts WHERE id=$1", [unknown.body.attemptId])).rows[0]).toEqual({ state: "capturing", finalized_order_id: null });
    await expect(assertDowngradeSafe()).rejects.toThrow("DIGITAL_CHECKOUT_DOWNGRADE_BLOCKED");
    // Provider eventually confirms the original capture. Recover it once,
    // rather than issuing another provider POST or abandoning it.
    await pool.query("UPDATE inventory_balances SET quantity_on_hand=10 WHERE tenant_id=$1 AND product_id=$2", [tenantId, catalogItemId]);
    paypal.captured = true;
    const recovered = await as("legacyCustomer").post(unknownPath + "/capture").send({});
    expect(recovered.status, recovered.text).toBe(200);
    expect(paypal.captureCalls).toBe(1);
    await expect(assertDowngradeSafe()).resolves.toBeUndefined();
  });

  it("creates a member-owned Speed Order handoff, enforces buyer consent and finalizes only verified payment", async () => {
    const { pool } = dbModule;
    paypal.reset();
    await pool.query("UPDATE inventory_balances SET quantity_on_hand=10 WHERE tenant_id=$1 AND product_id=$2", [tenantId, catalogItemId]);
    const member = String(legacyCustomerId);
    const items = [{ catalogItemId, quantity: 1 }];
    const staffPost = (path: string) => as("cashier").post(path).set("X-Speed-Order-Member-Id", member);
    const converted = await staffPost("/api/cart/convert").send({ items, confirmation: confirmation() });
    expect(converted.status, converted.text).toBe(200);
    const now = new Date();
    const pickupAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()+1, 12)).toISOString();
    const quote = await staffPost("/api/checkout/quote").send({ items, paymentMethod: "paypal", deliveryMethod: "pickup", pickupLocationId, pickupAt });
    expect(quote.status, quote.text).toBe(200);
    const body = { items, paymentMethod: "paypal", checkoutTaxQuoteToken: quote.body.checkoutTaxQuoteToken, checkoutConversionToken: converted.body.checkoutConversionToken, checkoutConversionSnapshot: converted.body, checkoutConfirmation: confirmation() };
    const counts = () => pool.query("SELECT (SELECT count(*)::int FROM orders WHERE tenant_id=$1) orders, (SELECT count(*)::int FROM print_jobs WHERE tenant_id=$1) prints, (SELECT count(*)::int FROM order_notification_events WHERE tenant_id=$1) events, (SELECT count(*)::int FROM customer_credit_ledger WHERE tenant_id=$1) ledger", [tenantId]);
    const before = await counts();
    expect((await as("trackingCustomer").post("/api/checkout/digital/prepare").set("X-Speed-Order-Member-Id", member).set("Idempotency-Key", "speed-unauthorized-001").send(body)).status).toBe(403);
    expect((await as("staffWithoutProvenance").post("/api/checkout/digital/prepare").set("X-Speed-Order-Member-Id", member).set("Idempotency-Key", "speed-unauthorized-002").send(body)).status).toBe(403);
    const otherMember = (await pool.query("SELECT id FROM users WHERE tenant_id=$1 AND clerk_id=$2", [otherTenantId, identities.otherTrackingCustomer.clerkId])).rows[0].id;
    expect((await as("cashier").post("/api/checkout/digital/prepare").set("X-Speed-Order-Member-Id", String(otherMember)).set("Idempotency-Key", "speed-cross-tenant-001").send(body)).status).toBe(404);
    const guest = await as("cashier").post("/api/speed-order/guest").send({});
    expect([200, 201], guest.text).toContain(guest.status);
    expect((await as("cashier").post("/api/checkout/digital/prepare").set("X-Speed-Order-Member-Id", String(guest.body.id)).set("Idempotency-Key", "speed-guest-001").send(body)).status).toBe(422);
    const oldDigital = await staffPost("/api/orders").send({ items, paymentMethod: "paypal", selectedPaymentMethod: "paypal", pickupLocationId, pickupAt, checkoutConversionToken: converted.body.checkoutConversionToken, checkoutConversionSnapshot: converted.body,
      checkoutConfirmation: { ...confirmation(), paymentMethod: "paypal", checkoutTaxQuoteToken: quote.body.checkoutTaxQuoteToken } });
    expect(oldDigital.status, oldDigital.text).toBe(409);
    expect(oldDigital.body.error).toBe("DIGITAL_CHECKOUT_PREPARATION_REQUIRED");
    const prepared = await staffPost("/api/checkout/digital/prepare").set("Idempotency-Key", "speed-qr-fixture-001").send(body);
    expect(prepared.status, prepared.text).toBe(201);
    const id = prepared.body.attemptId;
    const endpoint = `/api/payments/paypal/attempts/${id}`;
    expect((await staffPost("/api/checkout/digital/prepare").set("Idempotency-Key", "speed-qr-fixture-001").send(body)).body).toMatchObject({ attemptId: id, replayed: true });
    expect((await counts()).rows).toEqual(before.rows);
    expect((await pool.query("SELECT customer_id, provider_order_id, finalized_order_id FROM digital_checkout_attempts WHERE id=$1", [id])).rows[0]).toEqual({ customer_id: legacyCustomerId, provider_order_id: null, finalized_order_id: null });
    expect((await as("cashier").get(`/api/speed-order/payment-attempts/${id}`)).body).toEqual({ status: "awaiting_payment" });
    expect((await as("checkoutAdmin").get(`/api/speed-order/payment-attempts/${id}`)).status).toBe(404);
    expect((await as("trackingCustomer").get(endpoint)).status).toBe(404);
    expect((await as("otherTrackingCustomer").get(endpoint)).status).toBe(404);
    expect((await as("trackingCustomer").post(endpoint + "/consent").send({ acceptedAllSalesFinal: true })).status).toBe(404);
    expect((await as("cashier").post(endpoint + "/consent").set("X-Speed-Order-Member-Id", member).send({ acceptedAllSalesFinal: true })).status).toBe(404);
    expect((await as("legacyCustomer").post(endpoint).send({})).body.error).toBe("CUSTOMER_CONSENT_REQUIRED");
    const reviewed = await as("legacyCustomer").get(endpoint);
    expect(reviewed.status, reviewed.text).toBe(200);
    expect(reviewed.body.handoff).toMatchObject({ consented: false, items: [{ quantity: 1 }], total: expect.any(Number), terms: expect.stringContaining("All sales are final") });
    expect((await as("legacyCustomer").post(endpoint + "/consent").send({ acceptedAllSalesFinal: false })).status).toBe(422);
    const consented = await as("legacyCustomer").post(endpoint + "/consent").send({ acceptedAllSalesFinal: true });
    expect(consented.status, consented.text).toBe(200);
    expect(consented.body).toEqual({ consented: true, replayed: false });
    expect((await as("legacyCustomer").post(endpoint + "/consent").send({ acceptedAllSalesFinal: true })).body).toEqual({ consented: true, replayed: true });
    expect((await as("cashier").post(endpoint).set("X-Speed-Order-Member-Id", member).send({})).status).toBe(404);
    expect((await as("cashier").post(`/api/speed-order/payment-attempts/${id}/abandon`).send({})).status).toBe(409);
    expect((await as("legacyCustomer").post(endpoint).send({})).status).toBe(201);
    expect((await counts()).rows).toEqual(before.rows);
    const captured = await as("legacyCustomer").post(endpoint + "/capture").send({});
    expect(captured.status, captured.text).toBe(200);
    const orderId = captured.body.orderId;
    expect((await as("cashier").get(`/api/speed-order/payment-attempts/${id}`)).body).toEqual({ status: "paid", orderId });
    expect((await as("legacyCustomer").get(endpoint)).body.handoff.orderId).toBe(orderId);
    expect((await as("legacyCustomer").post(endpoint + "/capture").send({})).body).toMatchObject({ orderId, replayed: true });
    expect(paypal.captureCalls).toBe(1);
    expect((await storedOrder(orderId)).paymentStatus).toBe("paid");
    expect((await counts()).rows[0].orders).toBe(before.rows[0].orders + 1);
    const audit = await pool.query("SELECT action, actor_id FROM audit_logs WHERE resource_id=$1 AND action LIKE 'SPEED_PAYMENT_HANDOFF_%' ORDER BY id", [String(id)]);
    expect(audit.rows).toEqual([{ action: "SPEED_PAYMENT_HANDOFF_CREATED", actor_id: cashierId }, { action: "SPEED_PAYMENT_HANDOFF_CONSENTED", actor_id: legacyCustomerId }]);
    const afterPaid = await counts();
    const newConverted = await staffPost("/api/cart/convert").send({ items, confirmation: confirmation() });
    expect(newConverted.status, newConverted.text).toBe(200);
    const newQuote = await staffPost("/api/checkout/quote").send({ items, paymentMethod: "paypal", deliveryMethod: "pickup", pickupLocationId, pickupAt });
    expect(newQuote.status, newQuote.text).toBe(200);
    const expired = await staffPost("/api/checkout/digital/prepare").set("Idempotency-Key", "speed-qr-expired-001").send({ ...body, checkoutTaxQuoteToken: newQuote.body.checkoutTaxQuoteToken, checkoutConversionToken: newConverted.body.checkoutConversionToken, checkoutConversionSnapshot: newConverted.body });
    expect(expired.status, expired.text).toBe(201);
    const expiredId = expired.body.attemptId;
    // Disposable fixture simulates time passing without touching any live clock.
    await pool.query("UPDATE digital_checkout_attempts SET checkout_snapshot=jsonb_set(checkout_snapshot,'{quoteExpiresAt}',to_jsonb($2::text)) WHERE id=$1", [expiredId, new Date(Date.now()-60000).toISOString()]);
    expect((await as("cashier").get(`/api/speed-order/payment-attempts/${expiredId}`)).body).toEqual({ status: "expired" });
    const expiredPath = `/api/payments/paypal/attempts/${expiredId}`;
    expect((await as("legacyCustomer").post(expiredPath + "/consent").send({ acceptedAllSalesFinal: true })).body.error).toBe("CHECKOUT_QUOTE_STALE");
    expect((await as("legacyCustomer").post(expiredPath).send({})).status).toBe(409);
    expect((await as("checkoutAdmin").post(`/api/speed-order/payment-attempts/${expiredId}/abandon`).send({})).status).toBe(404);
    expect((await as("cashier").post(`/api/speed-order/payment-attempts/${expiredId}/abandon`).send({})).body).toEqual({ status: "cancelled" });
    expect((await as("cashier").post(`/api/speed-order/payment-attempts/${expiredId}/abandon`).send({})).body).toEqual({ status: "cancelled" });
    expect((await counts()).rows).toEqual(afterPaid.rows);

  });

  it("replays a verified webhook after a post-capture local transaction rollback", async () => {
    const { pool } = dbModule;
    paypal.reset();
    await pool.query("UPDATE users SET approved_by_clerk_id=$3, approved_at=now() WHERE tenant_id=$1 AND id=$2", [tenantId, legacyCustomerId, "checkout_owner_fixture"]);
    // Earlier route cases consume the fixture's initial three units. This
    // case isolates finalizer rollback/replay, so replenish its stock pool
    // rather than accidentally asserting an inventory-shortage rejection.
    await pool.query("UPDATE inventory_balances SET quantity_on_hand=10 WHERE tenant_id=$1 AND product_id=$2", [tenantId, catalogItemId]);
    const reservable = await pool.query<{ quantity: string }>("SELECT quantity_on_hand::text AS quantity FROM inventory_balances WHERE tenant_id=$1 AND product_id=$2", [tenantId, catalogItemId]);
    expect(Number(reservable.rows[0]?.quantity)).toBeGreaterThanOrEqual(1);
    const prepared = await prepareDigitalCheckout("legacyCustomer", { idempotencyKey: "finalizer-rollback-fixture-001" });
    expect(prepared.status, prepared.text).toBe(201);
    const attemptId = prepared.body.attemptId as number;
    expect((await as("legacyCustomer").post(`/api/payments/paypal/attempts/${attemptId}`).send({})).status).toBe(201);
    const baseline = await pool.query<{ orders: number; captures: number; events: number }>("SELECT (SELECT count(*)::int FROM orders WHERE tenant_id=$1) orders, (SELECT count(*)::int FROM payment_captures WHERE tenant_id=$1) captures, (SELECT count(*)::int FROM order_notification_events WHERE tenant_id=$1) events", [tenantId]);
    // Fail inside the finalizer after the provider capture, at downstream work
    // enqueue. PostgreSQL must roll every local order/capture write back.
    await pool.query(`CREATE OR REPLACE FUNCTION checkout_finalizer_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture finalizer write failure'; END $$`);
    await pool.query("CREATE TRIGGER checkout_finalizer_test_fail BEFORE INSERT ON order_notification_events FOR EACH ROW EXECUTE FUNCTION checkout_finalizer_test_fail()");
    let failed!: Awaited<ReturnType<ReturnType<typeof as>["post"]>>;
    try {
      failed = await as("legacyCustomer").post(`/api/payments/paypal/attempts/${attemptId}/capture`).send({});
    } finally {
      await pool.query("DROP TRIGGER IF EXISTS checkout_finalizer_test_fail ON order_notification_events; DROP FUNCTION IF EXISTS checkout_finalizer_test_fail()");
    }
    expect(failed.status, failed.text).toBe(502);
    const beforeReplay = await pool.query<{ orders: number; captures: number; events: number }>("SELECT (SELECT count(*)::int FROM orders WHERE tenant_id=$1) orders, (SELECT count(*)::int FROM payment_captures WHERE tenant_id=$1) captures, (SELECT count(*)::int FROM order_notification_events WHERE tenant_id=$1) events", [tenantId]);
    expect(beforeReplay.rows[0]).toEqual(baseline.rows[0]);
    const pendingBefore = await pool.query("SELECT state, reconciliation_state, provider_order_id, finalized_order_id FROM digital_checkout_attempts WHERE id=$1", [attemptId]);
    await expect(assertDowngradeSafe()).rejects.toThrow("DIGITAL_CHECKOUT_DOWNGRADE_BLOCKED");
    expect((await pool.query("SELECT state, reconciliation_state, provider_order_id, finalized_order_id FROM digital_checkout_attempts WHERE id=$1", [attemptId])).rows).toEqual(pendingBefore.rows);

    const event = { id: "WH-DIGITAL-ROLLBACK-001", event_type: "PAYMENT.CAPTURE.COMPLETED", resource: { id: paypal.captureId, supplementary_data: { related_ids: { order_id: paypal.orderId } } } };
    const replay = await request.post("/api/webhooks/paypal")
      .set("Content-Type", "application/json").set("PayPal-Transmission-Id", "fixture-rollback-transmission")
      .set("PayPal-Transmission-Time", new Date().toISOString()).set("PayPal-Transmission-Sig", "fixture-signature")
      .set("PayPal-Cert-Url", "https://example.invalid/cert").set("PayPal-Auth-Algo", "SHA256withRSA").send(JSON.stringify(event));
    expect(replay.status, replay.text).toBe(200);
    const afterReplay = await pool.query<{ orders: number; captures: number; events: number }>("SELECT (SELECT count(*)::int FROM orders WHERE tenant_id=$1) orders, (SELECT count(*)::int FROM payment_captures WHERE tenant_id=$1) captures, (SELECT count(*)::int FROM order_notification_events WHERE tenant_id=$1) events", [tenantId]);
    expect(afterReplay.rows[0]).toEqual({ orders: baseline.rows[0]!.orders + 1, captures: baseline.rows[0]!.captures + 1, events: baseline.rows[0]!.events + 1 });
    expect(paypal.captureCalls).toBe(1);
  });

  it("keeps a provider capture recoverable when stock runs out after preparation", async () => {
    const { pool } = dbModule;
    paypal.reset();
    await pool.query("UPDATE users SET approved_by_clerk_id=$3, approved_at=now() WHERE tenant_id=$1 AND id=$2", [tenantId, legacyCustomerId, "checkout_owner_fixture"]);
    await pool.query("UPDATE inventory_balances SET quantity_on_hand=0 WHERE tenant_id=$1 AND product_id=$2", [tenantId, catalogItemId]);
    const before = await pool.query<{ orders: number; captures: number; events: number }>("SELECT (SELECT count(*)::int FROM orders WHERE tenant_id=$1) orders, (SELECT count(*)::int FROM payment_captures WHERE tenant_id=$1) captures, (SELECT count(*)::int FROM order_notification_events WHERE tenant_id=$1) events", [tenantId]);
    const prepared = await prepareDigitalCheckout("legacyCustomer", { idempotencyKey: "finalizer-stock-recovery-001" });
    expect(prepared.status, prepared.text).toBe(201);
    const attemptId = prepared.body.attemptId as number;
    expect((await as("legacyCustomer").post(`/api/payments/paypal/attempts/${attemptId}`).send({})).status).toBe(201);
    const failed = await as("legacyCustomer").post(`/api/payments/paypal/attempts/${attemptId}/capture`).send({});
    expect(failed.status, failed.text).toBe(502);
    const failedCounts = await pool.query<{ orders: number; captures: number; events: number }>("SELECT (SELECT count(*)::int FROM orders WHERE tenant_id=$1) orders, (SELECT count(*)::int FROM payment_captures WHERE tenant_id=$1) captures, (SELECT count(*)::int FROM order_notification_events WHERE tenant_id=$1) events", [tenantId]);
    expect(failedCounts.rows[0]).toEqual(before.rows[0]);
    const discovered = await pool.query<{ provider_order_id: string; finalized_order_id: number | null }>("SELECT provider_order_id, finalized_order_id FROM digital_checkout_attempts WHERE id=$1", [attemptId]);
    expect(discovered.rows[0]).toEqual({ provider_order_id: paypal.orderId, finalized_order_id: null });
    await pool.query("UPDATE inventory_balances SET quantity_on_hand=3 WHERE tenant_id=$1 AND product_id=$2", [tenantId, catalogItemId]);
    const recovered = await as("checkoutAdmin").post(`/api/admin/payments/paypal/attempts/${attemptId}/reconcile`).send({});
    expect(recovered.status, recovered.text).toBe(200);
    const recoveredReplay = await as("checkoutAdmin").post(`/api/admin/payments/paypal/attempts/${attemptId}/reconcile`).send({});
    expect(recoveredReplay.status, recoveredReplay.text).toBe(200);
    expect(recoveredReplay.body.orderId).toBe(recovered.body.orderId);
    expect(paypal.captureCalls).toBe(1);
    const after = await pool.query<{ orders: number; captures: number; events: number; sales: number; on_hand: string }>("SELECT (SELECT count(*)::int FROM orders WHERE id=$1 AND payment_status='paid') orders, (SELECT count(*)::int FROM payment_captures pc JOIN payment_attempts pa ON pa.id=pc.payment_attempt_id WHERE pa.order_id=$1) captures, (SELECT count(*)::int FROM order_notification_events WHERE order_id=$1) events, (SELECT count(*)::int FROM inventory_movements WHERE order_id=$1 AND movement_type='sale') sales, (SELECT quantity_on_hand::text FROM inventory_balances WHERE tenant_id=$2 AND product_id=$3) on_hand", [recovered.body.orderId, tenantId, catalogItemId]);
    expect(after.rows[0]).toEqual({ orders: 1, captures: 1, events: 1, sales: 1, on_hand: "2.000000" });
  });

  it("takes a digitally paid checkout through normal closeout and replay with one stock deduction", async () => {
    const { pool } = dbModule;
    paypal.reset();
    await pool.query("UPDATE users SET approved_by_clerk_id=$3, approved_at=now() WHERE tenant_id=$1 AND id=$2", [tenantId, legacyCustomerId, "checkout_owner_fixture"]);
    await pool.query("UPDATE inventory_balances SET quantity_on_hand=6 WHERE tenant_id=$1 AND product_id=$2", [tenantId, catalogItemId]);
    const prepared = await prepareDigitalCheckout("legacyCustomer", { idempotencyKey: "finalizer-paid-closeout-001" });
    expect(prepared.status, prepared.text).toBe(201);
    const attemptId = prepared.body.attemptId as number;
    expect((await as("legacyCustomer").post(`/api/payments/paypal/attempts/${attemptId}`).send({})).status).toBe(201);
    const captured = await as("legacyCustomer").post(`/api/payments/paypal/attempts/${attemptId}/capture`).send({});
    expect(captured.status, captured.text).toBe(200);
    const orderId = captured.body.orderId as number;
    const afterCapture = await pool.query<{ on_hand: string; deductions: number; sales: number }>("SELECT (SELECT quantity_on_hand::text FROM inventory_balances WHERE tenant_id=$1 AND product_id=$2) on_hand, (SELECT count(*)::int FROM inventory_reservations WHERE order_id=$3 AND status='confirmed') deductions, (SELECT count(*)::int FROM inventory_movements WHERE order_id=$3 AND movement_type='sale') sales", [tenantId, catalogItemId, orderId]);
    const ready = await as("checkoutAdmin").post(`/api/orders/${orderId}/mark-ready`).send({});
    expect(ready.status, ready.text).toBe(200);
    const readyAlerts=await as("legacyCustomer").get("/api/notifications");
    expect(readyAlerts.status,readyAlerts.text).toBe(200);
    expect(readyAlerts.body.notifications.filter((n:{resourceType:string;resourceId:number;title:string}) =>
      n.resourceType==="order" && n.resourceId===orderId && n.title===`Order #${orderId} is ready for pickup`)).toHaveLength(1);
    const repeatedReady=await as("checkoutAdmin").post(`/api/orders/${orderId}/mark-ready`).send({});
    expect(repeatedReady.status,repeatedReady.text).toBe(200);
    expect(repeatedReady.body.readyAt).toBe(ready.body.readyAt);
    const completed = await as("checkoutAdmin").post(`/api/orders/${orderId}/complete`).send({});
    expect(completed.status, completed.text).toBe(200);
    const replay = await as("checkoutAdmin").post(`/api/orders/${orderId}/complete`).send({});
    expect(replay.status, replay.text).toBe(200);
    const afterReplay = await pool.query<{ on_hand: string; deductions: number; sales: number }>("SELECT (SELECT quantity_on_hand::text FROM inventory_balances WHERE tenant_id=$1 AND product_id=$2) on_hand, (SELECT count(*)::int FROM inventory_reservations WHERE order_id=$3 AND status='confirmed') deductions, (SELECT count(*)::int FROM inventory_movements WHERE order_id=$3 AND movement_type='sale') sales", [tenantId, catalogItemId, orderId]);
    expect(afterReplay.rows[0]).toEqual(afterCapture.rows[0]);
    expect(afterReplay.rows[0]?.deductions).toBe(1);
    expect(afterReplay.rows[0]).toMatchObject({ on_hand: "5.000000", sales: 1 });
  });

  it("uses the verified pickup fulfillment for ready alerts even without legacy alert provenance",async()=>{
    const {pool}=dbModule;
    const accepted=await as("legacyCustomer").post("/api/customer/disclaimer/accept").send({version:1});
    expect([200,201],accepted.text).toContain(accepted.status);
    await pool.query("UPDATE inventory_balances SET quantity_on_hand=6 WHERE tenant_id=$1 AND product_id=$2",[tenantId,catalogItemId]);
    for(const alertQuote of ["missing"] as const){
      paypal.reset();
      const prepared=await prepareDigitalCheckout("legacyCustomer",{idempotencyKey:`alert-provenance-${alertQuote}`,alertQuote});
      expect(prepared.status,prepared.text).toBe(201);
      const attemptId=prepared.body.attemptId;
      if(alertQuote==="missing")await pool.query("UPDATE digital_checkout_attempts SET checkout_snapshot=checkout_snapshot-'pickupAlertProvenance' WHERE id=$1",[attemptId]);
      const snapshot=await pool.query("SELECT checkout_snapshot FROM digital_checkout_attempts WHERE id=$1",[attemptId]);
      expect(snapshot.rows[0].checkout_snapshot.pickupAlertProvenance).toBeUndefined();
      expect((await as("legacyCustomer").post(`/api/payments/paypal/attempts/${attemptId}`).send({})).status).toBe(201);
      const captured=await as("legacyCustomer").post(`/api/payments/paypal/attempts/${attemptId}/capture`).send({});
      expect(captured.status,captured.text).toBe(200);
      const orderId=captured.body.orderId;
      expect((await as("checkoutAdmin").post(`/api/orders/${orderId}/mark-ready`).send({})).status).toBe(200);
      const alerts=await pool.query("SELECT kind FROM customer_order_alert_jobs WHERE tenant_id=$1 AND order_id=$2 ORDER BY kind",[tenantId,orderId]);
      expect(alerts.rows).toEqual([{kind:"pickup_reminder"},{kind:"pickup_sms"},{kind:"placed"},{kind:"ready"}]);
    }
  });

  it("calculates the cash tender on the server and replays closeout without another sale or ledger debit", async () => {
    const accepted = await as("legacyCustomer").post("/api/customer/disclaimer/accept").send({ version: 1 });
    expect([200, 201]).toContain(accepted.status);
    const { pool } = dbModule;
    await pool.query("UPDATE inventory_balances SET quantity_on_hand=quantity_on_hand+10 WHERE tenant_id=$1 AND product_id=$2 AND location_id=$3", [tenantId, catalogItemId, pickupLocationId]);
    await pool.query("UPDATE inventory_valuation_states SET known_quantity=known_quantity+10, inventory_value=inventory_value+20 WHERE tenant_id=$1 AND catalog_item_id=$2", [tenantId, catalogItemId]);
    const created = await placeOrder("legacyCustomer");
    expect(created.status, created.text).toBe(201);
    const orderId = Number(created.body.id);
    await pool.query("UPDATE orders SET assigned_csr_user_id=$1, assigned_shift_id=$2 WHERE id=$3 AND tenant_id=$4", [cashierId, cashierShiftId, orderId, tenantId]);
    const before = await pool.query("SELECT quantity_on_hand::text AS q FROM inventory_balances WHERE tenant_id=$1 AND product_id=$2 AND location_id=$3", [tenantId, catalogItemId, pickupLocationId]);
    const key = `cash-closeout-${orderId}`;
    const [first, replay] = await Promise.all([
      as("cashier").post(`/api/orders/${orderId}/closeout`).send({ paymentMethod: "cash", amountTendered: "20.00", idempotencyKey: key }),
      as("cashier").post(`/api/orders/${orderId}/closeout`).send({ paymentMethod: "cash", amountTendered: "20.00", idempotencyKey: key }),
    ]);
    expect([first.status, replay.status], JSON.stringify([first.body, replay.body])).toEqual([200, 200]);
    expect([first.body.cash.idempotent, replay.body.cash.idempotent].sort()).toEqual([false, true]);
    const after = await pool.query(`SELECT
      (SELECT quantity_on_hand::text FROM inventory_balances WHERE tenant_id=$1 AND product_id=$2 AND location_id=$3) AS q,
      (SELECT count(*)::int FROM inventory_movements WHERE order_id=$4 AND movement_type='sale') AS sales,
      (SELECT count(*)::int FROM cash_ledger_entries WHERE order_id=$4) AS ledger,
      (SELECT payment_status FROM orders WHERE id=$4) AS payment_status,
      (SELECT tax::text FROM orders WHERE id=$4) AS tax`, [tenantId, catalogItemId, pickupLocationId, orderId]);
    expect(Number(after.rows[0]!.q)).toBe(Number(before.rows[0]!.q) - 1);
    expect(after.rows[0]).toMatchObject({ sales: 1, ledger: 1, payment_status: "paid", tax: "0.00" });
  });

  it("charges Customer Credit once when the same converted checkout is retried", async () => {
    const { pool } = dbModule;
    const { adjustCustomerCredit } = await import("../../payments/customerCredit");
    await pool.query("UPDATE inventory_balances SET quantity_on_hand=quantity_on_hand+10 WHERE tenant_id=$1 AND product_id=$2 AND location_id=$3", [tenantId, catalogItemId, pickupLocationId]);
    await pool.query("UPDATE inventory_valuation_states SET known_quantity=known_quantity+10, inventory_value=inventory_value+20 WHERE tenant_id=$1 AND catalog_item_id=$2", [tenantId, catalogItemId]);
    await dbModule.db.transaction(tx => adjustCustomerCredit(tx, { tenantId, customerId: legacyCustomerId, actorUserId: cashierId, amountCents: 2200, reason: "Disposable checkout credit", idempotencyKey: `credit-funding-${tenantId}` }));
    const accepted = await as("legacyCustomer").post("/api/customer/disclaimer/accept").send({ version: 1 });
    expect([200, 201]).toContain(accepted.status);
    const items = [{ catalogItemId, quantity: 1 }];
    const converted = await as("legacyCustomer").post("/api/cart/convert").send({ items, confirmation: confirmation() });
    expect(converted.status, converted.text).toBe(200);
    const now = new Date();
    const pickupAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 12)).toISOString();
    const quote = await as("legacyCustomer").post("/api/checkout/quote").send({ items, paymentMethod: "customer_credit", customerCreditAmount: 22, deliveryMethod: "pickup", pickupLocationId, pickupAt });
    expect(quote.status, quote.text).toBe(200);
    expect(quote.body).toMatchObject({ customerTax: 2, finalAmountDue: 22, tenderDue: 0 });
    const body = { items, checkoutConversionToken: converted.body.checkoutConversionToken, checkoutConversionSnapshot: converted.body, selectedPaymentMethod: "customer_credit", paymentMethod: "customer_credit", pickupLocationId, pickupAt, checkoutConfirmation: { ...confirmation(), paymentMethod: "customer_credit", customerCreditAmount: 22, checkoutTaxQuoteToken: quote.body.checkoutTaxQuoteToken } };
    const results = await Promise.all([as("legacyCustomer").post("/api/orders").send(body), as("legacyCustomer").post("/api/orders").send(body)]);
    expect(results.map(result => result.status).sort(), JSON.stringify(results.map(result => result.body))).toEqual([200, 201]);
    const orderId = Number(results.find(result => result.status === 201)!.body.id);
    const state = await pool.query(`SELECT
      (SELECT count(*)::int FROM orders WHERE tenant_id=$1 AND customer_id=$2 AND payment_method='customer_credit') AS orders,
      (SELECT count(*)::int FROM inventory_movements WHERE order_id=$3 AND movement_type='sale') AS sales,
      (SELECT count(*)::int FROM customer_credit_ledger WHERE tenant_id=$1 AND customer_id=$2 AND order_id=$3 AND entry_type='order_reservation') AS reservations,
      (SELECT count(*)::int FROM customer_credit_ledger WHERE tenant_id=$1 AND customer_id=$2 AND order_id=$3 AND entry_type='payment_consumption') AS debits,
      (SELECT balance::text FROM customer_credit_accounts WHERE tenant_id=$1 AND customer_id=$2) AS balance,
      (SELECT payment_status FROM orders WHERE id=$3) AS payment_status`, [tenantId, legacyCustomerId, orderId]);
    expect(state.rows[0]).toMatchObject({ orders: 1, sales: 1, reservations: 1, debits: 1, balance: "0.00", payment_status: "paid" });
  });

  it("reserves a normal line and a special from the same component stock pool", async () => {
    const { pool } = dbModule;
    // Earlier fixture scenarios deliberately hold one unit. Add three so this
    // test can prove that an ordinary line and the special contend for one
    // inventory balance rather than the special's cosmetic catalogue stock.
    await pool.query("UPDATE inventory_balances SET quantity_on_hand = quantity_on_hand + 3 WHERE tenant_id=$1 AND product_id=$2", [tenantId, catalogItemId]);
    const normal = await placeOrder("legacyCustomer", { catalogItemId, quantity: 1 });
    expect(normal.status, normal.text).toBe(201);
    const special = await placeOrder("legacyCustomer", { catalogItemId: specialCatalogItemId, quantity: 2 });
    expect(special.status, special.text).toBe(201);
    const rows = await pool.query<{ catalog_item_id: number; quantity: string; order_id: number }>(
      "SELECT catalog_item_id, quantity::text, order_id FROM inventory_reservations WHERE order_id = ANY($1::int[]) ORDER BY order_id, id",
      [[normal.body.id, special.body.id]],
    );
    expect(rows.rows).toEqual([
      { catalog_item_id: catalogItemId, quantity: "1.000000", order_id: normal.body.id },
      { catalog_item_id: catalogItemId, quantity: "2.000000", order_id: special.body.id },
    ]);
    const specialLine = await pool.query<{ variant_snapshot: { specialComponents?: unknown[] } }>("SELECT variant_snapshot FROM order_items WHERE order_id=$1", [special.body.id]);
    expect(specialLine.rows[0]?.variant_snapshot.specialComponents).toHaveLength(1);
  });

  describe("order creation still enforces server-side checkout rules", () => {
    it("never honors client-supplied prices or totals", async () => {
      const res = await placeOrder("legacyCustomer", { extra: { subtotal: 0.01, total: 0.01, items: [{ catalogItemId, quantity: 1, unitPrice: 0.01 }] } });
      if (res.status === 201) {
        const order = await storedOrder(res.body.id);
        expect(Number(order.subtotal)).toBe(20);
        expect(Number(order.tax)).toBe(0);
        expect(Number(order.total)).toBe(20);
      } else {
        expect(res.status, res.text).toBe(400);
      }
    });

    it("requires final-sale confirmation", async () => {
      const res = await placeOrder("legacyCustomer", { confirmation: { acceptedAllSalesFinal: false } });
      expect(res.status, res.text).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(res.body.code).not.toBe("ACCOUNT_APPROVAL_PROVENANCE_REQUIRED");
    });

    it("requires a server-issued conversion matching the submitted cart", async () => {
      const res = await placeOrder("legacyCustomer", { orderQuantity: 2 });
      expect(res.status, res.text).toBe(422);
    });

    it("refuses quantities beyond available stock", async () => {
      const availability = await as("legacyCustomer").post("/api/cart/availability").send({ catalogItemId, quantity: 50 });
      expect(availability.status, availability.text).toBe(409);
      // Conversion does not freeze local stock; the order's reservation does.
      const res = await placeOrder("legacyCustomer", { quantity: 50 });
      expect([409, 422], res.text).toContain(res.status);
      const { db, ordersTable } = dbModule;
      const { sql } = await import("drizzle-orm");
      const oversized = await db.select().from(ordersTable).where(sql`${ordersTable.subtotal} >= 1000`);
      expect(oversized).toHaveLength(0);
    });

    it("refuses a payment processor the tenant has not enabled", async () => {
      const { pool } = dbModule;
      await pool.query("UPDATE admin_settings SET enabled_processors=ARRAY['cash','customer_credit'] WHERE tenant_id=$1", [tenantId]);
      try {
        const res = await placeOrder("legacyCustomer", { paymentMethod: "paypal" });
        expect(res.status, res.text).toBe(422);
      } finally {
        await pool.query("UPDATE admin_settings SET enabled_processors=ARRAY['cash','customer_credit','paypal'] WHERE tenant_id=$1", [tenantId]);
      }
    });
  });

  describe("strict denials on the checkout route", () => {
    const orderBody = () => ({
      orderType: "WALK_IN",
      items: [{ catalogItemId, quantity: 1 }],
      checkoutConfirmation: { ...confirmation(), paymentMethod: "cash" },
      deliveryMethod: "pickup",
    });

    it.each([
      ["pendingCustomer", "ACCOUNT_PENDING_APPROVAL"],
      ["inactiveCustomer", "ACCOUNT_DEACTIVATED"],
      ["rejectedCustomer", "ACCOUNT_REJECTED"],
    ] as const)("denies %s with %s", async (who, code) => {
      for (const call of [
        () => as(who).post("/api/orders").send(orderBody()),
        () => as(who).post("/api/cart/convert").send({ items: [{ catalogItemId, quantity: 1 }], confirmation: confirmation() }),
        () => as(who).post("/api/customer/disclaimer/accept").send({ version: 1 }),
      ]) {
        const res = await call();
        expect(res.status, res.text).toBe(403);
        expect(res.body.code).toBe(code);
      }
    });

    it.each(["unverifiedCustomer", "unprovisionedCustomer", "staffWithoutProvenance"] as const)(
      "does not block an approved Clerk account with provenance or identity provisioning: %s",
      async (who) => {
        for (const call of [
          () => as(who).post("/api/orders").send(orderBody()),
          () => as(who).post("/api/cart/convert").send({ items: [{ catalogItemId, quantity: 1 }], confirmation: confirmation() }),
          () => as(who).get("/api/catalog"),
          () => as(who).get("/api/credits/me"),
        ]) {
          const res = await call();
          expect(res.body.code).not.toBe("ACCOUNT_APPROVAL_PROVENANCE_REQUIRED");
          expect(res.body.code).not.toBe("ACCOUNT_IDENTITY_REQUIRED");
        }
      },
    );

    it("denies a cross-tenant checkout attempt", async () => {
      const res = await as("legacyCustomer").post("/api/orders").send({ ...orderBody(), tenantId: otherTenantId });
      expect(res.status, res.text).toBe(403);
      expect(res.body.error).toBe("Tenant assignment does not match");
    });

    it("denies unauthenticated checkout", async () => {
      const res = await request.post("/api/orders").send(orderBody());
      expect(res.status, res.text).toBe(401);
    });

    it("cannot use customer delegation to bypass the staff approval gate", async () => {
      const response = await as("staffWithoutProvenance").post("/api/cart/convert")
        .set("X-Speed-Order-Member-Id", String(legacyCustomerId))
        .set("X-Order-Correction", encodeURIComponent(JSON.stringify({ orderId: 1,
          expectedUpdatedAt: new Date().toISOString(), reason: "Attempted delegation" })))
        .send({ items: [{ catalogItemId, quantity: 1 }], confirmation: confirmation() });
      expect(response.status, response.text).toBe(403);
    });

    it("keeps staff-only endpoints behind full approval provenance", async () => {
      const res = await as("legacyCustomer").post(`/api/admin/catalogue/products/1/inventory-reconciliation/preview`).send({});
      expect(res.status, res.text).toBe(403);
    });
  });

  it("keeps all active customer orders outside paginated history until parent close, and refuses cross-owner, tenant or guest reads", async () => {
    const { db, ordersTable, usersTable } = dbModule;
    const { eq } = await import("drizzle-orm");
    const [customer] = await db.select().from(usersTable).where(eq(usersTable.clerkId, identities.trackingCustomer.clerkId));
    const [otherCustomer] = await db.select().from(usersTable).where(eq(usersTable.clerkId, identities.otherTrackingCustomer.clerkId));
    const { speedOrderGuestClerkId } = await import("../../lib/speedOrderGuest");
    const [guest] = await db.insert(usersTable).values({
      tenantId, clerkId: speedOrderGuestClerkId(tenantId), role: "user", status: "approved", isActive: true,
      firstName: "Guest", lastName: "Tracking fixture",
    }).onConflictDoNothing().returning();
    const guestId = guest?.id ?? (await db.select().from(usersTable).where(eq(usersTable.clerkId, speedOrderGuestClerkId(tenantId))))[0]!.id;
    const base = { tenantId, customerId: customer.id, subtotal: "10.00", total: "10.00", paymentStatus: "paid", paymentMethod: "paypal", selectedPaymentMethod: "paypal", deliveryMethod: "pickup" };
    const [oldOpen, ready, otherOrder, guestOrder] = await db.insert(ordersTable).values([
      { ...base, status: "submitted", fulfillmentStatus: "submitted", createdAt: new Date("2020-01-01") },
      { ...base, status: "ready", fulfillmentStatus: "completed" },
      { ...base, tenantId: otherTenantId, customerId: otherCustomer.id, status: "ready", fulfillmentStatus: "ready" },
      { ...base, customerId: guestId, status: "ready", fulfillmentStatus: "ready" },
    ]).returning();
    await db.insert(ordersTable).values(Array.from({ length: 25 }, (_, index) => ({
      ...base, status: "completed", fulfillmentStatus: "completed", createdAt: new Date(2026, 0, index + 1),
    })));
    for (const page of [1, 2]) {
      const response = await as("trackingCustomer").get(`/api/orders/customer-status?page=${page}`);
      expect(response.status, response.text).toBe(200);
      expect(response.headers["cache-control"]).toBe("private, no-store");
      expect(response.body.activeOrders.map((order: { id: number }) => order.id).sort()).toEqual([oldOpen.id, ready.id].sort());
      expect(response.body.history).toHaveLength(page === 1 ? 20 : 5);
      expect(response.body.hasMoreHistory).toBe(page === 1);
      expect(response.body.activeOrders[0]).not.toHaveProperty("assignedCsrUserId");
      expect(response.body.activeOrders[0]).not.toHaveProperty("paymentToken");
    }
    await db.update(ordersTable).set({ status: "completed", fulfillmentStatus: "completed", completedAt: new Date() }).where(eq(ordersTable.id, ready.id));
    await db.update(ordersTable).set({ status: "cancelled", fulfillmentStatus: "ready" }).where(eq(ordersTable.id, oldOpen.id));
    const closed = await as("trackingCustomer").get("/api/orders/customer-status");
    expect(closed.status, closed.text).toBe(200);
    expect(closed.body.activeOrders).toEqual([]);
    expect(closed.body.history.map((order: { id: number }) => order.id)).toContain(ready.id);
    const other = await as("otherTrackingCustomer").get("/api/orders/customer-status");
    expect(other.status, other.text).toBe(200);
    expect(other.body.activeOrders.map((order: { id: number }) => order.id)).toEqual([otherOrder.id]);
    for (const target of [otherOrder.id, guestOrder.id]) {
      expect((await as("trackingCustomer").get(`/api/orders/${target}/stage`)).status).toBe(404);
    }
    expect((await as("otherTrackingCustomer").get(`/api/orders/${ready.id}/stage`)).status).toBe(404);
    expect((await as("cashier").get("/api/orders/customer-status").set("X-Speed-Order-Member-Id", String(guestId))).status).toBe(400);
    expect((await as("cashier").get(`/api/orders/${guestOrder.id}/stage`).set("X-Speed-Order-Member-Id", String(guestId))).status).toBe(400);
    expect((await request.get("/api/orders/customer-status")).status).toBe(401);
  });

  it("exposes only the owner's verified assigned active CSR pickup snapshot, handles reassignment/closed shifts and suppresses delivery or payment-review directions", async () => {
    const { db, ordersTable, usersTable, labTechShiftsTable, adminSettingsTable } = dbModule;
    const { eq } = await import("drizzle-orm");
    const { snapshotCustomerPickupInstructions } = await import("../../lib/customerPickupInstructions");
    const [customer] = await db.select().from(usersTable).where(eq(usersTable.clerkId, identities.trackingCustomer.clerkId));
    const [otherCustomer] = await db.select().from(usersTable).where(eq(usersTable.clerkId, identities.debtCustomer.clerkId));
    const [secondCsr] = await db.insert(usersTable).values({
      tenantId, clerkId: "pickup_tracking_csr2", email: "pickup-csr2@example.invalid", normalizedEmail: "pickup-csr2@example.invalid",
      firstName: "Second", lastName: "Private", role: "csr", status: "approved", isActive: true,
    }).returning();
    const settings = {
      shiftLocationOptions: [{ id: "counter", pickupInstructionId: "side", address: "PRIVATE STAFF ADDRESS" }],
      pickupInstructionOptions: [{ id: "side", instructions: "Use the side door.\nGeneral Queue" }],
    };
    const [oldShift] = await db.select().from(labTechShiftsTable).where(eq(labTechShiftsTable.id, cashierShiftId));
    await db.update(labTechShiftsTable).set({ setupJson: { ...oldShift.setupJson as object, shiftLocationId: "counter",
      ...snapshotCustomerPickupInstructions("counter", "Call when here.", settings), wifiPassword: "PRIVATE WIFI" } }).where(eq(labTechShiftsTable.id, cashierShiftId));
    await db.update(adminSettingsTable).set({
      shiftLocationOptions: JSON.stringify(settings.shiftLocationOptions),
      pickupInstructionOptions: JSON.stringify([{ id: "side", instructions: "Newly configured directions" }]),
    }).where(eq(adminSettingsTable.tenantId, tenantId));
    const [nextShift] = await db.insert(labTechShiftsTable).values({
      tenantId, techId: secondCsr.id, status: "active", boxAssignmentId: "tracking-fixture-b",
      setupJson: { shiftLocationId: "counter", pickupNote: "Legacy optional note." },
    }).returning();
    const [order] = await db.insert(ordersTable).values({
      tenantId, customerId: customer.id, subtotal: "10.00", total: "10.00", status: "ready", fulfillmentStatus: "ready",
      paymentStatus: "paid", paymentMethod: "paypal", selectedPaymentMethod: "paypal", deliveryMethod: "pickup",
      assignedShiftId: cashierShiftId, assignedCsrUserId: cashierId,
    }).returning();
    const stage = () => as("trackingCustomer").get(`/api/orders/${order.id}/stage`);
    const initial = await stage();
    expect(initial.status, initial.text).toBe(200);
    expect(initial.headers["cache-control"]).toBe("private, no-store");
    expect(initial.body.pickupInstructions).toBe("Use the side door.\nCall when here.");
    expect(initial.text).not.toMatch(/PRIVATE|General Queue/);
    const mode = await as("cashier").get("/api/shifts/active-csr-status");
    expect(mode.status, mode.text).toBe(200);
    expect(mode.body).not.toHaveProperty("pickupNote");
    expect(mode.body).not.toHaveProperty("shiftLocationId");
    expect(mode.body).not.toHaveProperty("shiftId");
    const otherMode = await as("otherTrackingCustomer").get("/api/shifts/active-csr-status");
    expect(otherMode.status, otherMode.text).toBe(200);
    expect(otherMode.body).toEqual({ hasActiveShift: false, csrDeliveryAvailable: false, deliveryMode: null });
    expect((await as("debtCustomer").get(`/api/orders/${order.id}/stage`)).status).toBe(404);
    expect((await as("cashier").get(`/api/orders/${order.id}/stage`)).status).toBe(404);
    expect(otherCustomer.id).not.toBe(customer.id);
    await db.update(ordersTable).set({ assignedShiftId: nextShift.id, assignedCsrUserId: secondCsr.id }).where(eq(ordersTable.id, order.id));
    expect((await stage()).body.pickupInstructions).toBe("Newly configured directions\nLegacy optional note.");
    await db.update(ordersTable).set({ assignedCsrUserId: cashierId }).where(eq(ordersTable.id, order.id));
    expect((await stage()).body.pickupInstructions).toBeNull();
    await db.update(ordersTable).set({ assignedCsrUserId: secondCsr.id }).where(eq(ordersTable.id, order.id));
    await db.update(labTechShiftsTable).set({ status: "clocked_out", clockedOutAt: new Date() }).where(eq(labTechShiftsTable.id, nextShift.id));
    expect((await stage()).body.pickupInstructions).toBeNull();
    expect((await as("trackingCustomer").get("/api/orders/customer-status")).body.activeOrders.map((row: { id: number }) => row.id)).toContain(order.id);
    await db.update(ordersTable).set({ assignedShiftId: cashierShiftId, assignedCsrUserId: cashierId, deliveryMethod: "csr_delivery" }).where(eq(ordersTable.id, order.id));
    expect((await stage()).body).toMatchObject({ pickupInstructions: null, preparerName: null });
    await db.update(ordersTable).set({ deliveryMethod: "pickup", paymentStatus: "unpaid" }).where(eq(ordersTable.id, order.id));
    expect((await stage()).body.pickupInstructions).toBeNull();
    await db.update(ordersTable).set({ selectedPaymentMethod: "cash" }).where(eq(ordersTable.id, order.id));
    expect((await stage()).body.pickupInstructions).toBe("Use the side door.\nCall when here.");
    await db.update(ordersTable).set({ status: "closed_for_payment_review" }).where(eq(ordersTable.id, order.id));
    expect((await stage()).body.pickupInstructions).toBeNull();
    await db.update(labTechShiftsTable).set({ setupJson: oldShift.setupJson }).where(eq(labTechShiftsTable.id, cashierShiftId));
  });

});
