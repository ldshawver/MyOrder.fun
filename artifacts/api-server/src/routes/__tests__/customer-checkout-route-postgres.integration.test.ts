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
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import supertest from "supertest";

type Identity = { clerkId: string; email: string };
const identities = vi.hoisted(() => ({
  debtCustomer: { clerkId: "checkout_debt_customer", email: "debt-customer@checkout.invalid" },
  legacyCustomer: { clerkId: "checkout_legacy_customer", email: "legacy-customer@checkout.invalid" },
  pendingCustomer: { clerkId: "checkout_pending_customer", email: "pending-customer@checkout.invalid" },
  inactiveCustomer: { clerkId: "checkout_inactive_customer", email: "inactive-customer@checkout.invalid" },
  unverifiedCustomer: { clerkId: "checkout_unverified_customer", email: "unverified-customer@checkout.invalid" },
  unprovisionedCustomer: { clerkId: "checkout_unprovisioned_customer", email: "unprovisioned-customer@checkout.invalid" },
  rejectedCustomer: { clerkId: "checkout_rejected_customer", email: "rejected-customer@checkout.invalid" },
  staffWithoutProvenance: { clerkId: "checkout_staff_no_provenance", email: "staff@checkout.invalid" },
}) as Record<string, Identity>);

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
  let disclaimerText: string;
  let pickupLocationId: number;

  const as = (who: keyof typeof identities) => ({
    get: (path: string) => request.get(path).set("x-checkout-test-user", who),
    post: (path: string) => request.post(path).set("x-checkout-test-user", who),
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
    const { db, pool, tenantsTable, usersTable, adminSettingsTable, catalogItemsTable, inventoryLocationsTable, inventoryBalancesTable } = dbModule;
    const version = await pool.query<{ version: number }>("SELECT current_setting('server_version_num')::int AS version");
    if (version.rows[0]!.version < 160000 || version.rows[0]!.version >= 170000) throw new Error("Expected PostgreSQL 16");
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
      enabledProcessors: ["cash"],
      wcEnabled: false,
    });
    const { saveTenantPayPalSettings } = await import("../../payments/tenantConfig");
    await saveTenantPayPalSettings(tenantId, {
      enabled: true,
      environment: "sandbox",
      clientId: "checkout-fixture-client",
      clientSecret: "checkout-fixture-secret",
      webhookId: "checkout-fixture-webhook",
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
      customerRow("pendingCustomer", { status: "pending" }),
      customerRow("inactiveCustomer", { isActive: false }),
      customerRow("unverifiedCustomer", { identityStatus: "verification_pending" }),
      customerRow("unprovisionedCustomer", { provisioningStatus: "pending" }),
      customerRow("rejectedCustomer", { status: "rejected" }),
      customerRow("staffWithoutProvenance", { role: "csr" }),
    ] as Array<typeof usersTable.$inferInsert>).returning();
    legacyCustomerId = inserted.find(row => row.clerkId === identities.legacyCustomer.clerkId)!.id;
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
    paymentMethod?: "cash" | "paypal";
    confirmation?: Record<string, unknown>;
    extra?: Record<string, unknown>;
  } = {}) {
    const itemId = options.catalogItemId ?? catalogItemId;
    const quantity = options.quantity ?? 1;
    const converted = await as(who).post("/api/cart/convert").send({ items: [{ catalogItemId: itemId, quantity }], confirmation: confirmation() });
    expect(converted.status, converted.text).toBe(200);
    const now = new Date();
    const pickupAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 12)).toISOString();
    const quote = await as(who).post("/api/checkout/quote").send({
      items: [{ catalogItemId: itemId, quantity }], paymentMethod: "cash", deliveryMethod: "pickup", pickupLocationId, pickupAt,
    });
    expect(quote.status, quote.text).toBe(200);
    await options.afterQuote?.();
    const confirmed = { ...confirmation(), paymentMethod: options.paymentMethod ?? "cash", checkoutTaxQuoteToken: quote.body.checkoutTaxQuoteToken, ...options.confirmation };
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

  async function prepareDigitalCheckout(who: keyof typeof identities, options: { catalogItemId?: number; quantity?: number; idempotencyKey?: string } = {}) {
    const itemId = options.catalogItemId ?? catalogItemId;
    const quantity = options.quantity ?? 1;
    const converted = await as(who).post("/api/cart/convert").send({ items: [{ catalogItemId: itemId, quantity }], confirmation: confirmation() });
    expect(converted.status, converted.text).toBe(200);
    return as(who).post("/api/checkout/digital/prepare")
      .set("Idempotency-Key", options.idempotencyKey ?? "prepare-checkout-fixture-001")
      .send({
        items: [{ catalogItemId: itemId, quantity }],
        paymentMethod: "paypal",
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
    // The digital payment mount applies the stricter approved-customer gate.
    // Preserve the legacy-account regression above, then exercise this new
    // online boundary with an explicitly approved customer record.
    await pool.query("UPDATE users SET approved_by_clerk_id=$3, approved_at=now() WHERE tenant_id=$1 AND id=$2", [tenantId, legacyCustomerId, "checkout_owner_fixture"]);
    const before = await pool.query<{ attempts: number; orders: number; staffTickets: number; notifications: number; printJobs: number; fulfillmentGroups: number; fulfillmentEvents: number }>(`
      SELECT
        (SELECT count(*)::int FROM digital_checkout_attempts WHERE tenant_id=$1) AS attempts,
        (SELECT count(*)::int FROM orders WHERE tenant_id=$1) AS orders,
        (SELECT count(*)::int FROM orders WHERE tenant_id=$1 AND assigned_csr_user_id IS NOT NULL) AS "staffTickets",
        (SELECT count(*)::int FROM notifications n JOIN users u ON u.id=n.user_id WHERE u.tenant_id=$1) AS notifications,
        (SELECT count(*)::int FROM print_jobs WHERE tenant_id=$1) AS "printJobs",
        (SELECT count(*)::int FROM order_fulfillment_groups WHERE tenant_id=$1) AS "fulfillmentGroups",
        (SELECT count(*)::int FROM cj_fulfillment_events WHERE tenant_id=$1) AS "fulfillmentEvents"`, [tenantId]);
    const first = await prepareDigitalCheckout("legacyCustomer");
    expect(first.status, first.text).toBe(201);
    const retry = await prepareDigitalCheckout("legacyCustomer");
    expect(retry.status, retry.text).toBe(200);
    expect(retry.body).toMatchObject({ attemptId: first.body.attemptId, state: "prepared", replayed: true });
    const conflictingRetry = await prepareDigitalCheckout("legacyCustomer", { quantity: 2 });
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
    expect(plan.rows[0]?.checkout_snapshot.totals?.total).toBe(20);
    expect(plan.rows[0]?.checkout_snapshot.checkoutPlan?.lines).toHaveLength(1);
    expect(plan.rows[0]?.stock_mapping_snapshot).toHaveLength(1);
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
      const res = await placeOrder("legacyCustomer", { paymentMethod: "paypal" });
      expect(res.status, res.text).toBe(422);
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
});
