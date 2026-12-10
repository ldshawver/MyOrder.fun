-- Online payment attempts must remain outside the orders, fulfilment, print,
-- and notification domains until a provider capture is independently verified.
CREATE TABLE "digital_checkout_attempts" (
  "id" serial PRIMARY KEY NOT NULL,
  "tenant_id" integer NOT NULL REFERENCES "tenants"("id"),
  "customer_id" integer NOT NULL,
  "provider" text NOT NULL,
  "provider_environment" text NOT NULL,
  "provider_order_id" text,
  "idempotency_key" text NOT NULL,
  "requested_amount" numeric(12,2) NOT NULL,
  "requested_currency" text NOT NULL,
  "funding_source" text,
  "state" text NOT NULL DEFAULT 'prepared',
  "reconciliation_state" text NOT NULL DEFAULT 'not_required',
  "failure_class" text,
  "checkout_snapshot" jsonb NOT NULL,
  "finalized_order_id" integer,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "digital_checkout_attempts_tenant_id_unique" UNIQUE("tenant_id", "id"),
  CONSTRAINT "digital_checkout_attempts_tenant_customer_key_unique" UNIQUE("tenant_id", "customer_id", "idempotency_key"),
  CONSTRAINT "digital_checkout_attempts_provider_order_unique" UNIQUE("provider", "provider_environment", "provider_order_id"),
  CONSTRAINT "digital_checkout_attempts_final_order_unique" UNIQUE("tenant_id", "finalized_order_id"),
  CONSTRAINT "digital_checkout_attempts_tenant_customer_fk" FOREIGN KEY("tenant_id", "customer_id") REFERENCES "users"("tenant_id", "id"),
  CONSTRAINT "digital_checkout_attempts_tenant_final_order_fk" FOREIGN KEY("tenant_id", "finalized_order_id") REFERENCES "orders"("tenant_id", "id"),
  CONSTRAINT "digital_checkout_attempts_amount_check" CHECK ("requested_amount" > 0),
  CONSTRAINT "digital_checkout_attempts_currency_check" CHECK ("requested_currency" ~ '^[A-Z]{3}$'),
  CONSTRAINT "digital_checkout_attempts_state_check" CHECK ("state" IN ('prepared','creating','created','approved','capturing','captured','finalized','failed','cancelled','reconciliation_required')),
  CONSTRAINT "digital_checkout_attempts_reconciliation_check" CHECK ("reconciliation_state" IN ('not_required','pending','resolved','manual_review'))
);

CREATE INDEX "digital_checkout_attempts_lookup_idx"
  ON "digital_checkout_attempts" ("tenant_id", "customer_id", "state", "created_at");
