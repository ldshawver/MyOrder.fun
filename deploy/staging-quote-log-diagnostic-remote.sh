#!/usr/bin/env bash
# Read-only, staging-only correlation. Raw container logs remain on this host.
set -euo pipefail
umask 077

REQUEST_ID="${1:-}"
EXPECTED_SHA="${2:-}"
EVENT_UTC="${3:-}"
fail() { echo "::error::$*" >&2; exit 1; }
unrecoverable() { printf 'STAGING_QUOTE_LOG_UNRECOVERABLE=build=%s reason=%s\n' "$EXPECTED_SHA" "$1"; exit 0; }
epoch() { node -e 'const n=Date.parse(process.argv[1]); if(!Number.isFinite(n)) process.exit(1); process.stdout.write(String(Math.floor(n/1000)));' "$1" 2>/dev/null; }

# SSH does not load the interactive profile. Resolve an existing Node binary
# without sourcing profiles, installing software or changing the host.
if ! command -v node >/dev/null 2>&1; then
  for node_bin in "$HOME/.local/bin" "$HOME/bin" /usr/local/bin; do
    if [[ -x "$node_bin/node" ]]; then export PATH="$node_bin:$PATH"; break; fi
  done
fi
if ! command -v node >/dev/null 2>&1; then
  for node_path in "$HOME"/.nvm/versions/node/*/bin/node; do
    [[ ! -x "$node_path" ]] || export PATH="${node_path%/*}:$PATH"
  done
fi
command -v node >/dev/null 2>&1 || fail "Node.js is unavailable in the staging SSH session"

[[ "$REQUEST_ID" =~ ^checkout-quote-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || fail "Request ID is invalid"
[[ "$EXPECTED_SHA" =~ ^[0-9a-f]{40}$ ]] || fail "Expected API SHA is invalid"
[[ "$EVENT_UTC" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || fail "Event timestamp must be UTC RFC3339 seconds"
node -e 'const s=process.argv[1], n=Date.parse(s); if(!Number.isFinite(n)||new Date(n).toISOString()!==s.replace("Z",".000Z")) process.exit(1);' "$EVENT_UTC" || fail "Event timestamp is invalid"
event_epoch="$(epoch "$EVENT_UTC")"
wide_start="$(node -e 'process.stdout.write(new Date(Date.parse(process.argv[1])-300000).toISOString())' "$EVENT_UTC")"
wide_end="$(node -e 'process.stdout.write(new Date(Date.parse(process.argv[1])+300000).toISOString())' "$EVENT_UTC")"

current_api_ids=()
current_ids="$(docker ps --filter 'label=com.docker.compose.project=myorder-staging' --filter 'label=com.docker.compose.service=api' --quiet 2>/dev/null)" || fail "Could not inspect staging API containers"
while IFS= read -r id; do [[ -z "$id" ]] || current_api_ids+=("$id"); done <<< "$current_ids"
[[ ${#current_api_ids[@]} -eq 1 ]] || fail "Expected exactly one staging API container"
current_api_id="${current_api_ids[0]}"
actual_sha="$(docker inspect --format '{{index .Config.Labels "com.myorder.deploy-sha"}}' "$current_api_id" 2>/dev/null || true)"
[[ "$actual_sha" = "$EXPECTED_SHA" ]] || fail "Serving API identity does not match expected SHA"
health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}' "$current_api_id" 2>/dev/null || true)"
[[ "$health" = "healthy" ]] || fail "Serving staging API is not healthy"

api_ids=()
retained_ids="$(docker ps -aq --filter 'label=com.docker.compose.project=myorder-staging' --filter 'label=com.docker.compose.service=api' 2>/dev/null)" || fail "Could not inspect retained staging API containers"
while IFS= read -r id; do [[ -z "$id" ]] || api_ids+=("$id"); done <<< "$retained_ids"
[[ ${#api_ids[@]} -gt 0 ]] || unrecoverable "no_retained_api_container"

# Docker reads rotated/compressed logs and both local storage formats. Never
# read .LogPath: local is an internal format, and the active file omits rotations.
# Stream and bound each line in memory; only allowlisted fields leave the parser.
scanner='const requestId=process.env.REQUEST_ID, event=Date.parse(process.env.EVENT_UTC);
const allowed=new Set(["tax_configuration","server_pricing","pickup_validation","quote_unavailable"]);
let first=Infinity,last=-Infinity,pending="",dropping=false,match=null,invalid=false;
function line(raw){
  const stamp=raw.match(/^(\S+)\s/); if(!stamp) return;
  const time=Date.parse(stamp[1]); if(!Number.isFinite(time)||time<event-300000||time>=event+300000) return;
  first=Math.min(first,time); last=Math.max(last,time);
  const start=raw.indexOf("{",stamp[0].length); if(start<0) return;
  let row;try{row=JSON.parse(raw.slice(start));}catch{return;}
  if(!row||typeof row!=="object"||row.requestId!==requestId||row.msg!=="Checkout quote rejected") return;
  if(!Number.isSafeInteger(row.tenantId)||row.tenantId<=0||!allowed.has(row.category)){invalid=true;return;}
  const next=`tenantId=${row.tenantId} category=${row.category}`;
  if(match!==null&&match!==next) invalid=true; else match=next;
}
process.stdin.setEncoding("utf8");
process.stdin.on("data",chunk=>{
  let offset=0;
  while(offset<chunk.length){
    const end=chunk.indexOf("\n",offset),piece=chunk.slice(offset,end<0?chunk.length:end);
    if(!dropping){if(pending.length+piece.length>65536){pending="";dropping=true;}else pending+=piece;}
    if(end<0) break;
    if(!dropping) line(pending); pending="";dropping=false;offset=end+1;
  }
});
process.stdin.on("error",()=>process.exit(2));
process.stdin.on("end",()=>{
  if(pending&&!dropping) line(pending);
  if(invalid) process.exit(2);
  process.stdout.write(match!==null?`MATCH ${match}`:(first<=event&&event<=last?"COVERED":"UNCOVERED"));
});'

candidate_seen=false
coverage_seen=false
centralized_driver_seen=false
result=""
for api_id in "${api_ids[@]}"; do
  sha="$(docker inspect --format '{{index .Config.Labels "com.myorder.deploy-sha"}}' "$api_id" 2>/dev/null || true)"
  [[ "$sha" = "$EXPECTED_SHA" ]] || continue
  # Created survives restarts; StartedAt only describes the latest start.
  created="$(docker inspect --format '{{.Created}}' "$api_id" 2>/dev/null || true)"
  created_epoch="$(epoch "$created")" || continue
  (( created_epoch <= event_epoch )) || continue
  running="$(docker inspect --format '{{.State.Running}}' "$api_id" 2>/dev/null || true)"
  if [[ "$running" != "true" ]]; then
    finished="$(docker inspect --format '{{.State.FinishedAt}}' "$api_id" 2>/dev/null || true)"
    finished_epoch="$(epoch "$finished")" || continue
    (( event_epoch <= finished_epoch )) || continue
  fi
  candidate_seen=true
  log_driver="$(docker inspect --format '{{.HostConfig.LogConfig.Type}}' "$api_id" 2>/dev/null || true)"
  [[ -n "$log_driver" ]] || log_driver="json-file"
  if [[ "$log_driver" != "json-file" && "$log_driver" != "local" ]]; then centralized_driver_seen=true; continue; fi
  if ! scan="$(docker logs --since "$wide_start" --until "$wide_end" --timestamps "$api_id" 2>&1 | REQUEST_ID="$REQUEST_ID" EVENT_UTC="$EVENT_UTC" node -e "$scanner")"; then
    fail "Retained staging log read or validation failed"
  fi
  if [[ "$scan" = MATCH\ * ]]; then
    tuple="${scan#MATCH }"
    [[ -z "$result" || "$result" = "$tuple" ]] || fail "Conflicting staging quote classifications"
    result="$tuple"
  elif [[ "$scan" = "COVERED" ]]; then coverage_seen=true;
  elif [[ "$scan" != "UNCOVERED" ]]; then fail "Staging log parser returned an invalid result"; fi
done

if [[ -n "$result" ]]; then
  printf 'STAGING_QUOTE_LOG_RESULT=build=%s %s\n' "$EXPECTED_SHA" "$result"
elif ! "$candidate_seen"; then unrecoverable "no_retained_api_container_for_event"
elif "$coverage_seen"; then unrecoverable "matching_event_missing_from_retained_window"
elif "$centralized_driver_seen"; then unrecoverable "centralized_log_reader_not_approved"
else unrecoverable "retained_container_logs_do_not_cover_event"; fi
