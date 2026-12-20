import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  canonicalizePath,
  findManagedWorktreeRoot,
} from "../../src/shared/paths.ts";
import {
  ensureWorktreesDirOwnership,
  inspectWorktreeLiveGit,
  inspectWorktreesDirOwnership,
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
      assert.equal("headCommit" in ws, false);
      assert.equal("dirty" in ws, false);
      assert.equal(ws.reclamation, undefined);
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

      const defaultBranchRef = execFileSync("git", ["symbolic-ref", "HEAD"], {
        cwd: repoDir,
        encoding: "utf8",
      }).trim();

      // Cleanup worktree cleanly: commit is already protected by the default local branch.
      const reclaimed = await reclaimWorktreeIfSafe({
        sessionId: "ses_mono_1",
        workspace: ws,
      });
      assert.equal(reclaimed.worktreeRetained, false);
      assert.equal(reclaimed.removed, true);
      assert.equal(reclaimed.reclamation?.commitHash, ws.baseCommit);
      assert.equal(reclaimed.reclamation?.preservedGitRef, defaultBranchRef);
      assert.ok(
        reclaimed.reclamation !== undefined &&
          Date.parse(reclaimed.reclamation.reclaimedAt) > 0,
      );
      assert.equal(existsSync(ws.worktreePath), false);
      assert.throws(() =>
        execFileSync(
          "git",
          ["rev-parse", "--verify", "refs/star/sessions/ses_mono_1"],
          { cwd: repoDir, stdio: "ignore" },
        ),
      );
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
      assert.equal(rStaged.retentionReason, "dirty_workspace");
      assert.equal(rStaged.retentionDetail?.includes("git -C"), true);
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
      assert.equal(rUnstaged.retentionReason, "dirty_workspace");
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
      assert.equal(rUntracked.retentionReason, "dirty_workspace");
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
      const liveIgnored = await inspectWorktreeLiveGit(
        sIgnored.workspace.worktreePath!,
        sIgnored.workspace.repoRoot,
      );
      assert.equal(liveIgnored.ok, true);
      if (liveIgnored.ok) {
        assert.equal(liveIgnored.dirty.ignoredOnly, true);
      }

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
      assert.equal(rIgnoredRemoved.removed, true);
      assert.ok(rIgnoredRemoved.reclamation !== undefined);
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
      const detachedCommitSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: sCommit.workspace.worktreePath!,
        encoding: "utf8",
      }).trim();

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
      assert.equal(rBlocked.removed, false);
      assert.equal(rBlocked.reclamation, undefined);
      assert.equal(rBlocked.retentionReason, "ref_preservation_failed");
      assert.ok(
        rBlocked.retentionDetail?.includes(sCommit.workspace.worktreePath!),
      );
      assert.equal(existsSync(sCommit.workspace.worktreePath!), true);

      // Corrupted `.git` pointer in clean worktree must trigger git_inspection_failed (not deletion!)
      const sCorruptGit = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_corrupt_git",
        worktreesDir,
      });
      assert.equal(sCorruptGit.ok, true);
      if (!sCorruptGit.ok) return;
      const corruptWtPath = sCorruptGit.workspace.worktreePath!;
      writeFileSync(
        path.join(corruptWtPath, "saved.txt"),
        "keep-on-corrupt-git\n",
        "utf8",
      );
      writeFileSync(
        path.join(corruptWtPath, ".git"),
        "gitdir: /nonexistent/invalid/gitdir\n",
        "utf8",
      );
      const liveCorrupt = await inspectWorktreeLiveGit(
        corruptWtPath,
        sCorruptGit.workspace.repoRoot,
      );
      assert.equal(liveCorrupt.ok, false);
      const rCorrupt = await reclaimWorktreeIfSafe({
        sessionId: "ses_corrupt_git",
        workspace: sCorruptGit.workspace,
      });
      assert.equal(rCorrupt.worktreeRetained, true);
      assert.equal(rCorrupt.retentionReason, "git_inspection_failed");
      assert.ok(rCorrupt.retentionDetail?.includes(corruptWtPath));
      assert.ok(rCorrupt.retentionDetail?.includes("git -C"));
      assert.equal(
        readFileSync(path.join(corruptWtPath, "saved.txt"), "utf8"),
        "keep-on-corrupt-git\n",
      );

      // Unblock ref creation and reclaim again
      chmodSync(sessionsRefFile, 0o644);
      rmSync(sessionsRefFile, { force: true });

      const rPreserved = await reclaimWorktreeIfSafe({
        sessionId: "ses_commit",
        workspace: sCommit.workspace,
      });
      assert.equal(rPreserved.worktreeRetained, false);
      assert.equal(rPreserved.removed, true);
      assert.equal(
        rPreserved.reclamation?.preservedGitRef,
        "refs/star/sessions/ses_commit",
      );
      assert.equal(rPreserved.reclamation?.commitHash, detachedCommitSha);
      assert.equal(existsSync(sCommit.workspace.worktreePath!), false);

      const extracted = execFileSync(
        "git",
        ["show", `${rPreserved.reclamation.preservedGitRef}:result.txt`],
        { cwd: repoDir, encoding: "utf8" },
      );
      assert.equal(extracted, "committed-payload\n");

      // 6. Branch-protected new commit records the protecting branch without creating refs/star/sessions/<id>.
      const sBranched = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_branched",
        worktreesDir,
      });
      assert.equal(sBranched.ok, true);
      if (!sBranched.ok) return;
      writeFileSync(
        path.join(sBranched.workspace.worktreePath!, "branch-work.txt"),
        "on-feature-branch\n",
        "utf8",
      );
      execFileSync("git", ["add", "branch-work.txt"], {
        cwd: sBranched.workspace.worktreePath!,
      });
      execFileSync("git", ["commit", "-q", "-m", "branch work"], {
        cwd: sBranched.workspace.worktreePath!,
      });
      const branchedSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: sBranched.workspace.worktreePath!,
        encoding: "utf8",
      }).trim();
      execFileSync("git", ["branch", "feature/protected", branchedSha], {
        cwd: repoDir,
      });
      const rBranched = await reclaimWorktreeIfSafe({
        sessionId: "ses_branched",
        workspace: sBranched.workspace,
      });
      assert.equal(rBranched.worktreeRetained, false);
      assert.equal(rBranched.removed, true);
      assert.equal(rBranched.reclamation?.commitHash, branchedSha);
      assert.equal(
        rBranched.reclamation?.preservedGitRef,
        "refs/heads/feature/protected",
      );
      assert.throws(() =>
        execFileSync(
          "git",
          ["rev-parse", "--verify", "refs/star/sessions/ses_branched"],
          { cwd: repoDir, stdio: "ignore" },
        ),
      );

      // 7. Unchanged baseCommit whose original branch later moved away still gets protected via refs/star/sessions/<id>.
      const sMovedAway = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_moved_branch",
        worktreesDir,
      });
      assert.equal(sMovedAway.ok, true);
      if (!sMovedAway.ok) return;
      const orphanBaseSha = sMovedAway.workspace.baseCommit!;
      const movedBranch = "moved-away";
      execFileSync("git", ["checkout", "-q", "-b", movedBranch], {
        cwd: repoDir,
      });
      writeFileSync(
        path.join(repoDir, "orphan-anchor.txt"),
        "anchor\n",
        "utf8",
      );
      execFileSync("git", ["add", "orphan-anchor.txt"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "anchor commit"], {
        cwd: repoDir,
      });
      const movedHead = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repoDir,
        encoding: "utf8",
      }).trim();
      const sDetachedBase = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_detached_moved",
        worktreesDir,
      });
      assert.equal(sDetachedBase.ok, true);
      if (!sDetachedBase.ok) return;
      assert.equal(sDetachedBase.workspace.baseCommit, movedHead);
      // Move movedBranch back to orphanBaseSha so movedHead is no longer reachable from any refs/heads/*.
      execFileSync("git", ["reset", "--hard", "-q", orphanBaseSha], {
        cwd: repoDir,
      });
      const rMovedAway = await reclaimWorktreeIfSafe({
        sessionId: "ses_detached_moved",
        workspace: sDetachedBase.workspace,
      });
      assert.equal(rMovedAway.worktreeRetained, false);
      assert.equal(rMovedAway.removed, true);
      assert.equal(rMovedAway.reclamation?.commitHash, movedHead);
      assert.equal(
        rMovedAway.reclamation?.preservedGitRef,
        "refs/star/sessions/ses_detached_moved",
      );
      assert.equal(
        execFileSync(
          "git",
          ["show", "refs/star/sessions/ses_detached_moved:orphan-anchor.txt"],
          { cwd: repoDir, encoding: "utf8" },
        ),
        "anchor\n",
      );
      // Cleanup sMovedAway as well.
      const rMovedOrig = await reclaimWorktreeIfSafe({
        sessionId: "ses_moved_branch",
        workspace: sMovedAway.workspace,
      });
      assert.equal(rMovedOrig.removed, true);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  void it("runs live Git and directory checks for explicit keep without blocking on dirty files", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "star-wt-keep-live-"));
    try {
      const repoDir = initGitRepo(rootDir);
      const worktreesDir = path.join(rootDir, "worktrees");

      // Dirty worktree with explicit keep still succeeds as explicit_keep.
      const sDirtyKeep = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_dirty_keep",
        worktreesDir,
      });
      assert.equal(sDirtyKeep.ok, true);
      if (!sDirtyKeep.ok) return;
      const dirtyWtPath = sDirtyKeep.workspace.worktreePath!;
      writeFileSync(path.join(dirtyWtPath, "dirty.txt"), "unsaved\n", "utf8");
      const rDirtyKeep = await reclaimWorktreeIfSafe({
        sessionId: "ses_dirty_keep",
        workspace: sDirtyKeep.workspace,
        forceKeepWorktree: true,
      });
      assert.equal(rDirtyKeep.worktreeRetained, true);
      assert.equal(rDirtyKeep.removed, false);
      assert.equal(rDirtyKeep.retentionReason, "explicit_keep");
      assert.equal(rDirtyKeep.reclamation, undefined);

      // Corrupted .git with explicit keep must fail inspection as git_inspection_failed.
      const sCorruptKeep = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_corrupt_keep",
        worktreesDir,
      });
      assert.equal(sCorruptKeep.ok, true);
      if (!sCorruptKeep.ok) return;
      const corruptWtPath = sCorruptKeep.workspace.worktreePath!;
      writeFileSync(
        path.join(corruptWtPath, ".git"),
        "gitdir: /nonexistent/invalid/gitdir\n",
        "utf8",
      );
      const rCorruptKeep = await reclaimWorktreeIfSafe({
        sessionId: "ses_corrupt_keep",
        workspace: sCorruptKeep.workspace,
        forceKeepWorktree: true,
      });
      assert.equal(rCorruptKeep.worktreeRetained, true);
      assert.equal(rCorruptKeep.removed, false);
      assert.equal(rCorruptKeep.retentionReason, "git_inspection_failed");
      assert.equal(rCorruptKeep.reclamation, undefined);

      // Missing directory before explicit keep verification must NOT masquerade as reclaimed.
      const sMissingKeep = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_missing_keep",
        worktreesDir,
      });
      assert.equal(sMissingKeep.ok, true);
      if (!sMissingKeep.ok) return;
      rmSync(sMissingKeep.workspace.worktreePath!, {
        recursive: true,
        force: true,
      });
      const rMissingKeep = await reclaimWorktreeIfSafe({
        sessionId: "ses_missing_keep",
        workspace: sMissingKeep.workspace,
        forceKeepWorktree: true,
      });
      assert.equal(rMissingKeep.worktreeRetained, true);
      assert.equal(rMissingKeep.removed, false);
      assert.equal(rMissingKeep.retentionReason, "git_inspection_failed");
      assert.equal(rMissingKeep.reclamation, undefined);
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
      const orphanReclaimed = sweep.reclaimedWorktrees.find(
        (entry) => entry.sessionId === "ses_orphan_clean",
      );
      assert.equal(orphanReclaimed?.worktreePath, cleanPath);
      assert.equal(
        orphanReclaimed?.preservedGitRef,
        "refs/star/sessions/ses_orphan_clean",
      );
      assert.ok(
        orphanReclaimed !== undefined &&
          orphanReclaimed.commitHash.length >= 7 &&
          Date.parse(orphanReclaimed.reclaimedAt) > 0,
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

  void it("enforces schemaVersion 2 worktreesDir ownership markers, resolves symlink aliases, and refuses corrupt/foreign/legacy dirs", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "star-wt-owner-"));
    try {
      const repoDir = initGitRepo(rootDir);
      const stateA = path.join(rootDir, "state-a");
      const stateAAlias = path.join(rootDir, "state-a-alias");
      const stateB = path.join(rootDir, "state-b");
      const worktreesReal = path.join(rootDir, "worktrees-real");
      const worktreesAlias = path.join(rootDir, "worktrees-alias");
      mkdirSync(stateA, { recursive: true });
      mkdirSync(stateB, { recursive: true });
      mkdirSync(worktreesReal, { recursive: true });
      symlinkSync(stateA, stateAAlias);
      symlinkSync(worktreesReal, worktreesAlias);

      // Node A claims empty directory.
      const prepA = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_owner_a",
        worktreesDir: worktreesReal,
        ownership: { stateDir: stateA, nodeId: "node-a" },
      });
      assert.equal(prepA.ok, true);
      if (!prepA.ok) return;

      // Node A via symlink aliases for both stateDir and worktreesDir succeeds.
      const aliasOwned = ensureWorktreesDirOwnership({
        worktreesDir: worktreesAlias,
        ownership: { stateDir: stateAAlias, nodeId: "node-a" },
      });
      assert.equal(aliasOwned.ok, true);

      // Node B via direct path and symlink alias is rejected and never sweeps Node A's worktree.
      const prepB = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_owner_b",
        worktreesDir: worktreesAlias,
        ownership: { stateDir: stateB, nodeId: "node-b" },
      });
      assert.equal(prepB.ok, false);
      if (!prepB.ok) {
        assert.equal(prepB.code, "WORKTREES_DIR_OWNED_BY_OTHER_NODE");
      }

      const sweepB = await reclaimOrphanWorktrees({
        worktreesDir: worktreesAlias,
        ownership: { stateDir: stateB, nodeId: "node-b" },
        isTrackedSession: () => false,
      });
      assert.deepStrictEqual(sweepB.removedPaths, []);
      assert.equal(existsSync(prepA.workspace.worktreePath!), true);

      // Non-empty directory without a v2 marker is never auto-adopted (even if known in a DB callback).
      const legacyWtDir = path.join(rootDir, "legacy-worktrees");
      const legacyPrep = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_legacy_1",
        worktreesDir: legacyWtDir,
      });
      assert.equal(legacyPrep.ok, true);
      if (!legacyPrep.ok) return;
      const legacyPath = legacyPrep.workspace.worktreePath!;

      const rejectedLegacy = ensureWorktreesDirOwnership({
        worktreesDir: legacyWtDir,
        ownership: {
          stateDir: stateB,
          nodeId: "node-b",
          isKnownSessionWorktreePath: () => false,
        },
      });
      assert.equal(rejectedLegacy.ok, false);
      assert.equal(existsSync(legacyPath), true);

      const refusedAdoption = ensureWorktreesDirOwnership({
        worktreesDir: legacyWtDir,
        ownership: {
          stateDir: stateA,
          nodeId: "node-a",
          isKnownSessionWorktreePath: (candidate) =>
            candidate === path.resolve(legacyPath),
        },
      });
      assert.equal(refusedAdoption.ok, false);
      if (!refusedAdoption.ok) {
        assert.equal(refusedAdoption.code, "WORKTREES_DIR_OWNED_BY_OTHER_NODE");
      }
      assert.equal(
        existsSync(path.join(legacyWtDir, ".star-worktree-owner.json")),
        false,
      );
      assert.equal(existsSync(legacyPath), true);

      // Legacy v1 owner marker is rejected with LEGACY_STATE_DIR_UNSUPPORTED and left untouched.
      const v1MarkerBody = JSON.stringify({
        schemaVersion: 1,
        stateDirRealpathHash: "0".repeat(32),
        stateDirRealpath: stateA,
        nodeId: "node-a",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      writeFileSync(
        path.join(legacyWtDir, ".star-worktree-owner.json"),
        v1MarkerBody,
        "utf8",
      );
      const legacyMarkerCheck = inspectWorktreesDirOwnership({
        worktreesDir: legacyWtDir,
        ownership: { stateDir: stateA, nodeId: "node-a" },
      });
      assert.equal(legacyMarkerCheck.status, "conflict");
      if (legacyMarkerCheck.status === "conflict") {
        assert.equal(legacyMarkerCheck.code, "LEGACY_STATE_DIR_UNSUPPORTED");
      }
      assert.equal(
        readFileSync(
          path.join(legacyWtDir, ".star-worktree-owner.json"),
          "utf8",
        ),
        v1MarkerBody,
      );
      assert.equal(existsSync(legacyPath), true);

      const legacyReclaim = await reclaimWorktreeIfSafe({
        sessionId: "ses_legacy_1",
        workspace: legacyPrep.workspace,
        worktreesDir: legacyWtDir,
        ownership: { stateDir: stateA, nodeId: "node-a" },
      });
      assert.equal(legacyReclaim.removed, false);
      assert.equal(legacyReclaim.worktreeRetained, true);
      assert.equal(existsSync(legacyPath), true);

      const legacyOrphanSweep = await reclaimOrphanWorktrees({
        worktreesDir: legacyWtDir,
        ownership: { stateDir: stateA, nodeId: "node-a" },
        isTrackedSession: () => false,
      });
      assert.deepStrictEqual(legacyOrphanSweep.removedPaths, []);
      assert.equal(existsSync(legacyPath), true);

      // Corrupt marker is rejected without overwriting or deleting existing worktrees.
      writeFileSync(
        path.join(legacyWtDir, ".star-worktree-owner.json"),
        "{not-json",
        "utf8",
      );
      const corruptCheck = inspectWorktreesDirOwnership({
        worktreesDir: legacyWtDir,
        ownership: { stateDir: stateA, nodeId: "node-a" },
      });
      assert.equal(corruptCheck.status, "conflict");
      if (corruptCheck.status === "conflict") {
        assert.equal(corruptCheck.code, "WORKTREES_DIR_OWNED_BY_OTHER_NODE");
      }
      assert.equal(existsSync(legacyPath), true);

      // findManagedWorktreeRoot resolves root, subdirs, and symlink aliases, and ignores buckets or external dirs.
      const subDir = path.join(prepA.workspace.worktreePath!, "nested", "pkg");
      mkdirSync(subDir, { recursive: true });
      const aliasWtA = path.join(rootDir, "alias-wt-a");
      symlinkSync(prepA.workspace.worktreePath!, aliasWtA);
      const expectedRootA = path.resolve(prepA.workspace.worktreePath!);

      assert.equal(
        findManagedWorktreeRoot(prepA.workspace.worktreePath!, worktreesReal),
        expectedRootA,
      );
      assert.equal(
        findManagedWorktreeRoot(subDir, worktreesAlias),
        expectedRootA,
      );
      assert.equal(
        findManagedWorktreeRoot(aliasWtA, worktreesAlias),
        expectedRootA,
      );
      assert.equal(
        findManagedWorktreeRoot(
          path.dirname(prepA.workspace.worktreePath!),
          worktreesReal,
        ),
        undefined,
      );
      assert.equal(findManagedWorktreeRoot(repoDir, worktreesReal), undefined);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  void it("resolves dangling symlinks in canonicalizePath and returns structured rejections for symlink loops or uncreatable paths", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "star-wt-dangling-"));
    try {
      const repoDir = initGitRepo(rootDir);
      const stateA = path.join(rootDir, "state-a");
      const stateB = path.join(rootDir, "state-b");
      mkdirSync(stateA, { recursive: true });
      mkdirSync(stateB, { recursive: true });

      const uncreatedTarget = path.join(rootDir, "uncreated-target-wt");
      const aliasOne = path.join(rootDir, "wt-alias-1");
      const aliasTwo = path.join(rootDir, "wt-alias-2");
      const nestedDir = path.join(rootDir, "nested");
      mkdirSync(nestedDir, { recursive: true });
      const relativeAlias = path.join(nestedDir, "rel-alias");
      symlinkSync(uncreatedTarget, aliasOne);
      symlinkSync("./uncreated-target-wt", aliasTwo);
      symlinkSync("../uncreated-target-wt", relativeAlias);

      const expectedTarget = canonicalizePath(uncreatedTarget);
      assert.equal(canonicalizePath(aliasOne), expectedTarget);
      assert.equal(canonicalizePath(aliasTwo), expectedTarget);
      assert.equal(canonicalizePath(relativeAlias), expectedTarget);
      assert.equal(
        canonicalizePath(path.join(aliasOne, "bucket", "ses_1")),
        path.join(expectedTarget, "bucket", "ses_1"),
      );

      // Multi-hop symlink chain to uncreated target also resolves cleanly.
      const hopOne = path.join(rootDir, "hop-1");
      symlinkSync(relativeAlias, hopOne);
      assert.equal(canonicalizePath(hopOne), expectedTarget);

      // Claim via dangling symlink creates target dir and blocks second node using another alias.
      const prepA = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repoDir,
        sessionId: "ses_dangling_a",
        worktreesDir: aliasOne,
        ownership: { stateDir: stateA, nodeId: "node-a" },
      });
      assert.equal(prepA.ok, true);
      assert.equal(existsSync(uncreatedTarget), true);
      assert.equal(
        existsSync(path.join(uncreatedTarget, ".star-worktree-owner.json")),
        true,
      );
      const writtenMarker = JSON.parse(
        readFileSync(
          path.join(uncreatedTarget, ".star-worktree-owner.json"),
          "utf8",
        ),
      ) as { schemaVersion?: unknown };
      assert.equal(writtenMarker.schemaVersion, 3);

      const rejectedB = ensureWorktreesDirOwnership({
        worktreesDir: aliasTwo,
        ownership: { stateDir: stateB, nodeId: "node-b" },
      });
      assert.equal(rejectedB.ok, false);
      if (!rejectedB.ok) {
        assert.equal(rejectedB.code, "WORKTREES_DIR_OWNED_BY_OTHER_NODE");
      }

      // Symlink loop does not hang or throw; ownership check returns structured conflict.
      const loopA = path.join(rootDir, "loop-a");
      const loopB = path.join(rootDir, "loop-b");
      symlinkSync(loopB, loopA);
      symlinkSync(loopA, loopB);
      assert.equal(typeof canonicalizePath(loopA), "string");

      for (const badWorktreesDir of [
        loopA,
        path.join(loopA, "nested"),
        (() => {
          const regularFile = path.join(rootDir, "regular-file");
          writeFileSync(regularFile, "not-a-dir\n", "utf8");
          return path.join(regularFile, "wt");
        })(),
      ]) {
        const inspected = inspectWorktreesDirOwnership({
          worktreesDir: badWorktreesDir,
          ownership: { stateDir: stateA, nodeId: "node-a" },
        });
        assert.equal(inspected.status, "conflict");

        const ensured = ensureWorktreesDirOwnership({
          worktreesDir: badWorktreesDir,
          ownership: { stateDir: stateA, nodeId: "node-a" },
        });
        assert.equal(ensured.ok, false);
        if (!ensured.ok) {
          assert.equal(ensured.code, "WORKTREES_DIR_OWNED_BY_OTHER_NODE");
        }
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
