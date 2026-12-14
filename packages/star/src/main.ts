import {
  CliWriteError,
  defineCli,
  executeCli,
  helpCapability,
  parseCliInvocation,
  schemaCapability,
  text,
  versionCapability,
  type WriteCliOutput,
} from "@boringparts/cli-contract";
import { isNodeBrokenPipe } from "@boringparts/cli-contract/node";
import {
  formatManagedSubagentCliFailure,
  isManagedSubagentEnv,
  type AgentSession,
  type ExecutionTarget,
  type ObservedTarget,
  type SessionArchiveSyncStatus,
  type TargetDivergence,
  type Turn,
  type TurnError,
  type TurnStatus,
  type Workspace,
} from "@star/protocol";

import type { CliCommandIdentity } from "./cli-command-identity.ts";
import {
  executeAttachmentCommand,
  executeCloseCommand,
  executeCreateCommand,
  executeDoctorCommand,
  executeEntryCommand,
  executeGcCommand,
  executeInterruptCommand,
  executeInvokeCommand,
  executeLedgerCommand,
  executeListCommand,
  executeQuotaCommand,
  executeSendCommand,
  executeStatusCommand,
  executeTranscriptCommand,
  executeWaitCommand,
  fetchModelsCatalog,
  streamSessionMilestones,
  type InvokeCommandResult,
  type StarCliDependencies,
} from "./cli/handlers.ts";
import { normalizeCliArgv } from "./cli/normalize-argv.ts";
import {
  presentLocalAttachmentFailureText,
  presentLocalAttachmentText,
  presentLocalEntryText,
  presentLocalLedgerText,
  presentLocalTranscriptText,
} from "./cli/presenters.ts";
import {
  attachmentFailurePayloadSchema,
  attachmentInputSchema,
  attachmentOutputSchema,
  cliFailurePayloadSchema,
  closeInputSchema,
  closeOutputSchema,
  createInputSchema,
  createOutputSchema,
  doctorInputSchema,
  doctorOutputSchema,
  entryInputSchema,
  entryOutputSchema,
  gcInputSchema,
  gcOutputSchema,
  interruptInputSchema,
  interruptOutputSchema,
  invokeAcceptedOutputSchema,
  invokeCompletedOutputSchema,
  invokeInputSchema,
  killInputSchema,
  ledgerInputSchema,
  ledgerOutputSchema,
  listInputSchema,
  listOutputSchema,
  logsInputSchema,
  milestoneControlRecordSchema,
  milestoneRecordSchema,
  modelsInputSchema,
  modelsOutputSchema,
  notFoundFailurePayloadSchema,
  quotaInputSchema,
  quotaOutputSchema,
  sendInputSchema,
  sessionStatusOutputSchema,
  statusInputSchema,
  transcriptInputSchema,
  transcriptOutputSchema,
  turnStatusOutputSchema,
  waitInputSchema,
  waitOutputSchema,
} from "./cli/schemas.ts";
import { toSafeTextLines, toSingleSafeLine } from "./cli/text-helpers.ts";

function formatObservedTargetLabel(observed: ObservedTarget): string {
  const parts: string[] = [];
  if (observed.provider !== undefined) {
    parts.push(`provider=${observed.provider}`);
  }
  if (observed.model !== undefined) {
    parts.push(`model=${observed.model}`);
  }
  if (observed.effort !== undefined) {
    parts.push(`effort=${observed.effort}`);
  }
  if (observed.harnessVersion !== undefined) {
    parts.push(`version=${observed.harnessVersion}`);
  }
  if (parts.length === 0 && observed.nativeSessionId !== undefined) {
    parts.push(`nativeSessionId=${observed.nativeSessionId}`);
  }
  return parts.join(" ");
}

function formatTargetObservationLines(options: {
  readonly observedTarget?: ObservedTarget | undefined;
  readonly targetDivergence?: TargetDivergence | undefined;
}): string[] {
  const lines: string[] = [];
  const effectiveObserved =
    options.observedTarget ?? options.targetDivergence?.observed;
  if (effectiveObserved !== undefined) {
    const label = formatObservedTargetLabel(effectiveObserved);
    if (label.length > 0) {
      lines.push(`ObservedTarget: ${toSingleSafeLine(label, label)}`);
    }
  }
  if (options.targetDivergence !== undefined) {
    const { requested, observed, reason } = options.targetDivergence;
    const reqEffort =
      requested.effort !== undefined ? ` effort=${requested.effort}` : "";
    const obsLabel = formatObservedTargetLabel(observed);
    const reasonTag = reason !== undefined ? ` (${reason})` : "";
    lines.push(
      toSingleSafeLine(
        `WARNING: Target diverged${reasonTag}: requested=${requested.harness}/${requested.model}${reqEffort} observed=${obsLabel}`,
        "WARNING: Harness diverged from requested target.",
      ),
    );
  }
  return lines;
}

function formatTurnOutcomeFailureText(payload: {
  readonly turnId?: string | undefined;
  readonly status?: string | undefined;
  readonly observedTarget?: ObservedTarget | undefined;
  readonly targetDivergence?: TargetDivergence | undefined;
  readonly message: string;
}) {
  return text.lines([
    toSingleSafeLine(
      `Turn ${payload.turnId ?? ""} (${payload.status ?? "failed"}): ${payload.message}`,
      "Turn failed.",
    ),
    ...formatTargetObservationLines({
      observedTarget: payload.observedTarget,
      targetDivergence: payload.targetDivergence,
    }),
  ]);
}

function buildWorkspaceStatusLines(
  ws: Workspace,
  label = "Workspace",
): string[] {
  const lines: string[] = [
    `${label}: mode=${ws.mode} cwd=${ws.effectiveCwd} worktreeRetained=${String(ws.worktreeRetained)} keepWorktree=${String(ws.keepWorktree)}`,
  ];
  if (ws.worktreePath !== undefined) {
    lines.push(`WorktreePath: ${ws.worktreePath}`);
  }
  if (ws.baseCommit !== undefined || ws.headCommit !== undefined) {
    lines.push(
      `Commits: baseCommit=${ws.baseCommit ?? "-"} headCommit=${ws.headCommit ?? "-"}`,
    );
  }
  if (ws.dirty !== undefined) {
    const anyDirty =
      ws.dirty.staged || ws.dirty.unstaged || ws.dirty.untrackedProtected;
    lines.push(
      `Dirty: any=${String(anyDirty)} staged=${String(ws.dirty.staged)} unstaged=${String(ws.dirty.unstaged)} untrackedProtected=${String(ws.dirty.untrackedProtected)} ignoredOnly=${String(ws.dirty.ignoredOnly)}`,
    );
  }
  if (ws.preservedGitRef !== undefined) {
    lines.push(`PreservedGitRef: ${ws.preservedGitRef}`);
  }
  return lines;
}

function formatSessionArchiveSyncSummary(
  archiveMode: AgentSession["archiveMode"],
  sync: SessionArchiveSyncStatus | undefined,
): string {
  if (sync === undefined) {
    return archiveMode;
  }
  if (sync.state === "local_only") {
    return "local_only (session-wide)";
  }
  const nodeContact = sync.lastNodeContactAt ?? sync.lastSyncAt;
  if (sync.state === "pending") {
    const parts = [
      "session-wide",
      `count=${String(sync.pendingCount)}`,
      `bytes=${String(sync.pendingBytes)}`,
      ...(sync.authState !== undefined && sync.authState !== "ok"
        ? [`auth=${sync.authState}`]
        : []),
      ...(nodeContact !== undefined
        ? [`nodeLastContactAt=${nodeContact}`]
        : []),
      ...(sync.lastSyncError !== undefined
        ? [`error=${toSingleSafeLine(sync.lastSyncError, sync.lastSyncError)}`]
        : []),
    ];
    return `pending (${parts.join(", ")})`;
  }
  return `confirmed (session-wide${nodeContact !== undefined ? `, nodeLastContactAt=${nodeContact}` : ""})`;
}

function formatFailureTextLine(payload: {
  readonly code: string;
  readonly message: string;
}) {
  return text.line(
    toSingleSafeLine(`[${payload.code}] ${payload.message}`, "Request failed."),
  );
}

function formatArchiveLabel(
  archiveMode: string,
  archiveHubUrl?: string,
): string {
  return archiveMode === "hub" && archiveHubUrl !== undefined
    ? `${archiveMode} (${archiveHubUrl})`
    : archiveMode;
}

function buildCloseSuccessText(payload: {
  readonly session: AgentSession;
  readonly worktreeRetained: boolean;
  readonly worktreePath?: string | undefined;
  readonly worktreeRetainedReason?: string | undefined;
  readonly worktreeRetainedDetail?: string | undefined;
  readonly preservedGitRef?: string | undefined;
}) {
  const wtPath = payload.worktreePath ?? payload.session.workspace.worktreePath;
  return text.lines([
    `Session ${payload.session.sessionId} closed (lifecycle=${payload.session.lifecycle}, archive=${formatArchiveLabel(payload.session.archiveMode, payload.session.archiveHubUrl)}, worktreeRetained=${String(payload.worktreeRetained)}).`,
    ...(payload.worktreeRetained && wtPath !== undefined
      ? [`WorktreePath: ${wtPath}`]
      : []),
    ...(payload.worktreeRetained && payload.worktreeRetainedReason !== undefined
      ? [`WorktreeRetainedReason: ${payload.worktreeRetainedReason}`]
      : []),
    ...(payload.worktreeRetained && payload.worktreeRetainedDetail !== undefined
      ? [
          `WorktreeRetainedDetail: ${toSingleSafeLine(payload.worktreeRetainedDetail, payload.worktreeRetainedDetail)}`,
        ]
      : []),
    ...(payload.preservedGitRef !== undefined
      ? [`PreservedGitRef: ${payload.preservedGitRef}`]
      : []),
  ]);
}

function buildAcceptedTurnText(payload: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly status: string;
  readonly executionTarget: ExecutionTarget;
  readonly effortSelection: string;
  readonly observedTarget?: ObservedTarget | undefined;
  readonly targetDivergence?: TargetDivergence | undefined;
  readonly archiveMode: string;
  readonly archiveHubUrl?: string | undefined;
}) {
  return text.lines([
    `Session: ${payload.sessionId} | Turn: ${payload.turnId} | Status: ${payload.status}`,
    `Target: ${payload.executionTarget.harness}/${payload.executionTarget.model} (${payload.effortSelection}) | Archive: ${formatArchiveLabel(payload.archiveMode, payload.archiveHubUrl)}`,
    ...formatTargetObservationLines({
      observedTarget: payload.observedTarget,
      targetDivergence: payload.targetDivergence,
    }),
  ]);
}

function buildCompletedTurnText(payload: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly executionTarget: ExecutionTarget;
  readonly observedTarget?: ObservedTarget | undefined;
  readonly targetDivergence?: TargetDivergence | undefined;
  readonly resultText?: string | undefined;
  readonly archiveMode: string;
  readonly archiveHubUrl?: string | undefined;
}) {
  const header = `Session: ${payload.sessionId} | Turn: ${payload.turnId} | Status: completed | Archive: ${formatArchiveLabel(payload.archiveMode, payload.archiveHubUrl)}`;
  const observationLines = formatTargetObservationLines({
    observedTarget: payload.observedTarget,
    targetDivergence: payload.targetDivergence,
  });
  const replyLines = toSafeTextLines(
    payload.resultText,
    "(No text result returned.)",
  );
  return text.lines([header, ...observationLines, ...replyLines]);
}

function presentInvokeOrSendResult<
  TAccepted,
  TCompleted,
  TConflict,
  TRejected,
  TTurnFailed,
  TManaged = never,
>(
  result: InvokeCommandResult,
  outcome: {
    readonly data: {
      accepted: (p: {
        readonly sessionId: string;
        readonly turnId: string;
        readonly status: TurnStatus;
        readonly executionTarget: ExecutionTarget;
        readonly effortSelection: AgentSession["effortSelection"];
        readonly workspace: Workspace;
        readonly observedTarget?: ObservedTarget;
        readonly targetDivergence?: TargetDivergence;
        readonly archiveMode: AgentSession["archiveMode"];
        readonly archiveHubUrl?: string;
        readonly idempotentReplay: boolean;
        readonly reused: boolean;
      }) => TAccepted;
      completed: (p: {
        readonly sessionId: string;
        readonly turnId: string;
        readonly status: "completed";
        readonly executionTarget: ExecutionTarget;
        readonly effortSelection: AgentSession["effortSelection"];
        readonly workspace: Workspace;
        readonly observedTarget?: ObservedTarget;
        readonly targetDivergence?: TargetDivergence;
        readonly resultText?: string;
        readonly archiveMode: AgentSession["archiveMode"];
        readonly archiveHubUrl?: string;
        readonly idempotentReplay: boolean;
        readonly reused: boolean;
      }) => TCompleted;
    };
    readonly failure: {
      readonly managedForbidden?: (p: {
        readonly code: string;
        readonly message: string;
      }) => TManaged;
      readonly conflict: (p: {
        readonly code: string;
        readonly message: string;
        readonly sessionId?: string;
        readonly turnId?: string;
      }) => TConflict;
      readonly rejected: (p: {
        readonly code: string;
        readonly message: string;
        readonly sessionId?: string;
        readonly turnId?: string;
      }) => TRejected;
      readonly turnFailed: (p: {
        readonly code: string;
        readonly message: string;
        readonly sessionId: string;
        readonly turnId: string;
        readonly status: TurnStatus;
        readonly observedTarget?: ObservedTarget;
        readonly targetDivergence?: TargetDivergence;
        readonly error?: TurnError;
      }) => TTurnFailed;
    };
  },
): TAccepted | TCompleted | TConflict | TRejected | TTurnFailed | TManaged {
  if (result.kind === "rejected") {
    if (result.statusCode === 403 && outcome.failure.managedForbidden) {
      return outcome.failure.managedForbidden({
        code: result.code,
        message: result.message,
      });
    }
    if (result.statusCode === 409) {
      return outcome.failure.conflict({
        code: result.code,
        message: result.message,
        ...(result.existingSessionId !== undefined
          ? { sessionId: result.existingSessionId }
          : {}),
        ...(result.existingTurnId !== undefined
          ? { turnId: result.existingTurnId }
          : {}),
      });
    }
    return outcome.failure.rejected({
      code: result.code,
      message: result.message,
      ...(result.existingSessionId !== undefined
        ? { sessionId: result.existingSessionId }
        : {}),
      ...(result.existingTurnId !== undefined
        ? { turnId: result.existingTurnId }
        : {}),
    });
  }

  if (result.kind === "accepted_detached") {
    return outcome.data.accepted({
      sessionId: result.session.sessionId,
      turnId: result.turn.turnId,
      status: result.turn.status,
      executionTarget: result.session.executionTarget,
      effortSelection: result.session.effortSelection,
      workspace: result.session.workspace,
      ...(result.turn.observedTarget !== undefined
        ? { observedTarget: result.turn.observedTarget }
        : {}),
      ...(result.turn.targetDivergence !== undefined
        ? { targetDivergence: result.turn.targetDivergence }
        : {}),
      archiveMode: result.session.archiveMode,
      ...(result.session.archiveHubUrl !== undefined
        ? { archiveHubUrl: result.session.archiveHubUrl }
        : {}),
      idempotentReplay: result.idempotentReplay,
      reused: result.idempotentReplay,
    });
  }

  if (result.kind === "completed") {
    return outcome.data.completed({
      sessionId: result.session.sessionId,
      turnId: result.turn.turnId,
      status: "completed",
      executionTarget: result.session.executionTarget,
      effortSelection: result.session.effortSelection,
      workspace: result.session.workspace,
      ...(result.turn.observedTarget !== undefined
        ? { observedTarget: result.turn.observedTarget }
        : {}),
      ...(result.turn.targetDivergence !== undefined
        ? { targetDivergence: result.turn.targetDivergence }
        : {}),
      ...(result.turn.resultText !== undefined
        ? { resultText: result.turn.resultText }
        : {}),
      archiveMode: result.session.archiveMode,
      ...(result.session.archiveHubUrl !== undefined
        ? { archiveHubUrl: result.session.archiveHubUrl }
        : {}),
      idempotentReplay: result.idempotentReplay,
      reused: result.idempotentReplay,
    });
  }

  const fallbackMessage =
    result.turn.status === "unknown"
      ? "Turn status is 'unknown' after daemon restart; verification required."
      : result.turn.status === "running" || result.turn.status === "stopping"
        ? `Turn interrupt requested; current status is '${result.turn.status}'.`
        : `Turn settled with status '${result.turn.status}'.`;

  return outcome.failure.turnFailed({
    code: result.turn.error?.code ?? result.turn.status,
    message: result.turn.error?.message ?? fallbackMessage,
    sessionId: result.session.sessionId,
    turnId: result.turn.turnId,
    status: result.turn.status,
    ...(result.turn.observedTarget !== undefined
      ? { observedTarget: result.turn.observedTarget }
      : {}),
    ...(result.turn.targetDivergence !== undefined
      ? { targetDivergence: result.turn.targetDivergence }
      : {}),
    ...(result.turn.error !== undefined ? { error: result.turn.error } : {}),
  });
}

export type CliRuntime = {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
  readonly settleSignal?: AbortSignal;
  readonly waitTimeoutMs?: number;
  readonly write: WriteCliOutput;
  readonly identity: CliCommandIdentity;
};

function createStarCliContract(identity: CliCommandIdentity) {
  const define = defineCli<StarCliDependencies>();

  return define({
    root: "star",
    help: helpCapability({
      shortAlias: "-h",
      headings: {
        usage: "Usage",
        commands: "Commands",
        arguments: "Arguments",
        options: "Options",
        constraints: "Constraints",
        schema: "Contract Discovery",
        examples: "Examples",
      },
      wording: {
        commandPlaceholder: "command",
        outputModePlaceholder: "mode",
        choices: "{usage} (choices: {choices})",
        default: "{usage} (default: {value})",
        choicesAndDefault: "{usage} (choices: {choices}, default: {value})",
        countAtMost: "Specify at most {max} of {fields}.",
        list: "{left}, {right}",
        facts: "{left} and {right}",
        present: "{field}",
        forbiddenCombination: "Cannot combine {facts}.",
      },
    }),
    version: versionCapability({
      value: text.line(`${identity.commandName} ${identity.version}`),
      description: "Print the CLI version.",
      shortAlias: "-V",
    }),
    schema: schemaCapability({
      description: text.line("Inspect command contracts and wire schemas."),
    }),
    usageFailureExitCode: 2,
    commands: {
      star: {
        kind: "rootGroup",
        name: identity.commandName,
        description:
          "Dispatch and manage local agent sessions across coding harnesses.",
      },

      ...define.command("models")({
        kind: "command",
        parent: "star",
        name: "models",
        description:
          "List native models and supported efforts discovered on this node.",
        fields: {
          cwd: {
            kind: "valueOption",
            longOption: "--cwd",
            placeholder: "dir",
            description:
              "Working directory used when probing harness catalogs.",
          },
          refresh: {
            kind: "flag",
            longOption: "--refresh",
            description: "Bypass cached catalog and re-probe local harnesses.",
          },
        },
        input: modelsInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                catalog: {
                  description: "Discovered harnesses and native models",
                  exitCode: 0,
                  schema: modelsOutputSchema,
                },
              },
            },
            failures: {},
            handler: async ({ input, dependencies, outcome }) => {
              const catalog = await fetchModelsCatalog(dependencies, input);
              return outcome.data.catalog(catalog);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  catalog: (payload) => {
                    const archiveText =
                      payload.archiveMode === "hub"
                        ? `hub (${payload.archiveHubUrl ?? "configured"})`
                        : payload.archiveConfigError !== undefined
                          ? `local-only (${toSingleSafeLine(payload.archiveConfigError, "invalid STAR_HUB_URL")})`
                          : "local-only (no Hub configured)";
                    const lines: [string, ...string[]] = [
                      `Node: ${payload.nodeId} | Archive: ${archiveText}`,
                    ];
                    for (const h of payload.harnesses) {
                      const ver =
                        h.version !== undefined ? ` (${h.version})` : "";
                      const msg =
                        h.message !== undefined
                          ? ` - ${toSingleSafeLine(h.message, "")}`
                          : "";
                      lines.push(
                        `Harness ${h.harness}${ver}: ${h.status}${msg}`,
                      );
                    }
                    if (payload.models.length === 0) {
                      lines.push("No enabled models discovered.");
                    } else {
                      for (const m of payload.models) {
                        const efforts =
                          m.supportedEfforts.length > 0
                            ? m.supportedEfforts.join(",")
                            : "harness-default";
                        const prov =
                          m.provider !== undefined
                            ? ` provider=${m.provider}`
                            : "";
                        lines.push(
                          `  ${m.harness}  ${m.model}${prov}  efforts=[${efforts}] enabled=${String(m.enabled)}`,
                        );
                      }
                    }
                    return text.lines(lines);
                  },
                },
                failures: {},
              }),
            },
          };
        },
      }),

      ...define.command("create")({
        kind: "command",
        parent: "star",
        name: "create",
        description:
          "Create an unstarted agent session with a fixed execution target and workspace.",
        fields: {
          harness: {
            kind: "valueOption",
            longOption: "--harness",
            placeholder: "harness",
            description:
              "Target harness name (e.g. codex, agy, opencode, mcode).",
          },
          model: {
            kind: "valueOption",
            longOption: "--model",
            placeholder: "model",
            description: "Native model identifier from `star models`.",
          },
          effort: {
            kind: "valueOption",
            longOption: "--effort",
            placeholder: "effort",
            description:
              "Optional explicit reasoning effort; omit to use the harness default.",
          },
          workspace: {
            kind: "valueOption",
            longOption: "--workspace",
            placeholder: "mode",
            description: "Workspace isolation mode (worktree or inherit).",
          },
          cwd: {
            kind: "valueOption",
            longOption: "--cwd",
            placeholder: "dir",
            description: "Working directory for the session.",
          },
          requestId: {
            kind: "valueOption",
            longOption: "--request-id",
            placeholder: "id",
            description: "Optional idempotency request identifier.",
          },
        },
        input: createInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                created: {
                  description: "Created unstarted session",
                  exitCode: 0,
                  schema: createOutputSchema,
                },
              },
            },
            failures: {
              managedForbidden: {
                description:
                  "Nested session creation from a star-managed session is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              conflict: {
                description:
                  "Idempotency requestId collided with different parameters",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              rejected: {
                description: "Target or workspace validation failed",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeCreateCommand(dependencies, input);
              if (res.kind === "rejected") {
                if (res.statusCode === 403) {
                  return outcome.failure.managedForbidden({
                    code: res.code,
                    message: res.message,
                  });
                }
                if (res.statusCode === 409) {
                  return outcome.failure.conflict({
                    code: res.code,
                    message: res.message,
                    ...(res.existingSessionId !== undefined
                      ? { sessionId: res.existingSessionId }
                      : {}),
                    ...(res.existingTurnId !== undefined
                      ? { turnId: res.existingTurnId }
                      : {}),
                  });
                }
                return outcome.failure.rejected({
                  code: res.code,
                  message: res.message,
                });
              }
              return outcome.data.created({
                sessionId: res.session.sessionId,
                lifecycle: res.session.lifecycle,
                summaryStatus: res.session.summaryStatus,
                executionTarget: res.session.executionTarget,
                effortSelection: res.session.effortSelection,
                workspace: res.session.workspace,
                archiveMode: res.session.archiveMode,
                ...(res.session.archiveHubUrl !== undefined
                  ? { archiveHubUrl: res.session.archiveHubUrl }
                  : {}),
                turnCount: res.session.turnCount,
                idempotentReplay: res.idempotentReplay,
                reused: res.idempotentReplay,
              });
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  created: (payload) =>
                    text.lines([
                      `Session: ${payload.sessionId} | Status: ${payload.summaryStatus} | Archive: ${formatArchiveLabel(payload.archiveMode, payload.archiveHubUrl)}`,
                      `Target: ${payload.executionTarget.harness}/${payload.executionTarget.model} (${payload.effortSelection})`,
                      ...buildWorkspaceStatusLines(payload.workspace),
                    ]),
                },
                failures: {
                  managedForbidden: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        payload.message,
                        "Managed recursion forbidden.",
                      ),
                    ),
                  conflict: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        payload.message,
                        "Idempotency conflict.",
                      ),
                    ),
                  rejected: (payload) =>
                    text.line(
                      toSingleSafeLine(payload.message, "Create rejected."),
                    ),
                },
              }),
            },
          };
        },
      }),

      ...define.command("send")({
        kind: "command",
        parent: "star",
        name: "send",
        description:
          "Send a prompt turn to an existing agent session without changing its execution target.",
        fields: {
          id: {
            kind: "positional",
            placeholder: "sessionId",
            description: "Session ID.",
          },
          prompt: {
            kind: "valueOption",
            longOption: "--prompt",
            shortAlias: "-p",
            placeholder: "text",
            description: "Prompt text for the turn.",
          },
          detach: {
            kind: "flag",
            longOption: "--detach",
            description:
              "Return immediately after durable acceptance with sessionId and turnId.",
          },
          requestId: {
            kind: "valueOption",
            longOption: "--request-id",
            placeholder: "id",
            description: "Optional idempotency request identifier.",
          },
        },
        input: sendInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                accepted: {
                  description:
                    "Turn accepted and running asynchronously (--detach)",
                  exitCode: 0,
                  schema: invokeAcceptedOutputSchema,
                },
                completed: {
                  description: "Turn completed and result retrieved",
                  exitCode: 0,
                  schema: invokeCompletedOutputSchema,
                },
              },
            },
            failures: {
              conflict: {
                description:
                  "Idempotency conflict, active turn, closed session, or unrecoverable context",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              rejected: {
                description: "Target validation or workspace failure",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              turnFailed: {
                description: "Accepted turn settled in a non-completed state",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) =>
              presentInvokeOrSendResult(
                await executeSendCommand(dependencies, input),
                outcome,
              ),
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  accepted: (payload) => buildAcceptedTurnText(payload),
                  completed: (payload) => buildCompletedTurnText(payload),
                },
                failures: {
                  conflict: (payload) =>
                    text.line(
                      toSingleSafeLine(payload.message, "Turn conflict."),
                    ),
                  rejected: (payload) =>
                    text.line(
                      toSingleSafeLine(payload.message, "Send rejected."),
                    ),
                  turnFailed: (payload) =>
                    formatTurnOutcomeFailureText(payload),
                },
              }),
            },
          };
        },
      }),

      ...define.command("invoke")({
        kind: "command",
        parent: "star",
        name: "invoke",
        description:
          "Create an agent session with an explicit execution target and dispatch its first turn.",
        fields: {
          harness: {
            kind: "valueOption",
            longOption: "--harness",
            placeholder: "harness",
            description:
              "Target harness name (e.g. codex, agy, opencode, mcode).",
          },
          model: {
            kind: "valueOption",
            longOption: "--model",
            placeholder: "model",
            description: "Native model identifier from `star models`.",
          },
          effort: {
            kind: "valueOption",
            longOption: "--effort",
            placeholder: "effort",
            description:
              "Optional explicit reasoning effort; omit to use the harness default.",
          },
          workspace: {
            kind: "valueOption",
            longOption: "--workspace",
            placeholder: "mode",
            description: "Workspace isolation mode (worktree or inherit).",
          },
          cwd: {
            kind: "valueOption",
            longOption: "--cwd",
            placeholder: "dir",
            description: "Working directory for the session.",
          },
          prompt: {
            kind: "valueOption",
            longOption: "--prompt",
            shortAlias: "-p",
            placeholder: "text",
            description: "Prompt text for the initial turn.",
          },
          detach: {
            kind: "flag",
            longOption: "--detach",
            description:
              "Return immediately after durable acceptance with sessionId and turnId.",
          },
          requestId: {
            kind: "valueOption",
            longOption: "--request-id",
            placeholder: "id",
            description: "Optional idempotency request identifier.",
          },
        },
        input: invokeInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                accepted: {
                  description:
                    "Turn accepted and running asynchronously (--detach)",
                  exitCode: 0,
                  schema: invokeAcceptedOutputSchema,
                },
                completed: {
                  description: "Turn completed and result retrieved",
                  exitCode: 0,
                  schema: invokeCompletedOutputSchema,
                },
              },
            },
            failures: {
              managedForbidden: {
                description:
                  "Nested session creation from a star-managed session is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              conflict: {
                description:
                  "Idempotency requestId collided with different parameters",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              rejected: {
                description: "Target unavailable or acceptance failed",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              turnFailed: {
                description: "Accepted turn settled in a non-completed state",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) =>
              presentInvokeOrSendResult(
                await executeInvokeCommand(dependencies, input),
                outcome,
              ),
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  accepted: (payload) => buildAcceptedTurnText(payload),
                  completed: (payload) => buildCompletedTurnText(payload),
                },
                failures: {
                  managedForbidden: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        payload.message,
                        "Managed recursion forbidden.",
                      ),
                    ),
                  conflict: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        payload.message,
                        "Idempotency conflict.",
                      ),
                    ),
                  rejected: (payload) =>
                    text.line(
                      toSingleSafeLine(payload.message, "Invoke rejected."),
                    ),
                  turnFailed: (payload) =>
                    formatTurnOutcomeFailureText(payload),
                },
              }),
            },
          };
        },
      }),

      ...define.command("interrupt")({
        kind: "command",
        parent: "star",
        name: "interrupt",
        description:
          "Request interruption of a running turn or a session's active turn.",
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID or turn ID.",
          },
          turn: {
            kind: "valueOption",
            longOption: "--turn",
            placeholder: "turnId",
            description: "Optional explicit turn ID to interrupt.",
          },
        },
        input: interruptInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                interrupted: {
                  description: "Interrupt receipt and current turn state",
                  exitCode: 0,
                  schema: interruptOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "No session or turn matched the target",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              conflict: {
                description: "Target conflict or session has no turns",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeInterruptCommand(dependencies, input);
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id: input.turn ?? input.id,
                  message: res.message,
                });
              }
              if (res.kind === "conflict") {
                return outcome.failure.conflict({
                  code: res.code,
                  message: res.message,
                  ...(res.sessionId !== undefined
                    ? { sessionId: res.sessionId }
                    : {}),
                });
              }
              return outcome.data.interrupted(res.result);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  interrupted: (payload) =>
                    text.line(
                      `Turn ${payload.turnId} (session ${payload.sessionId}): status=${payload.status}`,
                    ),
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
                  conflict: (payload) =>
                    text.line(
                      toSingleSafeLine(payload.message, "Interrupt conflict."),
                    ),
                },
              }),
            },
          };
        },
      }),

      ...define.command("wait")({
        kind: "command",
        parent: "star",
        name: "wait",
        description:
          "Wait until all or any specified session or turn targets settle.",
        fields: {
          all: {
            kind: "flag",
            longOption: "--all",
            description: "Wait until all specified targets settle (default).",
          },
          any: {
            kind: "flag",
            longOption: "--any",
            description: "Return as soon as any specified target settles.",
          },
          targets: {
            kind: "variadicPositional",
            placeholder: "id...",
            description: "One or more session IDs or turn IDs.",
          },
        },
        usageConstraints: [{ kind: "count", fields: ["all", "any"], max: 1 }],
        input: waitInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                waited: {
                  description: "Wait condition satisfied",
                  exitCode: 0,
                  schema: waitOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "One or more wait targets were not found",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              unsettled: {
                description:
                  "Wait condition could not be satisfied due to unknown or incomplete targets",
                exitCode: 1,
                schema: waitOutputSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeWaitCommand(dependencies, input);
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id: input.targets.join(","),
                  message: res.message,
                });
              }
              if (res.kind === "unsettled") {
                return outcome.failure.unsettled(res.result);
              }
              return outcome.data.waited(res.result);
            },
          });

          const formatWaitLines = (payload: {
            readonly satisfied: boolean;
            readonly mode?: string | undefined;
            readonly unknownTurnIds: readonly string[];
            readonly unknownReasons?:
              | Readonly<Record<string, string>>
              | undefined;
            readonly pendingTurnIds: readonly string[];
            readonly turns: readonly Turn[];
          }) => {
            const lines: [string, ...string[]] = [
              `Wait (${payload.mode ?? "all"}): satisfied=${String(payload.satisfied)} turns=${String(payload.turns.length)} pending=${String(payload.pendingTurnIds.length)} unknown=${String(payload.unknownTurnIds.length)}`,
            ];
            if (payload.unknownTurnIds.length > 0) {
              lines.push(
                `UnverifiedTargets: ${payload.unknownTurnIds.join(", ")}`,
              );
              for (const turnId of payload.unknownTurnIds) {
                const detail = payload.unknownReasons?.[turnId];
                if (detail !== undefined) {
                  lines.push(
                    `  ${turnId}: ${toSingleSafeLine(detail, detail)}`,
                  );
                }
              }
            }
            for (const turn of payload.turns) {
              lines.push(`${turn.turnId} (${turn.sessionId}): ${turn.status}`);
              lines.push(
                ...formatTargetObservationLines({
                  observedTarget: turn.observedTarget,
                  targetDivergence: turn.targetDivergence,
                }),
              );
            }
            return text.lines(lines);
          };

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  waited: formatWaitLines,
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
                  unsettled: formatWaitLines,
                },
              }),
            },
          };
        },
      }),

      ...define.command("status")({
        kind: "command",
        parent: "star",
        name: "status",
        description:
          "Inspect the status and result of a session or turn by ID.",
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID or turn ID.",
          },
        },
        input: statusInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                session: {
                  description: "Session status and latest turn summary",
                  exitCode: 0,
                  schema: sessionStatusOutputSchema,
                },
                turn: {
                  description: "Specific turn status and result",
                  exitCode: 0,
                  schema: turnStatusOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "No session or turn matched the given ID",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested status inspection from a star-managed session is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Status lookup failed due to invalid input, unexpected response, or local node transport error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const result = await executeStatusCommand(dependencies, input.id);
              if (result.kind === "not_found") {
                return outcome.failure.notFound({
                  id: input.id,
                  message: result.message,
                });
              }
              if (result.kind === "failure") {
                if (result.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: result.code,
                    message: result.message,
                  });
                }
                return outcome.failure.requestFailed({
                  code: result.code,
                  message: result.message,
                });
              }
              if (result.kind === "turn") {
                return outcome.data.turn(result);
              }
              return outcome.data.session(result);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  session: (payload) => {
                    const syncSummary = formatSessionArchiveSyncSummary(
                      payload.session.archiveMode,
                      payload.archiveSync,
                    );
                    const lines: [string, ...string[]] = [
                      `Session ${payload.session.sessionId}: summary=${payload.session.summaryStatus} lifecycle=${payload.session.lifecycle} turns=${String(payload.session.turnCount)} archive=${formatArchiveLabel(payload.session.archiveMode, payload.session.archiveHubUrl)} sessionSync=${syncSummary}`,
                      `Target: ${payload.session.executionTarget.harness}/${payload.session.executionTarget.model} (${payload.session.effortSelection})`,
                      ...formatTargetObservationLines({
                        observedTarget:
                          payload.latestTurn?.observedTarget ??
                          payload.session.observedTarget,
                        targetDivergence: payload.latestTurn?.targetDivergence,
                      }),
                      ...buildWorkspaceStatusLines(
                        payload.session.workspace,
                        "SessionWorkspace (session)",
                      ),
                    ];
                    if (payload.latestTurn !== undefined) {
                      lines.push(
                        `Latest Turn ${payload.latestTurn.turnId}: ${payload.latestTurn.status}`,
                      );
                      if (
                        payload.latestTurn.status === "unknown" &&
                        (payload.unknownDetail ?? payload.unknownReason) !==
                          undefined
                      ) {
                        const detail =
                          payload.unknownDetail ?? payload.unknownReason!;
                        lines.push(
                          `Unknown Reason: ${toSingleSafeLine(detail, detail)}`,
                        );
                      }
                      if (payload.latestTurn.error !== undefined) {
                        lines.push(
                          `TurnError: code=${payload.latestTurn.error.code} message=${toSingleSafeLine(payload.latestTurn.error.message, "Turn failed.")}`,
                        );
                      }
                      if (payload.latestTurn.resultText !== undefined) {
                        lines.push(
                          ...toSafeTextLines(
                            payload.latestTurn.resultText,
                            "(empty result)",
                          ),
                        );
                      }
                    }
                    return text.lines(lines);
                  },
                  turn: (payload) => {
                    const syncSummary = formatSessionArchiveSyncSummary(
                      payload.session.archiveMode,
                      payload.archiveSync,
                    );
                    const lines: [string, ...string[]] = [
                      `Turn ${payload.turn.turnId} (session ${payload.session.sessionId}): status=${payload.turn.status} turnCount=${String(payload.session.turnCount)} archive=${formatArchiveLabel(payload.session.archiveMode, payload.session.archiveHubUrl)} sessionSync=${syncSummary}`,
                      `Target: ${payload.turn.requestedTarget.harness}/${payload.turn.requestedTarget.model} (${payload.turn.effortSelection})`,
                      ...formatTargetObservationLines({
                        observedTarget: payload.turn.observedTarget,
                        targetDivergence: payload.turn.targetDivergence,
                      }),
                      ...buildWorkspaceStatusLines(
                        payload.session.workspace,
                        "SessionWorkspace (session)",
                      ),
                    ];
                    if (
                      payload.archiveSync?.lastNodeContactAt !== undefined ||
                      payload.archiveSync?.lastSyncAt !== undefined
                    ) {
                      lines.push(
                        "ArchiveScopeNote: sessionSync reflects session-wide outbox state; nodeLastContactAt is node-level Hub contact, not per-turn archive proof.",
                      );
                    }
                    if (
                      payload.turn.status === "unknown" &&
                      (payload.unknownDetail ?? payload.unknownReason) !==
                        undefined
                    ) {
                      const detail =
                        payload.unknownDetail ?? payload.unknownReason!;
                      lines.push(
                        `Unknown Reason: ${toSingleSafeLine(detail, detail)}`,
                      );
                    }
                    if (payload.turn.error !== undefined) {
                      lines.push(
                        `TurnError: code=${payload.turn.error.code} message=${toSingleSafeLine(payload.turn.error.message, "Turn failed.")}`,
                      );
                    }
                    if (payload.turn.resultText !== undefined) {
                      lines.push(
                        ...toSafeTextLines(
                          payload.turn.resultText,
                          "(empty result)",
                        ),
                      );
                    }
                    return text.lines(lines);
                  },
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
                  managedForbidden: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("list")({
        kind: "command",
        parent: "star",
        name: "list",
        description:
          "List active agent sessions for the current repository (or across repositories).",
        fields: {
          cwd: {
            kind: "valueOption",
            longOption: "--cwd",
            placeholder: "dir",
            description: "Working directory used to match the main repository.",
          },
          allRepos: {
            kind: "flag",
            longOption: "--all-repos",
            description: "Include sessions from all repositories.",
          },
          includeClosed: {
            kind: "flag",
            longOption: "--include-closed",
            description: "Include closed and aborted sessions.",
          },
          all: {
            kind: "flag",
            longOption: "--all",
            description:
              "Include sessions across all repositories and closed/aborted sessions.",
          },
        },
        usageConstraints: [
          {
            kind: "forbiddenCombination",
            all: [
              { kind: "present", field: "cwd" },
              { kind: "present", field: "allRepos" },
            ],
          },
          {
            kind: "forbiddenCombination",
            all: [
              { kind: "present", field: "cwd" },
              { kind: "present", field: "all" },
            ],
          },
        ],
        input: listInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                sessions: {
                  description: "Matching agent sessions",
                  exitCode: 0,
                  schema: listOutputSchema,
                },
              },
            },
            failures: {
              managedForbidden: {
                description:
                  "Nested session listing from a star-managed session is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              rejected: {
                description: "Invalid directory or query filter rejected",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Session listing failed due to unexpected response or local node transport error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const list = await executeListCommand(dependencies, input);
              if (list.kind === "failure") {
                if (list.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: list.code,
                    message: list.message,
                  });
                }
                if (
                  list.category === "invalid_argument" ||
                  list.category === "config_conflict" ||
                  list.category === "node_conflict" ||
                  list.category === "state_conflict"
                ) {
                  return outcome.failure.rejected({
                    code: list.code,
                    message: list.message,
                  });
                }
                return outcome.failure.requestFailed({
                  code: list.code,
                  message: list.message,
                });
              }
              return outcome.data.sessions({
                items: [...list.items],
                ...(list.nextCursor !== undefined
                  ? { nextCursor: list.nextCursor }
                  : {}),
              });
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  sessions: (payload) => {
                    if (payload.items.length === 0) {
                      return text.line("No matching agent sessions.");
                    }
                    const lines = payload.items.map(
                      (s) =>
                        `${s.sessionId}  ${s.summaryStatus}  ${s.executionTarget.harness}/${s.executionTarget.model}  turns=${String(s.turnCount)}  archive=${formatArchiveLabel(s.archiveMode, s.archiveHubUrl)}`,
                    );
                    const first = lines[0]!;
                    return text.lines([first, ...lines.slice(1)]);
                  },
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  rejected: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("logs")({
        kind: "command",
        parent: "star",
        name: "logs",
        description:
          "Read structured milestone summaries for a session or turn, or stream live milestones.",
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID or turn ID.",
          },
          tail: {
            kind: "valueOption",
            longOption: "--tail",
            placeholder: "n",
            description:
              "Number of most recent milestones to replay (defaults to 50 unless --after-seq is set).",
          },
          afterSeq: {
            kind: "valueOption",
            longOption: "--after-seq",
            placeholder: "seq",
            description:
              "Replay or follow milestones strictly after this sequence number.",
          },
          follow: {
            kind: "flag",
            longOption: "--follow",
            shortAlias: "-f",
            description:
              "Stream live milestone updates until the target session or turn ends.",
          },
        },
        input: logsInputSchema,
        outputs: (mode) => {
          const execution = mode.stream({
            records: {
              milestone: {
                description: "Structured session milestone summary",
                schema: milestoneRecordSchema,
              },
              control: {
                description:
                  "Controlled stream termination notice with resume sequence",
                schema: milestoneControlRecordSchema,
              },
            },
            failures: {
              notFound: {
                description: "Session or turn not found",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested log access from a star-managed session is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              rejected: {
                description:
                  "Invalid log filter or conflicting subscription target rejected",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              aborted: {
                description: "Log subscription cancelled by caller signal",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Log subscription failed due to transport or stream error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async function* ({ input, dependencies, outcome }) {
              for await (const item of streamSessionMilestones(dependencies, {
                id: input.id,
                ...(input.tail !== undefined
                  ? { tail: Number(input.tail) }
                  : input.afterSeq === undefined
                    ? { tail: 50 }
                    : {}),
                ...(input.afterSeq !== undefined
                  ? { afterSeq: Number(input.afterSeq) }
                  : {}),
                follow: input.follow,
              })) {
                if (item.kind === "not_found") {
                  return outcome.failure.notFound({
                    id: input.id,
                    message: item.message,
                  });
                }
                if (item.kind === "failure") {
                  if (item.category === "managed_forbidden") {
                    return outcome.failure.managedForbidden({
                      code: item.code,
                      message: item.message,
                    });
                  }
                  if (item.category === "aborted") {
                    return outcome.failure.aborted({
                      code: item.code,
                      message: item.message,
                    });
                  }
                  if (
                    item.category === "invalid_argument" ||
                    item.category === "config_conflict" ||
                    item.category === "node_conflict" ||
                    item.category === "state_conflict"
                  ) {
                    return outcome.failure.rejected({
                      code: item.code,
                      message: item.message,
                    });
                  }
                  return outcome.failure.requestFailed({
                    code: item.code,
                    message: item.message,
                  });
                }
                if (item.kind === "control") {
                  yield outcome.record.control(item.control);
                  continue;
                }
                yield outcome.record.milestone(item.event);
              }
              return outcome.streamSuccess();
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Streaming JSONL output",
              }),
              json: execution.structured({
                description: "Alias of structured JSONL stream",
              }),
              text: execution.text({
                description: "Human-readable milestone lines",
                records: {
                  milestone: (event) =>
                    text.line(
                      toSingleSafeLine(
                        `[#${String(event.sequence)}] ${event.observedAt} ${event.kind}: ${event.summary}`,
                        `[#${String(event.sequence)}] ${event.kind}`,
                      ),
                    ),
                  control: (control) =>
                    text.line(
                      toSingleSafeLine(
                        `[control] ${control.type} lastSeq=${String(control.lastSeq)}: ${control.reason}`,
                        `[control] ${control.type} lastSeq=${String(control.lastSeq)}`,
                      ),
                    ),
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
                  managedForbidden: formatFailureTextLine,
                  rejected: formatFailureTextLine,
                  aborted: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
                terminal: () => text.silent,
              }),
            },
          };
        },
      }),

      ...define.command("transcript")({
        kind: "command",
        parent: "star",
        name: "transcript",
        description:
          "Inspect the ordered local transcript index and tool call links for a session or turn.",
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID or turn ID.",
          },
          turn: {
            kind: "valueOption",
            longOption: "--turn",
            placeholder: "turnId",
            description:
              "Filter transcript entries and tool calls to a specific turn within the session.",
          },
        },
        input: transcriptInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                transcript: {
                  description:
                    "Ordered transcript index entries and tool call links",
                  exitCode: 0,
                  schema: transcriptOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "No session or turn matched the target",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              conflict: {
                description:
                  "Turn identifier does not match the target session",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested transcript inspection from a managed sub-agent is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Transcript lookup failed due to invalid input, unexpected response, or local node error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTranscriptCommand(dependencies, input);
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id:
                    res.code === "SESSION_NOT_FOUND" ||
                    res.code === "TARGET_NOT_FOUND"
                      ? input.id
                      : (input.turn ?? input.id),
                  message: res.message,
                });
              }
              if (res.kind === "conflict") {
                return outcome.failure.conflict({
                  code: res.code,
                  message: res.message,
                  ...(res.sessionId !== undefined
                    ? { sessionId: res.sessionId }
                    : {}),
                  ...(res.turnId !== undefined ? { turnId: res.turnId } : {}),
                });
              }
              if (res.kind === "failure") {
                if (res.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: res.code,
                    message: res.message,
                  });
                }
                return outcome.failure.requestFailed({
                  code: res.code,
                  message: res.message,
                });
              }
              return outcome.data.transcript(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  transcript: presentLocalTranscriptText,
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
                  conflict: formatFailureTextLine,
                  managedForbidden: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("entry")({
        kind: "command",
        parent: "star",
        name: "entry",
        description:
          "Inspect a single local transcript entry with its stored content, origin metadata, and native payload.",
        fields: {
          entryId: {
            kind: "positional",
            placeholder: "entryId",
            description: "Transcript entry ID.",
          },
          session: {
            kind: "valueOption",
            longOption: "--session",
            placeholder: "sessionId",
            description: "Optional session ID to verify entry ownership.",
          },
        },
        input: entryInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                entry: {
                  description: "Full transcript entry record",
                  exitCode: 0,
                  schema: entryOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "No transcript entry matched the given ID",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              conflict: {
                description: "Transcript entry belongs to a different session",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested entry inspection from a managed sub-agent is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Entry lookup failed due to invalid input, unexpected response, or local node error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeEntryCommand(dependencies, input);
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id:
                    res.code === "SESSION_NOT_FOUND" &&
                    input.session !== undefined
                      ? input.session
                      : input.entryId,
                  message: res.message,
                });
              }
              if (res.kind === "conflict") {
                return outcome.failure.conflict({
                  code: res.code,
                  message: res.message,
                  ...(res.sessionId !== undefined
                    ? { sessionId: res.sessionId }
                    : {}),
                });
              }
              if (res.kind === "failure") {
                if (res.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: res.code,
                    message: res.message,
                  });
                }
                return outcome.failure.requestFailed({
                  code: res.code,
                  message: res.message,
                });
              }
              return outcome.data.entry(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  entry: presentLocalEntryText,
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
                  conflict: formatFailureTextLine,
                  managedForbidden: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("attachment")({
        kind: "command",
        parent: "star",
        name: "attachment",
        description:
          "Write a locally retained attachment to a file with byte-length and SHA-256 verification.",
        fields: {
          attachmentId: {
            kind: "positional",
            placeholder: "attachmentId",
            description: "Attachment ID.",
          },
          out: {
            kind: "valueOption",
            longOption: "--out",
            placeholder: "file",
            description: "Destination file path for the attachment bytes.",
          },
          session: {
            kind: "valueOption",
            longOption: "--session",
            placeholder: "sessionId",
            description: "Optional session ID to verify attachment ownership.",
          },
        },
        input: attachmentInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                downloaded: {
                  description:
                    "Verified locally retained attachment written to disk",
                  exitCode: 0,
                  schema: attachmentOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "No attachment matched the given ID",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              externalReference: {
                description:
                  "Attachment only has an external reference without locally retained bytes",
                exitCode: 1,
                schema: attachmentFailurePayloadSchema,
              },
              conflict: {
                description: "Attachment belongs to a different session",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested attachment retrieval from a managed sub-agent is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Attachment delivery failed due to invalid destination, checksum mismatch, or local node error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeAttachmentCommand(dependencies, input);
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id:
                    res.code === "SESSION_NOT_FOUND" &&
                    input.session !== undefined
                      ? input.session
                      : input.attachmentId,
                  message: res.message,
                });
              }
              if (res.kind === "external_reference") {
                return outcome.failure.externalReference({
                  code: res.code,
                  message: res.message,
                  ...(res.reason !== undefined ? { reason: res.reason } : {}),
                  ...(res.attachment !== undefined
                    ? { attachment: res.attachment }
                    : {}),
                  ...(res.sessionId !== undefined
                    ? { sessionId: res.sessionId }
                    : {}),
                  ...(res.turnId !== undefined ? { turnId: res.turnId } : {}),
                });
              }
              if (res.kind === "conflict") {
                return outcome.failure.conflict({
                  code: res.code,
                  message: res.message,
                  ...(res.sessionId !== undefined
                    ? { sessionId: res.sessionId }
                    : {}),
                });
              }
              if (res.kind === "failure") {
                if (res.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: res.code,
                    message: res.message,
                  });
                }
                return outcome.failure.requestFailed({
                  code: res.code,
                  message: res.message,
                });
              }
              return outcome.data.downloaded(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  downloaded: presentLocalAttachmentText,
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
                  externalReference: presentLocalAttachmentFailureText,
                  conflict: formatFailureTextLine,
                  managedForbidden: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("ledger")({
        kind: "command",
        parent: "star",
        name: "ledger",
        description:
          "Inspect the sparse per-turn usage ledger for a local session without fabricating missing values.",
        fields: {
          sessionId: {
            kind: "positional",
            placeholder: "sessionId",
            description: "Session ID.",
          },
        },
        input: ledgerInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                ledger: {
                  description:
                    "Sparse per-turn usage ledger and linked quota snapshots",
                  exitCode: 0,
                  schema: ledgerOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "No session matched the given ID",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested usage ledger inspection from a managed sub-agent is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Usage ledger lookup failed due to invalid input, unexpected response, or local node error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeLedgerCommand(dependencies, input);
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id: input.sessionId,
                  message: res.message,
                });
              }
              if (res.kind === "failure") {
                if (res.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: res.code,
                    message: res.message,
                  });
                }
                return outcome.failure.requestFailed({
                  code: res.code,
                  message: res.message,
                });
              }
              return outcome.data.ledger(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  ledger: presentLocalLedgerText,
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
                  managedForbidden: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("close")({
        kind: "command",
        parent: "star",
        name: "close",
        description:
          "Close an agent session while preserving local transcripts and sparse usage ledger records.",
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID to close.",
          },
          force: {
            kind: "flag",
            longOption: "--force",
            description:
              "Force-stop any active turn and terminate its managed process before closing the session.",
          },
          keepWorktree: {
            kind: "flag",
            longOption: "--keep-worktree",
            description:
              "Retain the session's isolated worktree even if clean or containing ignored files only.",
          },
        },
        input: closeInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                closed: {
                  description: "Session closed receipt",
                  exitCode: 0,
                  schema: closeOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "Session not found",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              conflict: {
                description:
                  "Session has an active or unconfirmed turn that has not stopped",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeCloseCommand(dependencies, input);
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id: input.id,
                  message: res.message,
                });
              }
              if (res.kind === "conflict") {
                return outcome.failure.conflict({
                  code: res.code,
                  message: res.message,
                  sessionId: input.id,
                  ...(res.turnId !== undefined ? { turnId: res.turnId } : {}),
                });
              }
              return outcome.data.closed({
                session: res.session,
                worktreeRetained: res.worktreeRetained,
                ...(res.worktreePath !== undefined
                  ? { worktreePath: res.worktreePath }
                  : {}),
                ...(res.worktreeRetainedReason !== undefined
                  ? { worktreeRetainedReason: res.worktreeRetainedReason }
                  : {}),
                ...(res.worktreeRetainedDetail !== undefined
                  ? { worktreeRetainedDetail: res.worktreeRetainedDetail }
                  : {}),
                ...(res.preservedGitRef !== undefined
                  ? { preservedGitRef: res.preservedGitRef }
                  : {}),
              });
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  closed: buildCloseSuccessText,
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
                  conflict: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        payload.message,
                        "Active turn conflict.",
                      ),
                    ),
                },
              }),
            },
          };
        },
      }),

      ...define.command("kill")({
        kind: "command",
        parent: "star",
        name: "kill",
        description:
          "Force-stop any active execution on a session and close it (`close --force` equivalent).",
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID to force-stop and close.",
          },
          keepWorktree: {
            kind: "flag",
            longOption: "--keep-worktree",
            description:
              "Retain the session's isolated worktree even if clean or containing ignored files only.",
          },
        },
        input: killInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                closed: {
                  description: "Session killed/closed receipt",
                  exitCode: 0,
                  schema: closeOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "Session not found",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              conflict: {
                description:
                  "Execution could not be confirmed stopped; session and worktree retained",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeCloseCommand(dependencies, {
                id: input.id,
                force: true,
                keepWorktree: input.keepWorktree,
              });
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id: input.id,
                  message: res.message,
                });
              }
              if (res.kind === "conflict") {
                return outcome.failure.conflict({
                  code: res.code,
                  message: res.message,
                  sessionId: input.id,
                  ...(res.turnId !== undefined ? { turnId: res.turnId } : {}),
                });
              }
              return outcome.data.closed({
                session: res.session,
                worktreeRetained: res.worktreeRetained,
                ...(res.worktreePath !== undefined
                  ? { worktreePath: res.worktreePath }
                  : {}),
                ...(res.worktreeRetainedReason !== undefined
                  ? { worktreeRetainedReason: res.worktreeRetainedReason }
                  : {}),
                ...(res.worktreeRetainedDetail !== undefined
                  ? { worktreeRetainedDetail: res.worktreeRetainedDetail }
                  : {}),
                ...(res.preservedGitRef !== undefined
                  ? { preservedGitRef: res.preservedGitRef }
                  : {}),
              });
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  closed: buildCloseSuccessText,
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
                  conflict: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        payload.message,
                        "Active turn conflict.",
                      ),
                    ),
                },
              }),
            },
          };
        },
      }),

      ...define.command("gc")({
        kind: "command",
        parent: "star",
        name: "gc",
        description:
          "Evict expired idle harness workers and reclaim safe closed or orphan worktrees.",
        fields: {
          idleMs: {
            kind: "valueOption",
            longOption: "--idle-ms",
            placeholder: "ms",
            description:
              "Override idle worker eviction threshold in milliseconds.",
          },
        },
        input: gcInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                cleaned: {
                  description: "Garbage collection summary",
                  exitCode: 0,
                  schema: gcOutputSchema,
                },
              },
            },
            failures: {
              conflict: {
                description:
                  "Managed worktrees directory is owned by another node or cannot be verified",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const result = await executeGcCommand(dependencies, input);
              if (result.kind === "conflict") {
                return outcome.failure.conflict({
                  code: result.code,
                  message: result.message,
                });
              }
              return outcome.data.cleaned({
                nodeId: result.nodeId,
                observedAt: result.observedAt,
                evictedWorkerCount: result.evictedWorkerCount,
                evictedWorkerPids: result.evictedWorkerPids,
                removedWorktreePaths: result.removedWorktreePaths,
                retainedWorktreePaths: result.retainedWorktreePaths,
                ...(result.retainedWorktrees !== undefined
                  ? { retainedWorktrees: result.retainedWorktrees }
                  : {}),
                preservedGitRefs: result.preservedGitRefs,
              });
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  cleaned: (payload) => {
                    const lines: [string, ...string[]] = [
                      `GC (${payload.nodeId}): evictedWorkers=${String(payload.evictedWorkerCount)} removedWorktrees=${String(payload.removedWorktreePaths.length)} retainedWorktrees=${String(payload.retainedWorktreePaths.length)} preservedGitRefs=${String(payload.preservedGitRefs.length)}`,
                    ];
                    const retainedByPath = new Map(
                      (payload.retainedWorktrees ?? []).map((entry) => [
                        entry.path,
                        entry,
                      ]),
                    );
                    for (const p of payload.removedWorktreePaths) {
                      lines.push(`Removed: ${p}`);
                    }
                    for (const p of payload.retainedWorktreePaths) {
                      const entry = retainedByPath.get(p);
                      lines.push(
                        entry !== undefined
                          ? `Retained: ${p} (${entry.reason}: ${toSingleSafeLine(entry.detail, entry.detail)})`
                          : `Retained: ${p}`,
                      );
                    }
                    for (const r of payload.preservedGitRefs) {
                      lines.push(`PreservedGitRef: ${r}`);
                    }
                    return text.lines(lines);
                  },
                },
                failures: {
                  conflict: (payload) =>
                    text.line(
                      toSingleSafeLine(payload.message, "GC rejected."),
                    ),
                },
              }),
            },
          };
        },
      }),

      ...define.command("quota")({
        kind: "command",
        parent: "star",
        name: "quota",
        description:
          "Inspect latest native quota snapshots reported by local harnesses.",
        fields: {
          refresh: {
            kind: "flag",
            longOption: "--refresh",
            negatedLongOption: "--no-refresh",
            description:
              "Refresh native quota probes before reading snapshots.",
          },
        },
        input: quotaInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                quota: {
                  description: "Observed native quota snapshots",
                  exitCode: 0,
                  schema: quotaOutputSchema,
                },
              },
            },
            failures: {},
            handler: async ({ input, dependencies, outcome }) => {
              const result = await executeQuotaCommand(dependencies, input);
              return outcome.data.quota(result);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  quota: (payload) => {
                    const lines: [string, ...string[]] = [
                      `Quota: node=${payload.nodeId} observed=${payload.observedAt} snapshots=${String(payload.snapshots.length)}`,
                    ];
                    for (const snap of payload.snapshots) {
                      const errParts: string[] = [];
                      if (snap.authError !== undefined) {
                        errParts.push(
                          `authError=${toSingleSafeLine(snap.authError, snap.authError)}`,
                        );
                      }
                      if (snap.rateLimitError !== undefined) {
                        errParts.push(
                          `rateLimitError=${toSingleSafeLine(snap.rateLimitError, snap.rateLimitError)}`,
                        );
                      }
                      const errSuffix =
                        errParts.length > 0 ? ` ${errParts.join(" ")}` : "";
                      lines.push(
                        `Harness ${snap.harness}: observed=${snap.observedAt}${errSuffix}`,
                      );
                      for (const win of snap.windows) {
                        const parts: string[] = [
                          `  window=${win.windowKey}`,
                          `scope=${win.scope}`,
                        ];
                        if (win.provider !== undefined) {
                          parts.push(`provider=${win.provider}`);
                        }
                        if (win.pool !== undefined) {
                          parts.push(`pool=${win.pool}`);
                        }
                        if (win.windowDurationMins !== undefined) {
                          parts.push(
                            `durationMins=${String(win.windowDurationMins)}`,
                          );
                        }
                        if (win.usedPercent !== undefined) {
                          parts.push(`used=${String(win.usedPercent)}%`);
                        }
                        if (win.remainingPercent !== undefined) {
                          parts.push(
                            `remaining=${String(win.remainingPercent)}%`,
                          );
                        }
                        if (win.limited !== undefined) {
                          parts.push(`limited=${String(win.limited)}`);
                        }
                        if (win.resetsAt !== undefined) {
                          parts.push(`resetsAt=${win.resetsAt}`);
                        }
                        lines.push(parts.join(" "));
                      }
                    }
                    return text.lines(lines);
                  },
                },
                failures: {},
              }),
            },
          };
        },
      }),

      ...define.command("doctor")({
        kind: "command",
        parent: "star",
        name: "doctor",
        description:
          "Read-only node diagnostics covering harnesses, worker pool, timings, storage, and archive sync.",
        fields: {
          cwd: {
            kind: "valueOption",
            longOption: "--cwd",
            placeholder: "dir",
            description: "Working directory used when probing harnesses.",
          },
          refresh: {
            kind: "flag",
            longOption: "--refresh",
            negatedLongOption: "--no-refresh",
            description: "Re-probe local harness binaries during diagnostics.",
          },
        },
        input: doctorInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                report: {
                  description: "Node diagnostic report",
                  exitCode: 0,
                  schema: doctorOutputSchema,
                },
              },
            },
            failures: {},
            handler: async ({ input, dependencies, outcome }) => {
              const result = await executeDoctorCommand(dependencies, input);
              return outcome.data.report(result);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  report: ({ ok, diagnostics }) => {
                    const timings = Object.entries(diagnostics.phaseTimingsMs)
                      .map(([k, v]) => `${k}=${String(v)}ms`)
                      .join(" ");
                    const diskAvail =
                      diagnostics.storage.availableDiskBytes !== undefined
                        ? ` availableDiskBytes=${String(diagnostics.storage.availableDiskBytes)}`
                        : "";
                    const outboxHub =
                      diagnostics.outbox.configuredHubUrl !== undefined
                        ? ` hub=${diagnostics.outbox.configuredHubUrl}`
                        : " hub=local_only";
                    const outboxSynced =
                      diagnostics.outbox.lastSyncAt !== undefined
                        ? ` lastSyncAt=${diagnostics.outbox.lastSyncAt}`
                        : "";
                    const outboxErr =
                      diagnostics.outbox.lastSyncError !== undefined
                        ? ` lastSyncError=${toSingleSafeLine(diagnostics.outbox.lastSyncError, diagnostics.outbox.lastSyncError)}`
                        : "";
                    const lines: [string, ...string[]] = [
                      `Doctor: ok=${String(ok)} node=${diagnostics.nodeId} pid=${String(diagnostics.pid)} tracing=${String(diagnostics.tracingEnabled)}`,
                      `WorkerPool: hits=${String(diagnostics.workerPool.hits)} misses=${String(diagnostics.workerPool.misses)} evictions=${String(diagnostics.workerPool.evictions)} managed=${String(diagnostics.workerPool.managedProcesses.length)}`,
                      `PhaseTimings: ${timings || "none"}`,
                      `Storage: dbBytes=${String(diagnostics.storage.dbBytes)} blobBytes=${String(diagnostics.storage.blobBytes)}${diskAvail} capacityBlocked=${String(diagnostics.storage.capacityBlocked)} gaps=${String(diagnostics.transcriptGapsCount)}`,
                      `Outbox:${outboxHub} pendingCount=${String(diagnostics.outbox.pendingCount)} pendingBytes=${String(diagnostics.outbox.pendingBytes)} ackedCount=${String(diagnostics.outbox.ackedCount)}${outboxSynced}${outboxErr}`,
                    ];
                    for (const hub of diagnostics.outbox.hubs ?? []) {
                      const rolePart =
                        hub.isDefault === true
                          ? " default=true"
                          : " default=false";
                      const factAckPart =
                        hub.lastFactAckAt !== undefined
                          ? ` lastFactAckAt=${hub.lastFactAckAt}`
                          : "";
                      const heartbeatPart =
                        hub.lastHeartbeatAt !== undefined
                          ? ` lastHeartbeatAt=${hub.lastHeartbeatAt}`
                          : "";
                      const hubErrPart =
                        hub.lastSyncError !== undefined
                          ? ` lastSyncError=${toSingleSafeLine(hub.lastSyncError, hub.lastSyncError)}`
                          : "";
                      lines.push(
                        `OutboxHub: url=${hub.hubUrl}${rolePart} auth=${hub.authState} pendingCount=${String(hub.pendingCount)} pendingBytes=${String(hub.pendingBytes)} ackedCount=${String(hub.ackedCount)}${factAckPart}${heartbeatPart}${hubErrPart}`,
                      );
                    }
                    for (const proc of diagnostics.workerPool
                      .managedProcesses) {
                      lines.push(
                        `WorkerProcess: harness=${proc.harness} pid=${String(proc.pid)} activeSessions=${String(proc.activeSessions)}${proc.idleSince !== undefined ? ` idleSince=${proc.idleSince}` : ""}`,
                      );
                    }
                    for (const h of diagnostics.harnesses) {
                      const ver =
                        h.version !== undefined ? ` (${h.version})` : "";
                      const msg =
                        h.message !== undefined
                          ? ` — ${toSingleSafeLine(h.message, h.message)}`
                          : "";
                      lines.push(
                        `Harness ${h.harness}${ver}: ${h.status}${msg}`,
                      );
                    }
                    return text.lines(lines);
                  },
                },
                failures: {},
              }),
            },
          };
        },
      }),
    },
  });
}

/**
 * Parses and executes a CLI invocation against the `star` contract and returns
 * the process exit code (`0` on success or stdout `EPIPE`, `1` on declared failure,
 * `2` on usage failure, and `70` on unexpected runtime or write failure).
 */
export async function runCli(runtime: CliRuntime): Promise<number> {
  try {
    if (isManagedSubagentEnv(runtime.env)) {
      await runtime.write(
        formatManagedSubagentCliFailure({
          command: "star",
          argv: runtime.argv,
        }),
      );
      return 1;
    }
    const contract = createStarCliContract(runtime.identity);
    const normalizedArgs = normalizeCliArgv(runtime.argv.slice(2));
    const invocation = parseCliInvocation(contract, normalizedArgs);
    const dependencies: StarCliDependencies = {
      cwd: runtime.cwd,
      env: runtime.env,
      ...(runtime.signal !== undefined ? { signal: runtime.signal } : {}),
      ...(runtime.settleSignal !== undefined
        ? { settleSignal: runtime.settleSignal }
        : {}),
      ...(runtime.waitTimeoutMs !== undefined
        ? { waitTimeoutMs: runtime.waitTimeoutMs }
        : {}),
    };
    const result =
      invocation.kind === "parsed"
        ? await executeCli(contract, {
            invocation,
            dependencies,
            write: runtime.write,
          })
        : await executeCli(contract, {
            invocation,
            write: runtime.write,
          });
    return result.exitCode;
  } catch (error) {
    if (
      error instanceof CliWriteError &&
      error.destination === "stdout" &&
      isNodeBrokenPipe(error)
    ) {
      return 0;
    }
    try {
      await runtime.write({
        destination: "stderr",
        chunk:
          "Command execution failed; check your runtime environment or report this issue.\n",
      });
    } catch {
      // Preserve the original failure exit code even when the diagnostic stream cannot be written.
    }
    return 70;
  }
}
