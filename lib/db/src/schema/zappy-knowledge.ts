import { integer, pgTable, primaryKey, text, timestamp, uuid, index, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenantsTable } from "./tenants";
import { usersTable } from "./users";
export const zappyKnowledgeRevisions = pgTable("zappy_knowledge_revisions", {
  tenantId: integer("tenant_id").notNull().references(()=>tenantsTable.id),
  entryId: uuid("entry_id").notNull(),
  version: integer("version").notNull(),
  status: text("status",{enum:["draft","published","disabled"]}).notNull(),
  category: text("category",{enum:["membership","checkout","pickup_delivery","order_status","credit","general"]}).notNull(),
  question: text("question").notNull(),
  aliases: text("aliases").array().notNull().default(sql`ARRAY[]::text[]`),
  answer: text("answer").notNull(),
  actorId: integer("actor_id").notNull().references(()=>usersTable.id),
  origin: text("origin",{enum:["admin","csr"]}).notNull(),
  createdAt: timestamp("created_at",{withTimezone:true}).notNull().defaultNow(),
},t=>[
  primaryKey({columns:[t.tenantId,t.entryId,t.version]}),
  index("zappy_knowledge_latest_idx").on(t.tenantId,t.entryId,t.version.desc()),
  check("zappy_knowledge_revisions_version_check",sql`${t.version}>0`),
  check("zappy_knowledge_revisions_status_check",sql`${t.status} IN ('draft','published','disabled')`),
  check("zappy_knowledge_revisions_category_check",sql`${t.category} IN ('membership','checkout','pickup_delivery','order_status','credit','general')`),
  check("zappy_knowledge_revisions_question_check",sql`length(${t.question}) BETWEEN 5 AND 240`),
  check("zappy_knowledge_revisions_aliases_check",sql`cardinality(${t.aliases})<=6`),
  check("zappy_knowledge_revisions_answer_check",sql`length(${t.answer}) BETWEEN 5 AND 1200`),
  check("zappy_knowledge_revisions_origin_check",sql`${t.origin} IN ('admin','csr')`),
]);
