import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db, paymentAttemptsTable, paymentCapturesTable, paymentWebhookEventsTable } from "@workspace/db";

export type OrderPaymentEvidence = {
  providerOrderId: string | null;
  attemptState: string | null;
  recordedFundingSource: string | null;
  environment: string | null;
  captures: Array<{ id: string; state: string }>;
  captureEvents: Array<{ id: string; eventType: string }>;
  captureHistoryLimited: boolean;
};

/** Local accounting references only. Never calls a provider or changes a ledger. */
export async function loadOrderPaymentEvidence(tenantId: number, orderIds: number[]): Promise<Map<number, OrderPaymentEvidence>> {
  const ids = [...new Set(orderIds)];
  if (!ids.length) return new Map();
  if (!Number.isSafeInteger(tenantId) || tenantId <= 0 || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) {
    throw new Error("Invalid payment evidence scope");
  }
  if (ids.length > 500) {
    const combined = new Map<number, OrderPaymentEvidence>();
    for (let offset = 0; offset < ids.length; offset += 500) {
      for (const [id, evidence] of await loadOrderPaymentEvidence(tenantId, ids.slice(offset, offset + 500))) combined.set(id, evidence);
    }
    return combined;
  }
  // One latest attempt per requested order, including attempts whose creation
  // failed before PayPal returned an ID. An old attempt is never called a capture.
  const attempts = await db.select({ id: paymentAttemptsTable.id, orderId: paymentAttemptsTable.orderId,
    providerOrderId: paymentAttemptsTable.providerOrderId, state: paymentAttemptsTable.state,
    fundingSource: paymentAttemptsTable.fundingSource, environment: paymentAttemptsTable.providerEnvironment,
  }).from(paymentAttemptsTable).where(and(eq(paymentAttemptsTable.tenantId, tenantId), inArray(paymentAttemptsTable.orderId, ids),
    sql`${paymentAttemptsTable.id} = (SELECT max(latest.id) FROM payment_attempts latest WHERE latest.tenant_id = ${tenantId} AND latest.order_id = ${paymentAttemptsTable.orderId})`,
  )).orderBy(desc(paymentAttemptsTable.id)).limit(500);
  const latest = new Map<number, typeof attempts[number]>();
  for (const attempt of [...attempts].sort((a, b) => b.id - a.id)) if (!latest.has(attempt.orderId)) latest.set(attempt.orderId, attempt);
  const attemptIds = [...latest.values()].map(attempt => attempt.id);
  const captures = attemptIds.length ? await db.select({ attemptId: paymentCapturesTable.paymentAttemptId,
    id: paymentCapturesTable.providerCaptureId, state: paymentCapturesTable.state,
  }).from(paymentCapturesTable).where(and(eq(paymentCapturesTable.tenantId, tenantId), inArray(paymentCapturesTable.paymentAttemptId, attemptIds)))
    .orderBy(desc(paymentCapturesTable.id)).limit(1001) : [];
  const events = attemptIds.length ? await db.select({ attemptId: paymentWebhookEventsTable.paymentAttemptId,
    id: paymentWebhookEventsTable.providerCaptureId, eventType: paymentWebhookEventsTable.eventType,
  }).from(paymentWebhookEventsTable).where(and(eq(paymentWebhookEventsTable.tenantId, tenantId),
    inArray(paymentWebhookEventsTable.paymentAttemptId, attemptIds), eq(paymentWebhookEventsTable.processingState, "processed"),
    inArray(paymentWebhookEventsTable.eventType, ["PAYMENT.CAPTURE.COMPLETED", "PAYMENT.CAPTURE.DECLINED", "PAYMENT.CAPTURE.DENIED", "PAYMENT.CAPTURE.PENDING", "PAYMENT.CAPTURE.REFUNDED", "PAYMENT.CAPTURE.REVERSED"]),
  )).orderBy(desc(paymentWebhookEventsTable.id)).limit(1001) : [];
  return new Map(ids.map(id => {
    const attempt = latest.get(id);
    return [id, {
      providerOrderId: attempt?.providerOrderId ?? null, attemptState: attempt?.state ?? null,
      recordedFundingSource: attempt?.fundingSource ?? null, environment: attempt?.environment ?? null,
      captures: captures.slice(0, 1000).filter(capture => capture.attemptId === attempt?.id).map(capture => ({ id: capture.id, state: capture.state })),
      captureEvents: [...new Map(events.slice(0, 1000).filter(event => event.id && event.attemptId === attempt?.id).map(event => [`${event.id}:${event.eventType}`, { id: event.id!, eventType: event.eventType }])).values()],
      captureHistoryLimited: captures.length > 1000 || events.length > 1000,
    }];
  }));
}
