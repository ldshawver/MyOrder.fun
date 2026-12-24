CREATE TABLE support_threads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id integer NOT NULL REFERENCES tenants(id),
  customer_id integer NOT NULL REFERENCES users(id),
  order_id integer REFERENCES orders(id),
  subject text NOT NULL CONSTRAINT support_threads_subject_valid CHECK (subject IN ('general', 'checkout', 'order')),
  context_key text NOT NULL,
  state text NOT NULL DEFAULT 'assistant' CONSTRAINT support_threads_state_valid CHECK (state IN ('assistant', 'queued', 'claimed', 'closed')),
  claimant_id integer REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT support_threads_order_subject CHECK ((subject = 'order') = (order_id IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX support_threads_active_context ON support_threads (tenant_id, customer_id, context_key) WHERE state <> 'closed';
--> statement-breakpoint
CREATE INDEX support_threads_queue ON support_threads (tenant_id, state, updated_at);
--> statement-breakpoint
CREATE TABLE support_messages (
  id serial PRIMARY KEY,
  thread_id uuid NOT NULL REFERENCES support_threads(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  sender text NOT NULL CONSTRAINT support_messages_sender_valid CHECK (sender IN ('customer', 'assistant', 'staff')),
  body text NOT NULL CONSTRAINT support_messages_body_length CHECK (char_length(body) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT support_messages_idempotency UNIQUE (thread_id, request_id)
);
--> statement-breakpoint
CREATE INDEX support_messages_timeline ON support_messages (thread_id, id);
