import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  inspectWorkspaceLiveState,
  parsePorcelainStatusZ,
  prepareWorkspace,
  reclaimOrphanWorktrees,
  reclaimWorktreeIfSafe,
} from "../../src/worktree/manager.ts";

function initGitRepo(rootDir: string): string {
  const repoDir = path.join(rootDir, "mono-repo");
  const pkgDir = path.join(repoDir, "packages", "sub");
  mkdirSync(pkgDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "wt@star.local"], {
    cwd: repoDir,
  });
  execFileSync("git", ["config", "user.name", "Worktree Test"], {
    cwd: repoDir,
  });
  writeFileSync(
    path.join(repoDir, ".gitignore"),
    "*.log\nignored_dir/\n",
    "utf8",
  );
  writeFileSync(path.join(repoDir, "README.md"), "# root\n", "utf8");
  writeFileSync(path.join(pkgDir, "entry.ts"), "export const x = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir });
  return repoDir;
}

void describe("External Git worktree manager", () => {
  void it("parses git status --porcelain=v1 --ignored=matching -z accurately across dirty variants and renames", () => {
    assert.deepStrictEqual(parsePorcelainStatusZ(""), {
      staged: false,
      unstaged: false,
      untrackedProtected: false,
      ignoredOnly: false,
    });
    assert.deepStrictEqual(parsePorcelainStatusZ("!! app.log\0!! dist/\0"), {
      staged: false,
      unstaged: false,
      untrackedProtected: false,
      ignoredOnly: true,
    });
    assert.deepStrictEqual(parsePorcelainStatusZ("?? keep.txt\0!! app.log\0"), {
      staged: false,
      unstaged: false,
      untrackedProtected: true,
      ignoredOnly: false,
    });
    assert.deepStrictEqual(
      parsePorcelainStatusZ("R  new name.txt\0old name.txt\0"),
      {
        staged: true,
        unstaged: false,
        untrackedProtected: false,
        ignoredOnly: false,
      },
    );
    assert.deepStrictEqual(parsePorcelainStatusZ(" M README.md\0"), {
      staged: false,
      unstaged: true,
      untrackedProtected: false,
      ignoredOnly: false,
    });
  });

  void it("creates detached worktree outside repo preserving monorepo relative cwd and rejects non-git directories", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "star-wt-unit-"));
    try {
      const nonGitDir = path.join(rootDir, "not-git");
      mkdirSync(nonGitDir, { recursive: true });
      const worktreesDir = path.join(rootDir, "worktrees");

      const nonGitOutcome = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: nonGitDir,
        sessionId: "ses_nongit",
        worktreesDir,
      });
      assert.equal(nonGitOutcome.ok, false);
      if (!nonGitOutcome.ok) {
        assert.equal(nonGitOutcome.code, "NOT_A_GIT_REPOSITORY");
      }

      const repoDir = initGitRepo(rootDir);
      // Place ignored & untracked files in main repo; detached worktree must NOT copy them.
      writeFileSync(path.join(repoDir, "secret.log"), "main-ignored\n", "utf8");
      writeFileSync(
        path.join(repoDir, "untracked.txt"),
        "main-untracked\n",
        "utf8",
      );

      const subCwd = path.join(repoDir, "packages", "sub");
      const created = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: subCwd,
        sessionId: "ses_mono_1",
        worktreesDir,
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;

      const ws = created.workspace;
      assert.equal(ws.mode, "worktree");
      assert.ok(ws.worktreePath !== undefined);
      assert.equal(ws.worktreePath.startsWith(worktreesDir), true);
      assert.equal(ws.worktreePath.startsWith(repoDir), false);
      assert.equal(ws.repoRoot, repoDir);
      assert.equal(ws.repoRelativeCwd, path.join("packages", "sub"));
      assert.equal(
        ws.effectiveCwd,
        path.join(ws.worktreePath, "packages", "sub"),
      );
      assert.ok(ws.baseCommit !== undefined && ws.baseCommit.length >= 7);
      assert.equal(ws.headCommit, ws.baseCommit);
      assert.equal(ws.worktreeRetained, true);
      assert.equal(existsSync(path.join(ws.worktreePath, "secret.log")), false);
      assert.equal(
        existsSync(path.join(ws.worktreePath, "untracked.txt")),
        false,
      );
      assert.equal(
        readFileSync(path.join(ws.effectiveCwd, "entry.ts"), "utf8"),
        "export const x = 1;\n",
      );

      // Cleanup worktree cleanly.
      const reclaimed = await reclaimWorktreeIfSafe({
        sessionId: "ses_mono_1",
        workspace: ws,
      });
      assert.equal(reclaimed.worktreeRetained, false);
      assert.equal(existsSync(ws.worktreePath), false);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  void it("protects staged, unstaged, unignored untracked, keepWorktree, and failed update-ref while deleting ignored-only worktrees", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "star-wt-protect-"));
    try {
      const repoDir = initGitRepo(rootDir);
      const worktreesDir = path.join(rootDir, "worktrees");

      // 1. Staged file protects worktree
      const sStaged = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_staged",
        worktreesDir,
      });
      assert.equal(sStaged.ok, true);
      if (!sStaged.ok) return;
      writeFileSync(
        path.join(sStaged.workspace.worktreePath!, "staged.txt"),
        "staged\n",
        "utf8",
      );
      execFileSync("git", ["add", "staged.txt"], {
        cwd: sStaged.workspace.worktreePath!,
      });
      const rStaged = await reclaimWorktreeIfSafe({
        sessionId: "ses_staged",
        workspace: sStaged.workspace,
      });
      assert.equal(rStaged.worktreeRetained, true);
      assert.equal(rStaged.dirty?.staged, true);
      assert.equal(existsSync(sStaged.workspace.worktreePath!), true);

      // 2. Unstaged tracked modification protects worktree
      const sUnstaged = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_unstaged",
        worktreesDir,
      });
      assert.equal(sUnstaged.ok, true);
      if (!sUnstaged.ok) return;
      writeFileSync(
        path.join(sUnstaged.workspace.worktreePath!, "README.md"),
        "modified\n",
        "utf8",
      );
      const rUnstaged = await reclaimWorktreeIfSafe({
        sessionId: "ses_unstaged",
        workspace: sUnstaged.workspace,
      });
      assert.equal(rUnstaged.worktreeRetained, true);
      assert.equal(rUnstaged.dirty?.unstaged, true);
      assert.equal(existsSync(sUnstaged.workspace.worktreePath!), true);

      // 3. Untracked non-ignored file protects worktree
      const sUntracked = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_untracked",
        worktreesDir,
      });
      assert.equal(sUntracked.ok, true);
      if (!sUntracked.ok) return;
      writeFileSync(
        path.join(sUntracked.workspace.worktreePath!, "note.txt"),
        "keep me\n",
        "utf8",
      );
      const rUntracked = await reclaimWorktreeIfSafe({
        sessionId: "ses_untracked",
        workspace: sUntracked.workspace,
      });
      assert.equal(rUntracked.worktreeRetained, true);
      assert.equal(rUntracked.dirty?.untrackedProtected, true);
      assert.equal(existsSync(sUntracked.workspace.worktreePath!), true);

      // 4. Ignored-only file is deleted unless keepWorktree=true
      const sIgnored = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_ignored",
        worktreesDir,
      });
      assert.equal(sIgnored.ok, true);
      if (!sIgnored.ok) return;
      writeFileSync(
        path.join(sIgnored.workspace.worktreePath!, "build.log"),
        "temp\n",
        "utf8",
      );
      const liveIgnored = await inspectWorkspaceLiveState(sIgnored.workspace);
      assert.equal(liveIgnored.dirty?.ignoredOnly, true);

      const rIgnoredKept = await reclaimWorktreeIfSafe({
        sessionId: "ses_ignored",
        workspace: sIgnored.workspace,
        forceKeepWorktree: true,
      });
      assert.equal(rIgnoredKept.worktreeRetained, true);
      assert.equal(existsSync(sIgnored.workspace.worktreePath!), true);

      const rIgnoredRemoved = await reclaimWorktreeIfSafe({
        sessionId: "ses_ignored",
        workspace: sIgnored.workspace,
      });
      assert.equal(rIgnoredRemoved.worktreeRetained, false);
      assert.equal(existsSync(sIgnored.workspace.worktreePath!), false);

      // 5. Commit on detached HEAD: update-ref failure retains worktree; success preserves ref and allows extract after removal.
      const sCommit = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_commit",
        worktreesDir,
      });
      assert.equal(sCommit.ok, true);
      if (!sCommit.ok) return;
      writeFileSync(
        path.join(sCommit.workspace.worktreePath!, "result.txt"),
        "committed-payload\n",
        "utf8",
      );
      execFileSync("git", ["add", "result.txt"], {
        cwd: sCommit.workspace.worktreePath!,
      });
      execFileSync("git", ["commit", "-q", "-m", "agent commit"], {
        cwd: sCommit.workspace.worktreePath!,
      });

      // Block `refs/star/sessions` by creating a file at `.git/refs/star/sessions` so update-ref fails!
      const refBlockDir = path.join(repoDir, ".git", "refs", "star");
      mkdirSync(refBlockDir, { recursive: true });
      const sessionsRefFile = path.join(refBlockDir, "sessions");
      writeFileSync(sessionsRefFile, "blocker\n", "utf8");
      chmodSync(sessionsRefFile, 0o444);

      const rBlocked = await reclaimWorktreeIfSafe({
        sessionId: "ses_commit",
        workspace: sCommit.workspace,
      });
      assert.equal(rBlocked.worktreeRetained, true);
      assert.equal(rBlocked.preservedGitRef, undefined);
      assert.equal(existsSync(sCommit.workspace.worktreePath!), true);

      // Unblock ref creation and reclaim again
      chmodSync(sessionsRefFile, 0o644);
      rmSync(sessionsRefFile, { force: true });

      const rPreserved = await reclaimWorktreeIfSafe({
        sessionId: "ses_commit",
        workspace: sCommit.workspace,
      });
      assert.equal(rPreserved.worktreeRetained, false);
      assert.equal(rPreserved.preservedGitRef, "refs/star/sessions/ses_commit");
      assert.equal(existsSync(sCommit.workspace.worktreePath!), false);

      const extracted = execFileSync(
        "git",
        ["show", `${rPreserved.preservedGitRef}:result.txt`],
        { cwd: repoDir, encoding: "utf8" },
      );
      assert.equal(extracted, "committed-payload\n");
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  void it("reclaims clean orphan worktrees with preserved Git refs, keeps dirty orphans, and respects live isTrackedSession re-checks", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "star-wt-orphan-"));
    try {
      const repoDir = initGitRepo(rootDir);
      const worktreesDir = path.join(rootDir, "worktrees");

      // 1. Clean orphan worktree with an unbranched commit ahead of main.
      const cleanOrphan = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_orphan_clean",
        worktreesDir,
      });
      assert.equal(cleanOrphan.ok, true);
      if (!cleanOrphan.ok) return;
      const cleanPath = cleanOrphan.workspace.worktreePath!;
      writeFileSync(path.join(cleanPath, "orphan-out.txt"), "saved\n", "utf8");
      execFileSync("git", ["add", "orphan-out.txt"], { cwd: cleanPath });
      execFileSync("git", ["commit", "-q", "-m", "orphan commit"], {
        cwd: cleanPath,
      });

      // 2. Dirty orphan worktree -> must be retained.
      const dirtyOrphan = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_orphan_dirty",
        worktreesDir,
      });
      assert.equal(dirtyOrphan.ok, true);
      if (!dirtyOrphan.ok) return;
      const dirtyPath = dirtyOrphan.workspace.worktreePath!;
      writeFileSync(path.join(dirtyPath, "uncommitted.txt"), "keep\n", "utf8");

      // 3. Raced newly created worktree whose live tracking flips to true mid-scan.
      const racedSession = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_orphan_raced",
        worktreesDir,
      });
      assert.equal(racedSession.ok, true);
      if (!racedSession.ok) return;
      const racedPath = racedSession.workspace.worktreePath!;

      let racedChecks = 0;
      const sweep = await reclaimOrphanWorktrees({
        worktreesDir,
        isTrackedSession: (sessionId) => {
          if (sessionId === "ses_orphan_raced") {
            racedChecks += 1;
            return racedChecks >= 2;
          }
          return false;
        },
      });

      assert.equal(sweep.removedPaths.includes(cleanPath), true);
      assert.equal(existsSync(cleanPath), false);
      assert.equal(
        sweep.preservedGitRefs.includes("refs/star/sessions/ses_orphan_clean"),
        true,
      );
      assert.equal(
        execFileSync(
          "git",
          ["show", "refs/star/sessions/ses_orphan_clean:orphan-out.txt"],
          { cwd: repoDir, encoding: "utf8" },
        ),
        "saved\n",
      );

      assert.equal(sweep.retainedPaths.includes(dirtyPath), true);
      assert.equal(existsSync(dirtyPath), true);

      assert.equal(sweep.removedPaths.includes(racedPath), false);
      assert.equal(existsSync(racedPath), true);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
