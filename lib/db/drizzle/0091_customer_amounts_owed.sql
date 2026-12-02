ALTER TABLE customer_credit_accounts ADD COLUMN amount_owed numeric(12,2) NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE customer_credit_accounts ADD CONSTRAINT customer_credit_accounts_amount_owed_check CHECK (amount_owed >= 0);
