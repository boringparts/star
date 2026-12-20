import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  ftruncateSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  normalizeTicketRelativeDir,
  normalizeTicketRelativeFilePath,
  ticketGraphObservationFactPayloadSchema,
  type ArchivedTicketFileState,
  type ArchivedTicketGap,
  type ArchivedTicketItem,
  type ArchivedTicketObservationCompleteness,
  type ArchiveNotice,
  type TicketArchiveStatus,
  type TicketGraphObservationFactPayload,
} from "@star/protocol";

import { normalizeHubUrl, stripParentAgentPollution } from "../shared/env.ts";
import {
  ensureNodeIdentityAnchor,
  ensurePersistedNodeId,
  generateDefaultNodeId,
  readNodeConfig,
  readNodeIdentityAnchor,
  validateNodeNameEnv,
} from "../shared/node-config.ts";
import { probeOwnerSocket } from "../shared/owner-probe.ts";
import { ensureCanonicalDirectory, resolveStarPaths } from "../shared/paths.ts";
import { assertSupportedStateDirGeneration } from "../shared/state-generation.ts";
import type { PendingArchiveObservationHook } from "./history-store.ts";

function sha256BytesHex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha256StringHex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function toReplicaRelativePosixPath(
  copyRoot: string,
  targetPath: string | undefined,
): string | undefined {
  if (targetPath === undefined || targetPath.length === 0) {
    return undefined;
  }
  const rel = path.relative(copyRoot, targetPath);
  if (
    rel.length === 0 ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return undefined;
  }
  const posix = rel.split(path.sep).join("/");
  return normalizeTicketRelativeFilePath(posix);
}

function toReplicaRelativeGapPath(
  copyRoot: string,
  targetPath: string | undefined,
): string | undefined {
  if (targetPath === undefined || targetPath.length === 0) {
    return undefined;
  }
  const rel = path.relative(copyRoot, targetPath);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return undefined;
  }
  const posix = rel.length === 0 ? "." : rel.split(path.sep).join("/");
  return (
    normalizeTicketRelativeFilePath(posix) ?? normalizeTicketRelativeDir(posix)
  );
}

function toReplicaConfigPath(copyRoot: string, configPath: string): string {
  const rel = path.relative(copyRoot, configPath);
  if (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  ) {
    return rel.split(path.sep).join("/");
  }
  return configPath;
}

function mapArchivedFileState(
  state: PendingArchiveObservationHook["items"][number]["fileState"],
): ArchivedTicketFileState {
  return state === "unchanged" ? "observed" : state;
}

function resolveDaemonSpawnArgs(): readonly string[] {
  const currentFile = fileURLToPath(import.meta.url);
  if (currentFile.endsWith(".ts")) {
    const srcEntry = fileURLToPath(
      new URL("../daemon/entry.ts", import.meta.url),
    );
    return [
      "--disable-warning=ExperimentalWarning",
      "--conditions=source",
      srcEntry,
    ];
  }
  const distEntry = fileURLToPath(
    new URL("../daemon/entry.js", import.meta.url),
  );
  return ["--disable-warning=ExperimentalWarning", distEntry];
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const rec = error as { readonly code?: unknown; readonly cause?: unknown };
  if (typeof rec.code === "string") {
    return rec.code;
  }
  if (typeof rec.cause === "object" && rec.cause !== null) {
    const nested = (rec.cause as { readonly code?: unknown }).code;
    if (typeof nested === "string") {
      return nested;
    }
  }
  return undefined;
}

async function sendDaemonOutboxWake(ipcEndpoint: string): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (woke: boolean) => {
      if (!settled) {
        settled = true;
        resolve(woke);
      }
    };

    const req = http.request(
      {
        socketPath: ipcEndpoint,
        method: "POST",
        path: "/v1/outbox/wake",
        headers: {
          host: "star.local",
          "content-length": "0",
        },
      },
      (res) => {
        res.resume();
        clearTimeout(timer);
        finish(res.statusCode !== undefined && res.statusCode < 500);
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish(true);
    }, 300);
    timer.unref?.();

    req.once("error", (error) => {
      clearTimeout(timer);
      const code = getErrnoCode(error);
      if (code === "ENOENT" || code === "ECONNREFUSED") {
        finish(false);
        return;
      }
      // Socket exists but errored transiently; do not spawn a duplicate daemon.
      finish(true);
    });

    req.end();
  });
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return getErrnoCode(error) === "EPERM";
  }
}

function readSpawnLockInfo(
  lockPath: string,
): { readonly pid: number; readonly createdAtMs?: number } | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(lockPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) {
      return undefined;
    }
    const rec = parsed as {
      readonly pid?: unknown;
      readonly createdAt?: unknown;
    };
    if (
      typeof rec.pid !== "number" ||
      !Number.isInteger(rec.pid) ||
      rec.pid <= 0
    ) {
      return undefined;
    }
    const createdAtMs =
      typeof rec.createdAt === "string"
        ? Date.parse(rec.createdAt)
        : Number.NaN;
    return {
      pid: rec.pid,
      ...(Number.isFinite(createdAtMs) ? { createdAtMs } : {}),
    };
  } catch {
    return undefined;
  }
}

async function wakeOrSpawnDaemonForOutbox(
  stateDirRealpath: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  try {
    const effectiveEnv: Record<string, string | undefined> = {
      ...stripParentAgentPollution(env),
      STAR_STATE_DIR: stateDirRealpath,
    };
    const paths = resolveStarPaths(
      effectiveEnv,
      effectiveEnv.HOME ?? homedir(),
    );
    const woke = await sendDaemonOutboxWake(paths.ipcEndpoint);
    if (woke) {
      return;
    }
    const ownerProbe = await probeOwnerSocket(paths.ownerSocketPath, 200);
    if (ownerProbe.alive) {
      return;
    }

    // Coordinate concurrent ticket writes via the standard daemon startup lock
    // so back-to-back writes do not spawn duplicate daemons before the first
    // child binds its owner socket.
    let lockFd: number | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        lockFd = openSync(paths.lockPath, "wx", 0o600);
        break;
      } catch (error) {
        if (getErrnoCode(error) !== "EEXIST") {
          throw error;
        }
        const holder = readSpawnLockInfo(paths.lockPath);
        const isStaleAge =
          holder?.createdAtMs !== undefined &&
          Date.now() - holder.createdAtMs > 30_000;
        if (holder !== undefined && isProcessAlive(holder.pid) && !isStaleAge) {
          return;
        }
        if (holder === undefined) {
          return;
        }
        rmSync(paths.lockPath, { force: true });
      }
    }
    if (lockFd === undefined) {
      return;
    }

    let spawnedChildPid: number | undefined;
    try {
      const nowIso = new Date().toISOString();
      const args = resolveDaemonSpawnArgs();
      writeSync(
        lockFd,
        JSON.stringify({ pid: process.pid, createdAt: nowIso }),
      );
      const child = spawn(process.execPath, [...args], {
        detached: true,
        stdio: "ignore",
        env: effectiveEnv,
      });
      spawnedChildPid = child.pid;
      if (spawnedChildPid !== undefined) {
        ftruncateSync(lockFd, 0);
        writeSync(
          lockFd,
          JSON.stringify({ pid: spawnedChildPid, createdAt: nowIso }),
          0,
          "utf8",
        );
      }
      child.unref();
    } finally {
      closeSync(lockFd);
      if (spawnedChildPid === undefined) {
        rmSync(paths.lockPath, { force: true });
      }
    }
  } catch {
    // Outbox rows are already durably committed in star.sqlite; a subsequent
    // wake or daemon start will flush them without failing local ticket writes.
  }
}

const TICKET_WRITE_OPERATIONS = new Set<
  PendingArchiveObservationHook["operation"]
>(["create", "batch", "status", "deps"]);

function resolveHubTicketChangeOrigin(
  obs: PendingArchiveObservationHook,
  items: readonly ArchivedTicketItem[],
): { readonly sessionId: string; readonly turnId: string } | undefined {
  if (!TICKET_WRITE_OPERATIONS.has(obs.operation)) {
    return undefined;
  }
  if (!items.some((item) => item.fileState === "written")) {
    return undefined;
  }
  if (obs.archiveMode !== "hub" || obs.archiveHubUrl === undefined) {
    return undefined;
  }
  if (
    obs.originSessionId === undefined ||
    obs.originTurnId === undefined ||
    obs.originArchiveMode !== "hub" ||
    obs.originArchiveHubUrl === undefined
  ) {
    return undefined;
  }
  const opHub = normalizeHubUrl(obs.archiveHubUrl);
  const originHub = normalizeHubUrl(obs.originArchiveHubUrl);
  if (!opHub.ok || !originHub.ok || opHub.hubUrl !== originHub.hubUrl) {
    return undefined;
  }
  return {
    sessionId: obs.originSessionId,
    turnId: obs.originTurnId,
  };
}

function buildObservationFactPayloadAndBlobs(
  obs: PendingArchiveObservationHook,
): {
  readonly payload: TicketGraphObservationFactPayload;
  readonly blobs: readonly {
    readonly blobHash: string;
    readonly contentBytes: Uint8Array;
  }[];
} {
  const blobsByHash = new Map<string, Uint8Array>();
  const items: ArchivedTicketItem[] = obs.items.map((item) => {
    const seq1Based = item.seq + 1;
    const changeId = `tch_${sha256StringHex(`${obs.observationId}:${String(seq1Based)}`).slice(0, 24)}`;
    let contentBlobHash: string | undefined;
    if (item.content !== undefined) {
      const bytes = Buffer.from(item.content, "utf8");
      const hash = sha256BytesHex(bytes);
      contentBlobHash = hash;
      if (!blobsByHash.has(hash)) {
        blobsByHash.set(hash, bytes);
      }
    }
    const relativeFilePath = toReplicaRelativePosixPath(
      obs.copyRoot,
      item.filePath,
    );
    const historyState =
      !obs.historyRecorded && item.fileState !== "not_attempted"
        ? "failed"
        : item.historyState;
    return {
      changeId,
      seq: seq1Based,
      ...(item.ref !== undefined ? { ref: item.ref } : {}),
      ticketId: item.ticketId,
      ...(relativeFilePath !== undefined ? { filePath: relativeFilePath } : {}),
      fileState: mapArchivedFileState(item.fileState),
      historyState,
      ...(item.statusBefore !== undefined
        ? { statusBefore: item.statusBefore }
        : {}),
      ...(item.statusAfter !== undefined
        ? { statusAfter: item.statusAfter }
        : {}),
      ...(item.blockedByBefore !== undefined
        ? { blockedByBefore: [...item.blockedByBefore] }
        : {}),
      ...(item.blockedByAfter !== undefined
        ? { blockedByAfter: [...item.blockedByAfter] }
        : {}),
      ...(contentBlobHash !== undefined ? { contentBlobHash } : {}),
      ...(item.error !== undefined
        ? {
            error: {
              code: item.error.code,
              message: item.error.message,
            },
          }
        : {}),
    };
  });

  const gaps: ArchivedTicketGap[] = [];
  if (obs.gaps !== undefined) {
    for (const gap of obs.gaps) {
      const relGapPath = toReplicaRelativeGapPath(obs.copyRoot, gap.filePath);
      gaps.push({
        code: gap.code,
        ...(relGapPath !== undefined ? { filePath: relGapPath } : {}),
        ...(gap.ticketId !== undefined ? { ticketId: gap.ticketId } : {}),
        message: gap.message,
      });
    }
  }
  if (!obs.historyRecorded && obs.historyGap !== undefined) {
    gaps.push({
      code: obs.historyGap.code,
      message: obs.historyGap.message,
    });
  }
  if (
    obs.operation === "init" &&
    obs.resultStatus !== "succeeded" &&
    obs.error !== undefined
  ) {
    gaps.push({
      code: obs.error.code,
      message: obs.error.message,
    });
  }

  let completeness: ArchivedTicketObservationCompleteness;
  let manifestTicketIds: string[] | undefined;
  if (!obs.historyRecorded && obs.historyGap !== undefined) {
    completeness = "incomplete_gap";
  } else if (obs.operation === "init") {
    if (obs.resultStatus === "succeeded") {
      completeness = "complete_manifest";
      manifestTicketIds = [];
    } else {
      completeness = "incomplete_gap";
    }
  } else if (obs.operation === "sync") {
    if (obs.localCompleteness === "complete" && gaps.length === 0) {
      completeness = "complete_manifest";
      manifestTicketIds = [...(obs.manifestTicketIds ?? [])];
    } else {
      completeness = "incomplete_gap";
    }
  } else {
    completeness = "partial_write";
  }

  const ticketChangeOrigin = resolveHubTicketChangeOrigin(obs, items);

  const payload = ticketGraphObservationFactPayloadSchema.parse({
    observationId: obs.observationId,
    operation: obs.operation,
    replica: {
      copyRoot: obs.copyRoot,
      configPath: toReplicaConfigPath(obs.copyRoot, obs.configPath),
    },
    graphConfig: {
      ticketGraphId: obs.ticketGraphId,
      ticketsDir: obs.ticketsDir,
      completedStatuses: [...obs.completedStatuses],
    },
    ...(obs.previousTicketGraphId !== undefined
      ? { previousTicketGraphId: obs.previousTicketGraphId }
      : {}),
    completeness,
    ...(manifestTicketIds !== undefined ? { manifestTicketIds } : {}),
    items,
    ...(gaps.length > 0 ? { gaps } : {}),
    ...(ticketChangeOrigin !== undefined ? { ticketChangeOrigin } : {}),
  });

  const blobs = [...blobsByHash.entries()].map(([blobHash, contentBytes]) => ({
    blobHash,
    contentBytes,
  }));
  return { payload, blobs };
}

/**
 * Enqueues a `hub`-destined ticket graph observation into `<stateDir>/star.sqlite`
 * and asynchronously wakes or spawns the background daemon without blocking local
 * CLI/SDK ticket writes on Hub HTTP responses. Never loads `node:sqlite` or starts
 * the daemon when `archiveMode !== "hub"`.
 */
export async function finalizeTicketArchiveObservation(
  stateDirRealpath: string,
  env: Readonly<Record<string, string | undefined>>,
  obs: PendingArchiveObservationHook | undefined,
): Promise<{
  readonly archiveStatus?: TicketArchiveStatus;
  readonly archiveNotice?: ArchiveNotice;
}> {
  if (obs === undefined) {
    return {};
  }
  if (obs.archiveMode !== "hub" || obs.archiveHubUrl === undefined) {
    if (obs.archiveError !== undefined) {
      return {
        archiveStatus: {
          archiveMode: "local_only",
          state: "failed",
          queued: false,
          observedAt: obs.observedAt,
          error: obs.archiveError,
        },
        ...(obs.archiveNotice !== undefined
          ? { archiveNotice: obs.archiveNotice }
          : {}),
      };
    }
    if (obs.archiveNotice !== undefined) {
      return {
        archiveStatus: {
          archiveMode: "local_only",
          state: "local_only",
          queued: false,
          observedAt: obs.observedAt,
        },
        archiveNotice: obs.archiveNotice,
      };
    }
    return {};
  }

  const targetHubUrl = obs.archiveHubUrl;
  try {
    const envWithStateDir: Record<string, string | undefined> = {
      ...env,
      STAR_STATE_DIR: stateDirRealpath,
    };
    const envNodeName = validateNodeNameEnv(envWithStateDir);
    if (!envNodeName.ok) {
      return {
        archiveStatus: {
          archiveMode: "hub",
          archiveHubUrl: targetHubUrl,
          state: "failed",
          queued: false,
          factId: obs.factId,
          observedAt: obs.observedAt,
          error: envNodeName.message,
        },
      };
    }

    const paths = resolveStarPaths(
      envWithStateDir,
      envWithStateDir.HOME ?? homedir(),
    );
    assertSupportedStateDirGeneration(paths.stateDirRealpath, {
      dbPath: paths.dbPath,
    });
    const realStateDir = ensureCanonicalDirectory(
      paths.stateDirRealpath,
      0o700,
    );
    const initialAnchor = readNodeIdentityAnchor(realStateDir);
    if (initialAnchor.kind === "corrupt") {
      return {
        archiveStatus: {
          archiveMode: "hub",
          archiveHubUrl: targetHubUrl,
          state: "failed",
          queued: false,
          factId: obs.factId,
          observedAt: obs.observedAt,
          error: initialAnchor.error,
        },
      };
    }
    const initialConfig = readNodeConfig(
      realStateDir,
      initialAnchor.kind === "ok"
        ? { expectedNodeId: initialAnchor.identity.nodeId }
        : undefined,
    );
    if (initialConfig.kind === "corrupt") {
      return {
        archiveStatus: {
          archiveMode: "hub",
          archiveHubUrl: targetHubUrl,
          state: "failed",
          queued: false,
          factId: obs.factId,
          observedAt: obs.observedAt,
          error: initialConfig.error,
        },
      };
    }

    const preferredNodeId =
      initialAnchor.kind === "ok"
        ? initialAnchor.identity.nodeId
        : initialConfig.kind === "ok" &&
            initialConfig.config.nodeId !== undefined
          ? initialConfig.config.nodeId
          : (envNodeName.nodeName ?? generateDefaultNodeId());

    const { payload, blobs } = buildObservationFactPayloadAndBlobs(obs);

    // Import StarStorage lazily so pure local ticket operations never load
    // node:sqlite or emit Node 24's ExperimentalWarning: SQLite on stderr.
    const { StarStorage } = await import("../storage/sqlite.ts");
    const storage = new StarStorage({
      dbPath: paths.dbPath,
      stateDir: realStateDir,
      nodeId: preferredNodeId,
    });
    try {
      if (
        initialAnchor.kind === "ok" &&
        storage.wasNodeInitializedBeforeOpen &&
        storage.nodeId !== initialAnchor.identity.nodeId
      ) {
        return {
          archiveStatus: {
            archiveMode: "hub",
            archiveHubUrl: targetHubUrl,
            state: "failed",
            queued: false,
            factId: obs.factId,
            observedAt: obs.observedAt,
            error: `Node identity anchor specifies '${initialAnchor.identity.nodeId}', which conflicts with storage nodeId '${storage.nodeId}'.`,
          },
        };
      }
      if (
        envNodeName.nodeName !== undefined &&
        storage.wasNodeInitializedBeforeOpen &&
        storage.nodeId !== envNodeName.nodeName
      ) {
        return {
          archiveStatus: {
            archiveMode: "hub",
            archiveHubUrl: targetHubUrl,
            state: "failed",
            queued: false,
            factId: obs.factId,
            observedAt: obs.observedAt,
            error: `Node at '${realStateDir}' is initialized with nodeId '${storage.nodeId}', refusing conflicting STAR_NODE_NAME '${envNodeName.nodeName}'.`,
          },
        };
      }

      const anchorAfter = ensureNodeIdentityAnchor(
        realStateDir,
        storage.nodeId,
      );
      if (anchorAfter.kind === "corrupt") {
        return {
          archiveStatus: {
            archiveMode: "hub",
            archiveHubUrl: targetHubUrl,
            state: "failed",
            queued: false,
            factId: obs.factId,
            observedAt: obs.observedAt,
            error: anchorAfter.error,
          },
        };
      }
      ensurePersistedNodeId(realStateDir, storage.nodeId);

      storage.enqueueTicketGraphObservation({
        targetHubUrl,
        factId: obs.factId,
        observedAt: obs.observedAt,
        ticketGraphId: obs.ticketGraphId,
        payload,
        blobs,
      });
    } finally {
      storage.close();
    }

    await wakeOrSpawnDaemonForOutbox(realStateDir, env);

    return {
      archiveStatus: {
        archiveMode: "hub",
        archiveHubUrl: targetHubUrl,
        state: "queued",
        queued: true,
        factId: obs.factId,
        observedAt: obs.observedAt,
      },
    };
  } catch (error) {
    return {
      archiveStatus: {
        archiveMode: "hub",
        archiveHubUrl: targetHubUrl,
        state: "failed",
        queued: false,
        factId: obs.factId,
        observedAt: obs.observedAt,
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
}
