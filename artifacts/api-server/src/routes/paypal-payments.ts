import { hasSpeedHandoff, readSpeedHandoff, SPEED_HANDOFF_CUSTOMER_TERMS } from "../payments/speedHandoff";
import { readReviewedDigitalFinancial, reviewedQuoteMatchesLines } from "../payments/reviewedDigitalQuote";
import { Router, type IRouter, type Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { requireAuth, loadDbUser, requireDbUser, requireApproved, requireCustomerCheckoutAccess, writeAuditLog } from "../lib/auth";
import { requirePermission } from "../lib/roles";
import { requireOnlinePayments } from "../payments/config";
import { loadTenantPaymentConfig, loadTenantPayPalMerchantId } from "../payments/tenantConfig";
import { PayPalProvider, PayPalProviderError } from "../payments/paypal";
import { PaymentService, PaymentServiceError } from "../payments/service";
import { classifyPaymentHold } from "../payments/paymentHoldPreview";
import type { PayPalTransmissionHeaders } from "../payments/provider";
import { deductPaidOrderInventory } from "../payments/inventory";
import { db, ordersTable, paymentAttemptsTable, paymentCapturesTable, paymentRefundsTable, paymentRecoveryInventoryReviewsTable, inventoryReservationsTable, auditLogsTable, digitalCheckoutAttemptsTable, paymentWebhookEventsTable } from "@workspace/db";
import { and, eq, isNull, sql, inArray } from "drizzle-orm";
import { releaseCustomerCredit, resolveDigitalCheckoutCredit, CustomerCreditError } from "../payments/customerCredit";
import { queueUberDeliveryForPaidOrder } from "../lib/uberFulfillment";
import { logger } from "../lib/logger";
import { requireTenantContext } from "../lib/tenantContext";
import { releaseInventoryReservationsForOrder } from "../lib/inventoryReservations";
import { createDigitalProviderOrder, finalizeDigitalCheckoutAttempt, finalizeDigitalCheckoutFromProvider } from "../payments/digitalCheckoutFinalizer";
import { activeStorefrontClosure, loadStorefrontClosures } from "../lib/storefrontClosures";

const router: IRouter = Router();
const limiter = rateLimit({ windowMs: 60_000, max: 30, standardHeaders: true, legacyHeaders: false, message: { error: "Payment requests rate-limited" } });
const customerAuth = [limiter, requireAuth, loadDbUser, requireDbUser, requireCustomerCheckoutAccess, requireTenantContext] as const;
const adminAuth = [limiter, requireAuth, loadDbUser, requireDbUser, requireApproved, requireTenantContext] as const;
const Id = z.coerce.number().int().positive();
const Create = z.object({ fundingSource: z.literal("google_pay").optional() }).strict();
const Capture = z.object({ attemptId: z.number().int().positive() }).strict();
const Cancel = z.object({ attemptId: z.number().int().positive() }).strict();
const Refund = z.object({ amount: z.string().regex(/^\d+\.\d{2}$/).optional(), reason: z.string().trim().min(3).max(500) }).strict();
const Recovery = z.object({ reason: z.string().trim().min(3).max(500) }).strict();
const CompleteInventoryReview = z.object({ pickupConfirmed: z.literal(true), reason: z.string().trim().min(3).max(500) }).strict();

function key(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{8,120}$/.test(value)) throw new PaymentServiceError(400, "INVALID_IDEMPOTENCY_KEY", "A valid Idempotency-Key header is required");
  return value;
}
async function service(tenantId: number) { const config = requireOnlinePayments(await loadTenantPaymentConfig(tenantId)); return new PaymentService(config, new PayPalProvider(config)); }
function fail(res: Response, error: unknown) {
  const known = error as { statusCode?: number; code?: string };
  res.status(known.statusCode ?? (error instanceof CustomerCreditError ? error.status : 502)).json({ error: known.code ?? "PAYMENT_PROVIDER_ERROR" });
}

/**
 * New provider orders are a customer-ordering operation, so they must honor
 * the tenant's storefront closure even when a caller bypasses the web UI.
 * Captures, webhooks, refunds, and reconciliation deliberately do not use
 * this guard: they complete or recover transactions that already existed.
 */
async function requireOrderingOpen(tenantId: number): Promise<void> {
  const closure = activeStorefrontClosure((await loadStorefrontClosures(tenantId)).windows);
  if (closure) throw new PaymentServiceError(409, "STOREFRONT_CLOSED", closure.message);
}

/** An untrusted webhook may select a candidate tenant only through an existing
 * provider identity. The selected tenant's secret still verifies the signature. */
async function webhookTenant(event: { resource?: Record<string, unknown> }): Promise<{ tenantId: number; environment: string } | null> {
  const resource = event.resource ?? {};
  const related = (resource.supplementary_data as { related_ids?: Record<string, unknown> } | undefined)?.related_ids ?? {};
  const ids = [resource.id, related.order_id, related.capture_id].filter((value): value is string =>
    typeof value === "string" && /^[A-Za-z0-9_-]{1,150}$/.test(value));
  const matches = new Map<string, { tenantId: number; environment: string }>();
  for (const id of ids) {
    const attempts = await db.select({ tenantId: paymentAttemptsTable.tenantId, environment: paymentAttemptsTable.providerEnvironment }).from(paymentAttemptsTable)
      .where(and(eq(paymentAttemptsTable.provider, "paypal"), eq(paymentAttemptsTable.providerOrderId, id)));
    const digitalAttempts = await db.select({ tenantId: digitalCheckoutAttemptsTable.tenantId, environment: digitalCheckoutAttemptsTable.providerEnvironment }).from(digitalCheckoutAttemptsTable)
      .where(and(eq(digitalCheckoutAttemptsTable.provider, "paypal"), eq(digitalCheckoutAttemptsTable.providerOrderId, id)));
    const captures = await db.select({ tenantId: paymentCapturesTable.tenantId, environment: paymentCapturesTable.providerEnvironment }).from(paymentCapturesTable)
      .where(and(eq(paymentCapturesTable.provider, "paypal"), eq(paymentCapturesTable.providerCaptureId, id)));
    const refunds = await db.select({ tenantId: paymentRefundsTable.tenantId, environment: paymentCapturesTable.providerEnvironment }).from(paymentRefundsTable)
      .innerJoin(paymentCapturesTable, eq(paymentRefundsTable.paymentCaptureId, paymentCapturesTable.id))
      .where(eq(paymentRefundsTable.providerRefundId, id));
    for (const match of [...attempts, ...digitalAttempts, ...captures, ...refunds]) matches.set(`${match.tenantId}:${match.environment}`, match);
  }
  return matches.size === 1 ? [...matches.values()][0] : null;
}

router.get("/payments/config", ...customerAuth, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try { const config = await loadTenantPaymentConfig(req.authorizedTenantId!); res.json(config.enabled ? { enabled: true, provider: "paypal", mode: config.mode, clientId: config.clientId, currency: "USD", countryCode: "US" } : { enabled: false, provider: "paypal", mode: "disabled" }); }
  catch { res.status(503).json({ enabled: false, provider: "paypal", mode: "disabled" }); }
});

// Attempt-native checkout deliberately has no /orders/:id before capture.
// These endpoints coexist with the legacy order-first endpoints for recovery
// of historical orders only; new storefront checkout must use these paths.
// Do not let an attempt ID address the unrelated orders table.
router.get("/payments/paypal/attempts/active", ...customerAuth, async (req, res) => {
  try {
    const [attempt] = await db.select({ attemptId: digitalCheckoutAttemptsTable.id, state: digitalCheckoutAttemptsTable.state }).from(digitalCheckoutAttemptsTable).where(and(
      eq(digitalCheckoutAttemptsTable.tenantId, req.authorizedTenantId!), eq(digitalCheckoutAttemptsTable.customerId, req.dbUser!.id),
      inArray(digitalCheckoutAttemptsTable.state, ["creating", "created", "approved", "capturing", "captured", "reconciliation_required"]),
    )).limit(1);
    res.setHeader("Cache-Control", "no-store");
    res.json(attempt ?? null);
  } catch (error) { fail(res, error); }
});
router.get("/payments/paypal/attempts/:attemptId", ...customerAuth, async (req, res) => {
  try {
    const attemptId = Id.parse(req.params.attemptId);
    const [attempt] = await db.select().from(digitalCheckoutAttemptsTable).where(and(
      eq(digitalCheckoutAttemptsTable.id, attemptId), eq(digitalCheckoutAttemptsTable.tenantId, req.authorizedTenantId!), eq(digitalCheckoutAttemptsTable.customerId, req.dbUser!.id),
    )).limit(1);
    if (!attempt) throw new PaymentServiceError(404, "DIGITAL_ATTEMPT_NOT_FOUND", "Digital checkout attempt not found");
    res.setHeader("Cache-Control", "no-store");
    const handoff = readSpeedHandoff(attempt.checkoutSnapshot);
    if (hasSpeedHandoff(attempt.checkoutSnapshot) && !handoff) throw new PaymentServiceError(409, "DIGITAL_ATTEMPT_CORRUPT", "Payment handoff unavailable");
    const snapshot = attempt.checkoutSnapshot as { lines?: Array<{ catalog_display_name?: string; receipt_name?: string; quantity: number; unit_price: number }>; reviewedFinancial?: unknown; quoteExpiresAt?: string };
    const financial = readReviewedDigitalFinancial(snapshot.reviewedFinancial);
    if (handoff && (!financial || !Array.isArray(snapshot.lines) || !reviewedQuoteMatchesLines(financial, snapshot.lines) || !snapshot.quoteExpiresAt)) throw new PaymentServiceError(409, "DIGITAL_ATTEMPT_CORRUPT", "Payment handoff unavailable");
    res.json({ amount: String(attempt.requestedAmount), currency: attempt.requestedCurrency, state: attempt.state,
      ...(handoff && financial ? { handoff: { consented: !!handoff.consentAt, expiresAt: snapshot.quoteExpiresAt, terms: SPEED_HANDOFF_CUSTOMER_TERMS,
        items: snapshot.lines!.map(line => ({ name: line.catalog_display_name ?? line.receipt_name ?? "Item", quantity: line.quantity, unitPrice: line.unit_price })),
        subtotal: financial.merchandiseCents / 100, discount: financial.discountCents / 100, tax: financial.taxCents / 100,
        total: financial.totalCents / 100, pickup: financial.pickup ? { ...financial.pickup, locationName: (financial.pickupSchedule as { locationName?: string } | null)?.locationName ?? null } : null, orderId: attempt.finalizedOrderId } } : {}),
    });
  } catch (error) { fail(res, error); }
});

// Customer consent can only be recorded by the authenticated owner of the
// member-owned attempt. The staff review did not constitute buyer approval.
router.post("/payments/paypal/attempts/:attemptId/consent", ...customerAuth, async (req, res) => {
  try {
    if (!z.object({ acceptedAllSalesFinal: z.literal(true) }).strict().safeParse(req.body).success) throw new PaymentServiceError(422, "CUSTOMER_CONSENT_REQUIRED", "Explicit final-sale confirmation is required");
    const attemptId = Id.parse(req.params.attemptId);
    const tenantId = req.authorizedTenantId!;
    const actor = req.dbUser!;
    const result = await db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${tenantId}, ${attemptId})`);
      const [attempt] = await tx.select().from(digitalCheckoutAttemptsTable).where(and(
        eq(digitalCheckoutAttemptsTable.id, attemptId), eq(digitalCheckoutAttemptsTable.tenantId, tenantId), eq(digitalCheckoutAttemptsTable.customerId, actor.id),
      )).for("update").limit(1);
      const handoff = readSpeedHandoff(attempt?.checkoutSnapshot);
      if (!attempt || !handoff) throw new PaymentServiceError(404, "DIGITAL_ATTEMPT_NOT_FOUND", "Payment handoff not found");
      if (handoff.consentAt) return { consented: true, replayed: true };
      const snapshot = attempt.checkoutSnapshot as Record<string, unknown>;
      if (attempt.state !== "prepared" || attempt.providerOrderId || typeof snapshot.quoteExpiresAt !== "string" || !Number.isFinite(Date.parse(snapshot.quoteExpiresAt)) || Date.parse(snapshot.quoteExpiresAt) <= Date.now()) throw new PaymentServiceError(409, "CHECKOUT_QUOTE_STALE", "Ask staff to review a new checkout");
      const financial = readReviewedDigitalFinancial(snapshot.reviewedFinancial);
      if (!financial || !Array.isArray(snapshot.lines) || !reviewedQuoteMatchesLines(financial, snapshot.lines)) throw new PaymentServiceError(409, "DIGITAL_ATTEMPT_CORRUPT", "Payment handoff unavailable");
      const consentAt = new Date().toISOString();
      await tx.update(digitalCheckoutAttemptsTable).set({ checkoutSnapshot: { ...snapshot, speedHandoff: { ...handoff, consentAt }, confirmation: { acceptedAllSalesFinal: true, confirmedAt: consentAt, legalDisclaimerText: SPEED_HANDOFF_CUSTOMER_TERMS } } }).where(eq(digitalCheckoutAttemptsTable.id, attempt.id));
      await tx.insert(auditLogsTable).values({ tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role, action: "SPEED_PAYMENT_HANDOFF_CONSENTED", resourceType: "digital_checkout_attempt", resourceId: String(attempt.id), metadata: { consentAt }, ipAddress: req.ip });
      return { consented: true, replayed: false };
    });
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch (error) { fail(res, error); }
});

// A cancellation is allowed only before any ambiguous or completed capture.
// The same advisory lock serializes cancellation with capture's durable claim.
router.post("/payments/paypal/attempts/:attemptId/cancel", ...customerAuth, async (req, res) => {
  try {
    const attemptId = Id.parse(req.params.attemptId);
    const tenantId = req.authorizedTenantId!;
    const customerId = req.dbUser!.id;
    const result = await db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${tenantId}, ${attemptId})`);
      const [attempt] = await tx.select().from(digitalCheckoutAttemptsTable).where(and(
        eq(digitalCheckoutAttemptsTable.id, attemptId), eq(digitalCheckoutAttemptsTable.tenantId, tenantId), eq(digitalCheckoutAttemptsTable.customerId, customerId),
      )).for("update").limit(1);
      if (!attempt) throw new PaymentServiceError(404, "DIGITAL_ATTEMPT_NOT_FOUND", "Digital checkout attempt not found");
      if (attempt.state === "cancelled") return { status: "cancelled", replayed: true };
      if (attempt.finalizedOrderId || !["prepared", "created"].includes(attempt.state)) throw new PaymentServiceError(409, "PAYMENT_RECONCILIATION_REQUIRED", "Payment must be reconciled");
      if (attempt.providerOrderId) {
        const config = requireOnlinePayments(await loadTenantPaymentConfig(tenantId));
        if (attempt.providerEnvironment !== config.environment) throw new PaymentServiceError(409, "PAYMENT_ENVIRONMENT_MISMATCH", "Original provider required");
        const providerOrder = await new PayPalProvider(config).getOrder(attempt.providerOrderId);
        const merchantId = await loadTenantPayPalMerchantId(tenantId, config.environment);
        if (providerOrder.id !== attempt.providerOrderId || (providerOrder.status !== "CREATED" && !(attempt.failureClass === "confirmed_instrument_declined" && providerOrder.status === "APPROVED")) || providerOrder.capture || providerOrder.payeeMerchantId !== merchantId || providerOrder.amount.currency !== attempt.requestedCurrency || Number(providerOrder.amount.value).toFixed(2) !== Number(attempt.requestedAmount).toFixed(2)) throw new PaymentServiceError(409, "PAYMENT_RECONCILIATION_REQUIRED", "Provider state prevents cancellation");
      } else if (attempt.state !== "prepared") throw new PaymentServiceError(409, "PAYMENT_RECONCILIATION_REQUIRED", "Provider identity missing");
      const reviewed = readReviewedDigitalFinancial((attempt.checkoutSnapshot as { reviewedFinancial?: unknown }).reviewedFinancial);
      if (attempt.state === "created" && reviewed && reviewed.creditCents > 0) await resolveDigitalCheckoutCredit(tx, { tenantId, customerId, attemptId, amountCents: reviewed.creditCents });
      await tx.update(digitalCheckoutAttemptsTable).set({ state: "cancelled", failureClass: "buyer_cancelled" }).where(eq(digitalCheckoutAttemptsTable.id, attempt.id));
      return { status: "cancelled", replayed: false };
    });
    res.json(result);
  } catch (error) { fail(res, error); }
});

router.post("/payments/paypal/attempts/:attemptId", ...customerAuth, async (req, res) => {
  try {
    await requireOrderingOpen(req.authorizedTenantId!);
    const attemptId = Id.parse(req.params.attemptId);
    const { fundingSource } = Create.parse(req.body);
    const config = requireOnlinePayments(await loadTenantPaymentConfig(req.authorizedTenantId!));
    const result = await createDigitalProviderOrder({ tenantId: req.authorizedTenantId!, customerId: req.dbUser!.id, attemptId, fundingSource, providerEnvironment: config.environment, provider: new PayPalProvider(config) });
    res.status(result.replayed ? 200 : 201).json(result);
  } catch (error) { fail(res, error); }
});

router.post("/payments/paypal/attempts/:attemptId/capture", ...customerAuth, async (req, res) => {
  try {
    const attemptId = Id.parse(req.params.attemptId);
    const tenantId = req.authorizedTenantId!;
    const actor = req.dbUser!;
    const [attempt] = await db.select().from(digitalCheckoutAttemptsTable).where(and(
      eq(digitalCheckoutAttemptsTable.id, attemptId), eq(digitalCheckoutAttemptsTable.tenantId, tenantId), eq(digitalCheckoutAttemptsTable.customerId, actor.id),
    )).limit(1);
    if (!attempt?.providerOrderId) throw new PaymentServiceError(409, "PAYMENT_NOT_READY", "Digital checkout is not ready for capture");
    if (hasSpeedHandoff(attempt.checkoutSnapshot) && !readSpeedHandoff(attempt.checkoutSnapshot)?.consentAt) throw new PaymentServiceError(409, "CUSTOMER_CONSENT_REQUIRED", "Customer must review and approve this payment");
    const config = requireOnlinePayments(await loadTenantPaymentConfig(tenantId));
    if (attempt.providerEnvironment !== config.environment) throw new PaymentServiceError(409, "PAYMENT_ENVIRONMENT_MISMATCH", "Digital checkout requires its original provider environment");
    const provider = new PayPalProvider(config);
    // Replays after a committed finalization are local only. A callback retry
    // cannot issue another provider capture.
    if (attempt.finalizedOrderId) { res.json({ orderId: attempt.finalizedOrderId, replayed: true }); return; }
    // PayPal's order representation binds the capture to the tenant's
    // configured merchant; a browser cannot choose a different payee.
    const expectedMerchantId = await loadTenantPayPalMerchantId(tenantId, config.environment);
    const authoritative = await provider.getOrder(attempt.providerOrderId);
    if (authoritative.id !== attempt.providerOrderId || authoritative.payeeMerchantId !== expectedMerchantId
      || Number(authoritative.amount.value).toFixed(2) !== Number(attempt.requestedAmount).toFixed(2) || authoritative.amount.currency !== attempt.requestedCurrency) {
      throw new PaymentServiceError(409, "CAPTURE_MISMATCH", "Provider order does not match this checkout");
    }
    // Never claim an order that the provider has not approved. A stale SDK
    // callback must not strand an unapproved order in a capturing state.
    if (authoritative.capture && authoritative.capture.status !== "COMPLETED") throw new PaymentServiceError(409, "PAYMENT_RECONCILIATION_REQUIRED", "Existing provider capture requires verification");
    if (authoritative.capture?.status !== "COMPLETED" && authoritative.status !== "APPROVED") throw new PaymentServiceError(409, "PAYMENT_APPROVAL_REQUIRED", "Provider approval is required before capture");
    // Claim capture before the external write. Cancellation cannot pass once
    // the claim exists; retries use the identical provider request identity.
    const finalizedDuringClaim = await db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${tenantId}, ${attemptId})`);
      const [current] = await tx.select().from(digitalCheckoutAttemptsTable).where(and(
        eq(digitalCheckoutAttemptsTable.id, attemptId), eq(digitalCheckoutAttemptsTable.tenantId, tenantId), eq(digitalCheckoutAttemptsTable.customerId, actor.id),
      )).for("update").limit(1);
      if (!current || current.providerOrderId !== attempt.providerOrderId || !["created", "capturing", "finalized"].includes(current.state)) throw new PaymentServiceError(409, "PAYMENT_RECONCILIATION_REQUIRED", "Checkout cannot be captured");
      if (current.finalizedOrderId) return current.finalizedOrderId;
      if (current.failureClass === "confirmed_instrument_declined" && authoritative.capture?.status !== "COMPLETED") throw new PaymentServiceError(409, "PAYMENT_DECLINED_RESTART", "Cancel the declined attempt and start a new checkout");
      if (current.state === "capturing" && authoritative.capture?.status !== "COMPLETED") throw new PaymentServiceError(409, "PAYMENT_RECONCILIATION_REQUIRED", "Capture still pending provider verification");
      if (current.state === "created") await tx.update(digitalCheckoutAttemptsTable).set({ state: "capturing" }).where(eq(digitalCheckoutAttemptsTable.id, current.id));
      return null;
    });
    if (finalizedDuringClaim) { res.json({ orderId: finalizedDuringClaim, replayed: true }); return; }
    let capture;
    try {
      capture = authoritative.capture?.status === "COMPLETED"
        ? await provider.getCapture(authoritative.capture.captureId)
        : await provider.captureOrder(attempt.providerOrderId, `digital-capture-${attempt.id}`);
    } catch (error) {
      // Only an explicit instrument decline + a fresh matching provider order
      // with no capture lets the buyer abandon this attempt. Do not convert
      // timeout, generic 422, pending capture, or failed lookup into a decline.
      if (error instanceof PayPalProviderError && error.providerIssue === "INSTRUMENT_DECLINED") {
        const fresh = await provider.getOrder(attempt.providerOrderId).catch(() => null);
        if (fresh && fresh.id === attempt.providerOrderId && fresh.payeeMerchantId === expectedMerchantId
          && Number(fresh.amount.value).toFixed(2) === Number(attempt.requestedAmount).toFixed(2) && fresh.amount.currency === attempt.requestedCurrency
          && ["APPROVED", "CREATED"].includes(fresh.status) && !fresh.capture) {
          const recovered = await db.transaction(async tx => {
            await tx.execute(sql`SELECT pg_advisory_xact_lock(${tenantId}, ${attemptId})`);
            const [updated] = await tx.update(digitalCheckoutAttemptsTable).set({ state: "created", failureClass: "confirmed_instrument_declined" }).where(and(
              eq(digitalCheckoutAttemptsTable.id, attemptId), eq(digitalCheckoutAttemptsTable.tenantId, tenantId),
              eq(digitalCheckoutAttemptsTable.customerId, actor.id), eq(digitalCheckoutAttemptsTable.state, "capturing"), isNull(digitalCheckoutAttemptsTable.finalizedOrderId),
            )).returning({ id: digitalCheckoutAttemptsTable.id });
            return Boolean(updated);
          });
          if (recovered) throw new PaymentServiceError(409, "PAYMENT_DECLINED_RESTART", "Choose another funding method after cancelling this unpaid attempt");
        }
      }
      throw error;
    }
    const finalized = await finalizeDigitalCheckoutAttempt({ tenantId, attemptId, capture, actor: { id: actor.id, email: actor.email, role: actor.role, ipAddress: req.ip } });
    res.json({ orderId: finalized.order.id, replayed: finalized.replayed });
  } catch (error) { fail(res, error); }
});

router.post("/payments/paypal/orders/:orderId", ...customerAuth, async (req, res) => {
  try {
    await requireOrderingOpen(req.authorizedTenantId!);
    const { fundingSource } = Create.parse(req.body);
    const orderId = Id.parse(req.params.orderId);
    const actor = req.dbUser!;
    const requestKey = key(req.get("Idempotency-Key"));
    const result = await (await service(req.authorizedTenantId!)).create({
      tenantId: req.authorizedTenantId!,
      customerId: actor.id,
      orderId,
      idempotencyKey: fundingSource ? `google_pay/${requestKey}` : requestKey,
      ...(fundingSource ? { fundingSource } : {}),
    });
    res.status(result.replayed ? 200 : 201).json(result);
  }
  catch (error) { fail(res, error); }
});

router.post("/payments/paypal/orders/:orderId/capture", ...customerAuth, async (req, res) => {
  let body: z.infer<typeof Capture> | undefined; let orderId: number | undefined;
  try { body = Capture.parse(req.body); orderId = Id.parse(req.params.orderId); const actor = req.dbUser!; const result = await (await service(req.authorizedTenantId!)).capture({ tenantId: req.authorizedTenantId!, customerId: actor.id, orderId, attemptId: body.attemptId, idempotencyKey: key(req.get("Idempotency-Key")), finalize: (order, tx) => deductPaidOrderInventory(order, { actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, ipAddress: req.ip }, tx) }); await queueUberDeliveryForPaidOrder(req.authorizedTenantId!, orderId).catch(error => logger.warn({ tenantId: req.authorizedTenantId!, orderId, error: error instanceof Error ? error.message : "unknown" }, "Uber Direct handoff will require recovery")); await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, action: "PAYPAL_CAPTURE_VERIFIED", tenantId: req.authorizedTenantId!, resourceType: "order", resourceId: String(orderId), metadata: { replayed: result.replayed }, ipAddress: req.ip }); res.json(result); }
  catch (error) {
    const actor = req.dbUser!;
    // Release only on a definitive decline. Unknown outcomes retain the
    // reservation until provider reconciliation prevents double spending.
    if (body && orderId && error instanceof PayPalProviderError && error.failureClass === "declined") {
      await db.transaction(async tx => {
        const [order] = await tx.select().from(ordersTable).where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, orderId!), eq(ordersTable.customerId, actor.id))).limit(1);
        if (order && order.paymentStatus !== "paid") {
          await tx.update(paymentAttemptsTable).set({ state: "failed", failureClass: "declined", reconciliationState: "not_required" }).where(and(eq(paymentAttemptsTable.tenantId, req.authorizedTenantId!), eq(paymentAttemptsTable.id, body!.attemptId), eq(paymentAttemptsTable.orderId, order.id)));
          await releaseInventoryReservationsForOrder(tx, req.authorizedTenantId!, order.id);
        }
        const amountCents = Math.round(Number(order?.customerCreditApplied ?? 0) * 100);
        if (order && amountCents > 0) {
          await releaseCustomerCredit(tx, { tenantId: req.authorizedTenantId!, customerId: actor.id, actorUserId: actor.id, orderId: order.id, amountCents, idempotencyKey: `release:declined:${body!.attemptId}`, reason: "PayPal capture declined" });
          await tx.update(ordersTable).set({ customerCreditApplied: "0.00", remainingTenderAmount: String(Number(order.total).toFixed(2)) }).where(and(eq(ordersTable.tenantId, req.authorizedTenantId!), eq(ordersTable.id, order.id)));
        }
      }).catch(() => undefined);
    }
    fail(res, error);
  }
});

router.post("/payments/paypal/orders/:orderId/cancel", ...customerAuth, async (req, res) => {
  try {
    const body = Cancel.parse(req.body);
    const orderId = Id.parse(req.params.orderId);
    const actor = req.dbUser!;
    key(req.get("Idempotency-Key"));
    const result = await (await service(req.authorizedTenantId!)).cancelBuyerCheckout({
      tenantId: req.authorizedTenantId!, customerId: actor.id, orderId, attemptId: body.attemptId, actorUserId: actor.id,
    });
    await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, action: "PAYPAL_CHECKOUT_CANCELLED", tenantId: req.authorizedTenantId!, resourceType: "order", resourceId: String(orderId), metadata: { replayed: result.replayed }, ipAddress: req.ip });
    res.json(result);
  } catch (error) { fail(res, error); }
});

router.post("/admin/payments/paypal/orders/:orderId/refund", ...adminAuth, requirePermission("orders.refund"), async (req, res) => {
  try { const body = Refund.parse(req.body); const orderId = Id.parse(req.params.orderId); const actor = req.dbUser!; const result = await (await service(req.authorizedTenantId!)).refund({ tenantId: req.authorizedTenantId!, orderId, actorUserId: actor.id, idempotencyKey: key(req.get("Idempotency-Key")), amount: body.amount, reason: body.reason }); await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, action: "PAYPAL_REFUND", tenantId: req.authorizedTenantId!, resourceType: "order", resourceId: String(orderId), metadata: { status: result.status, replayed: result.replayed }, ipAddress: req.ip }); res.json(result); }
  catch (error) { fail(res, error); }
});

router.get("/admin/payments/paypal/orders/:orderId/reconciliation", ...adminAuth, requirePermission("orders.refund"), async (req, res) => {
  try { const orderId = Id.parse(req.params.orderId); const actor = req.dbUser!; const result = await (await service(req.authorizedTenantId!)).reconcile({ tenantId: req.authorizedTenantId!, orderId, finalize: (order, tx) => deductPaidOrderInventory(order, { actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, ipAddress: req.ip }, tx) }); if (result.localState === "captured") await queueUberDeliveryForPaidOrder(req.authorizedTenantId!, orderId).catch(error => logger.warn({ tenantId: req.authorizedTenantId!, orderId, error: error instanceof Error ? error.message : "unknown" }, "Uber Direct handoff will require recovery")); res.json(result); }
  catch (error) { fail(res, error); }
});

router.post("/admin/payments/paypal/attempts/:attemptId/reconcile", ...adminAuth, requirePermission("orders.refund"), async (req, res) => {
  try {
    const tenantId = req.authorizedTenantId!; const actor = req.dbUser!; const attemptId = Id.parse(req.params.attemptId);
    const [attempt] = await db.select().from(digitalCheckoutAttemptsTable).where(and(eq(digitalCheckoutAttemptsTable.id, attemptId), eq(digitalCheckoutAttemptsTable.tenantId, tenantId))).limit(1);
    if (!attempt) throw new PaymentServiceError(404, "DIGITAL_ATTEMPT_NOT_FOUND", "Digital checkout attempt not found");
    const config = requireOnlinePayments(await loadTenantPaymentConfig(tenantId));
    if (config.environment !== attempt.providerEnvironment) throw new PaymentServiceError(409, "PAYMENT_ENVIRONMENT_MISMATCH", "Digital checkout requires its original provider environment");
    const result = await finalizeDigitalCheckoutFromProvider({ tenantId, attemptId, provider: new PayPalProvider(config), merchantId: await loadTenantPayPalMerchantId(tenantId, config.environment), actor: { id: actor.id, email: actor.email, role: actor.role, ipAddress: req.ip } });
    res.json({ orderId: result.order.id, replayed: result.replayed });
  } catch (error) { fail(res, error); }
});

/** Records an already-completed PayPal capture without creating a charge or reopening fulfilment. */
type RecoveryProviderFactory = (tenantId: number, environment: string) => Promise<{
  provider: Pick<PayPalProvider, "getOrder" | "getCapture">;
  trustedMerchantId: string | null;
}>;

async function loadRecoveryProvider(tenantId: number, environment: string) {
  const config = requireOnlinePayments(await loadTenantPaymentConfig(tenantId));
  if (config.environment !== environment) {
    throw new PaymentServiceError(409, "CAPTURE_NOT_VERIFIED", "PayPal environment differs from the original payment attempt");
  }
  return {
    provider: new PayPalProvider(config),
    trustedMerchantId: await loadTenantPayPalMerchantId(tenantId, config.environment),
  };
}

export function createPayPalRecoveryRouter(factory: RecoveryProviderFactory = loadRecoveryProvider): IRouter {
  const recoveryRouter: IRouter = Router();
  // Diagnostic only: no local writes, captures, refunds, cancellation, or release.
  recoveryRouter.get("/admin/payments/paypal/orders/:orderId/inventory-hold-preview", ...adminAuth, requirePermission("orders.refund"), requirePermission("inventory.manage"), async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const parsed = Id.safeParse(req.params.orderId);
    if (!parsed.success) { res.status(400).json({ error: "INVALID_ORDER_ID" }); return; }
    const orderId = parsed.data;
    const tenantId = req.authorizedTenantId!;
    try {
      const [order] = await db.select({ paymentStatus: ordersTable.paymentStatus }).from(ordersTable)
        .where(and(eq(ordersTable.id, orderId), eq(ordersTable.tenantId, tenantId))).limit(1);
      if (!order) { res.status(404).json({ error: "ORDER_NOT_FOUND" }); return; }
      const [reservation] = await db.select({ id: inventoryReservationsTable.id }).from(inventoryReservationsTable)
        .where(and(eq(inventoryReservationsTable.orderId, orderId), eq(inventoryReservationsTable.status, "reserved"))).limit(1);
      if (!reservation) { res.json({ outcome: "no_open_reservation", holdPreserved: true }); return; }
      const attempts = await db.select().from(paymentAttemptsTable)
        .where(and(eq(paymentAttemptsTable.orderId, orderId), eq(paymentAttemptsTable.tenantId, tenantId))).limit(2);
      const [attempt] = attempts;
      if (attempts.length !== 1 || !attempt?.providerOrderId || attempt.provider !== "paypal") {
        res.json({ outcome: "manual_review", holdPreserved: true }); return;
      }
      const [capture] = await db.select({ id: paymentCapturesTable.id }).from(paymentCapturesTable)
        .where(and(eq(paymentCapturesTable.tenantId, tenantId), eq(paymentCapturesTable.paymentAttemptId, attempt.id))).limit(1);
      if (capture || attempt.state === "captured" || Number(attempt.capturedAmount ?? 0) > 0 || order.paymentStatus !== "unpaid") {
        res.json({ outcome: "paid_or_capture_hold", holdPreserved: true }); return;
      }
      let result: Awaited<ReturnType<RecoveryProviderFactory>>;
      try { result = await factory(tenantId, attempt.providerEnvironment); } catch {
        res.json({ outcome: "merchant_verification_required", holdPreserved: true }); return;
      }
      if (!result.trustedMerchantId) { res.json({ outcome: "merchant_verification_required", holdPreserved: true }); return; }
      let remote;
      try { remote = await result.provider.getOrder(attempt.providerOrderId); } catch {
        res.json({ outcome: "provider_unknown", holdPreserved: true }); return;
      }
      const outcome = classifyPaymentHold(remote, {
        providerOrderId: attempt.providerOrderId, amount: attempt.requestedAmount, currency: attempt.requestedCurrency,
        merchantId: result.trustedMerchantId, localCapture: false, paymentStatus: order.paymentStatus,
      });
      res.json({ outcome, holdPreserved: true });
    } catch (error) { fail(res, error); }
  });

  recoveryRouter.post("/admin/payments/paypal/orders/:orderId/recover-closed-review", ...adminAuth, requirePermission("orders.refund"), async (req, res) => {
    try {
      const orderId = Id.parse(req.params.orderId); const body = Recovery.parse(req.body); const actor = req.dbUser!; const tenantId = req.authorizedTenantId!;
      const [order] = await db.select().from(ordersTable).where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, orderId))).limit(1);
      const [attempt] = await db.select().from(paymentAttemptsTable).where(and(eq(paymentAttemptsTable.tenantId, tenantId), eq(paymentAttemptsTable.orderId, orderId))).orderBy(paymentAttemptsTable.createdAt).limit(1);
      if (!order || !attempt?.providerOrderId || order.status !== "closed_for_payment_review") throw new PaymentServiceError(409, "RECOVERY_NOT_ELIGIBLE", "Only closed PayPal payment-review orders with a linked provider order can be recovered");
      const { provider, trustedMerchantId } = await factory(tenantId, attempt.providerEnvironment);
      const remoteOrder = await provider.getOrder(attempt.providerOrderId);
      if (remoteOrder.id !== attempt.providerOrderId || remoteOrder.capture?.status !== "COMPLETED" || !remoteOrder.payeeMerchantId || remoteOrder.payeeMerchantId !== trustedMerchantId) throw new PaymentServiceError(409, "CAPTURE_NOT_VERIFIED", "The linked PayPal order does not have a completed capture for this merchant");
      const capture = await provider.getCapture(remoteOrder.capture.captureId);
      if (capture.captureId !== remoteOrder.capture.captureId || capture.status !== "COMPLETED" || capture.orderId !== attempt.providerOrderId || capture.amount.value !== attempt.requestedAmount || capture.amount.currency !== attempt.requestedCurrency) throw new PaymentServiceError(409, "CAPTURE_MISMATCH", "The completed PayPal capture does not match the original gross tender");
      const result = await db.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${tenantId}, ${orderId})`);
        const [locked] = await tx.select().from(ordersTable).where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, orderId))).limit(1);
        const [lockedAttempt] = await tx.select().from(paymentAttemptsTable).where(and(eq(paymentAttemptsTable.tenantId, tenantId), eq(paymentAttemptsTable.orderId, orderId), eq(paymentAttemptsTable.id, attempt.id))).limit(1);
        if (!locked || !lockedAttempt || locked.status !== "closed_for_payment_review" || lockedAttempt.providerOrderId !== attempt.providerOrderId) throw new PaymentServiceError(409, "RECOVERY_NOT_ELIGIBLE", "Order recovery eligibility changed");
        const existing = await tx.select().from(paymentCapturesTable).where(eq(paymentCapturesTable.providerCaptureId, capture.captureId)).limit(1);
        if (existing[0] && (existing[0].tenantId !== tenantId || existing[0].paymentAttemptId !== lockedAttempt.id)) throw new PaymentServiceError(409, "CAPTURE_LINKED_ELSEWHERE", "This capture is linked to another order");
        const recorded = existing[0] ?? (await tx.insert(paymentCapturesTable).values({ tenantId, paymentAttemptId: lockedAttempt.id, provider: "paypal", providerEnvironment: lockedAttempt.providerEnvironment, providerCaptureId: capture.captureId, amount: capture.amount.value, currency: capture.amount.currency, state: "completed", capturedAt: new Date() }).returning())[0];
        if (!recorded) throw new Error("Capture recording failed");
        const [review] = await tx.insert(paymentRecoveryInventoryReviewsTable).values({ tenantId, orderId, paymentCaptureId: recorded.id, reason: body.reason, recoveredByUserId: actor.id }).onConflictDoNothing().returning();
        if (!review && locked.paymentStatus === "paid") return { replayed: true };
        await tx.update(ordersTable).set({ paymentStatus: "paid", paymentMethod: "paypal_verified", selectedPaymentMethod: "paypal_verified", paymentIntentId: capture.captureId }).where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, orderId), eq(ordersTable.status, "closed_for_payment_review")));
        await tx.update(paymentAttemptsTable).set({ state: "captured", capturedAmount: capture.amount.value, capturedCurrency: capture.amount.currency, reconciliationState: "resolved", failureClass: null }).where(eq(paymentAttemptsTable.id, lockedAttempt.id));
        await tx.insert(auditLogsTable).values({ tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role, action: "PAYPAL_PAYMENT_REVIEW_RECOVERED", resourceType: "order", resourceId: String(orderId), metadata: { providerOrderId: attempt.providerOrderId, providerCaptureId: capture.captureId, amount: capture.amount.value, currency: capture.amount.currency, inventoryReviewState: "pending", reason: body.reason }, ipAddress: req.ip ?? null });
        return { replayed: false };
      });
      res.json({ status: result.replayed ? "already_recorded" : "recorded", paymentStatus: "paid", inventoryReviewState: "pending", fulfillmentStatus: "closed_for_payment_review" });
    } catch (error) { fail(res, error); }
  });
  /** Completes stock only after an administrator explicitly confirms pickup. */
  recoveryRouter.post("/admin/payments/paypal/orders/:orderId/complete-inventory-review", ...adminAuth, requirePermission("inventory.manage"), async (req, res) => {
    try {
      const orderId = Id.parse(req.params.orderId);
      const parsed = CompleteInventoryReview.safeParse(req.body);
      if (!parsed.success) throw new PaymentServiceError(400, "PICKUP_CONFIRMATION_REQUIRED", "Explicit pickup confirmation and an audit reason are required");
      const body = parsed.data; const actor = req.dbUser!; const tenantId = req.authorizedTenantId!;
      const result = await db.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${tenantId}, ${orderId})`);
        const [order] = await tx.select().from(ordersTable).where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, orderId))).limit(1);
        const [review] = await tx.select().from(paymentRecoveryInventoryReviewsTable).where(and(eq(paymentRecoveryInventoryReviewsTable.tenantId, tenantId), eq(paymentRecoveryInventoryReviewsTable.orderId, orderId))).limit(1);
        if (!order || !review || order.paymentStatus !== "paid") throw new PaymentServiceError(409, "INVENTORY_REVIEW_NOT_ELIGIBLE", "A paid payment-review order with a pending inventory review is required");
        if (review.state === "resolved") return { replayed: true, order };
        if (order.status !== "closed_for_payment_review") throw new PaymentServiceError(409, "INVENTORY_REVIEW_NOT_ELIGIBLE", "A paid payment-review order with a pending inventory review is required");
        if (review.state !== "pending") throw new PaymentServiceError(409, "INVENTORY_REVIEW_NOT_ELIGIBLE", "Inventory review is not pending");
        await deductPaidOrderInventory(order, { actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, ipAddress: req.ip }, tx);
        const [updated] = await tx.update(ordersTable).set({ status: "completed", fulfillmentStatus: "completed", completedAt: new Date(), completedByUserId: actor.id, routingStatus: "closed", updatedAt: new Date() })
          .where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.id, orderId), eq(ordersTable.status, "closed_for_payment_review"))).returning();
        if (!updated) throw new PaymentServiceError(409, "INVENTORY_REVIEW_NOT_ELIGIBLE", "Order changed during inventory review");
        await tx.update(paymentRecoveryInventoryReviewsTable).set({ state: "resolved", resolvedAt: new Date(), updatedAt: new Date() }).where(eq(paymentRecoveryInventoryReviewsTable.id, review.id));
        await tx.insert(auditLogsTable).values({ tenantId, actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role, action: "PAYPAL_PAYMENT_REVIEW_INVENTORY_COMPLETED", resourceType: "order", resourceId: String(orderId), metadata: { pickupConfirmed: body.pickupConfirmed, reason: body.reason, paymentOperation: "none", fulfillmentOperation: "pickup_completion" }, ipAddress: req.ip ?? null });
        return { replayed: false, order: updated };
      });
      res.json({ status: result.replayed ? "already_completed" : "completed", paymentStatus: "paid", fulfillmentStatus: result.order.fulfillmentStatus, inventoryReviewState: result.replayed ? "resolved" : "resolved" });
    } catch (error) { fail(res, error); }
  });
  return recoveryRouter;
}

router.use(createPayPalRecoveryRouter());

router.post("/webhooks/paypal", limiter, async (req, res) => {
  let stage = "raw_body";
  try {
    const raw = Buffer.isBuffer(req.body) ? req.body : null;
    if (!raw) throw new PaymentServiceError(400, "WEBHOOK_RAW_BODY_MISSING", "PayPal webhook requires the original request body");
    if (raw.length === 0 || raw.length > 262_144) throw new PaymentServiceError(400, "INVALID_WEBHOOK_BODY", "Invalid webhook body");
    stage = "json_body";
    let parsedBody: unknown;
    try { parsedBody = JSON.parse(raw.toString("utf8")); }
    catch { throw new PaymentServiceError(400, "INVALID_WEBHOOK_JSON", "Invalid webhook JSON"); }
    const parsedEvent = z.object({ id: z.string().min(1).max(100), event_type: z.string().min(1).max(100), resource: z.record(z.string(), z.unknown()).optional() }).passthrough().safeParse(parsedBody);
    if (!parsedEvent.success) throw new PaymentServiceError(400, "INVALID_WEBHOOK_EVENT", "Invalid webhook event");
    // Zod moves declared keys ahead of passthrough keys. PayPal's verification
    // endpoint needs the event in the original JSON key order, so validate but
    // pass the object parsed directly from the preserved raw body.
    const event = parsedBody as typeof parsedEvent.data;
    stage = "signature_headers";
    const header = (name: string) => {
      const value = req.get(name);
      if (!value) throw new PaymentServiceError(400, "MISSING_WEBHOOK_SIGNATURE", "Missing webhook signature metadata");
      if (value.length > 2000 || /[\r\n]/.test(value)) throw new PaymentServiceError(400, "MALFORMED_WEBHOOK_SIGNATURE", "Malformed webhook signature metadata");
      return value;
    };
    const headers: PayPalTransmissionHeaders = { transmissionId: header("PayPal-Transmission-Id"), transmissionTime: header("PayPal-Transmission-Time"), transmissionSignature: header("PayPal-Transmission-Sig"), certificateUrl: header("PayPal-Cert-Url"), authAlgorithm: header("PayPal-Auth-Algo") };
    stage = "tenant_identity";
    const identity = await webhookTenant(event);
    if (!identity) throw new PaymentServiceError(400, "INVALID_WEBHOOK_SIGNATURE", "Unknown PayPal event identity");
    stage = "tenant_configuration";
    const config = requireOnlinePayments(await loadTenantPaymentConfig(identity.tenantId));
    if (config.environment !== identity.environment) throw new PaymentServiceError(400, "INVALID_WEBHOOK_SIGNATURE", "PayPal environment mismatch");
    stage = "verification_and_persistence";
    const provider = new PayPalProvider(config);
    const relatedIds = (event.resource?.supplementary_data as { related_ids?: { order_id?: unknown } } | undefined)?.related_ids;
    const providerOrderId = typeof relatedIds?.order_id === "string" ? relatedIds.order_id : undefined;
    const [digitalAttempt] = providerOrderId ? await db.select().from(digitalCheckoutAttemptsTable).where(and(
      eq(digitalCheckoutAttemptsTable.tenantId, identity.tenantId), eq(digitalCheckoutAttemptsTable.provider, "paypal"),
      eq(digitalCheckoutAttemptsTable.providerEnvironment, identity.environment), eq(digitalCheckoutAttemptsTable.providerOrderId, providerOrderId),
    )).limit(1) : [];
    if (digitalAttempt && (event.event_type === "CHECKOUT.ORDER.APPROVED" || event.event_type === "PAYMENT.CAPTURE.COMPLETED")) {
      if (!await provider.verifyWebhook(headers, event)) throw new PaymentServiceError(400, "INVALID_WEBHOOK_SIGNATURE", "Invalid webhook signature");
      const recorded = await db.insert(paymentWebhookEventsTable).values({ provider: "paypal", providerEnvironment: identity.environment, providerEventId: event.id, eventType: event.event_type, tenantId: identity.tenantId, providerOrderId, processingState: "verified" }).onConflictDoNothing().returning({ id: paymentWebhookEventsTable.id });
      // A verified event is an idempotency record, not a promise that the
      // local finalization committed.  If the process failed after inserting
      // it, the provider retry must run the finalizer again rather than strand
      // a completed capture behind a duplicate-event early return.
      const webhookEventId = recorded[0]?.id ?? (await db.select({ id: paymentWebhookEventsTable.id }).from(paymentWebhookEventsTable).where(and(
        eq(paymentWebhookEventsTable.provider, "paypal"),
        eq(paymentWebhookEventsTable.providerEnvironment, identity.environment),
        eq(paymentWebhookEventsTable.providerEventId, event.id),
      )).limit(1))[0]?.id;
      if (!webhookEventId) throw new Error("Verified PayPal webhook was not persisted");
      if (event.event_type === "CHECKOUT.ORDER.APPROVED") {
        await db.update(digitalCheckoutAttemptsTable).set({ state: "approved" }).where(and(eq(digitalCheckoutAttemptsTable.id, digitalAttempt.id), eq(digitalCheckoutAttemptsTable.state, "created")));
      } else {
        const result = await finalizeDigitalCheckoutFromProvider({ tenantId: identity.tenantId, attemptId: digitalAttempt.id, provider, merchantId: await loadTenantPayPalMerchantId(identity.tenantId, config.environment), actor: { id: digitalAttempt.customerId, role: "customer" } });
        await db.update(paymentWebhookEventsTable).set({ processingState: "processed", processedAt: new Date() }).where(eq(paymentWebhookEventsTable.id, webhookEventId));
        logger.info({ attemptId: digitalAttempt.id, orderId: result.order.id, replayed: result.replayed }, "Digital checkout finalized from verified PayPal webhook");
      }
      res.status(200).json({ received: true, replayed: false }); return;
    }
    const result = await new PaymentService(config, provider).verifyAndRecordWebhook(headers, event);
    res.status(200).json({ received: true, replayed: result.replayed });
  } catch (error) {
    const known = error as { code?: string; failureClass?: string };
    logger.warn({ stage, code: known.code ?? "UNCLASSIFIED", providerFailureClass: known.failureClass ?? null,
      error: error instanceof Error ? error.message : "unknown" }, "PayPal webhook rejected");
    fail(res, error);
  }
});

export default router;
