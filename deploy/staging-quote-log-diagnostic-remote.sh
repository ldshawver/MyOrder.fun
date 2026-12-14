#!/usr/bin/env bash
# Read-only, staging-only correlation for one checkout quote failure. Raw
# container output never leaves this host: this script emits either the fixed
# result tuple or a fixed recovery reason.
set -euo pipefail
umask 077

REQUEST_ID="${1:-}"
EXPECTED_SHA="${2:-}"
EVENT_UTC="${3:-}"

fail() { echo "::error::$*" >&2; exit 1; }
unrecoverable() { printf 'STAGING_QUOTE_LOG_UNRECOVERABLE=build=%s reason=%s\n' "$EXPECTED_SHA" "$1"; exit 0; }
epoch() { date -u -d "$1" +%s 2>/dev/null; }

[[ "$REQUEST_ID" =~ ^checkout-quote-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || fail "Request ID is invalid"
[[ "$EXPECTED_SHA" =~ ^[0-9a-f]{40}$ ]] || fail "Expected API SHA is invalid"
[[ "$EVENT_UTC" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || fail "Event timestamp must be UTC RFC3339 seconds"
event_epoch="$(epoch "$EVENT_UTC")" || fail "Event timestamp is invalid"
wide_start="$(date -u -d "$EVENT_UTC - 5 minutes" +%Y-%m-%dT%H:%M:%SZ)"
wide_end="$(date -u -d "$EVENT_UTC + 5 minutes" +%Y-%m-%dT%H:%M:%SZ)"

mapfile -t current_api_ids < <(docker ps --filter 'label=com.docker.compose.project=myorder-staging' --filter 'label=com.docker.compose.service=api' --quiet 2>/dev/null)
[[ ${#current_api_ids[@]} -eq 1 ]] || fail "Expected exactly one staging API container"
current_api_id="${current_api_ids[0]}"
actual_sha="$(docker inspect --format '{{index .Config.Labels "com.myorder.deploy-sha"}}' "$current_api_id" 2>/dev/null || true)"
[[ "$actual_sha" = "$EXPECTED_SHA" ]] || fail "Serving API identity does not match expected SHA"
health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}' "$current_api_id" 2>/dev/null || true)"
[[ "$health" = "healthy" ]] || fail "Serving staging API is not healthy"

# Search retained API containers only. The compose labels prevent this from
# touching production or unrelated containers. All Docker output stays local.
mapfile -t api_ids < <(docker ps -aq --filter 'label=com.docker.compose.project=myorder-staging' --filter 'label=com.docker.compose.service=api' 2>/dev/null)
[[ ${#api_ids[@]} -gt 0 ]] || unrecoverable "no_retained_api_container"

candidate_ids=()
centralized_driver_seen=false
for api_id in "${api_ids[@]}"; do
  sha="$(docker inspect --format '{{index .Config.Labels "com.myorder.deploy-sha"}}' "$api_id" 2>/dev/null || true)"
  [[ "$sha" = "$EXPECTED_SHA" ]] || continue
  started="$(docker inspect --format '{{.State.StartedAt}}' "$api_id" 2>/dev/null || true)"
  finished="$(docker inspect --format '{{.State.FinishedAt}}' "$api_id" 2>/dev/null || true)"
  started_epoch="$(epoch "$started")" || continue
  if [[ "$finished" = "0001-01-01T00:00:00Z" || -z "$finished" ]]; then
    finished_epoch=9223372036854775807
  else
    finished_epoch="$(epoch "$finished")" || continue
  fi
  if (( started_epoch <= event_epoch && event_epoch <= finished_epoch )); then
    candidate_ids+=("$api_id")
  fi
done

[[ ${#candidate_ids[@]} -gt 0 ]] || unrecoverable "no_retained_api_container_for_event"

coverage_seen=false
for api_id in "${candidate_ids[@]}"; do
  log_driver="$(docker inspect --format '{{.HostConfig.LogConfig.Type}}' "$api_id" 2>/dev/null || true)"
  [[ -n "$log_driver" ]] || log_driver="json-file"
  if [[ "$log_driver" != "json-file" && "$log_driver" != "local" ]]; then
    centralized_driver_seen=true
    continue
  fi
  log_path="$(docker inspect --format '{{.LogPath}}' "$api_id" 2>/dev/null || true)"
  [[ -n "$log_path" && -r "$log_path" ]] || continue
  first_line="$(head -n 1 "$log_path" 2>/dev/null || true)"
  last_line="$(tail -n 1 "$log_path" 2>/dev/null || true)"
  first_time="$(LOG_LINE="$first_line" node -e 'try { const v = JSON.parse(process.env.LOG_LINE).time; if (!v || Number.isNaN(Date.parse(v))) process.exit(1); process.stdout.write(new Date(v).toISOString()); } catch { process.exit(1); }' 2>/dev/null || true)"
  last_time="$(LOG_LINE="$last_line" node -e 'try { const v = JSON.parse(process.env.LOG_LINE).time; if (!v || Number.isNaN(Date.parse(v))) process.exit(1); process.stdout.write(new Date(v).toISOString()); } catch { process.exit(1); }' 2>/dev/null || true)"
  [[ -n "$first_time" && -n "$last_time" ]] || continue
  first_epoch="$(epoch "$first_time")" || continue
  last_epoch="$(epoch "$last_time")" || continue
  if (( first_epoch <= event_epoch && event_epoch <= last_epoch )); then
    coverage_seen=true
    matched_line="$(docker logs --since "$wide_start" --until "$wide_end" "$api_id" 2>/dev/null | grep -F -- "$REQUEST_ID" | grep -F -- 'Checkout quote rejected' | tail -n 1 || true)"
    if [[ -n "$matched_line" ]]; then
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
      exit 0
    fi
  fi
done

if "$coverage_seen"; then
  unrecoverable "matching_event_missing_from_retained_window"
elif "$centralized_driver_seen"; then
  unrecoverable "centralized_log_reader_not_approved"
else
  unrecoverable "retained_container_logs_do_not_cover_event"
fi
