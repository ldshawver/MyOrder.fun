import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("./staging-quote-log-diagnostic-remote.sh", import.meta.url));
const sha = "a".repeat(40);
const requestId = "checkout-quote-01234567-89ab-cdef-0123-456789abcdef";
const event = "2026-12-14T20:45:34Z";
const secret = "PRIVATE_CUSTOMER_DATA_MUST_NOT_LEAVE_HOST";
const entry = (time, fields = {}) => `${time} ${JSON.stringify({ msg: "Checkout quote rejected", requestId, tenantId: 7, category: "server_pricing", private: secret, ...fields })}\n`;
const around = [entry("2026-12-14T20:44:34Z", { requestId: "other" }), entry(event), entry("2026-12-14T20:46:34Z", { requestId: "other" })].join("");
const container = (extra = {}) => ({ sha, health: "healthy", created: "2026-12-14T19:00:00Z", running: "true", finished: "0001-01-01T00:00:00Z", driver: "json-file", stdout: around, ...extra });

function run(extra = {}, args = [requestId, sha, event]) {
  const dir = mkdtempSync(join(tmpdir(), "quote-diagnostic-test-"));
  try {
    const fixture = { current: ["current"], retained: ["current"], containers: { current: container() }, ...extra };
    writeFileSync(join(dir, "fixture.json"), JSON.stringify(fixture));
    writeFileSync(join(dir, "docker"), `#!${process.execPath}\nimport fs from 'node:fs';
const args=process.argv.slice(2),f=JSON.parse(fs.readFileSync(process.env.FIXTURE,'utf8'));
fs.appendFileSync(process.env.CALLS,JSON.stringify(args)+'\\n');
if(args[0]==='ps') {
  if(!args.includes('label=com.docker.compose.project=myorder-staging')||!args.includes('label=com.docker.compose.service=api')) process.exit(90);
  console.log((args.includes('-aq')?f.retained:f.current).join('\\n'));
} else if(args[0]==='inspect') {
  const c=f.containers[args.at(-1)],format=args[2]; if(!c) process.exit(91);
  const values={'{{index .Config.Labels "com.myorder.deploy-sha"}}':c.sha,'{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}':c.health,'{{.Created}}':c.created,'{{.State.Running}}':c.running,'{{.State.FinishedAt}}':c.finished,'{{.HostConfig.LogConfig.Type}}':c.driver};
  if(!(format in values)) process.exit(92); console.log(values[format]);
} else if(args[0]==='logs') {
  if(args[1]!=='--since'||args[2]!=='2026-12-14T20:40:34.000Z'||args[3]!=='--until'||args[4]!=='2026-12-14T20:50:34.000Z'||args[5]!=='--timestamps') process.exit(93);
  const c=f.containers[args.at(-1)]; if(!c) process.exit(94);
  process.stdout.write(c.stdout??'');process.stderr.write(c.stderr??'');process.exitCode=c.logExit??0;
} else process.exit(95);
`, { mode: 0o700 });
    const home = join(dir, "home");
    if (extra.nodeViaNvm) {
      const bin = join(home, ".nvm/versions/node/v22.0.0/bin");
      mkdirSync(bin, { recursive: true }); symlinkSync(process.execPath, join(bin, "node"));
    }
    const result = spawnSync("/bin/bash", [script, ...args], { env: { ...process.env, ...(extra.nodeViaNvm ? { HOME: home } : {}), PATH: extra.nodeViaNvm ? dir : `${dir}:${process.env.PATH}`, FIXTURE: join(dir, "fixture.json"), CALLS: join(dir, "calls.jsonl") }, encoding: "utf8", timeout: 15000 });
    assert.ifError(result.error);
    assert.ok(!(result.stdout + result.stderr).includes(secret), "Raw log data escaped the host-side filter");
    let calls = [];
    try { calls = readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse); } catch {}
    assert.ok(calls.every(c => ["ps", "inspect", "logs"].includes(c[0])), "Unexpected Docker mutation");
    return { ...result, calls };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const match = `STAGING_QUOTE_LOG_RESULT=build=${sha} tenantId=7 category=server_pricing\n`;
test("resolves an existing user nvm Node in a non-interactive SSH path", () => {
  const r = run({ nodeViaNvm: true }); assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, match);
});
function reason(result, name) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `STAGING_QUOTE_LOG_UNRECOVERABLE=build=${sha} reason=${name}\n`);
}

for (const driver of ["json-file", "local"]) {
  test(`uses Docker's retained/rotated log interface for ${driver}`, () => {
    const r = run({ containers: { current: container({ driver }) } });
    assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, match);
    assert.ok(!r.calls.some(c => c.join(" ").includes("LogPath")));
  });
}
test("includes a matching retained stopped container and skips the newer serving instance", () => {
  const r = run({ retained: ["current", "old"], containers: { current: container({ created: "2026-12-14T21:00:00Z" }), old: container({ running: "false", finished: "2026-12-14T20:46:00Z" }) } });
  assert.equal(r.stdout, match); assert.deepEqual(r.calls.filter(c => c[0] === "logs").map(c => c.at(-1)), ["old"]);
});
test("uses creation time instead of excluding logs retained across a restart", () => {
  const r = run(); assert.equal(r.stdout, match); assert.ok(!r.calls.some(c => c.join(" ").includes("StartedAt")));
});
test("preserves matching application stderr without exporting its contents", () => {
  const r = run({ containers: { current: container({ stdout: "", stderr: around }) } }); assert.equal(r.stdout, match);
});
test("coverage without the event returns a fixed missing-event reason", () => {
  reason(run({ containers: { current: container({ stdout: around.replace(entry(event), "") }) } }), "matching_event_missing_from_retained_window");
});
test("empty retained logs do not imply a decline or recovered category", () => {
  reason(run({ containers: { current: container({ stdout: "" }) } }), "retained_container_logs_do_not_cover_event");
});
test("never reads an unapproved centralized logging driver", () => {
  const r = run({ containers: { current: container({ driver: "fluentd" }) } }); reason(r, "centralized_log_reader_not_approved"); assert.ok(!r.calls.some(c => c[0] === "logs"));
});
test("ignores unrelated build containers", () => {
  const r = run({ retained: ["other"], containers: { current: container(), other: container({ sha: "b".repeat(40) }) } }); reason(r, "no_retained_api_container_for_event"); assert.ok(!r.calls.some(c => c[0] === "logs"));
});
test("does not search containers already stopped before the event", () => {
  reason(run({ containers: { current: container({ running: "false", finished: "2026-12-14T20:00:00Z" }) } }), "no_retained_api_container_for_event");
});
test("reports no retained containers explicitly", () => { reason(run({ retained: [] }), "no_retained_api_container"); });
test("rejects a changed serving build before reading logs", () => {
  const r = run({ containers: { current: container({ sha: "b".repeat(40) }) } }); assert.notEqual(r.status, 0); assert.ok(!r.calls.some(c => c[0] === "logs"));
});
test("rejects unhealthy serving containers", () => {
  const r = run({ containers: { current: container({ health: "unhealthy" }) } }); assert.notEqual(r.status, 0); assert.ok(!r.calls.some(c => c[0] === "logs"));
});
test("ignores a matching event outside the authorized ten-minute window", () => {
  reason(run({ containers: { current: container({ stdout: entry("2026-12-14T20:51:00Z") }) } }), "retained_container_logs_do_not_cover_event");
});
test("invalid matching fields fail closed without disclosing raw logs", () => {
  for (const fields of [{ category: secret }, { tenantId: -1 }]) {
    const r = run({ containers: { current: container({ stdout: entry(event, fields) }) } }); assert.notEqual(r.status, 0); assert.equal(r.stdout, "");
  }
});
test("conflicting classifications fail closed", () => {
  const r = run({ containers: { current: container({ stdout: around + entry(event, { category: "tax_configuration" }) }) } }); assert.notEqual(r.status, 0); assert.equal(r.stdout, "");
});
test("a Docker read failure cannot be reported as missing evidence", () => {
  const r = run({ containers: { current: container({ logExit: 1, stderr: secret }) } }); assert.notEqual(r.status, 0); assert.equal(r.stdout, "");
});
test("oversized and malformed lines are bounded and a later valid record is still found", () => {
  const r = run({ containers: { current: container({ stdout: secret.repeat(4000) + "\n" + event + " null\n" + event + " {broken\n" + around }) } }); assert.equal(r.stdout, match);
});
test("invalid date or request ID is rejected before inspecting staging", () => {
  for (const args of [[requestId, sha, "2026-02-30T20:45:34Z"], ["$(echo private)", sha, event]]) {
    const r = run({}, args); assert.notEqual(r.status, 0); assert.equal(r.calls.length, 0);
  }
});
