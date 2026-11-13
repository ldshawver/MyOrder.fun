ALTER TABLE "admin_settings"
  ADD COLUMN IF NOT EXISTS "screen_privacy_mode" text NOT NULL DEFAULT 'off';

ALTER TABLE "admin_settings"
  DROP CONSTRAINT IF EXISTS "admin_settings_screen_privacy_mode_check";

ALTER TABLE "admin_settings"
  ADD CONSTRAINT "admin_settings_screen_privacy_mode_check"
  CHECK ("screen_privacy_mode" IN ('off', 'sensitive', 'all'));
