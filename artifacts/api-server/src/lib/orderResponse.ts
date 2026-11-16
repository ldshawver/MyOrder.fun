import { and, eq } from "drizzle-orm";
import { db, orderItemsTable, ordersTable, paymentAttemptsTable, usersTable } from "@workspace/db";
import { displaySpecialComponents } from "./specialComponents";

export async function buildOrderResponse(order: typeof ordersTable.$inferSelect) {
  const items = await db.select().from(orderItemsTable).where(eq(orderItemsTable.orderId, order.id));
  const customer = await db.select({ firstName: usersTable.firstName, lastName: usersTable.lastName, email: usersTable.email })
    .from(usersTable).where(and(eq(usersTable.id, order.customerId), eq(usersTable.tenantId, order.tenantId))).limit(1);
  const c = customer[0];
  const attempts = await db.select({
    id: paymentAttemptsTable.id,
    fundingSource: paymentAttemptsTable.fundingSource,
    state: paymentAttemptsTable.state,
  }).from(paymentAttemptsTable).where(and(eq(paymentAttemptsTable.orderId, order.id), eq(paymentAttemptsTable.tenantId, order.tenantId)));
  const ranked = [...attempts].sort((a, b) => b.id - a.id);
  const fundingSource = ranked.find((attempt) => attempt.state === "captured" && attempt.fundingSource)?.fundingSource
    ?? ranked.find((attempt) => attempt.fundingSource)?.fundingSource
    ?? null;
  let assignedCsrName: string | null = null;
  if (order.assignedCsrUserId) {
    const [csr] = await db.select({ firstName: usersTable.firstName, lastName: usersTable.lastName })
      .from(usersTable)
      .where(and(eq(usersTable.id, order.assignedCsrUserId), eq(usersTable.tenantId, order.tenantId)))
      .limit(1);
    const name = `${csr?.firstName ?? ""} ${csr?.lastName ?? ""}`.trim();
    assignedCsrName = name || null;
  }
  return {
    id: order.id,
    tenantId: order.tenantId,
    customerId: order.customerId,
    customerName: c ? `${c.firstName ?? ""} ${c.lastName ?? ""}`.trim() : "",
    customerEmail: c?.email ?? "",
    status: order.status,
    paymentStatus: order.paymentStatus,
    paymentToken: order.paymentToken ?? "",
    paymentMethod: order.paymentMethod ?? "cash",
    selectedPaymentMethod: order.selectedPaymentMethod ?? order.paymentMethod ?? "cash",
    fundingSource,
    subtotal: parseFloat(order.subtotal as string),
    tax: parseFloat((order.tax as string) ?? "0"),
    total: parseFloat(order.total as string),
    grossSubtotal: parseFloat((order.grossSubtotal ?? order.subtotal) as string),
    discountTotal: parseFloat(order.discountTotal as string),
    taxableSubtotal: parseFloat((order.taxableSubtotal ?? order.subtotal) as string),
    nonTaxableSubtotal: parseFloat(order.nonTaxableSubtotal as string),
    customerCreditApplied: parseFloat(order.customerCreditApplied as string),
    remainingTenderAmount: parseFloat((order.remainingTenderAmount ?? order.total) as string),
    amountTendered: order.amountTendered == null ? null : parseFloat(order.amountTendered as string),
    changeGiven: order.changeGiven == null ? null : parseFloat(order.changeGiven as string),
    taxSnapshot: (order.taxSnapshot as Record<string, unknown> | null) ?? {},
    shippingAddress: order.shippingAddress ?? undefined,
    deliveryMethod: order.deliveryMethod ?? null,
    pickupLocationId: order.pickupLocationId ?? null,
    pickupAt: order.pickupAt ?? null,
    pickupSchedule: order.pickupScheduleSnapshot ?? null,
    orderType: order.orderType ?? "ONLINE",
    deliveryQuoteId: order.deliveryQuoteId ?? null,
    deliveryFee: order.deliveryFee == null ? null : parseFloat(order.deliveryFee as string),
    deliveryCurrency: order.deliveryCurrency ?? null,
    deliveryQuote: order.deliveryQuoteSnapshot ?? null,
    notes: order.notes ?? undefined,
    trackingUrl: order.trackingUrl ?? null,
    trackingSubmittedAt: order.trackingSubmittedAt ?? null,
    handoffChecklist: (order.handoffChecklist as Record<string, boolean> | null) ?? null,
    handoffCompletedAt: order.handoffCompletedAt ?? null,
    handoffCompletedByUserId: order.handoffCompletedByUserId ?? null,
    items: items.map(i => {
      const specialComponents = displaySpecialComponents(i.variantSnapshot);
      return {
      id: i.id,
      catalogItemId: i.catalogItemId,
      catalogItemName: i.catalogItemName,
      alavontName: i.alavontName ?? null,
      quantity: i.quantity,
      unitPrice: parseFloat(i.unitPrice as string),
      totalPrice: parseFloat(i.totalPrice as string),
      inventoryDeductions: Array.isArray(i.inventoryDeductions) ? i.inventoryDeductions : [],
      ...(specialComponents.length ? { specialComponents } : {}),
      };
    }),
    assignedCsrUserId: order.assignedCsrUserId ?? null,
    assignedCsrName,
    assignedShiftId: order.assignedShiftId ?? null,
    routeSource: order.routeSource ?? null,
    routedAt: order.routedAt ?? null,
    acceptedAt: order.acceptedAt ?? null,
    preparedAt: order.preparedAt ?? null,
    preparedByUserId: order.preparedByUserId ?? null,
    promisedMinutes: order.promisedMinutes ?? null,
    estimatedReadyAt: order.estimatedReadyAt ?? null,
    readyAt: order.readyAt ?? null,
    etaAdjustedBySupervisor: order.etaAdjustedBySupervisor ?? false,
    fulfillmentStatus: order.fulfillmentStatus ?? null,
    completedAt: order.completedAt ?? null,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    serverNow: new Date(),
  };
}
