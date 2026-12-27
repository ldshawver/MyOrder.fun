-- Immutable campaign revisions and durable per-account/per-session impressions.
-- Existing concierge_intro_steps remain the editable draft, not a broadcast.
CREATE TABLE zappy_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id integer NOT NULL REFERENCES tenants(id),
  kind text NOT NULL CHECK (kind IN ('intro','announcement')),
  steps jsonb NOT NULL CHECK (jsonb_typeof(steps) = 'array' AND jsonb_array_length(steps) BETWEEN 1 AND 8),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz,
  repeat_count integer CHECK (repeat_count BETWEEN 1 AND 3),
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by_user_id integer NOT NULL REFERENCES users(id),
  UNIQUE(tenant_id,id),
  CHECK (ends_at IS NULL OR ends_at > starts_at),
  CHECK ((kind = 'intro' AND repeat_count IS NOT NULL) OR (kind = 'announcement' AND ends_at IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX zappy_campaigns_window_idx ON zappy_campaigns(tenant_id,kind,starts_at,created_at);
--> statement-breakpoint
CREATE TABLE zappy_campaign_recipients (
  tenant_id integer NOT NULL,
  campaign_id uuid NOT NULL,
  user_id integer NOT NULL,
  show_count integer NOT NULL DEFAULT 0 CHECK (show_count >= 0),
  acknowledged_at timestamptz,
  PRIMARY KEY (tenant_id,campaign_id,user_id),
  FOREIGN KEY (tenant_id,campaign_id) REFERENCES zappy_campaigns(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,user_id) REFERENCES users(tenant_id,id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE zappy_campaign_impressions (
  tenant_id integer NOT NULL,
  campaign_id uuid NOT NULL,
  user_id integer NOT NULL,
  session_hash text NOT NULL CHECK (session_hash ~ '^[0-9a-f]{64}$'),
  presented_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,campaign_id,user_id,session_hash),
  FOREIGN KEY (tenant_id,campaign_id,user_id) REFERENCES zappy_campaign_recipients(tenant_id,campaign_id,user_id) ON DELETE CASCADE
);
