import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db, usersTable, ordersTable, cashLedgerEntriesTable, labTechShiftsTable, auditLogsTable } from "@workspace/db";
import { hasPermission, normalizeRole } from "./roles";

const form = z.object({
  confirmed: z.literal(true),
  provider: z.enum(["Zelle", "Venmo", "Cash App", "Square", "Other external terminal"]),
  reference: z.string().trim().min(6).max(80).regex(/^[A-Za-z0-9_-]+$/),
  amount: z.string().regex(/^(0|[1-9]\d{0,7})\.\d{2}$/),
  reason: z.string().trim().min(8).max(240),
}).strict();
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const reject = (error: string, status = 409) => ({ status, error });
const action = "CASH_TO_EXTERNAL_DIGITAL";

export async function correctExternalTender(tenantId: number, actorId: number, orderId: number, input: unknown) {
  if (![tenantId, actorId, orderId].every(id => Number.isSafeInteger(id) && id > 0)) return reject("Invalid scope", 400);
  const result = form.safeParse(input);
  if (!result.success || result.data.amount === "0.00") return reject("Confirm the full receipt, provider, reference and reason.", 422);
  const { amount, provider, reason, reference } = result.data;
  const ref = reference.toUpperCase();
  const fingerprint = digest(JSON.stringify([provider, ref, amount, reason, actorId]));
  const key = "external:" + tenantId + ":" + digest(ref);
  const [actor] = await db.select().from(usersTable).where(and(eq(usersTable.id, actorId), eq(usersTable.tenantId, tenantId)));
  if (!actor?.isActive || actor.status !== "approved" || !["supervisor", "admin", "global_admin"].includes(normalizeRole(actor.role))
    || !await hasPermission(actor, "cash_closeout.override", tenantId)
    || !await hasPermission(actor, "orders.update", tenantId)) return reject("Insufficient correction privileges", 403);

  return db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${tenantId}, ${orderId})`);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    const [order] = await tx.select().from(ordersTable).where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, orderId))).for("update");
    if (!order) return reject("Order not found", 404);
    const [used] = await tx.select().from(cashLedgerEntriesTable).where(eq(cashLedgerEntriesTable.idempotencyKey, key));
    if (used) {
      if (used.tenantId === tenantId && used.orderId === orderId && used.actorUserId === actorId
        && used.entryType === "external_digital_correction" && used.internalNote === fingerprint && order.paymentMethod === "external_digital") {
        return { status: 200, replayed: true };
      }
      return reject("Already recorded or conflicting receipt.");
    }
    if (!["submitted","confirmed","preparing","in_progress","ready"].includes(order.status) || order.completedAt
      || ["completed","cancelled","refunded","delivered","handed_off"].includes(order.fulfillmentStatus ?? "")
      || order.paymentStatus !== "paid" || order.paymentMethod !== "cash" || order.selectedPaymentMethod !== "cash"
      || order.paymentIntentId || order.paymentToken || !order.assignedShiftId || order.customerCreditApplied !== "0.00"
      || order.total !== amount || order.remainingTenderAmount !== amount) {
      return reject("Only a full recorded cash payment on an open check can be corrected.");
    }
    // Cash and digital pricing can differ. Never silently change a frozen tax or discount.
    if (order.taxableSubtotal !== "0.00" || order.tax !== "0.00" || order.discountTotal !== "0.00"
      || order.nonTaxableSubtotal !== amount || order.subtotal !== amount) {
      return reject("Tax, discount or fee differences require reconciliation before changing tender.");
    }
    const [shift] = await tx.select().from(labTechShiftsTable).where(and(eq(labTechShiftsTable.tenantId, tenantId),
      eq(labTechShiftsTable.id, order.assignedShiftId))).for("update");
    if (!shift || shift.status !== "active" || shift.clockedOutAt || !shift.boxAssignmentId) return reject("An active original register shift is required.");
    const entries = await tx.select().from(cashLedgerEntriesTable).where(and(eq(cashLedgerEntriesTable.tenantId, tenantId),
      eq(cashLedgerEntriesTable.orderId, orderId))).for("update");
    const sale = entries[0];
    if (entries.length !== 1 || !sale || sale.entryType !== "cash_sale_closeout" || sale.amount !== amount ||
      sale.shiftId !== shift.id || sale.generalQueueSessionId !== null || sale.boxAssignmentId !== shift.boxAssignmentId ||
      sale.csrUserId !== shift.techId || sale.amountTendered !== order.amountTendered || sale.changeGiven !== order.changeGiven ||
      Math.round(Number(sale.amountTendered)*100) - Math.round(Number(sale.changeGiven)*100) !== Math.round(Number(amount)*100)) {
      return reject("Cash ledger does not match this check.");
    }
    const evidence = await tx.execute(sql`SELECT 1 WHERE
      EXISTS (SELECT 1 FROM order_tax_snapshots WHERE tenant_id=${tenantId} AND order_id=${orderId}
        AND (tender IS DISTINCT FROM 'cash' OR cash_discount_amount IS DISTINCT FROM 0 OR tax_refunded IS DISTINCT FROM 0
          OR taxable_subtotal IS DISTINCT FROM 0 OR tax_collected IS DISTINCT FROM 0
          OR snapshot_json::jsonb->'originalTenderAllocations'->'allocations' IS DISTINCT FROM
            jsonb_build_array(jsonb_build_object('tender','cash','amountCents',${amount}::numeric * 100))))
      OR EXISTS (SELECT 1 FROM payment_attempts WHERE tenant_id=${tenantId} AND order_id=${orderId})
      OR EXISTS (SELECT 1 FROM return_transactions WHERE tenant_id=${tenantId} AND order_id=${orderId})
      OR EXISTS (SELECT 1 FROM customer_credit_ledger WHERE tenant_id=${tenantId} AND order_id=${orderId})`);
    if (evidence.rows.length) return reject("Payment or return history requires review.");
    const totals = labTechShiftsTable.paymentTotalsJson;
    const [posted] = await tx.update(labTechShiftsTable).set({
      paymentTotalsJson: sql`(${totals}::jsonb || jsonb_build_object(
        'cash', (${totals}->>'cash')::numeric - ${amount}::numeric,
        'external_digital', COALESCE((${totals}->>'external_digital')::numeric,0) + ${amount}::numeric))::json`,
    }).where(and(eq(labTechShiftsTable.id, shift.id), eq(labTechShiftsTable.tenantId, tenantId),
      sql`(${totals}->>'cash')::numeric >= ${amount}::numeric`)).returning({ id: labTechShiftsTable.id });
    if (!posted) return reject("Shift cash totals require review.");
    const [adjustment] = await tx.insert(cashLedgerEntriesTable).values({
      tenantId, orderId, shiftId: shift.id, csrUserId: sale.csrUserId, actorUserId: actorId,
      boxAssignmentId: sale.boxAssignmentId, locationId: sale.locationId,
      amount: "-" + amount, amountTendered: "0.00", changeGiven: "0.00", entryType: "external_digital_correction",
      idempotencyKey: key, internalNote: fingerprint,
    }).returning({ id: cashLedgerEntriesTable.id });
    await tx.update(ordersTable).set({ paymentMethod: "external_digital", selectedPaymentMethod: "external_digital",
      amountTendered: null, changeGiven: null }).where(and(eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId)));
    await tx.insert(auditLogsTable).values({ tenantId, actorId, actorRole: actor.role, actorEmail: actor.email ?? "",
      action, resourceType: "order", resourceId: String(orderId),
      metadata: { from: "cash", to: "external_digital", gatewayVerified: false, provider, amount, reason,
        referenceHash: digest(ref), referenceSuffix: ref.slice(-4), confirmedBy: actorId, shiftId: shift.id,
        originalLedgerId: sale.id, adjustmentId: adjustment.id } });
    return { status: 200, replayed: false };
  });
}
