import crypto from "node:crypto";
import { z } from "zod";
import { Router, type IRouter } from "express";
import { and, desc, eq, sql } from "drizzle-orm";
import { auditLogsTable, customerCreditAccountsTable, customerCreditLedgerTable, db, usersTable } from "@workspace/db";
import { requireAuth, loadDbUser, requireDbUser, requireApproved, requireCustomerSelfServiceAccess } from "../lib/auth";
import { requirePermission } from "../lib/roles";
import { adjustCustomerCredit, CustomerCreditError, getCustomerCreditBalance } from "../payments/customerCredit";

const router: IRouter = Router();
const ownCreditAuth = [requireAuth, loadDbUser, requireDbUser, requireCustomerSelfServiceAccess] as const;
const adminCreditAuth = [requireAuth, loadDbUser, requireDbUser, requireApproved] as const;

router.get("/credits/me", ...ownCreditAuth, async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const result = await db.transaction(async tx => {
    const balance = await getCustomerCreditBalance(tx, actor.tenantId!, actor.id);
    const [account] = await tx.select().from(customerCreditAccountsTable).where(and(eq(customerCreditAccountsTable.tenantId, actor.tenantId!), eq(customerCreditAccountsTable.customerId, actor.id))).limit(1);
    const entries = account ? await tx.select({ id: customerCreditLedgerTable.id, entryType: customerCreditLedgerTable.entryType, amount: customerCreditLedgerTable.amount, reason: customerCreditLedgerTable.reason, createdAt: customerCreditLedgerTable.createdAt }).from(customerCreditLedgerTable).where(and(eq(customerCreditLedgerTable.tenantId, actor.tenantId!), eq(customerCreditLedgerTable.accountId, account.id))).orderBy(desc(customerCreditLedgerTable.createdAt)).limit(100) : [];
    return { balance, entries };
  });
  res.json({ balance: result.balance.amountOwed > 0 ? -result.balance.amountOwed / 100 : result.balance.balance / 100, prepaidBalance: result.balance.balance / 100, amountOwed: result.balance.amountOwed / 100, orderingBlocked: result.balance.amountOwed > 0, reservedBalance: result.balance.reserved / 100, availableBalance: result.balance.available / 100, entries: result.entries.map(row => ({ ...row, amount: Number(row.amount) })) });
});

router.get("/admin/credits", ...adminCreditAuth, requirePermission("billing.manage"), async (req, res): Promise<void> => {
  const tenantId = req.dbUser!.tenantId!;
  const users = await db.select({ id: usersTable.id, firstName: usersTable.firstName, lastName: usersTable.lastName, status: usersTable.status, balance: customerCreditAccountsTable.balance, reservedBalance: customerCreditAccountsTable.reservedBalance, amountOwed: customerCreditAccountsTable.amountOwed }).from(usersTable).leftJoin(customerCreditAccountsTable, and(eq(customerCreditAccountsTable.tenantId, usersTable.tenantId), eq(customerCreditAccountsTable.customerId, usersTable.id))).where(eq(usersTable.tenantId, tenantId)).orderBy(
    sql`lower(nullif(btrim(${usersTable.firstName}), '')) ASC NULLS LAST`,
    sql`lower(nullif(btrim(${usersTable.lastName}), '')) ASC NULLS LAST`,
    usersTable.id,
  );
  res.json({ users: users.map(user => ({ ...user, balance: Number(user.amountOwed ?? 0) > 0 ? -Number(user.amountOwed) : Number(user.balance ?? 0), prepaidBalance: Number(user.balance ?? 0), amountOwed: Number(user.amountOwed ?? 0), orderingBlocked: Number(user.amountOwed ?? 0) > 0, reservedBalance: Number(user.reservedBalance ?? 0), availableBalance: Number(user.amountOwed ?? 0) > 0 ? 0 : Number(user.balance ?? 0) - Number(user.reservedBalance ?? 0) })) });
});

router.post("/admin/credits", ...adminCreditAuth, requirePermission("billing.manage"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const parsed = z.object({
    userId: z.number().int().positive(),
    amount: z.number().finite().refine(value => value !== 0 && /^-?\d{1,9}(?:\.\d{1,2})?$/.test(String(value)), "Use a non-zero amount with at most two decimal places"),
    reason: z.string().trim().min(3).max(500),
  }).strict().safeParse(req.body);
  const requestedKey = req.get("Idempotency-Key");
  if (!parsed.success || (requestedKey && !/^[A-Za-z0-9._:-]{8,120}$/.test(requestedKey))) { res.status(400).json({ error: "INVALID_CUSTOMER_CREDIT_ADJUSTMENT" }); return; }
  const { userId: customerId, amount, reason } = parsed.data;
  const [target] = await db.select({ id: usersTable.id }).from(usersTable).where(and(eq(usersTable.tenantId, actor.tenantId!), eq(usersTable.id, customerId))).limit(1);
  if (!target) { res.status(404).json({ error: "CUSTOMER_NOT_FOUND" }); return; }
  try {
    const key = requestedKey ?? `admin:${actor.id}:${crypto.randomUUID()}`;
    const result = await db.transaction(async tx => {
      const changed = await adjustCustomerCredit(tx, { tenantId: actor.tenantId!, customerId, actorUserId: actor.id, amountCents: Math.round(amount * 100), reason, idempotencyKey: key });
      if (!changed.idempotent) await tx.insert(auditLogsTable).values({ actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role, action: "customer_credit.administrative_adjustment", tenantId: actor.tenantId!, resourceType: "customer_credit_account", resourceId: String(changed.account.id), metadata: { amount: (Math.round(amount * 100) / 100).toFixed(2), reason, before: { prepaidBalance: changed.before.balance, amountOwed: changed.before.amountOwed ?? "0.00" }, after: { prepaidBalance: changed.account.balance, amountOwed: changed.account.amountOwed }, customerId } });
      return changed;
    });
    res.status(result.idempotent ? 200 : 201).json({ id: result.entry.id, userId: customerId, amount: Number(result.entry.amount), reason: result.entry.reason, balance: Number(result.account.amountOwed ?? 0) > 0 ? -Number(result.account.amountOwed) : Number(result.account.balance), amountOwed: Number(result.account.amountOwed ?? 0), orderingBlocked: Number(result.account.amountOwed ?? 0) > 0, replayed: result.idempotent, createdAt: result.entry.createdAt });
  } catch (error) {
    const known = error as CustomerCreditError;
    res.status(known.status ?? 500).json({ error: known.code ?? "CUSTOMER_CREDIT_ERROR" });
  }
});

export default router;
