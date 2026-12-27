import { and, eq, sql } from "drizzle-orm";
import {
  db, digitalCheckoutAttemptsTable, orderItemsTable, ordersTable,
  paymentAttemptsTable, paymentCapturesTable,
} from "@workspace/db";
import type { PaymentProvider, ProviderCapture, ProviderOrder } from "./provider";
import { PaymentServiceError } from "./service";
import { logger } from "../lib/logger";
import { decideRouting } from "../lib/orderRouting";
import { publishOrderEvent } from "../lib/orderEvents";
import { enqueueOrderCreated } from "../lib/orderNotifications";
import { deductPaidOrderInventory, type PaymentTransaction } from "./inventory";

type PreparedLine = {
  catalog_item_id: number; quantity: number; unit_price: number; catalog_display_name?: string;
  receipt_alavont_name?: string; merchant_name?: string; receipt_name?: string; label_name?: string; lab_name?: string;
  merchant_sku?: string; woo_product_id?: string; woo_variation_id?: string;
};
type PlanLine = { catalogItemId: number; optionId: number; inventoryItemId: number; inventoryCatalogItemId: number; baseUnitQuantity: string; locationEvaluation: "PER_LOCATION" | "COMBINED_LOCATIONS"; specialComponents: unknown };
type Snapshot = { lines?: PreparedLine[]; totals?: { subtotal?: number; tax?: number; total?: number }; checkoutPlan?: { lines?: PlanLine[] }; confirmation?: { confirmedAt?: string; legalDisclaimerText?: string } };

const sameMoney = (left: string, right: string) => Number(left).toFixed(2) === Number(right).toFixed(2);

function validateCapture(attempt: typeof digitalCheckoutAttemptsTable.$inferSelect, capture: ProviderCapture) {
  if (capture.status !== "COMPLETED" || capture.orderId !== attempt.providerOrderId
    || !sameMoney(capture.amount.value, String(attempt.requestedAmount)) || capture.amount.currency !== attempt.requestedCurrency) {
    throw new PaymentServiceError(409, "CAPTURE_MISMATCH", "Capture does not match the prepared checkout");
  }
}

/**
 * The only writer for an attempt that has a verified capture.  The lock and
 * unique final-order constraint make direct capture, webhooks and recovery
 * converge on the same order rather than merely making their callers retry.
 */
export async function finalizeDigitalCheckoutAttempt(input: {
  tenantId: number; attemptId: number; capture: ProviderCapture;
  actor: { id: number; email?: string | null; role: string; ipAddress?: string };
}) {
  const result = await db.transaction(async tx => finalizeInTransaction(tx, input));
  // Finalization owns publication, so attempt-native checkout must enqueue
  // its placement expo after the capture/order transaction commits. Do not
  // dispatch from inside the transaction or replay old completed attempts.
  if (!result.replayed) {
    const { order, itemCount, routing } = result;
    publishOrderEvent({
      type: "order.assigned", tenantId: order.tenantId, orderId: order.id,
      customerId: order.customerId, assignedCsrUserId: routing.assignedCsrUserId,
      routeSource: routing.routeSource, customerName: "Customer",
      total: Number(order.total), itemCount,
      routedAt: (order.routedAt ?? order.createdAt).toISOString(),
      estimatedReadyAt: routing.estimatedReadyAt.toISOString(), promisedMinutes: routing.promisedMinutes,
    });
    try {
      const items = await db.select().from(orderItemsTable).where(eq(orderItemsTable.orderId, order.id));
      const { enqueueOrderPrintJobs } = await import("../lib/printService");
      await enqueueOrderPrintJobs({
        id: order.id, tenantId: order.tenantId, status: order.status,
        paymentStatus: order.paymentStatus, paymentMethod: order.paymentMethod,
        selectedPaymentMethod: order.selectedPaymentMethod, placementExpoOnly: true,
        notes: order.notes, subtotal: String(order.subtotal), tax: String(order.tax),
        total: String(order.total), createdAt: order.createdAt,
        assignedShiftId: order.assignedShiftId, items: items.map(item => ({
          quantity: item.quantity, catalogItemName: item.catalogItemName,
          unitPrice: String(item.unitPrice), totalPrice: String(item.totalPrice),
          alavontName: item.alavontName, luciferCruzName: item.luciferCruzName,
        })),
      });
    } catch (err) {
      logger.warn({ err, orderId: result.order.id }, "Digital checkout expo enqueue failed after verified capture");
    }
  }
  return result;
}

/** Shared recovery path for direct capture, a verified webhook, and a poller.
 * It never asks PayPal to capture: it only adopts the capture PayPal already
 * reports for this immutable provider order. */
export async function finalizeDigitalCheckoutFromProvider(input: {
  tenantId: number; attemptId: number; provider: PaymentProvider; merchantId: string;
  actor: { id: number; email?: string | null; role: string; ipAddress?: string };
}) {
  const [attempt] = await db.select().from(digitalCheckoutAttemptsTable).where(and(
    eq(digitalCheckoutAttemptsTable.tenantId, input.tenantId), eq(digitalCheckoutAttemptsTable.id, input.attemptId),
  )).limit(1);
  if (!attempt?.providerOrderId) throw new PaymentServiceError(409, "PAYMENT_NOT_READY", "Digital checkout is not ready for finalization");
  if (attempt.finalizedOrderId) {
    const [order] = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, input.tenantId), eq(ordersTable.id, attempt.finalizedOrderId))).limit(1);
    if (!order) throw new PaymentServiceError(409, "DIGITAL_ATTEMPT_CORRUPT", "Prepared checkout requires reconciliation");
    return { order, replayed: true };
  }
  const order = await input.provider.getOrder(attempt.providerOrderId);
  if (order.id !== attempt.providerOrderId || order.payeeMerchantId !== input.merchantId
    || !sameMoney(order.amount.value, String(attempt.requestedAmount)) || order.amount.currency !== attempt.requestedCurrency
    || order.capture?.status !== "COMPLETED") {
    throw new PaymentServiceError(409, "CAPTURE_MISMATCH", "Provider order does not have a matching completed capture");
  }
  const capture = await input.provider.getCapture(order.capture.captureId);
  return finalizeDigitalCheckoutAttempt({ tenantId: input.tenantId, attemptId: attempt.id, capture, actor: input.actor });
}

export async function finalizeInTransaction(tx: PaymentTransaction, input: {
  tenantId: number; attemptId: number; capture: ProviderCapture;
  actor: { id: number; email?: string | null; role: string; ipAddress?: string };
}) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${input.tenantId}, ${input.attemptId})`);
  const [attempt] = await tx.select().from(digitalCheckoutAttemptsTable).where(and(
    eq(digitalCheckoutAttemptsTable.tenantId, input.tenantId), eq(digitalCheckoutAttemptsTable.id, input.attemptId),
  )).for("update").limit(1);
  if (!attempt) throw new PaymentServiceError(404, "DIGITAL_ATTEMPT_NOT_FOUND", "Digital checkout attempt not found");
  validateCapture(attempt, input.capture);
  if (attempt.finalizedOrderId) {
    const [order] = await tx.select().from(ordersTable).where(and(eq(ordersTable.tenantId, input.tenantId), eq(ordersTable.id, attempt.finalizedOrderId))).limit(1);
    if (!order) throw new PaymentServiceError(409, "DIGITAL_ATTEMPT_CORRUPT", "Prepared checkout requires reconciliation");
    return { order, replayed: true as const };
  }
  const snapshot = attempt.checkoutSnapshot as Snapshot;
  const lines = snapshot.lines;
  const plan = snapshot.checkoutPlan?.lines;
  if (!Array.isArray(lines) || !Array.isArray(plan) || lines.length === 0 || lines.length !== plan.length) {
    throw new PaymentServiceError(409, "DIGITAL_ATTEMPT_CORRUPT", "Prepared checkout plan is incomplete");
  }
  const subtotal = Number(snapshot.totals?.subtotal);
  const tax = Number(snapshot.totals?.tax ?? 0);
  const total = Number(snapshot.totals?.total);
  if (!Number.isFinite(subtotal) || !Number.isFinite(tax) || !Number.isFinite(total) || !sameMoney(String(total), String(attempt.requestedAmount))) {
    throw new PaymentServiceError(409, "DIGITAL_ATTEMPT_CORRUPT", "Prepared checkout total is invalid");
  }
  const now = new Date();
  const routing = await decideRouting(input.tenantId, tx);
  const [order] = await tx.insert(ordersTable).values({
    tenantId: input.tenantId, customerId: attempt.customerId, status: "confirmed", paymentStatus: "paid",
    paymentMethod: "paypal_verified", selectedPaymentMethod: "paypal_verified", paymentIntentId: input.capture.captureId,
    subtotal: subtotal.toFixed(2), grossSubtotal: subtotal.toFixed(2), taxableSubtotal: subtotal.toFixed(2), nonTaxableSubtotal: "0.00",
    tax: tax.toFixed(2), total: total.toFixed(2), remainingTenderAmount: "0.00", financialFinalizedAt: now,
    assignedTechId: routing.assignedCsrUserId, assignedShiftId: routing.assignedShiftId,
    assignedCsrUserId: routing.assignedCsrUserId, routeSource: routing.routeSource,
    routedTo: routing.routedTo, routingStrategy: routing.rule, routingStatus: routing.routingStatus,
    routingMessage: routing.routingMessage, routedAt: now,
    promisedMinutes: routing.promisedMinutes, estimatedReadyAt: routing.estimatedReadyAt,
    orderType: "ONLINE", fulfillmentStatus: "submitted", finalConfirmationAt: snapshot.confirmation?.confirmedAt ? new Date(snapshot.confirmation.confirmedAt) : now,
    legalDisclaimerAccepted: true, legalDisclaimerText: snapshot.confirmation?.legalDisclaimerText ?? null,
    checkoutConversionSnapshot: snapshot, taxSnapshot: { schemaVersion: 3, pendingTender: false, tender: "paypal" },
  }).returning();
  if (!order) throw new Error("Digital order insert did not return an order");
  for (const [index, line] of lines.entries()) {
    const stock = plan[index];
    if (!stock || stock.catalogItemId !== line.catalog_item_id) throw new PaymentServiceError(409, "DIGITAL_ATTEMPT_CORRUPT", "Prepared checkout line mapping is invalid");
    await tx.insert(orderItemsTable).values({
      orderId: order.id, catalogItemId: line.catalog_item_id, catalogItemName: line.catalog_display_name ?? line.merchant_name ?? `Item ${line.catalog_item_id}`,
      optionId: stock.optionId, inventoryItemId: stock.inventoryItemId, inventoryQuantitySnapshot: stock.baseUnitQuantity,
      quantity: line.quantity, unitPrice: Number(line.unit_price).toFixed(2), totalPrice: (Number(line.unit_price) * line.quantity).toFixed(2),
      variantSnapshot: { inventoryStockSnapshot: { inventoryCatalogItemId: stock.inventoryCatalogItemId, inventoryItemId: stock.inventoryItemId, locationEvaluation: stock.locationEvaluation }, ...(stock.specialComponents ? { specialComponents: stock.specialComponents } : {}) },
      skuSnapshot: line.merchant_sku ?? null, alavontName: line.receipt_alavont_name ?? null, luciferCruzName: line.merchant_name ?? null,
      receiptName: line.receipt_name ?? line.merchant_name ?? null, labelName: line.label_name ?? line.merchant_name ?? null, labName: line.lab_name ?? line.receipt_alavont_name ?? null,
      wooProductId: line.woo_product_id ?? null, wooVariationId: line.woo_variation_id ?? null,
    });
  }
  const [paymentAttempt] = await tx.insert(paymentAttemptsTable).values({
    tenantId: input.tenantId, orderId: order.id, provider: "paypal", providerEnvironment: attempt.providerEnvironment,
    providerOrderId: attempt.providerOrderId, idempotencyKey: `digital-attempt:${attempt.id}`,
    requestedAmount: attempt.requestedAmount, requestedCurrency: attempt.requestedCurrency, fundingSource: input.capture.fundingSource ?? attempt.fundingSource,
    capturedAmount: input.capture.amount.value, capturedCurrency: input.capture.amount.currency, state: "captured", reconciliationState: "resolved",
  }).returning();
  if (!paymentAttempt) throw new Error("Digital payment attempt insert did not return a row");
  await tx.insert(paymentCapturesTable).values({ tenantId: input.tenantId, paymentAttemptId: paymentAttempt.id, provider: "paypal", providerEnvironment: attempt.providerEnvironment, providerCaptureId: input.capture.captureId, amount: input.capture.amount.value, currency: input.capture.amount.currency, state: "completed", capturedAt: now }).onConflictDoNothing();
  await deductPaidOrderInventory(order, { actorId: input.actor.id, actorEmail: input.actor.email, actorRole: input.actor.role, ipAddress: input.actor.ipAddress }, tx);
  await enqueueOrderCreated(tx, input.tenantId, order.id, order.createdAt);
  await tx.update(digitalCheckoutAttemptsTable).set({ finalizedOrderId: order.id, state: "finalized", reconciliationState: "resolved", failureClass: null }).where(eq(digitalCheckoutAttemptsTable.id, attempt.id));
  return { order, replayed: false as const, routing, itemCount: lines.reduce((total, line) => total + line.quantity, 0) };
}

export async function createDigitalProviderOrder(input: { tenantId: number; customerId: number; attemptId: number; provider: PaymentProvider; fundingSource?: "google_pay" }) {
  const prepared = await db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${input.tenantId}, ${input.attemptId})`);
    const [attempt] = await tx.select().from(digitalCheckoutAttemptsTable).where(and(eq(digitalCheckoutAttemptsTable.id, input.attemptId), eq(digitalCheckoutAttemptsTable.tenantId, input.tenantId), eq(digitalCheckoutAttemptsTable.customerId, input.customerId))).for("update").limit(1);
    if (!attempt) throw new PaymentServiceError(404, "DIGITAL_ATTEMPT_NOT_FOUND", "Digital checkout attempt not found");
    if (attempt.providerOrderId) {
      if (!["created", "capturing"].includes(attempt.state) || (attempt.fundingSource === "google_pay") !== (input.fundingSource === "google_pay")) throw new PaymentServiceError(409, "PAYMENT_RECONCILIATION_REQUIRED", "Resolve the current payment before changing method");
      return attempt;
    }
    if (attempt.state !== "prepared") throw new PaymentServiceError(409, "PAYMENT_RECONCILIATION_REQUIRED", "Digital checkout requires reconciliation");
    await tx.update(digitalCheckoutAttemptsTable).set({ state: "creating", ...(input.fundingSource ? { fundingSource: input.fundingSource } : {}) }).where(eq(digitalCheckoutAttemptsTable.id, attempt.id));
    return attempt;
  });
  if (prepared.providerOrderId) return { attemptId: prepared.id, providerOrderId: prepared.providerOrderId, replayed: true };
  let providerOrder: ProviderOrder;
  try { providerOrder = await input.provider.createOrder({ amount: { value: String(prepared.requestedAmount), currency: prepared.requestedCurrency }, requestId: `digital-create-${prepared.id}`, internalOrderId: prepared.id, ...(input.fundingSource ? { fundingSource: input.fundingSource } : {}) }); }
  catch (error) { await db.update(digitalCheckoutAttemptsTable).set({ state: "reconciliation_required", reconciliationState: "pending", failureClass: "provider_error" }).where(eq(digitalCheckoutAttemptsTable.id, prepared.id)); throw error; }
  if (!sameMoney(providerOrder.amount.value, String(prepared.requestedAmount)) || providerOrder.amount.currency !== prepared.requestedCurrency) throw new PaymentServiceError(502, "PROVIDER_AMOUNT_MISMATCH", "Provider order amount mismatch");
  await db.update(digitalCheckoutAttemptsTable).set({ providerOrderId: providerOrder.id, state: "created" }).where(and(eq(digitalCheckoutAttemptsTable.id, prepared.id), eq(digitalCheckoutAttemptsTable.state, "creating")));
  return { attemptId: prepared.id, providerOrderId: providerOrder.id, approvalUrl: providerOrder.approvalUrl, replayed: false };
}
