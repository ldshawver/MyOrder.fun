import { loadOrderPaymentEvidence } from "../lib/orderPaymentEvidence";
import { hasClockedInCsrShift, lockQueueOperatingMode } from "../lib/queueOperatingMode";
import { requireTenantContext } from "../lib/tenantContext";
import { Router, type IRouter } from "express";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod/v4";
import {
  adminSettingsTable, auditLogsTable, cashLedgerEntriesTable, csrBoxesTable, db,
  generalQueueCashSessionParticipantsTable, generalQueueCashSessionsTable,
  inventoryLocationsTable, labTechShiftsTable, orderFulfillmentGroupsTable, ordersTable, shiftRoutingConfigTable, usersTable,
} from "@workspace/db";
import { isShiftOrderRoutable, listActiveCsrs } from "../lib/orderRouting";
import { requireAuth, loadDbUser, requireDbUser, requireApproved, normalizeRole } from "../lib/auth";
import { requirePermission } from "../lib/roles";
import { buildOrderResponse } from "../lib/orderResponse";

const router: IRouter = Router();
const QUEUE_ORDER_STATUSES = ["submitted", "in_progress", "preparing", "ready", "pending", "processing"];
const ACTIVE_FULFILLMENT_STATUSES = ["submitted", "in_progress", "preparing", "ready"];
// Payment capture retains the legacy order status `confirmed`. Fulfillment is
// authoritative for staff work, so a paid pickup still has to enter the queue.
// Keep terminal fulfillment states out even when an old status is stale.
const activeQueueOrder = and(
  inArray(ordersTable.status, [...QUEUE_ORDER_STATUSES, "confirmed"]),
  or(
    inArray(ordersTable.fulfillmentStatus, ACTIVE_FULFILLMENT_STATUSES),
    and(isNull(ordersTable.fulfillmentStatus), inArray(ordersTable.status, [...QUEUE_ORDER_STATUSES, "confirmed"])),
  ),
);
const supervisorRoles = new Set(["supervisor", "admin", "global_admin"]);

async function currentGeneralQueueSession(tenantId: number, locationId?: number) {
  const filters = [eq(generalQueueCashSessionsTable.tenantId, tenantId), eq(generalQueueCashSessionsTable.status, "open")];
  if (locationId != null) filters.push(eq(generalQueueCashSessionsTable.locationId, locationId));
  const [session] = await db.select().from(generalQueueCashSessionsTable)
    .where(and(...filters))
    .orderBy(desc(generalQueueCashSessionsTable.openedAt)).limit(1);
  return session ?? null;
}

let orderLifecycleSchemaEnsured = false;

async function ensureOrderLifecycleSchema(): Promise<void> {
  if (orderLifecycleSchemaEnsured) return;
  const statements = [
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "archived_at" timestamptz`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "archived_by_user_id" integer REFERENCES "users"("id")`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "voided_at" timestamptz`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "voided_by_user_id" integer REFERENCES "users"("id")`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "cancelled_at" timestamptz`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "cancelled_by_user_id" integer REFERENCES "users"("id")`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "completed_at" timestamptz`,
    sql`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "completed_by_user_id" integer REFERENCES "users"("id")`,
    sql`CREATE INDEX IF NOT EXISTS "orders_archived_at_idx" ON "orders" ("archived_at")`,
    sql`CREATE INDEX IF NOT EXISTS "orders_voided_at_idx" ON "orders" ("voided_at")`,
    sql`CREATE INDEX IF NOT EXISTS "orders_cancelled_at_idx" ON "orders" ("cancelled_at")`,
    sql`CREATE INDEX IF NOT EXISTS "orders_completed_at_idx" ON "orders" ("completed_at")`,
  ];
  for (const statement of statements) {
    await db.execute(statement);
  }
  orderLifecycleSchemaEnsured = true;
}

router.use(async (_req, res, next) => {
  try {
    await ensureOrderLifecycleSchema();
    next();
  } catch {
    res.status(500).json({ error: "Could not prepare order lifecycle schema" });
  }
});

router.use(requireAuth, loadDbUser, requireDbUser, requireApproved, requireTenantContext);

async function latestRoutingConfig(tenantId: number) {
  await db.execute(sql`CREATE TABLE IF NOT EXISTS "shift_routing_config" (
    "id" serial PRIMARY KEY,
    "tenant_id" integer NOT NULL REFERENCES "tenants"("id"),
    "allow_multiple_active_shifts" boolean NOT NULL DEFAULT false,
    "routing_strategy" text NOT NULL DEFAULT 'round_robin',
    "approved_by_user_id" integer REFERENCES "users"("id"),
    "approved_at" timestamp with time zone,
    "reason" text DEFAULT 'default system fallback',
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`);
  await db.execute(sql`ALTER TABLE "shift_routing_config" ADD COLUMN IF NOT EXISTS "allow_multiple_active_shifts" boolean NOT NULL DEFAULT false`);
  await db.execute(sql`ALTER TABLE "shift_routing_config" ADD COLUMN IF NOT EXISTS "routing_strategy" text NOT NULL DEFAULT 'round_robin'`);
  await db.execute(sql`ALTER TABLE "shift_routing_config" ADD COLUMN IF NOT EXISTS "approved_by_user_id" integer REFERENCES "users"("id")`);
  await db.execute(sql`ALTER TABLE "shift_routing_config" ADD COLUMN IF NOT EXISTS "approved_at" timestamp with time zone`);
  await db.execute(sql`ALTER TABLE "shift_routing_config" ADD COLUMN IF NOT EXISTS "reason" text DEFAULT 'default system fallback'`);
  await db.execute(sql`ALTER TABLE "shift_routing_config" ADD COLUMN IF NOT EXISTS "created_at" timestamp with time zone NOT NULL DEFAULT now()`);
  await db.execute(sql`ALTER TABLE "shift_routing_config" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone NOT NULL DEFAULT now()`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS "shift_routing_config_tenant_idx" ON "shift_routing_config" ("tenant_id")`);
  const [config] = await db.select().from(shiftRoutingConfigTable)
    .where(eq(shiftRoutingConfigTable.tenantId, tenantId))
    .orderBy(sql`${shiftRoutingConfigTable.approvedAt} DESC NULLS LAST`, desc(shiftRoutingConfigTable.createdAt))
    .limit(1);
  return config ?? null;
}

router.get("/shift-queue/status", requirePermission("queue.view"), async (req, res): Promise<void> => {
  const tenantId = req.authorizedTenantId!;
  const shifts = await listActiveCsrs(tenantId);
  const hasActiveShift = shifts.length > 0 || await hasClockedInCsrShift(tenantId);
  const config = await latestRoutingConfig(tenantId);
  const current = shifts.sort((a, b) => new Date(b.clockedInAt).getTime() - new Date(a.clockedInAt).getTime())[0];
  const [operator] = current ? await db.select({
    firstName: usersTable.firstName, lastName: usersTable.lastName, email: usersTable.email,
  }).from(usersTable).where(eq(usersTable.id, current.userId)).limit(1) : [];
  const activeShift = current ? {
    id: current.shiftId, tenantId: current.tenantId, techId: current.userId, clockedInAt: current.clockedInAt,
    firstName: operator?.firstName ?? null, lastName: operator?.lastName ?? null, email: operator?.email ?? null,
  } : null;
  const activeDurationSeconds = activeShift ? Math.max(0, Math.floor((Date.now() - new Date(activeShift.clockedInAt).getTime()) / 1000)) : 0;
  const activeOrders = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, tenantId), activeQueueOrder));
  const defaultQueueCount = activeOrders.filter(o => o.routedTo === "default_queue" || (!o.assignedShiftId && !o.assignedCsrUserId)).length;
  const multiple = shifts.length > 1;
  const approved = config?.allowMultipleActiveShifts === true && !!config.routingStrategy;
  const generalQueueSession = await currentGeneralQueueSession(tenantId);
  let health: "green" | "yellow" = "green";
  let message = activeShift ? `Orders are routing to active CSR: ${`${activeShift.firstName ?? ""} ${activeShift.lastName ?? ""}`.trim() || activeShift.email || "staff member"}. Shift active for ${Math.floor(activeDurationSeconds / 3600)}h ${Math.floor((activeDurationSeconds % 3600) / 60)}m.` : hasActiveShift ? "A CSR shift is active and needs routing setup." : "General Queue Active";
  if (!activeShift) health = "yellow";
  if (multiple && !approved) {
    health = "yellow";
    message = "Multiple active CSR shifts detected but no routing strategy is configured.";
  }
  res.json({
    health,
    message,
    activeShift,
    hasActiveShift,
    activeDurationSeconds,
    activeCsr: activeShift ? { id: activeShift.techId, firstName: activeShift.firstName, lastName: activeShift.lastName, email: activeShift.email } : null,
    generalQueueSession: generalQueueSession ? { id: generalQueueSession.id, status: generalQueueSession.status, openedAt: generalQueueSession.openedAt, locationId: generalQueueSession.locationId, registerBoxId: generalQueueSession.registerBoxId } : null,
    multipleActiveShifts: multiple,
    multipleActiveShiftsApproved: approved,
    routingStrategy: config?.routingStrategy ?? (activeShift ? "active_csr" : "default_queue"),
    queueCounts: { queued: activeOrders.length, defaultQueue: defaultQueueCount, assigned: activeOrders.length - defaultQueueCount },
  });
});

async function buildStaffOrderCards(tenantId: number, orders: Array<typeof ordersTable.$inferSelect>) {
  if (!orders.length) return [];
  const evidence = await loadOrderPaymentEvidence(tenantId, orders.map(order => order.id));
  const groups = await db.select({
    orderId: orderFulfillmentGroupsTable.orderId, id: orderFulfillmentGroupsTable.id,
    method: orderFulfillmentGroupsTable.method, provider: orderFulfillmentGroupsTable.provider,
    status: orderFulfillmentGroupsTable.status,
  }).from(orderFulfillmentGroupsTable).where(and(
    eq(orderFulfillmentGroupsTable.tenantId, tenantId),
    inArray(orderFulfillmentGroupsTable.orderId, orders.map(order => order.id)),
  )).orderBy(orderFulfillmentGroupsTable.id);
  const groupsByOrder = new Map<number, typeof groups>();
  for (const group of groups) {
    const previous = groupsByOrder.get(group.orderId) ?? [];
    previous.push(group);
    groupsByOrder.set(group.orderId, previous);
  }
  return Promise.all(orders.map(async order => ({
    ...await buildOrderResponse(order),
    paymentEvidence: evidence.get(order.id),
    fulfillmentGroups: groupsByOrder.get(order.id) ?? [],
  })));
}

router.get("/shift-queue/orders", requirePermission("queue.view"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const tenantId = req.authorizedTenantId!;
  const role = normalizeRole(actor.role);
  if (role === "csr") {
    const [shift] = await db.select().from(labTechShiftsTable).where(and(eq(labTechShiftsTable.tenantId, tenantId), eq(labTechShiftsTable.techId, actor.id), eq(labTechShiftsTable.status, "active"))).limit(1);
    const scope = shift && isShiftOrderRoutable(shift)
      ? sql`(${ordersTable.assignedShiftId} = ${shift.id} OR (${ordersTable.assignedShiftId} IS NULL AND (${ordersTable.assignedCsrUserId} IS NULL OR ${ordersTable.assignedCsrUserId} = ${actor.id})))`
      : sql`(${ordersTable.assignedShiftId} IS NULL AND (${ordersTable.assignedCsrUserId} IS NULL OR ${ordersTable.assignedCsrUserId} = ${actor.id}))`;
    const orders = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, tenantId), sql`${ordersTable.status} NOT IN ('completed', 'cancelled', 'voided', 'archived', 'refunded', 'closed_for_payment_review')`, scope)).orderBy(desc(ordersTable.createdAt));
    res.json({ orders: await buildStaffOrderCards(tenantId, orders), total: orders.length });
    return;
  }
  const orders = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, tenantId), sql`${ordersTable.status} NOT IN ('completed', 'cancelled', 'voided', 'archived', 'refunded', 'closed_for_payment_review')`)).orderBy(desc(ordersTable.createdAt));
  res.json({ orders: await buildStaffOrderCards(tenantId, orders), total: orders.length });
});

router.get("/shift-queue/general", requirePermission("queue.view"), async (req, res): Promise<void> => {
  const tenantId = req.authorizedTenantId!;
  const orders = await db.select().from(ordersTable).where(and(
    eq(ordersTable.tenantId, tenantId), isNull(ordersTable.assignedShiftId),
    activeQueueOrder,
  )).orderBy(desc(ordersTable.createdAt));
  res.json({ orders: await buildStaffOrderCards(tenantId, orders), total: orders.length });
});

router.get("/shift-queue/general/session", requirePermission("cash_sessions.view"), async (req, res): Promise<void> => {
  const tenantId = req.authorizedTenantId!;
  const requestedLocationId = req.query.locationId == null ? undefined : Number(req.query.locationId);
  if (requestedLocationId != null && !Number.isInteger(requestedLocationId)) { res.status(400).json({ error: "Invalid location" }); return; }
  const [session, hasActiveShift] = await Promise.all([
    currentGeneralQueueSession(tenantId, requestedLocationId),
    hasClockedInCsrShift(tenantId),
  ]);
  if (!session) { res.json({ session: null, participants: [], hasActiveShift }); return; }
  const participants = await db.select({
    id: usersTable.id, firstName: usersTable.firstName, lastName: usersTable.lastName,
    email: usersTable.email, joinedAt: generalQueueCashSessionParticipantsTable.joinedAt,
  }).from(generalQueueCashSessionParticipantsTable)
    .innerJoin(usersTable, eq(usersTable.id, generalQueueCashSessionParticipantsTable.userId))
    .where(and(
      eq(generalQueueCashSessionParticipantsTable.tenantId, tenantId),
      eq(generalQueueCashSessionParticipantsTable.sessionId, session.id),
      isNull(generalQueueCashSessionParticipantsTable.leftAt),
    ));
  const [[details], [totals]] = await Promise.all([
    db.select({
      locationName: inventoryLocationsTable.name,
      registerLabel: csrBoxesTable.label,
      openerFirstName: usersTable.firstName,
      openerLastName: usersTable.lastName,
      openerEmail: usersTable.email,
    }).from(generalQueueCashSessionsTable)
      .innerJoin(inventoryLocationsTable, and(eq(inventoryLocationsTable.id, generalQueueCashSessionsTable.locationId), eq(inventoryLocationsTable.tenantId, tenantId)))
      .leftJoin(csrBoxesTable, and(eq(csrBoxesTable.id, generalQueueCashSessionsTable.registerBoxId), eq(csrBoxesTable.tenantId, tenantId)))
      .innerJoin(usersTable, and(eq(usersTable.id, generalQueueCashSessionsTable.openedByUserId), eq(usersTable.tenantId, tenantId)))
      .where(and(eq(generalQueueCashSessionsTable.id, session.id), eq(generalQueueCashSessionsTable.tenantId, tenantId))).limit(1),
    db.select({ accountableCash: sql<string>`coalesce(sum(${cashLedgerEntriesTable.amount}), 0)` })
      .from(cashLedgerEntriesTable).where(and(eq(cashLedgerEntriesTable.tenantId, tenantId), eq(cashLedgerEntriesTable.generalQueueSessionId, session.id))),
  ]);
  const accountableCash = Number(totals?.accountableCash ?? 0);
  res.json({
    session: {
      ...session,
      locationName: details?.locationName ?? "Location",
      registerLabel: details?.registerLabel ?? null,
      opener: details ? { firstName: details.openerFirstName, lastName: details.openerLastName, email: details.openerEmail } : null,
      accountableCash: accountableCash.toFixed(2),
      expectedClosingCash: (Number(session.openingBalance) + accountableCash).toFixed(2),
    },
    participants,
    hasActiveShift,
  });
});

router.get("/shift-queue/general/session/options", requirePermission("cash_sessions.manage"), async (req, res): Promise<void> => {
  const tenantId = req.authorizedTenantId!;
  const [locations, boxes, eligibleCsrs] = await Promise.all([
    db.select({ locationId: inventoryLocationsTable.id, locationName: inventoryLocationsTable.name, csrBoxId: inventoryLocationsTable.csrBoxId })
      .from(inventoryLocationsTable).where(and(eq(inventoryLocationsTable.tenantId, tenantId), eq(inventoryLocationsTable.isActive, true))),
    db.select({ registerBoxId: csrBoxesTable.id, registerLabel: csrBoxesTable.label })
      .from(csrBoxesTable).where(and(eq(csrBoxesTable.tenantId, tenantId), eq(csrBoxesTable.isActive, true))),
    db.select({ id: usersTable.id, firstName: usersTable.firstName, lastName: usersTable.lastName, email: usersTable.email })
      .from(usersTable).where(and(eq(usersTable.tenantId, tenantId), eq(usersTable.isActive, true), eq(usersTable.status, "approved"), sql`lower(${usersTable.role}) IN ('csr','qsr')`)),
  ]);
  res.json({
    locations: locations.map(location => ({ locationId: location.locationId, locationName: location.locationName })),
    boxes: boxes.map(box => ({ ...box, locationIds: locations.filter(location => location.csrBoxId === box.registerBoxId).map(location => location.locationId) })),
    eligibleCsrs,
  });
});

router.post("/shift-queue/general/session/open", requirePermission("cash_sessions.manage"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const role = normalizeRole(actor.role);
  if (!supervisorRoles.has(role)) { res.status(403).json({ error: "Supervisor permission is required" }); return; }
  const parsed = z.object({
    registerBoxId: z.number().int().positive().nullable().optional(),
    locationId: z.number().int().positive(),
    openingBalance: z.number().finite().min(0).max(100000),
    idempotencyKey: z.string().trim().min(8).max(128),
  }).strict().safeParse(req.body ?? {});
  if (!parsed.success) { res.status(422).json({ error: "Select an authorized register and location" }); return; }
  const tenantId = req.authorizedTenantId!;
  try {
    const session = await db.transaction(async (tx) => {
      await lockQueueOperatingMode(tx, tenantId);
      const [location] = await tx.select().from(inventoryLocationsTable).where(and(eq(inventoryLocationsTable.id, parsed.data.locationId), eq(inventoryLocationsTable.tenantId, tenantId), eq(inventoryLocationsTable.isActive, true))).limit(1);
      if (!location) return { kind: "invalid" as const };
      let register: typeof csrBoxesTable.$inferSelect | null = null;
      if (parsed.data.registerBoxId != null) {
        [register] = await tx.select().from(csrBoxesTable).where(and(eq(csrBoxesTable.id, parsed.data.registerBoxId), eq(csrBoxesTable.tenantId, tenantId), eq(csrBoxesTable.isActive, true))).limit(1);
        if (!register || location.csrBoxId !== register.id) return { kind: "invalid" as const };
      }
      const [replay] = await tx.select().from(generalQueueCashSessionsTable).where(and(eq(generalQueueCashSessionsTable.tenantId, tenantId), eq(generalQueueCashSessionsTable.openIdempotencyKey, parsed.data.idempotencyKey))).limit(1);
      if (replay) {
        const same = replay.locationId === location.id && replay.registerBoxId === (register?.id ?? null) && Number(replay.openingBalance) === parsed.data.openingBalance;
        return same ? { kind: "replay" as const, session: replay } : { kind: "key_conflict" as const, session: replay };
      }
      if (await hasClockedInCsrShift(tenantId, tx)) return { kind: "shift_active" as const };
      const [existing] = await tx.select().from(generalQueueCashSessionsTable).where(and(eq(generalQueueCashSessionsTable.tenantId, tenantId), eq(generalQueueCashSessionsTable.locationId, location.id), eq(generalQueueCashSessionsTable.status, "open"))).limit(1);
      if (existing) return { kind: "open_conflict" as const, session: existing };
      const [created] = await tx.insert(generalQueueCashSessionsTable).values({ tenantId, locationId: location.id, registerBoxId: register?.id ?? null, openedByUserId: actor.id, openingBalance: parsed.data.openingBalance.toFixed(2), openIdempotencyKey: parsed.data.idempotencyKey }).returning();
      await tx.insert(auditLogsTable).values({ tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role, action: "GENERAL_QUEUE_SESSION_OPENED", resourceType: "general_queue_session", resourceId: String(created.id), metadata: { locationId: location.id, registerBoxId: register?.id ?? null, openingBalance: parsed.data.openingBalance } });
      return { kind: "created" as const, session: created };
    });
    if (session.kind === "shift_active") { res.status(409).json({ error: "General Queue is paused while a CSR shift is active" }); return; }
    if (session.kind === "invalid") { res.status(422).json({ error: "The location or optional register is not authorized for this tenant" }); return; }
    if (session.kind === "key_conflict") { res.status(409).json({ error: "Idempotency key was already used for a different request" }); return; }
    if (session.kind === "open_conflict") { res.status(409).json({ error: "An active General Queue cash session already exists for this location", conflict: { sessionId: session.session.id, locationId: session.session.locationId } }); return; }
    res.status(session.kind === "created" ? 201 : 200).json({ session: session.session, idempotent: session.kind === "replay" });
  } catch {
    res.status(409).json({ error: "An active General Queue cash session already exists for that register" });
  }
});

const participantBody = z.object({ userId: z.number().int().positive() }).strict();

router.post("/shift-queue/general/session/:id/participants", requirePermission("cash_sessions.manage"), async (req, res): Promise<void> => {
  const actor = req.dbUser!; const tenantId = req.authorizedTenantId!; const sessionId = Number(req.params.id);
  const parsed = participantBody.safeParse(req.body ?? {});
  if (!Number.isInteger(sessionId) || !parsed.success) { res.status(422).json({ error: "Select an eligible CSR" }); return; }
  const [[session], [target]] = await Promise.all([
    db.select().from(generalQueueCashSessionsTable).where(and(eq(generalQueueCashSessionsTable.id, sessionId), eq(generalQueueCashSessionsTable.tenantId, tenantId), eq(generalQueueCashSessionsTable.status, "open"))).limit(1),
    db.select().from(usersTable).where(and(eq(usersTable.id, parsed.data.userId), eq(usersTable.tenantId, tenantId), eq(usersTable.status, "approved"), eq(usersTable.isActive, true), sql`lower(${usersTable.role}) IN ('csr','qsr')`)).limit(1),
  ]);
  if (!session) { res.status(404).json({ error: "Open General Queue session not found" }); return; }
  if (!target) { res.status(422).json({ error: "The selected CSR is not eligible for this tenant" }); return; }
  await db.insert(generalQueueCashSessionParticipantsTable).values({ tenantId, sessionId, userId: target.id, joinedByUserId: actor.id })
    .onConflictDoUpdate({ target: [generalQueueCashSessionParticipantsTable.sessionId, generalQueueCashSessionParticipantsTable.userId], set: { leftAt: null, joinedAt: new Date(), joinedByUserId: actor.id } });
  await db.insert(auditLogsTable).values({ tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role, action: "GENERAL_QUEUE_SESSION_PARTICIPANT_ADDED", resourceType: "general_queue_session", resourceId: String(sessionId), metadata: { participantUserId: target.id, locationId: session.locationId } });
  res.json({ participant: { id: target.id, firstName: target.firstName, lastName: target.lastName, email: target.email } });
});

router.delete("/shift-queue/general/session/:id/participants/:userId", requirePermission("cash_sessions.manage"), async (req, res): Promise<void> => {
  const actor = req.dbUser!; const tenantId = req.authorizedTenantId!; const sessionId = Number(req.params.id); const userId = Number(req.params.userId);
  if (!Number.isInteger(sessionId) || !Number.isInteger(userId)) { res.status(400).json({ error: "Invalid participant" }); return; }
  const [session] = await db.select().from(generalQueueCashSessionsTable).where(and(eq(generalQueueCashSessionsTable.id, sessionId), eq(generalQueueCashSessionsTable.tenantId, tenantId), eq(generalQueueCashSessionsTable.status, "open"))).limit(1);
  if (!session) { res.status(404).json({ error: "Open General Queue session not found" }); return; }
  const [accountability] = await db.select({ count: sql<number>`count(*)::int` }).from(cashLedgerEntriesTable).where(and(eq(cashLedgerEntriesTable.tenantId, tenantId), eq(cashLedgerEntriesTable.generalQueueSessionId, sessionId), eq(cashLedgerEntriesTable.actorUserId, userId)));
  if ((accountability?.count ?? 0) > 0) { res.status(409).json({ error: "This participant has accountable cash transactions and cannot be removed" }); return; }
  const [removed] = await db.update(generalQueueCashSessionParticipantsTable).set({ leftAt: new Date() }).where(and(eq(generalQueueCashSessionParticipantsTable.tenantId, tenantId), eq(generalQueueCashSessionParticipantsTable.sessionId, sessionId), eq(generalQueueCashSessionParticipantsTable.userId, userId), isNull(generalQueueCashSessionParticipantsTable.leftAt))).returning();
  if (!removed) { res.status(404).json({ error: "Active participant not found" }); return; }
  await db.insert(auditLogsTable).values({ tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role, action: "GENERAL_QUEUE_SESSION_PARTICIPANT_REMOVED", resourceType: "general_queue_session", resourceId: String(sessionId), metadata: { participantUserId: userId, locationId: session.locationId } });
  res.json({ removed: true });
});

router.post("/shift-queue/general/session/:id/join", requirePermission("cash_sessions.join"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const tenantId = req.authorizedTenantId!;
  const sessionId = Number(req.params.id);
  if (!Number.isInteger(sessionId)) { res.status(400).json({ error: "Invalid session id" }); return; }
  const [session] = await db.select().from(generalQueueCashSessionsTable).where(and(eq(generalQueueCashSessionsTable.id, sessionId), eq(generalQueueCashSessionsTable.tenantId, tenantId), eq(generalQueueCashSessionsTable.status, "open"))).limit(1);
  if (!session) { res.status(404).json({ error: "Open General Queue session not found" }); return; }
  if (normalizeRole(actor.role) !== "csr") { res.status(403).json({ error: "Only an eligible CSR may join a cash session" }); return; }
  await db.insert(generalQueueCashSessionParticipantsTable).values({ tenantId, sessionId, userId: actor.id, joinedByUserId: actor.id })
    .onConflictDoUpdate({ target: [generalQueueCashSessionParticipantsTable.sessionId, generalQueueCashSessionParticipantsTable.userId], set: { leftAt: null, joinedAt: new Date(), joinedByUserId: actor.id } });
  await db.insert(auditLogsTable).values({ tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role, action: "GENERAL_QUEUE_SESSION_JOINED", resourceType: "general_queue_session", resourceId: String(sessionId), metadata: {} });
  res.json({ joined: true });
});

router.post("/shift-queue/general/session/:id/close", requirePermission("cash_sessions.manage"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const role = normalizeRole(actor.role);
  if (!supervisorRoles.has(role)) { res.status(403).json({ error: "Supervisor permission is required" }); return; }
  const parsed = z.object({ closingBalance: z.number().finite().min(0).max(100000), idempotencyKey: z.string().trim().min(8).max(128), discrepancyReason: z.string().trim().min(3).max(500).optional() }).strict().safeParse(req.body ?? {});
  if (!parsed.success) { res.status(422).json({ error: "A valid closing balance is required" }); return; }
  const tenantId = req.authorizedTenantId!;
  const sessionId = Number(req.params.id);
  const closed = await db.transaction(async (tx) => {
    const [session] = await tx.select().from(generalQueueCashSessionsTable).where(and(eq(generalQueueCashSessionsTable.id, sessionId), eq(generalQueueCashSessionsTable.tenantId, tenantId))).for("update").limit(1);
    if (!session) return { kind: "missing" as const };
    if (session.status === "closed") {
      const same = session.closeIdempotencyKey === parsed.data.idempotencyKey && Number(session.closingBalance) === parsed.data.closingBalance && (session.discrepancyReason ?? null) === (parsed.data.discrepancyReason ?? null);
      return same ? { kind: "replay" as const, session } : { kind: "conflict" as const };
    }
    const [totals] = await tx.select({ cash: sql<string>`coalesce(sum(${cashLedgerEntriesTable.amount}), 0)` }).from(cashLedgerEntriesTable).where(and(eq(cashLedgerEntriesTable.tenantId, tenantId), eq(cashLedgerEntriesTable.generalQueueSessionId, sessionId)));
    const expected = Number(session.openingBalance) + Number(totals?.cash ?? 0);
    const difference = parsed.data.closingBalance - expected;
    const [settings] = await tx.select({ threshold: adminSettingsTable.cashDiscrepancyReasonThreshold }).from(adminSettingsTable).where(eq(adminSettingsTable.tenantId, tenantId)).limit(1);
    const threshold = Math.max(0, Number(settings?.threshold ?? 0));
    if (Math.abs(difference) > threshold && !parsed.data.discrepancyReason) return { kind: "reason_required" as const, threshold };
    const [closedSession] = await tx.update(generalQueueCashSessionsTable).set({ status: "closed", closedByUserId: actor.id, closedAt: new Date(), closingBalance: parsed.data.closingBalance.toFixed(2), expectedBalance: expected.toFixed(2), differenceAmount: difference.toFixed(2), paymentTotalsJson: { cash: Number(totals?.cash ?? 0) }, closeIdempotencyKey: parsed.data.idempotencyKey, discrepancyReason: parsed.data.discrepancyReason ?? null }).where(and(eq(generalQueueCashSessionsTable.id, sessionId), eq(generalQueueCashSessionsTable.tenantId, tenantId), eq(generalQueueCashSessionsTable.status, "open"))).returning();
    await tx.insert(auditLogsTable).values({ tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role, action: "GENERAL_QUEUE_SESSION_CLOSED", resourceType: "general_queue_session", resourceId: String(sessionId), metadata: { expectedBalance: expected, closingBalance: parsed.data.closingBalance, difference } });
    return { kind: "closed" as const, session: closedSession };
  });
  if (closed.kind === "missing") { res.status(404).json({ error: "General Queue session not found" }); return; }
  if (closed.kind === "conflict") { res.status(409).json({ error: "This session was already reconciled with different close details" }); return; }
  if (closed.kind === "reason_required") { res.status(422).json({ error: "A discrepancy reason is required", threshold: closed.threshold }); return; }
  res.json({ session: closed.session, idempotent: closed.kind === "replay" });
});

export default router;
