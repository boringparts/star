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
} from "@star/protocol";

import type { CliCommandIdentity } from "./cli-command-identity.ts";
import {
  executeAttachmentCommand,
  executeDiagnosticsCommand,
  executeEntryCommand,
  executeExportCommand,
  executeModelsCommand,
  executeNodeCommand,
  executeNodesCommand,
  executeSessionCommand,
  executeSessionsCommand,
  executeTurnCommand,
  type HubQueryResult,
} from "./cli/handlers.ts";
import { normalizeCliArgv } from "./cli/normalize-argv.ts";
import {
  formatFailureLine,
  presentDiagnosticsText,
  presentEntryDetailText,
  presentExportText,
  presentModelsText,
  presentNodeDetailText,
  presentNodesText,
  presentSessionDetailText,
  presentSessionsText,
  presentTurnDetailText,
} from "./cli/presenters.ts";
import {
  attachmentDownloadInputSchema,
  attachmentDownloadOutputSchema,
  diagnosticsInputSchema,
  diagnosticsOutputSchema,
  entryDetailInputSchema,
  entryDetailOutputSchema,
  exportInputSchema,
  exportOutputSchema,
  hubFailurePayloadSchema,
  modelsInputSchema,
  modelsOutputSchema,
  nodeDetailInputSchema,
  nodeDetailOutputSchema,
  nodesInputSchema,
  nodesOutputSchema,
  notFoundFailurePayloadSchema,
  sessionDetailInputSchema,
  sessionDetailOutputSchema,
  sessionsInputSchema,
  sessionsOutputSchema,
  turnDetailInputSchema,
  turnDetailOutputSchema,
} from "./cli/schemas.ts";
import { toSingleSafeLine } from "./cli/text-helpers.ts";
import type { HubCliDependencies } from "./rpc/hub-client.ts";

export type CliRuntime = {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
  readonly write: WriteCliOutput;
  readonly identity: CliCommandIdentity;
};

const connectionFields = {
  hubUrl: {
    kind: "valueOption",
    longOption: "--hub-url",
    placeholder: "url",
    description: "Hub base URL (overrides STAR_HUB_URL).",
  },
  token: {
    kind: "valueOption",
    longOption: "--token",
    placeholder: "token",
    description: "Hub read-only bearer token (overrides STAR_HUB_READ_TOKEN).",
  },
} as const;

function mapHubFailure<TRequestFailed, TNotFound>(
  result: Exclude<HubQueryResult<unknown>, { readonly kind: "ok" }>,
  outcome: {
    readonly failure: {
      readonly requestFailed: (p: {
        readonly code: string;
        readonly message: string;
        readonly statusCode?: number;
      }) => TRequestFailed;
      readonly notFound?: (p: {
        readonly id: string;
        readonly code: string;
        readonly message: string;
      }) => TNotFound;
    };
  },
  resourceId?: string,
): TRequestFailed | TNotFound {
  if (
    result.code === "NOT_FOUND" &&
    outcome.failure.notFound !== undefined &&
    resourceId !== undefined
  ) {
    return outcome.failure.notFound({
      id: resourceId,
      code: result.code,
      message: result.message,
    });
  }
  return outcome.failure.requestFailed({
    code: result.code,
    message: result.message,
    ...(result.statusCode !== undefined
      ? { statusCode: result.statusCode }
      : {}),
  });
}

function createStarHubCliContract(identity: CliCommandIdentity) {
  const define = defineCli<HubCliDependencies>();

  const requestFailedDef = {
    description:
      "Hub URL, authentication, reachability, or HTTP request failed",
    exitCode: 1,
    schema: hubFailurePayloadSchema,
  } as const;

  const notFoundDef = {
    description: "Requested resource not found on the Hub",
    exitCode: 1,
    schema: notFoundFailurePayloadSchema,
  } as const;

  return define({
    root: "starHub",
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
      starHub: {
        kind: "rootGroup",
        name: identity.commandName,
        description:
          "Query archived node catalogs, quotas, sessions, transcripts, diagnostics, and export offline bundles from a star Hub.",
      },

      ...define.command("nodes")({
        kind: "command",
        parent: "starHub",
        name: "nodes",
        description:
          "List archived nodes with latest heartbeats, harness health, and native quota snapshots.",
        fields: {
          node: {
            kind: "valueOption",
            longOption: "--node",
            placeholder: "id",
            description: "Filter by node identifier.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "cursor",
            description: "Pagination cursor returned by a previous call.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description: "Maximum number of nodes per page.",
          },
          ...connectionFields,
        },
        input: nodesInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                nodes: {
                  description: "Paginated node summaries and quota snapshots",
                  exitCode: 0,
                  schema: nodesOutputSchema,
                },
              },
            },
            failures: { requestFailed: requestFailedDef },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeNodesCommand(dependencies, input);
              return res.kind === "ok"
                ? outcome.data.nodes(res.data)
                : mapHubFailure(res, outcome);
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
                success: { nodes: presentNodesText },
                failures: { requestFailed: formatFailureLine },
              }),
            },
          };
        },
      }),

      ...define.command("node")({
        kind: "command",
        parent: "starHub",
        name: "node",
        description:
          "Inspect one archived node, its catalog, quota snapshots, and sessions.",
        fields: {
          nodeId: {
            kind: "positional",
            placeholder: "nodeId",
            description: "Node identifier.",
          },
          ...connectionFields,
        },
        input: nodeDetailInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                node: {
                  description: "Node detail snapshot",
                  exitCode: 0,
                  schema: nodeDetailOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeNodeCommand(dependencies, input);
              return res.kind === "ok"
                ? outcome.data.node(res.data)
                : mapHubFailure(res, outcome, input.nodeId);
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
                success: { node: presentNodeDetailText },
                failures: {
                  notFound: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("models")({
        kind: "command",
        parent: "starHub",
        name: "models",
        description:
          "List latest reported native models across nodes and harnesses without merging providers.",
        fields: {
          node: {
            kind: "valueOption",
            longOption: "--node",
            placeholder: "id",
            description: "Filter by node identifier.",
          },
          harness: {
            kind: "valueOption",
            longOption: "--harness",
            placeholder: "harness",
            description: "Filter by harness name.",
          },
          provider: {
            kind: "valueOption",
            longOption: "--provider",
            placeholder: "provider",
            description: "Filter by provider identifier.",
          },
          model: {
            kind: "valueOption",
            longOption: "--model",
            placeholder: "model",
            description: "Filter by exact native model identifier.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "cursor",
            description: "Pagination cursor returned by a previous call.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description: "Maximum number of model entries per page.",
          },
          ...connectionFields,
        },
        input: modelsInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                models: {
                  description: "Paginated native catalog models",
                  exitCode: 0,
                  schema: modelsOutputSchema,
                },
              },
            },
            failures: { requestFailed: requestFailedDef },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeModelsCommand(dependencies, input);
              return res.kind === "ok"
                ? outcome.data.models(res.data)
                : mapHubFailure(res, outcome);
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
                success: { models: presentModelsText },
                failures: { requestFailed: formatFailureLine },
              }),
            },
          };
        },
      }),

      ...define.command("sessions")({
        kind: "command",
        parent: "starHub",
        name: "sessions",
        description:
          "List archived session summaries with server-side filtering and cursor pagination.",
        fields: {
          node: {
            kind: "valueOption",
            longOption: "--node",
            placeholder: "id",
            description: "Filter by node identifier.",
          },
          status: {
            kind: "valueOption",
            longOption: "--status",
            placeholder: "status",
            description: "Filter by derived session summary status.",
          },
          harness: {
            kind: "valueOption",
            longOption: "--harness",
            placeholder: "harness",
            description: "Filter by execution target harness.",
          },
          provider: {
            kind: "valueOption",
            longOption: "--provider",
            placeholder: "provider",
            description: "Filter by observed model provider.",
          },
          model: {
            kind: "valueOption",
            longOption: "--model",
            placeholder: "model",
            description: "Filter by native model identifier.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "cursor",
            description: "Pagination cursor returned by a previous call.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description: "Maximum number of session summaries per page.",
          },
          ...connectionFields,
        },
        input: sessionsInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                sessions: {
                  description: "Paginated lightweight session summaries",
                  exitCode: 0,
                  schema: sessionsOutputSchema,
                },
              },
            },
            failures: { requestFailed: requestFailedDef },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeSessionsCommand(dependencies, input);
              return res.kind === "ok"
                ? outcome.data.sessions(res.data)
                : mapHubFailure(res, outcome);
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
                success: { sessions: presentSessionsText },
                failures: { requestFailed: formatFailureLine },
              }),
            },
          };
        },
      }),

      ...define.command("session")({
        kind: "command",
        parent: "starHub",
        name: "session",
        description:
          "Inspect session details, requested vs observed targets, turns, tool calls, usage ledger, and transcript index.",
        fields: {
          sessionId: {
            kind: "positional",
            placeholder: "sessionId",
            description: "Session identifier.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "seq",
            description:
              "Return transcript index entries with sequence greater than cursor.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of transcript index entries to return.",
          },
          ...connectionFields,
        },
        input: sessionDetailInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                session: {
                  description: "Archived session detail",
                  exitCode: 0,
                  schema: sessionDetailOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeSessionCommand(dependencies, input);
              return res.kind === "ok"
                ? outcome.data.session(res.data)
                : mapHubFailure(res, outcome, input.sessionId);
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
                success: { session: presentSessionDetailText },
                failures: {
                  notFound: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("turn")({
        kind: "command",
        parent: "starHub",
        name: "turn",
        description:
          "Inspect a single archived turn, its tool calls, sparse usage ledger, and transcript index.",
        fields: {
          turnId: {
            kind: "positional",
            placeholder: "turnId",
            description: "Turn identifier.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "seq",
            description:
              "Return transcript index entries with sequence greater than cursor.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of transcript index entries to return.",
          },
          ...connectionFields,
        },
        input: turnDetailInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                turn: {
                  description: "Archived turn detail",
                  exitCode: 0,
                  schema: turnDetailOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTurnCommand(dependencies, input);
              return res.kind === "ok"
                ? outcome.data.turn(res.data)
                : mapHubFailure(res, outcome, input.turnId);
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
                success: { turn: presentTurnDetailText },
                failures: {
                  notFound: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("entry")({
        kind: "command",
        parent: "starHub",
        name: "entry",
        description:
          "Fetch a full transcript entry record on demand, including full content, unknown extensions, and original harness metadata.",
        fields: {
          entryId: {
            kind: "positional",
            placeholder: "entryId",
            description: "Transcript entry identifier.",
          },
          ...connectionFields,
        },
        input: entryDetailInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                entry: {
                  description: "Full transcript record",
                  exitCode: 0,
                  schema: entryDetailOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeEntryCommand(dependencies, input);
              return res.kind === "ok"
                ? outcome.data.entry(res.data)
                : mapHubFailure(res, outcome, input.entryId);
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
                success: { entry: presentEntryDetailText },
                failures: {
                  notFound: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("attachment")({
        kind: "command",
        parent: "starHub",
        name: "attachment",
        description:
          "Download an inline attachment stream on demand with byte-length and SHA-256 verification.",
        fields: {
          attachmentId: {
            kind: "positional",
            placeholder: "attachmentId",
            description: "Attachment identifier.",
          },
          out: {
            kind: "valueOption",
            longOption: "--out",
            placeholder: "file",
            description: "Destination file path for the attachment bytes.",
          },
          ...connectionFields,
        },
        input: attachmentDownloadInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                downloaded: {
                  description: "Verified inline attachment written to disk",
                  exitCode: 0,
                  schema: attachmentDownloadOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeAttachmentCommand(dependencies, input);
              return res.kind === "ok"
                ? outcome.data.downloaded(res.data)
                : mapHubFailure(res, outcome, input.attachmentId);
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
                  downloaded: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        `Attachment ${payload.attachmentId} written to ${payload.outPath} (${String(payload.byteLength)} bytes, sha256=${payload.sha256}).`,
                        "Attachment downloaded.",
                      ),
                    ),
                },
                failures: {
                  notFound: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("diagnostics")({
        kind: "command",
        parent: "starHub",
        name: "diagnostics",
        description:
          "Inspect Hub archive storage metrics alongside each node's latest reported diagnostics snapshot.",
        fields: {
          ...connectionFields,
        },
        input: diagnosticsInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                diagnostics: {
                  description: "Hub and per-node diagnostics snapshot",
                  exitCode: 0,
                  schema: diagnosticsOutputSchema,
                },
              },
            },
            failures: { requestFailed: requestFailedDef },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeDiagnosticsCommand(dependencies, input);
              return res.kind === "ok"
                ? outcome.data.diagnostics(res.data)
                : mapHubFailure(res, outcome);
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
                success: { diagnostics: presentDiagnosticsText },
                failures: { requestFailed: formatFailureLine },
              }),
            },
          };
        },
      }),

      ...define.command("export")({
        kind: "command",
        parent: "starHub",
        name: "export",
        description:
          "Stream filtered JSONL transcripts and inline attachments to a portable offline directory.",
        fields: {
          out: {
            kind: "valueOption",
            longOption: "--out",
            placeholder: "dir",
            description:
              "Output directory for transcript.jsonl and attachments.",
          },
          node: {
            kind: "valueOption",
            longOption: "--node",
            placeholder: "id",
            description: "Filter exported records by node identifier.",
          },
          session: {
            kind: "valueOption",
            longOption: "--session",
            placeholder: "sessionId",
            description: "Filter exported records by session identifier.",
          },
          from: {
            kind: "valueOption",
            longOption: "--from",
            placeholder: "iso",
            description: "Inclusive start ISO-8601 timestamp with offset.",
          },
          to: {
            kind: "valueOption",
            longOption: "--to",
            placeholder: "iso",
            description: "Inclusive end ISO-8601 timestamp with offset.",
          },
          strict: {
            kind: "flag",
            longOption: "--strict",
            description:
              "Fail if any exported record or turn indicates a transcript gap or incomplete outcome.",
          },
          ...connectionFields,
        },
        input: exportInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                exported: {
                  description: "Verified offline export bundle summary",
                  exitCode: 0,
                  schema: exportOutputSchema,
                },
              },
            },
            failures: { requestFailed: requestFailedDef },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeExportCommand(dependencies, input);
              return res.kind === "ok"
                ? outcome.data.exported({
                    ...res.data,
                    attachmentPaths: [...res.data.attachmentPaths],
                  })
                : mapHubFailure(res, outcome);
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
                success: { exported: presentExportText },
                failures: { requestFailed: formatFailureLine },
              }),
            },
          };
        },
      }),
    },
  });
}

/**
 * Parses and executes a `star-hub` CLI invocation against the contract and
 * returns the process exit code (`0` on success or stdout `EPIPE`, `1` on
 * declared failure, `2` on usage failure, and `70` on unexpected runtime or
 * write failure).
 */
export async function runCli(runtime: CliRuntime): Promise<number> {
  try {
    if (isManagedSubagentEnv(runtime.env)) {
      try {
        await runtime.write(
          formatManagedSubagentCliFailure({
            command: "star-hub",
            argv: runtime.argv,
          }),
        );
      } catch (error) {
        if (
          error instanceof CliWriteError &&
          error.destination === "stdout" &&
          isNodeBrokenPipe(error)
        ) {
          return 0;
        }
      }
      return 1;
    }
    const contract = createStarHubCliContract(runtime.identity);
    const normalizedArgs = normalizeCliArgv(runtime.argv.slice(2));
    const invocation = parseCliInvocation(contract, normalizedArgs);
    const dependencies: HubCliDependencies = {
      cwd: runtime.cwd,
      env: runtime.env,
      ...(runtime.signal !== undefined ? { signal: runtime.signal } : {}),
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
