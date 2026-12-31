-- Additive migration: keep the established assistant/queued/claimed/closed
-- wire values, default, constraint, unique active-context index and historical
-- transcripts. The previous application can still read/write after rollback.
ALTER TABLE support_threads ADD COLUMN escalation_reason text;
--> statement-breakpoint
CREATE TABLE support_escalation_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id integer NOT NULL REFERENCES tenants(id),
  thread_id uuid NOT NULL REFERENCES support_threads(id) ON DELETE CASCADE,
  escalation_id uuid NOT NULL,
  recipient_user_id integer NOT NULL REFERENCES users(id),
  recipient_shift_id integer NOT NULL,
  channel text NOT NULL CHECK (channel IN ('push','sms')),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','processing','succeeded','skipped','cancelled','uncertain','failed')),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  provider_reference text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT support_escalation_jobs_once UNIQUE (thread_id,escalation_id,recipient_user_id,recipient_shift_id,channel),
  CONSTRAINT support_escalation_jobs_shift_positive CHECK (recipient_shift_id > 0)
);
--> statement-breakpoint
CREATE INDEX support_escalation_jobs_due ON support_escalation_jobs (state,next_attempt_at);
