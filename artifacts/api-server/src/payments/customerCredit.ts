import { and, eq, sql } from "drizzle-orm";
import { db, customerCreditAccountsTable, customerCreditLedgerTable, ordersTable } from "@workspace/db";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class CustomerCreditError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) { super(message); this.name = "CustomerCreditError"; }
}

const cents = (value: unknown): number => Math.round(Number(value ?? 0) * 100);
const money = (value: number): string => (value / 100).toFixed(2);

async function lockedAccount(tx: Tx, tenantId: number, customerId: number) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${tenantId}, ${customerId})`);
  await tx.insert(customerCreditAccountsTable).values({ tenantId, customerId }).onConflictDoNothing();
  const [account] = await tx.select().from(customerCreditAccountsTable).where(and(
    eq(customerCreditAccountsTable.tenantId, tenantId), eq(customerCreditAccountsTable.customerId, customerId),
  )).limit(1);
  if (!account) throw new CustomerCreditError(500, "CREDIT_ACCOUNT_UNAVAILABLE", "Customer Credit account is unavailable");
  return account;
}

export function planAccountAdjustment(account: { balance: unknown; reservedBalance: unknown; amountOwed?: unknown }, amountCents: number) {
  if (!Number.isSafeInteger(amountCents) || amountCents === 0) throw new CustomerCreditError(400, "INVALID_CREDIT_AMOUNT", "Use a non-zero whole-cent adjustment");
  let balance = cents(account.balance);
  const reserved = cents(account.reservedBalance);
  let amountOwed = cents(account.amountOwed);
  if (amountCents > 0) {
    const debtReduction = Math.min(amountCents, amountOwed);
    amountOwed -= debtReduction;
    balance += amountCents - debtReduction;
  } else {
    const creditReduction = Math.min(-amountCents, Math.max(0, balance - reserved));
    balance -= creditReduction;
    amountOwed += -amountCents - creditReduction;
  }
  if (![balance, reserved, amountOwed].every(value => Number.isSafeInteger(value) && value >= 0 && value <= 999_999_999_999) || reserved > balance) {
    throw new CustomerCreditError(422, "INVALID_ACCOUNT_BALANCE", "Account balance is outside the supported range");
  }
  return { balance: money(balance), amountOwed: money(amountOwed) };
}

export async function assertCustomerCanOrder(tx: Pick<Tx, "execute">, tenantId: number, customerId: number) {
  // Serialize the last debt check with supervisor adjustments. Hold this lock
  // through checkout commit, including delegated speed orders and corrections.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${tenantId}, ${customerId})`);
  const result = await tx.execute<{ amount_owed: string }>(sql`SELECT amount_owed FROM customer_credit_accounts WHERE tenant_id=${tenantId} AND customer_id=${customerId}`);
  if (cents(result?.rows?.[0]?.amount_owed) > 0) throw new CustomerCreditError(402, "CUSTOMER_BALANCE_DUE", "Your outstanding balance must be cleared before placing a new order");
}

export async function getCustomerCreditBalance(tx: Tx, tenantId: number, customerId: number) {
  const account = await lockedAccount(tx, tenantId, customerId);
  const amountOwed = cents(account.amountOwed);
  return { balance: cents(account.balance), reserved: cents(account.reservedBalance), amountOwed,
    available: amountOwed > 0 ? 0 : cents(account.balance) - cents(account.reservedBalance) };
}

export async function adjustCustomerCredit(tx: Tx, input: { tenantId: number; customerId: number; actorUserId: number; amountCents: number; reason: string; idempotencyKey: string }) {
  if (!input.reason.trim()) throw new CustomerCreditError(400, "CREDIT_REASON_REQUIRED", "A reason is required");
  const account = await lockedAccount(tx, input.tenantId, input.customerId);
  const [existing] = await tx.select().from(customerCreditLedgerTable).where(and(eq(customerCreditLedgerTable.tenantId, input.tenantId), eq(customerCreditLedgerTable.idempotencyKey, input.idempotencyKey))).limit(1);
  if (existing) {
    if (existing.customerId !== input.customerId || existing.actorUserId !== input.actorUserId || cents(existing.amount) !== input.amountCents || existing.reason !== input.reason.trim() || existing.entryType !== "administrative_adjustment") {
      throw new CustomerCreditError(409, "CREDIT_IDEMPOTENCY_CONFLICT", "This request key was already used for a different adjustment");
    }
    return { account, before: account, entry: existing, idempotent: true };
  }
  const next = planAccountAdjustment(account, input.amountCents);
  const [updated] = await tx.update(customerCreditAccountsTable).set(next).where(and(eq(customerCreditAccountsTable.tenantId, input.tenantId), eq(customerCreditAccountsTable.id, account.id))).returning();
  const [entry] = await tx.insert(customerCreditLedgerTable).values({ tenantId: input.tenantId, accountId: account.id, customerId: input.customerId, entryType: "administrative_adjustment", amount: money(input.amountCents), reason: input.reason.trim(), actorUserId: input.actorUserId, idempotencyKey: input.idempotencyKey }).returning();
  return { account: updated, before: account, entry, idempotent: false };
}

export async function reserveCustomerCredit(tx: Tx, input: { tenantId: number; customerId: number; actorUserId: number; orderId: number; amountCents: number; idempotencyKey: string }) {
  if (!Number.isInteger(input.amountCents) || input.amountCents < 0) throw new CustomerCreditError(400, "INVALID_CREDIT_AMOUNT", "Customer Credit must be a non-negative cent amount");
  const account = await lockedAccount(tx, input.tenantId, input.customerId);
  const [existing] = await tx.select().from(customerCreditLedgerTable).where(and(eq(customerCreditLedgerTable.tenantId, input.tenantId), eq(customerCreditLedgerTable.idempotencyKey, input.idempotencyKey))).limit(1);
  if (existing) return { account, entry: existing, appliedCents: Math.abs(cents(existing.amount)), idempotent: true };
  if (input.amountCents === 0) return { account, entry: null, appliedCents: 0, idempotent: true };
  const [order] = await tx.select().from(ordersTable).where(and(eq(ordersTable.tenantId, input.tenantId), eq(ordersTable.id, input.orderId), eq(ordersTable.customerId, input.customerId))).limit(1);
  if (!order) throw new CustomerCreditError(404, "ORDER_NOT_FOUND", "Order not found");
  const unpaid = cents(order.total) - cents(order.customerCreditApplied);
  const available = cents(account.amountOwed) > 0 ? 0 : cents(account.balance) - cents(account.reservedBalance);
  if (input.amountCents > unpaid) throw new CustomerCreditError(409, "CREDIT_OVER_APPLICATION", "Customer Credit exceeds the tax-inclusive unpaid balance");
  if (input.amountCents > available) throw new CustomerCreditError(409, "INSUFFICIENT_CUSTOMER_CREDIT", "Insufficient Customer Credit");
  const [updated] = await tx.update(customerCreditAccountsTable).set({ reservedBalance: money(cents(account.reservedBalance) + input.amountCents) }).where(and(eq(customerCreditAccountsTable.tenantId, input.tenantId), eq(customerCreditAccountsTable.id, account.id))).returning();
  const [entry] = await tx.insert(customerCreditLedgerTable).values({ tenantId: input.tenantId, accountId: account.id, customerId: input.customerId, entryType: "order_reservation", amount: money(-input.amountCents), reason: "Reserved for checkout", actorUserId: input.actorUserId, orderId: input.orderId, idempotencyKey: input.idempotencyKey }).returning();
  await tx.update(ordersTable).set({ customerCreditApplied: money(cents(order.customerCreditApplied) + input.amountCents), remainingTenderAmount: money(unpaid - input.amountCents) }).where(and(eq(ordersTable.tenantId, input.tenantId), eq(ordersTable.id, input.orderId)));
  return { account: updated, entry, appliedCents: input.amountCents, idempotent: false };
}

export async function consumeCustomerCredit(tx: Tx, input: { tenantId: number; customerId: number; actorUserId: number; orderId: number; amountCents: number; idempotencyKey: string }) {
  const account = await lockedAccount(tx, input.tenantId, input.customerId);
  const [existing] = await tx.select().from(customerCreditLedgerTable).where(and(eq(customerCreditLedgerTable.tenantId, input.tenantId), eq(customerCreditLedgerTable.idempotencyKey, input.idempotencyKey))).limit(1);
  if (existing) return { account, entry: existing, idempotent: true };
  if (input.amountCents <= 0 || input.amountCents > cents(account.reservedBalance) || input.amountCents > cents(account.balance)) throw new CustomerCreditError(409, "CREDIT_RESERVATION_MISMATCH", "Customer Credit reservation cannot be consumed");
  const [updated] = await tx.update(customerCreditAccountsTable).set({ balance: money(cents(account.balance) - input.amountCents), reservedBalance: money(cents(account.reservedBalance) - input.amountCents) }).where(and(eq(customerCreditAccountsTable.tenantId, input.tenantId), eq(customerCreditAccountsTable.id, account.id))).returning();
  const [entry] = await tx.insert(customerCreditLedgerTable).values({ tenantId: input.tenantId, accountId: account.id, customerId: input.customerId, entryType: "payment_consumption", amount: money(-input.amountCents), reason: "Consumed by finalized payment", actorUserId: input.actorUserId, orderId: input.orderId, idempotencyKey: input.idempotencyKey }).returning();
  return { account: updated, entry, idempotent: false };
}

export async function releaseCustomerCredit(tx: Tx, input: { tenantId: number; customerId: number; actorUserId: number; orderId: number; amountCents: number; idempotencyKey: string; reason: string }) {
  const account = await lockedAccount(tx, input.tenantId, input.customerId);
  const [existing] = await tx.select().from(customerCreditLedgerTable).where(and(eq(customerCreditLedgerTable.tenantId, input.tenantId), eq(customerCreditLedgerTable.idempotencyKey, input.idempotencyKey))).limit(1);
  if (existing) return { account, entry: existing, idempotent: true };
  if (input.amountCents <= 0 || input.amountCents > cents(account.reservedBalance)) throw new CustomerCreditError(409, "CREDIT_RESERVATION_MISMATCH", "Customer Credit reservation cannot be released");
  const [updated] = await tx.update(customerCreditAccountsTable).set({ reservedBalance: money(cents(account.reservedBalance) - input.amountCents) }).where(and(eq(customerCreditAccountsTable.tenantId, input.tenantId), eq(customerCreditAccountsTable.id, account.id))).returning();
  const [entry] = await tx.insert(customerCreditLedgerTable).values({ tenantId: input.tenantId, accountId: account.id, customerId: input.customerId, entryType: "reservation_release", amount: money(input.amountCents), reason: input.reason, actorUserId: input.actorUserId, orderId: input.orderId, idempotencyKey: input.idempotencyKey }).returning();
  return { account: updated, entry, idempotent: false };
}

export async function restoreCustomerCredit(tx: Tx, input: { tenantId: number; customerId: number; actorUserId: number; orderId: number; amountCents: number; paymentRefundId?: number; idempotencyKey: string; reason: string }) {
  if (input.amountCents <= 0) throw new CustomerCreditError(400, "INVALID_CREDIT_AMOUNT", "Customer Credit restoration must be positive");
  const account = await lockedAccount(tx, input.tenantId, input.customerId);
  const [existing] = await tx.select().from(customerCreditLedgerTable).where(and(eq(customerCreditLedgerTable.tenantId, input.tenantId), eq(customerCreditLedgerTable.idempotencyKey, input.idempotencyKey))).limit(1);
  if (existing) return { account, entry: existing, idempotent: true };
  const [updated] = await tx.update(customerCreditAccountsTable).set(planAccountAdjustment(account, input.amountCents)).where(and(eq(customerCreditAccountsTable.tenantId, input.tenantId), eq(customerCreditAccountsTable.id, account.id))).returning();
  const [entry] = await tx.insert(customerCreditLedgerTable).values({ tenantId: input.tenantId, accountId: account.id, customerId: input.customerId, entryType: "refund_restoration", amount: money(input.amountCents), reason: input.reason, actorUserId: input.actorUserId, orderId: input.orderId, paymentRefundId: input.paymentRefundId, idempotencyKey: input.idempotencyKey }).returning();
  return { account: updated, entry, idempotent: false };
}

// Attempt-native holds reuse the credit account's existing reserved balance.
// The immutable per-attempt ledger key owns this hold before an order exists.
// Completion links its consumption to the newly created paid order.
export async function reserveDigitalCheckoutCredit(tx: Tx, input: { tenantId: number; customerId: number; attemptId: number; amountCents: number }) {
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) throw new CustomerCreditError(400, "INVALID_CREDIT_AMOUNT", "Invalid digital checkout credit");
  const account = await lockedAccount(tx, input.tenantId, input.customerId);
  const key = `digital-reserve:${input.attemptId}`;
  const [existing] = await tx.select().from(customerCreditLedgerTable).where(and(eq(customerCreditLedgerTable.tenantId, input.tenantId), eq(customerCreditLedgerTable.idempotencyKey, key))).limit(1);
  if (existing) throw new CustomerCreditError(409, "CREDIT_RESERVATION_MISMATCH", "Digital credit hold already exists");
  if (cents(account.amountOwed) > 0 || input.amountCents > cents(account.balance) - cents(account.reservedBalance)) throw new CustomerCreditError(409, "INSUFFICIENT_CUSTOMER_CREDIT", "Insufficient Customer Credit");
  await tx.update(customerCreditAccountsTable).set({ reservedBalance: money(cents(account.reservedBalance) + input.amountCents) }).where(eq(customerCreditAccountsTable.id, account.id));
  await tx.insert(customerCreditLedgerTable).values({ tenantId: input.tenantId, accountId: account.id, customerId: input.customerId, entryType: "order_reservation", amount: money(-input.amountCents), reason: "Reserved for digital checkout", actorUserId: input.customerId, idempotencyKey: key });
}

export async function resolveDigitalCheckoutCredit(tx: Tx, input: { tenantId: number; customerId: number; attemptId: number; amountCents: number; orderId?: number }) {
  if (input.amountCents === 0) return;
  const account = await lockedAccount(tx, input.tenantId, input.customerId);
  const [hold] = await tx.select().from(customerCreditLedgerTable).where(and(eq(customerCreditLedgerTable.tenantId, input.tenantId), eq(customerCreditLedgerTable.idempotencyKey, `digital-reserve:${input.attemptId}`))).limit(1);
  const [resolution] = await tx.select().from(customerCreditLedgerTable).where(and(eq(customerCreditLedgerTable.tenantId, input.tenantId), eq(customerCreditLedgerTable.idempotencyKey, `digital-resolve:${input.attemptId}`))).limit(1);
  if (resolution || !hold || hold.customerId !== input.customerId || hold.entryType !== "order_reservation" || cents(hold.amount) !== -input.amountCents || input.amountCents > cents(account.reservedBalance)) throw new CustomerCreditError(409, "CREDIT_RESERVATION_MISMATCH", "Digital credit hold could not be resolved");
  await tx.update(customerCreditAccountsTable).set({
    reservedBalance: money(cents(account.reservedBalance) - input.amountCents),
    ...(input.orderId ? { balance: money(cents(account.balance) - input.amountCents) } : {}),
  }).where(eq(customerCreditAccountsTable.id, account.id));
  await tx.insert(customerCreditLedgerTable).values({ tenantId: input.tenantId, accountId: account.id, customerId: input.customerId, entryType: input.orderId ? "payment_consumption" : "reservation_release", amount: money(input.orderId ? -input.amountCents : input.amountCents), reason: input.orderId ? "Consumed by verified digital payment" : "Cancelled unpaid digital checkout", actorUserId: input.customerId, orderId: input.orderId, idempotencyKey: `digital-resolve:${input.attemptId}` });
}
