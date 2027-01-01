import { hasSpeedHandoff, readSpeedHandoff } from "./speedHandoff";
import { getCheckoutTaxSettings } from "../lib/checkoutNormalizer";
import { activeStorefrontClosure, loadStorefrontClosures, STOREFRONT_CLOSURE_LOCK } from "../lib/storefrontClosures";
import { loadPickupSchedule, validatePickupSelection } from "../lib/pickupScheduling";
import { queueUberDeliveryForPaidOrder } from "../lib/uberFulfillment";
import { allocateOrderLineRefundTax } from "../lib/refundAccounting";
import { centsToDollars, dollarsToCents } from "../lib/tenderTax";
import { readReviewedDigitalFinancial, reviewedQuoteMatchesLines } from "./reviewedDigitalQuote";
import { reserveDigitalCheckoutCredit, resolveDigitalCheckoutCredit, assertCustomerCanOrder } from "./customerCredit";
import { and, eq, sql, gt, ne, inArray } from "drizzle-orm";
import {
  db, digitalCheckoutAttemptsTable, orderItemsTable, ordersTable,
  paymentAttemptsTable, paymentCapturesTable, checkoutQuotesTable, orderFulfillmentGroupsTable, uberDeliveryQuotesTable, carrierQuotesTable, orderTaxSnapshotsTable,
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
  merchant_sku?: string; woo_product_id?: string; woo_variation_id?: string; is_taxable?: boolean;
};
type PlanLine = { catalogItemId: number; optionId: number; inventoryItemId: number; inventoryCatalogItemId: number; baseUnitQuantity: string; locationEvaluation: "PER_LOCATION" | "COMBINED_LOCATIONS"; specialComponents: unknown };
type Snapshot = { conversionToken?: string; lines?: PreparedLine[]; totals?: { subtotal?: number; tax?: number; total?: number }; checkoutPlan?: { lines?: PlanLine[] }; confirmation?: { confirmedAt?: string; legalDisclaimerText?: string } };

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
  await queueUberDeliveryForPaidOrder(result.order.tenantId, result.order.id).catch(err => logger.warn({ err, orderId: result.order.id }, "Paid digital Uber handoff requires reconciliation"));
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
  if (hasSpeedHandoff(snapshot) && !readSpeedHandoff(snapshot)?.consentAt) throw new PaymentServiceError(409, "CUSTOMER_CONSENT_REQUIRED", "Customer handoff consent is missing");
  const lines = snapshot.lines;
  const plan = snapshot.checkoutPlan?.lines;
  if (!Array.isArray(lines) || !Array.isArray(plan) || lines.length === 0 || lines.length !== plan.length) {
    throw new PaymentServiceError(409, "DIGITAL_ATTEMPT_CORRUPT", "Prepared checkout plan is incomplete");
  }
  const reviewed = readReviewedDigitalFinancial((snapshot as { reviewedFinancial?: unknown }).reviewedFinancial);
  const subtotal = Number(snapshot.totals?.subtotal);
  const tax = Number(snapshot.totals?.tax ?? 0);
  const total = Number(snapshot.totals?.total);
  if (!Number.isFinite(subtotal) || !Number.isFinite(tax) || !Number.isFinite(total) || !sameMoney(String(reviewed ? reviewed.dueCents / 100 : total), String(attempt.requestedAmount))) {
    throw new PaymentServiceError(409, "DIGITAL_ATTEMPT_CORRUPT", "Prepared checkout total is invalid");
  }
  const now = new Date();
  const routing = await decideRouting(input.tenantId, tx);
  const [order] = await tx.insert(ordersTable).values({
    tenantId: input.tenantId, customerId: attempt.customerId, status: "confirmed", paymentStatus: "paid",
    paymentMethod: "paypal_verified", selectedPaymentMethod: "paypal_verified", paymentIntentId: input.capture.captureId,
    subtotal: subtotal.toFixed(2), grossSubtotal: reviewed ? (reviewed.grossSubtotalCents / 100).toFixed(2) : subtotal.toFixed(2),
    taxableSubtotal: reviewed ? (reviewed.taxableSubtotalCents / 100).toFixed(2) : subtotal.toFixed(2), nonTaxableSubtotal: reviewed ? (reviewed.nonTaxableSubtotalCents / 100).toFixed(2) : "0.00",
    discountTotal: reviewed ? (reviewed.discountCents / 100).toFixed(2) : "0.00",
    customerCreditApplied: reviewed ? (reviewed.creditCents / 100).toFixed(2) : "0.00",
    ...(reviewed ? { shippingAddress: reviewed.shippingAddress, deliveryFee: (reviewed.deliveryFeeCents / 100).toFixed(2),
      pickupLocationId: reviewed.pickup?.locationId, pickupAt: reviewed.pickup ? new Date(reviewed.pickup.pickupAt) : null,
      pickupScheduleSnapshot: reviewed.pickupSchedule, deliveryMethod: reviewed.deliveryMethod,
      deliveryQuoteId: typeof reviewed.deliveryQuote?.quoteId === "string" ? reviewed.deliveryQuote.quoteId : null,
      deliveryQuoteSnapshot: reviewed.deliveryQuote, deliveryCurrency: typeof reviewed.deliveryQuote?.currency === "string" ? reviewed.deliveryQuote.currency : null,
      notes: (snapshot as { notes?: string }).notes ?? null,
      cashDiscountSnapshot: reviewed.cashDiscountSnapshot } : {}),
    tax: tax.toFixed(2), total: total.toFixed(2), remainingTenderAmount: "0.00", financialFinalizedAt: now,
    assignedTechId: routing.assignedCsrUserId, assignedShiftId: routing.assignedShiftId,
    assignedCsrUserId: routing.assignedCsrUserId, routeSource: routing.routeSource,
    routedTo: routing.routedTo, routingStrategy: routing.rule, routingStatus: routing.routingStatus,
    routingMessage: routing.routingMessage, routedAt: now,
    promisedMinutes: routing.promisedMinutes, estimatedReadyAt: reviewed?.pickup?.mode === "scheduled" ? new Date(reviewed.pickup.pickupAt) : routing.estimatedReadyAt,
    orderType: "ONLINE", fulfillmentStatus: "submitted", finalConfirmationAt: snapshot.confirmation?.confirmedAt ? new Date(snapshot.confirmation.confirmedAt) : now,
    legalDisclaimerAccepted: true, legalDisclaimerText: snapshot.confirmation?.legalDisclaimerText ?? null,
    checkoutConversionSnapshot: snapshot, taxSnapshot: { ...(reviewed?.taxSnapshot ?? {}), schemaVersion: 3, pendingTender: false, tender: "paypal" },
  }).returning();
  if (!order) throw new Error("Digital order insert did not return an order");
  const commission = snapshot as { employeeSale?: boolean; commissionEligibility?: Record<string, string> };
  const groupIdByLine = new Map<number, number>();
  const allocations = reviewed ? allocateOrderLineRefundTax({
    lines: lines.map((line, lineIndex) => ({ lineIndex, orderItemId: lineIndex + 1, catalogItemId: line.catalog_item_id, quantity: line.quantity, unitPriceCents: dollarsToCents(line.unit_price), taxable: line.is_taxable !== false, couponDiscountCents: reviewed.couponDiscounts[lineIndex] })),
    taxableDiscountCents: 0, nonTaxableDiscountCents: 0, taxCents: reviewed.taxCents,
  }) : [];
  if (reviewed) {
    const feeGroup = reviewed.groupPlans.find(group => group.method === "uber_direct" || group.method === "csr_delivery") ?? reviewed.groupPlans[0];
    for (const group of reviewed.groupPlans) {
      const merchandiseCents = group.lineIndexes.reduce((sum, index) => sum + allocations[index]!.grossCents - allocations[index]!.discountCents, 0);
      const taxCents = group.lineIndexes.reduce((sum, index) => sum + allocations[index]!.taxCents, 0);
      const feeCents = (group === feeGroup ? Number(reviewed.deliveryQuote?.feeCents ?? 0) + reviewed.tipCents : 0) + (group.method === "carrier" ? Number(reviewed.carrierQuote?.feeCents ?? 0) : 0);
      const delivery = group.method === "carrier" ? reviewed.carrierQuote : group.method === "uber_direct" || group.method === "csr_delivery" ? reviewed.deliveryQuote : null;
      const [row] = await tx.insert(orderFulfillmentGroupsTable).values({
        tenantId: input.tenantId, orderId: order.id, groupKey: group.key, provider: group.provider,
        method: group.method, inventoryOwnerSnapshot: group.provider === "cj" ? "cj_supplier" : group.provider,
        fulfillmentOriginSnapshot: group.provider === "cj" ? { type: "supplier", provider: "cj" } : { type: "inventory_location", locationId: reviewed.locationId },
        destinationSnapshot: group.method === "pickup" ? { type: "pickup", locationId: reviewed.pickup?.locationId, pickupAt: reviewed.pickup?.pickupAt } : { type: "customer_address", address: reviewed.shippingAddress },
        quoteId: typeof delivery?.quoteId === "string" ? delivery.quoteId : null, quoteSnapshot: delivery,
        merchandiseSubtotal: centsToDollars(merchandiseCents), tax: centsToDollars(taxCents), fee: centsToDollars(feeCents), total: centsToDollars(merchandiseCents + taxCents + feeCents),
        currency: typeof delivery?.currency === "string" ? delivery.currency : "usd", taxSnapshot: { taxCents, ...reviewed.taxSnapshot }, status: "submitted",
      }).returning({ id: orderFulfillmentGroupsTable.id });
      for (const index of group.lineIndexes) groupIdByLine.set(index, row!.id);
    }
  }
  for (const [index, line] of lines.entries()) {
    const stock = plan[index];
    if (!stock || stock.catalogItemId !== line.catalog_item_id) throw new PaymentServiceError(409, "DIGITAL_ATTEMPT_CORRUPT", "Prepared checkout line mapping is invalid");
    const [storedItem] = await tx.insert(orderItemsTable).values({
      orderId: order.id, fulfillmentGroupId: groupIdByLine.get(index), catalogItemId: line.catalog_item_id, catalogItemName: line.catalog_display_name ?? line.merchant_name ?? `Item ${line.catalog_item_id}`,
      optionId: stock.optionId, inventoryItemId: stock.inventoryItemId, inventoryQuantitySnapshot: stock.baseUnitQuantity,
      ...(reviewed ? { commissionEligibilitySnapshot: commission.commissionEligibility?.[String(line.catalog_item_id)] ?? "unclassified", commissionGrossAmount: centsToDollars(allocations[index]!.grossCents), commissionDiscountAmount: centsToDollars(allocations[index]!.discountCents) } : {}),
      quantity: line.quantity, unitPrice: Number(line.unit_price).toFixed(2), totalPrice: (Number(line.unit_price) * line.quantity).toFixed(2),
      variantSnapshot: { inventoryStockSnapshot: { inventoryCatalogItemId: stock.inventoryCatalogItemId, inventoryItemId: stock.inventoryItemId, locationEvaluation: stock.locationEvaluation }, ...(stock.specialComponents ? { specialComponents: stock.specialComponents } : {}) },
      skuSnapshot: line.merchant_sku ?? null, alavontName: line.receipt_alavont_name ?? null, luciferCruzName: line.merchant_name ?? null,
      receiptName: line.receipt_name ?? line.merchant_name ?? null, labelName: line.label_name ?? line.merchant_name ?? null, labName: line.lab_name ?? line.receipt_alavont_name ?? null,
      wooProductId: line.woo_product_id ?? null, wooVariationId: line.woo_variation_id ?? null,
    }).returning({ id: orderItemsTable.id });
    if (reviewed && allocations[index]) allocations[index] = { ...allocations[index], orderItemId: storedItem!.id };
  }
  if (reviewed) {
    const originalTenderAllocations = { schemaVersion: 1, totalCents: reviewed.totalCents, allocations: [...(reviewed.creditCents ? [{ tender: "customer_credit", amountCents: reviewed.creditCents }] : []), { tender: "paypal", amountCents: reviewed.dueCents }] };
    const tenderAllocation = { customerCreditCents: reviewed.creditCents, externalTenderCents: reviewed.dueCents, taxableMerchandiseCents: reviewed.taxableSubtotalCents, taxCents: reviewed.taxCents };
    const reviewedTax = { ...reviewed.taxSnapshot, pendingTender: false, originalTenderAllocations, tenderAllocation, lineTaxAllocations: allocations, commission: { schemaVersion: 1, employeeSale: commission.employeeSale === true, lines: allocations.map(line => ({ orderItemId: line.orderItemId, catalogItemId: line.catalogItemId, eligibility: commission.commissionEligibility?.[String(line.catalogItemId)] ?? "unclassified", grossCents: line.grossCents, discountCents: line.discountCents })) } };
    await tx.update(ordersTable).set({
      taxSnapshot: reviewedTax,
      checkoutConversionSnapshot: { ...snapshot, checkoutConversionToken: snapshot.conversionToken, tip: { amount: reviewed.tipCents / 100, recipient: "csr" }, pricingSnapshot: { subtotal: reviewed.merchandiseCents / 100, total: reviewed.totalCents / 100, totalBeforeTip: (reviewed.totalCents - reviewed.tipCents) / 100, deliveryFee: reviewed.deliveryFeeCents / 100, tipAmount: reviewed.tipCents / 100, tax: reviewed.taxCents / 100, customerTax: reviewed.taxCents / 100, taxRate: reviewed.taxSnapshot.taxRate } },
    }).where(eq(ordersTable.id, order.id));
    await tx.insert(orderTaxSnapshotsTable).values({
      tenantId: input.tenantId, orderId: order.id,
      jurisdiction: String(reviewed.taxSnapshot.jurisdiction),
      locationId: reviewed.locationId, taxConfigurationId: Number(reviewed.taxSnapshot.taxConfigurationId),
      grossSales: centsToDollars(reviewed.grossSubtotalCents), taxRate: String(reviewed.taxSnapshot.taxRate),
      taxableSubtotal: centsToDollars(reviewed.taxableSubtotalCents), nonTaxableSubtotal: centsToDollars(reviewed.nonTaxableSubtotalCents),
      discountAmount: centsToDollars(reviewed.discountCents), cashDiscountAmount: "0.00",
      taxCollected: centsToDollars(reviewed.taxCents), taxCalculated: centsToDollars(reviewed.taxCents), taxRefunded: "0.00",
      roundingPolicy: "round_half_away_from_zero_per_order", tender: "paypal",
      exemptionReason: typeof reviewed.taxSnapshot.exemptionReason === "string" ? reviewed.taxSnapshot.exemptionReason : null,
      snapshotJson: { tax: reviewedTax, cashDiscount: reviewed.cashDiscountSnapshot, tenderAllocation, originalTenderAllocations, lineTaxAllocations: allocations },
    });
  }
  const [paymentAttempt] = await tx.insert(paymentAttemptsTable).values({
    tenantId: input.tenantId, orderId: order.id, provider: "paypal", providerEnvironment: attempt.providerEnvironment,
    providerOrderId: attempt.providerOrderId, idempotencyKey: `digital-attempt:${attempt.id}`,
    requestedAmount: attempt.requestedAmount, requestedCurrency: attempt.requestedCurrency, fundingSource: input.capture.fundingSource ?? attempt.fundingSource,
    capturedAmount: input.capture.amount.value, capturedCurrency: input.capture.amount.currency, state: "captured", reconciliationState: "resolved",
  }).returning();
  if (!paymentAttempt) throw new Error("Digital payment attempt insert did not return a row");
  const [storedCapture] = await tx.insert(paymentCapturesTable).values({ tenantId: input.tenantId, paymentAttemptId: paymentAttempt.id, provider: "paypal", providerEnvironment: attempt.providerEnvironment, providerCaptureId: input.capture.captureId, amount: input.capture.amount.value, currency: input.capture.amount.currency, state: "completed", capturedAt: now }).onConflictDoNothing().returning({ id: paymentCapturesTable.id });
  if (!storedCapture) throw new PaymentServiceError(409, "CAPTURE_ALREADY_BOUND", "Provider capture is already linked to payment");
  if (reviewed && reviewed.creditCents > 0) await resolveDigitalCheckoutCredit(tx, { tenantId: input.tenantId, customerId: attempt.customerId, attemptId: attempt.id, orderId: order.id, amountCents: reviewed.creditCents });
  await deductPaidOrderInventory(order, { actorId: input.actor.id, actorEmail: input.actor.email, actorRole: input.actor.role, ipAddress: input.actor.ipAddress }, tx);
  await enqueueOrderCreated(tx, input.tenantId, order.id, order.createdAt);
  await tx.update(digitalCheckoutAttemptsTable).set({ finalizedOrderId: order.id, state: "finalized", reconciliationState: "resolved", failureClass: null }).where(eq(digitalCheckoutAttemptsTable.id, attempt.id));
  return { order, replayed: false as const, routing, itemCount: lines.reduce((total, line) => total + line.quantity, 0) };
}

export async function createDigitalProviderOrder(input: { tenantId: number; customerId: number; attemptId: number; provider: PaymentProvider; fundingSource?: "google_pay"; providerEnvironment?: string }) {
  const prepared = await db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${input.tenantId}, ${input.attemptId})`);
    const [attempt] = await tx.select().from(digitalCheckoutAttemptsTable).where(and(eq(digitalCheckoutAttemptsTable.id, input.attemptId), eq(digitalCheckoutAttemptsTable.tenantId, input.tenantId), eq(digitalCheckoutAttemptsTable.customerId, input.customerId))).for("update").limit(1);
    if (!attempt) throw new PaymentServiceError(404, "DIGITAL_ATTEMPT_NOT_FOUND", "Digital checkout attempt not found");
    if (input.providerEnvironment && attempt.providerEnvironment !== input.providerEnvironment) throw new PaymentServiceError(409, "PAYMENT_ENVIRONMENT_MISMATCH", "Original payment environment required");
    if (hasSpeedHandoff(attempt.checkoutSnapshot) && !readSpeedHandoff(attempt.checkoutSnapshot)?.consentAt) throw new PaymentServiceError(409, "CUSTOMER_CONSENT_REQUIRED", "Customer must review and approve the handoff");
    if (attempt.providerOrderId) {
      if (attempt.failureClass === "confirmed_instrument_declined") throw new PaymentServiceError(409, "PAYMENT_DECLINED_RESTART", "Cancel the declined attempt and start a new checkout");
      if (!["created"].includes(attempt.state) || (attempt.fundingSource === "google_pay") !== (input.fundingSource === "google_pay")) throw new PaymentServiceError(409, "PAYMENT_RECONCILIATION_REQUIRED", "Resolve the current payment before changing method");
      return attempt;
    }
    if (attempt.state !== "prepared") throw new PaymentServiceError(409, "PAYMENT_RECONCILIATION_REQUIRED", "Digital checkout requires reconciliation");
    const snapshot = attempt.checkoutSnapshot as { reviewedFinancial?: unknown; checkoutTaxQuoteToken?: string; quoteExpiresAt?: string; lines?: PreparedLine[] };
    const reviewed = readReviewedDigitalFinancial(snapshot.reviewedFinancial);
    if (!reviewed || !Array.isArray(snapshot.lines) || !reviewedQuoteMatchesLines(reviewed, snapshot.lines) || !snapshot.checkoutTaxQuoteToken || !snapshot.quoteExpiresAt || Date.parse(snapshot.quoteExpiresAt) <= Date.now() || reviewed.dueCents !== Math.round(Number(attempt.requestedAmount) * 100)) throw new PaymentServiceError(409, "CHECKOUT_QUOTE_STALE", "Review a new checkout quote");
    await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(${input.tenantId}, ${STOREFRONT_CLOSURE_LOCK})`);
    const { windows } = await loadStorefrontClosures(input.tenantId, tx);
    if (activeStorefrontClosure(windows) || (reviewed.pickup && activeStorefrontClosure(windows, Date.parse(reviewed.pickup.pickupAt)))) throw new PaymentServiceError(409, "STOREFRONT_CLOSED", "Storefront or pickup window closed");
    if (reviewed.pickup) {
      const scheduleRows = await tx.execute<{ version: number }>(sql`SELECT version FROM location_pickup_schedules WHERE tenant_id=${input.tenantId} AND location_id=${reviewed.pickup.locationId} FOR SHARE`);
      if (scheduleRows.rows.length !== 1 || Number(scheduleRows.rows[0]!.version) !== Number((reviewed.pickupSchedule as { scheduleVersion?: number } | null)?.scheduleVersion)) throw new PaymentServiceError(409, "CHECKOUT_QUOTE_STALE", "Pickup schedule changed");
      const schedule = await loadPickupSchedule(input.tenantId, reviewed.pickup.locationId);
      validatePickupSelection(schedule, reviewed.pickup.mode === "scheduled" ? reviewed.pickup.pickupAt : undefined);
    }
    const taxSettings = await getCheckoutTaxSettings(input.tenantId, reviewed.locationId ?? undefined);
    if (taxSettings.taxConfigurationId !== reviewed.taxSnapshot.taxConfigurationId || taxSettings.taxRate !== reviewed.taxSnapshot.taxRate) throw new PaymentServiceError(409, "CHECKOUT_QUOTE_STALE", "Tax configuration changed");
    await assertCustomerCanOrder(tx, input.tenantId, input.customerId);
    const conversionToken = (attempt.checkoutSnapshot as Snapshot).conversionToken;
    if (!conversionToken) throw new PaymentServiceError(409, "CHECKOUT_QUOTE_STALE", "Review a new checkout");
    const [placedOrder] = await tx.select({ id: ordersTable.id }).from(ordersTable).where(and(
      eq(ordersTable.tenantId, input.tenantId), eq(ordersTable.customerId, input.customerId),
      sql`${ordersTable.checkoutConversionSnapshot}->>'checkoutConversionToken' = ${conversionToken}`,
    )).limit(1);
    if (placedOrder) throw new PaymentServiceError(409, "CHECKOUT_ALREADY_PLACED", "This checkout has already been placed");
    const [unresolved] = await tx.select({ id: digitalCheckoutAttemptsTable.id }).from(digitalCheckoutAttemptsTable).where(and(
      eq(digitalCheckoutAttemptsTable.tenantId, input.tenantId), eq(digitalCheckoutAttemptsTable.customerId, input.customerId), ne(digitalCheckoutAttemptsTable.id, attempt.id),
      inArray(digitalCheckoutAttemptsTable.state, ["creating", "created", "approved", "capturing", "captured", "reconciliation_required"]),
    )).limit(1);
    if (unresolved) throw new PaymentServiceError(409, "DIGITAL_PAYMENT_ALREADY_PENDING", "Resolve your previous payment");
    const consumed = await tx.update(checkoutQuotesTable).set({ status: "consumed", consumedAt: new Date() }).where(and(
      eq(checkoutQuotesTable.id, snapshot.checkoutTaxQuoteToken), eq(checkoutQuotesTable.tenantId, input.tenantId), eq(checkoutQuotesTable.customerId, input.customerId), eq(checkoutQuotesTable.status, "quoted"), gt(checkoutQuotesTable.expiresAt, new Date()),
    )).returning({ id: checkoutQuotesTable.id });
    if (!consumed.length) throw new PaymentServiceError(409, "CHECKOUT_QUOTE_STALE", "Review a new checkout quote");
    if (reviewed.deliveryQuote) {
      if (typeof reviewed.deliveryQuote.quoteId !== "string") throw new PaymentServiceError(409, "CHECKOUT_QUOTE_STALE", "Delivery quote unavailable");
      const claimed = await tx.update(uberDeliveryQuotesTable).set({ status: "consumed", consumedAt: new Date() }).where(and(eq(uberDeliveryQuotesTable.id, reviewed.deliveryQuote.quoteId), eq(uberDeliveryQuotesTable.tenantId, input.tenantId), eq(uberDeliveryQuotesTable.customerId, input.customerId), eq(uberDeliveryQuotesTable.status, "quoted"), gt(uberDeliveryQuotesTable.expiresAt, new Date()))).returning({ id: uberDeliveryQuotesTable.id });
      if (!claimed.length) throw new PaymentServiceError(409, "CHECKOUT_QUOTE_STALE", "Delivery quote unavailable");
    }
    if (reviewed.carrierQuote) {
      if (typeof reviewed.carrierQuote.quoteId !== "string") throw new PaymentServiceError(409, "CHECKOUT_QUOTE_STALE", "Carrier quote unavailable");
      const claimed = await tx.update(carrierQuotesTable).set({ status: "consumed", consumedAt: new Date() }).where(and(eq(carrierQuotesTable.id, reviewed.carrierQuote.quoteId), eq(carrierQuotesTable.tenantId, input.tenantId), eq(carrierQuotesTable.customerId, input.customerId), eq(carrierQuotesTable.status, "quoted"), gt(carrierQuotesTable.expiresAt, new Date()))).returning({ id: carrierQuotesTable.id });
      if (!claimed.length) throw new PaymentServiceError(409, "CHECKOUT_QUOTE_STALE", "Carrier quote unavailable");
    }
    if (reviewed.creditCents > 0) await reserveDigitalCheckoutCredit(tx, { tenantId: input.tenantId, customerId: input.customerId, attemptId: input.attemptId, amountCents: reviewed.creditCents });
    await tx.update(digitalCheckoutAttemptsTable).set({ state: "creating", ...(input.fundingSource ? { fundingSource: input.fundingSource } : {}) }).where(eq(digitalCheckoutAttemptsTable.id, attempt.id));
    return attempt;
  });
  if (prepared.providerOrderId) return { attemptId: prepared.id, providerOrderId: prepared.providerOrderId, replayed: true };
  let providerOrder: ProviderOrder;
  try { providerOrder = await input.provider.createOrder({ amount: { value: String(prepared.requestedAmount), currency: prepared.requestedCurrency }, requestId: `digital-create-${prepared.id}`, internalOrderId: prepared.id, ...(input.fundingSource ? { fundingSource: input.fundingSource } : {}) }); }
  catch (error) { await db.update(digitalCheckoutAttemptsTable).set({ state: "reconciliation_required", reconciliationState: "pending", failureClass: "provider_error" }).where(eq(digitalCheckoutAttemptsTable.id, prepared.id)); throw error; }
  if (!sameMoney(providerOrder.amount.value, String(prepared.requestedAmount)) || providerOrder.amount.currency !== prepared.requestedCurrency) {
    await db.update(digitalCheckoutAttemptsTable).set({ providerOrderId: providerOrder.id, state: "reconciliation_required", reconciliationState: "manual_review", failureClass: "provider_amount_mismatch" }).where(eq(digitalCheckoutAttemptsTable.id, prepared.id));
    throw new PaymentServiceError(502, "PROVIDER_AMOUNT_MISMATCH", "Provider order amount mismatch");
  }
  await db.update(digitalCheckoutAttemptsTable).set({ providerOrderId: providerOrder.id, state: "created" }).where(and(eq(digitalCheckoutAttemptsTable.id, prepared.id), eq(digitalCheckoutAttemptsTable.state, "creating")));
  return { attemptId: prepared.id, providerOrderId: providerOrder.id, approvalUrl: providerOrder.approvalUrl, replayed: false };
}
