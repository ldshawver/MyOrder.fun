import { readSpeedHandoff } from "../payments/speedHandoff";
import { z } from "zod/v4";
import { isShiftOrderRoutable } from "../lib/orderRouting";
import { speedOrderGuestClerkId } from "../lib/speedOrderGuest";
import { Router, type IRouter } from "express";
import { and, asc, desc, eq, gt, ilike, inArray, or, sql } from "drizzle-orm";
import { adminSettingsTable, auditLogsTable, catalogItemsTable, csrBoxesTable, db, digitalCheckoutAttemptsTable, inventoryLocationsTable, labTechShiftsTable, tenantsTable, usersTable } from "@workspace/db";
import { requireAuth, loadDbUser, requireDbUser, requireApproved, writeAuditLog } from "../lib/auth";
import { publicCatalogEligibility } from "../lib/catalogEligibility";
import { logger } from "../lib/logger";
import { hasPermission, requirePermission } from "../lib/roles";
import { requireTenantContext } from "../lib/tenantContext";
import { SPEED_ORDER_DESIGNS_KEY, parseSpeedOrderDesign, parseSpeedOrderDesigns } from "../lib/speedOrderDesign";
import { SPEED_ORDER_SLOT_COUNT, SPEED_ORDER_PINS_KEY, SPEED_ORDER_RANK_WINDOW_DAYS, acceptSpeedOrderPins, parseSpeedOrderPins, selectHybridSpeedOrder, speedOrderSellableItem, type RankedSale, type SpeedOrderCatalogItem, type SpeedOrderPin } from "../lib/speedOrderTopNine";

const router: IRouter = Router();
const catalogColumns = {
  id: catalogItemsTable.id, name: catalogItemsTable.name, displayName: catalogItemsTable.displayName,
  alavontName: catalogItemsTable.alavontName, imageUrl: catalogItemsTable.imageUrl, displayImage: catalogItemsTable.displayImage,
  alavontImageUrl: catalogItemsTable.alavontImageUrl, price: catalogItemsTable.price, regularPrice: catalogItemsTable.regularPrice,
  compareAtPrice: catalogItemsTable.compareAtPrice, metadata: catalogItemsTable.metadata, isAvailable: catalogItemsTable.isAvailable,
};
function rows<T>(result: unknown): T[] { return Array.isArray(result) ? result as T[] : ((result as { rows?: T[] } | undefined)?.rows ?? []); }
function settings(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
// Speed Order is the in-store MyOrder register. It must not surface the
// separately managed WooCommerce catalogue, even when an external item is
// otherwise sellable.
const myOrderCatalogue = (tenantId: number) => and(
  eq(catalogItemsTable.tenantId, tenantId),
  eq(catalogItemsTable.isLocalAlavont, true),
  eq(catalogItemsTable.isWooManaged, false),
);

async function loadSellable(tenantId: number, ids: number[]): Promise<SpeedOrderCatalogItem[]> {
  if (!ids.length) return [];
  const found = await db.select(catalogColumns).from(catalogItemsTable).where(and(myOrderCatalogue(tenantId), inArray(catalogItemsTable.id, ids), publicCatalogEligibility()));
  return found.flatMap(row => { const item = speedOrderSellableItem(row); return item ? [item] : []; });
}

async function paidUnitRankings(tenantId: number): Promise<RankedSale[]> {
  const result = rows<{ catalogItemId: number | string; units: number | string }>(await db.execute(sql`
    SELECT oi.catalog_item_id AS "catalogItemId", SUM(oi.quantity)::int AS units
    FROM order_items oi INNER JOIN orders o ON o.id = oi.order_id
    WHERE o.tenant_id = ${tenantId}
      AND o.created_at >= NOW() - (${SPEED_ORDER_RANK_WINDOW_DAYS} * INTERVAL '1 day')
      AND o.payment_status = 'paid'
      AND o.status NOT IN ('cancelled', 'voided', 'refunded')
      AND o.voided_at IS NULL AND o.cancelled_at IS NULL AND oi.quantity > 0
    GROUP BY oi.catalog_item_id ORDER BY units DESC, oi.catalog_item_id ASC LIMIT 40
  `));
  return result.flatMap(row => {
    const catalogItemId = Number(row.catalogItemId); const units = Number(row.units);
    return Number.isSafeInteger(catalogItemId) && catalogItemId > 0 && Number.isFinite(units) && units > 0 ? [{ catalogItemId, units }] : [];
  });
}

router.use("/speed-order", requireAuth, loadDbUser, requireDbUser, requireApproved, requireTenantContext);

// Minimal creator-only polling. Do not expose member details, tender state
// internals, provider IDs or authorization evidence to the staff register.
router.get("/speed-order/payment-attempts/:id", requirePermission("speed_order.use"), requirePermission("customers.view"), async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (typeof req.params.id !== "string" || !/^[1-9]\d{0,9}$/.test(req.params.id) || !Number.isSafeInteger(id) || id <= 0) { res.status(404).json({ error: "Payment handoff not found" }); return; }
  const actor = req.dbUser!;
  const tenantId = req.authorizedTenantId!;
  const [attempt] = await db.select().from(digitalCheckoutAttemptsTable).where(and(eq(digitalCheckoutAttemptsTable.tenantId, tenantId), eq(digitalCheckoutAttemptsTable.id, id))).limit(1);
  const handoff = readSpeedHandoff(attempt?.checkoutSnapshot);
  if (!attempt || !handoff || handoff.creatorUserId !== actor.id) { res.status(404).json({ error: "Payment handoff not found" }); return; }
  const expiresAt = (attempt.checkoutSnapshot as { quoteExpiresAt?: string }).quoteExpiresAt;
  const status = attempt.finalizedOrderId && attempt.state === "finalized" ? "paid"
    : attempt.state === "cancelled" ? "cancelled"
    : attempt.state === "prepared" && expiresAt && Date.parse(expiresAt) <= Date.now() ? "expired"
    : ["capturing", "captured", "reconciliation_required"].includes(attempt.state) ? "verification_pending"
    : "awaiting_payment";
  res.setHeader("Cache-Control", "no-store");
  res.json({ status, ...(status === "paid" ? { orderId: attempt.finalizedOrderId } : {}) });
});

// The creator may abandon an uninitiated request only. A consented/current
// request belongs to the buyer, and provider-started or ambiguous payments
// can only be reconciled/cancelled through the existing owner payment path.
router.post("/speed-order/payment-attempts/:id/abandon", requirePermission("speed_order.use"), requirePermission("customers.view"), async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (typeof req.params.id !== "string" || !/^[1-9]\d{0,9}$/.test(req.params.id) || !Number.isSafeInteger(id) || id <= 0) { res.status(404).json({ error: "Payment handoff not found" }); return; }
  const actor = req.dbUser!;
  const tenantId = req.authorizedTenantId!;
  const result = await db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${tenantId}, ${id})`);
    const [attempt] = await tx.select().from(digitalCheckoutAttemptsTable).where(and(eq(digitalCheckoutAttemptsTable.tenantId, tenantId), eq(digitalCheckoutAttemptsTable.id, id))).for("update").limit(1);
    const handoff = readSpeedHandoff(attempt?.checkoutSnapshot);
    if (!attempt || !handoff || handoff.creatorUserId !== actor.id) return { code: 404 as const };
    if (attempt.state === "cancelled") return { code: 200 as const };
    const expiresAt = Date.parse((attempt.checkoutSnapshot as { quoteExpiresAt?: string }).quoteExpiresAt ?? "");
    if (attempt.state !== "prepared" || attempt.providerOrderId || attempt.finalizedOrderId || (handoff.consentAt && !(Number.isFinite(expiresAt) && expiresAt <= Date.now()))) return { code: 409 as const };
    await tx.update(digitalCheckoutAttemptsTable).set({ state: "cancelled", failureClass: "staff_handoff_abandoned" }).where(eq(digitalCheckoutAttemptsTable.id, id));
    await tx.insert(auditLogsTable).values({ tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role, action: "SPEED_PAYMENT_HANDOFF_ABANDONED", resourceType: "digital_checkout_attempt", resourceId: String(id), metadata: {}, ipAddress: req.ip });
    return { code: 200 as const };
  });
  if (result.code !== 200) { res.status(result.code).json({ error: result.code === 404 ? "Payment handoff not found" : "Customer approval or payment already started; do not cancel from the register" }); return; }
  res.setHeader("Cache-Control", "no-store");
  res.json({ status: "cancelled" });
});

const NoSaleRequest = z.strictObject({ requestId: z.uuid() });
const NO_SALE_CLAIM = "NO_SALE_DRAWER_CLAIMED";

router.post("/speed-order/no-sale", requirePermission("speed_order.use"), async (req, res): Promise<void> => {
  const parsed = NoSaleRequest.safeParse(req.body);
  if (!parsed.success || !req.is("application/json") || !req.get("Authorization")?.startsWith("Bearer ")
    || req.get("Sec-Fetch-Site") === "cross-site") {
    res.status(400).json({ error: "Invalid No Sale request" });
    return;
  }

  const actor = req.dbUser!;
  const tenantId = req.authorizedTenantId!;
  const { requestId } = parsed.data;
  const { cashRegisterUsesDrawer, drawerPrinter, pulseRegisterDrawer } = await import("../lib/printService");
  const result = await db.transaction(async tx => {
    const shifts = await tx.select().from(labTechShiftsTable).where(and(
      eq(labTechShiftsTable.tenantId, tenantId), eq(labTechShiftsTable.techId, actor.id),
      eq(labTechShiftsTable.status, "active"),
    )).orderBy(asc(labTechShiftsTable.id)).limit(2).for("update");
    const [shift] = shifts;
    if (shifts.length !== 1 || !shift?.boxAssignmentId || !isShiftOrderRoutable({ ...shift, expectedTenantId: tenantId })) {
      return { error: "No Sale requires one active shift with an assigned register." } as const;
    }

    const [register] = await tx.select({ id: csrBoxesTable.id }).from(csrBoxesTable).where(and(
      eq(csrBoxesTable.tenantId, tenantId), eq(csrBoxesTable.slug, shift.boxAssignmentId), eq(csrBoxesTable.isActive, true),
    )).limit(1).for("update");
    if (!register) return { error: "The assigned register is unavailable." } as const;

    const [prior] = await tx.select({ id: auditLogsTable.id }).from(auditLogsTable).where(and(
      eq(auditLogsTable.tenantId, tenantId), eq(auditLogsTable.action, NO_SALE_CLAIM),
      or(
        and(eq(auditLogsTable.actorId, actor.id), eq(auditLogsTable.resourceId, requestId)),
        and(sql`${auditLogsTable.metadata}->>'registerId' = ${String(register.id)}`,
          sql`${auditLogsTable.createdAt} > now() - interval '15 seconds'`),
      ),
    )).orderBy(desc(auditLogsTable.id)).limit(1);
    if (prior) return { error: "A drawer request was already recorded. Check the drawer before trying again." } as const;

    const locations = await tx.select({ id: inventoryLocationsTable.id }).from(inventoryLocationsTable).where(and(
      eq(inventoryLocationsTable.tenantId, tenantId), eq(inventoryLocationsTable.csrBoxId, register.id),
      eq(inventoryLocationsTable.isActive, true),
    )).limit(2);
    if (locations.length !== 1) return { error: "The register needs one active location with a drawer route." } as const;

    const storage = (shift.setupJson as { cashStorage?: string } | null)?.cashStorage;
    const [settings] = storage == null ? await tx.select({ locations: adminSettingsTable.shiftLocationOptions })
      .from(adminSettingsTable).where(eq(adminSettingsTable.tenantId, tenantId)).limit(1) : [];
    const enabled = storage == null ? cashRegisterUsesDrawer(settings?.locations, shift.boxAssignmentId) : storage === "drawer";
    const printer = enabled ? await drawerPrinter(tenantId, locations[0]!.id, shift.id, { requireRegisterLocation: true }) : null;
    if (!printer) return { error: "No enabled drawer is assigned to this register." } as const;

    const [claim] = await tx.insert(auditLogsTable).values({
      tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role,
      action: NO_SALE_CLAIM, resourceType: "register_no_sale", resourceId: requestId,
      metadata: { registerId: register.id, shiftId: shift.id, printerId: printer.id }, ipAddress: req.ip ?? null,
    }).returning({ id: auditLogsTable.id });
    if (!claim) throw new Error("No Sale drawer claim was not recorded");
    return { printer, claimId: claim.id } as const;
  });

  if ("error" in result) { res.status(409).json({ error: result.error }); return; }
  const sent = await pulseRegisterDrawer(result.printer, result.claimId).catch(() => false);
  await writeAuditLog({
    tenantId, actorId: actor.id, actorEmail: actor.email, actorRole: actor.role,
    action: sent ? "NO_SALE_DRAWER_SENT" : "NO_SALE_DRAWER_UNCERTAIN", resourceType: "register_no_sale",
    resourceId: requestId, metadata: { claimId: result.claimId }, ipAddress: req.ip,
  });
  res.status(sent ? 200 : 502).json(sent ? { sent: true } : { error: "Drawer result unknown. Check the drawer before trying again." });
});

router.get(["/speed-order/top-nine", "/speed-order/top-twelve"], requirePermission("speed_order.use"), async (req, res): Promise<void> => {
  const tenantId = req.authorizedTenantId!;
  res.set("Cache-Control", "no-store");
  try {
    const [tenant] = await db.select({ settings: tenantsTable.settings }).from(tenantsTable).where(eq(tenantsTable.id, tenantId)).limit(1);
    if (!tenant) { res.status(404).json({ error: "Tenant not found" }); return; }
    const tenantSettings = settings(tenant.settings);
    const pins = parseSpeedOrderPins(tenantSettings[SPEED_ORDER_PINS_KEY]);
    const slotCount = req.path.endsWith("/top-nine") ? 9 : 12;
    const designs = parseSpeedOrderDesigns(tenantSettings[SPEED_ORDER_DESIGNS_KEY], slotCount);
    const ranked = await paidUnitRankings(tenantId);
    const catalog = await loadSellable(tenantId, [...new Set([...pins.map(pin => pin.catalogItemId), ...ranked.map(row => row.catalogItemId)])]);
    res.json({ windowDays: SPEED_ORDER_RANK_WINDOW_DAYS, canPin: await hasPermission(req.dbUser!, "speed_order.pin", tenantId), slots: selectHybridSpeedOrder({ ranked, pins, catalog }, slotCount).map(slot => ({ ...slot, design: designs[slot.slot] ?? null })) });
  } catch (error) { logger.error({ error, tenantId }, "Speed Order ranking failed"); res.status(500).json({ error: "Could not load Speed Order" }); }
});

const browseEligible = (tenantId: number) => and(
  myOrderCatalogue(tenantId),
  eq(catalogItemsTable.isAvailable, true),
  publicCatalogEligibility(),
  sql`nullif(btrim(${catalogItemsTable.alavontCategory}), '') is not null`,
);
const browseCategory = sql<string>`btrim(${catalogItemsTable.alavontCategory})`;
const BROWSE_PAGE_SIZE = 40;

router.get("/speed-order/categories", requirePermission("speed_order.use"), async (req, res): Promise<void> => {
  const tenantId = req.authorizedTenantId!;
  res.set("Cache-Control", "no-store");
  try {
    const categories = await db.selectDistinct({ name: browseCategory }).from(catalogItemsTable)
      .where(browseEligible(tenantId)).orderBy(browseCategory);
    res.json({ categories: categories.map(category => category.name) });
  } catch (error) {
    logger.error({ error, tenantId }, "Speed Order categories failed");
    res.status(500).json({ error: "Could not load categories" });
  }
});

router.get("/speed-order/category-items", requirePermission("speed_order.use"), async (req, res): Promise<void> => {
  const tenantId = req.authorizedTenantId!;
  res.set("Cache-Control", "no-store");
  const { category, after = "0" } = req.query;
  if (Object.keys(req.query).some(key => key !== "category" && key !== "after")
    || typeof category !== "string" || category.length > 512
    || typeof after !== "string" || !/^\d{1,10}$/.test(after) || Number(after) > 2147483647) {
    res.status(400).json({ error: "Invalid category or page cursor" });
    return;
  }
  try {
    const found = await db.select(catalogColumns).from(catalogItemsTable).where(and(
      browseEligible(tenantId), eq(browseCategory, category), gt(catalogItemsTable.id, Number(after)),
    )).orderBy(asc(catalogItemsTable.id)).limit(BROWSE_PAGE_SIZE + 1);
    const page = found.slice(0, BROWSE_PAGE_SIZE);
    const items = page.flatMap(row => {
      const item = speedOrderSellableItem(row);
      return item ? [item] : [];
    });
    res.json({ items, nextCursor: found.length > BROWSE_PAGE_SIZE ? page.at(-1)?.id ?? null : null });
  } catch (error) {
    logger.error({ error, tenantId }, "Speed Order category items failed");
    res.status(500).json({ error: "Could not load category items" });
  }
});

router.get("/speed-order/catalog", requirePermission("speed_order.pin"), async (req, res): Promise<void> => {
  const tenantId = req.authorizedTenantId!;
  const query = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 80) : "";
  const pattern = `%${query.replace(/[\\%_]/g, "")}%`;
  try {
    const found = await db.select(catalogColumns).from(catalogItemsTable).where(and(
      myOrderCatalogue(tenantId), eq(catalogItemsTable.isAvailable, true), publicCatalogEligibility(),
      query ? or(ilike(catalogItemsTable.name, pattern), ilike(catalogItemsTable.displayName, pattern), ilike(catalogItemsTable.alavontName, pattern), ilike(catalogItemsTable.sku, pattern)) : undefined,
    )).orderBy(asc(catalogItemsTable.name)).limit(40);
    res.json({ items: found.flatMap(row => { const item = speedOrderSellableItem(row); return item ? [item] : []; }).slice(0, 20) });
  } catch (error) { logger.error({ error, tenantId }, "Speed Order catalog search failed"); res.status(500).json({ error: "Could not search the catalog" }); }
});

/**
 * Member selection is intentionally separate from checkout.  The endpoint
 * returns only eligible same-tenant members and never changes order
 * ownership; the later shared checkout call must still bind its capability to
 * the selected member rather than to the CSR actor.
 */
router.post("/speed-order/guest", requirePermission("speed_order.use"), async (req, res): Promise<void> => {
  const tenantId = req.authorizedTenantId!;
  if (!(await hasPermission(req.dbUser!, "customers.view", tenantId))) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  const [terms] = await db.select({ text: adminSettingsTable.customerDisclaimerText, version: adminSettingsTable.customerDisclaimerVersion })
    .from(adminSettingsTable).where(eq(adminSettingsTable.tenantId, tenantId)).limit(1);
  if (!terms?.text?.trim()) {
    res.status(409).json({ error: "Guest ordering requires current customer terms." });
    return;
  }
  const clerkId = speedOrderGuestClerkId(tenantId);
  await db.insert(usersTable).values({ clerkId, tenantId, firstName: "Guest", role: "user", status: "approved" })
    .onConflictDoNothing({ target: usersTable.clerkId });
  const [guest] = await db.select({ id: usersTable.id }).from(usersTable).where(and(
    eq(usersTable.clerkId, clerkId), eq(usersTable.tenantId, tenantId),
    eq(usersTable.status, "approved"), eq(usersTable.isActive, true),
    eq(usersTable.role, "user"), eq(usersTable.isCurrentEmployee, false),
    sql`${usersTable.email} IS NULL`,
  )).limit(1);
  if (!guest) {
    res.status(409).json({ error: "Guest ordering is unavailable for this location." });
    return;
  }
  res.set("Cache-Control", "no-store").json({ id: guest.id, name: "Guest", terms: { text: terms.text, version: terms.version ?? 1 } });
});

router.get("/speed-order/members", requirePermission("speed_order.use"), async (req, res): Promise<void> => {
  const tenantId = req.authorizedTenantId!;
  if (!(await hasPermission(req.dbUser!, "customers.view", tenantId))) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  if (Object.keys(req.query).some(key => key !== "q")) {
    res.status(400).json({ error: "Invalid member search" });
    return;
  }
  const query = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 80) : "";
  const pattern = `%${query.replace(/[\\%_]/g, "")}%`;
  const members = await db.select({ id: usersTable.id, firstName: usersTable.firstName, lastName: usersTable.lastName, email: usersTable.email })
    .from(usersTable)
    .where(and(
      eq(usersTable.tenantId, tenantId),
      eq(usersTable.status, "approved"),
      eq(usersTable.isActive, true),
      sql`${usersTable.clerkId} <> ${speedOrderGuestClerkId(tenantId)}`,
      sql`lower(${usersTable.role}) IN ('user', 'customer')`,
      query ? or(ilike(usersTable.firstName, pattern), ilike(usersTable.lastName, pattern), ilike(usersTable.email, pattern)) : undefined,
    ))
    .orderBy(asc(usersTable.lastName), asc(usersTable.firstName), asc(usersTable.id))
    .limit(25);
  res.json({ members: members.map(member => ({
    id: member.id,
    name: [member.firstName, member.lastName].filter(Boolean).join(" ") || member.email || `Member ${member.id}`,
  })) });
});

// Appearance is independent of ranking/pins. Update one position atomically so
// simultaneous edits to other positions and unrelated tenant settings survive.
router.put("/speed-order/design/:slot", requirePermission("speed_order.pin"), async (req, res): Promise<void> => {
  const tenantId = req.authorizedTenantId!;
  const rawSlot = req.params.slot;
  const slot = Number(rawSlot);
  const design = parseSpeedOrderDesign(req.body);
  if (!/^(0|[1-9][0-9]*)$/.test(String(rawSlot)) || !Number.isSafeInteger(slot)
    || slot < 0 || slot >= SPEED_ORDER_SLOT_COUNT || !design) {
    res.status(400).json({ error: "Invalid register position or button design" });
    return;
  }
  res.set("Cache-Control", "no-store");
  try {
    const updated = rows<{ id: number }>(await db.execute(sql`
      UPDATE tenants SET settings = jsonb_set(coalesce(settings, '{}'::jsonb), ARRAY[${SPEED_ORDER_DESIGNS_KEY}]::text[],
        (CASE WHEN jsonb_typeof(settings->(${SPEED_ORDER_DESIGNS_KEY}::text)) = 'object'
          THEN settings->(${SPEED_ORDER_DESIGNS_KEY}::text) ELSE '{}'::jsonb END)
          || jsonb_build_object(${String(slot)}::text, ${JSON.stringify(design)}::jsonb), true), updated_at = NOW()
      WHERE id = ${tenantId} RETURNING id
    `));
    if (!updated.length) { res.status(404).json({ error: "Tenant not found" }); return; }
    await writeAuditLog({ actorId: req.dbUser!.id, actorEmail: req.dbUser!.email, actorRole: req.dbUser!.role ?? "supervisor", tenantId, action: "speed_order.design_updated", resourceType: "tenant", resourceId: String(tenantId), metadata: { slot, design }, ipAddress: req.ip });
    res.json({ slot, design });
  } catch (error) { logger.error({ error, tenantId }, "Speed Order design update failed"); res.status(500).json({ error: "Could not save button design" }); }
});

router.put("/speed-order/pins", requirePermission("speed_order.pin"), async (req, res): Promise<void> => {
  const tenantId = req.authorizedTenantId!;
  const accepted = acceptSpeedOrderPins(req.body);
  if (!accepted.ok) { res.status(400).json({ error: accepted.error }); return; }
  try {
    const sellable = await loadSellable(tenantId, accepted.pins.map(pin => pin.catalogItemId));
    const available = new Set(sellable.map(item => item.id));
    if (accepted.pins.some(pin => !available.has(pin.catalogItemId))) { res.status(400).json({ error: "Catalog item is not available for this tenant" }); return; }
    const pins: SpeedOrderPin[] = accepted.pins;
    const updated = rows<{ id: number }>(await db.execute(sql`
      UPDATE tenants SET settings = jsonb_set(coalesce(settings, '{}'::jsonb), ARRAY[${SPEED_ORDER_PINS_KEY}]::text[], ${JSON.stringify(pins)}::jsonb, true), updated_at = NOW()
      WHERE id = ${tenantId} RETURNING id
    `));
    if (!updated.length) { res.status(404).json({ error: "Tenant not found" }); return; }
    await writeAuditLog({ actorId: req.dbUser!.id, actorEmail: req.dbUser!.email, actorRole: req.dbUser!.role ?? "supervisor", tenantId, action: "speed_order.pins_updated", resourceType: "tenant", resourceId: String(tenantId), metadata: { pins }, ipAddress: req.ip });
    res.json({ pins });
  } catch (error) { logger.error({ error, tenantId }, "Speed Order pin update failed"); res.status(500).json({ error: "Could not save Speed Order pins" }); }
});

export default router;
