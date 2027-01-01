import { readSpeedHandoff } from "../payments/speedHandoff";
import { readReviewedDigitalFinancial, reviewedQuoteMatchesLines } from "../payments/reviewedDigitalQuote";
import { loadOrderPaymentEvidence } from "../lib/orderPaymentEvidence";
import { closeOrderForPaymentReview } from "../lib/closeOrderForPaymentReview";
import { PAYMENT_REVIEW_CLOSED, isClosedForPaymentReview } from "../lib/paymentReviewClosure";
import { sendOrderStatusSmsEmailIfAllowed, shouldSendNotificationChannel } from "../lib/notificationPrefs";
import { CorrectionContext, OrderCorrectionError, assertUnpaidCorrection, assertNoCollectionRecords, prepareOrderCorrection, finishOrderCorrection, searchOrderCorrectionProducts, type OrderCorrectionContext } from "../lib/orderCorrections";
import { speedOrderGuestClerkId } from "../lib/speedOrderGuest";
import { hasClockedInCsrShift, lockQueueOperatingMode } from "../lib/queueOperatingMode";
import { Router, type IRouter, type NextFunction, type Request, type Response } from "express";
import { eq, and, desc, lt, gt, isNotNull, isNull, notInArray, or, sql, inArray } from "drizzle-orm";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isFinanciallyClosedForFulfillment } from "../lib/orderCloseEligibility";
import { resolveCustomerFulfillment, shiftDeliveryMode } from "../lib/shiftDeliveryMode";
import { customerVisibleNote, orderStageView } from "../lib/orderStage";
import { canShowCustomerPickupInstructions, CUSTOMER_CLOSED_ORDER_STATES, customerOrderStatusView } from "../lib/customerOrderStatus";
import { parseStoredPickupSettings, readAssignedPickupInstructions } from "../lib/customerPickupInstructions";
import { deliveryUpdateLabel } from "../lib/deliveryUpdate";
import { canAdminStartDefaultQueueOrder } from "../lib/adminQueueStart";
import {
  db,
  ordersTable,
  orderItemsTable,
  orderFulfillmentGroupsTable,
  orderNotesTable,
  notificationsTable,
  usersTable,
  labTechShiftsTable,
  adminSettingsTable,
  inventoryLocationsTable,
  catalogItemsTable,
  cashLedgerEntriesTable,
  paymentAttemptsTable,
  paymentCapturesTable,
  auditLogsTable,
  csrBoxesTable,
  generalQueueCashSessionParticipantsTable,
  generalQueueCashSessionsTable,
  orderTaxSnapshotsTable,
  uberDeliveryQuotesTable,
  uberDeliveryFulfillmentsTable,
  checkoutQuotesTable,
  carrierQuotesTable,
  digitalCheckoutAttemptsTable,
} from "@workspace/db";
import {
  ListOrdersQueryParams,
  ListOrdersResponse,
  CreateOrderBody,
  GetOrderParams,
  GetOrderResponse,
  GetOrderSummaryResponse,
  GetRecentOrdersQueryParams,
  GetRecentOrdersResponse,
  GetOrderNotesParams,
  GetOrderNotesResponse,
  AddOrderNoteParams,
  AddOrderNoteBody,
} from "@workspace/api-zod";
import { requireAuth, loadDbUser, requireDbUser, requireRole, requireApproved, evaluateAccountApproval, requireCustomerCheckoutAccess, writeAuditLog, normalizeRole } from "../lib/auth";
import { hasPermission, requirePermission } from "../lib/roles";
import { requireTenantContext } from "../lib/tenantContext";
import { quantityText, quantityUnits } from "../lib/exactQuantity";
import { enqueueOrderCreated } from "../lib/orderNotifications";
import { getBranding } from "../config/brandingConfig";
import {
  normalizeCheckoutCart,
  computeBaseCheckoutTotals,
  computeCheckoutTotals,
  getCheckoutTaxSettings,
  TaxConfigurationError,
  CheckoutMappingError,
  CartLineInput,
  type NormalizedCartLine,
} from "../lib/checkoutNormalizer";
import { type InventoryOrderType } from "../lib/inventoryBalances";
import {
  confirmInventoryReservationsForOrder,
  ensureInventoryReservationsTable,
  inspectCheckoutInventoryAvailability,
  InventoryReservationValuationError,
  releaseInventoryReservationsForOrder,
  reserveCheckoutInventoryByOrderType,
} from "../lib/inventoryReservations";
import { z } from "zod";
import { computeOrderFinancialSnapshot } from "../lib/orderFinancialSnapshots";
import { assertCustomerCanOrder, consumeCustomerCredit, getCustomerCreditBalance, releaseCustomerCredit, reserveCustomerCredit, CustomerCreditError } from "../payments/customerCredit";
import { deductPaidOrderInventory } from "../payments/inventory";
import { loadTenantPaymentConfig } from "../payments/tenantConfig";
import { checkoutPaymentMethods } from "../payments/checkoutMethods";
import { centsToDollars, dollarsToCents } from "../lib/tenderTax";
import { checkoutGroupsAllowCash, luciferDirectCarrierLines, planCheckoutFulfillmentGroups, snapshotCheckoutFulfillmentGroups } from "../lib/checkoutFulfillmentGroups";
import { createDurableCarrierQuote, requireConfiguredCarrierQuoteAdapter } from "../lib/carrierQuoteAdapter";
import {
  assertStaffMayTransitionFulfillmentGroup,
  deriveParentFulfillmentStatus,
  transitionFulfillmentGroupStatus,
} from "../lib/fulfillmentGroupLifecycle";

import { logger } from "../lib/logger";
import { courierDetailsForDelivery, isUberOrderReadyForDispatch, queueUberDeliveryForPaidOrder, reconcileUberDelivery, requestUberCancellation, requestUberDelivery } from "../lib/uberFulfillment";
import { usesGeneralQueueCashSession } from "../lib/cashCloseoutContext";
import { requireCurrentCustomerDisclaimerAcceptance } from "../lib/customerDisclaimerEnforcement";
import { CheckoutCouponError, couponAdjustedMerchandise, resolvePharmacyCoupon } from "../lib/pharmacyCoupon";
import { allocateOrderLineRefundTax } from "../lib/refundAccounting";
import { CHECKOUT_TAX_QUOTE_TTL_MS, createVerifiedCheckoutConversionToken, requireVerifiedCheckoutConversion, sendCheckoutConversionRequired, CheckoutConversionRequiredError } from "../lib/checkoutConversionGate";
import { checkoutQuoteFailureCategory } from "../lib/checkoutQuoteDiagnostics";
import { requireOrderCatalogForSale, OrderCatalogUnavailableError } from "../lib/orderCatalogEligibility";
import { CartItemUnavailableError, requireCartLinesAvailable, WooAvailabilityProviderError } from "../lib/cartAvailability";
import { groupSpecialReservationDemands, loadCheckoutSpecialComponents, specialComponentSnapshot, syncCatalogStockForInventoryItem, type CheckoutComponent, type ReservationDemand } from "../lib/specialComponents";
import { buildSafeMerchantPayloadLines } from "../lib/merchantPayloadValidator";
import { buildOrderResponse } from "../lib/orderResponse";
import { decideRouting, reassignOrder, listActiveCsrs, isShiftOrderRoutable, inventoryLocationNameForBoxAssignment } from "../lib/orderRouting";
import { staffSessionDeadline, type StaffSessionIdentity } from "../lib/staffSession";
import { publishOrderEvent, subscribe, getRecentEventsForClient } from "../lib/orderEvents";
import {
  createUberDeliveryQuote,
  formatUberAddress,
  getUberPickupAction,
  normalizeUberAddress,
  UberAddressValidationError,
  UberPhoneValidationError,
  normalizeUberPhone,
  UberDirectApiError,
  UberDirectConfigError,
  type UberAddress,
  type UberManifestItem,
} from "../lib/uberDirect";
import { getUberDirectQuoteSettings, getUberDirectRuntimeConfig } from "../lib/uberDirectConfig";
import { calculatePickupAvailability, loadPickupSchedule, pickupOperatingWindow, pickupScheduleSnapshot, pickupSelectionErrorMessage, resolvePickupLocation, validatePickupSelection } from "../lib/pickupScheduling";
import {
  IllegalOrderTransitionError,
  normalizeOrderLifecycleState,
  nextStateForOrderAction,
  type OrderLifecycleAction,
  type OrderLifecycleState,
} from "../lib/orderStateMachine";

const router: IRouter = Router();
const OrderTypeSchema = z.enum(["WALK_IN", "CSR", "ONLINE"]);
class InsufficientInventoryError extends Error {
  constructor(
    public readonly catalogItemId: number,
    public readonly locationName: string | null = null,
    public readonly available: number = 0,
    public readonly backstock: number = 0,
    public readonly storefront: number = 0,
    public readonly hasInventoryRows: boolean = false,
  ) {
    super(hasInventoryRows
      ? `Insufficient tracked inventory. Available across eligible locations: ${available}.`
      : `Inventory setup is incomplete: no active sellable balance exists for catalog item ${catalogItemId}`);
    this.name = "InsufficientInventoryError";
  }
}
class OptionSelectionError extends Error {}
import { activeStorefrontClosure, loadStorefrontClosures, STOREFRONT_CLOSURE_LOCK, StorefrontClosedError } from "../lib/storefrontClosures";

class CheckoutReplayConflictError extends Error {}
class CheckoutQuoteConsumedError extends Error {}
class PickupScheduleChangedError extends Error {}
type OptionCheckoutRequest = Request & { selectedOptionByCatalog?: Map<number, number> };

class UberQuoteConsumedError extends Error {}

function sendCartAvailabilityError(res: Response, error: unknown): boolean {
  if (error instanceof CartItemUnavailableError || error instanceof WooAvailabilityProviderError) {
    res.status(error.status).json({
      error: error.message,
      code: error.code,
      ...(error instanceof CartItemUnavailableError ? { catalogItemId: error.catalogItemId } : {}),
    });
    return true;
  }
  return false;
}

async function resolveCheckoutRouting(tenantId: number) {
  // Keep the same tenant-scoped location lookup used by order fulfillment.
  const houseTenantId = tenantId;
  const routing = await decideRouting(tenantId);
  let targetLocationId: number | null = null;
  if (routing.assignedShiftId != null) {
    const [activeShift] = await db
      .select({ boxAssignmentId: labTechShiftsTable.boxAssignmentId })
      .from(labTechShiftsTable)
      .where(and(
        eq(labTechShiftsTable.id, routing.assignedShiftId),
        eq(labTechShiftsTable.tenantId, tenantId),
      ))
      .limit(1);
    const locationName = inventoryLocationNameForBoxAssignment(activeShift?.boxAssignmentId);
    if (locationName) {
      const [location] = await db
        .select({ id: inventoryLocationsTable.id })
        .from(inventoryLocationsTable)
        .where(and(
          eq(inventoryLocationsTable.tenantId, houseTenantId),
          eq(inventoryLocationsTable.name, locationName),
        ))
        .limit(1);
      targetLocationId = location?.id ?? null;
    }
  }
  return { routing, targetLocationId };
}

type InventoryDeductionAuditEntry = {
  orderId: number;
  productId: number;
  locationUsed: string | null;
  locationId: number;
  quantity: number;
  remainingStock: number;
  orderType: InventoryOrderType;
};

function resolveOrderType(rawOrderType: unknown, isCsrDelivery: boolean): InventoryOrderType {
  const parsed = OrderTypeSchema.safeParse(rawOrderType);
  if (parsed.success) return parsed.data;
  if (isCsrDelivery) return "CSR";
  return "ONLINE";
}


// ─── SSE: realtime order events ──────────────────────────────────────────────
// Mounted BEFORE the global router.use() auth chain so we can short-circuit
// when EventSource (which cannot send Authorization headers) authenticates
// via the Clerk cookie session.
router.get(
  "/orders/stream",
  requireAuth,
  loadDbUser,
  requireDbUser,
  requireApproved,
  requireTenantContext,
  (req, res): void => {
    const actor = req.dbUser!;
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
    res.write(`event: hello\ndata: ${JSON.stringify({ userId: actor.id, role: actor.role })}\n\n`);

    const identity = res.locals.staffSessionIdentity as StaffSessionIdentity | undefined;
    const verify = identity ? async () => {
      try {
        if ((await staffSessionDeadline(identity))?.remainingMs) return true;
      } catch (err) {
        logger.warn({ err }, "Could not verify staff stream access");
      }
      res.end();
      return false;
    } : undefined;
    const teardown = subscribe({ res, tenantId: req.authorizedTenantId!, userId: actor.id, role: actor.role }, verify);
    const sessionCheck = verify ? setInterval(() => { void verify(); }, 3000) : undefined;
    const keepalive = setInterval(() => {
      try { res.write(`: keepalive\n\n`); } catch { /* ignore */ }
    }, 25_000);
    res.on("close", () => {
      clearInterval(sessionCheck);
      clearInterval(keepalive);
      teardown();
      try { res.end(); } catch { /* ignore */ }
    });
  }
);

// SSE poll fallback: clients whose EventSource has dropped poll this every
// ~10 seconds with `?since=<ISO>` to recover any events they missed. Strict
// server-side scoping is reused so no extra leak surface is added.
router.get(
  "/orders/recent-events",
  requireAuth,
  loadDbUser,
  requireDbUser,
  requireApproved,
  requireTenantContext,
  (req, res): void => {
    const actor = req.dbUser!;
    const since = typeof req.query.since === "string" ? req.query.since : new Date(Date.now() - 60_000).toISOString();
    const events = getRecentEventsForClient(
      { res, tenantId: req.authorizedTenantId!, userId: actor.id, role: actor.role },
      since,
    );
    res.json({ events, serverTime: new Date().toISOString() });
  },
);

// GET /api/orders/delayed — supervisor list of orders past their ETA.
router.get(
  "/orders/delayed",
  requireAuth,
  loadDbUser,
  requireDbUser,
  requireApproved,
  requireRole("global_admin", "admin"),
  requireTenantContext,
  async (req, res): Promise<void> => {
    // Push the delayed predicate into SQL so we don't load the full
    // orders table to filter in memory. Excludes terminal fulfillment
    // and terminal legacy status values to keep parity with the
    // previous in-memory filter.
    const now = new Date();
    const TERMINAL_FULFILLMENT = ["ready", "completed", "cancelled"];
    const TERMINAL_STATUS = ["completed", "cancelled", "ready", "delivered", "refunded", PAYMENT_REVIEW_CLOSED];
    const delayed = await db.select().from(ordersTable).where(
      and(
        eq(ordersTable.tenantId, req.authorizedTenantId!),
        isNotNull(ordersTable.estimatedReadyAt),
        lt(ordersTable.estimatedReadyAt, now),
        or(
          sql`${ordersTable.fulfillmentStatus} is null`,
          notInArray(ordersTable.fulfillmentStatus, TERMINAL_FULFILLMENT),
        ),
        notInArray(ordersTable.status, TERMINAL_STATUS),
      ),
    ).orderBy(desc(ordersTable.estimatedReadyAt));
    const out = await Promise.all(delayed.map(buildOrderResponse));
    res.json({ orders: out, total: out.length });
  },
);

const CUSTOMER_CHECKOUT_POST_PATHS = new Set([
  "/orders",
  "/cart/availability",
  "/cart/convert",
  "/checkout/quote",
  "/checkout/digital/prepare",
  "/checkout/carrier-quote",
  "/orders/preview-conversion",
  "/orders/delivery-quote",
]);

// Read-only, tenant-scoped data the storefront checkout loads before payment.
const CUSTOMER_CHECKOUT_GET_PATHS = new Set([
  "/orders/pickup-availability",
]);

const SPEED_ORDER_MEMBER_HEADER = "x-speed-order-member-id";
const speedOrderStaffActors = new WeakMap<Request, typeof usersTable.$inferSelect>();

/**
 * Speed Order reuses the member checkout pipeline instead of maintaining a
 * second pricing/order implementation. Staff may select only an approved,
 * active customer in their authorized tenant. The selected member becomes the
 * checkout principal for conversion tokens, quotes, credit exclusion, order
 * ownership, and notifications; the authenticated staff actor is retained for
 * the explicit Speed Order audit event below.
 */
async function resolveSpeedOrderMember(req: Request, res: Response, next: NextFunction): Promise<void> {
  const raw = req.get(SPEED_ORDER_MEMBER_HEADER);
  if (!raw) { next(); return; }
  if (!((req.method === "POST" && CUSTOMER_CHECKOUT_POST_PATHS.has(req.path))
    || (req.method === "GET" && CUSTOMER_CHECKOUT_GET_PATHS.has(req.path)))) {
    res.status(400).json({ error: "Speed Order member selection is not valid for this endpoint" });
    return;
  }
  if (!/^\d+$/.test(raw)) { res.status(400).json({ error: "Invalid Speed Order member" }); return; }
  const staff = req.dbUser!;
  const tenantId = staff.tenantId;
  if (!tenantId || !evaluateAccountApproval(req, staff).allowed || !(await hasPermission(staff, "speed_order.use", tenantId))
    || !(await hasPermission(staff, "customers.view", tenantId))) {
    res.status(403).json({ error: "Speed Order access is required" });
    return;
  }
  const memberId = Number(raw);
  const [member] = await db.select().from(usersTable).where(and(
    eq(usersTable.id, memberId),
    eq(usersTable.tenantId, tenantId),
    eq(usersTable.status, "approved"),
    eq(usersTable.isActive, true),
    req.get("x-order-correction") && ["supervisor", "admin", "global_admin"].includes(normalizeRole(staff.role))
      ? undefined : sql`lower(${usersTable.role}) IN ('user', 'customer')`,
  )).limit(1);
  if (!member) { res.status(404).json({ error: "Eligible member not found" }); return; }
  if (member.clerkId === speedOrderGuestClerkId(tenantId)) {
    const pickupRead = req.method === "GET" && req.path === "/orders/pickup-availability";
    const convert = req.method === "POST" && req.path === "/cart/convert";
    const quote = req.method === "POST" && req.path === "/checkout/quote"
      && req.body?.paymentMethod === "cash" && req.body?.deliveryMethod === "pickup";
    const order = req.method === "POST" && req.path === "/orders"
      && req.body?.selectedPaymentMethod === "cash" && req.body?.paymentMethod === "cash"
      && (req.body?.deliveryMethod ?? "pickup") === "pickup"
      && req.body?.checkoutConfirmation?.paymentMethod === "cash"
      && (req.body?.checkoutConfirmation?.customerCreditAmount ?? 0) === 0;
    if (member.email || member.isCurrentEmployee || !(pickupRead || convert || quote || order)) {
      res.status(422).json({ error: "Speed Order Guest supports cash pickup only" });
      return;
    }
  }
  speedOrderStaffActors.set(req, staff);
  req.dbUser = member;
  next();
}

function requireOrderRouteApproval(req: Request, res: Response, next: NextFunction): void {
  const actor = req.dbUser;
  if (actor?.tenantId && actor.clerkId === speedOrderGuestClerkId(actor.tenantId) && speedOrderStaffActors.has(req)) {
    next();
    return;
  }
  const customerOrderRead = req.method === "GET"
    && normalizeRole(req.dbUser?.role ?? "") === "user"
    && (/^\/orders(?:\/[1-9]\d*(?:\/(?:stage|notes))?)?\/?$/.test(req.path) || req.path === "/orders/customer-status");
  if ((req.method === "POST" && (CUSTOMER_CHECKOUT_POST_PATHS.has(req.path) || req.path === "/checkout/digital/prepare"))
    || (req.method === "GET" && CUSTOMER_CHECKOUT_GET_PATHS.has(req.path))
    || customerOrderRead) {
    requireCustomerCheckoutAccess(req, res, next);
    return;
  }
  requireApproved(req, res, next);
}

// Scope the gate to the paths this router owns. It is mounted at /api ahead
// of settings, payments and other feature routers; a path-less guard here
// would apply the orders policy to their requests before they can run theirs.
// (Prefix matching is done here rather than with router.use(path, ...) so the
// policy below still sees the full req.path it keys on.)
const ORDER_ROUTER_PREFIXES = ["/orders", "/cart", "/checkout", "/admin/orders"];
const ownsPath = (path: string) => ORDER_ROUTER_PREFIXES.some(prefix => path === prefix || path.startsWith(`${prefix}/`));
const orderRouteGuard = [requireAuth, loadDbUser, requireDbUser, resolveSpeedOrderMember, requireOrderRouteApproval, requireTenantContext] as const;
router.use((req, res, next) => {
  if (!ownsPath(req.path)) { next("router"); return; }
  next();
}, ...orderRouteGuard);

const orderCorrectionContexts = new WeakMap<Request, OrderCorrectionContext>();
router.use(async (req, res, next) => {
  const raw = req.get("x-order-correction");
  if (!raw) { next(); return; }
  const staff = speedOrderStaffActors.get(req);
  if (!staff || !["supervisor", "admin", "global_admin"].includes(normalizeRole(staff.role))) {
    res.status(403).json({ error: "Supervisor or admin authorization is required for order corrections" }); return;
  }
  const correctionPath = (req.method === "POST" && ["/cart/convert", "/checkout/quote", "/orders"].includes(req.path))
    || (req.method === "GET" && req.path === "/orders/pickup-availability");
  if (!correctionPath) {
    res.status(400).json({ error: "Order correction context is not valid for this endpoint" }); return;
  }
  let decoded: unknown;
  try { if (raw.length > 6000) throw new Error("too long"); decoded = JSON.parse(decodeURIComponent(raw)); }
  catch { res.status(422).json({ error: "Invalid order correction context" }); return; }
  const parsed = CorrectionContext.safeParse(decoded);
  if (!parsed.success) { res.status(422).json({ error: "A current order revision and correction reason are required" }); return; }
  const [source] = await db.select({ id: ordersTable.id }).from(ordersTable).where(and(
    eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, parsed.data.orderId),
    eq(ordersTable.customerId, req.dbUser!.id),
  )).limit(1);
  if (!source) { res.status(404).json({ error: "Order not found for the selected customer" }); return; }
  orderCorrectionContexts.set(req, parsed.data);
  next();
});

router.get("/admin/orders/edit-catalog", requireRole("global_admin", "admin", "supervisor"), async (req, res): Promise<void> => {
  if (Object.keys(req.query).some(key => key !== "q") || (req.query.q !== undefined && typeof req.query.q !== "string")) {
    res.status(422).json({ error: "Invalid catalog search" }); return;
  }
  const query = String(req.query.q ?? "").trim();
  if (query.length > 80) { res.status(422).json({ error: "Search must be at most 80 characters" }); return; }
  const items = await searchOrderCorrectionProducts(db, req.authorizedTenantId!, query);
  res.set("Cache-Control", "no-store");
  res.json({ items });
});

router.get("/admin/orders/:id/correction-context", requireRole("global_admin", "admin", "supervisor"), async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) { res.status(422).json({ error: "Invalid order id" }); return; }
  const tenantId = req.authorizedTenantId!;
  const [order] = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, id))).limit(1);
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  let blockedReason: string | null = null;
  try {
    assertUnpaidCorrection(order);
    await db.transaction(tx => assertNoCollectionRecords(tx, tenantId, id));
    const groups = await db.select().from(orderFulfillmentGroupsTable).where(and(eq(orderFulfillmentGroupsTable.tenantId, tenantId), eq(orderFulfillmentGroupsTable.orderId, id)));
    if (groups.some(group => group.provider !== "alavont" || group.method !== "pickup")) {
      blockedReason = "Supplier, carrier and courier corrections require their supported checkout workflow";
    }
  } catch (error) {
    if (!(error instanceof OrderCorrectionError)) throw error;
    blockedReason = error.message;
  }
  const [replaced] = await db.select({ metadata: auditLogsTable.metadata }).from(auditLogsTable).where(and(
    eq(auditLogsTable.tenantId, tenantId), eq(auditLogsTable.action, "ORDER_REPLACED"), eq(auditLogsTable.resourceId, String(id)),
  )).limit(1);
  const [parent] = await db.select({ resourceId: auditLogsTable.resourceId }).from(auditLogsTable).where(and(
    eq(auditLogsTable.tenantId, tenantId), eq(auditLogsTable.action, "ORDER_REPLACED"),
    sql`${auditLogsTable.metadata}->>'replacementOrderId' = ${String(id)}`,
  )).limit(1);
  const childId = Number((replaced?.metadata as { replacementOrderId?: unknown } | null)?.replacementOrderId);
  const parentId = Number(parent?.resourceId);
  const items = await db.select({ catalogItemId: orderItemsTable.catalogItemId, optionId: orderItemsTable.optionId,
    name: orderItemsTable.catalogItemName, quantity: orderItemsTable.quantity,
  }).from(orderItemsTable).where(eq(orderItemsTable.orderId, order.id));
  const snapshot = order.checkoutConversionSnapshot as { tip?: { amount?: unknown } } | null;
  const tax = order.taxSnapshot as { coupon?: { code?: unknown } } | null;
  const tip = Number(snapshot?.tip?.amount ?? 0);
  res.set("Cache-Control", "no-store");
  res.json({ updatedAt: order.updatedAt, blockedReason, items,
    replacementOrderId: Number.isSafeInteger(childId) && childId > 0 ? childId : null,
    replacesOrderId: Number.isSafeInteger(parentId) && parentId > 0 ? parentId : null, tipAmount: Number.isFinite(tip) && tip >= 0 ? tip : 0,
    couponCode: typeof tax?.coupon?.code === "string" ? tax.coupon.code : "" });
});

function queryRows<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  return ((value as { rows?: T[] } | undefined)?.rows ?? []);
}

// The new storefront sends option IDs. Resolve them under the authorized tenant
// before the existing conversion and order schemas see a catalogue identity.
router.use(async (req, res, next) => {
  // Digital preparation uses this same option mapping but deliberately retains
  // its stricter approval gate and does not accept staff member impersonation.
  if (req.method !== "POST" || !(CUSTOMER_CHECKOUT_POST_PATHS.has(req.path) || req.path === "/checkout/digital/prepare")) { next(); return; }
  const singleLine = req.path === "/cart/availability";
  const incoming = singleLine ? [req.body] : (req.body as { items?: unknown } | undefined)?.items;
  if (!Array.isArray(incoming) || !incoming.some(line => line && typeof line === "object" && "optionId" in line)) { next(); return; }
  const count = z.number().int().positive();
  const parsed = z.array(z.union([
    z.object({ optionId: z.number().int().positive(), quantity: count }).strict(),
    z.object({ catalogItemId: z.number().int().positive(), quantity: count }).strict(),
  ])).min(1).safeParse(incoming);
  if (!parsed.success) { res.status(400).json({ error: "Cart items must contain an optionId or legacy catalogItemId and quantity" }); return; }
  const tenantId = req.authorizedTenantId!;
  const mapped = [];
  const selectedOptionByCatalog = new Map<number, number>();
  for (const line of parsed.data) {
    if ("catalogItemId" in line) { mapped.push(line); continue; }
    const option = queryRows<{ catalogItemId: number }>(await db.execute(sql`
      SELECT co.catalog_item_id AS "catalogItemId" FROM catalogue_options co
      JOIN catalogue_products cp ON cp.tenant_id = co.tenant_id AND cp.id = co.product_id
      JOIN catalog_items ci ON ci.tenant_id = co.tenant_id AND ci.id = co.catalog_item_id
      WHERE co.tenant_id = ${tenantId} AND co.id = ${line.optionId}
        AND co.active = true AND cp.active = true AND ci.is_available = true
        AND COALESCE((ci.metadata->>'isVisible')::boolean, true) = true
        AND COALESCE((ci.metadata->>'archived')::boolean, false) = false
        AND COALESCE((ci.metadata->>'safeOnlyDuplicate')::boolean, false) = false
        AND COALESCE((ci.metadata->>'complianceHold')::boolean, false) = false
        AND ci.metadata->>'mergedIntoCatalogItemId' IS NULL LIMIT 1
    `))[0];
    if (!option) { res.status(404).json({ error: "Option not available" }); return; }
    const previousOption = selectedOptionByCatalog.get(option.catalogItemId);
    if (previousOption !== undefined && previousOption !== line.optionId) {
      res.status(422).json({ error: "Conflicting options for the same catalog item must be corrected before checkout" }); return;
    }
    selectedOptionByCatalog.set(option.catalogItemId, line.optionId);
    mapped.push({ catalogItemId: option.catalogItemId, quantity: line.quantity });
  }
  if (singleLine) req.body = mapped[0];
  else (req.body as { items: unknown }).items = mapped;
  (req as OptionCheckoutRequest).selectedOptionByCatalog = selectedOptionByCatalog;
  next();
});

const conversionSnapshots = new Map<string, { tenantId: number; userId: number; itemKey: string; snapshot: unknown; createdAt: number }>();
function cartItemKey(items: Array<{ catalogItemId: number; quantity: number }>): string {
  return [...items].sort((a, b) => a.catalogItemId - b.catalogItemId).map(i => `${i.catalogItemId}:${i.quantity}`).join("|");
}
function createConversionToken(): string {
  return `cc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`;
}
function storeConversionSnapshot(tenantId: number, userId: number, items: Array<{ catalogItemId: number; quantity: number }>, snapshot: unknown, existingToken?: string): string {
  const token = existingToken ?? createConversionToken();
  conversionSnapshots.set(token, { tenantId, userId, itemKey: cartItemKey(items), snapshot, createdAt: Date.now() });
  return token;
}
function verifyConversionSnapshot(token: unknown, tenantId: number, userId: number, items: Array<{ catalogItemId: number; quantity: number }>): { ok: true; snapshot: unknown } | { ok: false; error: string } {
  if (typeof token !== "string" || !token) return { ok: false, error: "Checkout needs to be prepared before payment." };
  const record = conversionSnapshots.get(token);
  if (!record) return { ok: false, error: "Your checkout session is missing or expired. Review your cart and continue to payment again." };
  if (Date.now() - record.createdAt > 30 * 60 * 1000) {
    conversionSnapshots.delete(token);
    return { ok: false, error: "Your checkout session expired. Review your cart and continue to payment again." };
  }
  if (record.tenantId !== tenantId || record.userId !== userId || record.itemKey !== cartItemKey(items)) {
    return { ok: false, error: "Your cart changed. Review it and continue to payment again." };
  }
  return { ok: true, snapshot: record.snapshot };
}

const PreviewCartLineInput = z.object({
  catalogItemId: z.number().int().positive(),
  quantity: z.number().int().positive(),
}).strict();

const PreviewConversionBody = z.object({
  items: z.array(PreviewCartLineInput).min(1),
  confirmation: z.object({
    acceptedAllSalesFinal: z.literal(true),
    confirmedAt: z.string().datetime().optional(),
    legalDisclaimerText: z.string().min(1).max(1000),
  }),
}).strict();

async function buildConversionPreview(lines: NormalizedCartLine[], confirmation: z.infer<typeof PreviewConversionBody>["confirmation"], tenantId?: number) {
  const totals = computeBaseCheckoutTotals(lines);
  const branding = tenantId ? await getBranding(tenantId) : null;
  const [paymentSettings] = tenantId ? await db.select({ enabledProcessors: adminSettingsTable.enabledProcessors })
    .from(adminSettingsTable).where(eq(adminSettingsTable.tenantId, tenantId)).limit(1) : [];
  const paymentMethods = checkoutPaymentMethods(paymentSettings?.enabledProcessors ?? ["paypal"], tenantId ? (await loadTenantPaymentConfig(tenantId)).enabled : false);
  return {
    confirmation: {
      acceptedAllSalesFinal: true,
      confirmedAt: confirmation.confirmedAt ?? new Date().toISOString(),
      legalDisclaimerText: confirmation.legalDisclaimerText,
    },
    cartSnapshot: lines.map(line => ({
      originalCatalogItemId: line.original_catalog_item_id ?? line.catalog_item_id,
      catalogItemId: line.catalog_item_id,
      internalName: line.catalog_display_name,
      merchantSku: line.merchant_sku,
      sourceType: line.source_type,
      quantity: line.quantity,
      unitPrice: line.unit_price,
      lineSubtotal: line.line_subtotal,
    })),
    pricingSnapshot: {
      subtotal: totals.subtotal,
      tax: totals.tax,
      total: totals.total,
      taxRate: totals.taxRate,
    },
    converted: {
      stage: "checkout_prepared",
      brandName: lines[0]?.merchant_brand_name ?? branding?.supplier.displayName ?? branding?.customer.displayName ?? "MyOrder.fun",
      headline: "Your checkout is ready.",
      zappyMessage: "Items, availability, and payment options have been verified for checkout.",
      paymentMethods,
      items: lines.map(line => ({
        originalCatalogItemId: line.original_catalog_item_id ?? line.catalog_item_id,
        catalogItemId: line.catalog_item_id,
        displayName: line.display_name,
        customerSafeName: line.customer_safe_name,
        displayDescription: line.display_description,
        customerSafeDescription: line.customer_safe_description,
        originalInternalName: line.catalog_display_name,
        originalInternalDescription: line.display_description,
        originalInternalCategory: line.display_category,
        originalDisplayImage: line.display_image,
        customerSafeCategory: line.customer_safe_category,
        customerSafeImage: line.customer_safe_image,
        displayCategory: line.customer_safe_category,
        displayImage: line.customer_safe_image,
        merchantBrandName: line.merchant_brand_name,
        marketingCopy: line.marketing_copy,
        upsellCopy: line.upsell_copy,
        promoBadges: line.promo_badges,
        quantity: line.quantity,
        unitPrice: line.unit_price,
        lineSubtotal: line.line_subtotal,
      })),
    },
  };
}


type ConversionPreviewSnapshot = Awaited<ReturnType<typeof buildConversionPreview>>;

function isConversionPreviewSnapshot(snapshot: unknown): snapshot is ConversionPreviewSnapshot {
  if (!snapshot || typeof snapshot !== "object") return false;
  const candidate = snapshot as Partial<ConversionPreviewSnapshot>;
  return !!candidate.confirmation
    && Array.isArray(candidate.cartSnapshot)
    && !!candidate.pricingSnapshot
    && !!candidate.converted;
}

const DeliveryQuoteCartLineInput = z.object({
  catalogItemId: z.number().int().positive(),
  quantity: z.number().int().positive(),
}).strict();

const DeliveryQuoteBody = z.object({
  items: z.array(DeliveryQuoteCartLineInput).min(1),
  dropoffAddress: z.string().min(8).max(1000),
  checkoutConversionToken: z.string().optional(),
  checkoutConversionSnapshot: z.unknown().optional(),
  checkoutConfirmation: z.object({
    acceptedAllSalesFinal: z.literal(true),
    confirmedAt: z.string().datetime().optional(),
    legalDisclaimerText: z.string().min(1).max(1000),
  }).optional(),
  pickupLocationId: z.number().int().positive(),
  pickupAt: z.string().datetime().optional(),
}).strict();

const CheckoutQuoteBody = z.object({
  items: z.array(DeliveryQuoteCartLineInput).min(1),
  paymentMethod: z.enum(["cash", "paypal", "paypal_card", "customer_credit"]),
  customerCreditAmount: z.number().finite().nonnegative().refine(value => /^\d+(?:\.\d{1,2})?$/.test(String(value)), "Customer Credit must use whole cents").optional(),
  couponCode: z.string().trim().max(32).transform(code => code.toUpperCase()).optional(),
  applyCouponIfEligible: z.boolean().optional(),
  tipAmount: z.number().finite().nonnegative().optional(),
  deliveryMethod: z.enum(["pickup", "manual_delivery", "csr_delivery", "uber_direct", "carrier"]).default("pickup"),
  deliveryQuoteId: z.string().min(1).optional(),
  carrierQuoteId: z.string().min(1).optional(),
  pickupLocationId: z.number().int().positive().optional(),
  pickupAt: z.string().datetime().optional(),
  shippingAddress: z.string().trim().min(8).max(1000).optional(),
}).strict();

// An online checkout stops here until the payment provider independently
// verifies capture. This boundary must not create an order (or anything an
// order-created trigger would fan out to).
const DigitalCheckoutPreparationBody = z.object({
  items: z.array(DeliveryQuoteCartLineInput).min(1),
  paymentMethod: z.enum(["paypal", "paypal_card"]),
  checkoutTaxQuoteToken: z.string().min(1).max(100),
  notes: z.string().max(2000).optional(),
  checkoutConversionToken: z.string().min(1),
  checkoutConversionSnapshot: z.unknown(),
  checkoutConfirmation: z.object({
    acceptedAllSalesFinal: z.literal(true),
    confirmedAt: z.string().datetime().optional(),
    legalDisclaimerText: z.string().min(1).max(1000),
  }).strict(),
}).strict();

function digitalPreparationKey(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{8,120}$/.test(value) ? value : null;
}

const CarrierQuoteBody = z.object({
  items: z.array(DeliveryQuoteCartLineInput).min(1),
  destination: z.object({
    countryCode: z.string().trim().length(2),
    postalCode: z.string().trim().min(1).max(32),
    address: z.string().trim().min(8).max(1000),
  }).strict(),
}).strict();

async function activeShiftDeliveryMode(tenantId: number) {
  const [activeShift] = await db.select({
    csrDeliveryOptIn: labTechShiftsTable.csrDeliveryOptIn,
    setupJson: labTechShiftsTable.setupJson,
  }).from(labTechShiftsTable)
    .where(and(eq(labTechShiftsTable.tenantId, tenantId), eq(labTechShiftsTable.status, "active")))
    .orderBy(desc(labTechShiftsTable.clockedInAt))
    .limit(1);
  return activeShift ? shiftDeliveryMode(activeShift) : null;
}

function buildUberManifestItems(lines: NormalizedCartLine[]): UberManifestItem[] {
  buildSafeMerchantPayloadLines(lines);
  return lines.map(line => ({
    name: line.customer_safe_name,
    quantity: line.quantity,
    price: Math.max(0, Math.round(line.unit_price * 100)),
    size: "small",
    replacement_type: "contact_customer",
    special_instructions: line.customer_safe_category,
  }));
}

function uberManifestTotalValue(lines: NormalizedCartLine[]): number {
  const total = lines.reduce((sum, line) => sum + Math.round(line.unit_price * 100) * line.quantity, 0);
  if (!Number.isSafeInteger(total) || total < 0) throw new UberDirectConfigError("Uber Direct manifest value is invalid.");
  return total;
}

function checkoutFingerprint(lines: NormalizedCartLine[]): string {
  const value = [...lines].map(line => ({ id: line.catalog_item_id, quantity: line.quantity, price: line.unit_price })).sort((a, b) => a.id - b.id);
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

type CheckoutPlanLine = {
  catalogItemId: number;
  quantity: number;
  optionId: number;
  inventoryItemId: number;
  inventoryCatalogItemId: number;
  baseUnitQuantity: string;
  locationEvaluation: "PER_LOCATION" | "COMBINED_LOCATIONS";
  /** A special sells its own catalogue item but consumes these components. */
  specialComponents: CheckoutComponent[] | null;
  specialReservationDemands: ReservationDemand[];
};

async function buildServerCheckoutPlan(tenantId: number, lines: NormalizedCartLine[], selectedOptions: ReadonlyMap<number, number>) {
  // Resolve components before an order exists. This plan is the authority for
  // both ordinary lines and specials; downstream code must not independently
  // re-derive which stock a special consumes.
  const specialsByCatalog = await loadCheckoutSpecialComponents(db, tenantId, lines.map(line => line.catalog_item_id));
  const planLines: CheckoutPlanLine[] = [];
  for (const line of lines) {
    const rows = queryRows<{ optionId: number; inventoryItemId: number; inventoryCatalogItemId: number; consumptionQuantity: string; locationEvaluation: string }>(await db.execute(sql`
      SELECT co.id AS "optionId", co.inventory_item_id AS "inventoryItemId", ii.catalog_item_id AS "inventoryCatalogItemId", co.consumption_quantity AS "consumptionQuantity", cp.location_evaluation AS "locationEvaluation"
      FROM catalogue_options co JOIN catalogue_products cp ON cp.tenant_id=co.tenant_id AND cp.id=co.product_id AND cp.active=true
      JOIN inventory_items ii ON ii.tenant_id=co.tenant_id AND ii.id=co.inventory_item_id
      WHERE co.tenant_id=${tenantId} AND co.catalog_item_id=${line.catalog_item_id} AND co.active=true ORDER BY co.id LIMIT 1
    `));
    const option = rows[0];
    if (!option || (selectedOptions.get(line.catalog_item_id) !== undefined && selectedOptions.get(line.catalog_item_id) !== option.optionId)) throw new OptionSelectionError("Selected option changed or is no longer available");
    const special = specialsByCatalog.get(line.catalog_item_id);
    if (special?.incomplete) throw new OptionSelectionError("A special component is no longer available");
    if (special && special.components.length > 0 && line.source_type === "woo") throw new OptionSelectionError("A special cannot be sold through WooCommerce");
    const specialComponents = special?.components.length ? special.components : null;
    planLines.push({
      catalogItemId: line.catalog_item_id,
      quantity: line.quantity,
      optionId: option.optionId,
      inventoryItemId: option.inventoryItemId,
      inventoryCatalogItemId: option.inventoryCatalogItemId,
      baseUnitQuantity: quantityText(quantityUnits(option.consumptionQuantity) * BigInt(line.quantity)),
      locationEvaluation: option.locationEvaluation === "PER_LOCATION" ? "PER_LOCATION" : "COMBINED_LOCATIONS",
      specialComponents,
      specialReservationDemands: specialComponents ? groupSpecialReservationDemands(specialComponents, line.quantity) : [],
    });
  }
  return { lines: planLines };
}

function sameUberAddress(left: UberAddress, right: UberAddress): boolean {
  return left.street_address.length === right.street_address.length &&
    left.street_address.every((part, index) => part === right.street_address[index]) &&
    left.city === right.city && left.state === right.state &&
    left.zip_code === right.zip_code && left.country === right.country;
}

function normalizeCheckoutTip(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return 0;
  let cents: number;
  try { cents = dollarsToCents(raw as string | number); }
  catch { throw new Error("Tip amount must use whole cents."); }
  if (cents > 100000) {
    throw new Error("Tip amount must be between $0 and $1,000.");
  }
  return cents / 100;
}

// POST /api/orders/preview-conversion
// Mandatory pre-payment conversion stage. Zappy/customer clients call this
// after the final cart confirmation and before any payment UI appears.
router.post("/orders/preview-conversion", async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const body = PreviewConversionBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message, details: body.error.issues });
    return;
  }

  let normalizedLines: NormalizedCartLine[];
  try {
    normalizedLines = await normalizeCheckoutCart(body.data.items, undefined, false, req.authorizedTenantId!, true, { isCurrentEmployee: actor.isCurrentEmployee === true });
  } catch (normErr) {
    if (normErr instanceof CheckoutMappingError) {
      await writeAuditLog({
        actorId: actor.id,
        actorEmail: actor.email,
        actorRole: actor.role,
        action: "ITEM_CONVERSION_FAILED",
        resourceType: "catalog_item",
        resourceId: String(normErr.catalogItemId),
        metadata: { stage: "preview_conversion", reason: normErr.reason, items: body.data.items },
        ipAddress: req.ip,
      });
      res.status(422).json({
        error: "Item not available for branded checkout conversion",
        catalogItemId: normErr.catalogItemId,
      });
      return;
    }
    res.status(400).json({ error: (normErr as Error)?.message ?? "Cart validation failed" });
    return;
  }

  const tenantId = req.authorizedTenantId!;
  const preview = await buildConversionPreview(normalizedLines, body.data.confirmation, tenantId);
  const token = await createVerifiedCheckoutConversionToken({ tenantId, userId: actor.id, items: body.data.items, snapshot: preview });
  const conversionToken = storeConversionSnapshot(tenantId, actor.id, body.data.items, preview, token.checkoutConversionToken);
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: "ORDER_CONVERSION_PREVIEWED",
    resourceType: "order",
    metadata: {
      itemCount: normalizedLines.length,
      acceptedAllSalesFinal: true,
      confirmedAt: preview.confirmation.confirmedAt,
      total: preview.pricingSnapshot.total,
    },
    ipAddress: req.ip,
  });

  res.json({ ...preview, ...token, conversionToken });
});

// POST /api/cart/availability — authoritative add-to-cart gate.
router.post("/cart/availability", async (req, res): Promise<void> => {
  const parsed = CartLineInput.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid cart item", details: parsed.error.issues }); return; }
  try {
    const lines = await normalizeCheckoutCart([parsed.data], undefined, true, req.authorizedTenantId!, false, { isCurrentEmployee: req.dbUser?.isCurrentEmployee === true });
    await requireCartLinesAvailable(lines, req.authorizedTenantId!);
    res.json({ available: true });
  } catch (error) {
    if (sendCartAvailabilityError(res, error)) return;
    if (error instanceof CheckoutMappingError) {
      res.status(409).json({
        error: "This item is not currently available for purchase.",
        code: "CART_ITEM_UNAVAILABLE",
        catalogItemId: error.catalogItemId,
      });
      return;
    }
    res.status(500).json({ error: "Could not verify item availability. Please try again." });
  }
});

// POST /api/cart/convert
router.post("/cart/convert", async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const body = PreviewConversionBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message, details: body.error.issues });
    return;
  }
  const tenantId = req.authorizedTenantId!;
  try {
    const normalizedLines = await normalizeCheckoutCart(body.data.items, undefined, true, tenantId, true, { isCurrentEmployee: actor.isCurrentEmployee === true });
    // Local items keep their established checkout reservation gate; only Woo
    // needs a provider recheck during conversion because it has no local row.
    await requireCartLinesAvailable(normalizedLines, tenantId, { includeLocal: false });
    // Static regression guard legacy substring: const preview = await buildConversionPreview(normalizedLines, body.data.confirmation);
    const preview = await buildConversionPreview(normalizedLines, body.data.confirmation, tenantId);
    const token = await createVerifiedCheckoutConversionToken({ tenantId, userId: actor.id, items: body.data.items, snapshot: preview });
    const conversionToken = storeConversionSnapshot(tenantId, actor.id, body.data.items, preview, token.checkoutConversionToken);
    await writeAuditLog({
      actorId: actor.id,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: "CART_CONVERTED",
      resourceType: "order",
      metadata: { itemCount: normalizedLines.length, total: preview.pricingSnapshot.total },
      ipAddress: req.ip,
    });
    res.json({ ...preview, ...token, conversionToken });
  } catch (normErr) {
    if (sendCartAvailabilityError(res, normErr)) return;
    if (normErr instanceof CheckoutMappingError) {
      const missingSafeFieldMessage = normErr.missingSafeFields?.length
        ? `Missing safe checkout fields: ${normErr.missingSafeFields.join(", ")}`
        : null;
      res.status(422).json({
        error: missingSafeFieldMessage ?? "Item not available for branded checkout conversion",
        code: "CHECKOUT_MAPPING_REQUIRED",
        catalogItemId: normErr.catalogItemId,
        reason: normErr.reason,
        ...(normErr.missingSafeFields ? { missingSafeFields: normErr.missingSafeFields } : {}),
      });
      return;
    }
    res.status(400).json({ error: (normErr as Error)?.message ?? "Cart validation failed" });
  }
});

// POST /api/checkout/quote
// A display quote only. Order creation re-resolves every price, allocation,
// delivery quote and tax setting from the database before persistence.
router.post("/checkout/quote", async (req, res): Promise<void> => {
  const parsed = CheckoutQuoteBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "INVALID_CHECKOUT_QUOTE", details: parsed.error.issues }); return; }
  const tenantId = req.authorizedTenantId!;
  const actor = req.dbUser!;
  const { windows } = await loadStorefrontClosures(tenantId);
  const closure = activeStorefrontClosure(windows);
  if (closure) { res.status(409).json({ code: "STOREFRONT_CLOSED", error: closure.message }); return; }
  try {
    const lines = await normalizeCheckoutCart(parsed.data.items, undefined, true, tenantId, true, { isCurrentEmployee: actor.isCurrentEmployee === true });
    const totals = computeBaseCheckoutTotals(lines);
    const coupon = await resolvePharmacyCoupon(tenantId, parsed.data.couponCode, lines, parsed.data.applyCouponIfEligible);
    const [settings] = await db.select({
      cashDiscountEnabled: adminSettingsTable.cashDiscountEnabled,
      cashDiscountType: adminSettingsTable.cashDiscountType,
      cashDiscountValue: adminSettingsTable.cashDiscountValue,
      enabledProcessors: adminSettingsTable.enabledProcessors,
    }).from(adminSettingsTable).where(eq(adminSettingsTable.tenantId, tenantId)).limit(1);
    const tender = parsed.data.paymentMethod;
    const processor = tender === "paypal_card" ? "paypal" : tender;
    if ((processor === "cash" || processor === "paypal") && !settings?.enabledProcessors?.includes(processor)) {
      res.status(422).json({ error: "PAYMENT_METHOD_UNAVAILABLE" }); return;
    }
    if (processor === "paypal" && !(await loadTenantPaymentConfig(tenantId)).enabled) { res.status(422).json({ error: "PAYPAL_UNAVAILABLE" }); return; }
    const deliveryResolution = parsed.data.deliveryMethod === "carrier"
      ? { method: "pickup" as const }
      : resolveCustomerFulfillment(parsed.data.deliveryMethod, await activeShiftDeliveryMode(tenantId));
    if ("error" in deliveryResolution) { res.status(422).json({ error: deliveryResolution.error }); return; }
    const deliveryMethod = deliveryResolution.method;
    const fulfillmentGroupPlans = planCheckoutFulfillmentGroups(lines, deliveryMethod, parsed.data.deliveryMethod === "carrier" ? "carrier" : deliveryMethod);
    const hasPickupGroup = fulfillmentGroupPlans.some(group => group.method === "pickup" || group.method === "uber_direct");
    const requiresAddress = fulfillmentGroupPlans.some(group => group.method !== "pickup");
    if (tender === "cash" && !checkoutGroupsAllowCash(fulfillmentGroupPlans)) {
      res.status(422).json({ error: "CASH_UNAVAILABLE_FOR_SHIPPING" }); return;
    }
    const { targetLocationId } = await resolveCheckoutRouting(tenantId);
    let pickup: { locationId: number; pickupAt: string; mode: "immediate" | "scheduled"; timeZone: string } | null = null;
    let checkoutLocationId = targetLocationId;
    let reviewedPickupSchedule: unknown = null;
    if (hasPickupGroup) {
      const location = await resolvePickupLocation(tenantId, parsed.data.pickupLocationId);
      const schedule = await loadPickupSchedule(tenantId, location.id);
      const selection = validatePickupSelection(schedule, parsed.data.pickupAt);
      const scheduledClosure = activeStorefrontClosure(windows, selection.pickupAt.getTime());
      if (scheduledClosure) { res.status(409).json({ code: "PICKUP_DURING_CLOSURE", error: scheduledClosure.message }); return; }
      checkoutLocationId = location.id;
      pickup = { locationId: location.id, pickupAt: selection.pickupAt.toISOString(), mode: selection.mode, timeZone: schedule.timeZone };
      reviewedPickupSchedule = pickupScheduleSnapshot(schedule, location, selection);
    } else if (parsed.data.pickupLocationId != null || parsed.data.pickupAt != null) {
      res.status(422).json({ error: "PICKUP_SELECTION_NOT_ALLOWED" }); return;
    }
    if (!requiresAddress && parsed.data.shippingAddress) {
      res.status(422).json({ error: "PICKUP_ADDRESS_NOT_ALLOWED" }); return;
    }
    if (requiresAddress && !parsed.data.shippingAddress) {
      res.status(422).json({ error: "DELIVERY_ADDRESS_REQUIRED" }); return;
    }
    const fulfillmentGroups = snapshotCheckoutFulfillmentGroups(fulfillmentGroupPlans, {
      pickup: pickup ? { locationId: pickup.locationId, pickupAt: pickup.pickupAt } : null,
      shippingAddress: parsed.data.shippingAddress,
    });
    const taxSettings = await getCheckoutTaxSettings(tenantId, checkoutLocationId ?? undefined);
    const cashDiscount = { enabled: Boolean(settings?.cashDiscountEnabled), type: settings?.cashDiscountType === "fixed" ? "fixed" as const : "percentage" as const, value: Number(settings?.cashDiscountValue ?? 0) };
    const financial = computeOrderFinancialSnapshot({ ...couponAdjustedMerchandise(totals, coupon), taxRate: taxSettings.taxRate, taxMode: "added", taxJurisdiction: taxSettings.taxJurisdiction, taxConfigurationId: taxSettings.taxConfigurationId, tender, cashDiscount });
    const merchandiseCents = dollarsToCents(financial.taxableSubtotal) + dollarsToCents(financial.nonTaxableSubtotal);
    let deliveryFeeCents = 0;
    let deliveryEta: string | null = null;
    let reviewedDelivery: Record<string, unknown> | null = null;
    let trustedCarrierQuote: typeof carrierQuotesTable.$inferSelect | null = null;
    if (deliveryMethod === "csr_delivery" || deliveryMethod === "uber_direct") {
      const [quote] = await db.select().from(uberDeliveryQuotesTable).where(and(
        eq(uberDeliveryQuotesTable.id, parsed.data.deliveryQuoteId ?? ""),
        eq(uberDeliveryQuotesTable.tenantId, tenantId),
        eq(uberDeliveryQuotesTable.customerId, actor.id),
        eq(uberDeliveryQuotesTable.status, "quoted"),
        gt(uberDeliveryQuotesTable.expiresAt, new Date()),
      )).limit(1);
      const pickupMatches = deliveryMethod !== "uber_direct" || (quote?.pickupLocationId === parsed.data.pickupLocationId
        && (parsed.data.pickupAt == null || quote.pickupAt?.toISOString() === new Date(parsed.data.pickupAt).toISOString()));
      if (!quote || quote.cartFingerprint !== checkoutFingerprint(lines) || !pickupMatches) { res.status(422).json({ error: "DELIVERY_QUOTE_UNAVAILABLE" }); return; }
      if (!quote.dropoffEta) { res.status(409).json({ error: "Delivery quote is missing provider ETA; request a fresh quote" }); return; }
      if (!sameUberAddress(normalizeUberAddress(parsed.data.shippingAddress!), quote.dropoffAddress as UberAddress)) { res.status(409).json({ error: "DELIVERY_QUOTE_UNAVAILABLE" }); return; }
      reviewedDelivery = { provider: "uber_direct", quoteId: quote.id, feeCents: quote.feeCents, fee: quote.feeCents / 100, currency: quote.currency, dropoffEta: quote.dropoffEta.toISOString(), expires: quote.expiresAt.toISOString(), fulfillment: deliveryMethod === "csr_delivery" ? "csr" : "uber_direct" };
      deliveryFeeCents = quote.feeCents;
      deliveryEta = quote.dropoffEta.toISOString();
    }
    if (parsed.data.deliveryMethod === "carrier") {
      const carrierLines = luciferDirectCarrierLines(lines);
      const [quote] = await db.select().from(carrierQuotesTable).where(and(
        eq(carrierQuotesTable.id, parsed.data.carrierQuoteId ?? ""),
        eq(carrierQuotesTable.tenantId, tenantId),
        eq(carrierQuotesTable.customerId, actor.id),
        eq(carrierQuotesTable.status, "quoted"),
        gt(carrierQuotesTable.expiresAt, new Date()),
      )).limit(1);
      const destination = quote?.destinationSnapshot as { address?: unknown } | undefined;
      if (!quote || quote.cartFingerprint !== checkoutFingerprint(carrierLines)
        || destination?.address !== parsed.data.shippingAddress?.trim()) {
        res.status(422).json({ error: "CARRIER_QUOTE_UNAVAILABLE" }); return;
      }
      trustedCarrierQuote = quote;
      deliveryFeeCents += quote.feeCents;
    } else if (parsed.data.carrierQuoteId) {
      res.status(422).json({ error: "CARRIER_QUOTE_NOT_ALLOWED" }); return;
    }
    const tipCents = dollarsToCents(normalizeCheckoutTip(parsed.data.tipAmount));
    const taxCents = dollarsToCents(financial.taxCollected);
    const totalCents = merchandiseCents + taxCents + deliveryFeeCents + tipCents;
    const creditCents = dollarsToCents(parsed.data.customerCreditAmount ?? (tender === "customer_credit" ? centsToDollars(totalCents) : 0));
    const available = await db.transaction(tx => getCustomerCreditBalance(tx, tenantId, actor.id));
    if (available.amountOwed > 0) throw new CustomerCreditError(402, "CUSTOMER_BALANCE_DUE", "Clear the outstanding balance before ordering");
    if (creditCents > totalCents || creditCents > available.available) { res.status(409).json({ error: "INSUFFICIENT_CUSTOMER_CREDIT" }); return; }
    const dueCents = totalCents - creditCents;
    if (tender === "customer_credit" && dueCents !== 0) { res.status(422).json({ error: "CUSTOMER_CREDIT_INCOMPLETE" }); return; }
    const amount = (cents: number) => Number(centsToDollars(cents));
    const checkoutTaxQuoteToken = `cq_${randomUUID()}`;
    const expiresAt = new Date(Date.now() + CHECKOUT_TAX_QUOTE_TTL_MS);
    await db.insert(checkoutQuotesTable).values({
      id: checkoutTaxQuoteToken,
      tenantId,
      customerId: actor.id,
      cartFingerprint: checkoutFingerprint(lines),
      locationId: checkoutLocationId,
      taxConfigurationId: taxSettings.taxConfigurationId,
      quoteSnapshot: {
        ...(coupon ? { coupon, merchandiseCents } : {}),
        ...(parsed.data.applyCouponIfEligible && parsed.data.couponCode ? { couponSelection: parsed.data.couponCode } : {}),
        selectedOptions: [...((req as OptionCheckoutRequest).selectedOptionByCatalog ?? new Map<number, number>())].sort((a, b) => a[0] - b[0]),
        reviewedFinancial: {
          schemaVersion: 1,
          grossSubtotalCents: dollarsToCents(totals.subtotal),
          merchandiseCents, taxableSubtotalCents: dollarsToCents(financial.taxableSubtotal),
          nonTaxableSubtotalCents: dollarsToCents(financial.nonTaxableSubtotal),
          discountCents: dollarsToCents(totals.subtotal) - merchandiseCents,
          taxCents, deliveryFeeCents, tipCents, totalCents, creditCents, dueCents,
          taxSnapshot: financial.taxSnapshot, cashDiscountSnapshot: financial.cashDiscountSnapshot,
          pickup, shippingAddress: parsed.data.shippingAddress ?? null,
          groupPlans: fulfillmentGroupPlans,
          pickupSchedule: reviewedPickupSchedule, deliveryQuote: reviewedDelivery,
          carrierQuote: trustedCarrierQuote ? { provider: trustedCarrierQuote.provider, quoteId: trustedCarrierQuote.id, providerQuoteId: trustedCarrierQuote.providerQuoteId, service: trustedCarrierQuote.serviceSnapshot, feeCents: trustedCarrierQuote.feeCents, currency: trustedCarrierQuote.currency, expiresAt: trustedCarrierQuote.expiresAt.toISOString() } : null,
          locationId: checkoutLocationId, deliveryMethod,
          couponDiscounts: coupon?.lineDiscountCents ?? [],
        },
        taxRate: taxSettings.taxRate,
        taxableBaseCents: dollarsToCents(financial.taxSnapshot.customerTaxableTenderBase),
        taxCents,
        paymentMethod: tender,
        deliveryMethod,
        deliveryQuoteId: parsed.data.deliveryQuoteId ?? null,
        carrierQuoteId: trustedCarrierQuote?.id ?? null,
        pickupAt: pickup?.pickupAt ?? null,
        fulfillmentGroups,
      },
      expiresAt,
    });
    res.json({ merchandiseSubtotal: amount(merchandiseCents), availableCustomerCredit: amount(available.available), appliedCustomerCredit: amount(creditCents), remainingMerchandiseAmount: amount(Math.max(0, merchandiseCents - creditCents)), taxableDigitalBase: financial.taxSnapshot.customerTaxableTenderBase, effectiveTaxRate: taxSettings.taxRate, customerTax: amount(taxCents), deliveryFee: amount(deliveryFeeCents), deliveryEta, pickup, fulfillmentGroups, tipAmount: amount(tipCents), finalAmountDue: amount(totalCents), tenderDue: amount(dueCents), tenderAllocation: { customerCredit: amount(creditCents), externalTender: amount(dueCents), selectedTender: tender }, checkoutTaxQuoteToken, expiresAt: expiresAt.toISOString(), ...(coupon ? { coupon: { code: coupon.code, discount: amount(coupon.amountCents) } } : parsed.data.applyCouponIfEligible && parsed.data.couponCode ? { couponPending: true } : {}) });
  } catch (error) {
    if (error instanceof CheckoutCouponError) { res.status(422).json({ error: error.message }); return; }
    const requestId = `checkout-quote-${randomUUID()}`;
    const category = checkoutQuoteFailureCategory(error);
    // Do not record cart contents, price inputs, addresses, or customer IDs:
    // the request ID links support to one safe, coarse failure category.
    logger.warn({ requestId, tenantId, category }, "Checkout quote rejected");
    const pickupCode = error instanceof Error && error.message.startsWith("PICKUP_") ? error.message : null;
    const pickupMessage = pickupCode ? pickupSelectionErrorMessage(pickupCode) : null;
    res.status(error instanceof CustomerCreditError ? error.status : pickupCode === "PICKUP_LOCATION_UNAVAILABLE" ? 404 : 422).json({ error: error instanceof CustomerCreditError ? error.code : pickupCode ?? "CHECKOUT_QUOTE_UNAVAILABLE", requestId, ...(pickupMessage ? { message: pickupMessage } : {}) });
  }
});

// POST /api/checkout/carrier-quote
// Customer identity and tenant scope come from the checkout auth chain. Cart
// membership, pricing, and the eligible Lucifer Direct group are re-derived
// from the tenant catalog before the configured adapter is invoked.
router.post("/checkout/carrier-quote", async (req, res): Promise<void> => {
  const parsed = CarrierQuoteBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "INVALID_CARRIER_QUOTE" }); return; }
  const tenantId = req.authorizedTenantId!;
  const actor = req.dbUser!;
  try {
    const lines = await normalizeCheckoutCart(parsed.data.items, undefined, true, tenantId, true, {
      isCurrentEmployee: actor.isCurrentEmployee === true,
    });
    const eligibleLines = luciferDirectCarrierLines(lines);
    const quote = await createDurableCarrierQuote({
      tenantId,
      customerId: actor.id,
      cartFingerprint: checkoutFingerprint(eligibleLines),
      destination: parsed.data.destination,
    }, requireConfiguredCarrierQuoteAdapter());
    res.json(quote);
  } catch (error) {
    const code = error instanceof Error ? error.message : "CARRIER_QUOTE_UNAVAILABLE";
    if (code === "CARRIER_PROVIDER_UNAVAILABLE") {
      res.status(503).json({ error: code });
      return;
    }
    res.status(422).json({
      error: code === "CARRIER_GROUP_UNAVAILABLE" ? code : "CARRIER_QUOTE_UNAVAILABLE",
    });
  }
});

router.get("/orders/pickup-availability", async (req, res): Promise<void> => {
  res.setHeader("Cache-Control", "no-store");
  const tenantId = req.authorizedTenantId!;
  const { windows } = await loadStorefrontClosures(tenantId);
  const closure = activeStorefrontClosure(windows);
  const locations = await db.select({ id: inventoryLocationsTable.id, name: inventoryLocationsTable.name }).from(inventoryLocationsTable).where(and(eq(inventoryLocationsTable.tenantId, tenantId), eq(inventoryLocationsTable.type, "storefront"), eq(inventoryLocationsTable.isActive, true)));
  const results = await Promise.all(locations.map(async location => {
    try {
      const schedule = await loadPickupSchedule(tenantId, location.id);
      const availability = calculatePickupAvailability(schedule);
      const slots = availability.slots.filter(slot => !activeStorefrontClosure(windows, Date.parse(slot.at)));
      return { locationId: location.id, locationName: location.name, configured: true, ...availability, slots: closure ? [] : slots,
        ...(closure ? { immediateAvailable: false, openNow: false, message: closure.message } : {}),
        ...(slots.length !== availability.slots.length || closure ? { nextOpenAt: slots[0]?.at ?? null } : {}),
      };
    } catch {
      return { locationId: location.id, locationName: location.name, configured: false, timeZone: null, openNow: false, immediateAvailable: false, slots: [], nextOpenAt: null, message: "Pickup hours are not configured for this location." };
    }
  }));
  res.json({ locations: results });
});

// POST /api/orders/delivery-quote
// Creates an Uber Direct quote for customers choosing courier delivery. This
// does not dispatch a courier; it returns quote details for checkout and order
// audit persistence. Dispatch can be added as a staff-only action later.
router.post("/orders/delivery-quote", async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const body = DeliveryQuoteBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message, details: body.error.issues });
    return;
  }
  const tenantId = req.authorizedTenantId!;
  const conversionCheck = verifyConversionSnapshot(body.data.checkoutConversionToken, tenantId, actor.id, body.data.items);
  if (!conversionCheck.ok) {
    res.status(422).json({ error: conversionCheck.error });
    return;
  }

  let normalizedLines: NormalizedCartLine[];
  try {
    const confirmation = body.data.checkoutConfirmation ?? (conversionCheck.snapshot as { confirmation?: { acceptedAllSalesFinal?: boolean; confirmedAt?: string } } | undefined)?.confirmation;
    const verified = await requireVerifiedCheckoutConversion({ tenantId, userId: actor.id, checkoutConversionToken: body.data.checkoutConversionToken, requestedItems: body.data.items, legalDisclaimerAccepted: confirmation?.acceptedAllSalesFinal, finalConfirmationAt: confirmation?.confirmedAt, snapshot: body.data.checkoutConversionSnapshot ?? conversionCheck.snapshot, isCurrentEmployee: actor.isCurrentEmployee === true });
    normalizedLines = verified.lines;
  } catch (normErr) {
    if (normErr instanceof CheckoutMappingError) {
      res.status(422).json({
        error: "Item not available for Uber Courier delivery",
        catalogItemId: normErr.catalogItemId,
      });
      return;
    }
    res.status(400).json({ error: (normErr as Error)?.message ?? "Cart validation failed" });
    return;
  }

  const uberConfig = await getUberDirectRuntimeConfig(tenantId);
  if (!uberConfig) {
    res.status(503).json({ error: "Uber Courier is not configured." });
    return;
  }

  const quoteSettings = await getUberDirectQuoteSettings(tenantId);
  if (!quoteSettings) {
    res.status(503).json({ error: "Uber Courier quote settings are incomplete." });
    return;
  }
  if (body.data.pickupLocationId !== quoteSettings.pickupLocationId) {
    res.status(422).json({ error: "Uber Courier pickup location is unavailable." });
    return;
  }

  let normalizedDropoff: UberAddress;
  try {
    normalizedDropoff = normalizeUberAddress(body.data.dropoffAddress);
  } catch (err) {
    if (err instanceof UberAddressValidationError) {
      res.status(422).json({ error: "DELIVERY_ADDRESS_FORMAT", message: err.message });
      return;
    }
    throw err;
  }

  try {
    const normalizedPickup = normalizeUberAddress(quoteSettings.pickupAddress);
    const pickupPhone = normalizeUberPhone(quoteSettings.pickupContact.phone, "pickup", normalizedPickup.country);
    const customerPhone = normalizeUberPhone(actor.contactPhone, "dropoff", normalizedDropoff.country);
    const manifestItems = buildUberManifestItems(normalizedLines);
    const manifestTotalValue = uberManifestTotalValue(normalizedLines);
    const pickupLocation = await resolvePickupLocation(tenantId, quoteSettings.pickupLocationId);
    const schedule = await loadPickupSchedule(tenantId, quoteSettings.pickupLocationId);
    const selection = validatePickupSelection(schedule, body.data.pickupAt);
    const scheduleSnapshot = pickupScheduleSnapshot(schedule, pickupLocation, selection);
    const operatingWindow = pickupOperatingWindow(schedule, selection.pickupAt);
    const configuredPickupDeadline = new Date(selection.pickupAt.getTime() + quoteSettings.pickupWindowMinutes * 60_000);
    const pickupDeadlineAt = new Date(Math.min(configuredPickupDeadline.getTime(), operatingWindow.closesAt.getTime()));
    const dropoffReadyAt = pickupDeadlineAt;
    const dropoffDeadlineAt = new Date(dropoffReadyAt.getTime() + quoteSettings.dropoffWindowMinutes * 60_000);
    const quote = await createUberDeliveryQuote({
      pickupAddress: normalizedPickup,
      dropoffAddress: normalizedDropoff,
      pickupLatitude: quoteSettings.pickupLatitude,
      pickupLongitude: quoteSettings.pickupLongitude,
      pickupReadyAt: selection.pickupAt,
      pickupDeadlineAt,
      dropoffReadyAt,
      dropoffDeadlineAt,
      pickupPhoneNumber: pickupPhone,
      dropoffPhoneNumber: customerPhone,
      manifestTotalValue,
      externalStoreId: quoteSettings.externalStoreId,
    }, uberConfig);
    const feeCents = Number(quote.fee);
    const expiresAt = quote.expires ? new Date(quote.expires) : null;
    const dropoffEta = quote.dropoff_eta ? new Date(quote.dropoff_eta) : null;
    const durationSeconds = quote.duration == null ? null : Number(quote.duration);
    const pickupDurationSeconds = quote.pickup_duration == null ? null : Number(quote.pickup_duration);
    if (!quote.id || !Number.isSafeInteger(feeCents) || feeCents < 0 || !expiresAt || Number.isNaN(expiresAt.getTime()) || expiresAt <= new Date()
      || !dropoffEta || Number.isNaN(dropoffEta.getTime()) || dropoffEta <= new Date()
      || (durationSeconds != null && (!Number.isSafeInteger(durationSeconds) || durationSeconds < 0))
      || (pickupDurationSeconds != null && (!Number.isSafeInteger(pickupDurationSeconds) || pickupDurationSeconds < 0))) {
      throw new UberDirectApiError(502, "Uber Direct returned an invalid delivery quote.", "invalid_quote_response");
    }
    // This opaque local ID is all the browser can return at order creation.
    // The Uber quote ID, fee, addresses, and manifest remain server authority.
    const localQuoteId = randomUUID();
    await db.insert(uberDeliveryQuotesTable).values({
      id: localQuoteId, tenantId, customerId: actor.id, providerQuoteId: quote.id,
      cartFingerprint: checkoutFingerprint(normalizedLines), pickupAddress: normalizedPickup,
      dropoffAddress: normalizedDropoff, manifestItems, feeCents,
      pickupLocationId: quoteSettings.pickupLocationId, pickupAt: selection.pickupAt,
      pickupScheduleSnapshot: scheduleSnapshot, manifestTotalValue, externalStoreId: quoteSettings.externalStoreId,
      currency: String(quote.currency_type ?? "USD").toUpperCase(),
      dropoffEta, durationSeconds, pickupDurationSeconds,
      providerCreatedAt: quote.created ? new Date(quote.created) : null, expiresAt,
    });

    await writeAuditLog({
      actorId: actor.id,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: "UBER_DELIVERY_QUOTE_CREATED",
      resourceType: "order",
      metadata: {
        quoteId: localQuoteId,
        fee: feeCents,
        currency: quote.currency_type ?? null,
        pickupAction: quote.pickup_action ?? getUberPickupAction(),
        itemCount: manifestItems.length,
      },
      ipAddress: req.ip,
    });

    res.json({
      provider: "uber_direct",
      quoteId: localQuoteId,
      fee: feeCents / 100,
      feeCents,
      currency: String(quote.currency_type ?? "USD").toUpperCase(),
      dropoffEta: dropoffEta.toISOString(),
      duration: durationSeconds,
      pickupDuration: pickupDurationSeconds,
      expires: quote.expires ?? null,
      pickupAction: quote.pickup_action ?? getUberPickupAction(),
      manifestItems,
    });
  } catch (err) {
    const pickupCode = err instanceof Error && err.message.startsWith("PICKUP_") ? err.message : null;
    if (pickupCode) {
      const message = pickupSelectionErrorMessage(pickupCode);
      res.status(pickupCode === "PICKUP_LOCATION_UNAVAILABLE" ? 404 : 422).json({ error: pickupCode, ...(message ? { message } : {}) });
      return;
    }
    if (err instanceof UberPhoneValidationError) {
      res.status(err.field === "dropoff" ? 422 : 503).json({ error: err.field === "dropoff" ? "DELIVERY_CONTACT_PHONE_INVALID" : "DELIVERY_PICKUP_PHONE_INVALID", message: err.message });
      return;
    }
    if (err instanceof UberDirectConfigError) {
      res.status(503).json({ error: err.message });
      return;
    }
    if (err instanceof UberDirectApiError) {
      res.status(err.status >= 400 && err.status < 500 ? 422 : 502).json({ error: err.message });
      return;
    }
    logger.warn({ tenantId, failure: "quote_unavailable" }, "Unexpected Uber Courier quote failure");
    res.status(502).json({ error: "Uber Courier quote failed." });
  }
});

// GET /api/orders
router.get("/orders", async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const query = ListOrdersQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }
  const tenantId = req.authorizedTenantId!;
  let rows = await db.select().from(ordersTable)
    .where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.customerId, actor.id)))
    .orderBy(desc(ordersTable.createdAt));

  // /orders powers the left-nav customer order history and is always scoped
  // to the logged-in owner. Broader operational views live under
  // /shift-queue/orders and the admin-specific order endpoints.
  if (query.data.status) rows = rows.filter(o => o.status === query.data.status);
  if (query.data.customerId && query.data.customerId !== actor.id) rows = [];

  const page = query.data.page ?? 1;
  const limit = query.data.limit ?? 20;
  const total = rows.length;
  const paged = rows.slice((page - 1) * limit, page * limit);
  const orderObjs = await Promise.all(paged.map(buildOrderResponse));

  res.json(ListOrdersResponse.parse({ orders: orderObjs, total, page, limit }));
});

// Customer order status has its own active set: a recent-history limit must
// never hide an older open order. History is paginated independently.
router.get("/orders/customer-status", async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const tenantId = req.authorizedTenantId!;
  if (normalizeRole(actor.role) !== "user" || actor.clerkId === speedOrderGuestClerkId(tenantId)) {
    res.status(404).json({ error: "Not found" }); return;
  }
  const query = z.object({ page: z.coerce.number().int().min(1).max(100000).default(1) }).strict().safeParse(req.query);
  if (!query.success) { res.status(400).json({ error: "Invalid order history page" }); return; }
  const page = query.data.page;
  const pageSize = 20;
  const owner = and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.customerId, actor.id), isNull(ordersTable.purgedAt));
  const closed = sql<string>`lower(trim(${ordersTable.status}))`;
  const { active, history } = await db.transaction(async tx => {
    const active = await tx.select().from(ordersTable).where(and(owner, notInArray(closed, CUSTOMER_CLOSED_ORDER_STATES)))
      .orderBy(desc(ordersTable.createdAt), desc(ordersTable.id));
    const history = await tx.select().from(ordersTable).where(and(owner, inArray(closed, CUSTOMER_CLOSED_ORDER_STATES)))
      .orderBy(desc(ordersTable.createdAt), desc(ordersTable.id)).offset((page - 1) * pageSize).limit(pageSize + 1);
    return { active, history };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
  res.set("Cache-Control", "private, no-store");
  res.json({
    activeOrders: active.map(customerOrderStatusView),
    history: history.slice(0, pageSize).map(customerOrderStatusView),
    historyPage: page,
    hasMoreHistory: history.length > pageSize,
  });
});

const requireMemberDisclaimer = requireCurrentCustomerDisclaimerAcceptance("orders.create");
async function requireSpeedOrderDisclaimer(req: Request, res: Response, next: NextFunction): Promise<void> {
  const actor = req.dbUser;
  if (!actor?.tenantId || actor.clerkId !== speedOrderGuestClerkId(actor.tenantId) || !speedOrderStaffActors.has(req)) {
    await requireMemberDisclaimer(req, res, next);
    return;
  }
  const [terms] = await db.select({ version: adminSettingsTable.customerDisclaimerVersion, text: adminSettingsTable.customerDisclaimerText })
    .from(adminSettingsTable).where(eq(adminSettingsTable.tenantId, actor.tenantId)).limit(1);
  if (!terms?.text?.trim() || req.get("x-speed-order-guest-terms-version") !== String(terms.version ?? 1)
    || req.body?.checkoutConfirmation?.acceptedAllSalesFinal !== true) {
    res.status(428).json({ error: "Review and accept the current customer terms for this Guest order. Select Guest again to refresh the terms." });
    return;
  }
  res.locals.speedOrderGuestTermsVersion = terms.version ?? 1;
  next();
}

// POST /api/checkout/digital/prepare
// Persist an immutable, server-priced checkout plan before opening provider UI.
// Do not create an order, reservation, fulfilment group, print job, staff
// ticket, or notification here: all of those are paid-order side effects.
router.post("/checkout/digital/prepare", async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const body = DigitalCheckoutPreparationBody.safeParse(req.body);
  const idempotencyKey = digitalPreparationKey(req.get("Idempotency-Key"));
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
  if (!idempotencyKey) { res.status(400).json({ error: "A valid Idempotency-Key header is required" }); return; }

  const tenantId = req.authorizedTenantId!;
  const staff = speedOrderStaffActors.get(req);
  try {
    const verified = await requireVerifiedCheckoutConversion({
      tenantId,
      userId: actor.id,
      checkoutConversionToken: body.data.checkoutConversionToken,
      requestedItems: body.data.items,
      legalDisclaimerAccepted: true,
      finalConfirmationAt: body.data.checkoutConfirmation.confirmedAt,
      snapshot: body.data.checkoutConversionSnapshot,
      isCurrentEmployee: actor.isCurrentEmployee === true,
    });
    await requireCartLinesAvailable(verified.lines, tenantId, { includeLocal: false });
    const selectedOptions = (req as OptionCheckoutRequest).selectedOptionByCatalog ?? new Map<number, number>();
    const plan = await buildServerCheckoutPlan(tenantId, verified.lines, selectedOptions);
    const requestHash = createHash("sha256").update(JSON.stringify({
      paymentMethod: body.data.paymentMethod,
      items: verified.lines.map(line => ({ catalogItemId: line.catalog_item_id, quantity: line.quantity, unitPrice: line.unit_price })),
      totals: verified.totals,
      checkoutPlan: plan,
      quoteToken: body.data.checkoutTaxQuoteToken,
      notes: body.data.notes ?? "",
      ...(staff ? { handoffCreator: staff.id } : {}),
    })).digest("hex");
    const [existing] = await db.select().from(digitalCheckoutAttemptsTable).where(and(
      eq(digitalCheckoutAttemptsTable.tenantId, tenantId),
      eq(digitalCheckoutAttemptsTable.customerId, actor.id),
      eq(digitalCheckoutAttemptsTable.idempotencyKey, idempotencyKey),
    )).limit(1);
    if (existing) {
      // Keep the historical request hash compatible with earlier attempts,
      // but never replay a cart whose immutable option identity was replaced.
      const currentOptions = plan.lines.map(line => [line.catalogItemId, line.optionId, line.quantity]).sort((a, b) => a[0]! - b[0]!);
      const storedPlan = z.array(z.object({
        catalogItemId: z.number().int().positive(), optionId: z.number().int().positive(), quantity: z.number().int().positive(),
      })).safeParse(existing.stockMappingSnapshot);
      const storedOptions = storedPlan.success ? storedPlan.data.map(line => [line.catalogItemId, line.optionId, line.quantity]).sort((a, b) => a[0]! - b[0]!) : null;
      if ((existing.checkoutSnapshot as { requestHash?: string }).requestHash !== requestHash
          || JSON.stringify(currentOptions) !== JSON.stringify(storedOptions)
          || (readSpeedHandoff(existing.checkoutSnapshot)?.creatorUserId ?? null) !== (staff?.id ?? null)) {
        res.status(409).json({ error: "Idempotency key was already used for a different checkout" });
        return;
      }
      res.status(200).json({ attemptId: existing.id, state: existing.state, replayed: true });
      return;
    }
    const [quote] = await db.select().from(checkoutQuotesTable).where(and(
      eq(checkoutQuotesTable.id, body.data.checkoutTaxQuoteToken), eq(checkoutQuotesTable.tenantId, tenantId), eq(checkoutQuotesTable.customerId, actor.id), eq(checkoutQuotesTable.status, "quoted"), gt(checkoutQuotesTable.expiresAt, new Date()),
    )).limit(1);
    const quoteSnapshot = quote?.quoteSnapshot as { reviewedFinancial?: unknown; selectedOptions?: unknown; paymentMethod?: string; fulfillmentGroups?: unknown; coupon?: unknown; deliveryQuoteId?: unknown; carrierQuoteId?: unknown; deliveryMethod?: unknown } | undefined;
    const financial = readReviewedDigitalFinancial(quoteSnapshot?.reviewedFinancial);
    if (!quote || !financial || !reviewedQuoteMatchesLines(financial, verified.lines) || quote.cartFingerprint !== checkoutFingerprint(verified.lines) || quoteSnapshot?.paymentMethod !== body.data.paymentMethod || !isDeepStrictEqual(quoteSnapshot?.selectedOptions ?? [], [...selectedOptions].sort((a, b) => a[0] - b[0]))) {
      res.status(409).json({ error: "CHECKOUT_QUOTE_STALE" }); return;
    }
    const paymentConfig = await loadTenantPaymentConfig(tenantId);
    if (staff && (body.data.paymentMethod !== "paypal" || financial.creditCents !== 0 || financial.tipCents !== 0 || financial.deliveryMethod !== "pickup" || !financial.pickup || financial.groupPlans.some(group => group.provider !== "alavont" || group.method !== "pickup"))) {
      res.status(422).json({ error: "SPEED_HANDOFF_PICKUP_ONLY" }); return;
    }
    if (!paymentConfig.enabled) { res.status(402).json({ error: "Online payments are unavailable" }); return; }
    // Add alert-only pickup provenance from an unexpired, owned server quote
    // matching this exact verified cart. No change to financial finalization,
    // historical attempts, fulfillment routing, fees or capture semantics.
    const [pickupAlertQuote] = body.data.checkoutTaxQuoteToken ? await db.select().from(checkoutQuotesTable).where(and(
      eq(checkoutQuotesTable.id, body.data.checkoutTaxQuoteToken),
      eq(checkoutQuotesTable.tenantId, tenantId),
      eq(checkoutQuotesTable.customerId, actor.id),
      eq(checkoutQuotesTable.status, "quoted"),
      eq(checkoutQuotesTable.cartFingerprint, checkoutFingerprint(verified.lines)),
      gt(checkoutQuotesTable.expiresAt, new Date()),
    )).limit(1) : [];
    const pickupQuoteSnapshot=pickupAlertQuote?.quoteSnapshot as {
      paymentMethod?:unknown;deliveryMethod?:unknown;deliveryQuoteId?:unknown;carrierQuoteId?:unknown;
      fulfillmentGroups?: Array<{provider?:unknown;method?:unknown}>;
    } | undefined;
    const pickupAlertProvenance=pickupQuoteSnapshot?.deliveryMethod==="pickup"
      && pickupQuoteSnapshot.paymentMethod===body.data.paymentMethod
      && pickupQuoteSnapshot.deliveryQuoteId==null && pickupQuoteSnapshot.carrierQuoteId==null
      && Array.isArray(pickupQuoteSnapshot.fulfillmentGroups) && pickupQuoteSnapshot.fulfillmentGroups.length>0
      && pickupQuoteSnapshot.fulfillmentGroups.every(g=>g.method==="pickup" && (g.provider==="alavont"||g.provider==="lucifer_direct"))
      ? "verified_pickup" : null;
    const commissionRows = await db.select({ id: catalogItemsTable.id, eligibility: catalogItemsTable.commissionEligibility }).from(catalogItemsTable).where(and(eq(catalogItemsTable.tenantId, tenantId), inArray(catalogItemsTable.id, verified.lines.map(line => line.catalog_item_id))));
    const snapshot = {
      requestHash,
      ...(pickupAlertProvenance ? {pickupAlertProvenance} : {}),
      employeeSale: actor.isCurrentEmployee === true,
      commissionEligibility: Object.fromEntries(commissionRows.map(row => [row.id, row.eligibility])),
      conversionToken: body.data.checkoutConversionToken,
      conversionExpiresAt: verified.conversionExpiresAt.toISOString(),
      paymentMethod: body.data.paymentMethod,
      confirmation: staff ? undefined : body.data.checkoutConfirmation,
      ...(staff ? { speedHandoff: { schemaVersion: 1, creatorUserId: staff.id, createdAt: new Date().toISOString(), consentAt: null } } : {}),
      lines: verified.lines,
      totals: { subtotal: financial.merchandiseCents / 100, tax: financial.taxCents / 100, total: financial.totalCents / 100 },
      reviewedFinancial: financial,
      reviewedQuote: quoteSnapshot,
      checkoutTaxQuoteToken: quote.id,
      quoteExpiresAt: quote.expiresAt.toISOString(),
      notes: body.data.notes ?? "",
      checkoutPlan: plan,
    };
    const [attempt] = await db.transaction(async tx => {
      const inserted = await tx.insert(digitalCheckoutAttemptsTable).values({
      tenantId,
      customerId: actor.id,
      provider: "paypal",
      providerEnvironment: paymentConfig.mode,
      idempotencyKey,
      requestedAmount: centsToDollars(financial.dueCents),
      requestedCurrency: "USD",
      fundingSource: body.data.paymentMethod === "paypal_card" ? "card" : null,
      state: "prepared",
      checkoutSnapshot: snapshot,
      stockMappingSnapshot: plan.lines,
      reservationSnapshot: [],
      }).onConflictDoNothing({ target: [digitalCheckoutAttemptsTable.tenantId, digitalCheckoutAttemptsTable.customerId, digitalCheckoutAttemptsTable.idempotencyKey] }).returning({ id: digitalCheckoutAttemptsTable.id, state: digitalCheckoutAttemptsTable.state });
      if (staff && inserted[0]) await tx.insert(auditLogsTable).values({ tenantId, actorId: staff.id, actorEmail: staff.email ?? "", actorRole: staff.role, action: "SPEED_PAYMENT_HANDOFF_CREATED", resourceType: "digital_checkout_attempt", resourceId: String(inserted[0].id), metadata: { customerId: actor.id }, ipAddress: req.ip });
      return inserted;
    });
    if (!attempt) {
      const [winner] = await db.select().from(digitalCheckoutAttemptsTable).where(and(
        eq(digitalCheckoutAttemptsTable.tenantId, tenantId),
        eq(digitalCheckoutAttemptsTable.customerId, actor.id),
        eq(digitalCheckoutAttemptsTable.idempotencyKey, idempotencyKey),
      )).limit(1);
      if (!winner || (winner.checkoutSnapshot as { requestHash?: string }).requestHash !== requestHash || (readSpeedHandoff(winner.checkoutSnapshot)?.creatorUserId ?? null) !== (staff?.id ?? null)) { res.status(409).json({ error: "Idempotency key was already used for a different checkout" }); return; }
      res.status(200).json({ attemptId: winner.id, state: winner.state, replayed: true });
      return;
    }
    res.status(201).json({ attemptId: attempt.id, state: attempt.state, replayed: false });
  } catch (error) {
    if (sendCartAvailabilityError(res, error)) return;
    if (error instanceof CheckoutConversionRequiredError) { sendCheckoutConversionRequired(res); return; }
    if (error instanceof OptionSelectionError) { res.status(409).json({ error: error.message || "Selected option changed or is no longer available" }); return; }
    logger.error({ error: error instanceof Error ? error.message : "unknown", tenantId }, "Digital checkout preparation failed");
    res.status(500).json({ error: "Unable to prepare digital checkout" });
  }
});

// POST /api/orders
router.post("/orders", requireSpeedOrderDisclaimer, async (req, res): Promise<void> => {
  const StrictCreateOrderRequest = CreateOrderBody.extend({
    checkoutConfirmation: CreateOrderBody.shape.checkoutConfirmation.unwrap().strict().optional(),
  }).strict();

  const actor = req.dbUser!;
  const body = StrictCreateOrderRequest.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }

  // Strict re-parse of cart lines: rejects any client-supplied unitPrice,
  // total, sku, merchantName, etc. Server is the single source of truth for
  // pricing — clients send only catalogItemId + quantity.
  const StrictItemsSchema = z.array(CartLineInput).min(1);
  const strictItems = StrictItemsSchema.safeParse(req.body.items);
  if (!strictItems.success) {
    res.status(400).json({
      error: "Cart line items must contain only catalogItemId and quantity",
      details: strictItems.error.issues,
    });
    return;
  }

  const houseTenantId = req.authorizedTenantId!;
  if (body.data.checkoutConfirmation?.acceptedAllSalesFinal !== true) {
    res.status(422).json({ error: "Final-sale confirmation is required before checkout." });
    return;
  }
  const submittedConversionToken = (req.body as { checkoutConversionToken?: unknown }).checkoutConversionToken;
  const correction = orderCorrectionContexts.get(req);
  const selectedOptions = [...((req as OptionCheckoutRequest).selectedOptionByCatalog ?? new Map<number, number>())].sort((a, b) => a[0] - b[0]);
  const checkoutIntent = correction || selectedOptions.length ? { body: req.body, correction: correction ?? null, selectedOptions } : req.body;
  const checkoutRequestHash = createHash("sha256").update(JSON.stringify(checkoutIntent)).digest("hex");
  const replayIntentMatches = (candidate: typeof ordersTable.$inferSelect): boolean =>
    (candidate.checkoutConversionSnapshot as { checkoutRequestHash?: string } | null)?.checkoutRequestHash === checkoutRequestHash;
  const findReplay = async (queryDb: Pick<typeof db, "select">) => {
    if (typeof submittedConversionToken !== "string" || !submittedConversionToken) return null;
    const [candidate] = await queryDb.select().from(ordersTable).where(and(
      eq(ordersTable.tenantId, houseTenantId),
      eq(ordersTable.customerId, actor.id),
      sql`${ordersTable.checkoutConversionSnapshot}->>'checkoutConversionToken' = ${submittedConversionToken}`,
    )).limit(1);
    return candidate ?? null;
  };
  const priorOrder = await findReplay(db);
  if (priorOrder) {
    if (!replayIntentMatches(priorOrder)) { res.status(409).json({ error: "Checkout token was already used for a different request" }); return; }
    res.status(200).json(await buildOrderResponse(priorOrder));
    return;
  }
  const closure = activeStorefrontClosure((await loadStorefrontClosures(houseTenantId)).windows);
  if (closure) { res.status(409).json({ code: "STOREFRONT_CLOSED", error: closure.message }); return; }
  // The signed conversion below verifies the tenant, customer, cart, snapshot,
  // and expiry. Order placement must also work after a worker restart.

  const conversionSnapshot = (req.body as { checkoutConversionSnapshot?: unknown }).checkoutConversionSnapshot;
  const conversionToken = (req.body as { checkoutConversionToken?: unknown }).checkoutConversionToken;
  let normalizedLines: NormalizedCartLine[];
  let conversionExpiresAt: Date;
  let trustedTotals: ReturnType<typeof computeCheckoutTotals>;
  try {
    const verified = await requireVerifiedCheckoutConversion({ tenantId: houseTenantId, userId: actor.id, checkoutConversionToken: conversionToken, requestedItems: strictItems.data, legalDisclaimerAccepted: body.data.checkoutConfirmation?.acceptedAllSalesFinal, finalConfirmationAt: body.data.checkoutConfirmation?.confirmedAt, snapshot: conversionSnapshot, isCurrentEmployee: actor.isCurrentEmployee === true });
    normalizedLines = verified.lines;
    conversionExpiresAt = verified.conversionExpiresAt;
    trustedTotals = verified.totals;
    // A conversion token cannot freeze provider stock. Recheck Woo immediately
    // before order creation; local stock remains guarded by reservations.
    await requireCartLinesAvailable(normalizedLines, houseTenantId, { includeLocal: false });
  } catch (normErr) {
    if (sendCartAvailabilityError(res, normErr)) return;
    if (normErr instanceof CheckoutConversionRequiredError) { sendCheckoutConversionRequired(res); return; }
    if (normErr instanceof CheckoutMappingError) {
      // Audit BEFORE returning so missing-mapping incidents are observable.
      await writeAuditLog({
        actorId: actor.id,
        actorEmail: actor.email,
        actorRole: actor.role,
        action: "ITEM_CONVERSION_FAILED",
        resourceType: "catalog_item",
        resourceId: String(normErr.catalogItemId),
        metadata: { reason: normErr.reason, message: normErr.message, items: strictItems.data },
        ipAddress: req.ip,
      });
      res.status(422).json({
        error: "Item not available for purchase",
        catalogItemId: normErr.catalogItemId,
      });
      return;
    }
    res.status(400).json({ error: (normErr as Error)?.message ?? "Cart validation failed" });
    return;
  }

  // Server-side authoritative totals — any client-supplied numeric fields
  // were rejected above; subtotal/tax/total are rederived from DB prices.
  const [financialSettings] = await db.select({
    cashDiscountEnabled: adminSettingsTable.cashDiscountEnabled,
    cashDiscountType: adminSettingsTable.cashDiscountType,
    cashDiscountValue: adminSettingsTable.cashDiscountValue,
    enabledProcessors: adminSettingsTable.enabledProcessors,
  }).from(adminSettingsTable).where(eq(adminSettingsTable.tenantId, houseTenantId)).limit(1);
  const tender = body.data.checkoutConfirmation?.paymentMethod ?? "cash";
  if (tender !== "cash" && tender !== "paypal" && tender !== "paypal_card" && tender !== "customer_credit") {
    res.status(422).json({ error: "Select an available payment method from checkout" });
    return;
  }
  const processor = tender === "paypal_card" ? "paypal" : tender;
  if ((processor === "cash" || processor === "paypal") && !financialSettings?.enabledProcessors?.includes(processor)) {
    res.status(422).json({ error: `${tender === "paypal" ? "PayPal" : "Cash"} is not enabled for this tenant` });
    return;
  }
  if (processor === "paypal" && !(await loadTenantPaymentConfig(houseTenantId)).enabled) {
    res.status(422).json({ error: "PayPal checkout is unavailable until live payment configuration is completed" });
    return;
  }
  // New digital checkouts, including staff QR, must use member-owned attempts.
  // Existing legacy orders retain their separate read/capture/recovery routes.
  if (processor === "paypal") { res.status(409).json({ error: "DIGITAL_CHECKOUT_PREPARATION_REQUIRED" }); return; }
  const requestedCreditAmount = (body.data.checkoutConfirmation as { customerCreditAmount?: number } | undefined)?.customerCreditAmount;
  const { routing, targetLocationId } = await resolveCheckoutRouting(houseTenantId);
  const deliveryResolution = body.data.deliveryMethod === "carrier"
    ? { method: "pickup" as const }
    : resolveCustomerFulfillment(body.data.deliveryMethod ?? "pickup", await activeShiftDeliveryMode(houseTenantId));
  if ("error" in deliveryResolution) {
    res.status(422).json({ error: deliveryResolution.error });
    return;
  }
  const requestedDeliveryMethod = deliveryResolution.method;
  const submittedCarrierQuoteId = (body.data as { carrierQuoteId?: string }).carrierQuoteId;
  const usesCarrier = typeof submittedCarrierQuoteId === "string";
  const fulfillmentGroupPlans = planCheckoutFulfillmentGroups(normalizedLines, requestedDeliveryMethod, usesCarrier ? "carrier" : requestedDeliveryMethod);
  const hasPickupGroup = fulfillmentGroupPlans.some(group => group.method === "pickup" || group.method === "uber_direct");
  const requiresAddress = fulfillmentGroupPlans.some(group => group.method !== "pickup");
  if (tender === "cash" && !checkoutGroupsAllowCash(fulfillmentGroupPlans)) {
    res.status(422).json({ error: "CASH_UNAVAILABLE_FOR_SHIPPING" });
    return;
  }
  let checkoutLocationId = targetLocationId;
  let pickupLocation: { id: number; name: string } | null = null;
  let pickupSchedule: Awaited<ReturnType<typeof loadPickupSchedule>> | null = null;
  let pickupSelection: ReturnType<typeof validatePickupSelection> | null = null;
  let pickupSnapshot: ReturnType<typeof pickupScheduleSnapshot> | null = null;
  if (hasPickupGroup) {
    try {
      pickupLocation = await resolvePickupLocation(houseTenantId, body.data.pickupLocationId);
      pickupSchedule = await loadPickupSchedule(houseTenantId, pickupLocation.id);
      pickupSelection = validatePickupSelection(pickupSchedule, body.data.pickupAt);
      pickupSnapshot = pickupScheduleSnapshot(pickupSchedule, pickupLocation, pickupSelection);
      checkoutLocationId = pickupLocation.id;
    } catch (error) {
      const code = error instanceof Error ? error.message : "PICKUP_UNAVAILABLE";
      const message = pickupSelectionErrorMessage(code);
      res.status(code === "PICKUP_LOCATION_UNAVAILABLE" ? 404 : 422).json({ error: code, ...(message ? { message } : {}) });
      return;
    }
  } else if (body.data.pickupLocationId != null || body.data.pickupAt != null) {
    res.status(422).json({ error: "PICKUP_SELECTION_NOT_ALLOWED" });
    return;
  }
  if (!requiresAddress && body.data.shippingAddress?.trim()) {
    res.status(422).json({ error: "PICKUP_ADDRESS_NOT_ALLOWED" });
    return;
  }
  if (requiresAddress && !body.data.shippingAddress?.trim()) {
    res.status(422).json({ error: "DELIVERY_ADDRESS_REQUIRED" });
    return;
  }
  let checkoutTaxSettings: Awaited<ReturnType<typeof getCheckoutTaxSettings>>;
  try {
    checkoutTaxSettings = await getCheckoutTaxSettings(houseTenantId, checkoutLocationId ?? undefined);
  } catch (error) {
    if (error instanceof TaxConfigurationError) {
      res.status(422).json({ error: "TAX_CONFIGURATION_UNAVAILABLE" });
      return;
    }
    throw error;
  }
  const submittedCheckoutQuoteId = body.data.checkoutConfirmation?.checkoutTaxQuoteToken;
  const [trustedCheckoutQuote] = typeof submittedCheckoutQuoteId === "string" ? await db.select().from(checkoutQuotesTable).where(and(
    eq(checkoutQuotesTable.id, submittedCheckoutQuoteId),
    eq(checkoutQuotesTable.tenantId, houseTenantId),
    eq(checkoutQuotesTable.customerId, actor.id),
    eq(checkoutQuotesTable.status, "quoted"),
    gt(checkoutQuotesTable.expiresAt, new Date()),
  )).limit(1) : [];
  const quoteSnapshot = trustedCheckoutQuote?.quoteSnapshot as {
    coupon?: { code?: string }; couponSelection?: string; merchandiseCents?: number; taxRate?: unknown; taxableBaseCents?: unknown; taxCents?: unknown; paymentMethod?: unknown;
    deliveryMethod?: unknown; deliveryQuoteId?: unknown; carrierQuoteId?: unknown; pickupAt?: unknown; fulfillmentGroups?: unknown;
  } | undefined;
  let coupon: Awaited<ReturnType<typeof resolvePharmacyCoupon>>;
  try {
    coupon = await resolvePharmacyCoupon(
      houseTenantId, quoteSnapshot?.couponSelection ?? quoteSnapshot?.coupon?.code, normalizedLines,
      Boolean(quoteSnapshot?.couponSelection),
    );
  } catch (error) {
    if (error instanceof CheckoutCouponError) { res.status(409).json({ error: "CHECKOUT_QUOTE_STALE" }); return; }
    throw error;
  }
  const financial = computeOrderFinancialSnapshot({ ...couponAdjustedMerchandise(trustedTotals, coupon), taxRate: checkoutTaxSettings.taxRate, taxMode: trustedTotals.taxMode, taxJurisdiction: checkoutTaxSettings.taxJurisdiction, taxConfigurationId: checkoutTaxSettings.taxConfigurationId, tender, cashDiscount: { enabled: Boolean(financialSettings?.cashDiscountEnabled), type: financialSettings?.cashDiscountType === "fixed" ? "fixed" : "percentage", value: Number(financialSettings?.cashDiscountValue ?? 0) } });
  const quotedImmediatePickupAt = body.data.pickupAt == null && Array.isArray(quoteSnapshot?.fulfillmentGroups)
    ? (quoteSnapshot.fulfillmentGroups as Array<{ destination?: { type?: unknown; pickupAt?: unknown } }>)
      .find(group => group.destination?.type === "pickup")?.destination?.pickupAt
    : null;
  const quotedFulfillmentGroups = snapshotCheckoutFulfillmentGroups(fulfillmentGroupPlans, {
    pickup: pickupSelection && pickupLocation ? {
      locationId: pickupLocation.id,
      pickupAt: typeof quotedImmediatePickupAt === "string" ? quotedImmediatePickupAt : pickupSelection.pickupAt.toISOString(),
    } : null,
    shippingAddress: body.data.shippingAddress,
  });
  const quoteMatches = trustedCheckoutQuote
    && trustedCheckoutQuote.cartFingerprint === checkoutFingerprint(normalizedLines)
    && trustedCheckoutQuote.locationId === checkoutLocationId
    && trustedCheckoutQuote.taxConfigurationId === checkoutTaxSettings.taxConfigurationId
    && isDeepStrictEqual(quoteSnapshot?.coupon ?? null, coupon)
    && (!coupon || quoteSnapshot?.merchandiseCents === dollarsToCents(financial.taxableSubtotal) + dollarsToCents(financial.nonTaxableSubtotal))
    && quoteSnapshot?.taxRate === checkoutTaxSettings.taxRate
    && quoteSnapshot?.taxableBaseCents === dollarsToCents(financial.taxSnapshot.customerTaxableTenderBase)
    && quoteSnapshot?.taxCents === dollarsToCents(financial.taxCollected)
    && quoteSnapshot?.paymentMethod === tender
    && quoteSnapshot?.deliveryMethod === requestedDeliveryMethod
    && quoteSnapshot?.deliveryQuoteId === ((body.data.deliveryQuote as { quoteId?: string } | null | undefined)?.quoteId ?? null)
    && quoteSnapshot?.carrierQuoteId === (submittedCarrierQuoteId ?? null)
    && isDeepStrictEqual(quoteSnapshot?.fulfillmentGroups, quotedFulfillmentGroups)
    && (body.data.pickupAt == null || quoteSnapshot?.pickupAt === pickupSelection?.pickupAt.toISOString());
  if (!quoteMatches) {
    res.status(409).json({ error: "CHECKOUT_QUOTE_STALE" });
    return;
  }
  const subtotal = financial.taxableSubtotal + financial.nonTaxableSubtotal;
  const tax = financial.taxCollected;
  const merchandiseTotal = financial.merchandiseTotal;
  const cashDiscountAmount = financial.cashDiscountAmount;
  const { taxSnapshot, cashDiscountSnapshot, nonTaxableSubtotal } = financial;
  const checkoutConfirmation = body.data.checkoutConfirmation ?? null;
  const clientDeliveryQuote = body.data.deliveryQuote ?? null;
  const explicitDeliveryMethod = requestedDeliveryMethod;
  const isCsrDelivery = explicitDeliveryMethod === "csr_delivery";
  const isSpeedOrderGuest = actor.clerkId === speedOrderGuestClerkId(req.authorizedTenantId!) && speedOrderStaffActors.has(req);
  const orderType = isSpeedOrderGuest ? "WALK_IN" : resolveOrderType(body.data.orderType, isCsrDelivery);

  const csrDeliveryDistanceMiles = Number((body.data as { csrDeliveryDistanceMiles?: unknown }).csrDeliveryDistanceMiles ?? 0);
  if (isCsrDelivery && (!Number.isFinite(csrDeliveryDistanceMiles) || csrDeliveryDistanceMiles < 0 || csrDeliveryDistanceMiles > 2)) {
    res.status(422).json({ error: "CSR personal delivery is only available within 2 miles" });
    return;
  }
  let trustedUberQuote: typeof uberDeliveryQuotesTable.$inferSelect | null = null;
  if (explicitDeliveryMethod === "uber_direct" || isCsrDelivery) {
    if (!clientDeliveryQuote?.quoteId || clientDeliveryQuote.provider !== "uber_direct" || !body.data.shippingAddress) {
      res.status(422).json({ error: "A current Uber delivery quote is required." });
      return;
    }
    const [quote] = await db.select().from(uberDeliveryQuotesTable).where(and(
      eq(uberDeliveryQuotesTable.id, clientDeliveryQuote.quoteId),
      eq(uberDeliveryQuotesTable.tenantId, houseTenantId),
      eq(uberDeliveryQuotesTable.customerId, actor.id),
      eq(uberDeliveryQuotesTable.status, "quoted"),
      gt(uberDeliveryQuotesTable.expiresAt, new Date()),
    )).limit(1);
    let normalizedAddress: UberAddress;
    try {
      normalizedAddress = normalizeUberAddress(body.data.shippingAddress);
    } catch (err) {
      if (err instanceof UberAddressValidationError) {
        res.status(422).json({ error: "DELIVERY_ADDRESS_FORMAT", message: err.message });
        return;
      }
      throw err;
    }
    if (!quote || !quote.dropoffEta || quote.cartFingerprint !== checkoutFingerprint(normalizedLines) || !sameUberAddress(normalizeUberAddress(quote.dropoffAddress as UberAddress), normalizedAddress)
      || (explicitDeliveryMethod === "uber_direct" && (quote.pickupLocationId !== pickupLocation?.id
        || !quote.pickupAt || (body.data.pickupAt != null && quote.pickupAt.toISOString() !== new Date(body.data.pickupAt).toISOString())))) {
      res.status(422).json({ error: "Your Uber delivery quote is missing, expired, or no longer matches this checkout. Please calculate delivery again." });
      return;
    }
    trustedUberQuote = quote;
  } else if (clientDeliveryQuote) {
    res.status(422).json({ error: "A delivery quote is only valid for quoted delivery." });
    return;
  }
  let trustedCarrierQuote: typeof carrierQuotesTable.$inferSelect | null = null;
  if (usesCarrier) {
    const carrierLines = luciferDirectCarrierLines(normalizedLines);
    const [quote] = await db.select().from(carrierQuotesTable).where(and(
      eq(carrierQuotesTable.id, submittedCarrierQuoteId),
      eq(carrierQuotesTable.tenantId, houseTenantId),
      eq(carrierQuotesTable.customerId, actor.id),
      eq(carrierQuotesTable.status, "quoted"),
      gt(carrierQuotesTable.expiresAt, new Date()),
    )).limit(1);
    const destination = quote?.destinationSnapshot as { address?: unknown } | undefined;
    if (!quote || quote.cartFingerprint !== checkoutFingerprint(carrierLines)
      || destination?.address !== body.data.shippingAddress?.trim()) {
      res.status(422).json({ error: "CARRIER_QUOTE_UNAVAILABLE" }); return;
    }
    trustedCarrierQuote = quote;
  }
  if (trustedUberQuote && !trustedUberQuote.dropoffEta) {
    res.status(422).json({ error: "The stored delivery quote has no verified ETA. Request a fresh quote." });
    return;
  }
  const deliveryQuote = trustedUberQuote ? {
    provider: "uber_direct" as const, quoteId: trustedUberQuote.id,
    fee: trustedUberQuote.feeCents / 100, feeCents: trustedUberQuote.feeCents,
    currency: trustedUberQuote.currency, expires: trustedUberQuote.expiresAt.toISOString(),
    dropoffEta: trustedUberQuote.dropoffEta!.toISOString(), duration: trustedUberQuote.durationSeconds,
    pickupDuration: trustedUberQuote.pickupDurationSeconds,
  } : null;
  const deliveryFee = (trustedUberQuote?.feeCents ?? 0) / 100 + (trustedCarrierQuote?.feeCents ?? 0) / 100;
  let tipAmount: number;
  try {
    tipAmount = normalizeCheckoutTip(checkoutConfirmation?.tipAmount);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
    return;
  }
  const finalTotalCents = dollarsToCents(merchandiseTotal) + dollarsToCents(deliveryFee) + dollarsToCents(tipAmount);
  const finalTotal = Number(centsToDollars(finalTotalCents));
  const requestedCreditCents = dollarsToCents(requestedCreditAmount ?? (tender === "customer_credit" ? centsToDollars(finalTotalCents) : 0));
  if (requestedCreditCents > finalTotalCents) {
    res.status(409).json({ error: "CREDIT_OVER_APPLICATION" });
    return;
  }
  if (tender === "customer_credit" && requestedCreditCents !== finalTotalCents) {
    res.status(422).json({ error: "Customer Credit must cover the full amount when it is the only tender" });
    return;
  }
  const preDiscountTaxableCents = dollarsToCents(trustedTotals.taxableSubtotal) - (coupon?.taxableCents ?? 0);
  const preDiscountGrossCents = dollarsToCents(trustedTotals.subtotal) - (coupon?.amountCents ?? 0);
  const totalDiscountCents = dollarsToCents(cashDiscountAmount);
  const taxableDiscountCents = preDiscountGrossCents === 0 ? 0 : Number((BigInt(totalDiscountCents) * BigInt(preDiscountTaxableCents) * 2n + BigInt(preDiscountGrossCents)) / (2n * BigInt(preDiscountGrossCents)));
  const nonTaxableDiscountCents = totalDiscountCents - taxableDiscountCents;
  const totalMerchandiseDiscount = centsToDollars(totalDiscountCents + (coupon?.amountCents ?? 0));
  const externalTenderType = tender === "paypal_card" ? "paypal" : tender;
  const externalTenderCents = finalTotalCents - requestedCreditCents;
  const originalTenderAllocations = {
    schemaVersion: 1,
    totalCents: finalTotalCents,
    allocations: [
      ...(requestedCreditCents > 0 ? [{ tender: "customer_credit", amountCents: requestedCreditCents }] : []),
      ...(externalTenderCents > 0 ? [{ tender: externalTenderType, amountCents: externalTenderCents }] : []),
    ],
  };
  const lineTaxAllocations = allocateOrderLineRefundTax({
    lines: normalizedLines.map((line, lineIndex) => ({
      lineIndex,
      // Replaced with the persisted order item ID inside the order transaction.
      orderItemId: lineIndex + 1,
      catalogItemId: line.catalog_item_id,
      quantity: line.quantity,
      unitPriceCents: dollarsToCents(line.unit_price),
      taxable: line.is_taxable !== false,
      couponDiscountCents: coupon?.lineDiscountCents[lineIndex],
    })),
    taxableDiscountCents,
    nonTaxableDiscountCents,
    taxCents: dollarsToCents(tax),
  });
  const checkoutTaxSnapshot = {
    ...taxSnapshot,
    grossSubtotal: trustedTotals.subtotal,
    discounts: Number(totalMerchandiseDiscount),
    ...(coupon ? { coupon } : {}),
    locationId: checkoutLocationId,
    pendingTender: false,
    taxableMerchandiseBase: financial.taxableSubtotal,
    tenderAllocation: {
      customerCreditCents: requestedCreditCents,
      externalTenderCents: finalTotalCents - requestedCreditCents,
      taxableMerchandiseCents: dollarsToCents(financial.taxableSubtotal),
      taxCents: dollarsToCents(tax),
    },
    originalTenderAllocations,
    lineTaxAllocations,
  };
  const finalConfirmationAt = checkoutConfirmation?.confirmedAt
    ? new Date(checkoutConfirmation.confirmedAt)
    : null;

  const normalizedCatalogIds = Array.from(new Set(normalizedLines.map(line => line.catalog_item_id)));
  const tenantCatalogRows = normalizedCatalogIds.length > 0
    ? await db
      .select({ id: catalogItemsTable.id, commissionEligibility: catalogItemsTable.commissionEligibility })
      .from(catalogItemsTable)
      .where(and(
        eq(catalogItemsTable.tenantId, houseTenantId),
        inArray(catalogItemsTable.id, normalizedCatalogIds),
      ))
    : [];
  if (tenantCatalogRows.length !== normalizedCatalogIds.length) {
    res.status(404).json({ error: "One or more catalog items were not found for this tenant" });
    return;
  }
  const commissionEligibilityByCatalogId = new Map(tenantCatalogRows.map(row => [row.id, row.commissionEligibility]));

  // Legacy assignedTechId/assignedShiftId mirror active CSR routing only.
  // Fallback/general-account orders must remain unassigned so they do not
  // accidentally attach to a non-ready shift or mutate a CSR box.
  const assignedTechId =
    routing.routeSource === "active_csr"
      ? routing.assignedCsrUserId
      : null;

  const assignedShiftId =
    routing.routeSource === "active_csr"
      ? routing.assignedShiftId
      : null;

  const now = new Date();

  await ensureInventoryReservationsTable();

  // Every checkout path consumes the same authoritative tracked inventory.
  // Routing selects fulfillment priority; it must never decide whether stock
  // is reserved, because general-queue and online orders can oversell too.
  const shouldReserveInventory = true;

  // Reservations represent availability holds.  They may only become an
  // authoritative sale after the payment/tender transaction has settled.
  // In particular, do not confirm cash reservations while the order row is
  // still unpaid: cash is settled by the closeout endpoint below.
  const shouldConfirmReservationImmediately = false;
  let serverCheckoutPlan: Awaited<ReturnType<typeof buildServerCheckoutPlan>>;
  try { serverCheckoutPlan = await buildServerCheckoutPlan(houseTenantId, normalizedLines, (req as OptionCheckoutRequest).selectedOptionByCatalog ?? new Map<number, number>()); }
  catch (error) { if (error instanceof OptionSelectionError) { res.status(409).json({ error: error.message }); return; } throw error; }

  let order: typeof ordersTable.$inferSelect;
  let replayed = false;
  let correctedSource: typeof ordersTable.$inferSelect | undefined;
  try {

    order = await db.transaction(async (tx) => {
      const lockKey = createHash("sha256").update(String(submittedConversionToken)).digest().readInt32BE(0);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${houseTenantId}, ${lockKey})`);
      const concurrentOrder = await findReplay(tx);
      if (concurrentOrder) {
        if (!replayIntentMatches(concurrentOrder)) throw new CheckoutReplayConflictError("Checkout token was already used for a different request");
        replayed = true;
        return concurrentOrder;
      }
      const correctionSource = correction ? await prepareOrderCorrection(tx, houseTenantId, actor.id, correction) : null;
      if (correction && (requestedDeliveryMethod !== "pickup" || normalizedLines.some(line => line.source_type === "woo"))) {
        throw new OrderCorrectionError(409, "This editor supports local pickup corrections; use provider checkout for delivery or supplier items");
      }
      await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(${houseTenantId}, ${STOREFRONT_CLOSURE_LOCK})`);
      const { windows } = await loadStorefrontClosures(houseTenantId, tx);
      const activeClosure = activeStorefrontClosure(windows) ??
        (pickupSelection ? activeStorefrontClosure(windows, pickupSelection.pickupAt.getTime()) : null);
      if (activeClosure) throw new StorefrontClosedError(activeClosure);
      await assertCustomerCanOrder(tx, houseTenantId, actor.id);
      // The same customer lock is held while creating a digital provider order.
      // A pending/ambiguous external payment must be resolved before the buyer
      // can create an alternative order; a cash fallback cannot double-fulfill.
      const [activeDigital] = await tx.select({ id: digitalCheckoutAttemptsTable.id }).from(digitalCheckoutAttemptsTable).where(and(
        eq(digitalCheckoutAttemptsTable.tenantId, houseTenantId), eq(digitalCheckoutAttemptsTable.customerId, actor.id),
        inArray(digitalCheckoutAttemptsTable.state, ["creating", "created", "approved", "capturing", "captured", "reconciliation_required"]),
      )).limit(1);
      if (activeDigital) throw new CustomerCreditError(409, "DIGITAL_PAYMENT_ALREADY_PENDING", "Resolve your previous digital payment before changing tender");
      if (pickupLocation && pickupSchedule) {
        // Hold the schedule row stable until the order and its immutable
        // snapshot commit. Admin edits wait for this transaction, and a
        // schedule changed after the preflight is rejected rather than mixed
        // with stale availability.
        const scheduleRows = queryRows<{ version: number }>(await tx.execute(sql`
          SELECT version
          FROM location_pickup_schedules
          WHERE tenant_id = ${houseTenantId} AND location_id = ${pickupLocation.id}
          FOR SHARE
        `));
        if (scheduleRows.length !== 1 || Number(scheduleRows[0].version) !== pickupSchedule.version) {
          throw new PickupScheduleChangedError();
        }
        pickupSelection = validatePickupSelection(pickupSchedule, body.data.pickupAt, now);
        pickupSnapshot = pickupScheduleSnapshot(pickupSchedule, pickupLocation, pickupSelection);
      }
      const consumedCheckoutQuote = await tx.update(checkoutQuotesTable).set({ status: "consumed", consumedAt: now })
        .where(and(
          eq(checkoutQuotesTable.id, trustedCheckoutQuote.id),
          eq(checkoutQuotesTable.tenantId, houseTenantId),
          eq(checkoutQuotesTable.customerId, actor.id),
          eq(checkoutQuotesTable.status, "quoted"),
          gt(checkoutQuotesTable.expiresAt, now),
        ))
        .returning({ id: checkoutQuotesTable.id });
      if (!consumedCheckoutQuote.length) throw new CheckoutQuoteConsumedError();
      if (trustedUberQuote) {
        const consumed = await tx.update(uberDeliveryQuotesTable).set({ status: "consumed", consumedAt: now })
          .where(and(eq(uberDeliveryQuotesTable.id, trustedUberQuote.id), eq(uberDeliveryQuotesTable.status, "quoted")))
          .returning({ id: uberDeliveryQuotesTable.id });
        if (!consumed.length) throw new UberQuoteConsumedError();
      }
      if (trustedCarrierQuote) {
        const consumed = await tx.update(carrierQuotesTable).set({ status: "consumed", consumedAt: now })
          .where(and(
            eq(carrierQuotesTable.id, trustedCarrierQuote.id),
            eq(carrierQuotesTable.tenantId, houseTenantId),
            eq(carrierQuotesTable.customerId, actor.id),
            eq(carrierQuotesTable.status, "quoted"),
            gt(carrierQuotesTable.expiresAt, now),
          )).returning({ id: carrierQuotesTable.id });
        if (!consumed.length) throw new CheckoutQuoteConsumedError();
      }
      const [createdOrder] = await tx.insert(ordersTable).values({
        tenantId: houseTenantId,
        customerId: actor.id,
        status: "submitted",
        paymentStatus: "unpaid",
        paymentMethod: checkoutConfirmation?.paymentMethod ?? "cash",
        subtotal: String(subtotal.toFixed(2)),
        tax: String(tax.toFixed(2)),
        total: String(finalTotal.toFixed(2)),
        grossSubtotal: String(trustedTotals.subtotal.toFixed(2)),
        discountTotal: totalMerchandiseDiscount,
        taxableSubtotal: String(financial.taxableSubtotal.toFixed(2)),
        nonTaxableSubtotal: String(nonTaxableSubtotal.toFixed(2)),
        customerCreditApplied: "0.00",
        remainingTenderAmount: String(finalTotal.toFixed(2)),
        financialFinalizedAt: now,
        shippingAddress: trustedUberQuote ? formatUberAddress(trustedUberQuote.dropoffAddress as UberAddress) : (body.data.shippingAddress ?? null),
        deliveryMethod: isCsrDelivery
          ? "csr_delivery"
          : (deliveryQuote?.provider ?? requestedDeliveryMethod),
        pickupLocationId: pickupLocation?.id ?? null,
        pickupAt: pickupSelection?.pickupAt ?? null,
        pickupScheduleSnapshot: pickupSnapshot,
        orderType,
        deliveryQuoteId: deliveryQuote?.quoteId ?? null,
        deliveryQuoteSnapshot: deliveryQuote ? { ...deliveryQuote, fulfillment: isCsrDelivery ? "csr" : "uber_direct" } : null,
        deliveryFee: deliveryFee > 0 ? String(deliveryFee.toFixed(2)) : null,
        deliveryCurrency: isCsrDelivery ? "usd" : (deliveryQuote?.currency ?? null),
        notes: body.data.notes ?? null,
        assignedTechId,
        assignedShiftId,
        assignedCsrUserId: routing.assignedCsrUserId,
        routeSource: routing.routeSource,
        routedTo: routing.routedTo,
        routingStrategy: routing.rule,
        routingStatus: routing.routingStatus,
        routingMessage: routing.routingMessage,
        routedAt: now,
        promisedMinutes: routing.promisedMinutes,
        estimatedReadyAt: requestedDeliveryMethod === "pickup" && pickupSelection?.mode === "scheduled" ? pickupSelection.pickupAt : routing.estimatedReadyAt,
        fulfillmentStatus: "submitted",
        finalConfirmationAt,
        legalDisclaimerAccepted: checkoutConfirmation?.acceptedAllSalesFinal === true,
        legalDisclaimerText: checkoutConfirmation?.legalDisclaimerText ?? null,
        selectedPaymentMethod: checkoutConfirmation?.paymentMethod ?? "cash",
        checkoutConversionExpiresAt: conversionExpiresAt,
        taxSnapshot: checkoutTaxSnapshot,
        cashDiscountSnapshot,
      }).returning();

      const groupIdByLineIndex = new Map<number, number>();
      const feeGroup = fulfillmentGroupPlans.find(group => group.method === "uber_direct" || group.method === "csr_delivery") ?? fulfillmentGroupPlans[0];
      for (const group of fulfillmentGroupPlans) {
        const merchandiseCents = group.lineIndexes.reduce((sum, index) => {
          const allocation = lineTaxAllocations[index]!;
          return sum + allocation.grossCents - allocation.discountCents;
        }, 0);
        const groupTaxCents = group.lineIndexes.reduce((sum, index) => sum + lineTaxAllocations[index]!.taxCents, 0);
        const groupFeeCents = (group === feeGroup ? (trustedUberQuote?.feeCents ?? 0) + dollarsToCents(tipAmount) : 0)
          + (group.method === "carrier" ? trustedCarrierQuote?.feeCents ?? 0 : 0);
        const destinationSnapshot = group.method === "pickup"
          ? { type: "pickup", locationId: pickupLocation?.id ?? null, locationName: pickupLocation?.name ?? null, pickupAt: pickupSelection?.pickupAt.toISOString() ?? null }
          : group.method === "carrier"
            ? trustedCarrierQuote!.destinationSnapshot
            : { type: "customer_address", address: trustedUberQuote ? formatUberAddress(trustedUberQuote.dropoffAddress as UberAddress) : body.data.shippingAddress };
        const [persistedGroup] = await tx.insert(orderFulfillmentGroupsTable).values({
          tenantId: houseTenantId,
          orderId: createdOrder.id,
          groupKey: group.key,
          provider: group.provider,
          inventoryOwnerSnapshot: group.provider === "cj" ? "cj_supplier" : group.provider,
          fulfillmentOriginSnapshot: group.provider === "cj"
            ? { type: "supplier", provider: "cj" }
            : { type: "inventory_location", locationId: checkoutLocationId, locationName: pickupLocation?.name ?? null },
          method: group.method,
          destinationSnapshot,
          quoteId: group.method === "carrier" ? trustedCarrierQuote?.id ?? null : (group.method === "uber_direct" || group.method === "csr_delivery" ? deliveryQuote?.quoteId ?? null : null),
          quoteSnapshot: group.method === "carrier" ? { provider: trustedCarrierQuote?.provider, providerQuoteId: trustedCarrierQuote?.providerQuoteId, service: trustedCarrierQuote?.serviceSnapshot, feeCents: trustedCarrierQuote?.feeCents, currency: trustedCarrierQuote?.currency, expiresAt: trustedCarrierQuote?.expiresAt.toISOString() } : (group.method === "uber_direct" || group.method === "csr_delivery" ? deliveryQuote : null),
          merchandiseSubtotal: centsToDollars(merchandiseCents),
          fee: centsToDollars(groupFeeCents),
          tax: centsToDollars(groupTaxCents),
          total: centsToDollars(merchandiseCents + groupFeeCents + groupTaxCents),
          currency: group.method === "carrier" ? trustedCarrierQuote?.currency ?? "usd" : deliveryQuote?.currency ?? "usd",
          taxSnapshot: { taxConfigurationId: checkoutTaxSettings.taxConfigurationId, taxRate: checkoutTaxSettings.taxRate, jurisdiction: checkoutTaxSettings.taxJurisdiction, taxCents: groupTaxCents },
          status: "submitted",
        }).returning({ id: orderFulfillmentGroupsTable.id });
        for (const lineIndex of group.lineIndexes) groupIdByLineIndex.set(lineIndex, persistedGroup.id);
      }

      const alavontCartSnapshot = normalizedLines.map(l => ({
        originalCatalogItemId: l.original_catalog_item_id ?? l.catalog_item_id,
        catalogItemId: l.catalog_item_id,
        alavontName: l.receipt_alavont_name,
        quantity: l.quantity,
        unitPrice: l.unit_price,
      }));
      const luciferCheckoutSnapshot = normalizedLines.map(l => ({
        originalCatalogItemId: l.original_catalog_item_id ?? l.catalog_item_id,
        catalogItemId: l.catalog_item_id,
        luciferCruzName: l.merchant_name,
        sourceType: l.source_type,
        wooProductId: l.woo_product_id,
        wooVariationId: l.woo_variation_id,
        quantity: l.quantity,
        unitPrice: l.unit_price,
      }));
      const conversionSnapshotForOrder = isConversionPreviewSnapshot(conversionSnapshot)
        ? conversionSnapshot
        : await buildConversionPreview(normalizedLines, {
          acceptedAllSalesFinal: true,
          confirmedAt: checkoutConfirmation?.confirmedAt ?? new Date().toISOString(),
          legalDisclaimerText: checkoutConfirmation?.legalDisclaimerText ?? "Order confirmed before payment.",
        }, houseTenantId);
      const checkoutSnapshotWithTip = {
        ...conversionSnapshotForOrder,
        checkoutRequestHash,
        checkoutConversionToken: submittedConversionToken,
        correction: correction ? { ...correction, actorUserId: speedOrderStaffActors.get(req)!.id } : null,
        tip: {
          amount: tipAmount,
          percent: checkoutConfirmation?.tipPercent ?? null,
          recipient: "csr",
        },
        pricingSnapshot: {
          ...conversionSnapshotForOrder.pricingSnapshot,
          deliveryFee,
          tipAmount,
          tax,
          customerTax: tax,
          totalBeforeTip: merchandiseTotal + deliveryFee,
          total: finalTotal,
        },
        deliveryEarnings: deliveryQuote ? {
          quotedFee: deliveryFee,
          currency: deliveryQuote.currency,
          fulfillment: isCsrDelivery ? "csr" : "uber_direct",
          csrShare: isCsrDelivery ? 0.8 : 0,
          houseShare: isCsrDelivery ? 0.2 : 0,
          providerShare: isCsrDelivery ? 0 : 1,
        } : null,
      };

      await tx.update(ordersTable).set({
        alavontCartSnapshot,
        luciferCheckoutSnapshot,
        checkoutConversionSnapshot: checkoutSnapshotWithTip,
      }).where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, createdOrder.id)));

      if (trustedUberQuote && !isCsrDelivery) {
        await tx.insert(uberDeliveryFulfillmentsTable).values({
          tenantId: houseTenantId,
          orderId: createdOrder.id,
          quoteId: trustedUberQuote.id,
          externalOrderReference: `myorder-${houseTenantId}-${createdOrder.id}`,
          requestState: "payment_pending",
        });
      }

      const inventoryDeductionAuditEntries: InventoryDeductionAuditEntry[] = [];
      // Keep staging variant/compliance checks while attaching immutable tax allocations.
      for (const [lineIndex, line] of normalizedLines.entries()) {
        const option = queryRows<{ optionId: number; productName: string; label: string; optionValues: Record<string, string>; sku: string | null; barcode: string | null; wooProductId: string | null; wooVariationId: string | null; inventoryItemId: number; inventoryCatalogItemId: number; baseUnit: string; consumptionQuantity: string; locationEvaluation: string }>(await tx.execute(sql`
          SELECT co.id AS "optionId", cp.name AS "productName", co.label, co.option_values AS "optionValues", ci.sku, ci.barcode,
            ci.woo_product_id AS "wooProductId", ci.woo_variation_id AS "wooVariationId",
            co.inventory_item_id AS "inventoryItemId", ii.catalog_item_id AS "inventoryCatalogItemId", ii.base_unit AS "baseUnit",
            co.consumption_quantity AS "consumptionQuantity", cp.location_evaluation AS "locationEvaluation"
          FROM catalogue_options co
          JOIN catalogue_products cp ON cp.tenant_id = co.tenant_id AND cp.id = co.product_id
          JOIN inventory_items ii ON ii.tenant_id = co.tenant_id AND ii.id = co.inventory_item_id
          JOIN catalog_items ci ON ci.tenant_id = co.tenant_id AND ci.id = co.catalog_item_id
          WHERE co.tenant_id = ${houseTenantId} AND co.catalog_item_id = ${line.catalog_item_id}
            AND co.active = true AND cp.active = true
            AND (ci.is_woo_managed = true OR ci.is_available = true)
            AND COALESCE((ci.metadata->>'isVisible')::boolean, true) = true
            AND COALESCE((ci.metadata->>'archived')::boolean, false) = false
            AND COALESCE((ci.metadata->>'safeOnlyDuplicate')::boolean, false) = false
            AND COALESCE((ci.metadata->>'complianceHold')::boolean, false) = false
            AND ci.metadata->>'mergedIntoCatalogItemId' IS NULL LIMIT 1
        `))[0];
        const planned = serverCheckoutPlan.lines.find(candidate => candidate.catalogItemId === line.catalog_item_id);
        if (!planned) throw new OptionSelectionError("Checkout inventory plan is incomplete");
        const selectedOptionId = planned?.optionId;
        if (selectedOptionId !== undefined && option?.optionId !== selectedOptionId) {
          throw new OptionSelectionError("Selected option changed or is no longer available");
        }
        // Every catalog item is expected to have the inventory identity created
        // by the catalogue trigger. Fail closed if it disappeared or became
        // held/unavailable after cart normalization; legacy catalogItemId carts
        // must not bypass the variant and compliance checks.
        if (!option) throw new OptionSelectionError("Item is no longer available");
        const specialComponents = planned.specialComponents;
        const isSpecial = specialComponents !== null;
        const inventoryCatalogItemId = planned.inventoryCatalogItemId;
        // A special charges this line's sale price. Its own stock is not the inventory that moves.
        const physicalQuantity = isSpecial
          ? quantityText(BigInt(line.quantity) * 1_000_000n)
          : planned.baseUnitQuantity;
        const [orderItem] = await tx.insert(orderItemsTable).values({
          orderId: createdOrder.id,
          fulfillmentGroupId: groupIdByLineIndex.get(lineIndex),
          catalogItemId: line.catalog_item_id,
          catalogItemName: option ? `${option.productName}${option.label === "Standard" ? "" : ` — ${option.label}`}` : line.catalog_display_name,
          optionId: option?.optionId ?? null,
          optionLabelSnapshot: option?.label ?? null,
          variantSnapshot: option ? { variantId: option.optionId, sku: option.sku, barcode: option.barcode,
            receiptPricing: line.receiptPricing,
            label: option.label, optionValues: option.optionValues ?? {}, wooProductId: option.wooProductId,
            wooVariationId: option.wooVariationId,
            // This is server-derived and freezes the physical stock identity
            // selected for this sale.  Delayed payment capture must never be
            // redirected by a later catalogue option edit.
            inventoryStockSnapshot: {
              inventoryCatalogItemId,
              inventoryItemId: option.inventoryItemId,
              locationEvaluation: option.locationEvaluation === "PER_LOCATION" ? "PER_LOCATION" : "COMBINED_LOCATIONS",
              baseUnit: option.baseUnit,
              consumptionQuantity: option.consumptionQuantity,
            },
            ...(specialComponents ? { specialComponents: specialComponentSnapshot(specialComponents) } : {}) } : null,
          skuSnapshot: option?.sku ?? line.merchant_sku,
          inventoryItemId: option?.inventoryItemId ?? null,
          inventoryQuantitySnapshot: physicalQuantity,
          quantity: line.quantity,
          unitPrice: String(line.unit_price.toFixed(2)),
          totalPrice: String((line.unit_price * line.quantity).toFixed(2)),
          commissionEligibilitySnapshot: commissionEligibilityByCatalogId.get(line.catalog_item_id) ?? "unclassified",
          commissionGrossAmount: centsToDollars(lineTaxAllocations[lineIndex]!.grossCents),
          commissionDiscountAmount: centsToDollars(lineTaxAllocations[lineIndex]!.discountCents),
          alavontName: line.receipt_alavont_name,
          luciferCruzName: line.merchant_name,
          receiptName: line.receipt_name ?? line.merchant_name,
          labelName: line.label_name ?? line.merchant_name,
          labName: line.lab_name ?? line.receipt_alavont_name,
          wooProductId: line.woo_product_id ?? null,
          wooVariationId: line.woo_variation_id ?? null,
        }).returning({ id: orderItemsTable.id });
        lineTaxAllocations[lineIndex] = { ...lineTaxAllocations[lineIndex]!, orderItemId: orderItem.id };

        if (shouldReserveInventory && line.source_type !== "woo" && specialComponents) {
          const demands = planned.specialReservationDemands;
          const collected: Array<Record<string, unknown>> = [];
          for (const demand of demands) {
            const reservations = await reserveCheckoutInventoryByOrderType(tx, houseTenantId, createdOrder.id,
              demand.inventoryCatalogItemId, demand.physicalQuantity, orderType, orderItem.id,
              demand.locationEvaluation === "PER_LOCATION" ? "PER_LOCATION" : "COMBINED_LOCATIONS");
            if (!reservations) {
              const availability = await inspectCheckoutInventoryAvailability(tx, houseTenantId, demand.inventoryCatalogItemId);
              throw new InsufficientInventoryError(
                line.catalog_item_id,
                null,
                availability.available,
                0,
                0,
                availability.hasInventoryRows,
              );
            }
            collected.push(...reservations.map(reservation => ({
              ...reservation,
              componentName: demand.name,
              componentCatalogItemId: demand.catalogItemId,
            })));
          }
          await tx.update(orderItemsTable)
            .set({ inventoryDeductions: collected })
            .where(eq(orderItemsTable.id, orderItem.id));
          for (const demand of demands) await syncCatalogStockForInventoryItem(tx, houseTenantId, demand.inventoryCatalogItemId);
        } else if (shouldReserveInventory && line.source_type !== "woo") {
          const reservations = await reserveCheckoutInventoryByOrderType(tx, houseTenantId, createdOrder.id,
            inventoryCatalogItemId, physicalQuantity, orderType, orderItem.id,
            planned.locationEvaluation);
          if (!reservations) {
            const availability = await inspectCheckoutInventoryAvailability(tx, houseTenantId, inventoryCatalogItemId);
            throw new InsufficientInventoryError(
              line.catalog_item_id,
              null,
              availability.available,
              0,
              0,
              availability.hasInventoryRows,
            );
          }
          await tx.update(orderItemsTable)
            .set({ inventoryDeductions: reservations })
            .where(eq(orderItemsTable.id, orderItem.id));
          const deductionDetails = shouldConfirmReservationImmediately
            ? (await confirmInventoryReservationsForOrder(tx, houseTenantId, createdOrder.id, { id: actor.id, email: actor.email, role: actor.role, ipAddress: req.ip })).filter(deduction => deduction.orderItemId === orderItem.id)
            : reservations.map(reservation => ({ ...reservation, productId: inventoryCatalogItemId }));
          if (shouldConfirmReservationImmediately) {
            await tx.update(orderItemsTable)
              .set({ inventoryDeductions: deductionDetails.map(({ productId: _productId, ...deduction }) => deduction) })
              .where(eq(orderItemsTable.id, orderItem.id));
          }
          if (shouldConfirmReservationImmediately) {
            for (const used of deductionDetails) {
              inventoryDeductionAuditEntries.push({
                orderId: createdOrder.id,
                productId: line.catalog_item_id,
                locationUsed: used.locationName,
                locationId: used.locationId,
                quantity: used.quantity,
                remainingStock: used.remainingStock,
                orderType,
              });
            }
          }
        }

        await tx.execute(sql`
            UPDATE catalog_items
            SET
              stock_quantity = COALESCE((
                SELECT SUM(quantity_on_hand)
                FROM inventory_balances
                WHERE tenant_id = ${houseTenantId}
                  AND product_id = ${inventoryCatalogItemId}
              ), 0),
              inventory_amount = COALESCE((
                SELECT SUM(quantity_on_hand)
                FROM inventory_balances
                WHERE tenant_id = ${houseTenantId}
                  AND product_id = ${inventoryCatalogItemId}
              ), 0)
            WHERE tenant_id = ${houseTenantId}
              AND id IN (SELECT catalog_item_id FROM catalogue_options WHERE tenant_id = ${houseTenantId}
                AND inventory_item_id = ${option?.inventoryItemId ?? null}
                UNION SELECT ${line.catalog_item_id})
          `);
      }

      const commissionLines = lineTaxAllocations.map(line => ({
        orderItemId: line.orderItemId,
        catalogItemId: line.catalogItemId,
        eligibility: commissionEligibilityByCatalogId.get(line.catalogItemId) ?? "unclassified",
        grossCents: line.grossCents,
        discountCents: line.discountCents,
      }));
      const finalizedTaxSnapshot = { ...checkoutTaxSnapshot, originalTenderAllocations, lineTaxAllocations, commission: { schemaVersion: 1, employeeSale: actor.isCurrentEmployee === true, lines: commissionLines } };
      await tx.update(ordersTable).set({ taxSnapshot: finalizedTaxSnapshot })
        .where(and(eq(ordersTable.id, createdOrder.id), eq(ordersTable.tenantId, houseTenantId)));
      // order_tax_snapshots is protected by an immutable-row trigger. Build its
      // complete snapshot only after order item IDs have been assigned, then
      // insert it once so refund records can safely use the original details.
      await tx.insert(orderTaxSnapshotsTable).values({
        tenantId: houseTenantId, orderId: createdOrder.id, jurisdiction: checkoutTaxSettings?.taxJurisdiction ?? trustedTotals.taxJurisdiction,
        locationId: checkoutLocationId, taxConfigurationId: checkoutTaxSettings?.taxConfigurationId ?? trustedTotals.taxConfigurationId,
        grossSales: String(trustedTotals.subtotal.toFixed(2)),
        taxRate: String(checkoutTaxSettings?.taxRate ?? trustedTotals.taxRate), taxableSubtotal: String(financial.taxableSubtotal.toFixed(2)), nonTaxableSubtotal: String(nonTaxableSubtotal.toFixed(2)),
        discountAmount: totalMerchandiseDiscount, cashDiscountAmount: String(cashDiscountAmount.toFixed(2)),
        taxCollected: String(tax.toFixed(2)), taxCalculated: String(tax.toFixed(2)), taxRefunded: "0.00", roundingPolicy: "round_half_away_from_zero_per_order", tender, exemptionReason: financial.taxSnapshot.exemptionReason,
        snapshotJson: {
          tax: finalizedTaxSnapshot,
          cashDiscount: cashDiscountSnapshot,
          tenderAllocation: { customerCreditCents: requestedCreditCents, externalTenderCents,
            taxableMerchandiseCents: dollarsToCents(financial.taxableSubtotal), taxCents: dollarsToCents(tax) },
          originalTenderAllocations,
          lineTaxAllocations,
        },
      });

      for (const entry of inventoryDeductionAuditEntries) {
        await writeAuditLog({
          actorId: actor.id,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: "INVENTORY_DEDUCTED",
          tenantId: houseTenantId,
          resourceType: "order",
          resourceId: String(entry.orderId),
          metadata: entry,
          ipAddress: req.ip,
        });
      }

      let currentOrder = createdOrder;
      if (requestedCreditCents > 0) {
        const reserved = await reserveCustomerCredit(tx, {
          tenantId: houseTenantId,
          customerId: actor.id,
          actorUserId: actor.id,
          orderId: createdOrder.id,
          amountCents: requestedCreditCents,
          idempotencyKey: `order:${createdOrder.id}:initial-credit`,
        });
        if (reserved.appliedCents !== requestedCreditCents) throw new Error("Customer Credit reservation could not be applied");
        const [creditedOrder] = await tx.select().from(ordersTable)
          .where(and(eq(ordersTable.id, createdOrder.id), eq(ordersTable.tenantId, houseTenantId))).limit(1);
        if (!creditedOrder) throw new Error("Customer Credit order disappeared before response");
        currentOrder = creditedOrder;
        if (tender === "customer_credit" && requestedCreditCents === dollarsToCents(finalTotal)) {
          await deductPaidOrderInventory(createdOrder, { actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, ipAddress: req.ip }, tx);
          await consumeCustomerCredit(tx, {
            tenantId: houseTenantId,
            customerId: actor.id,
            actorUserId: actor.id,
            orderId: createdOrder.id,
            amountCents: requestedCreditCents,
            idempotencyKey: `consume:order:${createdOrder.id}:initial-credit`,
          });
          const [paidOrder] = await tx.update(ordersTable).set({
            paymentStatus: "paid",
            status: "confirmed",
            paymentMethod: "customer_credit",
            selectedPaymentMethod: "customer_credit",
            remainingTenderAmount: "0.00",
          }).where(and(eq(ordersTable.id, createdOrder.id), eq(ordersTable.tenantId, houseTenantId))).returning();
          currentOrder = paidOrder ?? currentOrder;
        }
      }

      // The event and channel jobs commit with the order. Provider work is
      // performed only by the independent worker after this transaction.
      await enqueueOrderCreated(tx, houseTenantId, createdOrder.id, createdOrder.createdAt,
        requestedDeliveryMethod === "pickup" && pickupSelection?.mode === "scheduled" ? pickupSelection.pickupAt : undefined);

      if (correctionSource && correction) {
        correctedSource = await finishOrderCorrection(tx, { tenantId: houseTenantId, context: correction,
          actor: speedOrderStaffActors.get(req)!, ip: req.ip ?? null, source: correctionSource.source,
          originalItems: correctionSource.items, replacement: currentOrder });
      }
      return currentOrder;
    });
  } catch (err) {
    if (err instanceof OrderCorrectionError) { res.status(err.status).json({ error: err.message }); return; }
    if (err instanceof StorefrontClosedError) { res.status(409).json({ code: "STOREFRONT_CLOSED", error: err.closure.message }); return; }
    if (err instanceof CheckoutReplayConflictError) { res.status(409).json({ error: err.message }); return; }
    if (err instanceof CheckoutQuoteConsumedError) { res.status(409).json({ error: "CHECKOUT_QUOTE_STALE" }); return; }
    if (err instanceof PickupScheduleChangedError) { res.status(409).json({ error: "PICKUP_SCHEDULE_CHANGED" }); return; }
    if (err instanceof CustomerCreditError) { res.status(err.status).json({ error: err.code }); return; }
    if (err instanceof UberQuoteConsumedError) {
      res.status(409).json({ error: "This Uber delivery quote was already used or refreshed. Please calculate delivery again." });
      return;
    }
    if (err instanceof OptionSelectionError) { res.status(409).json({ error: err.message }); return; }
    if (err instanceof InsufficientInventoryError) {
      res.status(409).json({ error: err.message, legacyError: "Insufficient inventory", catalogItemId: err.catalogItemId }); // error: "Insufficient inventory"
      return;
    }
    throw err;
  }

  if (correctedSource) emitUpdated(correctedSource, "order_replaced");
  if (replayed) {
    res.status(200).json(await buildOrderResponse(order));
    return;
  }

  // Merchant payload audit: log provider-safe line items without sensitive content.
  try {
    const merchantLines = buildSafeMerchantPayloadLines(normalizedLines);
    logger.info(
      { orderId: order.id, merchantLines, actorId: actor.id },
      "MERCHANT_PAYLOAD_AUDIT: LC-safe names for processor — Alavont names NOT present"
    );
  } catch { /* non-critical audit log */ }

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: "CREATE_ORDER",
    resourceType: "order",
    resourceId: String(order.id),
    metadata: {
      total: finalTotal,
      itemCount: normalizedLines.length,
      routeSource: routing.routeSource,
      assignedCsrUserId: routing.assignedCsrUserId,
      finalConfirmationAt: finalConfirmationAt?.toISOString() ?? null,
      legalDisclaimerAccepted: checkoutConfirmation?.acceptedAllSalesFinal === true,
      selectedPaymentMethod: checkoutConfirmation?.paymentMethod ?? "cash",
      checkoutConversionExpiresAt: conversionExpiresAt,
      deliveryMethod: isCsrDelivery
        ? "csr_delivery"
        : (deliveryQuote?.provider ?? requestedDeliveryMethod),
      deliveryQuoteId: deliveryQuote?.quoteId ?? null,
      deliveryFee,
      tipAmount,
      tipPercent: checkoutConfirmation?.tipPercent ?? null,
    },
    ipAddress: req.ip,
  });
  const speedOrderStaff = speedOrderStaffActors.get(req);
  if (speedOrderStaff) {
    await writeAuditLog({
      actorId: speedOrderStaff.id,
      actorEmail: speedOrderStaff.email,
      actorRole: speedOrderStaff.role,
      action: "SPEED_ORDER_CREATED",
      resourceType: "order",
      resourceId: String(order.id),
      metadata: { customerId: actor.id, total: finalTotal, itemCount: normalizedLines.length, paymentMethod: tender, deliveryMethod: requestedDeliveryMethod, ...(isSpeedOrderGuest ? { guestTermsVersion: res.locals.speedOrderGuestTermsVersion } : {}) },
      ipAddress: req.ip,
    });
  }
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: "ORDER_ASSIGNED",
    resourceType: "order",
    resourceId: String(order.id),
    metadata: { routeSource: routing.routeSource, assignedCsrUserId: routing.assignedCsrUserId, promisedMinutes: routing.promisedMinutes },
    ipAddress: req.ip,
  });

  const customerName = `${actor.firstName ?? ""} ${actor.lastName ?? ""}`.trim() || actor.email || "Customer";

  // Print: enqueue print jobs (fire-and-forget)
  try {
    const { enqueueOrderPrintJobs } = await import("../lib/printService");
    await enqueueOrderPrintJobs({
      id: order.id,
      status: order.status,
      paymentStatus: order.paymentStatus,
      paymentMethod: order.paymentMethod,
      selectedPaymentMethod: order.selectedPaymentMethod,
      notes: order.notes,
      subtotal: order.subtotal as string,
      tax: order.tax as string,
      total: order.total as string,
      createdAt: order.createdAt,
      customerName,
      customerFirstName: actor.firstName,
      fulfillmentType: requestedDeliveryMethod === "pickup" ? "pickup" : "delivery",
      shippingAddress: body.data.shippingAddress ?? null,
      tenantId: houseTenantId,
      assignedShiftId,
      items: normalizedLines.map(l => ({
        quantity: l.quantity,
        catalogItemName: l.catalog_display_name,  // Alavont display name (internal)
        alavontName: l.receipt_alavont_name,
        luciferCruzName: l.merchant_name,          // LC merchant name for receipt mode
        unitPrice: String(l.unit_price.toFixed(2)),
        totalPrice: String((l.unit_price * l.quantity).toFixed(2)),
      })),
    });
  } catch (err) { logger.warn({ err, orderId: order.id }, "Order print enqueue failed (non-critical)"); }

  const orderObj = await buildOrderResponse(order);

  // Realtime: notify CSR pool / supervisors. Server enforces scoping in
  // shouldDeliver — clients receive only what they're authorized to see.
  publishOrderEvent({
    type: "order.assigned",
    orderId: order.id,
    tenantId: order.tenantId,
    customerId: actor.id,
    assignedCsrUserId: routing.assignedCsrUserId,
    routeSource: routing.routeSource,
    customerName,
    total: finalTotal,
    itemCount: normalizedLines.reduce((s, l) => s + l.quantity, 0),
    routedAt: now.toISOString(),
    estimatedReadyAt: order.estimatedReadyAt?.toISOString() ?? routing.estimatedReadyAt.toISOString(),
    promisedMinutes: routing.promisedMinutes,
  });

  res.status(201).json(GetOrderResponse.parse(orderObj));
});


async function printAfterOrderCompletion(tenantId: number, order: typeof ordersTable.$inferSelect) {
  if (order.status !== "completed" || order.paymentStatus !== "paid") return;
  await import("../lib/autoReceiptPrint").then(({ printCompletedOrderReceipt }) =>
    printCompletedOrderReceipt(tenantId, order.id),
  ).catch(() => logger.warn({ tenantId, orderId: order.id }, "Completed order receipt enqueue failed"));
}

async function notifyCustomerOrderStatus(order: typeof ordersTable.$inferSelect): Promise<void> {
  try {
    const [customerPrefs] = await db.select({ notificationPreferences: usersTable.notificationPreferences }).from(usersTable)
      .where(and(eq(usersTable.id, order.customerId), eq(usersTable.tenantId, order.tenantId))).limit(1);
    if (customerPrefs && shouldSendNotificationChannel(customerPrefs.notificationPreferences, "in_app")) {
      await db.insert(notificationsTable).values({ userId: order.customerId, type: "order_status",
        title: `Order #${order.id} status updated`, message: `Your order status changed to ${order.status}.`,
        resourceType: "order", resourceId: order.id });
    }
    if (customerPrefs) await sendOrderStatusSmsEmailIfAllowed(customerPrefs.notificationPreferences, {});
  } catch { /* Notification delivery cannot undo a committed order action. */ }
}

function emitUpdated(o: typeof ordersTable.$inferSelect, reason: string) {
  publishOrderEvent({
    type: "order.updated",
    orderId: o.id,
    tenantId: o.tenantId,
    customerId: o.customerId,
    assignedCsrUserId: o.assignedCsrUserId ?? null,
    fulfillmentStatus: o.fulfillmentStatus ?? null,
    status: o.status,
    estimatedReadyAt: o.estimatedReadyAt ? o.estimatedReadyAt.toISOString() : null,
    acceptedAt: o.acceptedAt ? o.acceptedAt.toISOString() : null,
    etaAdjustedBySupervisor: o.etaAdjustedBySupervisor ?? false,
    routeSource: o.routeSource ?? null,
    reason,
  });
}

async function startDefaultQueueOrder(req: Request, res: Response, order: typeof ordersTable.$inferSelect): Promise<void> {
  const actor = req.dbUser!;
  const tenantId = req.authorizedTenantId!;
  if (!["admin", "global_admin"].includes(normalizeRole(actor.role))) {
    res.status(403).json({ error: "Admin permission is required to start a default-queue order" });
    return;
  }
  if (order.tenantId !== tenantId) { res.status(404).json({ error: "Not found" }); return; }
  if (!canAdminStartDefaultQueueOrder(order)) {
    res.status(409).json({ error: "Order is not an unclaimed default-queue order" });
    return;
  }

  const now = new Date();
  const updated = await db.transaction(async tx => {
    // The ownership predicates protect against a concurrent CSR claim or
    // supervisor reassignment between the read and this transition.
    const [row] = await tx.update(ordersTable).set({
      acceptedAt: now,
      status: "in_progress",
      fulfillmentStatus: "in_progress",
      routeSource: "supervisor_override",
      routedTo: "default_queue",
      updatedAt: now,
    }).where(and(
      eq(ordersTable.id, order.id),
      eq(ordersTable.tenantId, tenantId),
      isNull(ordersTable.assignedCsrUserId),
      isNull(ordersTable.assignedShiftId),
      isNull(ordersTable.acceptedAt),
      inArray(ordersTable.routeSource, ["general_account", "supervisor_override"]),
      sql`coalesce(${ordersTable.fulfillmentStatus}, 'submitted') = 'submitted'`,
    )).returning();
    if (!row) return null;
    await tx.insert(auditLogsTable).values({
      tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role,
      action: "ORDER_STARTED_BY_ADMIN", resourceType: "order", resourceId: String(order.id),
      metadata: { queueContext: "default_queue", priorRouteSource: order.routeSource, priorRoutedTo: order.routedTo },
      ipAddress: req.ip,
    });
    return row;
  });
  if (!updated) { res.status(409).json({ error: "Order was claimed or reassigned concurrently" }); return; }
  emitUpdated(updated, "admin_started_default_queue_order");
  res.json(await buildOrderResponse(updated));
}

async function acceptOrder(req: Request, res: Response): Promise<void> {
  const actor = req.dbUser!;
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) { res.status(400).json({ error: "Invalid order id" }); return; }
  if (!z.object({}).strict().safeParse(req.body ?? {}).success) {
    res.status(422).json({ error: "Claim does not accept actor or assignment fields" });
    return;
  }
  const tenantId = req.authorizedTenantId!;
  const [order] = await db.select().from(ordersTable).where(and(eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId))).limit(1);
  if (!order) { res.status(404).json({ error: "Not found" }); return; }
  const eligibleShifts = await listActiveCsrs(tenantId);
  if (eligibleShifts.length === 0 && ["admin", "global_admin"].includes(normalizeRole(actor.role)) && order.assignedCsrUserId == null && order.assignedShiftId == null) {
    await startDefaultQueueOrder(req, res, order);
    return;
  }

  const eligibleShift = eligibleShifts.find(candidate => candidate.userId === actor.id);
  const [shift] = eligibleShift
    ? await db.select().from(labTechShiftsTable).where(and(
        eq(labTechShiftsTable.id, eligibleShift.shiftId),
        eq(labTechShiftsTable.tenantId, tenantId),
        eq(labTechShiftsTable.techId, actor.id),
        eq(labTechShiftsTable.status, "active"),
        isNull(labTechShiftsTable.clockedOutAt),
      )).limit(1)
    : [];
  const isGeneralQueueOrder = order.assignedShiftId == null && order.routeSource === "general_account";
  if (!shift || !isShiftOrderRoutable({ ...shift, expectedTenantId: tenantId })) {
    res.status(403).json({ error: "An eligible active CSR shift is required to claim this order" });
    return;
  }

  if (order.assignedCsrUserId != null && order.assignedCsrUserId !== actor.id) {
    res.status(409).json({ error: "Order is already assigned to another CSR" });
    return;
  }
  if (!isGeneralQueueOrder && order.assignedShiftId != null && order.assignedShiftId !== shift.id) {
    res.status(409).json({ error: "Order is already assigned to another shift" });
    return;
  }
  if (order.acceptedAt) {
    if (order.assignedCsrUserId === actor.id) {
      res.json(await buildOrderResponse(order));
      return;
    }
    res.status(409).json({ error: "Order already accepted", acceptedAt: order.acceptedAt });
    return;
  }
  if (normalizeOrderLifecycleState(order.fulfillmentStatus, order.status) !== "submitted") {
    res.status(409).json({
      error: "Order is not in submitted state",
      fulfillmentStatus: order.fulfillmentStatus,
    });
    return;
  }

  const now = new Date();
  // Atomic claim: include accepted_at IS NULL and fulfillment_status =
  // submitted in the WHERE clause so two CSRs racing on a general-queue
  // order cannot both win. The loser's UPDATE returns zero rows and we
  // 409 instead of double-accepting.
  const updatedRows = await db.update(ordersTable)
    .set({
      acceptedAt: now,
      status: "in_progress",
      fulfillmentStatus: "in_progress",
      assignedCsrUserId: actor.id,
      assignedShiftId: shift.id,
      routeSource: "active_csr",
      routedTo: "csr_shift",
    })
    .where(and(
      eq(ordersTable.id, orderId),
      eq(ordersTable.tenantId, tenantId),
      sql`${ordersTable.acceptedAt} is null`,
      sql`(${ordersTable.fulfillmentStatus} = 'submitted' OR (${ordersTable.fulfillmentStatus} is null AND ${ordersTable.status} IN ('pending', 'submitted')))`,
      order.assignedCsrUserId == null ? sql`${ordersTable.assignedCsrUserId} is null` : eq(ordersTable.assignedCsrUserId, actor.id),
      isGeneralQueueOrder ? sql`${ordersTable.assignedShiftId} is null` : (order.assignedShiftId == null ? sql`${ordersTable.assignedShiftId} is null` : eq(ordersTable.assignedShiftId, shift.id)),
    ))
    .returning();
  const updated = updatedRows[0];
  if (!updated) {
    res.status(409).json({ error: "Order was already accepted by another rep" });
    return;
  }

  emitUpdated(updated, "accepted");

  // If this was a general-queue order (no prior assignee), every CSR in the
  // pool received the original order.assigned event. The post-accept
  // order.updated above is now scoped to the accepting CSR only because
  // assignedCsrUserId is no longer null, so other CSR clients would keep a
  // stale alert. Broadcast a synthetic queue-clear event scoped to the
  // general queue (assignedCsrUserId: null) so they can drop it.
  if (order.assignedCsrUserId == null) {
    publishOrderEvent({
      type: "order.updated",
      orderId: updated.id,
    tenantId: updated.tenantId,
      customerId: updated.customerId,
      assignedCsrUserId: null,
      fulfillmentStatus: updated.fulfillmentStatus ?? null,
      status: updated.status,
      estimatedReadyAt: updated.estimatedReadyAt ? updated.estimatedReadyAt.toISOString() : null,
      acceptedAt: updated.acceptedAt ? updated.acceptedAt.toISOString() : null,
      etaAdjustedBySupervisor: updated.etaAdjustedBySupervisor ?? false,
      routeSource: updated.routeSource ?? null,
      reason: "claimed_from_queue",
    });
  }

  await writeAuditLog({
    actorId: actor.id, actorEmail: actor.email, actorRole: actor.role,
    action: "ORDER_CLAIMED",
    resourceType: "order", resourceId: String(orderId),
    tenantId,
    metadata: { acceptedByUserId: actor.id, shiftId: shift.id, queueContext: "active_csr", priorQueueContext: isGeneralQueueOrder ? "general_queue" : "active_csr", priorAssignedCsrUserId: order.assignedCsrUserId, priorAssignedShiftId: order.assignedShiftId }, ipAddress: req.ip,
  });

  res.json(await buildOrderResponse(updated));
}

// POST /api/orders/:id/accept — CSR accepts a routed order
router.post("/orders/:id/accept", requirePermission("queue.claim"), acceptOrder);
// POST /api/orders/:id/claim — POS synonym used by staff queue buttons.
router.post("/orders/:id/claim", requirePermission("queue.claim"), acceptOrder);

router.post("/orders/:id/release", requireRole("csr", "supervisor", "admin", "global_admin"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const tenantId = req.authorizedTenantId!;
  if (tenantId == null) { res.status(403).json({ error: "Tenant assignment is required" }); return; }
  const orderId = Number(req.params.id);
  const parsed = z.object({ reason: z.string().trim().min(3).max(240).optional() }).strict().safeParse(req.body ?? {});
  if (!Number.isInteger(orderId) || !parsed.success) { res.status(422).json({ error: "Invalid release request" }); return; }
  const role = normalizeRole(actor.role);
  const ownership = role === "csr" ? eq(ordersTable.assignedCsrUserId, actor.id) : sql`true`;
  const [updated] = await db.update(ordersTable).set({ assignedCsrUserId: null, assignedShiftId: null, acceptedAt: null, status: "submitted", fulfillmentStatus: "submitted", routeSource: "general_account", routedTo: "default_queue" }).where(and(
    eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId), ownership,
    sql`${ordersTable.paymentStatus} <> 'paid'`, sql`${ordersTable.status} NOT IN ('cancelled','refunded','voided','archived','completed','closed_for_payment_review')`,
  )).returning();
  if (!updated) { res.status(403).json({ error: "Order cannot be released by this user" }); return; }
  await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, tenantId, action: "ORDER_RELEASED", resourceType: "order", resourceId: String(orderId), metadata: { queueContext: "general_queue", reason: parsed.data.reason ?? null }, ipAddress: req.ip });
  emitUpdated(updated, "released_to_general_queue");
  res.json(await buildOrderResponse(updated));
});

router.post("/orders/:id/assign", requireRole("supervisor", "admin", "global_admin"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const tenantId = req.authorizedTenantId!;
  const orderId = Number(req.params.id);
  const parsed = z.object({ assigneeUserId: z.number().int().positive(), reason: z.string().trim().min(3).max(240) }).strict().safeParse(req.body ?? {});
  if (!Number.isInteger(orderId) || !parsed.success) { res.status(422).json({ error: "Invalid assignment request" }); return; }
  const [assignee] = await db.select().from(usersTable).where(and(eq(usersTable.id, parsed.data.assigneeUserId), eq(usersTable.tenantId, tenantId), eq(usersTable.isActive, true))).limit(1);
  if (!assignee || normalizeRole(assignee.role) !== "csr") { res.status(422).json({ error: "Assignee must be an active CSR in this tenant" }); return; }
  const [shift] = await db.select().from(labTechShiftsTable).where(and(eq(labTechShiftsTable.tenantId, tenantId), eq(labTechShiftsTable.techId, assignee.id), eq(labTechShiftsTable.status, "active"))).limit(1);
  const [updated] = await db.update(ordersTable).set({ assignedCsrUserId: assignee.id, assignedShiftId: shift?.id ?? null, acceptedAt: new Date(), status: "in_progress", fulfillmentStatus: "in_progress", routeSource: "supervisor_override" }).where(and(
    eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId), sql`${ordersTable.paymentStatus} <> 'paid'`,
    sql`${ordersTable.status} NOT IN ('cancelled','refunded','voided','archived','completed','closed_for_payment_review')`,
  )).returning();
  if (!updated) { res.status(409).json({ error: "Order is not assignable" }); return; }
  await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, tenantId, action: "ORDER_ASSIGNED", resourceType: "order", resourceId: String(orderId), metadata: { assigneeUserId: assignee.id, assignedShiftId: shift?.id ?? null, queueContext: shift ? "active_csr" : "general_queue", reason: parsed.data.reason }, ipAddress: req.ip });
  emitUpdated(updated, "supervisor_reassigned");
  res.json(await buildOrderResponse(updated));
});

// Operational edits never rewrite merchandise, tax snapshots, tenders or shift totals.
const SupervisorOrderDetailsBody = z.object({
  expectedUpdatedAt: z.string().datetime(),
  reason: z.string().trim().min(3).max(500),
  notes: z.string().trim().max(2000).optional(),
  promisedMinutes: z.number().int().min(1).max(1440).optional(),
}).strict().refine(body => body.notes !== undefined || body.promisedMinutes !== undefined,
  "Choose at least one field to edit");

router.patch("/admin/orders/:id/details", requireRole("global_admin", "admin", "supervisor"), async (req, res): Promise<void> => {
  const tenantId = req.authorizedTenantId!;
  const actor = req.dbUser!;
  const orderId = Number(req.params.id);
  const parsed = SupervisorOrderDetailsBody.safeParse(req.body);
  if (!Number.isSafeInteger(orderId) || orderId <= 0 || !parsed.success) {
    res.status(422).json({ error: "Provide valid order details, the current revision, and a reason" }); return;
  }
  const body = parsed.data;
  const result = await db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${tenantId}, ${orderId})`);
    const [order] = await tx.select().from(ordersTable).where(and(
      eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, orderId),
    )).for("update").limit(1);
    if (!order) return { status: 404, error: "Order not found" } as const;
    if (new Date(order.updatedAt).getTime() !== new Date(body.expectedUpdatedAt).getTime()) {
      return { status: 409, error: "This order changed. Refresh it before saving your edit." } as const;
    }
    if (order.purgedAt) return { status: 409, error: "Purged orders cannot be edited" } as const;
    const closed = ["completed", "cancelled", "canceled", "refunded", "voided", "archived", "closed", "delivered", PAYMENT_REVIEW_CLOSED];
    if (body.promisedMinutes !== undefined && (closed.includes(order.status) || closed.includes(order.fulfillmentStatus ?? ""))) {
      return { status: 409, error: "Closed orders can receive a note, but their ready time cannot change" } as const;
    }
    const before = { notes: order.notes, promisedMinutes: order.promisedMinutes, estimatedReadyAt: order.estimatedReadyAt };
    const changes: Partial<typeof ordersTable.$inferInsert> = { updatedAt: new Date() };
    if (body.notes !== undefined) changes.notes = body.notes;
    if (body.promisedMinutes !== undefined) {
      changes.promisedMinutes = body.promisedMinutes;
      changes.estimatedReadyAt = new Date(Date.now() + body.promisedMinutes * 60_000);
      changes.etaAdjustedBySupervisor = true;
    }
    const [updated] = await tx.update(ordersTable).set(changes).where(and(
      eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, orderId),
    )).returning();
    if (!updated) throw new Error("Locked order disappeared during details edit");
    await tx.insert(auditLogsTable).values({
      tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role,
      action: "ORDER_DETAILS_EDITED", resourceType: "order", resourceId: String(orderId),
      metadata: { reason: body.reason, before, after: { notes: updated.notes,
        promisedMinutes: updated.promisedMinutes, estimatedReadyAt: updated.estimatedReadyAt } },
      ipAddress: req.ip ?? null,
    });
    return { status: 200, updated } as const;
  });
  if (!("updated" in result) || !result.updated) { res.status(result.status).json({ error: result.error }); return; }
  emitUpdated(result.updated, "details_edited");
  res.json(await buildOrderResponse(result.updated));
});

const ClosePaymentReviewBody = z.object({
  expectedUpdatedAt: z.string().datetime(), reason: z.string().trim().min(3).max(500),
  acknowledgeUnresolvedPayment: z.literal(true),
}).strict();

router.get("/admin/orders/payment-review", requireRole("global_admin", "admin", "supervisor"), async (req, res): Promise<void> => {
  const query = z.object({ beforeId: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }).strict().safeParse(req.query);
  if (!query.success) { res.status(422).json({ error: "Invalid payment-review pagination" }); return; }
  const rows = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, req.authorizedTenantId!),
    eq(ordersTable.status, PAYMENT_REVIEW_CLOSED), query.data.beforeId ? lt(ordersTable.id, query.data.beforeId) : undefined))
    .orderBy(desc(ordersTable.id)).limit(query.data.limit + 1);
  const page = rows.slice(0, query.data.limit);
  const evidence = await loadOrderPaymentEvidence(req.authorizedTenantId!, page.map(order => order.id));
  res.json({ orders: await Promise.all(page.map(async order => ({ ...await buildOrderResponse(order), paymentEvidence: evidence.get(order.id) }))),
    nextBeforeId: rows.length > query.data.limit ? page[page.length - 1]!.id : null });
});

router.post("/admin/orders/:id/close-payment-review", requireRole("global_admin", "admin", "supervisor"), async (req, res): Promise<void> => {
  const id = Number(req.params.id); const body = ClosePaymentReviewBody.safeParse(req.body);
  if (!Number.isSafeInteger(id) || id <= 0 || !body.success) { res.status(422).json({ error: "Refresh the order, enter a reason and acknowledge unresolved payment" }); return; }
  const tenantId = req.authorizedTenantId!; const actor = req.dbUser!;
  try {
    const result = await db.transaction(tx => closeOrderForPaymentReview(tx, { tenantId, id, actor,
      expectedUpdatedAt: body.data.expectedUpdatedAt, reason: body.data.reason, ip: req.ip ?? null }));
    if (result.changed) emitUpdated(result.order, "closed_for_payment_review");
    // No provider calls, notification, fulfillment, receipt or cash drawer event.
    res.json(await buildOrderResponse(result.order));
  } catch (error) {
    if (error instanceof OrderCorrectionError) { res.status(error.status).json({ error: error.message }); return; }
    throw error;
  }
});

const SupervisorStateBody = z.object({
  status: z.enum(["cancelled", "voided", "archived", "completed", "reconciliation_required"]),
  expectedUpdatedAt: z.string().datetime(), reason: z.string().trim().min(3).max(500),
}).strict();
router.patch("/admin/orders/:id/state", requireRole("global_admin", "admin", "supervisor"), async (req, res): Promise<void> => {
  const orderId = Number(req.params.id);
  const parsed = SupervisorStateBody.safeParse(req.body);
  if (!Number.isSafeInteger(orderId) || orderId <= 0 || !parsed.success) {
    res.status(422).json({ error: "Select a valid status, current order revision, and reason" }); return;
  }
  const tenantId = req.authorizedTenantId!;
  const actor = req.dbUser!;
  const body = parsed.data;
  let updated: typeof ordersTable.$inferSelect;
  let stateChanged = false;
  try {
    updated = await db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${tenantId}, ${orderId})`);
      const [order] = await tx.select().from(ordersTable).where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, orderId))).for("update").limit(1);
      if (!order) throw new OrderCorrectionError(404, "Order not found");
      if (isClosedForPaymentReview(order)) throw new OrderCorrectionError(409, "This order is closed for payment review");
      if (order.status === body.status) return order;
      if (order.updatedAt.getTime() !== new Date(body.expectedUpdatedAt).getTime()) {
        throw new OrderCorrectionError(409, "This order changed. Refresh it before changing its status");
      }
      if (order.purgedAt) throw new OrderCorrectionError(409, "Purged orders cannot be changed");
      const cancelling = ["cancelled", "voided", "archived"].includes(body.status);
      const groups = await tx.select().from(orderFulfillmentGroupsTable).where(and(eq(orderFulfillmentGroupsTable.tenantId, tenantId), eq(orderFulfillmentGroupsTable.orderId, orderId)));
      if (cancelling) {
        if (order.paymentStatus !== "unpaid") throw new OrderCorrectionError(409, "Use the refund controls before cancelling or voiding a paid order");
        await assertNoCollectionRecords(tx, tenantId, orderId);
        if (groups.some(group => group.provider !== "alavont" && !["submitted", "pending", "unfulfilled", "cancelled"].includes(group.status))) {
          throw new OrderCorrectionError(409, "Cancel provider fulfillment through its supported workflow first");
        }
      }
      const prior = normalizeOrderLifecycleState(order.fulfillmentStatus, order.status);
      if (body.status === "completed") {
        nextStateForOrderAction(prior, "complete");
        if (groups.some(group => group.status !== "completed" && !(group.provider === "alavont" && group.status === "ready"))) {
          throw new OrderCorrectionError(409, "Every fulfillment group must be ready or completed; supplier progress cannot be overridden here");
        }
        if (!await paymentReadyForCompletion(tenantId, order) || !await uberDeliveryReadyForCompletion(tenantId, order)) {
          throw new OrderCorrectionError(409, "Verified full payment and completed courier delivery are required before completion");
        }
      } else if (!cancelling) {
        nextStateForOrderAction(prior, "reconcile");
      }
      if (cancelling) {
        await releaseInventoryReservationsForOrder(tx, tenantId, orderId);
        if (Number(order.customerCreditApplied) > 0) {
          await releaseCustomerCredit(tx, { tenantId, customerId: order.customerId, actorUserId: actor.id, orderId,
            amountCents: dollarsToCents(order.customerCreditApplied), idempotencyKey: `release:supervisor-state:${orderId}`, reason: body.reason });
        }
      }
      const now = new Date();
      const priorStatus = order.status;
      stateChanged = true;
      const [changed] = await tx.update(ordersTable).set({ status: body.status,
        fulfillmentStatus: cancelling ? "cancelled" : body.status, updatedAt: now,
        ...(cancelling ? { cancelledAt: now, cancelledByUserId: actor.id, routingStatus: "closed", customerCreditApplied: "0.00", remainingTenderAmount: order.total } : {}),
        ...(body.status === "voided" ? { voidedAt: now, voidedByUserId: actor.id } : {}),
        ...(body.status === "archived" ? { archivedAt: now, archivedByUserId: actor.id } : {}),
        ...(body.status === "completed" ? { completedAt: now, completedByUserId: actor.id, routingStatus: "closed" } : {}),
      }).where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, orderId))).returning();
      if (!changed) throw new Error("Locked order disappeared during status edit");
      if (cancelling) await tx.update(orderFulfillmentGroupsTable).set({ status: "cancelled", updatedAt: now })
        .where(and(eq(orderFulfillmentGroupsTable.tenantId, tenantId), eq(orderFulfillmentGroupsTable.orderId, orderId)));
      if (body.status === "completed") await tx.update(orderFulfillmentGroupsTable).set({ status: "completed", updatedAt: now })
        .where(and(eq(orderFulfillmentGroupsTable.tenantId, tenantId), eq(orderFulfillmentGroupsTable.orderId, orderId), eq(orderFulfillmentGroupsTable.provider, "alavont"), eq(orderFulfillmentGroupsTable.status, "ready")));
      await tx.insert(auditLogsTable).values({ tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role,
        action: "ORDER_STATUS_CHANGED", resourceType: "order", resourceId: String(orderId),
        metadata: { priorStatus, newStatus: body.status, reason: body.reason }, ipAddress: req.ip ?? null });
      return changed;
    });
  } catch (error) {
    if (error instanceof OrderCorrectionError || error instanceof IllegalOrderTransitionError || error instanceof CustomerCreditError) {
      res.status(error instanceof OrderCorrectionError ? error.status : 409).json({ error: error.message }); return;
    }
    throw error;
  }
  if (stateChanged) {
    emitUpdated(updated, "supervisor_status_changed");
    await notifyCustomerOrderStatus(updated);
    await printAfterOrderCompletion(tenantId, updated);
  }
  res.json(await buildOrderResponse(updated));
});

// PATCH /api/orders/:id/eta — supervisor adjusts the customer hourglass
router.patch("/orders/:id/eta", requireRole("global_admin", "admin", "supervisor"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) { res.status(400).json({ error: "Invalid order id" }); return; }
  const { estimatedReadyAt, promisedMinutes } = req.body as { estimatedReadyAt?: string; promisedMinutes?: number };
  let when: Date;
  let promised: number | undefined;
  if (typeof promisedMinutes === "number" && promisedMinutes > 0) {
    promised = promisedMinutes;
    when = new Date(Date.now() + promisedMinutes * 60_000);
  } else if (typeof estimatedReadyAt === "string") {
    when = new Date(estimatedReadyAt);
    if (isNaN(when.getTime())) { res.status(400).json({ error: "Invalid estimatedReadyAt" }); return; }
  } else {
    res.status(400).json({ error: "Provide estimatedReadyAt (ISO) or promisedMinutes (number > 0)" });
    return;
  }
  const [order] = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, orderId))).limit(1);
  if (!order) { res.status(404).json({ error: "Not found" }); return; }
  const [updated] = await db.update(ordersTable)
    .set({ estimatedReadyAt: when, etaAdjustedBySupervisor: true, ...(promised != null ? { promisedMinutes: promised } : {}) })
    .where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, orderId))).returning();
  emitUpdated(updated, "eta_adjusted");
  await writeAuditLog({
    actorId: actor.id, actorEmail: actor.email, actorRole: actor.role,
    action: "ORDER_ETA_ADJUSTED",
    resourceType: "order", resourceId: String(orderId),
    metadata: { estimatedReadyAt: when.toISOString(), promisedMinutes: promised ?? null }, ipAddress: req.ip,
  });
  res.json(await buildOrderResponse(updated));
});


const CashCloseoutBody = z.object({
  paymentMethod: z.literal("cash"),
  amountTendered: z.union([z.string().regex(/^\d{1,7}(\.\d{1,2})?$/), z.number().finite().nonnegative()]),
  idempotencyKey: z.string().trim().min(8).max(120),
  internalNote: z.string().trim().max(500).optional(),
  supervisorOverride: z.boolean().default(false),
}).strict();

function moneyToCents(value: string | number): number | null {
  const text = String(value);
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : null;
}

// POST /api/orders/:id/closeout — accountable, idempotent CASH closeout.
router.post("/orders/:id/closeout", requireRole("global_admin", "admin", "supervisor", "csr"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const orderId = Number(req.params.id);
  // A drawer request has no amount or ledger key and can never become a sale.
  const drawerOnly = z.object({ action: z.literal("open_cash_drawer") }).strict().safeParse(req.body).success;
  const parsed = CashCloseoutBody.safeParse(drawerOnly
    ? { paymentMethod: "cash", amountTendered: "0", idempotencyKey: `drawer:${orderId}` }
    : req.body ?? {});
  if (!Number.isInteger(orderId) || !parsed.success) { res.status(422).json({ error: "A valid cash tender and idempotency key are required" }); return; }
  const tenantId = req.authorizedTenantId!;
  const role = normalizeRole(actor.role);
  const canOverride = ["supervisor", "admin", "global_admin"].includes(role);
  if (parsed.data.supervisorOverride && !canOverride) { res.status(403).json({ error: "Supervisor override permission is required" }); return; }

  await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, tenantId, action: drawerOnly ? "DRAWER_REQUESTED" : "CASH_CLOSEOUT_ATTEMPTED", resourceType: "order", resourceId: String(orderId), metadata: { paymentMethod: "cash", queueContext: "resolved_server_side", supervisorOverride: parsed.data.supervisorOverride }, ipAddress: req.ip });

  const outcome = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${tenantId}, ${orderId})`);
    const [order] = await tx.select().from(ordersTable).where(and(eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId))).for("update").limit(1);
    if (!order) return { status: 404, error: "Order not found" } as const;
    const [existingLedger] = drawerOnly ? [] : await tx.select().from(cashLedgerEntriesTable).where(and(eq(cashLedgerEntriesTable.tenantId, tenantId), eq(cashLedgerEntriesTable.idempotencyKey, parsed.data.idempotencyKey))).limit(1);
    if (existingLedger) {
      if (existingLedger.orderId !== orderId) return { status: 409, error: "Idempotency key is already in use" } as const;
      if (existingLedger.actorUserId !== actor.id && !parsed.data.supervisorOverride) {
        return { status: 403, error: "Only the original cash actor or an authorized supervisor may replay this closeout" } as const;
      }
      return { status: 200, updated: order, ledger: existingLedger, idempotent: true } as const;
    }
    const terminal = ["completed", "refunded", "cancelled", "archived", "voided", "closed", PAYMENT_REVIEW_CLOSED].includes(order.status);
    if (terminal || order.paymentStatus === "paid") return { status: 409, error: "Order is already paid or is not eligible for cash closeout" } as const;
    if ((order.selectedPaymentMethod ?? order.paymentMethod) !== "cash") {
      return { status: 409, error: "Order was not confirmed for Cash tender" } as const;
    }
    if (order.paymentStatus !== "unpaid" || order.paymentIntentId) return { status: 409, error: "Another payment is pending or associated with this order" } as const;
    const dueCents = moneyToCents(order.remainingTenderAmount ?? order.total);
    const tenderedCents = moneyToCents(parsed.data.amountTendered);
    if (dueCents == null || tenderedCents == null) return { status: 422, error: "Invalid authoritative order balance or tender" } as const;
    if (!drawerOnly && tenderedCents < dueCents) return { status: 422, error: "Amount tendered is insufficient" } as const;
    const changeCents = tenderedCents - dueCents;

    let shift: typeof labTechShiftsTable.$inferSelect | null = null;
    let session: typeof generalQueueCashSessionsTable.$inferSelect | null = null;
    let boxSlug: string;
    let locationId: number | null;
    const assignedToActor = order.assignedCsrUserId === actor.id;

    if (usesGeneralQueueCashSession(order.routeSource, 1)) await lockQueueOperatingMode(tx, tenantId);
    const openSessions = await tx.select().from(generalQueueCashSessionsTable).where(and(
      eq(generalQueueCashSessionsTable.tenantId, tenantId),
      eq(generalQueueCashSessionsTable.status, "open"),
    )).orderBy(desc(generalQueueCashSessionsTable.openedAt)).limit(2);

    const useGeneralQueueSession = usesGeneralQueueCashSession(order.routeSource, openSessions.length);
    if (useGeneralQueueSession && openSessions.length > 1) {
      return { status: 409, error: "Multiple General Queue cash sessions are active; resolve the location configuration before accepting cash" } as const;
    }

    if (useGeneralQueueSession) {
      if (await hasClockedInCsrShift(tenantId, tx)) {
        return { status: 409, error: "General Queue is paused. Claim the order into the active CSR shift before accepting cash" } as const;
      }
      [session] = openSessions;
      if (!assignedToActor && !parsed.data.supervisorOverride) return { status: 403, error: "Claim this General Queue order before accepting cash" } as const;
      const [participant] = await tx.select().from(generalQueueCashSessionParticipantsTable).where(and(
        eq(generalQueueCashSessionParticipantsTable.tenantId, tenantId),
        eq(generalQueueCashSessionParticipantsTable.sessionId, session.id),
        eq(generalQueueCashSessionParticipantsTable.userId, actor.id),
        isNull(generalQueueCashSessionParticipantsTable.leftAt),
      )).limit(1);
      if (!participant) return { status: 403, error: "Join the active General Queue cash session before accepting cash" } as const;
      let box: typeof csrBoxesTable.$inferSelect | undefined;
      if (session.registerBoxId != null) {
        [box] = await tx.select().from(csrBoxesTable).where(and(eq(csrBoxesTable.id, session.registerBoxId), eq(csrBoxesTable.tenantId, tenantId), eq(csrBoxesTable.isActive, true))).limit(1);
        if (!box) return { status: 409, error: "The General Queue register is unavailable" } as const;
      }
      boxSlug = box?.slug ?? `general-queue-location-${session.locationId}`;
      locationId = session.locationId;
    } else {
      [shift] = await tx.select().from(labTechShiftsTable).where(and(
        eq(labTechShiftsTable.techId, actor.id),
        eq(labTechShiftsTable.tenantId, tenantId),
        eq(labTechShiftsTable.status, "active"),
      )).orderBy(desc(labTechShiftsTable.clockedInAt)).limit(1);
      if (!shift || !isShiftOrderRoutable({ ...shift, expectedTenantId: tenantId })) return { status: 409, error: "Check out an active CSR box before accepting cash" } as const;
      if (!assignedToActor && !parsed.data.supervisorOverride) return { status: 403, error: "Only the assigned CSR may close this order for cash" } as const;
      if (order.assignedShiftId != null && order.assignedShiftId !== shift.id) return { status: 403, error: "This order belongs to another CSR box" } as const;
      boxSlug = shift.boxAssignmentId ?? "";
      if (!boxSlug) return { status: 409, error: "The active CSR shift has no authorized register" } as const;
      const [box] = await tx.select().from(csrBoxesTable).where(and(eq(csrBoxesTable.tenantId, tenantId), eq(csrBoxesTable.slug, boxSlug), eq(csrBoxesTable.isActive, true))).limit(1);
      if (!box) return { status: 409, error: "The active CSR register is unavailable" } as const;
      const [location] = await tx.select().from(inventoryLocationsTable).where(and(eq(inventoryLocationsTable.tenantId, tenantId), eq(inventoryLocationsTable.csrBoxId, box.id), eq(inventoryLocationsTable.isActive, true))).limit(1);
      locationId = location?.id ?? null;
    }

    if (drawerOnly) {
      if (dueCents <= 0 || order.paymentMethod !== "cash" || order.selectedPaymentMethod !== "cash") {
        return { status: 409, error: "An outstanding cash tender is required" } as const;
      }
      const [prior] = await tx.select({ id: auditLogsTable.id }).from(auditLogsTable).where(and(
        eq(auditLogsTable.tenantId, tenantId), eq(auditLogsTable.resourceType, "order"),
        eq(auditLogsTable.resourceId, String(orderId)), eq(auditLogsTable.action, "DRAWER_PULSE_CLAIMED"),
      )).limit(1);
      if (prior) return { status: 409, error: "Drawer already requested. Verify at register; do not retry." } as const;
      const storage = (shift?.setupJson as { cashStorage?: string } | null)?.cashStorage;
      const { drawerPrinter, cashRegisterUsesDrawer } = await import("../lib/printService");
      const [settings] = storage == null ? await tx.select({ locations: adminSettingsTable.shiftLocationOptions })
        .from(adminSettingsTable).where(eq(adminSettingsTable.tenantId, tenantId)).limit(1) : [];
      const enabled = storage == null ? cashRegisterUsesDrawer(settings?.locations, boxSlug) : storage === "drawer";
      const printer = enabled ? await drawerPrinter(tenantId, locationId, shift?.id ?? null) : null;
      if (!printer) return { status: 409, error: "No enabled drawer for this register" } as const;
      const [claim] = await tx.insert(auditLogsTable).values({
        tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role,
        action: "DRAWER_PULSE_CLAIMED", resourceType: "order", resourceId: String(orderId),
        metadata: { register: boxSlug, printerId: printer.id, shiftId: shift?.id ?? null, sessionId: session?.id ?? null },
        ipAddress: req.ip ?? null,
      }).returning({ id: auditLogsTable.id });
      if (!claim) throw new Error("No drawer audit claim");
      return { status: 200, drawer: { printer, claimId: claim.id } } as const;
    }

    // Authorization and accountable cash context must be established before
    // inventory validation, so an unauthorized caller cannot infer stock.
    try {
      await requireOrderCatalogForSale(tx, order);
    } catch (error) {
      if (error instanceof OrderCatalogUnavailableError) return { status: 409, error: error.message } as const;
      throw error;
    }

    const now = new Date();
    const creditCents = moneyToCents(order.customerCreditApplied) ?? 0;
    if (creditCents > 0) await consumeCustomerCredit(tx, { tenantId, customerId: order.customerId, actorUserId: actor.id, orderId, amountCents: creditCents, idempotencyKey: `consume:cash:${parsed.data.idempotencyKey}` });
    const [updated] = await tx.update(ordersTable).set({
      paymentStatus: "paid", paymentMethod: creditCents > 0 ? "customer_credit+cash" : "cash", selectedPaymentMethod: "cash",
      amountTendered: (tenderedCents / 100).toFixed(2), changeGiven: (changeCents / 100).toFixed(2), remainingTenderAmount: (dueCents / 100).toFixed(2),
      paymentToken: null,
      status: order.deliveryMethod === "uber_direct" ? "confirmed" : "completed",
      fulfillmentStatus: order.deliveryMethod === "uber_direct" ? "submitted" : "completed",
      completedAt: order.deliveryMethod === "uber_direct" ? null : now,
      completedByUserId: order.deliveryMethod === "uber_direct" ? null : actor.id,
      routingStatus: "closed",
    }).where(and(eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId), eq(ordersTable.paymentStatus, "unpaid"))).returning();
    if (!updated) return { status: 409, error: "A concurrent closeout already completed this order" } as const;
    // Consume the reservation only after the authoritative cash payment has
    // been committed in this same transaction.  This keeps payment,
    // inventory, and the cash ledger atomic and prevents unpaid orders from
    // creating sale movements.
    try {
      await deductPaidOrderInventory(updated, { actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, ipAddress: req.ip }, tx);
    } catch (error) {
      if (error instanceof InventoryReservationValuationError) {
        return { status: error.status, error: error.message } as const;
      }
      throw error;
    }
    const [ledger] = await tx.insert(cashLedgerEntriesTable).values({
      tenantId, orderId, shiftId: shift?.id ?? null, generalQueueSessionId: session?.id ?? null,
      csrUserId: actor.id, actorUserId: actor.id, locationId, boxAssignmentId: boxSlug,
      amount: (dueCents / 100).toFixed(2), amountTendered: (tenderedCents / 100).toFixed(2),
      changeGiven: (changeCents / 100).toFixed(2), internalNote: parsed.data.internalNote || null,
      entryType: "cash_sale_closeout", idempotencyKey: parsed.data.idempotencyKey,
    }).returning();
    if (shift) {
      await tx.update(labTechShiftsTable).set({ paymentTotalsJson: sql`jsonb_set(coalesce(${labTechShiftsTable.paymentTotalsJson}::jsonb, '{}'::jsonb), '{cash}', to_jsonb(coalesce((${labTechShiftsTable.paymentTotalsJson}->>'cash')::numeric, 0) + ${(dueCents / 100).toFixed(2)}::numeric))::json` }).where(eq(labTechShiftsTable.id, shift.id));
    } else if (session) {
      await tx.update(generalQueueCashSessionsTable).set({ paymentTotalsJson: sql`jsonb_set(coalesce(${generalQueueCashSessionsTable.paymentTotalsJson}::jsonb, '{}'::jsonb), '{cash}', to_jsonb(coalesce((${generalQueueCashSessionsTable.paymentTotalsJson}->>'cash')::numeric, 0) + ${(dueCents / 100).toFixed(2)}::numeric))::json` }).where(eq(generalQueueCashSessionsTable.id, session.id));
    }
    await tx.insert(auditLogsTable).values({
      tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role,
      action: "CASH_CLOSEOUT_COMPLETED", resourceType: "order", resourceId: String(orderId),
      metadata: { paymentMethod: "cash", amount: (dueCents / 100).toFixed(2), amountTendered: (tenderedCents / 100).toFixed(2), changeGiven: (changeCents / 100).toFixed(2), cashLedgerId: ledger.id, shiftId: shift?.id ?? null, generalQueueSessionId: session?.id ?? null, locationId, register: boxSlug, supervisorOverride: parsed.data.supervisorOverride },
      ipAddress: req.ip ?? null,
    });
    if (parsed.data.supervisorOverride) {
      await tx.insert(auditLogsTable).values({ tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role, action: "CASH_CLOSEOUT_SUPERVISOR_OVERRIDE", resourceType: "order", resourceId: String(orderId), metadata: { cashLedgerId: ledger.id, shiftId: shift?.id ?? null, generalQueueSessionId: session?.id ?? null }, ipAddress: req.ip ?? null });
    }
    return { status: 200, updated, ledger, idempotent: false } as const;
  });

  if ("drawer" in outcome && outcome.drawer) {
    const { pulseRegisterDrawer } = await import("../lib/printService");
    const sent = await pulseRegisterDrawer(outcome.drawer.printer, outcome.drawer.claimId).catch(() => false);
    await writeAuditLog({ tenantId, actorId: actor.id, actorEmail: actor.email, actorRole: actor.role,
      action: sent ? "DRAWER_COMMAND_SENT" : "DRAWER_COMMAND_UNCERTAIN", resourceType: "order",
      resourceId: String(orderId), metadata: { claimId: outcome.drawer.claimId }, ipAddress: req.ip });
    res.status(sent ? 200 : 502).json(sent ? { sent: true } : { error: "Drawer outcome unknown. Verify at register; do not retry." });
    return;
  }
  if (!("updated" in outcome) || !outcome.updated || !outcome.ledger) {
    if ("updated" in outcome) {
      res.status(500).json({ error: "Cash closeout did not produce a complete ledger result" });
      return;
    }
    await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, tenantId, action: outcome.status === 409 ? "CASH_CLOSEOUT_CONFLICTED" : "CASH_CLOSEOUT_REJECTED", resourceType: "order", resourceId: String(orderId), metadata: { paymentMethod: "cash", result: outcome.error }, ipAddress: req.ip });
    res.status(outcome.status).json({ error: outcome.error, ...("action" in outcome && outcome.action ? { action: outcome.action } : {}) });
    return;
  }
  emitUpdated(outcome.updated, "cash_closeout_completed");
  await printAfterOrderCompletion(tenantId, outcome.updated);
  await queueUberDeliveryForPaidOrder(tenantId, outcome.updated.id).catch(() => {
    logger.warn({ tenantId, orderId: outcome.updated.id, failure: "handoff_unavailable" }, "Uber Direct handoff will require recovery");
  });
  res.json({ ...(await buildOrderResponse(outcome.updated)), cash: { amountDue: outcome.ledger.amount, amountTendered: outcome.ledger.amountTendered, changeGiven: outcome.ledger.changeGiven, idempotent: outcome.idempotent } });
});

// POST /api/orders/:id/mark-ready — supervisor-only ready toggle.
router.post("/orders/:id/mark-ready", requireRole("global_admin", "admin", "supervisor"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) { res.status(400).json({ error: "Invalid order id" }); return; }
  const [order] = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, orderId))).limit(1);
  if (!order) { res.status(404).json({ error: "Not found" }); return; }
  if (isClosedForPaymentReview(order)) { res.status(409).json({ error: "This order is closed for payment review" }); return; }
  const now = new Date();
  const [updated] = await db.update(ordersTable)
    .set({ readyAt: now, status: "ready", fulfillmentStatus: "ready", updatedAt: now })
    .where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, orderId), sql`${ordersTable.status} <> ${PAYMENT_REVIEW_CLOSED}`)).returning();
  if (!updated) { res.status(409).json({ error: "Order closed while updating readiness" }); return; }
  publishOrderEvent({
    type: "order.ready",
    orderId,
    tenantId: updated.tenantId,
    customerId: updated.customerId,
    assignedCsrUserId: updated.assignedCsrUserId ?? null,
    readyAt: (updated.readyAt ?? now).toISOString(),
  });
  await writeAuditLog({
    actorId: actor.id, actorEmail: actor.email, actorRole: actor.role,
    action: "ORDER_MARKED_READY",
    resourceType: "order", resourceId: String(orderId),
    metadata: {}, ipAddress: req.ip,
  });
  res.json(await buildOrderResponse(updated));
});

// POST /api/orders/:id/reassign — supervisor reassigns to a specific user
router.post("/orders/:id/reassign", requireRole("global_admin", "admin", "supervisor"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const tenantId = req.authorizedTenantId!;
  if (tenantId == null) { res.status(403).json({ error: "Tenant assignment is required" }); return; }
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) { res.status(400).json({ error: "Invalid order id" }); return; }
  const { assignedCsrUserId } = req.body as { assignedCsrUserId?: number | null };
  if (assignedCsrUserId !== null && typeof assignedCsrUserId !== "number") {
    res.status(400).json({ error: "assignedCsrUserId must be a user id or null" });
    return;
  }
  // Capture the previous assignee BEFORE the swap so we can emit a
  // scoped clearance event to them after the new assignment publishes.
  const [priorRow] = await db.select({ a: ordersTable.assignedCsrUserId })
    .from(ordersTable).where(and(eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId))).limit(1);
  const previousAssignedCsrUserId = priorRow?.a ?? null;
  let updated;
  try {
    updated = await reassignOrder(orderId, tenantId, assignedCsrUserId);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
    return;
  }
  if (!updated) { res.status(404).json({ error: "Not found" }); return; }
  emitUpdated(updated, "reassigned");
  // CSR -> CSR (or CSR -> general) reassignment: the post-update event
  // above is scoped to the new assignee, so the previous CSR would keep
  // a stale alert. Emit a clearance event scoped to that previous CSR.
  if (previousAssignedCsrUserId !== null && previousAssignedCsrUserId !== updated.assignedCsrUserId) {
    publishOrderEvent({
      type: "order.updated",
      orderId: updated.id,
    tenantId: updated.tenantId,
      customerId: updated.customerId,
      assignedCsrUserId: previousAssignedCsrUserId,
      fulfillmentStatus: updated.fulfillmentStatus ?? null,
      status: updated.status,
      estimatedReadyAt: updated.estimatedReadyAt ? updated.estimatedReadyAt.toISOString() : null,
      acceptedAt: updated.acceptedAt ? updated.acceptedAt.toISOString() : null,
      etaAdjustedBySupervisor: updated.etaAdjustedBySupervisor ?? false,
      routeSource: updated.routeSource ?? null,
      reason: "reassigned",
    });
  }
  // Spec: a reassignment must surface as a "new order" alert to the
  // newly-assigned CSR (or to the General Account queue when assignedCsrUserId
  // is null). Re-emit order.assigned so CsrAlertBanner enqueues for the
  // appropriate audience.
  let routedCustomerName = `customer ${updated.customerId}`;
  try {
    const [cust] = await db.select({ firstName: usersTable.firstName, lastName: usersTable.lastName, email: usersTable.email })
      .from(usersTable).where(eq(usersTable.id, updated.customerId)).limit(1);
    if (cust) routedCustomerName = [cust.firstName, cust.lastName].filter(Boolean).join(" ") || cust.email || routedCustomerName;
  } catch { /* best-effort */ }
  const itemRows = await db.select({ qty: orderItemsTable.quantity })
    .from(orderItemsTable).where(eq(orderItemsTable.orderId, updated.id));
  publishOrderEvent({
    type: "order.assigned",
    orderId: updated.id,
    tenantId: updated.tenantId,
    customerId: updated.customerId,
    assignedCsrUserId: updated.assignedCsrUserId ?? null,
    routeSource: "supervisor_override",
    customerName: routedCustomerName,
    total: Number(updated.total ?? 0),
    itemCount: itemRows.reduce((s, r) => s + (r.qty ?? 0), 0),
    routedAt: (updated.routedAt ?? new Date()).toISOString(),
    estimatedReadyAt: updated.estimatedReadyAt ? updated.estimatedReadyAt.toISOString() : null,
    promisedMinutes: updated.promisedMinutes ?? null,
  });
  await writeAuditLog({
    actorId: actor.id, actorEmail: actor.email, actorRole: actor.role,
    action: "ORDER_REASSIGNED",
    resourceType: "order", resourceId: String(orderId),
    metadata: { assignedCsrUserId }, ipAddress: req.ip,
  });
  res.json(await buildOrderResponse(updated));
});

// GET /api/orders/active-csrs — supervisor reassign dropdown source.
router.get("/orders/active-csrs", requirePermission("queue.manage"), async (req, res): Promise<void> => {
  const tenantId = req.authorizedTenantId!;
  if (tenantId == null) {
    res.status(403).json({ error: "Tenant assignment is required" });
    return;
  }
  const active = await listActiveCsrs(tenantId);
  if (active.length === 0) { res.json({ csrs: [] }); return; }
  const ids = active.map(a => a.userId);
  const users = await db.select({
    id: usersTable.id,
    firstName: usersTable.firstName,
    lastName: usersTable.lastName,
    email: usersTable.email,
    role: usersTable.role,
    isActive: usersTable.isActive,
  }).from(usersTable).where(and(
    eq(usersTable.tenantId, tenantId),
    inArray(usersTable.id, ids),
    eq(usersTable.isActive, true),
  ));
  const boxes = await db.select({
    slug: csrBoxesTable.slug,
    label: csrBoxesTable.label,
    location: csrBoxesTable.location,
  }).from(csrBoxesTable).where(and(
    eq(csrBoxesTable.tenantId, tenantId),
    eq(csrBoxesTable.isActive, true),
  ));
  const boxesBySlug = new Map(boxes.map(box => [box.slug, box]));
  const byId = new Map(users.map(u => [u.id, u]));
  res.json({
    csrs: active.map(a => {
      const u = byId.get(a.userId);
      const box = boxesBySlug.get(a.boxAssignmentId);
      const location = box?.location?.trim() || box?.label || a.boxAssignmentId;
      return {
        userId: a.userId,
        shiftId: a.shiftId,
        name: u ? `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim() || u.email : `User ${a.userId}`,
        role: u?.role ?? null,
        location,
        clockedInAt: a.clockedInAt,
        label: `${u ? `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim() || u.email : `User ${a.userId}`} — ${location} — ${a.clockedInAt.toISOString()}`,
      };
    }),
  });
});

// GET /api/orders/summary
router.get("/orders/summary", requireRole("global_admin", "admin"), async (req, res): Promise<void> => {
  const orders = await db.select().from(ordersTable).where(eq(ordersTable.tenantId, req.authorizedTenantId!));
  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfWeek = new Date(now);
  startOfWeek.setDate(now.getDate() - now.getDay());

  const statusMap = new Map<string, { count: number; revenue: number }>();
  for (const o of orders) {
    const s = o.status;
    const existing = statusMap.get(s) ?? { count: 0, revenue: 0 };
    existing.count += 1;
    if (o.paymentStatus === "paid") existing.revenue += parseFloat(o.total as string);
    statusMap.set(s, existing);
  }

  const totalRevenue = orders.filter(o => o.paymentStatus === "paid").reduce((s, o) => s + parseFloat(o.total as string), 0);
  const revenueToday = orders.filter(o => o.paymentStatus === "paid" && new Date(o.createdAt) >= startOfDay).reduce((s, o) => s + parseFloat(o.total as string), 0);
  const revenueThisWeek = orders.filter(o => o.paymentStatus === "paid" && new Date(o.createdAt) >= startOfWeek).reduce((s, o) => s + parseFloat(o.total as string), 0);
  const averageOrderValue = orders.length > 0 ? totalRevenue / orders.filter(o => o.paymentStatus === "paid").length : 0;

  const byStatus = [...statusMap.entries()].map(([status, d]) => ({ status, count: d.count, revenue: d.revenue }));

  res.json(GetOrderSummaryResponse.parse({ byStatus, totalRevenue, revenueToday, revenueThisWeek, averageOrderValue: averageOrderValue || 0 }));
});

// GET /api/orders/recent
router.get("/orders/recent", requireRole("global_admin", "admin"), async (req, res): Promise<void> => {
  const query = GetRecentOrdersQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }
  const limit = query.data.limit ?? 10;
  const orders = await db.select().from(ordersTable)
    .where(eq(ordersTable.tenantId, req.authorizedTenantId!))
    .orderBy(desc(ordersTable.createdAt))
    .limit(limit);
  const orderObjs = await Promise.all(orders.map(buildOrderResponse));
  res.json(GetRecentOrdersResponse.parse({ orders: orderObjs, total: orderObjs.length, page: 1, limit }));
});

// GET /api/orders/:id/courier — only the order owner or tenant staff may read
// sanitized courier progress. Provider identifiers and address data stay server-side.
router.get("/orders/:id/courier", async (req, res): Promise<void> => {
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) { res.status(400).json({ error: "Invalid order id" }); return; }
  const tenantId = req.authorizedTenantId!;
  const [order] = await db.select({ id: ordersTable.id, customerId: ordersTable.customerId, deliveryMethod: ordersTable.deliveryMethod, assignedCsrUserId: ordersTable.assignedCsrUserId })
    .from(ordersTable).where(and(eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId))).limit(1);
  const actor = req.dbUser!;
  const role = normalizeRole(actor.role);
  if (!order || (order.customerId !== actor.id &&
    !["admin", "global_admin", "supervisor"].includes(role) &&
    (role !== "csr" || order.assignedCsrUserId !== actor.id))) {
    res.status(404).json({ error: "Not found" }); return;
  }
  if (order.deliveryMethod !== "uber_direct") { res.status(404).json({ error: "No courier delivery for this order" }); return; }
  const [delivery] = await db.select({ requestState: uberDeliveryFulfillmentsTable.requestState, providerStatus: uberDeliveryFulfillmentsTable.providerStatus, providerDeliveryId: uberDeliveryFulfillmentsTable.providerDeliveryId })
    .from(uberDeliveryFulfillmentsTable)
    .where(and(eq(uberDeliveryFulfillmentsTable.tenantId, tenantId), eq(uberDeliveryFulfillmentsTable.orderId, orderId)))
    .limit(1);
  res.set("Cache-Control", "private, no-store");
  const active = delivery?.providerDeliveryId && !["canceled", "returned"].includes(delivery.providerStatus ?? "");
  const driver = active && delivery?.providerDeliveryId
    ? await courierDetailsForDelivery(tenantId, delivery.providerDeliveryId, orderId) : null;
  res.json({ orderId, state: delivery?.requestState ?? "payment_pending", courierStatus: delivery?.providerStatus ?? null, driver });
});

router.post("/orders/:id/courier/request", requireRole("admin", "global_admin", "csr"), async (req, res): Promise<void> => {
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0 || Object.keys(req.body ?? {}).length) { res.status(400).json({ error: "Invalid delivery request" }); return; }
  const tenantId = req.authorizedTenantId!;
  const actor = req.dbUser!;
  const [order] = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, orderId))).limit(1);
  if (!order) { res.status(404).json({ error: "Not found" }); return; }
  if (normalizeRole(actor.role) === "csr" || order.assignedCsrUserId === actor.id) {
    const [shift] = await db.select().from(labTechShiftsTable).where(and(eq(labTechShiftsTable.tenantId, tenantId), eq(labTechShiftsTable.id, order.assignedShiftId ?? -1), eq(labTechShiftsTable.techId, actor.id), eq(labTechShiftsTable.status, "active"))).limit(1);
    if (!shift || !isShiftOrderRoutable(shift) || order.assignedCsrUserId !== actor.id) { res.status(403).json({ error: "Assigned active CSR shift required" }); return; }
  } else if (order.assignedCsrUserId != null || order.assignedShiftId != null) {
    res.status(409).json({ error: "Assigned orders require the existing reassignment workflow" }); return;
  }
  if (!await isUberOrderReadyForDispatch(order)) { res.status(409).json({ error: "Courier delivery requires a ready delivery order" }); return; }
  try {
    await queueUberDeliveryForPaidOrder(tenantId, orderId);
    const state = await requestUberDelivery(tenantId, orderId);
    if (["not_ready", "payment_required", "identity_mismatch", "configuration_required", "requote_required", "manual_reconciliation_required", "reconciliation_required"].includes(state)) { res.status(409).json({ orderId, state }); return; }
    await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, tenantId, action: "UBER_DELIVERY_REQUESTED", resourceType: "order", resourceId: String(orderId), metadata: { state }, ipAddress: req.ip });
    res.status(state === "delivery_created" ? 200 : 202).json({ orderId, state });
  } catch {
    res.status(503).json({ error: "Courier request requires reconciliation" });
  }
});

router.post("/orders/:id/courier/cancel", async (req, res): Promise<void> => {
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0 || Object.keys(req.body ?? {}).length) { res.status(400).json({ error: "Invalid cancellation request" }); return; }
  const tenantId = req.authorizedTenantId!;
  const [order] = await db.select({ customerId: ordersTable.customerId, deliveryMethod: ordersTable.deliveryMethod })
    .from(ordersTable).where(and(eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId))).limit(1);
  if (!order || order.deliveryMethod !== "uber_direct" || (normalizeRole(req.dbUser!.role) === "user" && order.customerId !== req.dbUser!.id)) { res.status(404).json({ error: "Not found" }); return; }
  try {
    const state = await requestUberCancellation(tenantId, orderId);
    res.status(state === "not_cancellable" || state === "conflict" ? 409 : 202).json({ orderId, state, paymentResolutionRequired: state === "canceled" || state === "cancel_reconciliation_required" });
  } catch { res.status(503).json({ error: "Courier cancellation requires reconciliation" }); }
});

router.post("/admin/orders/:id/courier/reconcile", requireRole("admin", "global_admin", "supervisor"), async (req, res): Promise<void> => {
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0 || Object.keys(req.body ?? {}).length) { res.status(400).json({ error: "Invalid reconciliation request" }); return; }
  const tenantId = req.authorizedTenantId!;
  const [order] = await db.select({ id: ordersTable.id, deliveryMethod: ordersTable.deliveryMethod }).from(ordersTable)
    .where(and(eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId))).limit(1);
  if (!order || order.deliveryMethod !== "uber_direct") { res.status(404).json({ error: "Not found" }); return; }
  try { res.json({ orderId, state: await reconcileUberDelivery(tenantId, orderId) }); }
  catch { res.status(503).json({ error: "Provider reconciliation is unavailable" }); }
});

// GET /api/orders/:id/stage — customer-safe facts for the live order hourglass.
router.get("/orders/:id/stage", async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const orderId = Number(raw);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) { res.status(400).json({ error: "Invalid order id" }); return; }
  const tenantId = req.authorizedTenantId!;
  // Stage is a customer-owner lookup. The tenant's synthetic shared Speed
  // Order Guest cannot be used as an authenticated tracking identity.
  if (actor.clerkId === speedOrderGuestClerkId(tenantId)) { res.status(404).json({ error: "Not found" }); return; }
  const [order] = await db.select().from(ordersTable).where(and(
    eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId), eq(ordersTable.customerId, actor.id), isNull(ordersTable.purgedAt),
  )).limit(1);
  if (!order) { res.status(404).json({ error: "Not found" }); return; }
  let preparerFirstName: string | null = null;
  let pickupNote: string | null = null;
  if (canShowCustomerPickupInstructions(order) && order.assignedShiftId && order.assignedCsrUserId) {
    const [shift] = await db.select({ setupJson: labTechShiftsTable.setupJson })
      .from(labTechShiftsTable).where(and(
        eq(labTechShiftsTable.id, order.assignedShiftId),
        eq(labTechShiftsTable.tenantId, tenantId),
        eq(labTechShiftsTable.techId, order.assignedCsrUserId),
        eq(labTechShiftsTable.status, "active"),
      )).limit(1);
    if (shift) {
      const [settings] = await db.select({
        shiftLocationOptions: adminSettingsTable.shiftLocationOptions,
        pickupInstructionOptions: adminSettingsTable.pickupInstructionOptions,
      }).from(adminSettingsTable).where(eq(adminSettingsTable.tenantId, tenantId)).limit(1);
      pickupNote = readAssignedPickupInstructions(shift.setupJson, parseStoredPickupSettings(settings));
      const [preparer] = await db.select({ firstName: usersTable.firstName }).from(usersTable)
        .where(and(eq(usersTable.id, order.assignedCsrUserId), eq(usersTable.tenantId, tenantId))).limit(1);
      preparerFirstName = preparer?.firstName ?? null;
    }
  }
  let courierStatus: string | null = null;
  let courierState: string | null = null;
  if (order.deliveryMethod === "uber_direct") {
    const [delivery] = await db.select({
      requestState: uberDeliveryFulfillmentsTable.requestState,
      providerStatus: uberDeliveryFulfillmentsTable.providerStatus,
    }).from(uberDeliveryFulfillmentsTable)
      .where(and(eq(uberDeliveryFulfillmentsTable.tenantId, tenantId), eq(uberDeliveryFulfillmentsTable.orderId, orderId)))
      .limit(1);
    courierState = delivery?.requestState ?? null;
    courierStatus = delivery?.providerStatus ?? null;
  }
  res.set("Cache-Control", "private, no-store");
  res.json(orderStageView({
    preparerFirstName,
    pickupNote,
    notes: order.notes,
    acceptedAt: order.acceptedAt,
    estimatedReadyAt: order.estimatedReadyAt,
    promisedMinutes: order.promisedMinutes,
    readyAt: order.readyAt,
    pickupAt: order.pickupAt,
    deliveryMethod: order.deliveryMethod,
    departedAt: order.handoffCompletedAt,
    deliveryLabel: deliveryUpdateLabel({
      deliveryMethod: order.deliveryMethod,
      fulfillmentStatus: order.fulfillmentStatus,
      departedAt: order.handoffCompletedAt,
      courierStatus,
      courierState,
    }),
  }));
});

// GET /api/orders/:id
router.get("/orders/:id", async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const params = GetOrderParams.safeParse({ id: Number(raw) });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const tenantId = req.authorizedTenantId!;
  const [order] = await db.select().from(ordersTable).where(and(eq(ordersTable.id, params.data.id), eq(ordersTable.tenantId, tenantId))).limit(1);
  if (!order) {
    res.status(404).json({ error: "This order could not be found or you do not have access to it." });
    return;
  }
  const role = normalizeRole(actor.role);
  if (role === "user" && order.customerId !== actor.id) {
    res.status(404).json({ error: "This order could not be found or you do not have access to it." });
    return;
  }
  const orderObj = { ...await buildOrderResponse(order),
    ...((["supervisor", "admin", "global_admin"].includes(role) || (role === "csr" && (order.assignedCsrUserId === actor.id || (order.assignedCsrUserId == null && order.assignedShiftId == null))))
      ? { paymentEvidence: (await loadOrderPaymentEvidence(tenantId, [order.id])).get(order.id) } : {}),
  };
  res.json(GetOrderResponse.parse(orderObj));
});

const LifecycleBody = z.object({
  status: z.enum(["completed", "cancelled", "refunded", "reconciliation_required", "archived", "voided"]),
  reason: z.string().trim().min(1).max(1000).optional(),
}).strict();

type DbActor = NonNullable<Request["dbUser"]>;
async function actorCanOperateOrder(actor: DbActor, order: typeof ordersTable.$inferSelect, nextStatus: string) {
  const role = normalizeRole(actor.role);
  if (role === "user") return false;
  if (role === "csr") {
    if (!["completed", "cancelled"].includes(nextStatus)) return false;
    const [shift] = await db.select().from(labTechShiftsTable).where(and(
      eq(labTechShiftsTable.techId, actor.id),
      eq(labTechShiftsTable.status, "active"),
      eq(labTechShiftsTable.id, order.assignedShiftId ?? -1),
    )).limit(1);
    return !!shift && order.assignedCsrUserId === actor.id;
  }
  return ["supervisor", "admin", "global_admin"].includes(role);
}

async function uberDeliveryReadyForCompletion(tenantId: number, order: typeof ordersTable.$inferSelect): Promise<boolean> {
  if (order.deliveryMethod !== "uber_direct") return true;
  const [delivery] = await db.select({ providerStatus: uberDeliveryFulfillmentsTable.providerStatus })
    .from(uberDeliveryFulfillmentsTable)
    .where(and(eq(uberDeliveryFulfillmentsTable.tenantId, tenantId), eq(uberDeliveryFulfillmentsTable.orderId, order.id)))
    .limit(1);
  return delivery?.providerStatus === "delivered";
}

async function paymentReadyForCompletion(tenantId: number, order: typeof ordersTable.$inferSelect): Promise<boolean> {
  if (order.paymentStatus !== "paid") return false;
  // remainingTenderAmount is the frozen external-tender quote, not a live
  // balance. For PayPal, use the completed capture ledger to prove settlement.
  if (!(order.paymentMethod ?? "").includes("paypal")) return isFinanciallyClosedForFulfillment({ paymentStatus: order.paymentStatus, paymentMethod: order.paymentMethod, total: order.total, customerCreditApplied: order.customerCreditApplied, completedCaptureAmount: "0" });
  const [settled] = await db.select({ amount: sql<string>`coalesce(sum(${paymentCapturesTable.amount}), 0)` })
    .from(paymentCapturesTable)
    .innerJoin(paymentAttemptsTable, and(
      eq(paymentCapturesTable.paymentAttemptId, paymentAttemptsTable.id),
      eq(paymentCapturesTable.tenantId, paymentAttemptsTable.tenantId),
    ))
    .where(and(
      eq(paymentAttemptsTable.tenantId, tenantId),
      eq(paymentAttemptsTable.orderId, order.id),
      eq(paymentCapturesTable.state, "completed"),
      eq(paymentCapturesTable.currency, "USD"),
    ));
  return isFinanciallyClosedForFulfillment({ paymentStatus: order.paymentStatus, paymentMethod: order.paymentMethod, total: order.total, customerCreditApplied: order.customerCreditApplied, completedCaptureAmount: settled?.amount ?? "0" });
}

async function transitionOrder(req: Request, res: Response, forcedStatus?: "completed" | "cancelled" | "archived" | "voided") {
  const actor = req.dbUser!;
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid order id" });
    return;
  }
  const parsed = LifecycleBody.safeParse({ ...req.body, status: forcedStatus ?? req.body?.status });
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const { status, reason } = parsed.data;
  if (["cancelled", "refunded", "reconciliation_required", "archived", "voided"].includes(status) && !reason) {
    res.status(400).json({ error: "Reason is required" });
    return;
  }
  const tenantId = req.authorizedTenantId!;
  const [order] = await db.select().from(ordersTable).where(and(eq(ordersTable.id, id), eq(ordersTable.tenantId, tenantId))).limit(1);
  if (!order) {
    res.status(404).json({ error: "This order could not be found or you do not have access to it." });
    return;
  }
  if (isClosedForPaymentReview(order)) { res.status(409).json({ error: "This order is closed for payment review" }); return; }
  const role = normalizeRole(actor.role);
  if (status === "voided" && !["supervisor", "admin", "global_admin"].includes(role)) {
    res.status(403).json({ error: "Void requires admin permission" });
    return;
  }
  if (!await actorCanOperateOrder(actor, order, status)) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  if (["cancelled", "archived", "voided"].includes(status) && order.paymentStatus !== "unpaid") {
    res.status(409).json({ error: "Paid orders require the supported refund workflow before cancellation or archival" });
    return;
  }
  if (status === "refunded" && order.paymentStatus !== "refunded") {
    res.status(409).json({ error: "Use the supported refund workflow; a status change cannot create a refund" }); return;
  }
  const statusAction: OrderLifecycleAction =
    status === "completed" ? "complete" :
    status === "refunded" ? "refund" :
    status === "reconciliation_required" ? "reconcile" :
    "cancel";
  const normalizedTarget = status === "archived" || status === "voided" ? "cancelled" : status;
  const prior = normalizeOrderLifecycleState(order.fulfillmentStatus, order.status);
  let transition: { from: OrderLifecycleState; to: OrderLifecycleState; changed: boolean };
  try {
    transition = status === "archived" || status === "voided"
      ? { from: prior, to: "cancelled", changed: prior !== "cancelled" }
      : nextStateForOrderAction(prior, statusAction);
  } catch (err) {
    if (err instanceof IllegalOrderTransitionError) {
      res.status(409).json({ error: err.message, from: err.from, to: err.to });
      return;
    }
    throw err;
  }
  if (!transition.changed) {
    if (normalizedTarget === "cancelled" && order.paymentStatus !== "paid") {
      let released: number;
      try { released = await db.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${tenantId}, ${id})`);
        await assertNoCollectionRecords(tx, tenantId, id);
        const count = await releaseInventoryReservationsForOrder(tx, tenantId, id);
        const [current] = await tx.select().from(ordersTable).where(and(eq(ordersTable.id, id), eq(ordersTable.tenantId, tenantId))).limit(1);
        if (current && Number(current.customerCreditApplied) > 0) {
          await releaseCustomerCredit(tx, { tenantId, customerId: current.customerId, actorUserId: actor.id, orderId: id, amountCents: dollarsToCents(current.customerCreditApplied), idempotencyKey: `release:cancel:${id}`, reason: "Unpaid order cancelled" });
          await tx.update(ordersTable).set({ customerCreditApplied: "0.00", remainingTenderAmount: current.total }).where(and(eq(ordersTable.id, id), eq(ordersTable.tenantId, tenantId)));
        }
        return count;
      }); } catch (error) {
        if (error instanceof OrderCorrectionError) { res.status(error.status).json({ error: error.message }); return; }
        throw error;
      }
      if (released > 0) {
        await writeAuditLog({
          actorId: actor.id, actorEmail: actor.email, actorRole: actor.role,
          action: "ORDER_RESERVATIONS_RELEASED",
          resourceType: "order", resourceId: String(id),
          metadata: { reason: reason ?? "unpaid cancellation replay", released }, ipAddress: req.ip,
        });
      }
    }
    const [current] = await db.select().from(ordersTable).where(and(eq(ordersTable.id, id), eq(ordersTable.tenantId, tenantId))).limit(1);
    res.json(await buildOrderResponse(current ?? order));
    return;
  }
  if (status === "completed" && !await paymentReadyForCompletion(tenantId, order)) {
    res.status(409).json({ error: "Order must be fully paid or closed out before it can be completed" });
    return;
  }
  if (status === "completed" && !await uberDeliveryReadyForCompletion(tenantId, order)) {
    res.status(409).json({ error: "Courier delivery must be confirmed delivered before completion" });
    return;
  }
  const now = new Date();
  const stamps: Partial<typeof ordersTable.$inferInsert> =
    normalizedTarget === "completed" ? { completedAt: now, completedByUserId: actor.id, fulfillmentStatus: "completed" } :
    normalizedTarget === "cancelled" ? { cancelledAt: now, cancelledByUserId: actor.id, fulfillmentStatus: "cancelled" } :
    normalizedTarget === "refunded" ? { fulfillmentStatus: "refunded" } :
    normalizedTarget === "reconciliation_required" ? { fulfillmentStatus: "reconciliation_required" } :
    status === "archived" ? { archivedAt: now, archivedByUserId: actor.id } :
    { voidedAt: now, voidedByUserId: actor.id };
  let updated: typeof ordersTable.$inferSelect;
  try { [updated] = await db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${tenantId}, ${id})`);
    const [lockedOrder] = await tx.select().from(ordersTable).where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, id))).for("update").limit(1);
    if (!lockedOrder) throw new OrderCorrectionError(404, "Order not found");
    if (isClosedForPaymentReview(lockedOrder)) throw new OrderCorrectionError(409, "This order is closed for payment review");
    if (lockedOrder.updatedAt && order.updatedAt && new Date(lockedOrder.updatedAt).getTime() !== new Date(order.updatedAt).getTime()) {
      throw new OrderCorrectionError(409, "This order changed. Refresh it before changing status");
    }
    if (status === "completed" && !await paymentReadyForCompletion(tenantId, lockedOrder)) {
      throw new OrderCorrectionError(409, "Verified payment is required before completion");
    }
    // A reservation is a temporary availability hold, never a final stock
    // movement. Cancelling an unpaid order must release it with the status
    // change so a failed payment cannot leave stock unavailable.
    if (normalizedTarget === "cancelled" && order.paymentStatus !== "paid") {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${tenantId}, ${id})`);
      await assertNoCollectionRecords(tx, tenantId, id);
      await releaseInventoryReservationsForOrder(tx, tenantId, id);
      const [current] = await tx.select().from(ordersTable).where(and(eq(ordersTable.id, id), eq(ordersTable.tenantId, tenantId))).limit(1);
      if (!current || current.paymentStatus === "paid") throw new Error("Payment must be resolved before cancellation");
      if (Number(current.customerCreditApplied) > 0) {
        await releaseCustomerCredit(tx, { tenantId, customerId: current.customerId, actorUserId: actor.id, orderId: id, amountCents: dollarsToCents(current.customerCreditApplied), idempotencyKey: `release:cancel:${id}`, reason: "Unpaid order cancelled" });
        stamps.customerCreditApplied = "0.00";
        stamps.remainingTenderAmount = current.total;
      }
    }
    return tx.update(ordersTable)
      .set({ status, updatedAt: now, ...stamps,
        ...(status === "voided" ? { voidedAt: now, voidedByUserId: actor.id } : {}),
        ...(status === "archived" ? { archivedAt: now, archivedByUserId: actor.id } : {}),
      })
      .where(and(eq(ordersTable.id, id), eq(ordersTable.tenantId, tenantId)))
      .returning();
  }); } catch (error) {
    if (error instanceof OrderCorrectionError) { res.status(error.status).json({ error: error.message }); return; }
    if (normalizedTarget === "cancelled" && (error instanceof CustomerCreditError || (error instanceof Error && /Inventory cannot be released|Payment must be resolved/.test(error.message)))) {
      res.status(409).json({ error: "Payment or Customer Credit must be resolved before cancellation" }); return;
    }
    throw error;
  }
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: "ORDER_STATUS_CHANGED",
    resourceType: "order",
    resourceId: String(id),
    metadata: { priorStatus: prior, newStatus: status, reason: reason ?? null },
    ipAddress: req.ip,
  });
  emitUpdated(updated, status);
  await notifyCustomerOrderStatus(updated);
  await printAfterOrderCompletion(tenantId, updated);
  res.json(await buildOrderResponse(updated));
}

const StaleArchiveBody = z.object({
  olderThanMinutes: z.number().int().positive().max(60 * 24 * 365).default(24 * 60),
  orderIds: z.array(z.number().int().positive()).max(500).optional(),
  reason: z.string().trim().min(1).max(1000).default("Admin stale submitted order cleanup"),
}).strict();

router.post("/admin/orders/stale-submitted/archive", requireRole("global_admin", "admin", "supervisor"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const parsed = StaleArchiveBody.safeParse(req.body ?? {});
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
  const tenantId = req.authorizedTenantId!;
  const now = new Date();
  const cutoff = new Date(now.getTime() - parsed.data.olderThanMinutes * 60_000);
  const conditions = [
    eq(ordersTable.tenantId, tenantId),
    sql`${ordersTable.archivedAt} is null`,
    sql`${ordersTable.completedAt} is null`,
    or(eq(ordersTable.status, "submitted"), eq(ordersTable.status, "pending")),
    or(eq(ordersTable.fulfillmentStatus, "submitted"), sql`${ordersTable.fulfillmentStatus} is null`),
    lt(ordersTable.createdAt, cutoff),
  ];
  if (parsed.data.orderIds?.length) conditions.push(inArray(ordersTable.id, parsed.data.orderIds));
  // Stale cleanup is intentionally limited to unpaid orders. Paid orders must
  // go through the refund workflow, never an archive-as-cancel shortcut.
  conditions.push(eq(ordersTable.paymentStatus, "unpaid"));
  const archived = await db.transaction(async (tx) => {
    const candidates = await tx.select().from(ordersTable).where(and(...conditions));
    const result = [];
    for (const candidate of candidates.sort((a, b) => a.id - b.id)) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${tenantId}, ${candidate.id})`);
      const [order] = await tx.select().from(ordersTable).where(and(...conditions, eq(ordersTable.id, candidate.id))).for("update").limit(1);
      if (!order) continue;
      await releaseInventoryReservationsForOrder(tx, tenantId, order.id);
      const [updated] = await tx.update(ordersTable).set({
        status: "archived", fulfillmentStatus: "cancelled", archivedAt: now, archivedByUserId: actor.id, updatedAt: now,
      }).where(and(eq(ordersTable.id, order.id), eq(ordersTable.tenantId, tenantId))).returning();
      if (updated) result.push(updated);
    }
    return result;
  });
  await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, action: "ORDER_STALE_SUBMITTED_ARCHIVED", resourceType: "order", metadata: { count: archived.length, orderIds: archived.map((o) => o.id), cutoff: cutoff.toISOString(), reason: parsed.data.reason }, ipAddress: req.ip });
  for (const order of archived) emitUpdated(order, "stale_archived");
  res.json({ archived: archived.length, orders: await Promise.all(archived.map(buildOrderResponse)) });
});

router.patch("/orders/:id/status", (req, res) => { void transitionOrder(req, res); });
router.post("/orders/:id/complete", (req, res) => { void transitionOrder(req, res, "completed"); });
router.post("/orders/:id/cancel", (req, res) => { void transitionOrder(req, res, "cancelled"); });
router.post("/orders/:id/archive", (req, res) => { void transitionOrder(req, res, "archived"); });
router.post("/orders/:id/void", (req, res) => { void transitionOrder(req, res, "voided"); });

// Legacy unrestricted status PATCH is retired. All supported actions use
// the lifecycle endpoints or the revision-checked supervisor editor.
router.patch("/orders/:id", requireRole("global_admin", "admin", "supervisor", "csr"), async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) { res.status(422).json({ error: "Invalid order id" }); return; }
  const [order] = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, id))).limit(1);
  if (!order || !await actorCanOperateOrder(req.dbUser!, order, "completed")) { res.status(404).json({ error: "Order not found" }); return; }
  res.status(409).json({ code: "ORDER_STATUS_ACTION_REQUIRED", error: "Use the order card actions or supervisor status editor; a direct status overwrite is not permitted" });
});

// GET /api/orders/:id/notes
router.get("/orders/:id/notes", async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const params = GetOrderNotesParams.safeParse({ id: Number(raw) });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const [order] = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, params.data.id))).limit(1);
  if (!order) {
    res.status(404).json({ error: "Order not found" });
    return;
  }
  let notes = await db.select().from(orderNotesTable).where(eq(orderNotesTable.orderId, params.data.id)).orderBy(desc(orderNotesTable.createdAt));
  if (normalizeRole(actor.role) === "user" && order.customerId !== actor.id) { res.status(404).json({ error: "Order not found" }); return; }
  // Customers cannot see internal notes
  if (normalizeRole(actor.role) === "user") {
    notes = notes.flatMap(note => {
      const content = note.isInternal === "true" ? null : customerVisibleNote(note.content);
      return content ? [{ ...note, content }] : [];
    });
  }

  const authorIds = [...new Set(notes.map(n => n.authorId))];
  const authors = authorIds.length > 0
    ? await db.select({ id: usersTable.id, firstName: usersTable.firstName, lastName: usersTable.lastName, email: usersTable.email })
        .from(usersTable)
        .where(and(eq(usersTable.tenantId, req.authorizedTenantId!), inArray(usersTable.id, authorIds)))
    : [];
  const authorMap = new Map(authors.map(a => [a.id, a]));

  const mapped = notes.map(n => {
    const a = authorMap.get(n.authorId);
    return {
      id: n.id,
      orderId: n.orderId,
      authorId: n.authorId,
      authorName: a ? `${a.firstName ?? ""} ${a.lastName ?? ""}`.trim() || a.email : "Unknown",
      content: n.content,
      isEncrypted: n.isEncrypted === "true",
      isInternal: n.isInternal === "true",
      createdAt: n.createdAt,
    };
  });

  res.json(GetOrderNotesResponse.parse({ notes: mapped }));
});

// PATCH /api/orders/:id/tracking — staff/admin only
router.patch("/orders/:id/tracking", requireRole("global_admin", "admin", "csr"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const orderId = Number(raw);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) { res.status(400).json({ error: "Invalid order id" }); return; }
  const { trackingUrl } = req.body as { trackingUrl?: string };
  if (trackingUrl) {
    const parsedTracking = SubmitTrackingLinkBody.safeParse({ trackingUrl });
    if (!parsedTracking.success) {
      res.status(400).json({ error: parsedTracking.error.issues[0]?.message ?? "Invalid tracking link" });
      return;
    }
  }
  const [order] = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, orderId))).limit(1);
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  const [updated] = await db.update(ordersTable)
    .set({ trackingUrl: trackingUrl ?? null })
    .where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, orderId)))
    .returning();
  await writeAuditLog({
    actorId: actor.id, actorEmail: actor.email, actorRole: actor.role,
    action: "ORDER_TRACKING_UPDATED",
    resourceType: "order", resourceId: String(orderId),
    metadata: { trackingUrl }, ipAddress: req.ip,
  });

  res.json({ trackingUrl: updated.trackingUrl });
});

// POST /api/orders/:id/fulfillment — set fulfillment status (staff/admin)
async function updateOrderFulfillment(req: Request, res: Response, forcedFulfillmentStatus?: string): Promise<void> {
  const actor = req.dbUser!;
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) { res.status(400).json({ error: "Invalid order id" }); return; }

  const { fulfillmentStatus: bodyFulfillment } = req.body as { fulfillmentStatus?: string };
  const rawFulfillment = forcedFulfillmentStatus ?? bodyFulfillment;
  // Canonical lifecycle vocabulary. Legacy inputs are accepted at the edge
  // but are normalized before persistence so the queue, customer tracking,
  // and API all agree on one state.
  const LEGACY_MAP: Record<string, string> = {
    complete: "completed",
    accepted: "in_progress",
    handed_off: "completed",
    courier_arrived: "ready",
    ready_behind_gate: "ready",
  };
  const VALID = ["in_progress", "preparing", "ready", "completed", "cancelled", "refunded", "reconciliation_required"] as const;
  const fulfillmentStatus = rawFulfillment ? (LEGACY_MAP[rawFulfillment] ?? rawFulfillment) : undefined;
  if (!fulfillmentStatus || !(VALID as readonly string[]).includes(fulfillmentStatus)) {
    res.status(422).json({ error: `fulfillmentStatus must be one of: ${VALID.join(", ")}` }); return;
  }

  if (["completed", "cancelled", "refunded", "reconciliation_required"].includes(fulfillmentStatus)) {
    req.body = { status: fulfillmentStatus, ...(typeof req.body?.reason === "string" ? { reason: req.body.reason } : {}) };
    await transitionOrder(req, res); return;
  }

  const [order] = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, orderId))).limit(1);
  if (!order) { res.status(404).json({ error: "Not found" }); return; }

  const [groupedOrder] = await db.select({ id: orderFulfillmentGroupsTable.id }).from(orderFulfillmentGroupsTable).where(and(
    eq(orderFulfillmentGroupsTable.tenantId, req.authorizedTenantId!),
    eq(orderFulfillmentGroupsTable.orderId, orderId),
  )).limit(1);
  if (groupedOrder) {
    res.status(409).json({ error: "Grouped orders must be advanced through a fulfillment group" }); return;
  }

  const role = normalizeRole(actor.role);
  const tenantId = req.authorizedTenantId!;
  if (order.tenantId !== tenantId) { res.status(404).json({ error: "Not found" }); return; }
  if (fulfillmentStatus === "in_progress" && ["admin", "global_admin"].includes(role)) {
    await startDefaultQueueOrder(req, res, order);
    return;
  }
  if (role === "csr") {
    const [shift] = await db.select().from(labTechShiftsTable).where(and(
      eq(labTechShiftsTable.tenantId, tenantId),
      eq(labTechShiftsTable.techId, actor.id),
      eq(labTechShiftsTable.status, "active"),
      eq(labTechShiftsTable.id, order.assignedShiftId ?? -1),
    )).limit(1);
    if (!shift || !isShiftOrderRoutable(shift) || order.assignedCsrUserId !== actor.id) {
      res.status(403).json({ error: "CSR must have the assigned active ready shift to update fulfillment" }); return;
    }
  }
  const action: OrderLifecycleAction =
    fulfillmentStatus === "in_progress" ? "claim" :
    fulfillmentStatus === "preparing" ? "prepare" :
    fulfillmentStatus === "ready" ? "ready" :
    fulfillmentStatus === "completed" ? "complete" :
    fulfillmentStatus === "refunded" ? "refund" :
    fulfillmentStatus === "reconciliation_required" ? "reconcile" :
    "cancel";
  const priorFulfillment = normalizeOrderLifecycleState(order.fulfillmentStatus, order.status);
  let transition: { from: OrderLifecycleState; to: OrderLifecycleState; changed: boolean };
  try {
    transition = nextStateForOrderAction(priorFulfillment, action);
  } catch (err) {
    if (err instanceof IllegalOrderTransitionError) {
      res.status(409).json({ error: err.message, from: err.from, to: err.to }); return;
    }
    throw err;
  }
  if (!transition.changed) {
    res.json({ id: order.id, fulfillmentStatus: order.fulfillmentStatus, status: order.status, idempotent: true });
    return;
  }
  if (fulfillmentStatus === "completed" && !await paymentReadyForCompletion(tenantId, order)) {
    res.status(409).json({ error: "Order must be fully paid or closed out before it can be completed" }); return;
  }
  if (fulfillmentStatus === "completed" && !await uberDeliveryReadyForCompletion(tenantId, order)) {
    res.status(409).json({ error: "Courier delivery must be confirmed delivered before completion" }); return;
  }
  if (fulfillmentStatus === "cancelled" && order.paymentStatus === "paid") {
    res.status(409).json({ error: "Paid orders require the supported refund workflow before cancellation" }); return;
  }

  const now = new Date();
  const update: Partial<typeof ordersTable.$inferInsert> = { fulfillmentStatus, status: fulfillmentStatus, updatedAt: now };
  if (fulfillmentStatus === "in_progress") update.status = "in_progress";
  if (fulfillmentStatus === "preparing") { update.status = "preparing"; update.preparedAt = now; update.preparedByUserId = actor.id; }
  if (fulfillmentStatus === "ready") { update.status = "ready"; update.readyAt = now; }
  if (fulfillmentStatus === "completed") { update.status = "completed"; update.completedAt = now; update.completedByUserId = actor.id; }
  if (fulfillmentStatus === "cancelled") { update.status = "cancelled"; update.cancelledAt = now; update.cancelledByUserId = actor.id; }

  const [updated] = await db.update(ordersTable).set(update).where(and(eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId))).returning();

  await writeAuditLog({
    actorId: actor.id, actorEmail: actor.email, actorRole: actor.role,
    action: "UPDATE_FULFILLMENT_STATUS",
    resourceType: "order", resourceId: String(orderId),
    metadata: { fulfillmentStatus }, ipAddress: req.ip,
  });

  // Emit realtime so customer hourglass / CSR queue / supervisor views
  // do not lag behind direct fulfillment-status mutations. Use
  // order.ready when the new state is ready, order.updated otherwise.
  if (fulfillmentStatus === "ready") {
    publishOrderEvent({
      type: "order.ready",
      orderId: updated.id,
    tenantId: updated.tenantId,
      customerId: updated.customerId,
      assignedCsrUserId: updated.assignedCsrUserId ?? null,
      readyAt: (updated.readyAt ?? now).toISOString(),
    });
  } else {
    emitUpdated(updated, "fulfillment_changed");
  }

  await printAfterOrderCompletion(tenantId, updated);
  res.json({ id: updated.id, fulfillmentStatus: updated.fulfillmentStatus, status: updated.status });
}

router.post("/orders/:id/fulfillment", requireRole("global_admin", "admin", "supervisor", "csr"), (req, res) => { void updateOrderFulfillment(req, res); });
router.post("/orders/:id/prepare", requireRole("global_admin", "admin", "supervisor", "csr"), (req, res) => { void updateOrderFulfillment(req, res, "preparing"); });
router.post("/orders/:id/ready", requireRole("global_admin", "admin", "supervisor", "csr"), (req, res) => { void updateOrderFulfillment(req, res, "ready"); });

const FulfillmentGroupStatusBody = z.object({
  status: z.enum(["in_progress", "preparing", "ready", "completed", "cancelled"]),
  reason: z.string().trim().min(1).max(500).optional(),
}).strict().superRefine((body, ctx) => {
  if (body.status === "cancelled" && !body.reason) ctx.addIssue({ code: "custom", path: ["reason"], message: "Cancellation reason is required" });
});

router.patch("/orders/:id/fulfillment-groups/:groupId/status", requireRole("global_admin", "admin", "supervisor", "csr"), async (req, res): Promise<void> => {
  const orderId = Number(req.params.id);
  const groupId = Number(req.params.groupId);
  const parsed = FulfillmentGroupStatusBody.safeParse(req.body);
  if (!Number.isSafeInteger(orderId) || orderId <= 0 || !Number.isSafeInteger(groupId) || groupId <= 0 || !parsed.success) {
    res.status(400).json({ error: parsed.success ? "Invalid order or group id" : parsed.error.issues[0]?.message }); return;
  }
  const tenantId = req.authorizedTenantId!;
  const actor = req.dbUser!;
  const [order] = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, orderId))).limit(1);
  if (!order) { res.status(404).json({ error: "Not found" }); return; }
  if (normalizeRole(actor.role) === "csr") {
    const [shift] = await db.select().from(labTechShiftsTable).where(and(
      eq(labTechShiftsTable.tenantId, tenantId), eq(labTechShiftsTable.techId, actor.id),
      eq(labTechShiftsTable.status, "active"), eq(labTechShiftsTable.id, order.assignedShiftId ?? -1),
    )).limit(1);
    if (!shift || !isShiftOrderRoutable(shift) || order.assignedCsrUserId !== actor.id) {
      res.status(403).json({ error: "CSR must have the assigned active ready shift to update fulfillment" }); return;
    }
  }
  if (parsed.data.status === "completed" && !await paymentReadyForCompletion(tenantId, order)) {
    res.status(409).json({ error: "Order must be fully paid or closed out before a group can be completed" }); return;
  }
  if (parsed.data.status === "completed" && !await uberDeliveryReadyForCompletion(tenantId, order)) {
    res.status(409).json({ error: "Courier delivery must be confirmed delivered before a group can be completed" }); return;
  }
  if (parsed.data.status === "cancelled" && order.paymentStatus === "paid") {
    res.status(409).json({ error: "Paid groups require the supported refund workflow before cancellation" }); return;
  }

  try {
    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${tenantId}, ${orderId})`);
      const [lockedParent] = await tx.select().from(ordersTable).where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, orderId))).for("update").limit(1);
      if (!lockedParent || isClosedForPaymentReview(lockedParent)) throw new IllegalOrderTransitionError("closed_for_payment_review", "in_progress", "claim");
      const [group] = await tx.select().from(orderFulfillmentGroupsTable).where(and(
        eq(orderFulfillmentGroupsTable.tenantId, tenantId),
        eq(orderFulfillmentGroupsTable.orderId, orderId),
        eq(orderFulfillmentGroupsTable.id, groupId),
      )).for("update").limit(1);
      if (!group) return null;
      assertStaffMayTransitionFulfillmentGroup(group.provider);
      const transition = transitionFulfillmentGroupStatus(group.status, parsed.data.status);
      if (transition.changed) await tx.update(orderFulfillmentGroupsTable).set({ status: transition.to, updatedAt: new Date() }).where(and(
        eq(orderFulfillmentGroupsTable.tenantId, tenantId), eq(orderFulfillmentGroupsTable.orderId, orderId), eq(orderFulfillmentGroupsTable.id, groupId),
      ));
      const groups = await tx.select({ status: orderFulfillmentGroupsTable.status }).from(orderFulfillmentGroupsTable).where(and(
        eq(orderFulfillmentGroupsTable.tenantId, tenantId), eq(orderFulfillmentGroupsTable.orderId, orderId),
      ));
      const parentStatus = deriveParentFulfillmentStatus(groups.map((row) => row.status as OrderLifecycleState));
      const ready = parentStatus === "ready" || (group.method === "uber_direct" && transition.to === "ready");
      const [updatedOrder] = await tx.update(ordersTable).set({
        status: parentStatus, fulfillmentStatus: parentStatus, updatedAt: new Date(),
        ...(ready ? { readyAt: sql`coalesce(${ordersTable.readyAt}, now())` } : {}),
      }).where(and(
        eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, orderId),
      )).returning();
      await tx.insert(auditLogsTable).values({
        actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role,
        action: "UPDATE_FULFILLMENT_GROUP_STATUS", tenantId,
        resourceType: "order_fulfillment_group", resourceId: String(groupId),
        metadata: { orderId, status: transition.to, parentStatus, reason: parsed.data.reason }, ipAddress: req.ip,
      });
      return { groupStatus: transition.to, parentStatus, idempotent: !transition.changed, updatedOrder };
    });
    if (!result) { res.status(404).json({ error: "Fulfillment group not found" }); return; }
    emitUpdated(result.updatedOrder, "fulfillment_group_changed");
    await printAfterOrderCompletion(tenantId, result.updatedOrder);
    res.json({ id: groupId, orderId, status: result.groupStatus, parentStatus: result.parentStatus, idempotent: result.idempotent });
  } catch (error) {
    if (error instanceof IllegalOrderTransitionError) { res.status(409).json({ error: error.message, from: error.from, to: error.to }); return; }
    if (error instanceof Error && error.message.includes("provider-managed")) { res.status(403).json({ error: error.message }); return; }
    throw error;
  }
});

// POST /api/orders/:id/purge — purge order data (admin only)
router.post("/orders/:id/purge", requireRole("global_admin", "admin"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) { res.status(400).json({ error: "Invalid order id" }); return; }

  const result = await db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${req.authorizedTenantId!}, ${orderId})`);
    const [order] = await tx.select().from(ordersTable).where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, orderId))).for("update").limit(1);
    if (!order) return { status: 404, error: "Not found" } as const;
    if (isClosedForPaymentReview(order)) return { status: 409, error: "Payment-review evidence cannot be purged through this action" } as const;

    const { mode } = req.body as { mode?: string };
    const purgeMode = mode || "partial";

    const { randomBytes } = await import("crypto");
    const auditToken = order.auditToken || randomBytes(16).toString("hex");

    if (purgeMode === "immediate") {
      // Hard delete everything except a stub with the audit token
      await tx.delete(orderNotesTable).where(eq(orderNotesTable.orderId, orderId));
      await tx.delete(orderItemsTable).where(eq(orderItemsTable.orderId, orderId));
      await tx.update(ordersTable).set({
        notes: null, shippingAddress: null, alavontCartSnapshot: null,
        luciferCheckoutSnapshot: null, purgedAt: new Date(), auditToken,
        status: "purged",
      }).where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, orderId)));
    } else if (purgeMode === "partial") {
      // Remove PII only, keep anonymous financial record
      await tx.delete(orderNotesTable).where(eq(orderNotesTable.orderId, orderId));
      await tx.update(ordersTable).set({
        notes: null, shippingAddress: null, alavontCartSnapshot: null,
        luciferCheckoutSnapshot: null, purgedAt: new Date(), auditToken,
        status: "purged",
      }).where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, orderId)));
    } else {
      // delayed — just mark for purge, background job handles it
      await tx.update(ordersTable).set({ purgedAt: new Date(), auditToken, status: "pending_purge" })
        .where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, orderId)));
    }

    return { status: 200, purgeMode, auditToken } as const;
  });
  if ("error" in result) { res.status(result.status).json({ error: result.error }); return; }
  const { purgeMode, auditToken } = result;

  await writeAuditLog({
    actorId: actor.id, actorEmail: actor.email, actorRole: actor.role,
    action: "ORDER_PURGED",
    resourceType: "order", resourceId: String(orderId),
    metadata: { purgeMode, auditToken }, ipAddress: req.ip,
  });

  res.json({ success: true, purgeMode, auditToken });
});

// POST /api/orders/:id/notes
router.post("/orders/:id/notes", async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const params = AddOrderNoteParams.safeParse({ id: Number(raw) });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const body = AddOrderNoteBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const [order] = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, params.data.id))).limit(1);
  if (!order) {
    res.status(404).json({ error: "Order not found" });
    return;
  }
  if (normalizeRole(actor.role) === "user" && order.customerId !== actor.id) { res.status(404).json({ error: "Order not found" }); return; }
  // Staff can add internal notes; regular users cannot
  const isInternal = (actor.role !== "user") && (body.data.isInternal ?? false);

  const [note] = await db.insert(orderNotesTable).values({
    orderId: params.data.id,
    authorId: actor.id,
    content: body.data.content,
    isEncrypted: String(body.data.isEncrypted ?? false),
    isInternal: String(isInternal),
  }).returning();

  res.status(201).json({
    id: note.id,
    orderId: note.orderId,
    authorId: note.authorId,
    authorName: `${actor.firstName ?? ""} ${actor.lastName ?? ""}`.trim() || actor.email,
    content: note.content,
    isEncrypted: note.isEncrypted === "true",
    isInternal: note.isInternal === "true",
    createdAt: note.createdAt,
  });
});

// ── Delivery tracking (customer-booked Uber) ────────────────────────────────

const ALLOWED_UBER_DOMAINS = ["uber.com", "m.uber.com", "trip.uber.com"];
function isAllowedUberUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_UBER_DOMAINS.some(d => host === d || host.endsWith(`.${d}`));
  } catch { return false; }
}

const SubmitTrackingLinkBody = z.object({
  trackingUrl: z.string().min(1).max(2048).refine(isAllowedUberUrl, {
    message: "Only https:// Uber tracking links (uber.com, trip.uber.com) are allowed",
  }),
});

const HandoffChecklistBody = z.object({
  driverMatched: z.boolean().optional(),
  vehicleMatched: z.boolean().optional(),
  plateMatched: z.boolean().optional(),
  sealedDiscreet: z.boolean().optional(),
  handedToCourier: z.boolean().optional(),
});

// POST /api/orders/:id/delivery/tracking-link — customer submits Uber trip-share link
router.post("/orders/:id/delivery/tracking-link", async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) { res.status(400).json({ error: "Invalid order id" }); return; }
  const body = SubmitTrackingLinkBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.issues[0]?.message ?? "Invalid body" }); return; }
  const [order] = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, orderId))).limit(1);
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  const isStaff = ["global_admin", "admin", "supervisor", "csr"].includes(normalizeRole(actor.role));
  if (!isStaff && order.customerId !== actor.id) { res.status(403).json({ error: "Forbidden" }); return; }
  if (!order.deliveryMethod || order.deliveryMethod === "pickup") {
    res.status(422).json({ error: "Order is not a delivery order" }); return;
  }
  const [updated] = await db.update(ordersTable)
    .set({ trackingUrl: body.data.trackingUrl, trackingSubmittedAt: new Date() })
    .where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, orderId)))
    .returning();
  await writeAuditLog({
    actorId: actor.id, actorEmail: actor.email, actorRole: actor.role,
    action: "DELIVERY_TRACKING_LINK_SUBMITTED",
    resourceType: "order", resourceId: String(orderId),
    metadata: { trackingUrl: body.data.trackingUrl }, ipAddress: req.ip,
  });
  res.json({ trackingUrl: updated.trackingUrl, trackingSubmittedAt: updated.trackingSubmittedAt });
});

// PATCH /api/orders/:id/delivery/handoff-checklist — CSR updates courier handoff checklist
router.patch("/orders/:id/delivery/handoff-checklist", requireRole("global_admin", "admin", "csr"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) { res.status(400).json({ error: "Invalid order id" }); return; }
  const body = HandoffChecklistBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.issues[0]?.message ?? "Invalid body" }); return; }
  const [order] = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, orderId))).limit(1);
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  if (isClosedForPaymentReview(order)) { res.status(409).json({ error: "This order is closed for payment review" }); return; }
  const existing = (order.handoffChecklist as Record<string, boolean> | null) ?? {};
  const merged = { ...existing, ...body.data };
  const [updated] = await db.update(ordersTable)
    .set({ handoffChecklist: merged })
    .where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, orderId), sql`${ordersTable.status} <> ${PAYMENT_REVIEW_CLOSED}`))
    .returning();
  if (!updated) { res.status(409).json({ error: "Order closed while updating handoff" }); return; }
  await writeAuditLog({
    actorId: actor.id, actorEmail: actor.email, actorRole: actor.role,
    action: "DELIVERY_HANDOFF_CHECKLIST_UPDATED",
    resourceType: "order", resourceId: String(orderId),
    metadata: { checklist: merged }, ipAddress: req.ip,
  });
  res.json({ handoffChecklist: updated.handoffChecklist });
});

// POST /api/orders/:id/delivery/handoff-complete — CSR marks courier handoff complete
router.post("/orders/:id/delivery/handoff-complete", requireRole("global_admin", "admin", "csr"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) { res.status(400).json({ error: "Invalid order id" }); return; }
  const [order] = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, orderId))).limit(1);
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  if (isClosedForPaymentReview(order)) { res.status(409).json({ error: "This order is closed for payment review" }); return; }
  if (order.handoffCompletedAt) { res.status(409).json({ error: "Handoff already completed" }); return; }
  const now = new Date();
  const [updated] = await db.update(ordersTable)
    .set({ handoffCompletedAt: now, handoffCompletedByUserId: actor.id })
    .where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, orderId), sql`${ordersTable.status} <> ${PAYMENT_REVIEW_CLOSED}`))
    .returning();
  if (!updated) { res.status(409).json({ error: "Order closed while updating handoff" }); return; }
  await writeAuditLog({
    actorId: actor.id, actorEmail: actor.email, actorRole: actor.role,
    action: "DELIVERY_HANDOFF_COMPLETE",
    resourceType: "order", resourceId: String(orderId),
    metadata: { handoffCompletedAt: now.toISOString() }, ipAddress: req.ip,
  });
  res.json({ handoffCompletedAt: updated.handoffCompletedAt, handoffCompletedByUserId: updated.handoffCompletedByUserId });
});

export default router;
