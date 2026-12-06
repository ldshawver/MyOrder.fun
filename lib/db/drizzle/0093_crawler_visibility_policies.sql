CREATE TABLE "global_crawler_settings" (
  "id" integer PRIMARY KEY DEFAULT 1 CHECK ("id" = 1),
  "search_indexing_enabled" boolean NOT NULL DEFAULT false,
  "search_following_enabled" boolean NOT NULL DEFAULT false,
  "ai_training_crawling_enabled" boolean NOT NULL DEFAULT false,
  "ai_search_crawling_enabled" boolean NOT NULL DEFAULT false,
  "image_indexing_enabled" boolean NOT NULL DEFAULT false,
  "search_previews_enabled" boolean NOT NULL DEFAULT false,
  "public_sitemap_enabled" boolean NOT NULL DEFAULT false,
  "full_crawler_restriction_enabled" boolean NOT NULL DEFAULT false,
  "deindexing_enabled" boolean NOT NULL DEFAULT true,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "updated_by_user_id" integer REFERENCES "users"("id")
);

INSERT INTO "global_crawler_settings" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING;
