import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Validates that `cwd` exists on disk and is a directory. */
export function resolveExistingDirectory(cwd: string): string | undefined {
  const resolved = path.resolve(cwd);
  try {
    const stat = statSync(resolved);
    return stat.isDirectory() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves the owning main Git repository root using `--git-common-dir` so that
 * both the main repository and any detached worktrees share a single `repoRoot`.
 */
export async function resolveMainRepoRoot(
  cwd: string,
): Promise<string | undefined> {
  const resolved = path.resolve(cwd);
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      {
        cwd: resolved,
        encoding: "utf8",
        timeout: 3000,
      },
    );
    const commonDir = stdout.trim();
    if (commonDir.length === 0) {
      return undefined;
    }
    if (path.basename(commonDir) === ".git") {
      return path.dirname(commonDir);
    }
    const top = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
      cwd: resolved,
      encoding: "utf8",
      timeout: 3000,
    });
    const topTrimmed = top.stdout.trim();
    return topTrimmed.length > 0 ? topTrimmed : undefined;
  } catch {
    return undefined;
  }
}
