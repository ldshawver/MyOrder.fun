-- Preserve existing conversation IDs and transcripts while making handoff
-- state explicit for the ADI/CSR boundary.
ALTER TABLE support_threads DROP CONSTRAINT support_threads_state_valid;
--> statement-breakpoint
UPDATE support_threads SET state = CASE state
  WHEN 'assistant' THEN 'AI_ACTIVE'
  WHEN 'queued' THEN 'WAITING_FOR_CSR'
  WHEN 'claimed' THEN 'CSR_ACTIVE'
  WHEN 'closed' THEN 'RESOLVED'
  ELSE state END;
--> statement-breakpoint
ALTER TABLE support_threads ADD COLUMN escalation_reason text;
--> statement-breakpoint
ALTER TABLE support_threads ADD CONSTRAINT support_threads_state_valid
  CHECK (state IN ('AI_ACTIVE','WAITING_FOR_CSR','CSR_ACTIVE','RESOLVED'));
--> statement-breakpoint
DROP INDEX support_threads_active_context;
--> statement-breakpoint
CREATE UNIQUE INDEX support_threads_active_context ON support_threads (tenant_id,customer_id,context_key)
  WHERE state <> 'RESOLVED';
--> statement-breakpoint
CREATE TABLE support_escalation_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id integer NOT NULL REFERENCES tenants(id),
  thread_id uuid NOT NULL REFERENCES support_threads(id) ON DELETE CASCADE,
  recipient_user_id integer NOT NULL REFERENCES users(id),
  recipient_shift_id integer NOT NULL,
  channel text NOT NULL CHECK (channel IN ('push','sms')),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','processing','succeeded','skipped','cancelled','uncertain','failed')),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  provider_reference text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT support_escalation_jobs_once UNIQUE (thread_id,recipient_user_id,recipient_shift_id,channel),
  CONSTRAINT support_escalation_jobs_shift_positive CHECK (recipient_shift_id > 0)
);
--> statement-breakpoint
CREATE INDEX support_escalation_jobs_due ON support_escalation_jobs (state,next_attempt_at);
