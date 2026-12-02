import { and, eq, sql } from "drizzle-orm";
import { db, ordersTable, orderFulfillmentGroupsTable, auditLogsTable } from "@workspace/db";
import { OrderCorrectionError } from "./orderCorrections";
import { PAYMENT_REVIEW_CLOSED, isClosedForPaymentReview } from "./paymentReviewClosure";
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export async function closeOrderForPaymentReview(tx: Transaction, input: {
  tenantId: number; id: number; actor: { id: number; email: string | null; role: string };
  expectedUpdatedAt: string; reason: string; ip: string | null;
}) {
  const { tenantId, id, actor } = input;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${tenantId}, ${id})`);
  const [order] = await tx.select().from(ordersTable).where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, id))).for("update").limit(1);
  if (!order) throw new OrderCorrectionError(404, "Order not found");
  if (isClosedForPaymentReview(order)) return { order, changed: false };
  if (order.updatedAt.getTime() !== new Date(input.expectedUpdatedAt).getTime()) throw new OrderCorrectionError(409, "This order changed. Refresh it before closing for review");
  if (order.purgedAt || ["completed", "cancelled", "canceled", "voided", "archived", "refunded", "closed", "delivered"].includes(order.status)) throw new OrderCorrectionError(409, "This order is already closed");
  if (order.paymentStatus !== "unpaid") throw new OrderCorrectionError(409, "Settled payments require their existing settlement or refund workflow");
  if ((order.deliveryMethod ?? "pickup") !== "pickup" || (!order.deliveryMethod && order.shippingAddress)) throw new OrderCorrectionError(409, "Resolve courier or shipping fulfillment before closing for payment review");
  const fulfillmentGroups = await tx.select().from(orderFulfillmentGroupsTable).where(and(eq(orderFulfillmentGroupsTable.tenantId, tenantId), eq(orderFulfillmentGroupsTable.orderId, id))).limit(101);
  if (fulfillmentGroups.length > 100 || fulfillmentGroups.some(group => group.provider !== "alavont" || group.method !== "pickup")) throw new OrderCorrectionError(409, "Provider-managed fulfillment requires its supported review workflow");
  // Deliberately leave every amount, payment/fulfillment record, stock
  // reservation and assignment unchanged. This is neither cancellation nor settlement.
  const reviewEvidence = { reason: input.reason, priorStatus: order.status, priorFulfillmentStatus: order.fulfillmentStatus,
      paymentStatus: order.paymentStatus, paymentMethod: order.paymentMethod, total: order.total,
      customerCreditApplied: order.customerCreditApplied, remainingTenderAmount: order.remainingTenderAmount,
      paymentUnresolved: true, inventoryReservationsRetained: true };
  const [updated] = await tx.update(ordersTable).set({ status: PAYMENT_REVIEW_CLOSED, routingStatus: "closed", updatedAt: new Date() })
    .where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, id))).returning();
  if (!updated) throw new Error("Locked order disappeared during review closure");
  await tx.insert(auditLogsTable).values({ tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role,
    action: "ORDER_CLOSED_FOR_PAYMENT_REVIEW", resourceType: "order", resourceId: String(id), ipAddress: input.ip,
    metadata: reviewEvidence });
  return { order: updated, changed: true };
}
