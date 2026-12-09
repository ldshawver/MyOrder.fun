import { check, foreignKey, index, integer, jsonb, numeric, pgTable, serial, text, timestamp, unique } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenantsTable } from "./tenants";
import { usersTable } from "./users";
import { ordersTable } from "./orders";

/**
 * The durable pre-capture boundary for an online checkout.
 *
 * This table deliberately has no order row until a provider capture has been
 * verified. `checkoutSnapshot` is a server-priced, tenant-scoped immutable
 * plan; it is never reconstructed from a browser request during finalization.
 */
export const digitalCheckoutAttemptsTable = pgTable("digital_checkout_attempts", {
  id: serial("id").primaryKey(),
  tenantId: integer("tenant_id").notNull().references(() => tenantsTable.id),
  customerId: integer("customer_id").notNull(),
  provider: text("provider").notNull(),
  providerEnvironment: text("provider_environment").notNull(),
  providerOrderId: text("provider_order_id"),
  idempotencyKey: text("idempotency_key").notNull(),
  requestedAmount: numeric("requested_amount", { precision: 12, scale: 2 }).notNull(),
  requestedCurrency: text("requested_currency").notNull(),
  fundingSource: text("funding_source"),
  state: text("state").notNull().default("prepared"),
  reconciliationState: text("reconciliation_state").notNull().default("not_required"),
  failureClass: text("failure_class"),
  checkoutSnapshot: jsonb("checkout_snapshot").notNull(),
  /** Inventory option/location choices re-derived during server preparation. */
  stockMappingSnapshot: jsonb("stock_mapping_snapshot").notNull().default([]),
  /** A hold plan owned by this attempt; no order/reservation row exists yet. */
  reservationSnapshot: jsonb("reservation_snapshot").notNull().default([]),
  finalizedOrderId: integer("finalized_order_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, table => ({
  tenantAttemptUnique: unique("digital_checkout_attempts_tenant_id_unique").on(table.tenantId, table.id),
  idempotencyUnique: unique("digital_checkout_attempts_tenant_customer_key_unique").on(table.tenantId, table.customerId, table.idempotencyKey),
  providerOrderUnique: unique("digital_checkout_attempts_provider_order_unique").on(table.provider, table.providerEnvironment, table.providerOrderId),
  finalOrderUnique: unique("digital_checkout_attempts_final_order_unique").on(table.tenantId, table.finalizedOrderId),
  customerFk: foreignKey({ name: "digital_checkout_attempts_tenant_customer_fk", columns: [table.tenantId, table.customerId], foreignColumns: [usersTable.tenantId, usersTable.id] }),
  finalOrderFk: foreignKey({ name: "digital_checkout_attempts_tenant_final_order_fk", columns: [table.tenantId, table.finalizedOrderId], foreignColumns: [ordersTable.tenantId, ordersTable.id] }),
  lookupIndex: index("digital_checkout_attempts_lookup_idx").on(table.tenantId, table.customerId, table.state, table.createdAt),
  amountCheck: check("digital_checkout_attempts_amount_check", sql`${table.requestedAmount} > 0`),
  currencyCheck: check("digital_checkout_attempts_currency_check", sql`${table.requestedCurrency} ~ '^[A-Z]{3}$'`),
  stateCheck: check("digital_checkout_attempts_state_check", sql`${table.state} IN ('prepared','creating','created','approved','capturing','captured','finalized','failed','cancelled','reconciliation_required')`),
  reconciliationCheck: check("digital_checkout_attempts_reconciliation_check", sql`${table.reconciliationState} IN ('not_required','pending','resolved','manual_review')`),
}));
