CREATE TABLE staff_active_sessions (
  clerk_user_id text PRIMARY KEY,
  clerk_session_id text NOT NULL,
  session_started_at timestamptz NOT NULL,
  last_activity_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
