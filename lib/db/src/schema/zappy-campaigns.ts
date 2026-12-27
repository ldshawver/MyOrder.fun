import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { tenantsTable } from "./tenants";
import { usersTable } from "./users";

export const zappyCampaigns = pgTable("zappy_campaigns", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: integer("tenant_id").notNull().references(()=>tenantsTable.id),
  kind: text("kind",{enum:["intro","announcement"]}).notNull(),
  steps: jsonb("steps").$type<Array<{emoji:string;title:string;body:string;cta:string}>>().notNull(),
  startsAt: timestamp("starts_at",{withTimezone:true}).notNull(),
  endsAt: timestamp("ends_at",{withTimezone:true}),
  repeatCount: integer("repeat_count"),
  cancelledAt: timestamp("cancelled_at",{withTimezone:true}),
  createdAt: timestamp("created_at",{withTimezone:true}).defaultNow().notNull(),
  createdByUserId: integer("created_by_user_id").notNull().references(()=>usersTable.id),
}, table=>[
  unique("zappy_campaigns_tenant_id_id_key").on(table.tenantId,table.id),
  index("zappy_campaigns_window_idx").on(table.tenantId,table.kind,table.startsAt,table.createdAt),
  check("zappy_campaigns_kind_check",sql`${table.kind} IN ('intro','announcement')`),
  check("zappy_campaigns_steps_check",sql`jsonb_typeof(${table.steps})='array' AND jsonb_array_length(${table.steps}) BETWEEN 1 AND 8`),
  check("zappy_campaigns_repeat_count_check",sql`${table.repeatCount} BETWEEN 1 AND 3`),
  check("zappy_campaigns_check",sql`${table.endsAt} IS NULL OR ${table.endsAt} > ${table.startsAt}`),
  check("zappy_campaigns_check1",sql`(${table.kind}='intro' AND ${table.repeatCount} IS NOT NULL) OR (${table.kind}='announcement' AND ${table.endsAt} IS NOT NULL)`),
]);

export const zappyCampaignRecipients = pgTable("zappy_campaign_recipients",{
  tenantId: integer("tenant_id").notNull(),
  campaignId: uuid("campaign_id").notNull(),
  userId: integer("user_id").notNull(),
  showCount: integer("show_count").default(0).notNull(),
  acknowledgedAt: timestamp("acknowledged_at",{withTimezone:true}),
},table=>[
  primaryKey({columns:[table.tenantId,table.campaignId,table.userId]}),
  foreignKey({columns:[table.tenantId,table.campaignId],foreignColumns:[zappyCampaigns.tenantId,zappyCampaigns.id]}).onDelete("cascade"),
  foreignKey({columns:[table.tenantId,table.userId],foreignColumns:[usersTable.tenantId,usersTable.id]}).onDelete("cascade"),
  check("zappy_campaign_recipients_show_count_check",sql`${table.showCount}>=0`),
]);

export const zappyCampaignImpressions = pgTable("zappy_campaign_impressions",{
  tenantId: integer("tenant_id").notNull(),
  campaignId: uuid("campaign_id").notNull(),
  userId: integer("user_id").notNull(),
  sessionHash: text("session_hash").notNull(),
  presentedAt: timestamp("presented_at",{withTimezone:true}).defaultNow().notNull(),
},table=>[
  primaryKey({columns:[table.tenantId,table.campaignId,table.userId,table.sessionHash]}),
  foreignKey({columns:[table.tenantId,table.campaignId,table.userId],foreignColumns:[zappyCampaignRecipients.tenantId,zappyCampaignRecipients.campaignId,zappyCampaignRecipients.userId]}).onDelete("cascade"),
  check("zappy_campaign_impressions_session_hash_check",sql`${table.sessionHash} ~ '^[0-9a-f]{64}$'`),
]);
