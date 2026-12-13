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

import type { CliCommandIdentity } from "./cli-command-identity.ts";
import {
  executeCloseCommand,
  executeDoctorCommand,
  executeInvokeCommand,
  executeListCommand,
  executeStatusCommand,
  fetchModelsCatalog,
  streamSessionMilestones,
  type StarCliDependencies,
} from "./cli/handlers.ts";
import { normalizeCliArgv } from "./cli/normalize-argv.ts";
import {
  cliFailurePayloadSchema,
  closeInputSchema,
  closeOutputSchema,
  doctorInputSchema,
  doctorOutputSchema,
  invokeAcceptedOutputSchema,
  invokeCompletedOutputSchema,
  invokeInputSchema,
  listInputSchema,
  listOutputSchema,
  logsInputSchema,
  milestoneRecordSchema,
  modelsInputSchema,
  modelsOutputSchema,
  notFoundFailurePayloadSchema,
  sessionStatusOutputSchema,
  statusInputSchema,
  turnStatusOutputSchema,
} from "./cli/schemas.ts";
import { toSafeTextLines, toSingleSafeLine } from "./cli/text-helpers.ts";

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
        list: "{left}, {right}",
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
              return outcome.data.catalog({
                ...catalog,
                archiveMode: "local_only",
              });
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable v3 envelope JSON",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  catalog: (payload) => {
                    const lines: [string, ...string[]] = [
                      `Node: ${payload.nodeId} | Archive: local-only (no Hub configured)`,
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
            description: "Workspace isolation mode.",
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
            handler: async ({ input, dependencies, outcome }) => {
              const result = await executeInvokeCommand(dependencies, input);
              if (result.kind === "rejected") {
                if (result.statusCode === 403) {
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
                });
              }

              if (result.kind === "accepted_detached") {
                return outcome.data.accepted({
                  sessionId: result.session.sessionId,
                  turnId: result.turn.turnId,
                  status: result.turn.status,
                  executionTarget: result.session.executionTarget,
                  effortSelection: result.session.effortSelection,
                  archiveMode: result.session.archiveMode,
                  idempotentReplay: result.idempotentReplay,
                });
              }

              if (result.kind === "completed") {
                return outcome.data.completed({
                  sessionId: result.session.sessionId,
                  turnId: result.turn.turnId,
                  status: "completed",
                  executionTarget: result.session.executionTarget,
                  effortSelection: result.session.effortSelection,
                  ...(result.turn.observedTarget !== undefined
                    ? { observedTarget: result.turn.observedTarget }
                    : {}),
                  ...(result.turn.resultText !== undefined
                    ? { resultText: result.turn.resultText }
                    : {}),
                  archiveMode: result.session.archiveMode,
                  idempotentReplay: result.idempotentReplay,
                });
              }

              const fallbackMessage =
                result.turn.status === "unknown"
                  ? "Turn status is 'unknown' after daemon restart; verification required."
                  : result.turn.status === "running" ||
                      result.turn.status === "stopping"
                    ? `Turn interrupt requested; current status is '${result.turn.status}'.`
                    : `Turn settled with status '${result.turn.status}'.`;

              return outcome.failure.turnFailed({
                code: result.turn.error?.code ?? result.turn.status,
                message: result.turn.error?.message ?? fallbackMessage,
                sessionId: result.session.sessionId,
                turnId: result.turn.turnId,
                status: result.turn.status,
                ...(result.turn.error !== undefined
                  ? { error: result.turn.error }
                  : {}),
              });
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable v3 envelope JSON",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  accepted: (payload) =>
                    text.lines([
                      `Session: ${payload.sessionId} | Turn: ${payload.turnId} | Status: ${payload.status}`,
                      `Target: ${payload.executionTarget.harness}/${payload.executionTarget.model} (${payload.effortSelection}) | Archive: ${payload.archiveMode}`,
                    ]),
                  completed: (payload) => {
                    const header = `Session: ${payload.sessionId} | Turn: ${payload.turnId} | Status: completed | Archive: ${payload.archiveMode}`;
                    const replyLines = toSafeTextLines(
                      payload.resultText,
                      "(No text result returned.)",
                    );
                    return text.lines([header, ...replyLines]);
                  },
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
                    text.line(
                      toSingleSafeLine(
                        `Turn ${payload.turnId ?? ""} (${payload.status ?? "failed"}): ${payload.message}`,
                        "Turn failed.",
                      ),
                    ),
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
            },
            handler: async ({ input, dependencies, outcome }) => {
              const result = await executeStatusCommand(dependencies, input.id);
              if (result.kind === "not_found") {
                return outcome.failure.notFound({
                  id: input.id,
                  message: `No session or turn found for '${input.id}'.`,
                });
              }
              if (result.kind === "turn") {
                return outcome.data.turn({
                  kind: "turn",
                  session: result.session,
                  turn: result.turn,
                  toolCallsCount: result.toolCallsCount,
                });
              }
              return outcome.data.session({
                kind: "session",
                session: result.session,
                ...(result.latestTurn !== undefined
                  ? { latestTurn: result.latestTurn }
                  : {}),
                toolCallsCount: result.toolCallsCount,
                transcriptGapsCount: result.transcriptGapsCount,
              });
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable v3 envelope JSON",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  session: (payload) => {
                    const lines: [string, ...string[]] = [
                      `Session ${payload.session.sessionId}: summary=${payload.session.summaryStatus} lifecycle=${payload.session.lifecycle} turns=${String(payload.session.turnCount)} archive=${payload.session.archiveMode}`,
                      `Target: ${payload.session.executionTarget.harness}/${payload.session.executionTarget.model} (${payload.session.effortSelection})`,
                      `Workspace: mode=${payload.session.workspace.mode} cwd=${payload.session.workspace.effectiveCwd}`,
                    ];
                    if (payload.latestTurn !== undefined) {
                      lines.push(
                        `Latest Turn ${payload.latestTurn.turnId}: ${payload.latestTurn.status}`,
                      );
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
                    const lines: [string, ...string[]] = [
                      `Turn ${payload.turn.turnId} (session ${payload.session.sessionId}): status=${payload.turn.status}`,
                      `Target: ${payload.turn.requestedTarget.harness}/${payload.turn.requestedTarget.model} (${payload.turn.effortSelection})`,
                    ];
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
            failures: {},
            handler: async ({ input, dependencies, outcome }) => {
              const list = await executeListCommand(dependencies, input);
              return outcome.data.sessions({ items: [...list.items] });
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable v3 envelope JSON",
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
                        `${s.sessionId}  ${s.summaryStatus}  ${s.executionTarget.harness}/${s.executionTarget.model}  turns=${String(s.turnCount)}  archive=${s.archiveMode}`,
                    );
                    const first = lines[0]!;
                    return text.lines([first, ...lines.slice(1)]);
                  },
                },
                failures: {},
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
          "Read structured milestone summaries for a session or stream live milestones via local SSE.",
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
            description: "Number of most recent milestones to replay.",
          },
          follow: {
            kind: "flag",
            longOption: "--follow",
            shortAlias: "-f",
            description: "Follow live milestone updates over local SSE.",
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
            },
            failures: {
              notFound: {
                description: "Session or turn not found",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
            },
            handler: async function* ({ input, dependencies, outcome }) {
              for await (const item of streamSessionMilestones(dependencies, {
                id: input.id,
                tail: input.tail !== undefined ? Number(input.tail) : 50,
                follow: input.follow,
              })) {
                if (item.kind === "not_found") {
                  return outcome.failure.notFound({
                    id: input.id,
                    message: `No session or turn found for '${input.id}'.`,
                  });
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
                description: "Machine-readable v3 JSONL stream",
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
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
                },
                terminal: () => text.silent,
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
                description: "Machine-readable v3 envelope JSON",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  closed: (payload) =>
                    text.line(
                      `Session ${payload.session.sessionId} closed (lifecycle=${payload.session.lifecycle}, archive=${payload.session.archiveMode}).`,
                    ),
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

      ...define.command("doctor")({
        kind: "command",
        parent: "star",
        name: "doctor",
        description:
          "Read-only node diagnostics covering harnesses, worker pool, timings, and storage.",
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
                description: "Machine-readable v3 envelope JSON",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  report: ({ ok, diagnostics }) => {
                    const lines: [string, ...string[]] = [
                      `Doctor: ok=${String(ok)} node=${diagnostics.nodeId} pid=${String(diagnostics.pid)} tracing=${String(diagnostics.tracingEnabled)}`,
                      `WorkerPool: hits=${String(diagnostics.workerPool.hits)} misses=${String(diagnostics.workerPool.misses)} evictions=${String(diagnostics.workerPool.evictions)} managed=${String(diagnostics.workerPool.managedProcesses.length)}`,
                      `Storage: dbBytes=${String(diagnostics.storage.dbBytes)} blobBytes=${String(diagnostics.storage.blobBytes)} capacityBlocked=${String(diagnostics.storage.capacityBlocked)} gaps=${String(diagnostics.transcriptGapsCount)}`,
                    ];
                    for (const h of diagnostics.harnesses) {
                      const ver =
                        h.version !== undefined ? ` (${h.version})` : "";
                      lines.push(`Harness ${h.harness}${ver}: ${h.status}`);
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
