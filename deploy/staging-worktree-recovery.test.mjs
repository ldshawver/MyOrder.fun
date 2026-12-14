import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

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
