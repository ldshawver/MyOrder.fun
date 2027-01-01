-- Append-only version history, tenant-scoped. No live content is inserted.
CREATE TABLE zappy_knowledge_revisions (
  tenant_id integer NOT NULL REFERENCES tenants(id),
  entry_id uuid NOT NULL,
  version integer NOT NULL CHECK(version > 0),
  status text NOT NULL CHECK(status IN ('draft','published','disabled')),
  category text NOT NULL CHECK(category IN ('membership','checkout','pickup_delivery','order_status','credit','general')),
  question text NOT NULL CHECK(length(question) BETWEEN 5 AND 240),
  aliases text[] NOT NULL DEFAULT ARRAY[]::text[] CHECK(cardinality(aliases)<=6),
  answer text NOT NULL CHECK(length(answer) BETWEEN 5 AND 1200),
  actor_id integer NOT NULL REFERENCES users(id),
  origin text NOT NULL CHECK(origin IN ('admin','csr')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,entry_id,version)
);
--> statement-breakpoint
CREATE INDEX zappy_knowledge_latest_idx ON zappy_knowledge_revisions(tenant_id, entry_id, version DESC);
