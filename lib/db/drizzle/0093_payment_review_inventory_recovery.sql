CREATE TABLE "payment_recovery_inventory_reviews" (
  "id" serial PRIMARY KEY NOT NULL,
  "tenant_id" integer NOT NULL REFERENCES "tenants"("id"),
  "order_id" integer NOT NULL,
  "payment_capture_id" integer NOT NULL,
  "state" text NOT NULL DEFAULT 'pending',
  "reason" text NOT NULL,
  "recovered_by_user_id" integer NOT NULL,
  "recovered_at" timestamptz NOT NULL DEFAULT now(),
  "resolved_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "payment_recovery_inventory_reviews_tenant_order_unique" UNIQUE("tenant_id", "order_id"),
  CONSTRAINT "payment_recovery_inventory_reviews_tenant_order_fk" FOREIGN KEY("tenant_id", "order_id") REFERENCES "orders"("tenant_id", "id"),
  CONSTRAINT "payment_recovery_inventory_reviews_tenant_capture_fk" FOREIGN KEY("tenant_id", "payment_capture_id") REFERENCES "payment_captures"("tenant_id", "id"),
  CONSTRAINT "payment_recovery_inventory_reviews_tenant_actor_fk" FOREIGN KEY("tenant_id", "recovered_by_user_id") REFERENCES "users"("tenant_id", "id")
);
