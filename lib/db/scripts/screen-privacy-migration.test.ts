import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const sql = readFileSync(resolve(import.meta.dirname, "../drizzle/0084_screen_privacy_mode.sql"), "utf8");

test("screen privacy policy is tenant-scoped, default-off, and constrained", () => {
  assert.match(sql, /ALTER TABLE "admin_settings"/);
  assert.match(sql, /"screen_privacy_mode" text NOT NULL DEFAULT 'off'/);
  assert.match(sql, /CHECK \("screen_privacy_mode" IN \('off', 'sensitive', 'all'\)\)/);
  assert.doesNotMatch(sql, /UPDATE\s+"admin_settings"/i);
});
