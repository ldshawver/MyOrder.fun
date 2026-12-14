#!/usr/bin/env bash
# Read-only, staging-only correlation for one checkout quote failure.  This
# script deliberately parses raw container output only on the host and emits a
# fixed, non-sensitive result tuple.
set -euo pipefail
umask 077

REQUEST_ID="${1:-}"
EXPECTED_SHA="${2:-}"
START_UTC="${3:-}"
END_UTC="${4:-}"

fail() { echo "::error::$*" >&2; exit 1; }

[[ "$REQUEST_ID" =~ ^checkout-quote-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || fail "Request ID is invalid"
[[ "$EXPECTED_SHA" =~ ^[0-9a-f]{40}$ ]] || fail "Expected API SHA is invalid"
[[ "$START_UTC" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || fail "Start timestamp must be UTC RFC3339 seconds"
[[ "$END_UTC" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || fail "End timestamp must be UTC RFC3339 seconds"
[[ "$(date -u -d "$START_UTC" +%s)" -lt "$(date -u -d "$END_UTC" +%s)" ]] || fail "Time window is invalid"

mapfile -t api_ids < <(docker ps --filter 'label=com.docker.compose.project=myorder-staging' --filter 'label=com.docker.compose.service=api' --quiet)
[[ ${#api_ids[@]} -eq 1 ]] || fail "Expected exactly one staging API container"
api_id="${api_ids[0]}"
actual_sha="$(docker inspect --format '{{index .Config.Labels "com.myorder.deploy-sha"}}' "$api_id" 2>/dev/null || true)"
[[ "$actual_sha" = "$EXPECTED_SHA" ]] || fail "Serving API identity does not match expected SHA"
health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}' "$api_id" 2>/dev/null || true)"
[[ "$health" = "healthy" ]] || fail "Serving staging API is not healthy"

# Keep raw logs inside this process. Never print them, including on failure.
matched_line="$(docker logs --since "$START_UTC" --until "$END_UTC" "$api_id" 2>&1 | grep -F -- "$REQUEST_ID" | grep -F -- 'Checkout quote rejected' | tail -n 1 || true)"
[[ -n "$matched_line" ]] || fail "No matching checkout quote rejection was found in the requested window"

LOG_LINE="$matched_line" REQUEST_ID="$REQUEST_ID" EXPECTED_SHA="$EXPECTED_SHA" node <<'NODE'
const raw = process.env.LOG_LINE ?? "";
const start = raw.indexOf("{");
if (start < 0) process.exit(2);
let row;
try { row = JSON.parse(raw.slice(start)); } catch { process.exit(2); }
const allowed = new Set(["tax_configuration", "server_pricing", "pickup_validation", "quote_unavailable"]);
if (row.requestId !== process.env.REQUEST_ID || !Number.isSafeInteger(row.tenantId) || row.tenantId <= 0 || !allowed.has(row.category)) process.exit(2);
process.stdout.write(`STAGING_QUOTE_LOG_RESULT=build=${process.env.EXPECTED_SHA} tenantId=${row.tenantId} category=${row.category}\n`);
NODE
