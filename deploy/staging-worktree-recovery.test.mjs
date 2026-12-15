import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const run = (file, args, options) => execFileSync(file, args, { encoding: "utf8", ...options });

test("missing-but-registered worktree is recreated detached at the approved commit", () => {
  const root = mkdtempSync(join(tmpdir(), "myorder-staging-worktree-"));
  try {
    git(root, "init");
    git(root, "config", "user.email", "test@example.invalid");
    git(root, "config", "user.name", "test");
    writeFileSync(join(root, "release.txt"), "approved\n");
    git(root, "add", "release.txt");
    git(root, "commit", "-m", "approved");
    const sha = git(root, "rev-parse", "HEAD");
    const tree = git(root, "rev-parse", "HEAD^{tree}");
    const worktrees = join(root, "worktrees");
    const release = join(worktrees, `staging-release-${sha.slice(0, 12)}`);
    const quarantine = join(worktrees, "quarantine", "preserved");
    mkdirSync(worktrees, { recursive: true });
    git(root, "worktree", "add", "--detach", release, sha);
    mkdirSync(join(worktrees, "quarantine"), { recursive: true });
    renameSync(release, quarantine);
    assert.match(git(root, "worktree", "list", "--porcelain"), new RegExp(`worktree ${release}`));
    git(root, "worktree", "add", "--force", "--detach", release, sha);
    assert.equal(git(release, "rev-parse", "HEAD"), sha);
    assert.equal(git(release, "rev-parse", "HEAD^{tree}"), tree);
    assert.equal(git(release, "status", "--porcelain"), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("preflight guard quarantines a stale unregistered directory then creates the exact detached release worktree", () => {
  const root = mkdtempSync(join(tmpdir(), "myorder-staging-guard-"));
  try {
    const source = join(root, "source");
    const worktrees = join(root, "worktrees");
    const bin = join(root, "bin");
    const envFile = join(root, "staging.env");
    mkdirSync(join(source, "deploy"), { recursive: true });
    mkdirSync(bin, { recursive: true });
    git(root, "init", source);
    git(source, "config", "user.email", "test@example.invalid");
    git(source, "config", "user.name", "test");
    git(source, "remote", "add", "origin", "git@github.com:ldshawver/MyOrder.fun.git");
    writeFileSync(join(source, "deploy", "safe-compose.mjs"), [
      'const RELEASE_MODE_VALUE = "verified-release";',
      'if (process.argv[3] === "migrations") console.log(\'STAGING_MIGRATION_STATUS={"pending":[]}\');',
    ].join("\n"));
    git(source, "add", "deploy/safe-compose.mjs");
    git(source, "commit", "-m", "fixture");
    const sha = git(source, "rev-parse", "HEAD");
    const tree = git(source, "rev-parse", "HEAD^{tree}");
    const release = join(worktrees, `staging-release-${sha.slice(0, 12)}`);
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, "preserve.txt"), "stale but preserved\n");
    writeFileSync(envFile, "fixture=true\n", { mode: 0o600 });
    writeFileSync(join(bin, "git"), `#!/usr/bin/env bash\nfor arg in "$@"; do [ "$arg" = fetch ] && exit 0; done\nexec ${JSON.stringify(process.env.GIT ?? "/usr/bin/git")} "$@"\n`);
    chmodSync(join(bin, "git"), 0o700);
    const guard = readFileSync(new URL("./staging-release-remote.sh", import.meta.url), "utf8")
      .replace('WORKTREES_ROOT="/srv/myorder-staging/worktrees"', `WORKTREES_ROOT=${JSON.stringify(worktrees)}`);
    const guardPath = join(root, "staging-release-remote.sh");
    writeFileSync(guardPath, guard, { mode: 0o700 });
    const output = run("bash", [guardPath, "preflight", sha, tree, source, envFile], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    assert.match(output, new RegExp(`STAGING_WORKTREE_QUARANTINED=${sha.slice(0, 12)}`));
    assert.match(output, new RegExp(`STAGING_PREFLIGHT_OK=${sha}`));
    assert.equal(git(release, "rev-parse", "HEAD"), sha);
    assert.equal(git(release, "rev-parse", "HEAD^{tree}"), tree);
    assert.equal(git(release, "status", "--porcelain"), "");
    const quarantines = readdirSync(join(worktrees, "quarantine"));
    assert.equal(quarantines.length, 1);
    assert.equal(readFileSync(join(worktrees, "quarantine", quarantines[0], "preserve.txt"), "utf8"), "stale but preserved\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
