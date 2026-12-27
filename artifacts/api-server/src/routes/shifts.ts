import { lockQueueOperatingMode } from "../lib/queueOperatingMode";
import { snapshotCustomerPickupInstructions } from "../lib/customerPickupInstructions";
import { requireTenantContext } from "../lib/tenantContext";
import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { createHash, randomBytes } from "node:crypto";
import { eq, and, desc, asc, sql, inArray, notInArray } from "drizzle-orm";
import {
  db,
  labTechShiftsTable,
  shiftInventoryItemsTable,
  shiftInventoryOverrideCodesTable,
  inventoryTemplatesTable,
  catalogItemsTable,
  csrBoxesTable,
  inventoryLocationsTable,
  inventoryBalancesTable,
  inventoryReservationsTable,
  ordersTable,
  orderItemsTable,
  usersTable,
  adminSettingsTable,
  shiftRoutingConfigTable,
  printJobsTable,
  cashLedgerEntriesTable,
  generalQueueCashSessionsTable,
  shiftCloseoutPackagesTable,
  commissionSnapshotsTable,
  shiftEarningLinesTable,
  shiftCommissionOrderSnapshotsTable,
  shiftEarningAdjustmentApplicationsTable,
  contractorInventoryAdjustmentsTable,
  contractorInventoryAdjustmentApplicationsTable,
  shiftInventoryShortageLinesTable,
  auditLogsTable,
  shiftPrintAssignmentsTable,
  printPrintersTable,
} from "@workspace/db";
import { getAuth } from "@clerk/express";
import { requireAuth, loadDbUser, requireDbUser, requireRole, evaluateAccountApproval, writeAuditLog, normalizeRole } from "../lib/auth";
import { defaultHasPermission, requirePermission } from "../lib/roles";
import { ensureInventoryBalanceClassificationSchema, INVENTORY_KIND_SELLABLE, sellableBalanceWhere } from "../lib/inventoryHealth";
import { quantityText, quantityUnits } from "../lib/exactQuantity";
import { formatMoneyCents, moneyNumber, requiredMoneyCents, requiredNonNegativeMoneyCents, ShiftCloseoutConflictError, ShiftCloseoutSerializationError, withSerializableRetry } from "../lib/shiftCloseoutFinancials";
import { calculateShiftEarnings, shiftSaleGrossAmount, type ShiftEarningOrder } from "../lib/shiftEarnings";
import { applyAccountabilityOffsets, calculateShiftInventoryAccountability, inventoryExceptionMatches, isDeferrableInventoryBlocker, isUnavailableCountBlocker, CONTRACTOR_SHORTAGE_REMAINDER_POLICY, type ShiftInventoryAccountabilityInput } from "../lib/shiftInventoryAccountability";
import { InventoryMovementError, postInventoryMovement, transferInventory } from "../lib/inventoryMovementLedger";
import { loadLocationParBalances, loadShiftRestockPlan, type FinalizedDepositFigures } from "../lib/print/shiftDocuments";
import { locallyManagedSellableCatalogWhere } from "../lib/localInventoryEligibility";
import { shiftDeliveryMode, type ShiftDeliveryMode } from "../lib/shiftDeliveryMode";
import { shiftOpeningQuantity } from "../lib/shiftOpeningQuantity";
import { z } from "zod";

// Roles permitted to operate a shift. Legacy role names are normalized in
// Legacy CSR aliases normalize to csr; supervisor remains supervisor; customer aliases normalize to user.
const SHIFT_OPERATOR_ROLES = [
  "csr",
  "admin",
  "global_admin",
] as const;
const MAREK_DEBUG_EMAIL_PATTERN = /marek/i;

type PostgresErrorDetails = {
  message: string;
  sqlstate: string | null;
  postgresErrorCode: string | null;
  detail: string | null;
  hint: string | null;
  constraint: string | null;
  table: string | null;
  column: string | null;
  stack: string | null;
};

function requestCorrelationId(req: Request): string | null {
  const requestWithId = req as Request & { id?: unknown };
  if (typeof requestWithId.id === "string" || typeof requestWithId.id === "number") {
    return String(requestWithId.id);
  }
  return req.get("x-request-id") ?? req.get("x-correlation-id") ?? null;
}

function extractPostgresError(error: unknown): PostgresErrorDetails {
  const outer = error && typeof error === "object"
    ? error as Record<string, unknown>
    : {};
  const cause = outer.cause && typeof outer.cause === "object"
    ? outer.cause as Record<string, unknown>
    : {};

  const readString = (...keys: string[]): string | null => {
    for (const key of keys) {
      const value = cause[key] ?? outer[key];
      if (typeof value === "string") return value;
    }
    return null;
  };

  const sqlstate = readString("sqlState", "sqlstate", "code");
  return {
    message: readString("message") ?? (error instanceof Error ? error.message : "Unknown database error"),
    sqlstate,
    postgresErrorCode: readString("code", "sqlState", "sqlstate"),
    detail: readString("detail"),
    hint: readString("hint"),
    constraint: readString("constraint"),
    table: readString("table"),
    column: readString("column"),
    stack: readString("stack") ?? (error instanceof Error ? error.stack ?? null : null),
  };
}

function logAndSendShiftDatabaseError(
  req: Request,
  res: Response,
  error: unknown,
  context: Record<string, unknown>,
): void {
  const requestId = requestCorrelationId(req);
  const postgres = extractPostgresError(error);

  req.log?.error?.(
    {
      ...context,
      requestId,
      correlationId: requestId,
      postgres,
      err: error,
    },
    "Shift database query failed",
  );

  res.status(500).json({
    error: "Unable to complete the shift operation",
    message: "A database error occurred while processing the shift. Retry or contact support with the request ID.",
    requestId,
    correlationId: requestId,
  });
}

/**
 * Automatic shift documents (clock-in/out slips, deposit, shift reports).
 * Gated by the shift tenant's receipt auto-print switch and routed by
 * document type through the shift's location. Never blocks the shift.
 */
async function printShiftDocuments(
  args: { tenantId: number | null; shiftId: number; operatorUserId: number },
  event: { kind: "clock_in" } | { kind: "clock_out"; figures: import("../lib/print/shiftDocuments").ClockOutFigures } | { kind: "supervisor_checkout"; figures: import("../lib/print/shiftDocuments").FinalizedDepositFigures },
): Promise<void> {
  if (!args.tenantId) return;
  const tenantId = args.tenantId;
  try {
    const { getPrintControls } = await import("../lib/printControls");
    if (!(await getPrintControls(tenantId)).autoPrintReceipts) return;
    const shiftDocs = await import("../lib/print/shiftDocuments");
    const ctx = await shiftDocs.loadShiftDocumentContext(tenantId, args.shiftId);
    if (!ctx) return;
    const { getOperatorProfile, resolveReceiptPrinters } = await import("../lib/printRouter");
    // Existing receipt-printer resolution, used only for thermal slips when no route is configured.
    const legacyFallback = async () => (await resolveReceiptPrinters(
      await getOperatorProfile(tenantId, args.operatorUserId), { tenantId, shiftId: args.shiftId },
    )).primary;
    if (event.kind === "clock_in") await shiftDocs.printClockInDocuments(ctx, legacyFallback);
    else if (event.kind === "clock_out") await shiftDocs.printClockOutDocuments(ctx, event.figures, legacyFallback);
    else await shiftDocs.printFinalizedDepositSlip(ctx, event.figures, legacyFallback);
  } catch {
    // Printing must never block shift start/end.
  }
}

// Always-on structured log for every shift auth decision.
// Fires for ALL users so production logs capture the full picture.

function logCsrShiftAuth(
  req: Request,
  gate: "approval" | "role",
  result: "pass" | "deny",
  reason?: string,
): void {
  const user = req.dbUser;
  const auth = getAuth(req);
  const sessionClaims = (auth?.sessionClaims ?? {}) as Record<string, unknown>;
  const publicMetadata =
    (sessionClaims.publicMetadata as Record<string, unknown> | undefined) ??
    (sessionClaims.public_metadata as Record<string, unknown> | undefined) ??
    {};
  req.log?.info?.(
    {
      gate,
      result,
      reason: reason ?? null,
      userId: user?.id ?? null,
      dbRoleRaw: user?.role ?? null,
      dbRoleNormalized: user ? normalizeRole(user.role) : null,
      clerkRoleJwt: (publicMetadata.role as string | undefined) ?? null,
      clerkStatusJwt: (publicMetadata.status as string | undefined) ?? null,
      status: user?.status ?? null,
      isActive: user?.isActive ?? null,
      tenantId: user?.tenantId ?? null,
    },
    `shift_auth:${gate}:${result}`,
  );
}

const router: IRouter = Router();
const forbiddenInventoryBalanceMutationMessage = "inventory_balances mutation forbidden outside bootstrap-inventory, importer, and checkout deduction";
router.use(requireAuth, loadDbUser, requireDbUser, requireApprovedWithCsrDebug, requireTenantContext);
const inventoryOverrideCodeBody = z.object({ boxAssignmentId: z.enum(["sales-box-1", "sales-box-2"]) }).strict();
const inventoryOverrideCodeHash = (code: string) => createHash("sha256").update(code).digest("hex");
router.post("/shifts/inventory-override-codes", requireRole("supervisor", "admin", "global_admin"), async (req, res): Promise<void> => {
  const parsed = inventoryOverrideCodeBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Select CSR Sales Box 1 or 2" }); return; }
  const actor = req.dbUser!; const tenantId = req.authorizedTenantId!;
  const [box] = await db.select({ id: csrBoxesTable.id }).from(csrBoxesTable).where(and(eq(csrBoxesTable.tenantId, tenantId), eq(csrBoxesTable.slug, parsed.data.boxAssignmentId), eq(csrBoxesTable.isActive, true))).limit(1);
  if (!box) { res.status(422).json({ error: "That CSR box is not active" }); return; }
  const code = randomBytes(5).toString("hex").toUpperCase(); const expiresAt = new Date(Date.now() + 15 * 60_000);
  await db.insert(shiftInventoryOverrideCodesTable).values({ tenantId, boxAssignmentId: parsed.data.boxAssignmentId, codeHash: inventoryOverrideCodeHash(code), generatedByUserId: actor.id, expiresAt });
  await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, tenantId, action: "SHIFT_INVENTORY_OVERRIDE_CODE_GENERATED", resourceType: "shift_inventory_override_code", resourceId: parsed.data.boxAssignmentId, metadata: { expiresAt: expiresAt.toISOString() }, ipAddress: getClientIp(req) });
  res.status(201).json({ code, boxAssignmentId: parsed.data.boxAssignmentId, expiresAt: expiresAt.toISOString() });
});
const RoutingStrategyBody = z.object({
  routingStrategy: z.enum(["round_robin", "geo", "pickup_delivery", "manual", "default_queue"]),
  reason: z.string().trim().min(1).max(1000),
}).strict();

router.post("/shifts/approve-multiple-active", requireRole("supervisor", "admin", "global_admin"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const parsed = RoutingStrategyBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const tenantId = req.authorizedTenantId!;
  const [config] = await db.insert(shiftRoutingConfigTable).values({
    tenantId,
    allowMultipleActiveShifts: true,
    routingStrategy: parsed.data.routingStrategy,
    approvedByUserId: actor.id,
    approvedAt: new Date(),
    reason: parsed.data.reason,
  }).returning();
  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: "MULTI_CSR_SHIFT_APPROVED",
    resourceType: "shift_routing_config",
    resourceId: String(config.id),
    metadata: { tenantId, routingStrategy: parsed.data.routingStrategy, reason: parsed.data.reason },
    ipAddress: req.ip,
  });
  res.status(201).json({ config });
});

function buildCsrAuthDebug(req: Request, failedCondition: string | null = null) {
  const auth = getAuth(req);
  const sessionClaims = (auth.sessionClaims ?? {}) as Record<string, unknown>;
  const publicMetadata =
    (sessionClaims.publicMetadata as Record<string, unknown> | undefined) ??
    (sessionClaims.public_metadata as Record<string, unknown> | undefined) ??
    {};
  const user = req.dbUser;
  const assignedCompanyStoreLocation = {
    tenantId: user?.tenantId ?? null,
    companyId: user?.tenantId ?? null,
    storeId: null,
    locationId: null,
  };

  return {
    clerkUserId: auth.userId ?? user?.clerkId ?? null,
    email: user?.email ?? (sessionClaims.email as string | undefined) ?? (sessionClaims.primaryEmailAddress as string | undefined) ?? null,
    clerkRoleMetadata: publicMetadata.role ?? null,
    clerkStatusMetadata: publicMetadata.status ?? null,
    backendUserRecord: user
      ? {
          id: user.id,
          clerkId: user.clerkId,
          email: user.email,
          role: user.role,
          normalizedRole: normalizeRole(user.role),
          status: user.status,
          isActive: user.isActive,
          tenantId: user.tenantId,
        }
      : null,
    backendRole: user?.role ?? null,
    approvalStatus: user?.status ?? null,
    assignedCompanyStoreLocation,
    csrPermissionFlag: user ? normalizeRole(user.role) === "csr" || normalizeRole(user.role) === "admin" || normalizeRole(user.role) === "supervisor" || normalizeRole(user.role) === "global_admin" : false,
    failedCondition,
  };
}

function shouldLogMarekCsrDebug(req: Request): boolean {
  const user = req.dbUser;
  const auth = getAuth(req);
  const sessionClaims = (auth.sessionClaims ?? {}) as Record<string, unknown>;
  const publicMetadata =
    (sessionClaims.publicMetadata as Record<string, unknown> | undefined) ??
    (sessionClaims.public_metadata as Record<string, unknown> | undefined) ??
    {};
  return [
    user?.email,
    user?.firstName,
    user?.lastName,
    auth.userId,
    sessionClaims.email,
    sessionClaims.primaryEmailAddress,
    publicMetadata.role,
  ].some((value) => typeof value === "string" && MAREK_DEBUG_EMAIL_PATTERN.test(value));
}

function logMarekCsrAuthDebug(req: Request, failedCondition: string | null = null): void {
  if (!shouldLogMarekCsrDebug(req)) return;
  req.log?.info?.(buildCsrAuthDebug(req, failedCondition), "CSR auth debug for Marek sign-on");
}


function requireApprovedWithCsrDebug(req: Request, res: Response, next: NextFunction): void {
  const user = req.dbUser;
  const decision = evaluateAccountApproval(req, user);
  if (decision.allowed) {
    const reason = decision.reason === "configured_owner_provenance_exception" ? "configured_owner_provenance_exception" : "approved_user";
    logCsrShiftAuth(req, "approval", "pass", reason);
    logMarekCsrAuthDebug(req, null);
    next();
    return;
  }
  const failedCondition = decision.reason;
  logCsrShiftAuth(req, "approval", "deny", failedCondition);
  logMarekCsrAuthDebug(req, failedCondition);
  if (decision.reason === "missing_db_user") {
    res.status(401).json({ error: "Unauthorized", code: "AUTHENTICATION_REQUIRED" });
  } else if (decision.reason === "inactive") {
    res.status(403).json({ error: "Account deactivated", code: "ACCOUNT_DEACTIVATED", status: user?.status ?? "deactivated" });
  } else if (decision.reason === "rejected") {
    res.status(403).json({ error: "Account rejected", code: "ACCOUNT_REJECTED", status: user?.status });
  } else if (decision.reason === "pending") {
    res.status(403).json({ error: "Account pending approval", code: "ACCOUNT_PENDING_APPROVAL", status: user?.status ?? "pending" });
  } else {
    res.status(403).json({ error: "Account approval provenance required", code: "ACCOUNT_APPROVAL_PROVENANCE_REQUIRED", status: user?.status });
  }
}

function requireShiftOperatorRoleWithDebug(req: Request, res: Response, next: NextFunction): void {
  const user = req.dbUser;
  if (!user) {
    logCsrShiftAuth(req, "role", "deny", "missing_db_user");
    logMarekCsrAuthDebug(req, "missing_db_user");
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const actorRole = normalizeRole(user.role);
  const hasRole = (SHIFT_OPERATOR_ROLES as readonly string[]).includes(actorRole);

  logCsrShiftAuth(
    req,
    "role",
    hasRole ? "pass" : "deny",
    hasRole ? undefined : `role_not_allowed:raw=${String(user.role)},normalized=${actorRole}`,
  );
  logMarekCsrAuthDebug(req, hasRole ? null : `role_not_allowed:${String(user.role)}`);

  if (!hasRole) {
    res.status(403).json({
      error: "Forbidden: insufficient role",
      failedCondition: "csr_role_required",
      debug: { dbRoleRaw: user.role, dbRoleNormalized: actorRole },
    });
    return;
  }

  next();
}

function getClientIp(req: Request): string {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string") return forwarded.split(",")[0].trim();
  return req.socket.remoteAddress ?? "unknown";
}

// Hardcoded seed defaults used only if the csr_boxes table is empty.
const DEFAULT_CSR_BOXES = [
  { slug: "sales-box-1", label: "CSR Sales Box 1", displayOrder: 1 },
  { slug: "sales-box-2", label: "CSR Sales Box 2", displayOrder: 2 },
];

const DEFAULT_SHIFT_LOCATIONS = [
  { id: "sales-box-1", label: "CSR Sales Box 1", address: "", pickupInstructionId: "front-counter", deliveryOptionId: "pickup" },
  { id: "sales-box-2", label: "CSR Sales Box 2", address: "", pickupInstructionId: "front-counter", deliveryOptionId: "pickup" },
  { id: "storefront", label: "Storefront", address: "", pickupInstructionId: "front-counter", deliveryOptionId: "pickup" },
  { id: "backstock", label: "Backstock", address: "", pickupInstructionId: "courier-handoff", deliveryOptionId: "delivery" },
];

const DEFAULT_DELIVERY_OPTIONS = [
  { id: "pickup", label: "Customer Pickup", instructions: "Customer picks up the order at the selected location.", separatePaymentRequired: false },
  { id: "delivery", label: "Delivery", instructions: "Confirm delivery details with the customer before dispatch.", separatePaymentRequired: true },
];

const DEFAULT_PICKUP_INSTRUCTIONS = [
  { id: "front-counter", label: "Front Counter", instructions: "Please come to the front counter and show your order confirmation." },
  { id: "side-door", label: "Side Door", instructions: "Please wait by the side-door pickup area and have your order confirmation ready." },
  { id: "courier-handoff", label: "Courier Handoff", instructions: "Your order will be handed to the assigned courier at the pickup location." },
];

function parseSettingsArray<T>(raw: string | null | undefined, fallback: T[]): T[] {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as T[] : fallback;
  } catch {
    return fallback;
  }
}

function parsePrinterNetworkConfig(raw: string | null | undefined) {
  const empty = { onsiteMode: "auto", ssid: "", approvedSsids: [] as string[], passwordSet: false, raspberryPiBluetooth: true };
  if (!raw) return empty;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const primarySsid = typeof parsed.ssid === "string" ? parsed.ssid : "";
    const savedList: string[] = Array.isArray(parsed.approvedSsids)
      ? (parsed.approvedSsids as unknown[]).filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : [];
    const approvedSsids = primarySsid && !savedList.includes(primarySsid)
      ? [primarySsid, ...savedList]
      : savedList;
    return {
      onsiteMode: typeof parsed.onsiteMode === "string" ? parsed.onsiteMode : "auto",
      ssid: primarySsid,
      approvedSsids,
      passwordSet: typeof parsed.password === "string" && parsed.password.length > 0,
      raspberryPiBluetooth: parsed.raspberryPiBluetooth !== false,
    };
  } catch {
    return empty;
  }
}

async function getTenantCsrSettings(tenantId: number) {
  const [settings] = await db
    .select()
    .from(adminSettingsTable)
    .where(eq(adminSettingsTable.tenantId, tenantId))
    .limit(1);
  return {
    pickupInstructionOptions: parseSettingsArray(settings?.pickupInstructionOptions, DEFAULT_PICKUP_INSTRUCTIONS),
    shiftLocationOptions: parseSettingsArray(settings?.shiftLocationOptions, DEFAULT_SHIFT_LOCATIONS),
    deliveryOptions: parseSettingsArray(settings?.deliveryOptions, DEFAULT_DELIVERY_OPTIONS),
    printerNetworkConfig: parsePrinterNetworkConfig(settings?.printerNetworkConfig),
  };
}

let shiftSchemaEnsured = false;

async function ensureShiftSchema(tenantId: number): Promise<void> {
  if (shiftSchemaEnsured) return;
  const statements = [
    sql`ALTER TABLE "lab_tech_shifts" ADD COLUMN IF NOT EXISTS "box_assignment_id" text`,
    sql`ALTER TABLE "lab_tech_shifts" ADD COLUMN IF NOT EXISTS "setup_json" jsonb DEFAULT '{}'::jsonb`,
    sql`ALTER TABLE "lab_tech_shifts" ADD COLUMN IF NOT EXISTS "cash_bank_start" numeric(10, 2) DEFAULT 0`,
    sql`ALTER TABLE "lab_tech_shifts" ADD COLUMN IF NOT EXISTS "cash_bank_end" numeric(10, 2)`,
    sql`ALTER TABLE "lab_tech_shifts" ADD COLUMN IF NOT EXISTS "cash_bank_end_reported" numeric(10, 2)`,
    sql`ALTER TABLE "lab_tech_shifts" ADD COLUMN IF NOT EXISTS "tip_percent_selected" numeric(5, 2)`,
    sql`ALTER TABLE "lab_tech_shifts" ADD COLUMN IF NOT EXISTS "tip_amount" numeric(10, 2)`,
    sql`ALTER TABLE "lab_tech_shifts" ADD COLUMN IF NOT EXISTS "difference_amount" numeric(10, 2) DEFAULT 0`,
    sql`ALTER TABLE "lab_tech_shifts" ADD COLUMN IF NOT EXISTS "deposit_amount" numeric(10, 2)`,
    sql`ALTER TABLE "lab_tech_shifts" ADD COLUMN IF NOT EXISTS "supervisor_id" integer`,
    sql`ALTER TABLE "lab_tech_shifts" ADD COLUMN IF NOT EXISTS "supervisor_confirmed_at" timestamp with time zone`,
    sql`ALTER TABLE "lab_tech_shifts" ADD COLUMN IF NOT EXISTS "payment_totals_json" json`,
    sql`ALTER TABLE "lab_tech_shifts" ADD COLUMN IF NOT EXISTS "summary" json`,
    sql`ALTER TABLE "lab_tech_shifts" ADD COLUMN IF NOT EXISTS "created_at" timestamp with time zone DEFAULT now() NOT NULL`,
    sql`ALTER TABLE "lab_tech_shifts" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone DEFAULT now() NOT NULL`,
    sql`ALTER TABLE "inventory_templates" ADD COLUMN IF NOT EXISTS "catalog_item_id" integer`,
    sql`ALTER TABLE "inventory_templates" ADD COLUMN IF NOT EXISTS "alavont_id" text`,
    sql`ALTER TABLE "inventory_templates" ADD COLUMN IF NOT EXISTS "deduction_unit_output" text DEFAULT '#'`,
    sql`ALTER TABLE "inventory_templates" ADD COLUMN IF NOT EXISTS "deduction_quantity_per_sale" numeric(10, 3) DEFAULT 1`,
    sql`ALTER TABLE "inventory_templates" ADD COLUMN IF NOT EXISTS "menu_price" numeric(10, 2)`,
    sql`ALTER TABLE "inventory_templates" ADD COLUMN IF NOT EXISTS "payout_price" numeric(10, 2)`,
    sql`ALTER TABLE "inventory_templates" ADD COLUMN IF NOT EXISTS "current_stock" numeric(10, 3)`,
    sql`ALTER TABLE "inventory_templates" ADD COLUMN IF NOT EXISTS "par_level" numeric(10, 2) DEFAULT 0`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "stock_quantity" numeric(10, 2) DEFAULT 0`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "stock_unit" text DEFAULT '#'`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "par_level" numeric(10, 2) DEFAULT 0`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "media_gallery" jsonb DEFAULT '[]'::jsonb`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "internal_name" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "internal_description" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "internal_category" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "supplier_name" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "supplier_category" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "backend_inventory_notes" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "vendor_sku" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "source_inventory_id" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "cost_basis" numeric(10, 2)`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "inventory_tracking_data" jsonb DEFAULT '{}'::jsonb`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "compare_at_price" numeric(10, 2)`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "tags" text[] DEFAULT ARRAY[]::text[]`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "metadata" jsonb DEFAULT '{}'::jsonb`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "is_featured" boolean NOT NULL DEFAULT false`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "is_sale_featured" boolean NOT NULL DEFAULT false`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "regular_price" numeric(10, 2)`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "homie_price" numeric(10, 2)`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "alavont_id" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "alavont_name" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "alavont_description" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "alavont_category" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "alavont_image_url" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "alavont_in_stock" boolean NOT NULL DEFAULT true`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "alavont_is_upsell" boolean NOT NULL DEFAULT false`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "alavont_is_sample" boolean NOT NULL DEFAULT false`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "alavont_created_date" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "alavont_updated_date" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "alavont_created_by_id" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "alavont_created_by" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "lucifer_cruz_name" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "lucifer_cruz_image_url" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "lucifer_cruz_description" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "lucifer_cruz_category" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "display_name" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "display_description" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "display_category" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "display_image" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "merchant_brand_name" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "marketing_copy" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "customer_safe_name" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "customer_safe_description" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "upsell_copy" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "promo_badges" text[] DEFAULT ARRAY[]::text[]`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "external_menu_id" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "inventory_amount" numeric(10, 2)`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "unit_measurement" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "merchant_name" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "merchant_image" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "merchant_description" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "merchant_category" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "merchant_sku" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "merchant_brand" text NOT NULL DEFAULT 'alavont'`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "merchant_processing_mode" text DEFAULT 'mapped_lucifer'`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "merchant_product_source" text DEFAULT 'local_mapped'`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "is_woo_managed" boolean NOT NULL DEFAULT false`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "assigned_shift_id" integer`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "assigned_csr_user_id" integer`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "routed_to" text`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "routing_strategy" text`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "routing_status" text`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "routing_message" text`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "route_source" text`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "routed_at" timestamp with time zone`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "accepted_at" timestamp with time zone`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "promised_minutes" integer DEFAULT 30`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "estimated_ready_at" timestamp with time zone`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "ready_at" timestamp with time zone`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "eta_adjusted_by_supervisor" boolean NOT NULL DEFAULT false`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "fulfillment_status" text`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "archived_at" timestamptz`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "archived_by_user_id" integer REFERENCES "users"("id")`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "voided_at" timestamptz`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "voided_by_user_id" integer REFERENCES "users"("id")`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "cancelled_at" timestamptz`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "cancelled_by_user_id" integer REFERENCES "users"("id")`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "completed_at" timestamptz`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "completed_by_user_id" integer REFERENCES "users"("id")`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "order_type" text NOT NULL DEFAULT 'ONLINE'`,
    sql`ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "inventory_deductions" jsonb NOT NULL DEFAULT '[]'::jsonb`,
    sql`CREATE INDEX IF NOT EXISTS "orders_assigned_shift_idx" ON "orders" ("assigned_shift_id")`,
    sql`CREATE INDEX IF NOT EXISTS "orders_archived_at_idx" ON "orders" ("archived_at")`,
    sql`CREATE INDEX IF NOT EXISTS "orders_voided_at_idx" ON "orders" ("voided_at")`,
    sql`CREATE INDEX IF NOT EXISTS "orders_cancelled_at_idx" ON "orders" ("cancelled_at")`,
    sql`CREATE INDEX IF NOT EXISTS "orders_completed_at_idx" ON "orders" ("completed_at")`,
    sql`CREATE INDEX IF NOT EXISTS "orders_assigned_csr_idx" ON "orders" ("assigned_csr_user_id")`,
    sql`CREATE TABLE IF NOT EXISTS "shift_routing_config" (
      "id" serial PRIMARY KEY,
      "tenant_id" integer NOT NULL REFERENCES "tenants"("id"),
      "allow_multiple_active_shifts" boolean NOT NULL DEFAULT false,
      "routing_strategy" text NOT NULL DEFAULT 'round_robin',
      "approved_by_user_id" integer REFERENCES "users"("id"),
      "approved_at" timestamp with time zone,
      "reason" text DEFAULT 'default system fallback',
      "created_at" timestamp with time zone NOT NULL DEFAULT now(),
      "updated_at" timestamp with time zone NOT NULL DEFAULT now()
    )`,
    sql`ALTER TABLE "shift_routing_config" ADD COLUMN IF NOT EXISTS "allow_multiple_active_shifts" boolean NOT NULL DEFAULT false`,
    sql`ALTER TABLE "shift_routing_config" ADD COLUMN IF NOT EXISTS "routing_strategy" text NOT NULL DEFAULT 'round_robin'`,
    sql`ALTER TABLE "shift_routing_config" ADD COLUMN IF NOT EXISTS "approved_by_user_id" integer REFERENCES "users"("id")`,
    sql`ALTER TABLE "shift_routing_config" ADD COLUMN IF NOT EXISTS "approved_at" timestamp with time zone`,
    sql`ALTER TABLE "shift_routing_config" ADD COLUMN IF NOT EXISTS "reason" text DEFAULT 'default system fallback'`,
    sql`ALTER TABLE "shift_routing_config" ADD COLUMN IF NOT EXISTS "created_at" timestamp with time zone NOT NULL DEFAULT now()`,
    sql`ALTER TABLE "shift_routing_config" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone NOT NULL DEFAULT now()`,
    sql`CREATE INDEX IF NOT EXISTS "shift_routing_config_tenant_idx" ON "shift_routing_config" ("tenant_id")`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "is_local_alavont" boolean NOT NULL DEFAULT true`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "woo_product_id" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "woo_variation_id" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "receipt_name" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "label_name" text`,
    sql`ALTER TABLE "catalog_items" ADD COLUMN IF NOT EXISTS "lab_name" text`,
    sql`ALTER TABLE "shift_inventory_items" ADD COLUMN IF NOT EXISTS "template_item_id" integer`,
    sql`ALTER TABLE "shift_inventory_items" ADD COLUMN IF NOT EXISTS "section_name" text`,
    sql`ALTER TABLE "shift_inventory_items" ADD COLUMN IF NOT EXISTS "row_output" text DEFAULT 'item'`,
    sql`ALTER TABLE "shift_inventory_items" ADD COLUMN IF NOT EXISTS "unit_output" text DEFAULT '#'`,
    sql`ALTER TABLE "shift_inventory_items" ADD COLUMN IF NOT EXISTS "display_order" integer DEFAULT 0`,
    sql`ALTER TABLE "shift_inventory_items" ADD COLUMN IF NOT EXISTS "quantity_sold" numeric(10, 3) DEFAULT 0`,
    sql`ALTER TABLE "shift_inventory_items" ADD COLUMN IF NOT EXISTS "quantity_end" numeric(10, 3)`,
    sql`ALTER TABLE "shift_inventory_items" ADD COLUMN IF NOT EXISTS "quantity_end_actual" numeric(10, 3)`,
    sql`ALTER TABLE "shift_inventory_items" ADD COLUMN IF NOT EXISTS "discrepancy" numeric(10, 3)`,
    sql`ALTER TABLE "shift_inventory_items" ADD COLUMN IF NOT EXISTS "is_flagged" boolean DEFAULT false`,
    sql`ALTER TABLE "shift_inventory_items" ADD COLUMN IF NOT EXISTS "location_id" integer`,
    // csr_boxes — tenant-scoped physical/logical sales boxes
    sql`CREATE TABLE IF NOT EXISTS "csr_boxes" (
      "id" serial PRIMARY KEY,
      "tenant_id" integer NOT NULL,
      "slug" text NOT NULL,
      "label" text NOT NULL,
      "description" text,
      "location" text,
      "is_active" boolean NOT NULL DEFAULT true,
      "display_order" integer NOT NULL DEFAULT 0,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now()
    )`,
    // inventory_locations — physical/logical storage locations (CSR boxes, storefront, backstock)
    sql`CREATE TABLE IF NOT EXISTS "inventory_locations" (
      "id" serial PRIMARY KEY,
      "tenant_id" integer NOT NULL,
      "type" text NOT NULL,
      "csr_box_id" integer,
      "name" text NOT NULL,
      "is_active" boolean NOT NULL DEFAULT true,
      "display_order" integer NOT NULL DEFAULT 0,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now()
    )`,
    // inventory_balances — per-product, per-location quantity
    sql`CREATE TABLE IF NOT EXISTS "inventory_balances" (
      "id" serial PRIMARY KEY,
      "tenant_id" integer NOT NULL,
      "product_id" integer NOT NULL,
      "location_id" integer NOT NULL,
      "quantity_on_hand" numeric(10, 3) NOT NULL DEFAULT 0,
      "par_level" numeric(10, 2) NOT NULL DEFAULT 0,
      "updated_at" timestamptz NOT NULL DEFAULT now()
    )`,
    sql`ALTER TABLE "inventory_balances" ADD COLUMN IF NOT EXISTS "inventory_kind" text NOT NULL DEFAULT 'sellable_catalog'`,
    sql`ALTER TABLE "inventory_balances" ADD COLUMN IF NOT EXISTS "quarantine_status" text NOT NULL DEFAULT 'active'`,
    sql`ALTER TABLE "inventory_balances" ADD COLUMN IF NOT EXISTS "quarantine_reason" text`,
    sql`DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'inventory_balances_unique'
      ) THEN
        ALTER TABLE "inventory_balances"
          ADD CONSTRAINT "inventory_balances_unique"
          UNIQUE ("tenant_id", "product_id", "location_id");
      END IF;
    END $$`,
  ];
  for (const statement of statements) {
    await db.execute(statement);
  }
  await ensureInventoryBalanceClassificationSchema();
  // Seed default boxes if the table is empty for this tenant
  const houseTenantId = tenantId;
  const existing = await db
    .select({ id: csrBoxesTable.id })
    .from(csrBoxesTable)
    .where(eq(csrBoxesTable.tenantId, houseTenantId))
    .limit(1);
  if (existing.length === 0) {
    await db.insert(csrBoxesTable).values(
      DEFAULT_CSR_BOXES.map(b => ({
        tenantId: houseTenantId,
        slug: b.slug,
        label: b.label,
        displayOrder: b.displayOrder,
        isActive: true,
      }))
    );
  }
  shiftSchemaEnsured = true;
}

// ─── Helper: seed inventory_locations + backfill inventory_balances ───────────
// Idempotent. Creates 4 canonical locations for the house tenant if missing,
// then populates inventory_balances from inventory_templates (Alavont only).
async function ensureInventoryLocations(houseTenantId: number): Promise<void> {
  // Resolve box IDs
  const boxes = await db
    .select({ id: csrBoxesTable.id, slug: csrBoxesTable.slug })
    .from(csrBoxesTable)
    .where(eq(csrBoxesTable.tenantId, houseTenantId));
  const box1 = boxes.find(b => b.slug === "sales-box-1");
  const box2 = boxes.find(b => b.slug === "sales-box-2");

  const locationSeeds: { type: string; name: string; csrBoxId: number | null; displayOrder: number }[] = [
    { type: "backstock",  name: "Backstock",       csrBoxId: null,          displayOrder: 1 },
    { type: "storefront", name: "Storefront",      csrBoxId: null,          displayOrder: 2 },
    { type: "csr_box",   name: "CSR Sales Box 1", csrBoxId: box1?.id ?? null, displayOrder: 3 },
    { type: "csr_box",   name: "CSR Sales Box 2", csrBoxId: box2?.id ?? null, displayOrder: 4 },
  ];

  for (const seed of locationSeeds) {
    const existing = await db
      .select({ id: inventoryLocationsTable.id })
      .from(inventoryLocationsTable)
      .where(
        and(
          eq(inventoryLocationsTable.tenantId, houseTenantId),
          eq(inventoryLocationsTable.name, seed.name),
        )
      )
      .limit(1);
    if (existing.length === 0) {
      await db.insert(inventoryLocationsTable).values({
        tenantId: houseTenantId,
        type: seed.type,
        csrBoxId: seed.csrBoxId,
        name: seed.name,
        isActive: true,
        displayOrder: seed.displayOrder,
      });
    }
  }

  // inventory_balances backfill is intentionally disabled. Use bootstrap-inventory for structure-only rows.

}

// ─── Helper: load active boxes for a tenant ───────────────────────────────────
async function getActiveCsrBoxes(tenantId: number) {
  return db
    .select()
    .from(csrBoxesTable)
    .where(and(eq(csrBoxesTable.tenantId, tenantId), eq(csrBoxesTable.isActive, true)))
    .orderBy(asc(csrBoxesTable.displayOrder), asc(csrBoxesTable.label));
}

router.use(async (_req, res, next) => {
  try {
    await ensureShiftSchema(_req.authorizedTenantId!);
    next();
  } catch {
    res.status(500).json({ error: "Could not prepare shift schema" });
  }
});

async function ensureClockInInventoryTemplate(tenantId: number, includeUnavailable = false): Promise<typeof inventoryTemplatesTable.$inferSelect[]> {
  const allTemplateRows = await db
    .select()
    .from(inventoryTemplatesTable)
    .where(and(eq(inventoryTemplatesTable.tenantId, tenantId), eq(inventoryTemplatesTable.isActive, true)))
    .orderBy(asc(inventoryTemplatesTable.displayOrder));

  const catalogRows = await db
    .select()
    .from(catalogItemsTable)
    .where(locallyManagedSellableCatalogWhere(tenantId, { includeUnavailable }))
    .orderBy(asc(catalogItemsTable.alavontCategory), asc(catalogItemsTable.name));

  if (catalogRows.length === 0) return allTemplateRows.filter(row => row.rowType !== "item");

  const allowedCatalogIds = new Set(catalogRows.map(row => row.id));

  const existingTemplateRows = await db
    .select()
    .from(inventoryTemplatesTable)
    .where(eq(inventoryTemplatesTable.tenantId, tenantId));
  const existingCatalogIds = new Set(
    existingTemplateRows
      .map(r => r.catalogItemId)
      .filter((id): id is number => typeof id === "number")
  );

  const currentMaxOrder = existingTemplateRows.reduce((max, r) => Math.max(max, r.displayOrder ?? 0), 0);
  const toInsert = catalogRows
    .filter(item => !existingCatalogIds.has(item.id))
    .map((item, idx) => {
      const stockValue = item.inventoryAmount ?? item.stockQuantity ?? "0";
      const itemName = item.alavontName ?? item.displayName ?? item.name;
      return {
        tenantId,
        sectionName: item.alavontCategory ?? item.category ?? "Alavont",
        itemName,
        rowType: "item",
        unitType: item.stockUnit ?? item.unitMeasurement ?? "#",
        startingQuantityDefault: String(stockValue ?? "0"),
        currentStock: null,
        menuPrice: String(item.price ?? "0"),
        payoutPrice: String(item.price ?? "0"),
        displayOrder: currentMaxOrder + ((idx + 1) * 10),
        isActive: true,
        catalogItemId: item.id,
        alavontId: item.alavontId ?? item.externalMenuId ?? null,
        deductionQuantityPerSale: "1",
        parLevel: String(item.parLevel ?? "0"),
      };
    });

  if (toInsert.length > 0) {
    await db.insert(inventoryTemplatesTable).values(toInsert);
  }

  const updatedRows = await db
    .select()
    .from(inventoryTemplatesTable)
    .where(and(eq(inventoryTemplatesTable.tenantId, tenantId), eq(inventoryTemplatesTable.isActive, true)))
    .orderBy(asc(inventoryTemplatesTable.displayOrder));
  const filtered = updatedRows.filter(row => row.rowType !== "item"
    || (row.catalogItemId != null && allowedCatalogIds.has(row.catalogItemId)));

  // Deduplicate by catalogItemId — keep the lowest-displayOrder row per product.
  // This removes LC/customer-facing duplicate rows that reference the same catalog item.
  const seenCatalogIds = new Set<number>();
  const deduped: typeof filtered = [];
  for (const row of filtered) {
    if (row.catalogItemId == null) {
      deduped.push(row);
      continue;
    }
    if (!seenCatalogIds.has(row.catalogItemId)) {
      seenCatalogIds.add(row.catalogItemId);
      deduped.push(row);
    }
  }
  return deduped;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
// Tenant-scoped replacement for legacy computeShiftStats(shiftId) calls.

async function computeShiftStats(shiftId: number, tenantId: number | null, req?: Request, executor: Pick<typeof db, "select"> = db) {
  let shiftOrders: (typeof ordersTable.$inferSelect)[];
  try {
    shiftOrders = await executor
      .select()
      .from(ordersTable)
      .where(
        tenantId == null
          ? eq(ordersTable.assignedShiftId, shiftId)
          : and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.assignedShiftId, shiftId)),
      );
  } catch (error) {
    const postgres = extractPostgresError(error);
    req?.log?.error?.(
      {
        requestId: req ? requestCorrelationId(req) : null,
        shiftId,
        tenantId,
        flow: "shift_check_in_payload",
        service: "computeShiftStats",
        table: "orders",
        query: "orders_by_tenant_and_assigned_shift",
        postgres,
      },
      "Failed to load orders assigned to shift",
    );
    throw error;
  }
  const orderIds = shiftOrders.map(o => o.id);

  const lineItems: (typeof orderItemsTable.$inferSelect)[] = [];
  for (const orderId of orderIds) {
    const items = await executor
      .select()
      .from(orderItemsTable)
      .where(eq(orderItemsTable.orderId, orderId));
    lineItems.push(...items);
  }

  const itemMap: Record<number, { catalogItemId: number; name: string; qtySold: number; revenue: number }> = {};
  for (const item of lineItems) {
    if (!itemMap[item.catalogItemId]) {
      itemMap[item.catalogItemId] = {
        catalogItemId: item.catalogItemId,
        name: item.catalogItemName,
        qtySold: 0,
        revenue: 0,
      };
    }
    itemMap[item.catalogItemId].qtySold += item.quantity;
    itemMap[item.catalogItemId].revenue += moneyNumber(requiredMoneyCents(item.totalPrice, `orderItem.${item.id}.totalPrice`));
  }

  const customerMap: Record<number, { customerId: number; name: string; orderCount: number; total: number; paymentMethod: string }> = {};
  const paymentTotalsCents: Record<string, bigint> = {
    cash: 0n, card: 0n, paypal: 0n, paypal_card: 0n, customer_credit: 0n, split: 0n, comp: 0n, other: 0n,
  };

  for (const order of shiftOrders) {
    if (order.paymentStatus !== "paid") continue;
    const rawMethod = (order as typeof ordersTable.$inferSelect & { paymentMethod?: string }).paymentMethod ?? "cash";
    const method = rawMethod.toLowerCase().replace(/[\s-]+/g, "_");
    const orderTotal = requiredMoneyCents(order.total, `order.${order.id}.total`);
    if (method.includes("+")) {
      paymentTotalsCents.split += orderTotal;
    } else if (method in paymentTotalsCents) {
      paymentTotalsCents[method] += orderTotal;
    } else {
      paymentTotalsCents.other += orderTotal;
    }

    if (!customerMap[order.customerId]) {
      const [u] = await executor
        .select({ firstName: usersTable.firstName, lastName: usersTable.lastName })
        .from(usersTable)
        .where(eq(usersTable.id, order.customerId))
        .limit(1);
      customerMap[order.customerId] = {
        customerId: order.customerId,
        name: u ? `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim() : "Unknown",
        orderCount: 0,
        total: 0,
        paymentMethod: method,
      };
    }
    customerMap[order.customerId].orderCount++;
    customerMap[order.customerId].total += moneyNumber(orderTotal);
  }

  const paymentTotals = Object.fromEntries(
    Object.entries(paymentTotalsCents).map(([method, cents]) => [method, moneyNumber(cents)]),
  ) as Record<string, number>;
  const totalRevenue = moneyNumber(Object.values(paymentTotalsCents).reduce((total, cents) => total + cents, 0n));

  return {
    orderCount: shiftOrders.length,
    totalRevenue,
    cashSales: paymentTotals.cash,
    cardSales: paymentTotals.card,
    compSales: paymentTotals.comp,
    paymentTotals,
    byItem: Object.values(itemMap),
    byCustomer: Object.values(customerMap),
  };
}

async function loadShiftEarningOrders(executor: Pick<typeof db, "execute">, tenantId: number, shiftId: number): Promise<ShiftEarningOrder[]> {
  const result = await executor.execute(sql`
    SELECT o.id AS "orderId",o.route_source AS "routeSource",o.payment_status AS "paymentStatus",o.fulfillment_status AS "fulfillmentStatus",
      o.delivery_method AS "deliveryMethod",coalesce(o.delivery_fee,0)::text AS "deliveryFee",
      o.payment_method AS "paymentMethod",
      coalesce((o.tax_snapshot #> '{commission,employeeSale}') = 'true'::jsonb, buyer.is_current_employee, false) AS "employeeSale",
      udf.request_state AS "uberRequestState",udf.provider_delivery_id AS "uberProviderDeliveryId",udf.provider_status AS "uberProviderStatus",
      coalesce(o.checkout_conversion_snapshot#>>'{tip,amount}','0') AS "tipAmount",
      oi.id AS "orderItemId",oi.commission_eligibility_snapshot AS "eligibility",
      (${shiftSaleGrossAmount})::text AS "grossAmount",oi.commission_discount_amount::text AS "discountAmount",
      coalesce(sum(CASE WHEN rt.status='completed' THEN rl.unit_value ELSE 0 END),0)::text AS "refundedAmount"
    FROM orders o JOIN order_items oi ON oi.order_id=o.id
    LEFT JOIN users buyer ON buyer.id=o.customer_id AND (buyer.tenant_id=o.tenant_id OR buyer.tenant_id IS NULL)
    LEFT JOIN uber_delivery_fulfillments udf ON udf.tenant_id=o.tenant_id AND udf.order_id=o.id
    LEFT JOIN return_transactions rt ON rt.tenant_id=o.tenant_id AND rt.order_id=o.id
    LEFT JOIN return_lines rl ON rl.return_transaction_id=rt.id AND rl.order_item_id=oi.id
    WHERE o.tenant_id=${tenantId} AND o.assigned_shift_id=${shiftId}
    GROUP BY o.id,oi.id,buyer.is_current_employee,udf.request_state,udf.provider_delivery_id,udf.provider_status
    ORDER BY o.id,oi.id
  `);
  const rows = Array.isArray(result) ? result as Array<Record<string, unknown>> : ((result as { rows?: Array<Record<string, unknown>> }).rows ?? []);
  const byOrder = new Map<number, ShiftEarningOrder>();
  for (const row of rows) {
    const orderId = Number(row.orderId);
    let order = byOrder.get(orderId);
    if (!order) {
      order = { orderId, routeSource: row.routeSource == null ? null : String(row.routeSource), paymentStatus: String(row.paymentStatus), employeeSale: row.employeeSale === true, paymentMethod: row.paymentMethod == null ? null : String(row.paymentMethod), deliveryMethod: row.deliveryMethod == null ? null : String(row.deliveryMethod), fulfillmentStatus: row.fulfillmentStatus == null ? null : String(row.fulfillmentStatus), uberRequestState: row.uberRequestState == null ? null : String(row.uberRequestState), uberProviderDeliveryId: row.uberProviderDeliveryId == null ? null : String(row.uberProviderDeliveryId), uberProviderStatus: row.uberProviderStatus == null ? null : String(row.uberProviderStatus), deliveryFee: row.deliveryFee, tipAmount: row.tipAmount, lines: [] };
      byOrder.set(orderId, order);
    }
    order.lines.push({ orderItemId: Number(row.orderItemId), eligibility: String(row.eligibility) as ShiftEarningOrder["lines"][number]["eligibility"], grossAmount: row.grossAmount, discountAmount: row.discountAmount, refundedAmount: row.refundedAmount });
  }
  return [...byOrder.values()];
}

async function loadShiftInventoryAccountability(
  executor: Pick<typeof db, "execute">,
  tenantId: number,
  shiftId: number,
  clockedInAt: Date,
  clockedOutAt: Date,
): Promise<ReturnType<typeof calculateShiftInventoryAccountability>> {
  // The shift snapshot already includes its own opening reconciliation.
  const result = await executor.execute(sql`
    SELECT sii.id AS "shiftInventoryItemId",sii.catalog_item_id AS "catalogItemId",sii.location_id AS "locationId",
      sii.item_name AS "itemName",coalesce(ci.stock_unit,ci.unit_measurement,sii.unit_output,'each') AS "unitOfMeasure",
      sii.quantity_start::text AS "openingQuantity",coalesce(sii.quantity_sold,0)::text AS "recordedSalesQuantity",
      sii.quantity_end_actual::text AS "countedQuantity",ci.price::text AS "retailPrice",
      coalesce(sum(im.quantity_delta) FILTER (WHERE im.movement_type <> 'sale'),0)::text AS "nonSaleMovementDelta",
      coalesce(bool_or(im.source_type = 'catalogue_inventory_reconciliation' AND im.reason_code = 'variant_inventory_reconciliation'), false) AS "hasVariantReconciliation",
      sii.quantity_start + coalesce(sum(im.quantity_delta) FILTER (WHERE im.movement_type <> 'sale'),0)
        - coalesce(sii.quantity_sold,0) - sii.quantity_end_actual >
        least(coalesce(b.quantity_on_hand,0), CASE WHEN v.cost_status = 'known' THEN v.known_quantity END)
        AS "shortageExceedsLedgerBalance"
    FROM shift_inventory_items sii
    LEFT JOIN catalog_items ci ON ci.tenant_id=${tenantId} AND ci.id=sii.catalog_item_id
    LEFT JOIN inventory_movements im ON im.tenant_id=${tenantId} AND im.catalog_item_id=sii.catalog_item_id
      AND im.location_id=sii.location_id AND im.created_at >= ${clockedInAt} AND im.created_at <= ${clockedOutAt}
      AND im.source_type <> 'shift_inventory_shortage'
      AND NOT (im.source_type = 'shift_opening_count' AND im.source_id IS NOT DISTINCT FROM sii.shift_id::text)
    LEFT JOIN inventory_balances b ON b.tenant_id=${tenantId} AND b.product_id=sii.catalog_item_id AND b.location_id=sii.location_id
    LEFT JOIN inventory_valuation_states v ON v.tenant_id=${tenantId} AND v.catalog_item_id=sii.catalog_item_id
    WHERE sii.shift_id=${shiftId} AND sii.row_output='item'
    GROUP BY sii.id,ci.id,b.quantity_on_hand,v.cost_status,v.known_quantity
    ORDER BY sii.display_order,sii.id
  `);
  const records = Array.isArray(result)
    ? result as Array<Record<string, unknown>>
    : ((result as { rows?: Array<Record<string, unknown>> }).rows ?? []);
  return calculateShiftInventoryAccountability(records.map(row => ({
    shiftInventoryItemId: Number(row.shiftInventoryItemId),
    catalogItemId: row.catalogItemId == null ? null : Number(row.catalogItemId),
    locationId: row.locationId == null ? null : Number(row.locationId),
    itemName: String(row.itemName), unitOfMeasure: String(row.unitOfMeasure ?? "each"),
    openingQuantity: row.openingQuantity, recordedSalesQuantity: row.recordedSalesQuantity,
    nonSaleMovementDelta: row.nonSaleMovementDelta, hasVariantReconciliation: row.hasVariantReconciliation === true, countedQuantity: row.countedQuantity,
    retailPrice: row.retailPrice, shortageExceedsLedgerBalance: row.shortageExceedsLedgerBalance === true,
  } satisfies ShiftInventoryAccountabilityInput)));
}

async function computeShiftAccountableCash(shiftId: number, tenantId: number): Promise<number> {
  const [row] = await db.select({
    total: sql<string>`coalesce(sum(case
      when ${cashLedgerEntriesTable.entryType} in ('cash_refund', 'cash_removal') then -abs(${cashLedgerEntriesTable.amount})
      when ${cashLedgerEntriesTable.entryType} in ('cash_sale_closeout', 'cash_addition') then abs(${cashLedgerEntriesTable.amount})
      else ${cashLedgerEntriesTable.amount}
    end), 0)`,
  }).from(cashLedgerEntriesTable).where(and(
    eq(cashLedgerEntriesTable.tenantId, tenantId),
    eq(cashLedgerEntriesTable.shiftId, shiftId),
  ));
  return moneyNumber(requiredMoneyCents(row?.total ?? "0", "shift accountable cash"));
}

type EnrichedItem = {
  id: number;
  templateItemId: number | null;
  sectionName: string | null;
  rowType: string;
  unitType: string;
  displayOrder: number;
  catalogItemId: number | null;
  itemName: string;
  unitPrice: number;
  quantityStart: number;
  quantitySold: number;
  quantityEnd: number | null;        // computed (start - sold)
  quantityEndActual: number | null;  // physically counted at clock-out
  discrepancy: number | null;        // quantityEnd - quantityEndActual
  isFlagged: boolean;
};

function enrichInventoryWithSales(
  items: (typeof shiftInventoryItemsTable.$inferSelect)[],
  byItem: { catalogItemId: number; qtySold: number }[],
): EnrichedItem[] {
  return items.map(item => {
    const qStart = parseFloat(String(item.quantityStart ?? 0));
    const soldRecord = item.catalogItemId
      ? byItem.find(b => b.catalogItemId === item.catalogItemId)
      : null;
    const qSold = soldRecord?.qtySold ?? 0;
    const isCountable = item.rowType === "item" || item.rowType === "cash";
    const storedEnd = item.quantityEnd != null ? parseFloat(String(item.quantityEnd)) : null;
    const computedEnd = qStart - qSold;
    const qEnd = storedEnd ?? computedEnd;
    const qEndActual = item.quantityEndActual != null ? parseFloat(String(item.quantityEndActual)) : null;
    const discrepancy = qEndActual != null ? Math.max(0, qEnd - qEndActual) : null;
    const flagged = item.rowType === "item" && discrepancy != null && discrepancy > 0;

    return {
      id: item.id,
      templateItemId: item.templateItemId ?? null,
      sectionName: item.sectionName ?? null,
      rowType: item.rowType ?? "item",
      unitType: item.unitType ?? "#",
      displayOrder: item.displayOrder ?? 0,
      catalogItemId: item.catalogItemId ?? null,
      itemName: item.itemName,
      unitPrice: parseFloat(String(item.unitPrice ?? 0)),
      quantityStart: qStart,
      quantitySold: isCountable ? qSold : 0,
      quantityEnd: isCountable ? qEnd : null,
      quantityEndActual: isCountable ? qEndActual : null,
      discrepancy: isCountable ? discrepancy : null,
      isFlagged: flagged,
    };
  });
}

// ─── GET /api/shifts/inventory-template ───────────────────────────────────────
// Optional ?locationId=<inventory_locations.id> — when provided, returns
// quantity_on_hand from inventory_balances for that location instead of
// inventory_templates.current_stock (falls back if no balance row exists).
router.get(
  "/shifts/inventory-template",
  requireShiftOperatorRoleWithDebug,
  async (req, res): Promise<void> => {
    const tenantId = req.dbUser!.tenantId;
    if (tenantId == null) {
      res.status(403).json({ error: "Tenant assignment is required" });
      return;
    }
    const rows = await ensureClockInInventoryTemplate(tenantId, Boolean(req.query.box || req.query.locationId));
    const catalogIds = rows
      .map((row) => row.catalogItemId)
      .filter((id): id is number => typeof id === "number");
    const catalogPriceRows = catalogIds.length > 0
      ? await db
          .select({ id: catalogItemsTable.id, price: catalogItemsTable.price })
          .from(catalogItemsTable)
          .where(and(eq(catalogItemsTable.tenantId, tenantId), inArray(catalogItemsTable.id, catalogIds)))
      : [];
    const catalogPriceMap = new Map(
      catalogPriceRows.map((row) => [row.id, parseFloat(String(row.price ?? "0"))]),
    );

    const dbBoxes = await getActiveCsrBoxes(tenantId);

    await ensureInventoryLocations(tenantId);
    const boxLocations = await db
      .select({ id: inventoryLocationsTable.id, csrBoxId: inventoryLocationsTable.csrBoxId, name: inventoryLocationsTable.name, type: inventoryLocationsTable.type })
      .from(inventoryLocationsTable)
      .where(and(eq(inventoryLocationsTable.tenantId, tenantId), eq(inventoryLocationsTable.isActive, true)));
    const locationByBoxId = new Map(boxLocations.filter(row => row.csrBoxId != null).map(row => [row.csrBoxId as number, row.id]));

    const boxes = dbBoxes.length > 0
      ? dbBoxes.map((b) => ({
          id: b.slug,
          label: b.label,
          description: b.description,
          location: b.location,
          locationId: locationByBoxId.get(b.id) ?? null,
        }))
      : DEFAULT_CSR_BOXES.map((b) => ({
          id: b.slug,
          label: b.label,
          locationId: null,
        }));

    // The assigned box's live balances are the opening counts. An explicit
    // location id still wins for older callers.
    const requestedBox = typeof req.query.box === "string" ? req.query.box : "";
    const matchedBox = dbBoxes.find(box => box.slug === requestedBox) ?? null;
    const boxLocationId = matchedBox ? locationByBoxId.get(matchedBox.id) ?? null : null;
    const locationId = req.query.locationId ? parseInt(String(req.query.locationId), 10) : boxLocationId;
    const locationBalances = locationId && !isNaN(locationId)
      ? await loadLocationParBalances(db, tenantId, locationId)
      : [];
    const balanceMap = new Map(locationBalances.map(balance => [balance.productId, balance]));
    const locationRows = locationId || requestedBox
      ? rows.filter(row => row.rowType !== "item" || (row.catalogItemId !== null && balanceMap.has(row.catalogItemId)))
      : rows;

    // Load CSR settings (pickup instructions, shift locations, delivery options)
    const csrSettings = await getTenantCsrSettings(tenantId);


    res.json({
      boxes,
      reconciliationLocations: boxLocations.filter(location => location.type === "backstock" || location.type === "storefront")
        .map(({ id, name }) => ({ id, name })),
      ...csrSettings,
      template: locationRows.map(r => {
        const balance = r.catalogItemId != null ? balanceMap.get(r.catalogItemId) : undefined;
        const balanceQty = balance ? Number(balance.quantity) : undefined;
        const startingQty = shiftOpeningQuantity({
          liveOnHand: r.catalogItemId != null && locationId ? (balanceQty ?? 0) : balanceQty,
          templateDefault: parseFloat(String(r.startingQuantityDefault ?? 0)),
        });
        return {
          id: r.id,
          sectionName: r.sectionName,
          itemName: r.itemName,
          rowType: r.rowType,
          unitType: r.unitType,
          startingQuantityDefault: startingQty,
          parLevel: balance ? Number(balance.par) : null,
          catalogItemId: r.catalogItemId,
          alavontId: r.alavontId,
          displayOrder: r.displayOrder,
          menuPrice: r.menuPrice != null ? parseFloat(String(r.menuPrice)) : null,
          payoutPrice: r.catalogItemId != null && catalogPriceMap.has(r.catalogItemId)
            ? catalogPriceMap.get(r.catalogItemId)!
            : (r.payoutPrice != null ? parseFloat(String(r.payoutPrice)) : null),
        };
      }),
    });
  }
);


async function buildActiveShiftPayload(activeShift: typeof labTechShiftsTable.$inferSelect, req?: Request) {
  const snapshotItems = await db
    .select()
    .from(shiftInventoryItemsTable)
    .where(eq(shiftInventoryItemsTable.shiftId, activeShift.id))
    .orderBy(asc(shiftInventoryItemsTable.displayOrder));

  const stats = await computeShiftStats(activeShift.id, activeShift.tenantId ?? null, req);
  const inventory = enrichInventoryWithSales(snapshotItems, stats.byItem);
  const cashBankStart = parseFloat(String(activeShift.cashBankStart ?? 0));
  const csrDeliveryEarnings = parseFloat(String(activeShift.csrDeliveryEarnings ?? 0));
  const accountableCash = await computeShiftAccountableCash(activeShift.id, activeShift.tenantId);

  return {
    ...activeShift,
    cashBankStart,
    accountableCash,
    csrDeliveryEarnings,
    csrDeliveryOptIn: activeShift.csrDeliveryOptIn ?? false,
    deliveryMode: shiftDeliveryMode(activeShift),
    runningCashBank: cashBankStart + accountableCash,
    inventory,
    stats,
  };
}

// ─── GET /api/shifts/active-csr-status ─────────────────────────────────────
// Returns whether any CSR is currently active and has opted into personal delivery.
// Used by customer checkout to show/hide the CSR delivery option.
router.get(
  "/shifts/active-csr-status",
  requireAuth, loadDbUser, requireDbUser,
  async (req, res): Promise<void> => {
    const [activeShift] = await db
      .select({
        csrDeliveryOptIn: labTechShiftsTable.csrDeliveryOptIn,
        setupJson: labTechShiftsTable.setupJson,
      })
      .from(labTechShiftsTable)
      .where(and(eq(labTechShiftsTable.tenantId, req.authorizedTenantId!), eq(labTechShiftsTable.status, "active")))
      .orderBy(desc(labTechShiftsTable.clockedInAt))
      .limit(1);

    // Checkout needs availability/mode, not the operator's pickup directions.
    // Actual directions are disclosed only after order ownership and assignment.
    res.set("Cache-Control", "private, no-store");
    if (!activeShift) {
      res.json({ hasActiveShift: false, csrDeliveryAvailable: false, deliveryMode: null });
      return;
    }

    const deliveryMode = shiftDeliveryMode(activeShift);
    res.json({
      hasActiveShift: true,
      csrDeliveryAvailable: deliveryMode === "personal",
      deliveryMode,
    });
  }
);

// The specialist chooses personal delivery or Uber for the whole shift.
// Customers only choose pickup or delivery.
router.post(
  "/shifts/active-delivery-mode",
  requireShiftOperatorRoleWithDebug,
  async (req, res): Promise<void> => {
    const tech = req.dbUser!;
    const tenantId = tech.tenantId;
    const deliveryMode = req.body?.deliveryMode;
    if (tenantId == null) { res.status(403).json({ error: "Tenant assignment is required" }); return; }
    if (deliveryMode !== "personal" && deliveryMode !== "uber") {
      res.status(422).json({ error: "Choose personal delivery or Uber delivery for this shift" });
      return;
    }
    const [active] = await db.select().from(labTechShiftsTable).where(and(
      eq(labTechShiftsTable.techId, tech.id),
      eq(labTechShiftsTable.tenantId, tenantId),
      eq(labTechShiftsTable.status, "active"),
    )).limit(1);
    if (!active) { res.status(409).json({ error: "Clock in before choosing a delivery style" }); return; }
    const setup = active.setupJson && typeof active.setupJson === "object" ? active.setupJson as Record<string, unknown> : {};
    const [updated] = await db.update(labTechShiftsTable).set({
      csrDeliveryOptIn: deliveryMode === "personal",
      setupJson: { ...setup, deliveryMode, csrDeliveryOptIn: deliveryMode === "personal" },
    }).where(and(eq(labTechShiftsTable.id, active.id), eq(labTechShiftsTable.tenantId, tenantId))).returning();
    if (!updated) { res.status(409).json({ error: "Clock in before choosing a delivery style" }); return; }
    res.json({ deliveryMode, shift: await buildActiveShiftPayload(updated, req) });
  },
);

// ─── POST /api/shifts/clock-in ────────────────────────────────────────────────
router.post(
  "/shifts/clock-in",
  requireShiftOperatorRoleWithDebug,
  async (req, res): Promise<void> => {
    const tech = req.dbUser!;
    const tenantId = tech.tenantId;
    if (tenantId == null) { res.status(403).json({ error: "Tenant assignment is required" }); return; }

    const existing = await db
      .select()
      .from(labTechShiftsTable)
      .where(
        and(
          eq(labTechShiftsTable.techId, tech.id),
          eq(labTechShiftsTable.tenantId, tenantId),
          eq(labTechShiftsTable.status, "active"),
        )
      )
      .limit(1);

    if (existing.length > 0) {
      // Idempotent re-clock-in: return the existing active shift instead of
      // erroring so the UI doesn't double-create on retry / refresh races.
      // Return the same enriched payload as /api/shifts/current so POS clients
      // can resume immediately without rendering raw DB rows as an error.
      try {
        res.status(200).json({ shift: await buildActiveShiftPayload(existing[0], req), alreadyClockedIn: true });
      } catch (error) {
        logAndSendShiftDatabaseError(req, res, error, {
          flow: "shift_check_in",
          step: "load_assigned_orders",
          service: "computeShiftStats",
          table: "orders",
          shiftId: existing[0].id,
          tenantId: existing[0].tenantId ?? null,
        });
      }
      return;
    }

    const ip = getClientIp(req);
    if (process.env.NODE_ENV !== "test" && normalizeRole(tech.role) === "csr" && shiftRoutingConfigTable) {
      const activeTenantCsrShifts = await db.select({ id: labTechShiftsTable.id })
        .from(labTechShiftsTable)
        .innerJoin(usersTable, eq(labTechShiftsTable.techId, usersTable.id))
        .where(and(
          eq(labTechShiftsTable.tenantId, tenantId),
          eq(labTechShiftsTable.status, "active"),
          eq(usersTable.role, "csr"),
        ))
        .limit(1);
      if (activeTenantCsrShifts.length > 0) {
        const [config] = await db.select().from(shiftRoutingConfigTable)
          .where(and(
            eq(shiftRoutingConfigTable.tenantId, tenantId),
            eq(shiftRoutingConfigTable.allowMultipleActiveShifts, true),
          ))
          .orderBy(desc(shiftRoutingConfigTable.approvedAt))
          .limit(1);
        if (!config?.routingStrategy) {
          res.status(409).json({ error: "active CSR shift already exists" });
          return;
        }
      }
    }

    const { inventorySnapshot, inventory: legacyInventory = [], boxAssignmentId, supervisorAuthorizationCode, setup, cashBankStart, reconciliationLocationId } = req.body as {
      inventorySnapshot?: { templateItemId: number; quantityStart: number }[];
      inventory?: { catalogItemId?: number; itemName: string; unitPrice?: number; quantityStart: number }[];
      boxAssignmentId?: string;
      supervisorAuthorizationCode?: string;
      cashBankStart?: unknown;
      reconciliationLocationId?: unknown;
      setup?: {
        wifiReady?: boolean;
        printerReady?: boolean;
        locationReady?: boolean;
        shiftLocationId?: string;
        deliveryOptionId?: string;
        csrDeliveryOptIn?: boolean;
        deliveryMode?: ShiftDeliveryMode;
        wifiSsid?: string;
        pickupNote?: string;
        inventoryConfirmed?: boolean;
        startingInventoryConfirmed?: boolean;
        parLevelsConfirmed?: boolean;
        cashStorage?: unknown;
      };
    };

    const cashStorage = setup?.cashStorage;
    if (cashStorage !== undefined && cashStorage !== "drawer" && cashStorage !== "bag") {
      res.status(422).json({ error: "Cash storage must be drawer or bag" });
      return;
    }
    let openingBank: string;
    try {
      const cents = requiredNonNegativeMoneyCents(cashBankStart === undefined ? "100" : cashBankStart, "Opening cash bank");
      if (cents > 9_999_999_999n) throw new Error("Opening bank exceeds the allowed amount");
      openingBank = formatMoneyCents(cents);
    } catch {
      res.status(422).json({ error: "Enter a valid opening cash bank with up to two decimal places" });
      return;
    }
    const reconciliation = z.number().int().positive().max(2147483647).optional().safeParse(reconciliationLocationId);
    if (!reconciliation.success) {
      res.status(422).json({ error: "Choose a valid backstock or storefront location" });
      return;
    }
    const openingCount = z.number().finite().nonnegative().max(9_999_999.999)
      .refine(value => /^\d+(?:\.\d{1,3})?$/.test(String(value)));
    if ((inventorySnapshot !== undefined && !z.array(z.object({
      templateItemId: z.number().int().positive(), quantityStart: openingCount,
    })).safeParse(inventorySnapshot).success) || !Array.isArray(legacyInventory) ||
      legacyInventory.some(item => !openingCount.safeParse(item?.quantityStart).success)) {
      res.status(422).json({ error: "Opening inventory counts must be valid nonnegative numbers" });
      return;
    }

    const requestedBox = typeof boxAssignmentId === "string" ? boxAssignmentId.trim() : "";
    const [selectedBoxRow] = await db.select().from(csrBoxesTable).where(and(
      eq(csrBoxesTable.tenantId, tenantId),
      eq(csrBoxesTable.slug, requestedBox),
      eq(csrBoxesTable.isActive, true),
    )).limit(1);
    if (!selectedBoxRow) { res.status(422).json({ error: "Select an active CSR box for this tenant" }); return; }
    const selectedBox = selectedBoxRow.slug;
    const authorizationCodeHash = typeof supervisorAuthorizationCode === "string" && supervisorAuthorizationCode.trim()
      ? inventoryOverrideCodeHash(supervisorAuthorizationCode.trim().toUpperCase()) : null;

    // Auto-validate WiFi: compare entered SSID against admin-approved list
    const activeCsrSettings = await getTenantCsrSettings(tenantId);
    const approvedSsids: string[] = activeCsrSettings.printerNetworkConfig.approvedSsids;
    const enteredSsid = (setup?.wifiSsid ?? "").trim();
    const wifiMatchesApproved = enteredSsid.length > 0 &&
      approvedSsids.some(s => s.toLowerCase() === enteredSsid.toLowerCase());
    const computedWifiReady = wifiMatchesApproved || (setup?.wifiReady ?? false);

    if (setup?.wifiReady !== true || setup?.printerReady !== true || setup?.locationReady !== true) {
      res.status(400).json({ error: "Clock-in requires WiFi, printer, and pickup/location acknowledgements" });
      return;
    }

    const deliveryMode = setup?.deliveryMode === "personal" || setup?.deliveryMode === "uber" ? setup.deliveryMode : null;
    const csrDeliveryOptIn = deliveryMode ? deliveryMode === "personal" : setup?.csrDeliveryOptIn === true;
    const hasConfirmedInventory = setup?.inventoryConfirmed === true ||
      setup?.startingInventoryConfirmed === true ||
      (inventorySnapshot != null && inventorySnapshot.length > 0) ||
      legacyInventory.length > 0;
    const hasConfirmedParLevels = setup?.parLevelsConfirmed === true || hasConfirmedInventory;
    const hasAssignedPrinter = setup?.printerReady === true;

    if (inventorySnapshot?.length && setup?.inventoryConfirmed !== true && setup?.startingInventoryConfirmed !== true) {
      res.status(422).json({ error: "Confirm the opening cash and inventory counts before starting the shift" });
      return;
    }
    const openingTemplates = inventorySnapshot !== undefined ? await ensureClockInInventoryTemplate(tenantId, true) : [];
    const counts = new Map(inventorySnapshot?.map(row => [row.templateItemId, row.quantityStart]));

    let inventoryOverride: {
      id: number;
      supervisorUserId: number;
      boxLocationId: number;
      discrepancies: {
        templateItemId: number;
        itemName: string | null;
        requested: string;
        recorded: string;
        discrepancy: string;
        unavailable: string;
      }[];
    } | null = null;
    const startShift = () => db.transaction(async tx => {
      await lockQueueOperatingMode(tx, tenantId);
      const [alreadyActive] = await tx.select().from(labTechShiftsTable).where(and(
        eq(labTechShiftsTable.tenantId, tenantId), eq(labTechShiftsTable.techId, tech.id),
        eq(labTechShiftsTable.status, "active"),
      )).limit(1);
      if (alreadyActive) return { alreadyActive } as const;
      const [openSession] = await tx.select({ id: generalQueueCashSessionsTable.id })
        .from(generalQueueCashSessionsTable).where(and(
          eq(generalQueueCashSessionsTable.tenantId, tenantId),
          eq(generalQueueCashSessionsTable.status, "open"),
        )).limit(1);
      if (openSession) return { openSession } as const;
      await tx.execute(sql`select pg_advisory_xact_lock(${tenantId}, ${selectedBoxRow.id})`);
      const [occupied] = await tx.select({ id: labTechShiftsTable.id, techId: labTechShiftsTable.techId })
        .from(labTechShiftsTable).where(and(
          eq(labTechShiftsTable.tenantId, tenantId),
          eq(labTechShiftsTable.boxAssignmentId, selectedBox),
          eq(labTechShiftsTable.status, "active"),
        )).limit(1);
      if (occupied) return { occupied } as const;
      const [created] = await tx.insert(labTechShiftsTable).values({
        tenantId,
        techId: tech.id,
        status: "active",
        ipAddress: ip,
        cashBankStart: openingBank,
        boxAssignmentId: selectedBox,
        csrDeliveryOptIn,
        csrDeliveryEarnings: "0",
        setupJson: {
          boxAssignmentId: selectedBox,
          shiftLocationId: setup?.shiftLocationId ?? selectedBox,
          deliveryOptionId: setup?.deliveryOptionId ?? "pickup",
          wifiReady: computedWifiReady,
          wifiSsid: enteredSsid || null,
          wifiApproved: wifiMatchesApproved,
          printerReady: hasAssignedPrinter,
          printerAssigned: hasAssignedPrinter,
          locationReady: setup?.locationReady ?? true,
          inventoryConfirmed: hasConfirmedInventory,
          startingInventoryConfirmed: hasConfirmedInventory,
          parLevelsConfirmed: hasConfirmedParLevels,
          pickupNote: typeof setup?.pickupNote === "string" ? setup.pickupNote.trim() || null : null,
          ...snapshotCustomerPickupInstructions(setup?.shiftLocationId, setup?.pickupNote, activeCsrSettings),
          csrDeliveryOptIn,
          ...(deliveryMode ? { deliveryMode } : {}),
          ...(cashStorage ? { cashStorage } : {}),
          ...(reconciliation.data ? { reconciliationLocationId: reconciliation.data } : {}),
        },
      }).returning();
      let inventoryItemsInserted = 0;
      if (inventorySnapshot !== undefined) {
        const locations = await tx.select({ id: inventoryLocationsTable.id, type: inventoryLocationsTable.type, csrBoxId: inventoryLocationsTable.csrBoxId })
          .from(inventoryLocationsTable).where(and(eq(inventoryLocationsTable.tenantId, tenantId), eq(inventoryLocationsTable.isActive, true)));
        const box = locations.find(location => location.type === "csr_box" && location.csrBoxId === selectedBoxRow.id);
        if (!box) throw new InventoryMovementError(409, "The selected CSR box has no active inventory location");
        const countableProductIds = new Set((await loadLocationParBalances(tx, tenantId, box.id)).map(row => row.productId));
        const templateRows = openingTemplates.filter(row => row.rowType !== "item"
          || (row.catalogItemId !== null && countableProductIds.has(row.catalogItemId)));
        const countedRows = templateRows.filter(row => row.rowType === "item" || row.rowType === "cash");
        if (counts.size !== inventorySnapshot.length || counts.size !== countedRows.length || countedRows.some(row => !counts.has(row.id))) {
          throw new InventoryMovementError(422, "The opening inventory list changed. Reload it and confirm every count.");
        }
        const catalogRows = countedRows.filter(row => row.rowType === "item" && row.catalogItemId != null);
        const catalogIds = catalogRows.map(row => row.catalogItemId!);
        if (new Set(catalogIds).size !== catalogIds.length) {
          throw new InventoryMovementError(409, "The opening inventory contains duplicate products. Ask a supervisor to review the inventory template.");
        }
        const counterpart = locations.find(location => location.id === reconciliation.data &&
          (location.type === "backstock" || location.type === "storefront"));
        if (reconciliation.data !== undefined && !counterpart) {
          throw new InventoryMovementError(422, "Choose backstock or storefront from this tenant");
        }

        if (catalogIds.length) {
          const locationIds = counterpart ? [box.id, counterpart.id] : [box.id];
          // Lock the same physical rows used by inventory reservations before calculating the difference.
          const balances = await tx.select().from(inventoryBalancesTable).where(and(
            eq(inventoryBalancesTable.tenantId, tenantId), inArray(inventoryBalancesTable.locationId, locationIds),
            inArray(inventoryBalancesTable.productId, catalogIds),
          )).orderBy(asc(inventoryBalancesTable.locationId), asc(inventoryBalancesTable.productId)).for("update");
          const reserved = await tx.select({
            itemId: inventoryReservationsTable.catalogItemId, locationId: inventoryReservationsTable.locationId,
            quantity: sql<string>`sum(${inventoryReservationsTable.quantity})::text`,
          }).from(inventoryReservationsTable).where(and(
            inArray(inventoryReservationsTable.locationId, locationIds), inArray(inventoryReservationsTable.catalogItemId, catalogIds),
            eq(inventoryReservationsTable.status, "reserved"),
          )).groupBy(inventoryReservationsTable.locationId, inventoryReservationsTable.catalogItemId);
          const balanceByKey = new Map(balances.map(balance => [`${balance.locationId}:${balance.productId}`, balance]));
          const reservedByKey = new Map(reserved.map(row => [`${row.locationId}:${row.itemId}`, quantityUnits(row.quantity)]));
          for (const row of catalogRows) {
            const itemId = row.catalogItemId!;
            const boxBalance = balanceByKey.get(`${box.id}:${itemId}`);
            const counterpartBalance = counterpart && balanceByKey.get(`${counterpart.id}:${itemId}`);
            if ([boxBalance, counterpartBalance].some(balance => balance &&
                (!balance.isSellable || balance.inventoryKind !== INVENTORY_KIND_SELLABLE || balance.quarantinedAt))) {
              throw new InventoryMovementError(409, `Inventory for ${row.itemName} needs supervisor review before this shift can start`);
            }
            const recorded = quantityUnits(boxBalance?.quantityOnHand ?? "0");
            const agreed = quantityUnits(counts.get(row.id)!);
            if (agreed === recorded) continue;
            if (!counterpart) throw new InventoryMovementError(422, "Choose backstock or storefront to reconcile the opening count differences");
            const fillsBox = agreed > recorded;
            const source = fillsBox ? counterpart.id : box.id;
            const destination = fillsBox ? box.id : counterpart.id;
            const amount = fillsBox ? agreed - recorded : recorded - agreed;
            const available = quantityUnits(balanceByKey.get(`${source}:${itemId}`)?.quantityOnHand ?? "0")
              - (reservedByKey.get(`${source}:${itemId}`) ?? 0n);
            if (amount > available) {
              if (!fillsBox || !authorizationCodeHash) throw new InventoryMovementError(409, `Not enough unreserved stock to reconcile ${row.itemName}. A supervisor authorization code is required to record an opening-box variance.`);
              if (!inventoryOverride) {
                const [code] = await tx.select().from(shiftInventoryOverrideCodesTable).where(and(
                  eq(shiftInventoryOverrideCodesTable.tenantId, tenantId),
                  eq(shiftInventoryOverrideCodesTable.boxAssignmentId, selectedBox),
                  eq(shiftInventoryOverrideCodesTable.codeHash, authorizationCodeHash),
                  sql`${shiftInventoryOverrideCodesTable.redeemedAt} IS NULL`,
                  sql`${shiftInventoryOverrideCodesTable.expiresAt} > now()`,
                )).for("update").limit(1);
                if (!code) throw new InventoryMovementError(403, "The supervisor authorization code is invalid, expired, already used, or for another box.");
                inventoryOverride = {
                  id: code.id,
                  supervisorUserId: code.generatedByUserId,
                  boxLocationId: box.id,
                  discrepancies: [],
                };
              }
              inventoryOverride.discrepancies.push({
                templateItemId: row.id,
                itemName: row.itemName,
                requested: quantityText(agreed),
                recorded: quantityText(recorded),
                discrepancy: quantityText(agreed - recorded),
                unavailable: quantityText(amount - available),
              });
              continue;
            }
            const transfer = await transferInventory(tx, {
              tenantId, actor: { id: tech.id, email: tech.email, role: tech.role, ipAddress: req.ip },
              entityType: "catalog", itemId, sourceLocationId: source, destinationLocationId: destination,
              quantity: quantityText(amount), sourceType: "shift_opening_count", sourceId: String(created.id),
              idempotencyKey: `shift-opening:${created.id}:${itemId}`,
              reasonCode: "confirmed_csr_opening_count",
            });
            if (quantityUnits((fillsBox ? transfer.in : transfer.out).postQuantity) !== agreed) {
              throw new InventoryMovementError(409, `Inventory changed for ${row.itemName}. Reload and confirm the opening counts again.`);
            }
          }
        }
        const inserts = templateRows.map(row => ({
          shiftId: created.id,
          templateItemId: row.id,
          sectionName: row.sectionName ?? null,
          rowType: row.rowType,
          unitType: row.unitType ?? "#",
          displayOrder: row.displayOrder,
          catalogItemId: row.catalogItemId ?? null,
          itemName: row.itemName ?? row.sectionName ?? "",
          unitPrice: "0",
          locationId: box.id,
          quantityStart: String(counts.get(row.id) ?? 0),
          quantitySold: "0",
        }));
        if (inserts.length) await tx.insert(shiftInventoryItemsTable).values(inserts);
        inventoryItemsInserted = inserts.length;
      } else if (legacyInventory.length) {
        const inserts = legacyInventory.map(item => ({
          shiftId: created.id, catalogItemId: item.catalogItemId ?? null, itemName: item.itemName,
          unitPrice: String(item.unitPrice ?? 0), quantityStart: String(item.quantityStart),
          rowType: "item", unitType: "#", displayOrder: 0,
        }));
        await tx.insert(shiftInventoryItemsTable).values(inserts);
        inventoryItemsInserted = inserts.length;
      }
      if (inventoryOverride) {
        const redeemed = await tx.update(shiftInventoryOverrideCodesTable).set({ redeemedAt: new Date(), redeemedByUserId: tech.id, redeemedShiftId: created.id, discrepancySnapshot: { boxAssignmentId: selectedBox, discrepancies: inventoryOverride.discrepancies } }).where(and(eq(shiftInventoryOverrideCodesTable.id, inventoryOverride.id), sql`${shiftInventoryOverrideCodesTable.redeemedAt} IS NULL`)).returning({ id: shiftInventoryOverrideCodesTable.id });
        if (!redeemed.length) throw new InventoryMovementError(409, "The supervisor authorization code was already used. Generate a new code and try again.");
        // This is deliberately part of the same transaction as redemption and
        // shift creation. An audit failure must abort the authorization rather
        // than leave a committed, unaudited discrepancy.
        await tx.insert(auditLogsTable).values({
          actorId: tech.id,
          actorEmail: tech.email ?? "",
          actorRole: tech.role,
          tenantId,
          action: "SHIFT_INVENTORY_OVERRIDE_CODE_REDEEMED",
          resourceType: "lab_tech_shift",
          resourceId: String(created.id),
          metadata: {
            boxAssignmentId: selectedBox,
            boxInventoryLocationId: inventoryOverride.boxLocationId,
            supervisorUserId: inventoryOverride.supervisorUserId,
            csrUserId: tech.id,
            shiftId: created.id,
            discrepancies: inventoryOverride.discrepancies,
            authorizationCodeId: inventoryOverride.id,
          },
          ipAddress: ip,
        });
      }
      return { created, inventoryItemsInserted, inventoryOverride } as const;
    });
    let shiftResult: Awaited<ReturnType<typeof startShift>>;
    try {
      shiftResult = await startShift();
    } catch (error) {
      if (error instanceof InventoryMovementError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      // A required audit write is intentionally part of this transaction. If
      // persistence fails, the database has rolled everything back and the
      // still-valid code may be retried without exposing database details.
      req.log?.error({ err: error, tenantId, techId: tech.id, boxAssignmentId: selectedBox }, "shift inventory override transaction failed");
      res.status(503).json({ error: "Unable to record the authorized inventory discrepancy. Please retry." });
      return;
    }
    if (shiftResult.alreadyActive) {
      res.json({ shift: await buildActiveShiftPayload(shiftResult.alreadyActive, req), alreadyClockedIn: true });
      return;
    }
    if ("openSession" in shiftResult) { res.status(409).json({ error: "Reconcile and close the General Queue cash session before starting a CSR shift" }); return; }
    if ("occupied" in shiftResult) { res.status(409).json({ error: "This CSR box is already checked out" }); return; }
    const { created: shift, inventoryItemsInserted } = shiftResult;

    await printShiftDocuments({ tenantId, shiftId: shift.id, operatorUserId: tech.id }, { kind: "clock_in" });

    try {
      res.status(201).json({
        shift: await buildActiveShiftPayload(shift, req),
        _debug: {
          tenantId,
          techId: tech.id,
          techClerkId: tech.clerkId,
          techRole: tech.role,
          shiftId: shift.id,
          inventoryItemsInserted,
        },
      });
    } catch (error) {
      logAndSendShiftDatabaseError(req, res, error, {
        flow: "shift_check_in",
        step: "load_assigned_orders",
        service: "computeShiftStats",
        table: "orders",
        shiftId: shift.id,
        tenantId: shift.tenantId ?? null,
      });
    }
  }
);

// ─── POST /api/shifts/clock-out ───────────────────────────────────────────────
router.post(
  "/shifts/clock-out",
  requireShiftOperatorRoleWithDebug,
  async (req, res): Promise<void> => {
    const tech = req.dbUser!;

    const [activeShift] = await db
      .select()
      .from(labTechShiftsTable)
      .where(
        and(
          eq(labTechShiftsTable.techId, tech.id),
          eq(labTechShiftsTable.tenantId, req.authorizedTenantId!),
          eq(labTechShiftsTable.status, "active"),
        )
      )
      .limit(1);

    if (!activeShift) { res.status(404).json({ error: "No active shift" }); return; }

    const submitted = z.object({
      endingInventory: z.array(z.object({
        shiftInventoryItemId: z.number().int().positive(),
        quantityEndActual: z.number().finite().nonnegative(),
      }).strict()),
      cashBankEnd: z.number().finite().nonnegative(),
    }).strict().safeParse(req.body);
    if (!submitted.success) {
      res.status(422).json({ error: "Enter valid ending inventory and cash counts before ending the shift." });
      return;
    }
    const { endingInventory, cashBankEnd } = submitted.data;

    const stats = await computeShiftStats(activeShift.id, activeShift.tenantId ?? null, req);

    const snapshotItems = await db
      .select()
      .from(shiftInventoryItemsTable)
      .where(eq(shiftInventoryItemsTable.shiftId, activeShift.id))
      .orderBy(asc(shiftInventoryItemsTable.displayOrder));

    const enriched = enrichInventoryWithSales(snapshotItems, stats.byItem);

    // Apply actual ending counts from form if provided
    const actualMap = new Map<number, number>(
      endingInventory.map(e => [e.shiftInventoryItemId, e.quantityEndActual])
    );
    const countable = enriched.filter(item => item.rowType === "item");
    if (actualMap.size !== endingInventory.length || actualMap.size !== countable.length || countable.some(item => !actualMap.has(item.id))) {
      res.status(422).json({ error: "Enter one physical ending count for each item on this shift." });
      return;
    }

    // Persist ending quantities and actual counts
    for (const item of enriched) {
      if (item.rowType === "item" || item.rowType === "cash") {
        const actualEnd = actualMap.has(item.id) ? actualMap.get(item.id)! : null;
        const expectedEnd = item.quantityEnd ?? (item.quantityStart - item.quantitySold);
        const disc = actualEnd != null ? Math.max(0, expectedEnd - actualEnd) : null;
        const flagged = item.rowType === "item" && disc != null && disc > 0;

        await db
          .update(shiftInventoryItemsTable)
          .set({
            quantitySold: String(item.quantitySold),
            quantityEnd: String(expectedEnd),
            quantityEndActual: actualEnd != null ? String(actualEnd) : null,
            discrepancy: disc != null ? String(disc) : null,
            isFlagged: flagged,
          })
          .where(eq(shiftInventoryItemsTable.id, item.id));

        // Update enriched item for summary
        item.quantityEnd = expectedEnd;
        item.quantityEndActual = actualEnd;
        item.discrepancy = disc;
        item.isFlagged = flagged;
      }
    }

    const cashBankStartCents = requiredNonNegativeMoneyCents(activeShift.cashBankStart ?? "0", "cashBankStart");
    const reportedInventoryDifferenceRaw = enriched.reduce((sum, item) => {
      if (item.rowType !== "item" || item.discrepancy == null || item.discrepancy <= 0) return sum;
      return sum + (item.discrepancy * item.unitPrice);
    }, 0);
    const reportedInventoryDifference = moneyNumber(requiredNonNegativeMoneyCents(Math.round(reportedInventoryDifferenceRaw * 100) / 100, "reportedInventoryDifference"));
    const accountableCashCents = requiredMoneyCents(await computeShiftAccountableCash(activeShift.id, activeShift.tenantId), "accountableCash");
    const expectedCashBankCents = cashBankStartCents + accountableCashCents;
    const cashBankEndCents = cashBankEnd == null ? null : requiredNonNegativeMoneyCents(cashBankEnd, "cashBankEnd");
    const cashBankStart = moneyNumber(cashBankStartCents);
    const expectedCashBank = moneyNumber(expectedCashBankCents);
    const cashBankEndVal = cashBankEndCents == null ? null : moneyNumber(cashBankEndCents);
    const cashDiscrepancy = cashBankEndCents == null ? null : moneyNumber(expectedCashBankCents - cashBankEndCents);
    const differenceAmount = moneyNumber(requiredNonNegativeMoneyCents(Math.round((stats.totalRevenue + reportedInventoryDifference) * 100) / 100, "differenceAmount"));

    const inventorySummary = enriched
      .filter(i => i.rowType !== "spacer")
      .map(i => ({
        itemName: i.itemName,
        sectionName: i.sectionName,
        rowType: i.rowType,
        unitType: i.unitType,
        quantityStart: i.quantityStart,
        quantitySold: i.quantitySold,
        quantityEnd: i.quantityEnd ?? i.quantityStart - i.quantitySold,
        quantityEndActual: i.quantityEndActual,
        discrepancy: i.discrepancy,
        isFlagged: i.isFlagged,
      }));

    const summary = {
      ...stats,
      inventorySummary,
      cashBankStart,
      cashBankEndReported: cashBankEndVal,
      expectedCashBank,
      cashDiscrepancy,
      reportedInventoryDifference,
      differenceAmount,
      clockedInAt: activeShift.clockedInAt,
      clockedOutAt: new Date().toISOString(),
    };

    const [updatedShift] = await db
      .update(labTechShiftsTable)
      .set({
        status: "supervisor_pending",
        clockedOutAt: new Date(),
        cashBankEndReported: cashBankEndVal != null ? String(cashBankEndVal) : null,
        cashBankEnd: cashBankEndVal != null ? String(cashBankEndVal) : null,
        paymentTotalsJson: stats.paymentTotals,
        summary,
      })
      .where(eq(labTechShiftsTable.id, activeShift.id))
      .returning();

    await writeAuditLog({
      actorId: tech.id,
      actorEmail: tech.email,
      actorRole: tech.role,
      action: "shift.clock_out",
      tenantId: activeShift.tenantId ?? null,
      resourceType: "lab_tech_shift",
      resourceId: String(activeShift.id),
      metadata: {
        clockedInAt: activeShift.clockedInAt,
        clockedOutAt: new Date().toISOString(),
        orderCount: stats.orderCount,
        totalRevenue: stats.totalRevenue,
        cashBankStart,
        cashBankEndReported: cashBankEndVal,
        cashDiscrepancy,
      },
      ipAddress: getClientIp(req),
    });

    await printShiftDocuments(
      { tenantId: activeShift.tenantId ?? null, shiftId: activeShift.id, operatorUserId: tech.id },
      { kind: "clock_out", figures: { stats, expectedCash: expectedCashBank ?? null, countedCash: cashBankEndVal ?? null, variance: cashDiscrepancy ?? null } },
    );

    const role = normalizeRole(tech.role);
    res.json(["global_admin", "admin", "supervisor"].includes(role)
      ? { summary, shift: updatedShift }
      : { shift: { id: updatedShift.id, status: updatedShift.status, clockedOutAt: updatedShift.clockedOutAt } });
  }
);

// ─── GET /api/shifts/current  (alias: /shifts/active) ────────────────────────
// Both paths return the caller's active shift (or { shift: null }). The
// /active alias matches the OpenAPI/spec wording in stab-02; /current is
// kept for backward-compat with the existing UI.
router.get(
  ["/shifts/current", "/shifts/active"],
  requireShiftOperatorRoleWithDebug,
  async (req, res): Promise<void> => {
    const tech = req.dbUser!;

    const [activeShift] = await db
      .select()
      .from(labTechShiftsTable)
      .where(
        and(
          eq(labTechShiftsTable.techId, tech.id),
          eq(labTechShiftsTable.tenantId, req.authorizedTenantId!),
          eq(labTechShiftsTable.status, "active"),
        )
      )
      .limit(1);

    if (!activeShift) { res.json({ shift: null }); return; }

    try {
      res.json({ shift: await buildActiveShiftPayload(activeShift, req) });
    } catch (error) {
      logAndSendShiftDatabaseError(req, res, error, {
        flow: "shift_current",
        step: "load_assigned_orders",
        service: "computeShiftStats",
        table: "orders",
        shiftId: activeShift.id,
        tenantId: activeShift.tenantId ?? null,
      });
    }
  }
);

// ─── GET /api/shifts/active-techs ────────────────────────────────────────────
router.get(
  "/shifts/active-techs",
  requireRole("global_admin", "admin", "supervisor"),
  async (req, res): Promise<void> => {
    const tenantId = req.authorizedTenantId!;
    const shifts = await db
      .select()
      .from(labTechShiftsTable)
      .where(and(eq(labTechShiftsTable.tenantId, tenantId), eq(labTechShiftsTable.status, "active")))
      .orderBy(desc(labTechShiftsTable.clockedInAt));

    const result = await Promise.all(
      shifts.map(async shift => {
        const [u] = await db
          .select({ firstName: usersTable.firstName, lastName: usersTable.lastName, email: usersTable.email })
          .from(usersTable)
          .where(eq(usersTable.id, shift.techId))
          .limit(1);
        return {
          shiftId: shift.id,
          techId: shift.techId,
          techName: u ? `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim() : "Unknown",
          techEmail: u?.email ?? "",
          ipAddress: shift.ipAddress,
          clockedInAt: shift.clockedInAt,
          cashBankStart: parseFloat(String(shift.cashBankStart ?? 0)),
        };
      })
    );

    res.json({ activeTechs: result });
  }
);

const ShiftReassignmentBody = z.object({ targetShiftId: z.number().int().positive(), reason: z.string().trim().min(3).max(240) }).strict();
const ShiftTerminationBody = z.object({ cashBankEnd: z.number().finite().nonnegative(), reason: z.string().trim().min(3).max(240) }).strict();
const TERMINAL_ORDER_STATUSES = ["cancelled", "refunded", "voided", "archived", "completed", "closed_for_payment_review"] as const;

// Supervisor/admin controls for recovering a CSR shift whose operator is no
// longer available. Orders move first, then the shift may be terminated.
router.post("/shifts/:id/reassign", requireRole("global_admin", "admin", "supervisor"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const shiftId = Number(req.params.id);
  const parsed = ShiftReassignmentBody.safeParse(req.body);
  if (!Number.isInteger(shiftId) || !parsed.success) { res.status(422).json({ error: "Invalid shift reassignment request" }); return; }
  const tenantId = req.authorizedTenantId!;
  const result = await db.transaction(async tx => {
    const [source] = await tx.select().from(labTechShiftsTable).where(and(eq(labTechShiftsTable.id, shiftId), eq(labTechShiftsTable.tenantId, tenantId))).for("update").limit(1);
    const [target] = await tx.select().from(labTechShiftsTable).where(and(eq(labTechShiftsTable.id, parsed.data.targetShiftId), eq(labTechShiftsTable.tenantId, tenantId), eq(labTechShiftsTable.status, "active"))).limit(1);
    if (!source || source.status !== "active") return { error: "SOURCE_SHIFT_NOT_ACTIVE" as const };
    if (!target) return { error: "TARGET_SHIFT_NOT_ACTIVE" as const };
    const [targetUser] = await tx.select({ id: usersTable.id, role: usersTable.role }).from(usersTable).where(and(eq(usersTable.id, target.techId), eq(usersTable.tenantId, tenantId), eq(usersTable.isActive, true))).limit(1);
    if (!targetUser || !defaultHasPermission(targetUser.role, "queue.claim")) {
      return { error: "Select an active shift for a staff member who can claim orders" as const };
    }
    const moved = await tx.update(ordersTable).set({ assignedCsrUserId: target.techId, assignedShiftId: target.id, routeSource: "supervisor_override", routedTo: "csr_shift", updatedAt: new Date() }).where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.assignedShiftId, source.id), notInArray(ordersTable.status, [...TERMINAL_ORDER_STATUSES]))).returning({ id: ordersTable.id });
    await tx.insert(auditLogsTable).values({ tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role, action: "SHIFT_ORDERS_REASSIGNED", resourceType: "lab_tech_shift", resourceId: String(source.id), metadata: { sourceShiftId: source.id, targetShiftId: target.id, targetTechId: target.techId, orderIds: moved.map(order => order.id), reason: parsed.data.reason }, ipAddress: req.ip });
    return { sourceShiftId: source.id, targetShiftId: target.id, movedOrderIds: moved.map(order => order.id) };
  });
  if ("error" in result) { res.status(409).json({ error: result.error }); return; }
  res.json(result);
});

router.post("/shifts/:id/terminate", requireRole("global_admin", "admin", "supervisor"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const shiftId = Number(req.params.id);
  const parsed = ShiftTerminationBody.safeParse(req.body);
  if (!Number.isInteger(shiftId) || !parsed.success) { res.status(422).json({ error: "Invalid shift termination request" }); return; }
  const tenantId = req.authorizedTenantId!;
  const [shift] = await db.select().from(labTechShiftsTable).where(and(eq(labTechShiftsTable.id, shiftId), eq(labTechShiftsTable.tenantId, tenantId), eq(labTechShiftsTable.status, "active"))).limit(1);
  if (!shift) { res.status(409).json({ error: "Shift is not active in this tenant" }); return; }
  const openOrders = await db.select({ id: ordersTable.id }).from(ordersTable).where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.assignedShiftId, shiftId), notInArray(ordersTable.status, [...TERMINAL_ORDER_STATUSES])));
  if (openOrders.length > 0) { res.status(409).json({ error: "Reassign active orders before terminating this shift", orderIds: openOrders.map(order => order.id) }); return; }
  const [updated] = await db.update(labTechShiftsTable).set({ status: "supervisor_pending", clockedOutAt: new Date(), cashBankEnd: String(parsed.data.cashBankEnd.toFixed(2)), cashBankEndReported: String(parsed.data.cashBankEnd.toFixed(2)), updatedAt: new Date() }).where(and(eq(labTechShiftsTable.id, shiftId), eq(labTechShiftsTable.tenantId, tenantId), eq(labTechShiftsTable.status, "active"))).returning();
  if (!updated) { res.status(409).json({ error: "Shift changed before termination" }); return; }
  await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, tenantId, action: "SHIFT_ADMIN_TERMINATED", resourceType: "lab_tech_shift", resourceId: String(shiftId), metadata: { cashBankEnd: parsed.data.cashBankEnd.toFixed(2), reason: parsed.data.reason }, ipAddress: req.ip });
  res.json({ shift: updated });
});

// ─── GET /api/shifts/:id/summary ─────────────────────────────────────────────
router.get(
  "/shifts/:id/summary",
  requireRole("global_admin", "admin", "supervisor"),
  async (req, res): Promise<void> => {
    const id = parseInt(String(req.params.id), 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid ID" }); return; }

    const [shift] = await db
      .select()
      .from(labTechShiftsTable)
      // Tenant-scoped: another tenant's shift id is indistinguishable from a missing one.
      .where(and(eq(labTechShiftsTable.tenantId, req.authorizedTenantId!), eq(labTechShiftsTable.id, id)))
      .limit(1);

    if (!shift) { res.status(404).json({ error: "Shift not found" }); return; }

    const snapshotItems = await db
      .select()
      .from(shiftInventoryItemsTable)
      .where(eq(shiftInventoryItemsTable.shiftId, id))
      .orderBy(asc(shiftInventoryItemsTable.displayOrder));

    const stats = await computeShiftStats(id, shift.tenantId ?? null, req);
    const inventory = enrichInventoryWithSales(snapshotItems, stats.byItem);

    res.json({ shift, stats, inventory });
  }
);

// ─── Admin: Inventory Template Management ─────────────────────────────────────

// GET /api/admin/inventory-template
router.get(
  "/admin/inventory-template",
  requirePermission("inventory.view"),
  async (req, res): Promise<void> => {
    const tenantId = req.dbUser!.tenantId;
    if (tenantId == null) { res.status(403).json({ error: "Tenant assignment is required" }); return; }
    const rows = await db
      .select()
      .from(inventoryTemplatesTable)
      .where(eq(inventoryTemplatesTable.tenantId, tenantId))
      .orderBy(asc(inventoryTemplatesTable.displayOrder));

    res.json({ template: rows });
  }
);

// PATCH /api/admin/inventory-template/:id
router.patch(
  "/admin/inventory-template/:id",
  requireRole("global_admin", "admin"),
  async (req, res): Promise<void> => {
    const id = parseInt(String(req.params.id), 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid ID" }); return; }

    const {
      itemName, unitType, startingQuantityDefault, displayOrder, isActive,
      catalogItemId, deductionQuantityPerSale, sectionName, rowType, currentStock, parLevel,
    } = req.body as {
      itemName?: string;
      unitType?: string;
      startingQuantityDefault?: number;
      displayOrder?: number;
      isActive?: boolean;
      catalogItemId?: number | null;
      deductionQuantityPerSale?: number | null;
      sectionName?: string | null;
      rowType?: string;
      currentStock?: number | null;
      parLevel?: number | null;
    };

    const update: Record<string, unknown> = {};
    if (itemName !== undefined) update.itemName = itemName;
    if (unitType !== undefined) update.unitType = unitType;
    if (startingQuantityDefault !== undefined) update.startingQuantityDefault = String(startingQuantityDefault);
    if (displayOrder !== undefined) update.displayOrder = displayOrder;
    if (isActive !== undefined) update.isActive = isActive;
    if (catalogItemId !== undefined) update.catalogItemId = catalogItemId;
    if (deductionQuantityPerSale !== undefined)
      update.deductionQuantityPerSale = deductionQuantityPerSale != null ? String(deductionQuantityPerSale) : null;
    if (sectionName !== undefined) update.sectionName = sectionName;
    if (rowType !== undefined) update.rowType = rowType;
    if (currentStock !== undefined) { res.status(409).json({ error: "Inventory template current stock is legacy; use a canonical inventory movement" }); return; }
    if (parLevel !== undefined) update.parLevel = parLevel != null ? String(parLevel) : "0";

    if (Object.keys(update).length === 0) {
      res.status(400).json({ error: "No fields to update" });
      return;
    }

    const [updated] = await db
      .update(inventoryTemplatesTable)
      .set(update)
      .where(eq(inventoryTemplatesTable.id, id))
      .returning();

    if (!updated) { res.status(404).json({ error: "Template item not found" }); return; }
    res.json({ item: updated });
  }
);

// POST /api/admin/inventory-template — create a new raw-material row
router.post(
  "/admin/inventory-template",
  requireRole("global_admin", "admin"),
  async (req, res): Promise<void> => {
    const {
      itemName = "New Item",
      sectionName,
      rowType = "item",
      unitType = "#",
      startingQuantityDefault = 0,
      displayOrder = 9999,
      catalogItemId,
      deductionQuantityPerSale = 1,
    } = req.body as {
      itemName?: string;
      sectionName?: string;
      rowType?: string;
      unitType?: string;
      startingQuantityDefault?: number;
      displayOrder?: number;
      catalogItemId?: number | null;
      deductionQuantityPerSale?: number;
    };

    const houseTenantId = req.authorizedTenantId!;
    const [created] = await db
      .insert(inventoryTemplatesTable)
      .values({
        tenantId: houseTenantId,
        itemName,
        sectionName: sectionName ?? null,
        rowType,
        unitType,
        startingQuantityDefault: String(startingQuantityDefault),
        displayOrder,
        isActive: true,
        catalogItemId: catalogItemId ?? null,
        deductionQuantityPerSale: String(deductionQuantityPerSale),
        currentStock: null,
      })
      .returning();

    res.status(201).json({ item: created });
  }
);

// DELETE /api/admin/inventory-template/:id — permanently remove a row
router.delete(
  "/admin/inventory-template/:id",
  requireRole("global_admin", "admin"),
  async (req, res): Promise<void> => {
    const id = parseInt(String(req.params.id), 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid ID" }); return; }

    const [deleted] = await db
      .delete(inventoryTemplatesTable)
      .where(eq(inventoryTemplatesTable.id, id))
      .returning();

    if (!deleted) { res.status(404).json({ error: "Not found" }); return; }
    res.json({ ok: true });
  }
);

// ─── POST /api/admin/inventory-template/seed ──────────────────────────────────
// Seeds the canonical inventory template from the Alavont CSR cash box spreadsheet.
// Safe to call multiple times — upserts by item name.
const CSR_INVENTORY_SEED = [
  { itemName: "Butane Lighter",                                 startingQty: 2,    menuPrice: 10,  payoutPrice: 8   },
];

router.post(
  "/admin/inventory-template/seed",
  requireRole("global_admin", "admin"),
  async (req, res): Promise<void> => {
    const houseTenantId = req.authorizedTenantId!;

    // Fetch existing by item name to avoid duplicates
    const existing = await db
      .select({ id: inventoryTemplatesTable.id, itemName: inventoryTemplatesTable.itemName })
      .from(inventoryTemplatesTable)
      .where(eq(inventoryTemplatesTable.tenantId, houseTenantId));

    const existingNames = new Set(existing.map(r => r.itemName?.toLowerCase()));

    const toInsert = CSR_INVENTORY_SEED
      .filter(item => !existingNames.has(item.itemName.toLowerCase()))
      .map((item, idx) => ({
        tenantId: houseTenantId,
        itemName: item.itemName,
        rowType: "item",
        unitType: "#",
        startingQuantityDefault: String(item.startingQty),
        currentStock: null,
        menuPrice: String(item.menuPrice),
        payoutPrice: String(item.payoutPrice),
        displayOrder: (existing.length + idx) * 10,
        isActive: true,
        deductionQuantityPerSale: "1",
      }));

    // Update prices for existing rows (in case they were previously seeded without prices)
    for (const item of CSR_INVENTORY_SEED) {
      const match = existing.find(e => e.itemName?.toLowerCase() === item.itemName.toLowerCase());
      if (match) {
        await db
          .update(inventoryTemplatesTable)
          .set({ menuPrice: String(item.menuPrice), payoutPrice: String(item.payoutPrice) })
          .where(eq(inventoryTemplatesTable.id, match.id));
      }
    }

    let inserted: (typeof inventoryTemplatesTable.$inferSelect)[] = [];
    if (toInsert.length > 0) {
      inserted = await db.insert(inventoryTemplatesTable).values(toInsert).returning();
    }

    res.json({ inserted: inserted.length, updated: CSR_INVENTORY_SEED.length - toInsert.length, total: CSR_INVENTORY_SEED.length });
  }
);

// ─── CSR Boxes Admin CRUD ──────────────────────────────────────────────────────

// GET /api/admin/csr-boxes — list all boxes (admin sees all; CSR uses /shifts/inventory-template)
router.get(
  "/admin/csr-boxes",
  requirePermission("inventory.view"),
  async (req, res): Promise<void> => {
    const houseTenantId = req.dbUser!.tenantId;
    if (houseTenantId == null) { res.status(403).json({ error: "Tenant assignment is required" }); return; }
    const rows = await db
      .select()
      .from(csrBoxesTable)
      .where(eq(csrBoxesTable.tenantId, houseTenantId))
      .orderBy(asc(csrBoxesTable.displayOrder), asc(csrBoxesTable.label));
    res.json({ boxes: rows });
  }
);

// POST /api/admin/csr-boxes — create a new box
router.post(
  "/admin/csr-boxes",
  requireRole("global_admin", "admin"),
  async (req, res): Promise<void> => {
    res.status(410).json({ error: "CSR boxes are managed as inventory locations" }); return;
    const actor = req.dbUser!;
    const { label, description, location, isActive = true, displayOrder = 0 } = req.body as {
      label?: string;
      description?: string;
      location?: string;
      isActive?: boolean;
      displayOrder?: number;
    };
    if (!label || String(label).trim() === "") {
      res.status(400).json({ error: "label is required" });
      return;
    }
    const houseTenantId = req.authorizedTenantId!;
    const slug = String(label).trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const [created] = await db
      .insert(csrBoxesTable)
      .values({ tenantId: houseTenantId, slug, label: String(label).trim(), description: description ?? null, location: location ?? null, isActive, displayOrder })
      .returning();
    await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, action: "CSR_BOX_CREATED", resourceType: "csr_box", resourceId: String(created.id), metadata: { label, slug } });
    res.status(201).json({ box: created });
  }
);

// PATCH /api/admin/csr-boxes/:id — update label/description/location/isActive/displayOrder
router.patch(
  "/admin/csr-boxes/:id",
  requireRole("global_admin", "admin"),
  async (req, res): Promise<void> => {
    res.status(410).json({ error: "CSR boxes are managed as inventory locations" }); return;
    const actor = req.dbUser!;
    const id = parseInt(String(req.params.id), 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid ID" }); return; }

    const { label, description, location, isActive, displayOrder } = req.body as {
      label?: string;
      description?: string;
      location?: string;
      isActive?: boolean;
      displayOrder?: number;
    };

    const houseTenantId = req.authorizedTenantId!;
    const [existing] = await db.select().from(csrBoxesTable).where(and(eq(csrBoxesTable.id, id), eq(csrBoxesTable.tenantId, houseTenantId))).limit(1);
    if (!existing) { res.status(404).json({ error: "Box not found" }); return; }

    const update: Partial<typeof csrBoxesTable.$inferInsert> = {};
    if (label !== undefined) { update.label = String(label).trim(); update.slug = String(label).trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""); }
    if (description !== undefined) update.description = description;
    if (location !== undefined) update.location = location;
    if (isActive !== undefined) update.isActive = isActive;
    if (displayOrder !== undefined) update.displayOrder = displayOrder;

    if (Object.keys(update).length === 0) { res.status(400).json({ error: "No fields to update" }); return; }

    const [updated] = await db.update(csrBoxesTable).set(update).where(eq(csrBoxesTable.id, id)).returning();
    await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, action: "CSR_BOX_UPDATED", resourceType: "csr_box", resourceId: String(id), metadata: update as Record<string, unknown> });
    res.json({ box: updated });
  }
);

// DELETE /api/admin/csr-boxes/:id — deactivate (soft delete)
router.delete(
  "/admin/csr-boxes/:id",
  requireRole("global_admin", "admin"),
  async (req, res): Promise<void> => {
    res.status(410).json({ error: "CSR boxes are managed as inventory locations" }); return;
    const actor = req.dbUser!;
    const id = parseInt(String(req.params.id), 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid ID" }); return; }

    const houseTenantId = req.authorizedTenantId!;
    const [existing] = await db.select().from(csrBoxesTable).where(and(eq(csrBoxesTable.id, id), eq(csrBoxesTable.tenantId, houseTenantId))).limit(1);
    if (!existing) { res.status(404).json({ error: "Box not found" }); return; }

    const [updated] = await db.update(csrBoxesTable).set({ isActive: false }).where(eq(csrBoxesTable.id, id)).returning();
    await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, action: "CSR_BOX_DEACTIVATED", resourceType: "csr_box", resourceId: String(id) });
    res.json({ box: updated });
  }
);

// ─── Inventory Locations Admin CRUD ───────────────────────────────────────────

// GET /api/admin/inventory-locations
router.get(
  "/admin/inventory-locations",
  requirePermission("inventory.view"),
  async (req, res): Promise<void> => {
    const houseTenantId = req.dbUser!.tenantId;
    if (houseTenantId == null) { res.status(403).json({ error: "Tenant assignment is required" }); return; }
    await ensureInventoryLocations(houseTenantId);
    const rows = await db
      .select()
      .from(inventoryLocationsTable)
      .where(eq(inventoryLocationsTable.tenantId, houseTenantId))
      .orderBy(asc(inventoryLocationsTable.displayOrder), asc(inventoryLocationsTable.name));
    res.json({ locations: rows });
  }
);

// POST /api/admin/inventory-locations
router.post(
  "/admin/inventory-locations",
  requireRole("global_admin", "admin"),
  async (req, res): Promise<void> => {
    const actor = req.dbUser!;
    const parsed = z.object({ name: z.string().trim().min(1), type: z.enum(["csr_box", "storefront", "backstock"]), isActive: z.boolean().optional(), displayOrder: z.number().int().optional() }).strict().safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues.map(issue => issue.path.join(".") || "location").join(", ") + " is invalid" }); return; }
    const { name, type, isActive = true, displayOrder = 0 } = parsed.data;
    const houseTenantId = req.authorizedTenantId!;
    const [created] = await db.insert(inventoryLocationsTable).values({
      tenantId: houseTenantId,
      name,
      type,
      csrBoxId: null,
      isActive,
      displayOrder,
    }).returning();
    await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, action: "INVENTORY_LOCATION_CREATED", resourceType: "inventory_location", resourceId: String(created.id), metadata: { name, type } });
    res.status(201).json({ location: created });
  }
);

// PATCH /api/admin/inventory-locations/:id
router.patch(
  "/admin/inventory-locations/:id",
  requireRole("global_admin", "admin"),
  async (req, res): Promise<void> => {
    const actor = req.dbUser!;
    const id = parseInt(String(req.params.id), 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid ID" }); return; }
    const parsed = z.object({ name: z.string().trim().min(1).optional(), isActive: z.boolean().optional(), displayOrder: z.number().int().optional() }).strict().safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: "Invalid location fields" }); return; }
    const { name, isActive, displayOrder } = parsed.data;
    const update: Record<string, unknown> = {};
    if (name !== undefined) update.name = name;
    if (isActive !== undefined) update.isActive = isActive;
    if (displayOrder !== undefined) update.displayOrder = displayOrder;
    if (Object.keys(update).length === 0) { res.status(400).json({ error: "No fields to update" }); return; }
    const tenantId = req.authorizedTenantId!;
    if (isActive === false) {
      const [stock] = await db.select({ quantity: sql<string>`COALESCE(SUM(${inventoryBalancesTable.quantityOnHand}),0)` }).from(inventoryBalancesTable).where(and(eq(inventoryBalancesTable.tenantId, tenantId), eq(inventoryBalancesTable.locationId, id)));
      if (quantityUnits(stock?.quantity ?? "0") !== 0n) { res.status(409).json({ error: "Location must be empty before archive" }); return; }
    }
    const [updated] = await db.update(inventoryLocationsTable).set(update).where(and(eq(inventoryLocationsTable.id, id), eq(inventoryLocationsTable.tenantId, tenantId))).returning();
    if (!updated) { res.status(404).json({ error: "Location not found" }); return; }
    await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, action: "INVENTORY_LOCATION_UPDATED", resourceType: "inventory_location", resourceId: String(id), metadata: update });
    res.json({ location: updated });
  }
);

// ─── Inventory Balances Admin CRUD ────────────────────────────────────────────

// GET /api/admin/inventory-balances — product × location grid
// Optional ?locationId= filter
router.get(
  "/admin/inventory-balances",
  requirePermission("inventory.view"),
  async (req, res): Promise<void> => {
    const houseTenantId = req.dbUser!.tenantId;
    if (houseTenantId == null) { res.status(403).json({ error: "Tenant assignment is required" }); return; }
    await ensureInventoryLocations(houseTenantId);
    const locationId = req.query.locationId ? parseInt(String(req.query.locationId), 10) : null;
    const baseWhereClause = and(
      eq(inventoryBalancesTable.tenantId, houseTenantId),
      eq(catalogItemsTable.isAvailable, true),
      sql`COALESCE(${catalogItemsTable.isWooManaged}, false) = false`,
      sql`COALESCE(${catalogItemsTable.isLocalAlavont}, true) = true`,
      sellableBalanceWhere(),
    );
    const whereClause = locationId && !isNaN(locationId)
      ? and(baseWhereClause, eq(inventoryBalancesTable.locationId, locationId))
      : baseWhereClause;

    const balances = await db
      .select({
        id: inventoryBalancesTable.id,
        productId: inventoryBalancesTable.productId,
        locationId: inventoryBalancesTable.locationId,
        quantityOnHand: inventoryBalancesTable.quantityOnHand,
        parLevel: inventoryBalancesTable.parLevel,
        updatedAt: inventoryBalancesTable.updatedAt,
        productName: catalogItemsTable.name,
        alavontName: catalogItemsTable.alavontName,
        sku: catalogItemsTable.sku,
        merchantSku: catalogItemsTable.merchantSku,
        locationName: inventoryLocationsTable.name,
        locationType: inventoryLocationsTable.type,
      })
      .from(inventoryBalancesTable)
      .innerJoin(catalogItemsTable, eq(inventoryBalancesTable.productId, catalogItemsTable.id))
      .innerJoin(inventoryLocationsTable, eq(inventoryBalancesTable.locationId, inventoryLocationsTable.id))
      .where(whereClause)
      .orderBy(asc(inventoryLocationsTable.displayOrder), asc(catalogItemsTable.alavontName));

    const locations = await db
      .select()
      .from(inventoryLocationsTable)
      .where(and(eq(inventoryLocationsTable.tenantId, houseTenantId), eq(inventoryLocationsTable.isActive, true)))
      .orderBy(asc(inventoryLocationsTable.displayOrder));

    res.json({
      balances: balances.map(b => ({
        ...b,
        quantityOnHand: parseFloat(String(b.quantityOnHand ?? "0")),
        parLevel: parseFloat(String(b.parLevel ?? "0")),
      })),
      locations,
    });
  }
);

// PATCH /api/admin/inventory-balances/:id — forbidden outside bootstrap/importer/checkout
router.patch(
  "/admin/inventory-balances/:id",
  requireRole("global_admin", "admin"),
  async (_req, res): Promise<void> => {
    res.status(409).json({ error: forbiddenInventoryBalanceMutationMessage });
  }
);

// GET /api/shifts/inventory-template — modified to support ?locationId= for per-box qty
// (existing route below is updated in-place)

const shiftPrintAssignmentBody = z.object({
  locationId: z.number().int().positive(),
  receiptPrinterId: z.number().int().positive().nullable().optional(),
  expoPrinterId: z.number().int().positive().nullable().optional(),
  printExpoTickets: z.boolean().default(false),
}).strict();

router.put("/shifts/:id/print-assignment", requireRole("global_admin", "admin", "supervisor"), async (req, res): Promise<void> => {
  const tenantId = req.dbUser!.tenantId; const shiftId = Number(req.params.id);
  if (!tenantId || !Number.isInteger(shiftId)) { res.status(400).json({ error: "Tenant and valid shift are required" }); return; }
  const parsed = shiftPrintAssignmentBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Invalid shift printer assignment", details: parsed.error.issues }); return; }
  const [shift] = await db.select().from(labTechShiftsTable).where(and(eq(labTechShiftsTable.tenantId, tenantId), eq(labTechShiftsTable.id, shiftId))).limit(1);
  const [location] = await db.select().from(inventoryLocationsTable).where(and(eq(inventoryLocationsTable.tenantId, tenantId), eq(inventoryLocationsTable.id, parsed.data.locationId), eq(inventoryLocationsTable.isActive, true))).limit(1);
  if (!shift || !location) { res.status(404).json({ error: "Shift or location not found in this tenant" }); return; }
  const selectedIds = [parsed.data.receiptPrinterId, parsed.data.expoPrinterId].filter((id): id is number => Boolean(id));
  const printers = selectedIds.length ? await db.select().from(printPrintersTable).where(and(eq(printPrintersTable.tenantId, tenantId), inArray(printPrintersTable.id, selectedIds), eq(printPrintersTable.locationId, location.id), eq(printPrintersTable.routingScope, "location"), eq(printPrintersTable.isActive, true))) : [];
  const byId = new Map(printers.map(printer => [printer.id, printer]));
  if (parsed.data.receiptPrinterId && byId.get(parsed.data.receiptPrinterId)?.role !== "receipt") { res.status(400).json({ error: "Receipt printer must be an active receipt printer assigned to this location" }); return; }
  if (parsed.data.printExpoTickets && (!parsed.data.expoPrinterId || byId.get(parsed.data.expoPrinterId)?.role !== "expo")) { res.status(400).json({ error: "Expo ON requires an active expo printer assigned to this location" }); return; }
  const [assignment] = await db.insert(shiftPrintAssignmentsTable).values({ tenantId, shiftId, locationId: location.id, receiptPrinterId: parsed.data.receiptPrinterId ?? null, expoPrinterId: parsed.data.expoPrinterId ?? null, printExpoTickets: parsed.data.printExpoTickets, assignedByUserId: req.dbUser!.id }).onConflictDoUpdate({ target: [shiftPrintAssignmentsTable.tenantId, shiftPrintAssignmentsTable.shiftId], set: { locationId: location.id, receiptPrinterId: parsed.data.receiptPrinterId ?? null, expoPrinterId: parsed.data.expoPrinterId ?? null, printExpoTickets: parsed.data.printExpoTickets, assignedByUserId: req.dbUser!.id, updatedAt: new Date() } }).returning();
  await db.insert(auditLogsTable).values({ tenantId, actorId: req.dbUser!.id, actorEmail: req.dbUser!.email ?? "", actorRole: req.dbUser!.role, action: "SHIFT_PRINT_ASSIGNMENT_UPDATED", resourceType: "shift_print_assignment", resourceId: String(assignment.id), metadata: { shiftId, locationId: location.id, receiptPrinterId: assignment.receiptPrinterId, expoPrinterId: assignment.expoPrinterId, printExpoTickets: assignment.printExpoTickets } });
  res.json({ assignment });
});

router.get("/shifts/:id/print-assignment", requireRole("global_admin", "admin", "supervisor", "csr"), async (req, res): Promise<void> => {
  const tenantId = req.dbUser!.tenantId; const shiftId = Number(req.params.id);
  if (!tenantId || !Number.isInteger(shiftId)) { res.status(400).json({ error: "Tenant and valid shift are required" }); return; }
  const [assignment] = await db.select().from(shiftPrintAssignmentsTable).where(and(eq(shiftPrintAssignmentsTable.tenantId, tenantId), eq(shiftPrintAssignmentsTable.shiftId, shiftId))).limit(1);
  if (!assignment) { res.status(404).json({ error: "No printer assignment exists for this shift" }); return; }
  res.json({ assignment });
});

function hasLegacyCalculatedEnding(row: Pick<typeof shiftInventoryItemsTable.$inferSelect, "quantityStart" | "quantitySold" | "quantityEndActual">): boolean {
  return Number(row.quantityStart) === 0 && row.quantityEndActual !== null &&
    Number(row.quantitySold) > 0 && Number(row.quantityEndActual) === -Number(row.quantitySold);
}

const closeoutCorrectionQuantity = z.string().regex(/^\d{1,7}(\.\d{1,3})?$/);
const closeoutInventoryCorrection = z.object({
  reason: z.string().trim().min(10).max(500),
  counts: z.array(z.object({
    itemId: z.number().int().positive(),
    counted: closeoutCorrectionQuantity,
    opening: closeoutCorrectionQuantity.optional(),
  }).strict()).min(1).max(1000),
}).strict();

router.post("/shifts/:id/closeout-inventory-correction",
  requireRole("global_admin", "admin", "supervisor"),
  async (req, res): Promise<void> => {
    const shiftId = Number(req.params.id);
    const tenantId = req.authorizedTenantId;
    const parsed = closeoutInventoryCorrection.safeParse(req.body);
    if (!tenantId || !Number.isSafeInteger(shiftId) || shiftId < 1 || !parsed.success) {
      res.status(400).json({ error: "Enter verified inventory counts and a correction reason." }); return;
    }
    const { counts, reason } = parsed.data;
    if (new Set(counts.map(count => count.itemId)).size !== counts.length) {
      res.status(400).json({ error: "Enter one correction per inventory row." }); return;
    }
    const actor = req.dbUser!;
    const result = await db.transaction(async tx => {
      const [shift] = await tx.select().from(labTechShiftsTable)
        .where(and(eq(labTechShiftsTable.id, shiftId), eq(labTechShiftsTable.tenantId, tenantId)))
        .for("update").limit(1);
      if (!shift) return 404;
      if (shift.status !== "supervisor_pending" || !shift.clockedOutAt) return 409;
      const rows = await tx.select().from(shiftInventoryItemsTable)
        .where(and(eq(shiftInventoryItemsTable.shiftId, shiftId), eq(shiftInventoryItemsTable.rowType, "item"),
          inArray(shiftInventoryItemsTable.id, counts.map(count => count.itemId))))
        .for("update");
      const byId = new Map(rows.map(row => [row.id, row]));
      for (const count of counts) {
        const row = byId.get(count.itemId);
        if (!row) return 409;
        // The legacy fallback stored zero minus sales as if it were a count.
        const legacyEnding = hasLegacyCalculatedEnding(row);
        if (row.quantityEndActual !== null && !legacyEnding) return 409;
        if (legacyEnding !== (count.opening !== undefined)) return 409;
        if (count.opening !== undefined && Number(count.opening) < Number(row.quantitySold)) return 409;
      }
      for (const count of counts) {
        const row = byId.get(count.itemId)!;
        const expected = sql`(${count.opening ?? row.quantityStart}::numeric - coalesce(${shiftInventoryItemsTable.quantitySold}, 0))`;
        await tx.update(shiftInventoryItemsTable).set({
          quantityStart: count.opening ?? row.quantityStart,
          quantityEndActual: count.counted,
          quantityEnd: expected,
          discrepancy: sql`greatest(${expected} - ${count.counted}::numeric, 0)`,
          isFlagged: sql`${expected} > ${count.counted}::numeric`,
        }).where(and(eq(shiftInventoryItemsTable.id, count.itemId), eq(shiftInventoryItemsTable.shiftId, shiftId)));
      }
      await tx.insert(auditLogsTable).values({
        tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role,
        action: "SHIFT_CLOSEOUT_INVENTORY_CORRECTED", resourceType: "lab_tech_shift", resourceId: String(shiftId),
        metadata: { reason, corrections: counts.map(count => {
          const row = byId.get(count.itemId)!;
          return { ...count, previousOpening: row.quantityStart, previousCounted: row.quantityEndActual };
        }) },
      });
      return 200;
    });
    if (result !== 200) {
      res.status(result).json({ error: result === 404 ? "Shift not found" : "The shift or inventory rows no longer qualify for correction. Reload and review the recorded counts." }); return;
    }
    res.json({ corrected: counts.length });
  },
);

// ─── POST /api/shifts/:id/supervisor-checkout ─────────────────────────────────
// Supervisor confirms ending inventory and selects the product commission rate.
router.post(
  "/shifts/:id/supervisor-checkout",
  requireRole("global_admin", "admin", "supervisor"),
  async (req, res): Promise<void> => {
    const shiftId = parseInt(String(req.params.id), 10);
    if (isNaN(shiftId)) { res.status(400).json({ error: "Invalid shift ID" }); return; }

    const tenantId = req.authorizedTenantId!;
    const [shift] = await db
      .select()
      .from(labTechShiftsTable)
      .where(and(eq(labTechShiftsTable.id, shiftId), eq(labTechShiftsTable.tenantId, tenantId)))
      .limit(1);

    if (!shift) { res.status(404).json({ error: "Shift not found" }); return; }
    if (!["supervisor_pending", "finalized"].includes(shift.status)) {
      res.status(409).json({ error: `Shift is not pending supervisor review (status: ${shift.status})` });
      return;
    }

    const closeoutBody = z.object({
      tipPercent: z.union([z.literal(15), z.literal(16), z.literal(17), z.literal(18)]),
      supervisorReason: z.string().trim().max(500).optional(),
      confirmInventoryAccountability: z.boolean().optional().default(false),
      unavailableInventory: z.object({
        itemIds: z.array(z.number().int().positive()).min(1).max(1000)
          .refine(ids => new Set(ids).size === ids.length),
        reason: z.string().trim().min(10).max(500),
      }).strict().optional(),
      remainderPolicy: z.literal(CONTRACTOR_SHORTAGE_REMAINDER_POLICY).optional(),
    }).strict().safeParse(req.body);
    if (!closeoutBody.success) {
      res.status(400).json({ error: "Invalid closeout request", details: closeoutBody.error.issues });
      return;
    }
    const { tipPercent, supervisorReason, confirmInventoryAccountability, remainderPolicy, unavailableInventory } = closeoutBody.data;

    const supervisor = req.dbUser!;
    const idempotencyKey = `shift-closeout:${shift.tenantId}:${shiftId}`;
    type CloseoutOutcome =
      | { conflict: string; details?: unknown }
      | { shift: typeof labTechShiftsTable.$inferSelect | undefined; checkout: unknown; replayed: boolean };
    let outcome: CloseoutOutcome;
    try {
      outcome = await withSerializableRetry(() => db.transaction(async (tx) => {
      await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL SERIALIZABLE`);
      const [lockedShift] = await tx.select().from(labTechShiftsTable)
        .where(and(eq(labTechShiftsTable.tenantId, shift.tenantId), eq(labTechShiftsTable.id, shiftId)))
        .for("update").limit(1);
      const [existingPackage] = await tx.select().from(shiftCloseoutPackagesTable)
        .where(and(eq(shiftCloseoutPackagesTable.tenantId, shift.tenantId), eq(shiftCloseoutPackagesTable.shiftId, shiftId))).limit(1);
      if (existingPackage) {
        const snapshot = existingPackage.snapshotJson as { commissionPercent?: number; tipPercent?: number; supervisorReason?: string | null; inventoryReview?: { reason: string; items: Array<{ shiftInventoryItemId: number }> } | null };
        if ((snapshot.commissionPercent ?? snapshot.tipPercent) !== tipPercent) return { conflict: "SHIFT_CLOSEOUT_COMMISSION_CHANGED" as const };
        if (supervisorReason && snapshot.supervisorReason !== supervisorReason) return { conflict: "SHIFT_CLOSEOUT_REASON_CHANGED" as const };
        if (unavailableInventory && (
          snapshot.inventoryReview?.reason !== unavailableInventory.reason ||
          snapshot.inventoryReview.items.length !== unavailableInventory.itemIds.length ||
          !snapshot.inventoryReview.items.every(item => unavailableInventory.itemIds.includes(item.shiftInventoryItemId))
        )) return { conflict: "SHIFT_CLOSEOUT_INVENTORY_REVIEW_CHANGED" as const };
        return { shift: lockedShift, checkout: existingPackage.snapshotJson, replayed: true };
      }
      if (!lockedShift || lockedShift.status !== "supervisor_pending") return { conflict: "SHIFT_CLOSEOUT_STATE_CHANGED" as const };

      // Returns use the same tenant/order advisory locks. Holding them through
      // settlement makes the refund cutoff and its per-order commission
      // snapshots deterministic.
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock(${shift.tenantId}, ordered.id)
        FROM (SELECT id FROM orders WHERE tenant_id=${shift.tenantId} AND assigned_shift_id=${shiftId} ORDER BY id) ordered
      `);

      const stats = await computeShiftStats(shiftId, shift.tenantId, req, tx);
      const snapshotItems = await tx.select().from(shiftInventoryItemsTable)
        .where(eq(shiftInventoryItemsTable.shiftId, shiftId)).orderBy(asc(shiftInventoryItemsTable.displayOrder));
      if (!lockedShift.clockedOutAt) return { conflict: "SHIFT_CLOSEOUT_CLOCK_OUT_REQUIRED" as const };
      const inventoryAccountability = await loadShiftInventoryAccountability(tx, shift.tenantId, shiftId, lockedShift.clockedInAt, lockedShift.clockedOutAt);
      const { blockers } = inventoryAccountability;
      const legacyIds = new Set(snapshotItems.filter(hasLegacyCalculatedEnding).map(item => item.id));
      const unavailableIds = new Set(unavailableInventory?.itemIds);
      if (!inventoryExceptionMatches(blockers, unavailableIds, legacyIds)) return { conflict: "SHIFT_CLOSEOUT_INVENTORY_BLOCKED" as const, details: blockers };
      const inventoryReview = unavailableInventory
        ? { status: "pending", reason: unavailableInventory.reason, items: blockers }
        : null;
      const inventory = enrichInventoryWithSales(snapshotItems, stats.byItem).map(item =>
        unavailableIds.has(item.id) ? {
          ...item,
          quantityEndActual: item.quantityEndActual != null && item.quantityEndActual >= 0 ? item.quantityEndActual : null,
          discrepancy: null,
          isFlagged: true,
        } : item,
      );
      if (inventoryAccountability.lines.length && (
        !confirmInventoryAccountability || !supervisorReason || supervisorReason.trim().length < 10 || remainderPolicy !== CONTRACTOR_SHORTAGE_REMAINDER_POLICY
      )) return {
        conflict: "SHIFT_CLOSEOUT_INVENTORY_CONFIRMATION_REQUIRED" as const,
        details: { shortageTotal: inventoryAccountability.total, inventoryAccountability, requiredRemainderPolicy: CONTRACTOR_SHORTAGE_REMAINDER_POLICY },
      };
      const differenceAmount = Number(inventoryAccountability.total);
      const earnings = calculateShiftEarnings(await loadShiftEarningOrders(tx, shift.tenantId, shiftId), tipPercent as 15 | 16 | 17 | 18);
      const payoutCents = requiredNonNegativeMoneyCents(earnings.csrPayout, "csrPayout");
      const grossCommissionCents = requiredNonNegativeMoneyCents(earnings.commissionAmount, "commissionAmount");
      let commissionAvailableForRefunds = grossCommissionCents;
      let commissionRefundAdjustmentCents = 0n;
      const pendingAdjustmentResult = await tx.execute(sql`
        SELECT a.id,a.order_id AS "orderId",a.amount::text AS amount,
          COALESCE((SELECT sum(ap.amount)::numeric FROM shift_earning_adjustment_applications ap
            WHERE ap.tenant_id=a.tenant_id AND ap.adjustment_id=a.id),0)::text AS applied
        FROM commission_refund_adjustments a
        WHERE a.tenant_id=${shift.tenantId} AND a.csr_user_id=${lockedShift.techId}
        ORDER BY a.created_at,a.id FOR UPDATE OF a
      `);
      const pendingAdjustmentRows = Array.isArray(pendingAdjustmentResult)
        ? pendingAdjustmentResult as Array<Record<string, unknown>>
        : ((pendingAdjustmentResult as { rows?: Array<Record<string, unknown>> }).rows ?? []);
      const refundAdjustmentApplications: Array<{ adjustmentId: number; orderId: number; amount: string; sourceKey: string }> = [];
      for (const row of pendingAdjustmentRows) {
        const obligation = requiredNonNegativeMoneyCents(row.amount, "commissionRefundAdjustment.amount");
        const applied = requiredNonNegativeMoneyCents(row.applied, "commissionRefundAdjustment.applied");
        if (applied > obligation) throw new ShiftCloseoutConflictError("SHIFT_CLOSEOUT_REFUND_ADJUSTMENT_INCONSISTENT");
        const remaining = obligation - applied;
        const amount = remaining < commissionAvailableForRefunds ? remaining : commissionAvailableForRefunds;
        if (amount <= 0n) continue;
        const adjustmentId = Number(row.id);
        const orderId = Number(row.orderId);
        refundAdjustmentApplications.push({ adjustmentId, orderId, amount: formatMoneyCents(amount), sourceKey: `commission-refund:${adjustmentId}:shift:${shiftId}` });
        commissionRefundAdjustmentCents += amount;
        commissionAvailableForRefunds -= amount;
      }
      const payoutAfterRefundAdjustmentsCents = payoutCents - commissionRefundAdjustmentCents;
      const netCommissionAfterRefundAdjustmentsCents = grossCommissionCents - commissionRefundAdjustmentCents;
      const differenceCents = requiredNonNegativeMoneyCents(differenceAmount, "differenceAmount");
      const priorInventoryResult = await tx.execute(sql`
        SELECT a.id,a.original_amount::text AS amount,
          coalesce((SELECT sum(ap.amount) FROM contractor_inventory_adjustment_applications ap
            WHERE ap.tenant_id=a.tenant_id AND ap.adjustment_id=a.id),0)::text AS applied
        FROM contractor_inventory_adjustments a
        WHERE a.tenant_id=${shift.tenantId} AND a.csr_user_id=${lockedShift.techId}
        ORDER BY a.created_at,a.id FOR UPDATE OF a
      `);
      const priorInventoryRows = Array.isArray(priorInventoryResult)
        ? priorInventoryResult as Array<Record<string, unknown>>
        : ((priorInventoryResult as { rows?: Array<Record<string, unknown>> }).rows ?? []);
      let priorInventoryRemainderCents = 0n;
      for (const row of priorInventoryRows) {
        const original = requiredNonNegativeMoneyCents(row.amount, "contractorInventoryAdjustment.amount");
        const applied = requiredNonNegativeMoneyCents(row.applied, "contractorInventoryAdjustment.applied");
        if (applied > original) throw new ShiftCloseoutConflictError("SHIFT_CLOSEOUT_INVENTORY_ADJUSTMENT_INCONSISTENT");
        priorInventoryRemainderCents += original - applied;
      }
      const offsets = applyAccountabilityOffsets(
        formatMoneyCents(payoutAfterRefundAdjustmentsCents),
        formatMoneyCents(priorInventoryRemainderCents),
        formatMoneyCents(differenceCents),
      );
      let priorOffsetAvailable = requiredNonNegativeMoneyCents(offsets.priorOffsetApplied, "priorOffsetApplied");
      const inventoryAdjustmentApplications: Array<{ adjustmentId: number; amount: string; sourceKey: string }> = [];
      for (const row of priorInventoryRows) {
        if (priorOffsetAvailable <= 0n) break;
        const original = requiredNonNegativeMoneyCents(row.amount, "contractorInventoryAdjustment.amount");
        const applied = requiredNonNegativeMoneyCents(row.applied, "contractorInventoryAdjustment.applied");
        const remaining = original - applied;
        const amount = remaining < priorOffsetAvailable ? remaining : priorOffsetAvailable;
        if (amount > 0n) inventoryAdjustmentApplications.push({ adjustmentId: Number(row.id), amount: formatMoneyCents(amount), sourceKey: `inventory-accountability:${Number(row.id)}:shift:${shiftId}` });
        priorOffsetAvailable -= amount;
      }
      const cashResult = await tx.execute(sql`
        SELECT coalesce(sum(case
          when entry_type in ('cash_refund','cash_removal') then -abs(amount)
          when entry_type in ('cash_sale_closeout','cash_addition') then abs(amount)
          else amount end),0)::text AS accountable
        FROM cash_ledger_entries WHERE tenant_id=${shift.tenantId} AND shift_id=${shiftId}
      `);
      const cashRows = Array.isArray(cashResult) ? cashResult as Array<Record<string, unknown>> : ((cashResult as { rows?: Array<Record<string, unknown>> }).rows ?? []);
      const accountableCashCents = requiredMoneyCents(cashRows[0]?.accountable ?? "0", "accountableCash");
      const openingCashCents = requiredNonNegativeMoneyCents(lockedShift.cashBankStart, "cashBankStart");
      if (lockedShift.cashBankEndReported == null) return { conflict: "SHIFT_CLOSEOUT_CASH_COUNT_REQUIRED" as const };
      const countedCashCents = requiredNonNegativeMoneyCents(lockedShift.cashBankEndReported, "cashBankEndReported");
      const expectedCashCents = openingCashCents + accountableCashCents;
      const cashVarianceCents = countedCashCents - expectedCashCents;
      const depositCents = countedCashCents > openingCashCents ? countedCashCents - openingCashCents : 0n;
      const closeoutLines = [
        { kind: "product_commission", label: "Product commission", amount: earnings.commissionAmount },
        { kind: "commission_refund_adjustment", label: "Prior refund commission adjustment", amount: formatMoneyCents(-commissionRefundAdjustmentCents) },
        { kind: "customer_tip", label: "Customer tips (100% to CSR)", amount: earnings.customerTips },
        { kind: "csr_delivery", label: "CSR delivery earnings (80%)", amount: earnings.csrDeliveryEarnings },
        { kind: "house_delivery", label: "House delivery share (20%)", amount: earnings.houseDeliveryShare },
        { kind: "uber_provider_delivery", label: "Uber Direct provider fee (100%)", amount: earnings.uberProviderDelivery },
        { kind: "contractor_inventory_offset", label: "Inventory accountability offset", amount: formatMoneyCents(-(requiredNonNegativeMoneyCents(offsets.priorOffsetApplied, "priorOffsetApplied") + requiredNonNegativeMoneyCents(offsets.currentOffsetApplied, "currentOffsetApplied"))) },
      ];
      const restockPlan = await loadShiftRestockPlan(tx, shift.tenantId, lockedShift.boxAssignmentId, snapshotItems);
      const checkout = {
        restockPlan,
        shiftId, tenantId: shift.tenantId, csrUserId: lockedShift.techId,
        commissionBasis: earnings.commissionBasis, commissionPercent: tipPercent, commissionAmount: earnings.commissionAmount,
        commissionRefundAdjustment: formatMoneyCents(commissionRefundAdjustmentCents),
        commissionNetAfterRefundAdjustments: formatMoneyCents(netCommissionAfterRefundAdjustmentsCents),
        customerTips: earnings.customerTips, csrDeliveryEarnings: earnings.csrDeliveryEarnings,
        houseDeliveryShare: earnings.houseDeliveryShare, uberProviderDelivery: earnings.uberProviderDelivery,
        csrPayoutBeforeAdjustments: earnings.csrPayout,
        payoutAfterRefundAdjustments: formatMoneyCents(payoutAfterRefundAdjustmentsCents),
        inventoryAccountability: { ...inventoryAccountability, ...offsets },
        inventoryReview,
        shortageAdjustment: formatMoneyCents(-differenceCents), finalCsrPayout: offsets.netPayout, closeoutLines,
        supervisorReason: inventoryAccountability.lines.length ? supervisorReason!.trim() : null,
        differenceAmount: moneyNumber(differenceCents),
        cashReconciliation: {
          openingBank: formatMoneyCents(openingCashCents), accountableCash: formatMoneyCents(accountableCashCents),
          expectedCash: formatMoneyCents(expectedCashCents), countedCash: formatMoneyCents(countedCashCents),
          variance: formatMoneyCents(cashVarianceCents), depositAmount: formatMoneyCents(depositCents),
          excludesContractorPayoutAndInventoryOffsets: true,
        },
        cashBankStart: moneyNumber(openingCashCents), cashBankEndReported: moneyNumber(countedCashCents),
        depositAmount: moneyNumber(depositCents), newCashBalance: moneyNumber(countedCashCents),
        paymentTotals: stats.paymentTotals,
        commissionRule: { kind: "supervisor_selected_percentage", rate: tipPercent / 100, basis: "net_shift_sales", exclusions: ["employee_sales", "customer_tips", "delivery_fees", "sales_tax", "general_queue", "refunded_amounts", "comp"], customerCharge: false },
        inventory, flaggedItems: inventory.filter(item => item.isFlagged), orderCount: stats.orderCount,
      };
      const [pkg] = await tx.insert(shiftCloseoutPackagesTable).values({
        tenantId: shift.tenantId, shiftId, locationId: null, supervisorUserId: supervisor.id,
        idempotencyKey, snapshotJson: checkout, sourceMaxUpdatedAt: new Date(),
      }).returning();
      let currentInventoryAdjustment: typeof contractorInventoryAdjustmentsTable.$inferSelect | undefined;
      if (inventoryAccountability.lines.length) {
        [currentInventoryAdjustment] = await tx.insert(contractorInventoryAdjustmentsTable).values({
          tenantId: shift.tenantId, sourceCloseoutPackageId: pkg.id, sourceShiftId: shiftId, csrUserId: lockedShift.techId,
          originalAmount: inventoryAccountability.total, reason: supervisorReason!.trim(), remainderPolicy: CONTRACTOR_SHORTAGE_REMAINDER_POLICY,
          confirmedByUserId: supervisor.id,
          metadata: { lineCount: inventoryAccountability.lines.length, rate: "0.800000", customerSale: false, salesTax: false },
        }).returning();
        const shortageRows = [];
        for (const line of inventoryAccountability.lines) {
          const movement = await postInventoryMovement(tx, {
            tenantId: shift.tenantId, actor: { id: supervisor.id, email: supervisor.email, role: supervisor.role },
            entityType: "catalog", itemId: line.catalogItemId, locationId: line.locationId,
            movementType: "shrinkage", quantity: line.missingQuantity, sourceType: "shift_inventory_shortage",
            sourceId: String(currentInventoryAdjustment.id), reasonCode: "contractor_inventory_shortage", reasonText: supervisorReason!.trim(),
            idempotencyKey: `shift-shortage:${shift.tenantId}:${shiftId}:${line.shiftInventoryItemId}`,
            correlationId: idempotencyKey,
          });
          shortageRows.push({
            tenantId: shift.tenantId, closeoutPackageId: pkg.id, adjustmentId: currentInventoryAdjustment.id,
            shiftId, csrUserId: lockedShift.techId, shiftInventoryItemId: line.shiftInventoryItemId,
            catalogItemId: line.catalogItemId, locationId: line.locationId, inventoryMovementId: movement.id,
            itemNameSnapshot: line.itemName, unitOfMeasureSnapshot: line.unitOfMeasure,
            openingQuantity: line.openingQuantity, nonSaleMovementDelta: line.nonSaleMovementDelta,
            recordedSalesQuantity: line.recordedSalesQuantity, expectedQuantity: line.expectedQuantity,
            countedQuantity: line.countedQuantity, missingQuantity: line.missingQuantity,
            retailPriceSnapshot: line.retailPrice, discountRate: line.discountRate,
            unitReplacementValue: line.unitReplacementValue, lineTotal: line.lineTotal,
          });
        }
        await tx.insert(shiftInventoryShortageLinesTable).values(shortageRows);
      }
      await tx.insert(commissionSnapshotsTable).values({
        tenantId: shift.tenantId, closeoutPackageId: pkg.id, shiftId, csrUserId: lockedShift.techId,
        qualifyingSales: earnings.commissionBasis, commissionBasis: earnings.commissionBasis,
        commissionRate: (tipPercent / 100).toFixed(6), adjustments: formatMoneyCents(-commissionRefundAdjustmentCents),
        commissionAmount: earnings.commissionAmount,
        ruleSnapshot: checkout.commissionRule,
      });
      if (earnings.orderCommissions.length) await tx.insert(shiftCommissionOrderSnapshotsTable).values(earnings.orderCommissions.map(item => ({
        tenantId: shift.tenantId, closeoutPackageId: pkg.id, shiftId, csrUserId: lockedShift.techId,
        orderId: item.orderId, commissionBasis: item.commissionBasis, commissionRate: item.commissionRate, commissionAmount: item.commissionAmount,
      })));
      await tx.insert(shiftEarningLinesTable).values([
        { tenantId: shift.tenantId, closeoutPackageId: pkg.id, shiftId, csrUserId: lockedShift.techId, kind: "product_commission", amount: earnings.commissionAmount, sourceKey: `shift:${shiftId}:product_commission`, sourceOrderId: null, metadata: { basis: earnings.commissionBasis, rate: (tipPercent / 100).toFixed(6) } },
        ...earnings.lines.map(line => ({ tenantId: shift.tenantId, closeoutPackageId: pkg.id, shiftId, csrUserId: lockedShift.techId, ...line })),
        ...refundAdjustmentApplications.map(adjustment => ({ tenantId: shift.tenantId, closeoutPackageId: pkg.id, shiftId, csrUserId: lockedShift.techId, kind: "commission_refund_adjustment", amount: adjustment.amount, sourceKey: adjustment.sourceKey, sourceOrderId: adjustment.orderId, metadata: { adjustmentId: adjustment.adjustmentId, direction: "deduction_from_commission" } })),
      ]);
      if (refundAdjustmentApplications.length) await tx.insert(shiftEarningAdjustmentApplicationsTable).values(refundAdjustmentApplications.map(adjustment => ({
        tenantId: shift.tenantId, adjustmentId: adjustment.adjustmentId, closeoutPackageId: pkg.id, shiftId, csrUserId: lockedShift.techId,
        amount: adjustment.amount, sourceKey: adjustment.sourceKey,
      })));
      if (inventoryAdjustmentApplications.length) await tx.insert(contractorInventoryAdjustmentApplicationsTable).values(inventoryAdjustmentApplications.map(application => ({
        tenantId: shift.tenantId, adjustmentId: application.adjustmentId, appliedCloseoutPackageId: pkg.id,
        appliedShiftId: shiftId, csrUserId: lockedShift.techId, amount: application.amount, sourceKey: application.sourceKey,
      })));
      if (currentInventoryAdjustment && requiredNonNegativeMoneyCents(offsets.currentOffsetApplied, "currentOffsetApplied") > 0n) {
        await tx.insert(contractorInventoryAdjustmentApplicationsTable).values({
          tenantId: shift.tenantId, adjustmentId: currentInventoryAdjustment.id, appliedCloseoutPackageId: pkg.id,
          appliedShiftId: shiftId, csrUserId: lockedShift.techId, amount: offsets.currentOffsetApplied,
          sourceKey: `inventory-accountability:${currentInventoryAdjustment.id}:shift:${shiftId}`,
        });
      }
      const [finalized] = await tx.update(labTechShiftsTable).set({
        status: "finalized", tipPercentSelected: String(tipPercent), tipAmount: earnings.customerTips,
        csrDeliveryEarnings: earnings.csrDeliveryEarnings,
        differenceAmount: formatMoneyCents(differenceCents), depositAmount: formatMoneyCents(depositCents),
        supervisorId: supervisor.id, supervisorConfirmedAt: new Date(), summary: checkout,
      }).where(and(eq(labTechShiftsTable.tenantId, shift.tenantId), eq(labTechShiftsTable.id, shiftId), eq(labTechShiftsTable.status, "supervisor_pending"))).returning();
      if (!finalized) throw new ShiftCloseoutConflictError("SHIFT_CLOSEOUT_STATE_CHANGED");
      await tx.insert(auditLogsTable).values({ tenantId: shift.tenantId, actorId: supervisor.id, actorEmail: supervisor.email ?? "", actorRole: supervisor.role, action: "SHIFT_CLOSEOUT_PACKAGE_FINALIZED", resourceType: "shift_closeout_package", resourceId: String(pkg.id), metadata: { shiftId, idempotencyKey, commissionSnapshot: true, commissionAmount: earnings.commissionAmount, commissionRefundAdjustment: formatMoneyCents(commissionRefundAdjustmentCents), customerTips: earnings.customerTips, csrDeliveryEarnings: earnings.csrDeliveryEarnings, houseDeliveryShare: earnings.houseDeliveryShare, uberProviderDelivery: earnings.uberProviderDelivery, inventoryShortageAmount: inventoryAccountability.total, inventoryOffsetApplied: formatMoneyCents(requiredNonNegativeMoneyCents(offsets.priorOffsetApplied, "priorOffsetApplied") + requiredNonNegativeMoneyCents(offsets.currentOffsetApplied, "currentOffsetApplied")), inventoryOffsetRemainder: offsets.totalRemainder, inventoryRemainderPolicy: offsets.remainderPolicy, supervisorReason: inventoryAccountability.lines.length ? supervisorReason!.trim() : null, inventoryReview, cashDepositExcludesPayoutOffsets: true } });
      return { shift: finalized, checkout, replayed: false };
      }));
    } catch (error) {
      if (error instanceof ShiftCloseoutSerializationError) {
        res.status(409).json({ error: "SHIFT_CLOSEOUT_RETRY_REQUIRED", message: "Another closeout changed this shift. Refresh and retry." });
        return;
      }
      if (error instanceof ShiftCloseoutConflictError) {
        res.status(409).json({ error: error.code });
        return;
      }
      throw error;
    }
    if ("conflict" in outcome) { res.status(409).json({ error: outcome.conflict, details: outcome.details }); return; }
    if (!outcome.replayed) {
      const checkout = outcome.checkout as Pick<FinalizedDepositFigures, "paymentTotals" | "restockPlan"> & { commissionBasis: string; commissionPercent: number; commissionAmount: string; cashReconciliation: Pick<FinalizedDepositFigures, "openingBank" | "accountableCash" | "expectedCash" | "countedCash" | "variance" | "depositAmount"> };
      await printShiftDocuments(
        { tenantId: outcome.shift?.tenantId ?? null, shiftId, operatorUserId: supervisor.id },
        { kind: "supervisor_checkout", figures: {
          eligibleSales: checkout.commissionBasis, commissionPercent: checkout.commissionPercent, commissionAmount: checkout.commissionAmount,
          paymentTotals: checkout.paymentTotals, restockPlan: checkout.restockPlan, ...checkout.cashReconciliation,
        } },
      );
    }
    res.json(outcome);
  }
);

// ─── GET /api/shifts/:id/restock-slip ────────────────────────────────────────
// Computes which items need restocking based on actual ending counts vs par level.
// Available immediately after clock-out (quantityEndActual recorded).
router.get(
  "/shifts/:id/restock-slip",
  requireRole("global_admin", "admin"),
  async (req, res): Promise<void> => {
    const shiftId = parseInt(String(req.params.id), 10);
    if (isNaN(shiftId)) { res.status(400).json({ error: "Invalid shift ID" }); return; }

    const [shift] = await db
      .select()
      .from(labTechShiftsTable)
      // Tenant-scoped: another tenant's shift id is indistinguishable from a missing one.
      .where(and(eq(labTechShiftsTable.tenantId, req.authorizedTenantId!), eq(labTechShiftsTable.id, shiftId)))
      .limit(1);
    if (!shift) { res.status(404).json({ error: "Shift not found" }); return; }

    const shiftItems = await db
      .select()
      .from(shiftInventoryItemsTable)
      .where(eq(shiftInventoryItemsTable.shiftId, shiftId))
      .orderBy(asc(shiftInventoryItemsTable.displayOrder));

    // Pull par levels from inventory templates
    const templateIds = shiftItems
      .filter(i => i.templateItemId != null)
      .map(i => i.templateItemId as number);

    const templates = templateIds.length
      ? await db
          .select({ id: inventoryTemplatesTable.id, parLevel: inventoryTemplatesTable.parLevel })
          .from(inventoryTemplatesTable)
          .where(
            templateIds.length === 1
              ? eq(inventoryTemplatesTable.id, templateIds[0])
              : sql`${inventoryTemplatesTable.id} = ANY(${sql.raw(`ARRAY[${templateIds.join(",")}]::int[]`)})`
          )
      : [];

    const parMap = new Map(templates.map(t => [t.id, parseFloat(String(t.parLevel ?? 0))]));

    const restockItems: {
      templateItemId: number | null;
      sectionName: string | null;
      itemName: string;
      unitType: string;
      parLevel: number;
      actualEndingQty: number;
      restockQty: number;
    }[] = [];

    for (const item of shiftItems) {
      if (item.rowType !== "item") continue;

      const parLevel = item.templateItemId ? (parMap.get(item.templateItemId) ?? 0) : 0;
      if (parLevel <= 0) continue;

      const actualEnding = item.quantityEndActual != null
        ? parseFloat(String(item.quantityEndActual))
        : null;

      if (actualEnding === null || !Number.isFinite(actualEnding) || actualEnding < 0) continue;

      const restockQty = Math.max(0, parLevel - actualEnding);
      if (restockQty === 0) continue;

      restockItems.push({
        templateItemId: item.templateItemId,
        sectionName: item.sectionName,
        itemName: item.itemName,
        unitType: item.unitType ?? "#",
        parLevel,
        actualEndingQty: actualEnding,
        restockQty: Math.round(restockQty * 1000) / 1000,
      });
    }

    res.json({
      shiftId,
      generatedAt: new Date().toISOString(),
      totalItemsNeedingRestock: restockItems.length,
      items: restockItems,
    });
  }
);

// ─── POST /api/shifts/:id/restock-slip/print ─────────────────────────────────
// Prints the shift's restock list as a full-page INVENTORY_STOCK_LIST job on
// the printer routed for the shift's location, through its authenticated
// bridge. The shift must belong to the caller's tenant.
router.post(
  "/shifts/:id/restock-slip/print",
  requireRole("global_admin", "admin"),
  async (req, res): Promise<void> => {
    const shiftId = parseInt(String(req.params.id), 10);
    if (!Number.isInteger(shiftId) || shiftId <= 0) { res.status(400).json({ error: "Invalid shift ID" }); return; }
    const tenantId = req.authorizedTenantId!;

    const { loadShiftDocumentContext, loadShiftInventoryRows, queueRestockList } = await import("../lib/print/shiftDocuments");
    const { restockQuantity } = await import("../lib/print/documents");
    const ctx = await loadShiftDocumentContext(tenantId, shiftId);
    if (!ctx) { res.status(404).json({ error: "Shift not found" }); return; }

    const needCount = (await loadShiftInventoryRows(shiftId)).filter((row) => restockQuantity(row) > 0).length;
    if (needCount === 0) {
      res.json({ ok: true, printed: false, message: "No items need restocking", shiftId });
      return;
    }

    const result = await queueRestockList(ctx, `${req.dbUser!.id}:${Date.now()}`);
    if (result.status !== "queued") {
      res.status(503).json({ ok: false, printed: false, error: result.status === "no-route" ? result.reason : "Duplicate print request", shiftId });
      return;
    }
    const { dispatchJob } = await import("../lib/printService");
    await dispatchJob(result.job, result.printer).catch(() => {});
    const [finalJob] = await db.select().from(printJobsTable)
      .where(and(eq(printJobsTable.tenantId, tenantId), eq(printJobsTable.id, result.job.id))).limit(1);

    await writeAuditLog({
      actorId: req.dbUser!.id,
      actorEmail: req.dbUser!.email,
      actorRole: req.dbUser!.role,
      action: "shift.restock_list_printed",
      tenantId,
      resourceType: "lab_tech_shift",
      resourceId: String(shiftId),
      metadata: { printJobId: result.job.id, printerId: result.printer.id, routeSource: result.source, itemCount: needCount },
      ipAddress: getClientIp(req),
    });

    const printed = finalJob?.status === "printed";
    res.status(printed ? 200 : 502).json({
      ok: printed, printed, jobId: result.job.id, status: finalJob?.status ?? "unknown", itemCount: needCount, shiftId,
      error: printed ? undefined : finalJob?.errorMessage ?? "Restock list did not print",
    });
  }
);

// ─── GET /api/shifts/pending-supervisor ───────────────────────────────────────
// Returns all shifts awaiting supervisor checkout.
router.get(
  "/shifts/pending-supervisor",
  requireRole("global_admin", "admin", "supervisor"),
  async (req, res): Promise<void> => {
    const tenantId = req.authorizedTenantId!;
    const shifts = await db
      .select()
      .from(labTechShiftsTable)
      .where(and(eq(labTechShiftsTable.tenantId, tenantId), eq(labTechShiftsTable.status, "supervisor_pending")))
      .orderBy(desc(labTechShiftsTable.clockedOutAt));

    const result = await Promise.all(
      shifts.map(async shift => {
        const [u] = await db
          .select({ firstName: usersTable.firstName, lastName: usersTable.lastName, email: usersTable.email })
          .from(usersTable)
          .where(eq(usersTable.id, shift.techId))
          .limit(1);
        const stats = await computeShiftStats(shift.id, shift.tenantId ?? null, req);
        const inventoryAccountability = shift.clockedOutAt
          ? await loadShiftInventoryAccountability(db, tenantId, shift.id, shift.clockedInAt, shift.clockedOutAt)
          : { lines: [], blockers: [{ shiftInventoryItemId: 0, itemName: "Shift", code: "SHIFT_CLOSEOUT_CLOCK_OUT_REQUIRED", message: "Clock out before supervisor review." }], total: "0.00" };
        const commissionBasis = calculateShiftEarnings(await loadShiftEarningOrders(db, tenantId, shift.id), 15).commissionBasis;
        const negativeEndingIds = inventoryAccountability.blockers
          .filter(blocker => blocker.code === "INVALID_QUANTITY" && blocker.message.startsWith("countedQuantity "))
          .map(blocker => blocker.shiftInventoryItemId);
        const legacyRows = negativeEndingIds.length
          ? await db.select().from(shiftInventoryItemsTable).where(and(
              eq(shiftInventoryItemsTable.shiftId, shift.id), inArray(shiftInventoryItemsTable.id, negativeEndingIds),
            ))
          : [];
        const legacyIds = new Set(legacyRows.filter(hasLegacyCalculatedEnding).map(row => row.id));
        return {
          shiftId: shift.id,
          techName: u ? `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim() : "Unknown",
          techEmail: u?.email ?? "",
          clockedInAt: shift.clockedInAt,
          clockedOutAt: shift.clockedOutAt,
          cashBankStart: parseFloat(String(shift.cashBankStart ?? 0)),
          cashBankEndReported: parseFloat(String(shift.cashBankEndReported ?? 0)),
          paymentTotals: stats.paymentTotals,
          totalRevenue: stats.totalRevenue,
          commissionBasis,
          inventoryAccountability,
          deferrableInventoryItemIds: inventoryAccountability.blockers.filter(blocker =>
            isDeferrableInventoryBlocker(blocker, legacyIds),
          ).map(blocker => blocker.shiftInventoryItemId),
          inventoryCorrections: inventoryAccountability.blockers.filter(blocker =>
            isUnavailableCountBlocker(blocker, legacyIds),
          ).map(blocker => ({ itemId: blocker.shiftInventoryItemId, itemName: blocker.itemName,
            openingRequired: legacyIds.has(blocker.shiftInventoryItemId) })),
        };
      })
    );

    res.json({ pendingShifts: result });
  }
);


const ShiftReceiptKind = z.enum(["beginning_inventory", "ending_inventory", "shift_sales", "restocking", "deposit", "supervisor_checkout"]);

async function buildShiftOperationsReceipt(tenantId: number, shiftId: number, kind: z.infer<typeof ShiftReceiptKind>) {
  const [shift] = await db.select().from(labTechShiftsTable).where(and(eq(labTechShiftsTable.tenantId, tenantId), eq(labTechShiftsTable.id, shiftId))).limit(1);
  if (!shift) return null;
  const stats = await computeShiftStats(shiftId, shift.tenantId ?? null);
  const items = await db.select().from(shiftInventoryItemsTable).where(eq(shiftInventoryItemsTable.shiftId, shiftId)).orderBy(asc(shiftInventoryItemsTable.displayOrder));
  const inventory = enrichInventoryWithSales(items, stats.byItem);
  const summary = shift.summary as Record<string, unknown> | null;
  return {
    kind,
    tenantId,
    shiftId,
    boxAssignmentId: shift.boxAssignmentId,
    generatedAt: new Date().toISOString(),
    beginningInventory: inventory.map(i => ({ catalogItemId: i.catalogItemId, itemName: i.itemName, quantityStart: i.quantityStart, unitType: i.unitType })),
    endingInventory: inventory.map(i => ({ catalogItemId: i.catalogItemId, itemName: i.itemName, expectedEnding: i.quantityEnd ?? i.quantityStart - i.quantitySold, countedEnding: i.quantityEndActual, variance: i.discrepancy })),
    sales: { orderCount: stats.orderCount, totalRevenue: stats.totalRevenue, paymentTotals: stats.paymentTotals },
    deposit: { cashBankStart: parseFloat(String(shift.cashBankStart ?? 0)), cashBankEndReported: parseFloat(String(shift.cashBankEndReported ?? 0)), depositAmount: shift.depositAmount != null ? parseFloat(String(shift.depositAmount)) : null },
    supervisor: {
      supervisorId: shift.supervisorId,
      supervisorConfirmedAt: shift.supervisorConfirmedAt,
      commissionPercent: summary?.commissionPercent ?? null,
      commissionAmount: summary?.commissionAmount ?? null,
      customerTips: summary?.customerTips ?? (shift.tipAmount != null ? String(shift.tipAmount) : null),
      csrDeliveryEarnings: summary?.csrDeliveryEarnings ?? String(shift.csrDeliveryEarnings ?? "0.00"),
      houseDeliveryShare: summary?.houseDeliveryShare ?? null,
      uberProviderDelivery: summary?.uberProviderDelivery ?? null,
      finalCsrPayout: summary?.finalCsrPayout ?? null,
      closeoutLines: summary?.closeoutLines ?? [],
      differenceAmount: shift.differenceAmount != null ? parseFloat(String(shift.differenceAmount)) : null,
    },
    summary,
  };
}

// GET /api/shifts/:id/receipts/:kind — six required closeout/operations receipts as JSON payloads.
router.get("/shifts/:id/receipts/:kind", requireRole("global_admin", "admin", "supervisor", "csr"), async (req, res): Promise<void> => {
  const tenantId = req.authorizedTenantId!;
  const shiftId = Number(req.params.id);
  const kind = ShiftReceiptKind.safeParse(req.params.kind);
  if (!Number.isInteger(shiftId) || shiftId <= 0 || !kind.success) { res.status(400).json({ error: "Invalid shift receipt request" }); return; }
  if (normalizeRole(req.dbUser!.role) === "csr") {
    if (kind.data !== "beginning_inventory") { res.status(403).json({ error: "Supervisor access required" }); return; }
    const [ownShift] = await db.select({ id: labTechShiftsTable.id }).from(labTechShiftsTable)
      .where(and(eq(labTechShiftsTable.tenantId, tenantId), eq(labTechShiftsTable.id, shiftId),
        eq(labTechShiftsTable.techId, req.dbUser!.id))).limit(1);
    if (!ownShift) { res.status(404).json({ error: "Shift not found" }); return; }
    const items = await db.select({
      catalogItemId: shiftInventoryItemsTable.catalogItemId,
      itemName: shiftInventoryItemsTable.itemName,
      quantityStart: shiftInventoryItemsTable.quantityStart,
      unitType: shiftInventoryItemsTable.unitType,
    }).from(shiftInventoryItemsTable)
      .where(eq(shiftInventoryItemsTable.shiftId, ownShift.id))
      .orderBy(asc(shiftInventoryItemsTable.displayOrder));
    res.json({ receipt: { kind: kind.data, shiftId, beginningInventory: items } });
    return;
  }
  const receipt = await buildShiftOperationsReceipt(tenantId, shiftId, kind.data);
  if (!receipt) { res.status(404).json({ error: "Shift not found" }); return; }
  res.json({ receipt });
});

// POST /api/admin/inventory-transfers — forbidden outside bootstrap/importer/checkout
router.post("/admin/inventory-transfers", requireRole("global_admin", "admin"), async (_req, res): Promise<void> => {
  res.status(409).json({ error: forbiddenInventoryBalanceMutationMessage });
});

export default router;
