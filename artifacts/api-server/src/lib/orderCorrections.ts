import { publicCatalogEligibility } from "./catalogEligibility";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db, ordersTable, paymentAttemptsTable, paymentCapturesTable, cashLedgerEntriesTable,
  orderFulfillmentGroupsTable, orderItemsTable, auditLogsTable } from "@workspace/db";
import { releaseInventoryReservationsForOrder } from "./inventoryReservations";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type CorrectionActor = { id: number; email: string | null; role: string };
export const CorrectionContext = z.object({
  orderId: z.number().int().positive(),
  expectedUpdatedAt: z.string().datetime(),
  reason: z.string().trim().min(3).max(500),
}).strict();
export type OrderCorrectionContext = z.infer<typeof CorrectionContext>;
export class OrderCorrectionError extends Error {
  constructor(public status: number, message: string) { super(message); this.name = "OrderCorrectionError"; }
}

export function assertUnpaidCorrection(order: Pick<typeof ordersTable.$inferSelect,
  "status" | "paymentStatus" | "deliveryMethod" | "customerCreditApplied" | "purgedAt">) {
  if (order.purgedAt) throw new OrderCorrectionError(409, "Purged orders cannot be corrected");
  if (order.paymentStatus !== "unpaid") throw new OrderCorrectionError(409, "Paid orders require a refund correction; their original items and payment cannot be overwritten");
  if (!["pending", "submitted", "confirmed", "in_progress", "preparing", "ready"].includes(order.status)) {
    throw new OrderCorrectionError(409, "This order is closed. Create a new order instead of changing its original sale record");
  }
  if ((order.deliveryMethod ?? "pickup") !== "pickup") {
    throw new OrderCorrectionError(409, "Delivery or shipping corrections require a new provider quote through checkout");
  }
  if (Number(order.customerCreditApplied ?? 0) !== 0) {
    throw new OrderCorrectionError(409, "Resolve the Customer Credit allocation before replacing this order");
  }
}

// The caller holds the shared order advisory lock. Any provider attempt or
// collection record requires reconciliation, even if a stale order says unpaid.
export async function assertNoCollectionRecords(tx: Transaction, tenantId: number, orderId: number) {
  const [legacy] = await tx.select({ intent: ordersTable.paymentIntentId }).from(ordersTable)
    .where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, orderId))).limit(1);
  if (legacy?.intent) throw new OrderCorrectionError(409, "A payment reference exists. Reconcile the payment before changing this order");
  const attempts = await tx.select({ id: paymentAttemptsTable.id, state: paymentAttemptsTable.state,
    failureClass: paymentAttemptsTable.failureClass, reconciliationState: paymentAttemptsTable.reconciliationState,
  }).from(paymentAttemptsTable)
    .where(and(eq(paymentAttemptsTable.tenantId, tenantId), eq(paymentAttemptsTable.orderId, orderId))).limit(101);
  const allVoided = attempts.length <= 100 && attempts.every(attempt => attempt.state === "failed"
    && attempt.failureClass === "provider_voided" && attempt.reconciliationState === "resolved");
  const captures = attempts.length && allVoided ? await tx.select({ id: paymentCapturesTable.id }).from(paymentCapturesTable)
    .where(and(eq(paymentCapturesTable.tenantId, tenantId), inArray(paymentCapturesTable.paymentAttemptId, attempts.map(attempt => attempt.id)))).limit(1) : [];
  const cash = await tx.select({ id: cashLedgerEntriesTable.id }).from(cashLedgerEntriesTable)
    .where(and(eq(cashLedgerEntriesTable.tenantId, tenantId), eq(cashLedgerEntriesTable.orderId, orderId))).limit(1);
  if (!allVoided || captures.length || cash.length) {
    throw new OrderCorrectionError(409, "Payment activity exists. Reconcile the payment before cancelling, voiding or replacing this order");
  }
  // Only provider-confirmed VOIDED attempts can be ignored. A capture row,
  // cash ledger, ambiguous failure or active approval always blocks the edit.
}

export async function prepareOrderCorrection(tx: Transaction, tenantId: number, customerId: number,
  context: OrderCorrectionContext) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${tenantId}, ${context.orderId})`);
  const [source] = await tx.select().from(ordersTable).where(and(
    eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, context.orderId),
    eq(ordersTable.customerId, customerId),
  )).for("update").limit(1);
  if (!source) throw new OrderCorrectionError(404, "Order not found");
  if (source.updatedAt.getTime() !== new Date(context.expectedUpdatedAt).getTime()) {
    throw new OrderCorrectionError(409, "This order changed. Refresh it and review the correction again");
  }
  assertUnpaidCorrection(source);
  await assertNoCollectionRecords(tx, tenantId, source.id);
  const groups = await tx.select().from(orderFulfillmentGroupsTable).where(and(
    eq(orderFulfillmentGroupsTable.tenantId, tenantId), eq(orderFulfillmentGroupsTable.orderId, source.id),
  ));
  if (groups.some(group => group.provider !== "alavont" || group.method !== "pickup")) {
    throw new OrderCorrectionError(409, "Supplier, carrier or courier orders require their supported cancellation and checkout workflow");
  }
  const items = await tx.select().from(orderItemsTable).where(eq(orderItemsTable.orderId, source.id));
  if (items.some(item => item.wooProductId || item.wooVariationId)
    || (source.deliveryMethod == null && source.shippingAddress)) {
    throw new OrderCorrectionError(409, "Supplier and shipping orders require their supported cancellation and checkout workflow");
  }
  // Release only inside the replacement transaction. A failed new checkout
  // rolls this back together with every new item, quote and stock reservation.
  await releaseInventoryReservationsForOrder(tx, tenantId, source.id);
  return { source, items };
}

export async function finishOrderCorrection(tx: Transaction, input: {
  tenantId: number; context: OrderCorrectionContext; actor: CorrectionActor; ip: string | null;
  source: typeof ordersTable.$inferSelect; originalItems: unknown[];
  replacement: typeof ordersTable.$inferSelect;
}) {
  const { tenantId, source, replacement, context, actor } = input;
  const now = new Date();
  const priorStatus = source.status;
  const [cancelled] = await tx.update(ordersTable).set({ status: "cancelled", fulfillmentStatus: "cancelled",
    cancelledAt: now, cancelledByUserId: actor.id, routingStatus: "closed", updatedAt: now,
  }).where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, source.id))).returning();
  if (!cancelled) throw new Error("Locked source disappeared during order correction");
  await tx.update(orderFulfillmentGroupsTable).set({ status: "cancelled", updatedAt: now })
    .where(and(eq(orderFulfillmentGroupsTable.tenantId, tenantId), eq(orderFulfillmentGroupsTable.orderId, source.id)));
  await tx.insert(auditLogsTable).values({ tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role,
    action: "ORDER_REPLACED", resourceType: "order", resourceId: String(source.id), ipAddress: input.ip,
    metadata: { reason: context.reason, replacementOrderId: replacement.id, priorStatus,
      originalTotal: source.total, replacementTotal: replacement.total, originalItems: input.originalItems,
      originalShiftId: source.assignedShiftId, replacementShiftId: replacement.assignedShiftId },
  });
  return cancelled;
}

export async function searchOrderCorrectionProducts(executor: Pick<Transaction, "execute">, tenantId: number, query: string) {
  const pattern = `%${query.replace(/[\\%_]/g, "")}%`;
  const items = correctionQueryRows<{ id: number; optionId: number; name: string; price: string }>(await executor.execute(sql`
    SELECT catalog_items.id, co.id AS "optionId",
      coalesce(nullif(catalog_items.alavont_name, ''), catalog_items.name)
        || CASE WHEN co.label NOT IN ('', 'Default', 'default') THEN ' — ' || co.label ELSE '' END AS name,
      catalog_items.price::text AS price
    FROM catalogue_options co
    JOIN catalogue_products cp ON cp.tenant_id = co.tenant_id AND cp.id = co.product_id
    JOIN catalog_items ON catalog_items.tenant_id = co.tenant_id AND catalog_items.id = co.catalog_item_id
    WHERE catalog_items.tenant_id = ${tenantId} AND co.active = true AND cp.active = true
      AND catalog_items.is_available = true AND catalog_items.is_woo_managed = false
      AND coalesce(catalog_items.metadata->>'isVisible', 'true') <> 'false'
      AND ${publicCatalogEligibility()}
      AND (${query === ""} OR catalog_items.name ILIKE ${pattern} OR catalog_items.alavont_name ILIKE ${pattern}
        OR catalog_items.display_name ILIKE ${pattern} OR co.label ILIKE ${pattern})
    ORDER BY catalog_items.name, co.label, co.id LIMIT 20
  `));
  return items.map(item => ({ ...item, price: Number(item.price) }));
}
function correctionQueryRows<T>(result: unknown): T[] {
  return Array.isArray(result) ? result as T[] : ((result as { rows?: T[] } | undefined)?.rows ?? []);
}

