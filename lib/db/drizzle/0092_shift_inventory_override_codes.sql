CREATE TABLE "shift_inventory_override_codes" (
  "id" serial PRIMARY KEY,
  "tenant_id" integer NOT NULL REFERENCES "tenants"("id"),
  "box_assignment_id" text NOT NULL,
  "code_hash" text NOT NULL,
  "generated_by_user_id" integer NOT NULL REFERENCES "users"("id"),
  "expires_at" timestamptz NOT NULL,
  "redeemed_at" timestamptz,
  "redeemed_by_user_id" integer REFERENCES "users"("id"),
  "redeemed_shift_id" integer REFERENCES "lab_tech_shifts"("id"),
  "discrepancy_snapshot" json,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "shift_inventory_override_codes_tenant_code_hash_unique" UNIQUE ("tenant_id", "code_hash")
);
CREATE INDEX "shift_inventory_override_codes_redeem_idx" ON "shift_inventory_override_codes" ("tenant_id", "box_assignment_id", "expires_at") WHERE "redeemed_at" IS NULL;
