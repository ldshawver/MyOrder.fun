import { boolean, integer, pgTable, timestamp } from "drizzle-orm/pg-core";
import { usersTable } from "./users";

/** One system-owned row; deliberately not scoped to a tenant. */
export const globalCrawlerSettingsTable = pgTable("global_crawler_settings", {
  id: integer("id").primaryKey().default(1),
  searchIndexingEnabled: boolean("search_indexing_enabled").notNull().default(false),
  searchFollowingEnabled: boolean("search_following_enabled").notNull().default(false),
  aiTrainingCrawlingEnabled: boolean("ai_training_crawling_enabled").notNull().default(false),
  aiSearchCrawlingEnabled: boolean("ai_search_crawling_enabled").notNull().default(false),
  imageIndexingEnabled: boolean("image_indexing_enabled").notNull().default(false),
  searchPreviewsEnabled: boolean("search_previews_enabled").notNull().default(false),
  publicSitemapEnabled: boolean("public_sitemap_enabled").notNull().default(false),
  fullCrawlerRestrictionEnabled: boolean("full_crawler_restriction_enabled").notNull().default(false),
  deindexingEnabled: boolean("deindexing_enabled").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  updatedByUserId: integer("updated_by_user_id").references(() => usersTable.id),
});

export type GlobalCrawlerSettings = typeof globalCrawlerSettingsTable.$inferSelect;
