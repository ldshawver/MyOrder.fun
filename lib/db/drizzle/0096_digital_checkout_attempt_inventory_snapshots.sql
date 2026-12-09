-- A pre-capture attempt owns an immutable inventory plan, never an order row
-- or order-owned reservation. The paid-order finalizer consumes this plan in
-- the same transaction that creates the order and payment evidence.
ALTER TABLE "digital_checkout_attempts"
  ADD COLUMN "stock_mapping_snapshot" jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN "reservation_snapshot" jsonb NOT NULL DEFAULT '[]'::jsonb;
