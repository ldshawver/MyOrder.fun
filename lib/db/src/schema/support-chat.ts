import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, serial, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { ordersTable } from "./orders";
import { tenantsTable } from "./tenants";
import { usersTable } from "./users";

export const supportThreads = pgTable("support_threads", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: integer("tenant_id").notNull().references(() => tenantsTable.id),
  customerId: integer("customer_id").notNull().references(() => usersTable.id),
  orderId: integer("order_id").references(() => ordersTable.id),
  subject: text("subject", { enum: ["general", "checkout", "order"] }).notNull(),
  contextKey: text("context_key").notNull(),
  state: text("state", { enum: ["assistant", "queued", "claimed", "closed"] }).notNull().default("assistant"),
  claimantId: integer("claimant_id").references(() => usersTable.id),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, table => [
  uniqueIndex("support_threads_active_context").on(table.tenantId, table.customerId, table.contextKey).where(sql`${table.state} <> 'closed'`),
  index("support_threads_queue").on(table.tenantId, table.state, table.updatedAt),
  check("support_threads_subject_valid", sql`${table.subject} IN ('general', 'checkout', 'order')`),
  check("support_threads_state_valid", sql`${table.state} IN ('assistant', 'queued', 'claimed', 'closed')`),
  check("support_threads_order_subject", sql`(${table.subject} = 'order') = (${table.orderId} IS NOT NULL)`),
]);

export const supportMessages = pgTable("support_messages", {
  id: serial("id").primaryKey(),
  threadId: uuid("thread_id").notNull().references(() => supportThreads.id, { onDelete: "cascade" }),
  requestId: uuid("request_id").notNull(),
  sender: text("sender", { enum: ["customer", "assistant", "staff"] }).notNull(),
  body: text("body").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, table => [
  unique("support_messages_idempotency").on(table.threadId, table.requestId),
  index("support_messages_timeline").on(table.threadId, table.id),
  check("support_messages_sender_valid", sql`${table.sender} IN ('customer', 'assistant', 'staff')`),
  check("support_messages_body_length", sql`char_length(${table.body}) BETWEEN 1 AND 2000`),
]);
