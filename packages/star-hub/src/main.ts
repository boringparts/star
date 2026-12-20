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
  DEFAULT_MILESTONES_TAIL,
  formatManagedSubagentCliFailure,
  isManagedSubagentEnv,
  MAX_MILESTONES_TAIL,
} from "@star/protocol";

import type { CliCommandIdentity } from "./cli-command-identity.ts";
import {
  executeAttachmentCommand,
  executeDiagnosticsCommand,
  executeDispatchedCommand,
  executeEntryCommand,
  executeExecutionEventsCommand,
  executeExportCommand,
  executeLedgerCommand,
  executeModelsCommand,
  executeNodeCommand,
  executeNodesCommand,
  executeQuotasCommand,
  executeSessionCommand,
  executeSessionHistoryCommand,
  executeSessionsCommand,
  executeTicketChangesCommand,
  executeTicketsExportCommand,
  executeTicketsExportGraphCommand,
  executeTicketsGraphsCommand,
  executeTicketsHistoryCommand,
  executeTicketsListCommand,
  executeTicketsObservationDetailCommand,
  executeTicketsObservationsCommand,
  executeToolCommand,
  executeToolHistoryCommand,
  executeToolsCommand,
  executeTranscriptCommand,
  executeTurnCommand,
  executeTurnHistoryCommand,
  executeTurnsCommand,
  streamHubMilestones,
  type HubQueryResult,
} from "./cli/handlers.ts";
import {
  formatFailureLine,
  presentDiagnosticsText,
  presentDispatchedText,
  presentEntryDetailText,
  presentExecutionEventsText,
  presentExportText,
  presentLedgerText,
  presentMilestoneLine,
  presentModelsText,
  presentNodeDetailText,
  presentNodesText,
  presentQuotasText,
  presentSessionDetailText,
  presentSessionHistoryText,
  presentSessionsText,
  presentTicketChangesText,
  presentTicketsExportText,
  presentTicketsGraphsText,
  presentTicketsHistoryText,
  presentTicketsListText,
  presentTicketsObservationDetailText,
  presentTicketsObservationsText,
  presentToolDetailText,
  presentToolHistoryText,
  presentToolsText,
  presentTranscriptText,
  presentTurnDetailText,
  presentTurnHistoryText,
  presentTurnsText,
} from "./cli/presenters.ts";
import {
  attachmentDownloadInputSchema,
  attachmentDownloadOutputSchema,
  diagnosticsInputSchema,
  diagnosticsOutputSchema,
  dispatchedInputSchema,
  dispatchedOutputSchema,
  entryDetailInputSchema,
  entryDetailOutputSchema,
  executionEventsInputSchema,
  executionEventsOutputSchema,
  exportInputSchema,
  exportOutputSchema,
  hubFailurePayloadSchema,
  ledgerInputSchema,
  ledgerOutputSchema,
  logsInputSchema,
  milestoneRecordSchema,
  modelsInputSchema,
  modelsOutputSchema,
  nodeDetailInputSchema,
  nodeDetailOutputSchema,
  nodesInputSchema,
  nodesOutputSchema,
  notFoundFailurePayloadSchema,
  quotasInputSchema,
  quotasOutputSchema,
  sessionDetailInputSchema,
  sessionDetailOutputSchema,
  sessionHistoryInputSchema,
  sessionHistoryOutputSchema,
  sessionsInputSchema,
  sessionsOutputSchema,
  ticketChangesInputSchema,
  ticketChangesOutputSchema,
  ticketsExportGraphInputSchema,
  ticketsExportGraphOutputSchema,
  ticketsExportInputSchema,
  ticketsExportOutputSchema,
  ticketsGraphsInputSchema,
  ticketsGraphsOutputSchema,
  ticketsHistoryInputSchema,
  ticketsHistoryOutputSchema,
  ticketsListInputSchema,
  ticketsListOutputSchema,
  ticketsObservationDetailInputSchema,
  ticketsObservationDetailOutputSchema,
  ticketsObservationsInputSchema,
  ticketsObservationsOutputSchema,
  toolHistoryInputSchema,
  toolHistoryOutputSchema,
  toolInputSchema,
  toolOutputSchema,
  toolsInputSchema,
  toolsOutputSchema,
  transcriptInputSchema,
  transcriptOutputSchema,
  turnDetailInputSchema,
  turnDetailOutputSchema,
  turnHistoryInputSchema,
  turnHistoryOutputSchema,
  turnsInputSchema,
  turnsOutputSchema,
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
    description:
      "Hub http(s) base URL (overrides STAR_HUB_READ_URL; invalid values fail without fallback).",
  },
  token: {
    kind: "valueOption",
    longOption: "--token",
    placeholder: "token",
    description:
      "Hub read-only bearer token (overrides STAR_HUB_READ_TOKEN; ingest tokens return HTTP 403).",
  },
} as const;

function mapHubFailure<TRequestFailed, TNotFound, TConflict = never>(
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
      readonly conflict?: (p: {
        readonly code: string;
        readonly message: string;
        readonly statusCode?: number;
      }) => TConflict;
    };
  },
  resourceId?: string,
): TRequestFailed | TNotFound | TConflict {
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
  if (result.statusCode === 409 && outcome.failure.conflict !== undefined) {
    return outcome.failure.conflict({
      code: result.code,
      message: result.message,
      statusCode: result.statusCode,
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
      "Hub URL, auth (401/403), validation (400/422), reachability, filesystem, or strict export check failed",
    exitCode: 1,
    schema: hubFailurePayloadSchema,
  } as const;

  const notFoundDef = {
    description: "Requested resource not found on the Hub (code: NOT_FOUND)",
    exitCode: 1,
    schema: notFoundFailurePayloadSchema,
  } as const;

  const conflictDef = {
    description:
      "Requested resource exists in the session but conflicts with the requested scope (HTTP 409)",
    exitCode: 1,
    schema: hubFailurePayloadSchema,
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
        supplement: "Notes",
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
      description: text.line(
        "Inspect command directories (--schema), command summaries (<cmd> --schema), or JSON schemas (--schema=input|success:structured|failures:structured|records:structured|wire:structured).",
      ),
    }),
    usageFailureExitCode: 2,
    commands: {
      starHub: {
        kind: "rootGroup",
        name: identity.commandName,
        description:
          "Standalone read-only CLI to query archived node catalogs, quotas, sessions, transcripts, diagnostics, and export offline bundles from a star Hub.",
        helpSupplement: text.lines([
          "Standalone read-only query client: requires no local star daemon, local node configuration, or coding harnesses.",
          "Connection and token scope: --hub-url <url> overrides STAR_HUB_READ_URL (http:// or https:// base URL without credentials, query string, or fragment) and --token <token> overrides STAR_HUB_READ_TOKEN; explicit overrides never fall back to environment variables on invalid or unreachable values. Use a read-only token, not a node ingest token (STAR_HUB_INGEST_TOKEN returns HTTP 403 FORBIDDEN); active bearer tokens are redacted ([REDACTED]) in failure diagnostics.",
          'Managed sub-agent guard & error layering: when STAR_MANAGED=1 or true, every invocation (including --help, --version, and --schema) fails before option parsing with exit code 1 (MANAGED_RECURSION_FORBIDDEN, structured JSON on stderr). Invalid options/arguments emit structured usageFailure JSON (schemaVersion "3") on stderr and exit 2 even when --output text is set; runtime errors follow the selected --output mode (structured JSON or human-readable text with Next: guidance) on stderr and exit 1.',
          "Snapshot freshness, output & schema discovery: queries return each node's last acknowledged archive/heartbeat snapshot rather than live daemon state (local_only sessions and pending archive uploads not yet acknowledged by this Hub are absent). Output defaults to structured JSON (--output structured); pass --output text for human-readable output. For contracts, root --schema returns the command directory, <cmd> --schema returns a command summary, and `--schema=input`, `--schema=success:structured`, `--schema=failures:structured`, or `--schema=wire:structured` inspects exact schemas (for streaming `logs`, use `--schema=records:structured` for milestone items and `--schema=wire:structured` for the full stream format).",
        ]),
      },

      ...define.command("nodes")({
        kind: "command",
        parent: "starHub",
        name: "nodes",
        description:
          "List archived nodes with last acknowledged heartbeats, merged harness health, and latest native quota snapshots.",
        helpSupplement: text.lines([
          "Reflects each node's last acknowledged heartbeat, catalog/diagnostics timestamps, merged harness health, and advisory quota snapshots (quotas do not imply dispatch permission).",
          "Pagination uses opaque nextCursor strings sorted ascending by nodeId (server default limit=50, max 1000). Empty results succeed with exit code 0.",
        ]),
        fields: {
          node: {
            kind: "valueOption",
            longOption: "--node",
            placeholder: "id",
            description: "Filter by exact node identifier.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Opaque nextCursor string returned by a previous nodes call.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of nodes per page (1-1000; server default: 50).",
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
          "Inspect one archived node's latest heartbeat, reported catalog, diagnostics snapshot, quota snapshots, and archived sessions.",
        helpSupplement: text.lines([
          "Combines the node's last acknowledged catalog and diagnostics snapshots, Hub-merged harness health, latest per-harness quota snapshots, and sessions archived to this Hub for <nodeId> (sorted by createdAt descending).",
          "Exits 1 (notFound / NOT_FOUND) if neither node reports nor archived sessions exist for <nodeId>.",
        ]),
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
          "List latest reported native models across archived node catalogs without merging providers.",
        helpSupplement: text.lines([
          "Reflects each node's latest acknowledged catalog snapshot (catalogObservedAt); entries from different providers or nodes remain separate.",
          "Pagination uses opaque nextCursor strings sorted by nodeId, harness, provider, model (server default limit=50, max 1000). Empty results succeed with exit code 0.",
        ]),
        fields: {
          node: {
            kind: "valueOption",
            longOption: "--node",
            placeholder: "id",
            description: "Filter by exact node identifier.",
          },
          harness: {
            kind: "valueOption",
            longOption: "--harness",
            placeholder: "harness",
            description: "Filter by exact harness name.",
          },
          provider: {
            kind: "valueOption",
            longOption: "--provider",
            placeholder: "provider",
            description: "Filter by exact provider identifier.",
          },
          model: {
            kind: "valueOption",
            longOption: "--model",
            placeholder: "model",
            description:
              "Filter by exact native model identifier (preserves multi-slash IDs).",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Opaque nextCursor string returned by a previous models call.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of model entries per page (1-1000; server default: 50).",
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
              text: execution.text({
                description: "Human-readable English text",
                success: { models: presentModelsText },
                failures: { requestFailed: formatFailureLine },
              }),
            },
          };
        },
      }),

      ...define.command("quotas")({
        kind: "command",
        parent: "starHub",
        name: "quotas",
        description:
          "List archived historical quota snapshots ordered by observation time without implying dispatch permission.",
        helpSupplement: text.lines([
          "Returns all archived quota snapshots matching optional node, harness, and closed [from, to] observedAt filters ordered ascending by observedAt then snapshotId (server default limit=50, max 1000).",
          "Preserves reported window scopes (including scope=unknown), limits, errors, and reset times while leaving unreported fields omitted; quota snapshots are advisory history only and do not imply dispatch permission.",
          "Time filters --from and --to require an explicit timezone offset (Z or +-HH:MM) and require from <= to. Pass nextCursor via --cursor verbatim to continue.",
        ]),
        examples: [
          {
            input: {
              node: "node-a",
              harness: "codex",
              from: "2026-12-01T00:00:00Z",
              to: "2026-12-01T23:59:59+00:00",
              limit: "50",
            },
          },
          {
            input: {
              node: "node-a",
            },
            outputMode: "text",
          },
        ],
        fields: {
          node: {
            kind: "valueOption",
            longOption: "--node",
            placeholder: "id",
            description: "Filter by exact node identifier.",
          },
          harness: {
            kind: "valueOption",
            longOption: "--harness",
            placeholder: "harness",
            description: "Filter by exact harness name.",
          },
          from: {
            kind: "valueOption",
            longOption: "--from",
            placeholder: "iso",
            description:
              "Inclusive start ISO-8601 timestamp with explicit offset (Z or +-HH:MM), matched on snapshot observedAt.",
          },
          to: {
            kind: "valueOption",
            longOption: "--to",
            placeholder: "iso",
            description:
              "Inclusive end ISO-8601 timestamp with explicit offset (Z or +-HH:MM), matched on snapshot observedAt (requires from <= to).",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Opaque nextCursor string returned by a previous quotas call.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of quota snapshots per page (1-1000; server default: 50).",
          },
          ...connectionFields,
        },
        input: quotasInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                quotas: {
                  description:
                    "Paginated historical advisory quota snapshots ordered by observedAt ascending",
                  exitCode: 0,
                  schema: quotasOutputSchema,
                },
              },
            },
            failures: { requestFailed: requestFailedDef },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeQuotasCommand(dependencies, input);
              return res.kind === "ok"
                ? outcome.data.quotas(res.data)
                : mapHubFailure(res, outcome);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { quotas: presentQuotasText },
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
          "List archived session summaries with server-side filtering and opaque cursor pagination.",
        helpSupplement: text.lines([
          "Lists only sessions archived to this Hub (local_only sessions and pending archive uploads not yet acknowledged by this Hub do not appear). Summaries omit turns, tool calls, and transcript bodies.",
          "Filter semantics: --harness matches executionTarget.harness; --model matches executionTarget.model or session observedTarget.model; --provider matches session observedTarget.provider when reported, falling back to archived turns' observedTarget.provider only when the session has no observedTarget.provider (sessions with no reported observed provider do not match --provider).",
          "Pagination uses opaque nextCursor strings sorted by createdAt descending then sessionId ascending (server default limit=50, max 1000).",
        ]),
        examples: [
          {
            input: {
              node: "node-a",
              status: "lost",
              limit: "20",
            },
          },
        ],
        fields: {
          node: {
            kind: "valueOption",
            longOption: "--node",
            placeholder: "id",
            description: "Filter by exact node identifier.",
          },
          status: {
            kind: "valueOption",
            longOption: "--status",
            placeholder: "status",
            description: "Filter by derived archived session summary status.",
          },
          harness: {
            kind: "valueOption",
            longOption: "--harness",
            placeholder: "harness",
            description: "Filter by requested executionTarget.harness.",
          },
          provider: {
            kind: "valueOption",
            longOption: "--provider",
            placeholder: "provider",
            description:
              "Filter by session observedTarget.provider when reported; falls back to archived turns' observedTarget.provider only when the session reports none.",
          },
          model: {
            kind: "valueOption",
            longOption: "--model",
            placeholder: "model",
            description:
              "Filter by native model ID (matches executionTarget.model or observedTarget.model).",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Opaque nextCursor string returned by a previous sessions call.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of session summaries per page (1-1000; server default: 50).",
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
              text: execution.text({
                description: "Human-readable English text",
                success: { sessions: presentSessionsText },
                failures: { requestFailed: formatFailureLine },
              }),
            },
          };
        },
      }),

      ...define.command("turns")({
        kind: "command",
        parent: "starHub",
        name: "turns",
        description:
          "List compact paginated archived turn summaries for a session in ascending turn order.",
        helpSupplement: text.lines([
          "Pagination uses opaque nextCursor strings ordered ascending by turnSeq (server default limit=50, max 1000). Pass nextCursor via --cursor verbatim to continue.",
          "Summaries omit prompt/result bodies, transcripts, tool calls, milestones, and usage ledgers; inspect a single turn with star-hub turn <turnId>. Exits 1 (notFound / NOT_FOUND) if the session is absent on this Hub.",
        ]),
        examples: [
          {
            input: {
              sessionId: "ses_1",
              limit: "50",
            },
          },
        ],
        fields: {
          sessionId: {
            kind: "positional",
            placeholder: "sessionId",
            description: "Session identifier.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Opaque nextCursor string returned by a previous turns call.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of turn summaries per page (1-1000; server default: 50).",
          },
          ...connectionFields,
        },
        input: turnsInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                turns: {
                  description: "Paginated lightweight turn summaries",
                  exitCode: 0,
                  schema: turnsOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTurnsCommand(dependencies, input);
              return res.kind === "ok"
                ? outcome.data.turns({
                    sessionId: res.data.sessionId,
                    items: [...res.data.items],
                    ...(res.data.nextCursor !== undefined
                      ? { nextCursor: res.data.nextCursor }
                      : {}),
                  })
                : mapHubFailure(res, outcome, input.sessionId);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { turns: presentTurnsText },
                failures: {
                  notFound: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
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
          "Inspect an archived session overview, latest turn summary, record counts, and gap count without embedded history arrays.",
        helpSupplement: text.lines([
          "Returns only the archived session object, nodeLastHeartbeatAt, a compact latestTurn summary (omitted for empty sessions), turnsCount, and aggregate counts (toolCallsCount, transcriptEntriesCount, transcriptGapsCount, milestonesCount including session-level null-turnId milestones, usageLedgerCount).",
          "Reflects acknowledged archive snapshots only and never infers live node execution state; never embeds turns, toolCalls, milestones, usageLedger, or transcriptEntries arrays.",
          "Drill down with returned IDs via `star-hub session-history <sessionId>`, `star-hub dispatched <sessionId>`, `star-hub turns <sessionId>`, `star-hub turn <turnId>`, `star-hub logs <sessionId>`, `star-hub ledger <sessionId>`, `star-hub tools <sessionId>`, `star-hub transcript <sessionId>`, and `star-hub ticket-changes <sessionId>`. Exits 1 (notFound / NOT_FOUND) if absent on this Hub.",
        ]),
        examples: [
          {
            input: {
              sessionId: "ses_1",
            },
          },
          {
            input: {
              sessionId: "ses_1",
            },
            outputMode: "text",
          },
        ],
        fields: {
          sessionId: {
            kind: "positional",
            placeholder: "sessionId",
            description: "Session identifier.",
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

      ...define.command("sessionHistory")({
        kind: "command",
        parent: "starHub",
        name: "session-history",
        description:
          "List archived session_state and independent worktree_reclamation facts for a session in ascending observation order.",
        helpSupplement: text.lines([
          "Returns each acknowledged session_state observation and independent worktree_reclamation fact with its own factId, nodeId, observedAt, contentSha256, subject, and payload.",
          "Pagination uses opaque nextCursor strings ordered ascending by observedAt then factId (server default limit=50, max 1000). Pass nextCursor via --cursor verbatim to continue.",
          "Reflects acknowledged archive facts only, preserves close snapshots separately from later worktree reclamation, and exits 1 (notFound / NOT_FOUND) if neither session state nor session events exist on this Hub.",
        ]),
        examples: [
          {
            input: {
              sessionId: "ses_1",
              limit: "50",
            },
          },
          {
            input: {
              sessionId: "ses_1",
            },
            outputMode: "text",
          },
        ],
        fields: {
          sessionId: {
            kind: "positional",
            placeholder: "sessionId",
            description: "Session identifier.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Opaque nextCursor string returned by a previous session-history call.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of session history facts per page (1-1000; server default: 50).",
          },
          ...connectionFields,
        },
        input: sessionHistoryInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                sessionHistory: {
                  description:
                    "Paginated archived session_state and worktree_reclamation facts",
                  exitCode: 0,
                  schema: sessionHistoryOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeSessionHistoryCommand(
                dependencies,
                input,
              );
              return res.kind === "ok"
                ? outcome.data.sessionHistory(res.data)
                : mapHubFailure(res, outcome, input.sessionId);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { sessionHistory: presentSessionHistoryText },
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
          "Inspect a single archived turn (targets, status, prompt, result or error), static session context, and per-turn record counts.",
        helpSupplement: text.lines([
          "Returns static sessionContext (omitting summaryStatus, latestTurnId, and latestTurnStatus so inspecting an earlier turn never mixes in latest-turn state), nodeLastHeartbeatAt, the single archived turn (including daemonVersion, replyDeliveryStatus, observationGaps, promptText, resultText, error, and hasTranscriptGap), and per-turn counts.",
          "Reflects acknowledged Hub archive snapshots only (excludes unconfirmed node-local state) and never infers live node execution state; never embeds toolCalls, milestones, usageLedger, or transcriptEntries arrays.",
          "Drill down with returned IDs via `star-hub turn-history <turnId>`, `star-hub dispatched <turnId>`, `star-hub logs <turnId>`, `star-hub ledger <turnId>`, `star-hub tools <turnId>`, `star-hub transcript <turnId>`, `star-hub ticket-changes <turnId>`, and `star-hub session <sessionId>`. Exits 1 (notFound / NOT_FOUND) if absent on this Hub.",
        ]),
        examples: [
          {
            input: {
              turnId: "trn_1",
            },
          },
          {
            input: {
              turnId: "trn_1",
            },
            outputMode: "text",
          },
        ],
        fields: {
          turnId: {
            kind: "positional",
            placeholder: "turnId",
            description: "Turn identifier.",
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

      ...define.command("turnHistory")({
        kind: "command",
        parent: "starHub",
        name: "turn-history",
        description:
          "List paginated append-only archived turn observations for a turn in ascending observedAt order.",
        helpSupplement: text.lines([
          "Lists every acknowledged turn_observation fact archived on this Hub for <turnId>, ordered ascending by observedAt then factId (server default limit=50, max 1000). Pass nextCursor via --cursor verbatim to continue.",
          "Shows only observations acknowledged by this Hub (unconfirmed node-local records or pending uploads are absent). Late observations remain visible here without regressing current turn status returned by `star-hub turn <turnId>`.",
          "Exits 1 (notFound / NOT_FOUND) if the turn is absent on this Hub.",
        ]),
        examples: [
          {
            input: {
              turnId: "trn_1",
              limit: "50",
            },
          },
          {
            input: {
              turnId: "trn_1",
            },
            outputMode: "text",
          },
        ],
        fields: {
          turnId: {
            kind: "positional",
            placeholder: "turnId",
            description: "Turn identifier.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Opaque nextCursor string returned by a previous turn-history call.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of turn observations per page (1-1000; server default: 50).",
          },
          ...connectionFields,
        },
        input: turnHistoryInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                turnHistory: {
                  description:
                    "Paginated append-only archived turn observations",
                  exitCode: 0,
                  schema: turnHistoryOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTurnHistoryCommand(dependencies, input);
              return res.kind === "ok"
                ? outcome.data.turnHistory(res.data)
                : mapHubFailure(res, outcome, input.turnId);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { turnHistory: presentTurnHistoryText },
                failures: {
                  notFound: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("dispatched")({
        kind: "command",
        parent: "starHub",
        name: "dispatched",
        description:
          "List child sessions and turns dispatched by a parent session or turn in ascending observation order.",
        helpSupplement: text.lines([
          "Routes by ID prefix (`ses_` checks sessions first, `trn_` checks turns first) and lists acknowledged nested-dispatch relationships recorded on this Hub, ordered ascending by observedAt, childSessionId, then childTurnId (server default limit=50, max 1000). Pass nextCursor via --cursor verbatim to continue.",
          "Shows only dual-archived same-Hub dispatch relationships; local-only parents or children are never indexed on the Hub. Each item includes childArchived to indicate whether the child session or turn body has already arrived on this Hub.",
          "Exits 1 (notFound / NOT_FOUND) if neither the parent record nor any dispatch index entry exists on this Hub.",
        ]),
        examples: [
          {
            input: {
              id: "ses_1",
              limit: "50",
            },
          },
          {
            input: {
              id: "trn_1",
            },
            outputMode: "text",
          },
        ],
        fields: {
          id: {
            kind: "positional",
            placeholder: "sessionId|turnId",
            description: "Parent session or turn identifier.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Opaque nextCursor string returned by a previous dispatched call.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of dispatched entries per page (1-1000; server default: 50).",
          },
          ...connectionFields,
        },
        input: dispatchedInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                dispatched: {
                  description:
                    "Paginated nested dispatch relationships for a parent session or turn",
                  exitCode: 0,
                  schema: dispatchedOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeDispatchedCommand(dependencies, input);
              return res.kind === "ok"
                ? outcome.data.dispatched(res.data)
                : mapHubFailure(res, outcome, input.id);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { dispatched: presentDispatchedText },
                failures: {
                  notFound: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("ledger")({
        kind: "command",
        parent: "starHub",
        name: "ledger",
        description:
          "Inspect archived sparse usage ledger entries for a session or turn with opaque cursor pagination.",
        helpSupplement: text.lines([
          "Lists directly observed usage ledger records for a session ID or turn ID sorted by observedAt ascending then ledgerId ascending (server default limit=50, max 1000).",
          "Preserves native token breakdowns (including cached and reasoning counts), currency and cost source, incomplete markers, and per-page linked quota snapshots without fabricating missing values or multiplying rows by transcript length.",
          "Queries only archived Hub data and remains usable after the originating node stops. Exits 1 (notFound / NOT_FOUND) if the target session or turn is absent on this Hub.",
        ]),
        examples: [
          {
            input: {
              id: "ses_1",
              limit: "50",
            },
          },
          {
            input: {
              id: "trn_1",
            },
            outputMode: "text",
          },
        ],
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID or turn ID.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Opaque nextCursor string returned by a previous ledger call.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of usage ledger entries per page (1-1000; server default: 50).",
          },
          ...connectionFields,
        },
        input: ledgerInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                ledger: {
                  description:
                    "Paginated archived sparse usage ledger entries and per-page linked quota snapshots",
                  exitCode: 0,
                  schema: ledgerOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeLedgerCommand(dependencies, input);
              return res.kind === "ok"
                ? outcome.data.ledger(res.data)
                : mapHubFailure(res, outcome, input.id);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { ledger: presentLedgerText },
                failures: {
                  notFound: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("logs")({
        kind: "command",
        parent: "starHub",
        name: "logs",
        description: "Read archived milestone summaries for a session or turn.",
        helpSupplement: text.lines([
          "Archived-only replay: reads milestones acknowledged by this Hub in ascending sequence order; never streams live daemon events or claims harness liveness.",
          `Filtering order: scope (<sessionId | turnId>) -> \`--after-seq <seq>\` (strictly \`sequence > seq\`) -> \`--tail <n>\` (1..${MAX_MILESTONES_TAIL.toLocaleString("en-US")}). Omitting both \`--tail\` and \`--after-seq\` replays up to the latest ${String(DEFAULT_MILESTONES_TAIL)} milestones; passing \`--after-seq\` without \`--tail\` streams all matching milestones above \`seq\`.`,
          "Session-scoped queries include session-level milestones with no turnId (such as session.created and session.closed). Turn-scoped queries include only milestones belonging to that turn.",
          "Structured mode emits JSONL stream frames (`record` with variant `milestone`, followed by one `streamSuccess` on normal completion, including 0 matches; errors leave already-written lines intact without `streamSuccess`). Text mode prints `[seq=<n>]` lines with no JSON trailer.",
          "Schema discovery: `--schema=success:structured` describes stream delivery only; inspect milestone record schemas with `--schema=records:structured` and full stream frame schemas with `--schema=wire:structured`.",
        ]),
        examples: [
          {
            input: {
              id: "ses_1",
              tail: "50",
            },
          },
          {
            input: {
              id: "trn_1",
              afterSeq: "12",
            },
            outputMode: "text",
          },
        ],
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
            description: `Number of most recent archived milestones to replay (1..${MAX_MILESTONES_TAIL.toLocaleString("en-US")}, defaults to ${String(DEFAULT_MILESTONES_TAIL)} unless --after-seq is set).`,
          },
          afterSeq: {
            kind: "valueOption",
            longOption: "--after-seq",
            placeholder: "seq",
            description:
              "Replay archived milestones strictly after this sequence number.",
          },
          ...connectionFields,
        },
        input: logsInputSchema,
        outputs: (mode) => {
          const execution = mode.stream({
            records: {
              milestone: {
                description: "Structured archived milestone summary",
                schema: milestoneRecordSchema,
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async function* ({ input, dependencies, outcome }) {
              for await (const item of streamHubMilestones(dependencies, {
                id: input.id,
                ...(input.tail !== undefined ? { tail: input.tail } : {}),
                ...(input.afterSeq !== undefined
                  ? { afterSeq: input.afterSeq }
                  : {}),
                ...(input.hubUrl !== undefined ? { hubUrl: input.hubUrl } : {}),
                ...(input.token !== undefined ? { token: input.token } : {}),
              })) {
                if (item.kind === "failure") {
                  return mapHubFailure(item, outcome, input.id);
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
              text: execution.text({
                description: "Human-readable milestone lines",
                records: {
                  milestone: presentMilestoneLine,
                },
                failures: {
                  notFound: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
                terminal: () => text.silent,
              }),
            },
          };
        },
      }),

      ...define.command("tools")({
        kind: "command",
        parent: "starHub",
        name: "tools",
        description:
          "List archived tool calls for a session or turn with opaque cursor pagination and parent/child links.",
        helpSupplement: text.lines([
          "Lists archived tool calls scoped to a session ID or turn ID sorted by startedAt ascending then toolCallId ascending (server default limit=50, max 1000).",
          "Includes parent/child associations across pages and turns without inlining full input/output bodies; inspect one call with `star-hub tool <id> <toolCallId>`.",
          "Exits 1 (notFound / NOT_FOUND) if the target session or turn is absent on this Hub.",
        ]),
        examples: [
          {
            input: {
              id: "ses_1",
              limit: "50",
            },
          },
          {
            input: {
              id: "trn_1",
            },
            outputMode: "text",
          },
        ],
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID or turn ID.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Opaque nextCursor string returned by a previous tools call.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of tool calls per page (1-1000; server default: 50).",
          },
          ...connectionFields,
        },
        input: toolsInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                tools: {
                  description:
                    "Paginated archived tool call summaries with parent/child links",
                  exitCode: 0,
                  schema: toolsOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeToolsCommand(dependencies, input);
              return res.kind === "ok"
                ? outcome.data.tools(res.data)
                : mapHubFailure(res, outcome, input.id);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { tools: presentToolsText },
                failures: {
                  notFound: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("tool")({
        kind: "command",
        parent: "starHub",
        name: "tool",
        description:
          "Inspect one archived tool call by session or turn scope, returning verified input, output, result, and transcript entry IDs.",
        helpSupplement: text.lines([
          "Tool call IDs are unique within a session; passing a turn ID verifies exact turn ownership and exits 1 (conflict / TOOL_CALL_TURN_MISMATCH) when the call belongs to another turn in the same session.",
          "Returns only explicitly linked input/output evidence and transcriptEntryIds (never inferred from adjacent entries or names); fetch full raw records with `star-hub entry <entryId>`.",
          "Distinguishes present content, confirmed empty content, partial/interrupted output, harness truncation, known gaps, missing referenced entries (entry_not_found), and unlinked sections.",
        ]),
        examples: [
          {
            input: {
              id: "ses_1",
              toolCallId: "call_1",
            },
          },
          {
            input: {
              id: "trn_1",
              toolCallId: "mcp/ns:run:1",
            },
            outputMode: "text",
          },
        ],
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID or turn ID.",
          },
          toolCallId: {
            kind: "positional",
            placeholder: "toolCallId",
            description: "Session-scoped tool call identifier.",
          },
          ...connectionFields,
        },
        input: toolInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                tool: {
                  description:
                    "Evidence-backed archived tool call detail with input, output, result, and related transcript entries",
                  exitCode: 0,
                  schema: toolOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              conflict: conflictDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeToolCommand(dependencies, input);
              if (res.kind === "ok") {
                return outcome.data.tool(res.data);
              }
              const notFoundId =
                res.serverCode === "TOOL_CALL_NOT_FOUND"
                  ? input.toolCallId
                  : input.id;
              return mapHubFailure(res, outcome, notFoundId);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { tool: presentToolDetailText },
                failures: {
                  notFound: formatFailureLine,
                  conflict: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("toolHistory")({
        kind: "command",
        parent: "starHub",
        name: "tool-history",
        description:
          "List every archived status observation for a tool call in chronological observation order.",
        helpSupplement: text.lines([
          "Returns every archived tool_call_observation fact scoped strictly to (sessionId, toolCallId) in ascending (observedAt, factId) order (server default limit=50, max 1000).",
          "Passing a turn ID verifies exact turn ownership and exits 1 (conflict / TOOL_CALL_TURN_MISMATCH) when the tool call belongs to another turn in the same session.",
          "Late observations (such as a delayed started frame arriving after completed) remain visible here without regressing the current state returned by `star-hub tool`. Pass nextCursor via --cursor verbatim to continue.",
        ]),
        examples: [
          {
            input: {
              id: "ses_1",
              toolCallId: "call_1",
              limit: "50",
            },
          },
          {
            input: {
              id: "trn_1",
              toolCallId: "call_1",
            },
            outputMode: "text",
          },
        ],
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID or turn ID.",
          },
          toolCallId: {
            kind: "positional",
            placeholder: "toolCallId",
            description: "Session-scoped tool call identifier.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Opaque nextCursor string returned by a previous tool-history call.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of observations per page (1-1000; server default: 50).",
          },
          ...connectionFields,
        },
        input: toolHistoryInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                toolHistory: {
                  description:
                    "Paginated archived tool call state observations in ascending observation order",
                  exitCode: 0,
                  schema: toolHistoryOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              conflict: conflictDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeToolHistoryCommand(dependencies, input);
              if (res.kind === "ok") {
                return outcome.data.toolHistory(res.data);
              }
              const notFoundId =
                res.serverCode === "TOOL_CALL_NOT_FOUND"
                  ? input.toolCallId
                  : input.id;
              return mapHubFailure(res, outcome, notFoundId);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { toolHistory: presentToolHistoryText },
                failures: {
                  notFound: formatFailureLine,
                  conflict: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("transcript")({
        kind: "command",
        parent: "starHub",
        name: "transcript",
        description:
          "List archived transcript index entries for a session or turn with opaque cursor pagination.",
        helpSupplement: text.lines([
          "Lists archived transcript entry summaries scoped to a session ID or turn ID in original sequence ascending order (server default limit=50, max 1000) without bundling turns, toolCalls, milestones, or usageLedger arrays.",
          "Preserves all stored delta/final fragments, replacesEquivalentEntryIds, toolCallId/parentToolCallId links, attachment locators, and gaps; inspect full records with `star-hub entry <entryId>`, attachments with `star-hub attachment <attachmentId> --out <file>`, or tool calls with `star-hub tool <id> <toolCallId>`.",
          "Exits 1 (notFound / NOT_FOUND) if the target session or turn is absent on this Hub.",
        ]),
        examples: [
          {
            input: {
              id: "ses_1",
              limit: "50",
            },
          },
          {
            input: {
              id: "trn_1",
            },
            outputMode: "text",
          },
        ],
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID or turn ID.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Opaque nextCursor string returned by a previous transcript call.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of transcript entries per page (1-1000; server default: 50).",
          },
          ...connectionFields,
        },
        input: transcriptInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                transcript: {
                  description:
                    "Paginated archived transcript index entries in sequence ascending order",
                  exitCode: 0,
                  schema: transcriptOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTranscriptCommand(dependencies, input);
              return res.kind === "ok"
                ? outcome.data.transcript(res.data)
                : mapHubFailure(res, outcome, input.id);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { transcript: presentTranscriptText },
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
        helpSupplement: text.lines([
          "Returns the complete TranscriptRecord including contentText, nativePayload, completeness, omittedBytes, replacesEquivalentEntryIds, attachment metadata, and preserved unknown extension fields.",
          "Exits 1 (notFound / NOT_FOUND) if <entryId> is not archived on this Hub.",
        ]),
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
          "Download an inline_bytes attachment stream to a regular file with byte-length and SHA-256 verification.",
        helpSupplement: text.lines([
          "Creates missing parent directories, verifies byte length and SHA-256 in a temporary file, and atomically replaces an existing regular file at --out.",
          "Rejects directories, filesystem roots, and any symbolic link at --out or along traversed parent directories; leaves any pre-existing file untouched on failure or abort.",
          "Only inline_bytes attachments archived on the Hub can be downloaded; external_reference attachments never trigger external fetches and fail with HTTP 422 (UNPROCESSABLE_ENTITY, exit 1). Missing attachments fail with notFound (NOT_FOUND, exit 1).",
        ]),
        examples: [
          {
            input: {
              attachmentId: "att_1",
              out: "./artifact.bin",
            },
          },
        ],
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
            description:
              "Destination regular file path (atomically replaces an existing regular file; rejects directories and symlinks).",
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
          "Inspect Hub archive storage metrics alongside each node's last acknowledged diagnostics snapshot.",
        helpSupplement: text.lines([
          "Two freshness scopes: top-level observedAt and Hub archive storage metrics (see --schema=success:structured) reflect this Hub's current state at query time; nodes[] (lastHeartbeatAt, diagnosticsObservedAt, catalogObservedAt, and each node's last reported diagnostics and harness health snapshot) reflect each node's last acknowledged report, not live daemon state.",
        ]),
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
              text: execution.text({
                description: "Human-readable English text",
                success: { diagnostics: presentDiagnosticsText },
                failures: { requestFailed: formatFailureLine },
              }),
            },
          };
        },
      }),

      ...define.command("executionEvents")({
        kind: "command",
        parent: "starHub",
        name: "execution-events",
        description:
          "List archived execution-side facts ordered by original observation time without ticket-graph records.",
        helpSupplement: text.lines([
          "Returns execution archive facts (session_state, worktree_reclamation, turn_observation, milestone, tool_call_observation, transcript_entry, usage_ledger, quota_snapshot) ordered ascending by original observedAt then factId (server default limit=50, max 1000). Never includes ticket_graph_observation or attachment records.",
          "Time filters --from and --to require an explicit timezone offset (Z or +-HH:MM), require from <= to, and match original observedAt rather than Hub receivedAt so delayed offline uploads remain in their original window.",
          "When a window covers only part of a turn, inspect the full turn with 'star-hub turn <turnId>' or 'star-hub turn-history <turnId>'. Pass nextCursor via --cursor verbatim to continue.",
        ]),
        examples: [
          {
            input: {
              node: "node-a",
              from: "2026-12-01T00:00:00Z",
              to: "2026-12-01T23:59:59+00:00",
              limit: "50",
            },
          },
          {
            input: {
              session: "ses_1",
              turn: "trn_1",
            },
            outputMode: "text",
          },
        ],
        fields: {
          node: {
            kind: "valueOption",
            longOption: "--node",
            placeholder: "id",
            description: "Filter by exact node identifier.",
          },
          session: {
            kind: "valueOption",
            longOption: "--session",
            placeholder: "sessionId",
            description: "Filter by exact session identifier.",
          },
          turn: {
            kind: "valueOption",
            longOption: "--turn",
            placeholder: "turnId",
            description: "Filter by exact turn identifier.",
          },
          from: {
            kind: "valueOption",
            longOption: "--from",
            placeholder: "iso",
            description:
              "Inclusive start ISO-8601 timestamp with explicit offset (Z or +-HH:MM), matched on original observedAt.",
          },
          to: {
            kind: "valueOption",
            longOption: "--to",
            placeholder: "iso",
            description:
              "Inclusive end ISO-8601 timestamp with explicit offset (Z or +-HH:MM), matched on original observedAt (requires from <= to).",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Opaque nextCursor string returned by a previous execution-events call.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of execution events per page (1-1000; server default: 50).",
          },
          ...connectionFields,
        },
        input: executionEventsInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                events: {
                  description:
                    "Paginated execution archive facts ordered by original observedAt ascending",
                  exitCode: 0,
                  schema: executionEventsOutputSchema,
                },
              },
            },
            failures: { requestFailed: requestFailedDef },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeExecutionEventsCommand(
                dependencies,
                input,
              );
              return res.kind === "ok"
                ? outcome.data.events(res.data)
                : mapHubFailure(res, outcome);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { events: presentExecutionEventsText },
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
          "Stream filtered execution history into a portable v2 archive.jsonl bundle with verified inline attachments.",
        helpSupplement: text.lines([
          "Time filters --from and --to require an explicit timezone offset (Z or +-HH:MM), require from <= to, and match each archive fact's original observedAt (inclusive closed range) rather than Hub receivedAt. Ticket-graph records are never included in execution exports.",
          "Writes multi-record-type schemaVersion=2 records to archive.jsonl (one deduplicated context record per referenced session, turn, and tool_call, followed by matched execution facts and referenced quota snapshots; transcript_entry never embeds usageLedger, and turns never inherit session or catalog fields).",
          "Stages archive.jsonl and verified inline attachments before committing to a new directory or one without archive.jsonl, transcript.jsonl, or attachments/. Refuses with EXPORT_DESTINATION_EXISTS (without overwriting) if any of those three reserved names already exists under --out (including empty items or symlinks); keeps unrelated sibling files intact, rejects symlinks in --out or its ancestors, and leaves existing files untouched on failure or abort.",
          "Matching zero records into a non-conflicting directory is valid and succeeds with exit 0 (recordsCount: 0, empty archive.jsonl). external_reference attachments stay reference-only in archive.jsonl and are never fetched.",
          "--strict rejects incomplete transcript entries, turns, turn observations, tool calls, or tool call observations (gaps, truncation, interruption, delivery_failed, lost, or unknown status) in staging with EXPORT_INCOMPLETE before committing any files; passing --strict (including 0 records) does not prove nodes have no local_only sessions, pending archive uploads not yet acknowledged by this Hub, or excluded records.",
        ]),
        examples: [
          {
            input: {
              node: "node-a",
              from: "2026-12-01T00:00:00Z",
              to: "2026-12-01T23:59:59+00:00",
              strict: true,
              out: "./hub-export",
            },
          },
          {
            input: {
              session: "ses_1",
              turn: "trn_1",
              out: "./turn-export",
            },
          },
        ],
        fields: {
          out: {
            kind: "valueOption",
            longOption: "--out",
            placeholder: "dir",
            description:
              "Output directory where archive.jsonl and attachments/ are written (refuses existing archive.jsonl, transcript.jsonl, or attachments without overwriting; keeps unrelated sibling files; rejects symlinks).",
          },
          node: {
            kind: "valueOption",
            longOption: "--node",
            placeholder: "id",
            description: "Filter exported records by exact node identifier.",
          },
          session: {
            kind: "valueOption",
            longOption: "--session",
            placeholder: "sessionId",
            description: "Filter exported records by exact session identifier.",
          },
          turn: {
            kind: "valueOption",
            longOption: "--turn",
            placeholder: "turnId",
            description: "Filter exported records by exact turn identifier.",
          },
          from: {
            kind: "valueOption",
            longOption: "--from",
            placeholder: "iso",
            description:
              "Inclusive start ISO-8601 timestamp with explicit offset (Z or +-HH:MM), matched on original observedAt.",
          },
          to: {
            kind: "valueOption",
            longOption: "--to",
            placeholder: "iso",
            description:
              "Inclusive end ISO-8601 timestamp with explicit offset (Z or +-HH:MM), matched on original observedAt (requires from <= to).",
          },
          strict: {
            kind: "flag",
            longOption: "--strict",
            description:
              "Fail (EXPORT_INCOMPLETE) if any exported transcript entry, turn, turn observation, tool call, or tool call observation indicates a gap, truncation, interruption, delivery_failed, lost, or unknown state.",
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
                  description:
                    "Verified offline v2 archive export bundle summary (recordsCount may be 0 when no facts match)",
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
              text: execution.text({
                description: "Human-readable English text",
                success: { exported: presentExportText },
                failures: { requestFailed: formatFailureLine },
              }),
            },
          };
        },
      }),

      ...define.command("ticketChanges")({
        kind: "command",
        parent: "starHub",
        name: "ticket-changes",
        description:
          "List confirmed written ticket changes linked to a turn or session via ticketChangeOrigin.",
        helpSupplement: text.lines([
          'Reverse lookup from a turn ID (`trn_*`) or session ID (`ses_*`) to confirmed written ticket changes (`fileState: "written"`) archived on this Hub, ordered ascending by observedAt then changeId (server default limit=50, max 1000).',
          "Reflects only structured `ticketChangeOrigin` links established when both the originating turn/session and the ticket write reported to this Hub at write time (distinct from `dispatchOrigin`, which records nested dispatch). Text pasted into prompts or tool outputs inside transcripts never creates `ticketChangeOrigin` links.",
          "Supports out-of-order archive delivery: returns matching changes even if the originating turn or session has not arrived yet. Exits 1 (notFound / NOT_FOUND) only when neither execution records nor write-origin index entries exist for <id>. Pass nextCursor via --cursor verbatim to continue.",
        ]),
        examples: [
          {
            input: {
              id: "trn_1",
              limit: "50",
            },
          },
          {
            input: {
              id: "ses_1",
              includeContent: true,
            },
            outputMode: "text",
          },
        ],
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Turn ID (`trn_*`) or session ID (`ses_*`).",
          },
          includeContent: {
            kind: "flag",
            longOption: "--include-content",
            description:
              "Include archived Markdown body text for each returned ticket change.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Opaque nextCursor string returned by a previous ticket-changes call.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of ticket changes per page (1-1000; server default: 50).",
          },
          ...connectionFields,
        },
        input: ticketChangesInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                ticketChanges: {
                  description:
                    "Paginated confirmed written ticket changes linked via ticketChangeOrigin",
                  exitCode: 0,
                  schema: ticketChangesOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketChangesCommand(
                dependencies,
                input,
              );
              return res.kind === "ok"
                ? outcome.data.ticketChanges(res.data)
                : mapHubFailure(res, outcome, input.id);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { ticketChanges: presentTicketChangesText },
                failures: {
                  notFound: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("ticketChanges")({
        kind: "command",
        parent: "starHub",
        name: "ticket-changes",
        description:
          "List confirmed written ticket changes linked to a turn or session via ticketChangeOrigin.",
        helpSupplement: text.lines([
          'Reverse lookup from a turn ID (`trn_*`) or session ID (`ses_*`) to confirmed written ticket changes (`fileState: "written"`) archived on this Hub, ordered ascending by observedAt then changeId (server default limit=50, max 1000).',
          "Reflects only structured `ticketChangeOrigin` links established when both the originating turn/session and the ticket write reported to this Hub at write time (distinct from `dispatchOrigin`, which records nested dispatch). Text pasted into prompts or tool outputs inside transcripts never creates `ticketChangeOrigin` links.",
          "Supports out-of-order archive delivery: returns matching changes even if the originating turn or session has not arrived yet. Exits 1 (notFound / NOT_FOUND) only when neither execution records nor write-origin index entries exist for <id>. Pass nextCursor via --cursor verbatim to continue.",
        ]),
        examples: [
          {
            input: {
              id: "trn_1",
              limit: "50",
            },
          },
          {
            input: {
              id: "ses_1",
              includeContent: true,
            },
            outputMode: "text",
          },
        ],
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Turn ID (`trn_*`) or session ID (`ses_*`).",
          },
          includeContent: {
            kind: "flag",
            longOption: "--include-content",
            description:
              "Include archived Markdown body text for each returned ticket change.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Opaque nextCursor string returned by a previous ticket-changes call.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of ticket changes per page (1-1000; server default: 50).",
          },
          ...connectionFields,
        },
        input: ticketChangesInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                ticketChanges: {
                  description:
                    "Paginated confirmed written ticket changes linked via ticketChangeOrigin",
                  exitCode: 0,
                  schema: ticketChangesOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketChangesCommand(
                dependencies,
                input,
              );
              return res.kind === "ok"
                ? outcome.data.ticketChanges(res.data)
                : mapHubFailure(res, outcome, input.id);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { ticketChanges: presentTicketChangesText },
                failures: {
                  notFound: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
              }),
            },
          };
        },
      }),

      tickets: {
        kind: "commandGroup",
        parent: "starHub",
        name: "tickets",
        description:
          "Read-only queries over archived ticket graphs, replica ticket heads, per-ticket history, and raw ticket graph observations.",
        helpSupplement: text.lines([
          "Queries are strictly read-only and never alter local ticket graphs, node reporting settings, or Hub storage.",
          "Ticket IDs retain leading zeros verbatim (`01` and `1` are distinct). Time filters --from and --to require explicit timezone offsets and match each observation's original observedAt.",
        ]),
      },

      ...define.command("ticketsGraphs")({
        kind: "command",
        parent: "tickets",
        name: "graphs",
        description:
          "List archived ticket graphs and replica summaries from the Hub.",
        fields: {
          node: {
            kind: "valueOption",
            longOption: "--node",
            placeholder: "id",
            description: "Filter graphs by exact node identifier.",
          },
          graph: {
            kind: "valueOption",
            longOption: "--graph",
            placeholder: "ticketGraphId",
            description: "Filter by exact ticket graph identifier.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description: "Pagination cursor from a previous graphs response.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description: "Maximum graphs per page (1..1000).",
          },
          ...connectionFields,
        },
        input: ticketsGraphsInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                graphs: {
                  description: "Paginated archived ticket graphs",
                  exitCode: 0,
                  schema: ticketsGraphsOutputSchema,
                },
              },
            },
            failures: { requestFailed: requestFailedDef },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketsGraphsCommand(
                dependencies,
                input,
              );
              return res.kind === "ok"
                ? outcome.data.graphs(res.data)
                : mapHubFailure(res, outcome);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { graphs: presentTicketsGraphsText },
                failures: { requestFailed: formatFailureLine },
              }),
            },
          };
        },
      }),

      ...define.command("ticketsList")({
        kind: "command",
        parent: "tickets",
        name: "list",
        description:
          "List latest per-replica ticket states archived under a ticket graph.",
        fields: {
          ticketGraphId: {
            kind: "positional",
            placeholder: "ticketGraphId",
            description: "Exact ticket graph identifier (e.g. tg_...).",
          },
          node: {
            kind: "valueOption",
            longOption: "--node",
            placeholder: "id",
            description: "Filter replica heads by exact node identifier.",
          },
          replica: {
            kind: "valueOption",
            longOption: "--replica",
            placeholder: "copyRoot",
            description: "Filter replica heads by exact replica copyRoot.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description: "Pagination cursor from a previous list response.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description: "Maximum ticket heads per page (1..1000).",
          },
          ...connectionFields,
        },
        input: ticketsListInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                tickets: {
                  description: "Paginated archived replica ticket heads",
                  exitCode: 0,
                  schema: ticketsListOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketsListCommand(dependencies, input);
              return res.kind === "ok"
                ? outcome.data.tickets(res.data)
                : mapHubFailure(res, outcome, input.ticketGraphId);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { tickets: presentTicketsListText },
                failures: {
                  notFound: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("ticketsHistory")({
        kind: "command",
        parent: "tickets",
        name: "history",
        description:
          "List archived versions and state/dependency transitions for a single ticket.",
        fields: {
          ticketGraphId: {
            kind: "positional",
            placeholder: "ticketGraphId",
            description: "Exact ticket graph identifier (e.g. tg_...).",
          },
          ticketId: {
            kind: "positional",
            placeholder: "ticketId",
            description:
              "Exact ticket ID preserving leading zeros (e.g. 01 vs 1).",
          },
          node: {
            kind: "valueOption",
            longOption: "--node",
            placeholder: "id",
            description: "Filter history items by exact node identifier.",
          },
          replica: {
            kind: "valueOption",
            longOption: "--replica",
            placeholder: "copyRoot",
            description: "Filter history items by exact replica copyRoot.",
          },
          includeContent: {
            kind: "flag",
            longOption: "--include-content",
            description:
              "Include archived Markdown ticket bodies verbatim from Hub blobs.",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description: "Pagination cursor from a previous history response.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description: "Maximum history items per page (1..1000).",
          },
          ...connectionFields,
        },
        input: ticketsHistoryInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                history: {
                  description: "Paginated archived ticket history",
                  exitCode: 0,
                  schema: ticketsHistoryOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketsHistoryCommand(
                dependencies,
                input,
              );
              return res.kind === "ok"
                ? outcome.data.history(res.data)
                : mapHubFailure(
                    res,
                    outcome,
                    `${input.ticketGraphId}/${input.ticketId}`,
                  );
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { history: presentTicketsHistoryText },
                failures: {
                  notFound: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("ticketsObservations")({
        kind: "command",
        parent: "tickets",
        name: "observations",
        description:
          "List archived ticket_graph_observation facts filtered by graph, ticket, node, replica, operation, or original observedAt window.",
        fields: {
          graph: {
            kind: "valueOption",
            longOption: "--graph",
            placeholder: "ticketGraphId",
            description: "Filter by exact ticket graph identifier.",
          },
          ticket: {
            kind: "valueOption",
            longOption: "--ticket",
            placeholder: "ticketId",
            description: "Filter observations touching this exact ticket ID.",
          },
          node: {
            kind: "valueOption",
            longOption: "--node",
            placeholder: "id",
            description: "Filter by exact node identifier.",
          },
          replica: {
            kind: "valueOption",
            longOption: "--replica",
            placeholder: "copyRoot",
            description: "Filter by exact replica copyRoot.",
          },
          operation: {
            kind: "valueOption",
            longOption: "--operation",
            placeholder: "op",
            description:
              "Filter by observation operation (init, create, batch, status, deps, fork_id, sync).",
          },
          from: {
            kind: "valueOption",
            longOption: "--from",
            placeholder: "iso",
            description:
              "Inclusive start ISO-8601 timestamp with explicit offset (matched on original observedAt).",
          },
          to: {
            kind: "valueOption",
            longOption: "--to",
            placeholder: "iso",
            description:
              "Inclusive end ISO-8601 timestamp with explicit offset (matched on original observedAt).",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Pagination cursor from a previous observations response.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description: "Maximum observations per page (1..1000).",
          },
          ...connectionFields,
        },
        input: ticketsObservationsInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                observations: {
                  description: "Paginated ticket graph observations",
                  exitCode: 0,
                  schema: ticketsObservationsOutputSchema,
                },
              },
            },
            failures: { requestFailed: requestFailedDef },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketsObservationsCommand(
                dependencies,
                input,
              );
              return res.kind === "ok"
                ? outcome.data.observations(res.data)
                : mapHubFailure(res, outcome);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { observations: presentTicketsObservationsText },
                failures: { requestFailed: formatFailureLine },
              }),
            },
          };
        },
      }),

      ...define.command("ticketsObservation")({
        kind: "command",
        parent: "tickets",
        name: "observation",
        description:
          "Inspect full details of a single archived ticket_graph_observation fact.",
        fields: {
          factId: {
            kind: "positional",
            placeholder: "factId",
            description: "Exact observation fact identifier (obs_...).",
          },
          includeContent: {
            kind: "flag",
            longOption: "--include-content",
            description:
              "Include archived Markdown ticket bodies verbatim from Hub blobs.",
          },
          ...connectionFields,
        },
        input: ticketsObservationDetailInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                observation: {
                  description: "Detailed archived ticket graph observation",
                  exitCode: 0,
                  schema: ticketsObservationDetailOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketsObservationDetailCommand(
                dependencies,
                input,
              );
              return res.kind === "ok"
                ? outcome.data.observation(res.data)
                : mapHubFailure(res, outcome, input.factId);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { observation: presentTicketsObservationDetailText },
                failures: {
                  notFound: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("ticketsExport")({
        kind: "command",
        parent: "tickets",
        name: "export",
        description:
          "Stream filtered ticket_graph_observation and ticket_change records to an offline archive.jsonl directory.",
        helpSupplement: text.lines([
          "Time filters --from and --to require an explicit timezone offset (Z or +-HH:MM), require from <= to, and match each observation's original observedAt (inclusive closed range) rather than Hub receivedAt.",
          "Writes <out>/archive.jsonl without mixing in execution records (sessions, turns, transcripts, tools, or ledger). Stages output before committing and refuses with EXPORT_DESTINATION_EXISTS if archive.jsonl, transcript.jsonl, or attachments already exists under --out (preserving unrelated sibling files and rejecting symlinks in --out or its ancestors).",
          "Matching zero records into a non-conflicting directory succeeds with exit 0 (recordsCount: 0, 0-byte archive.jsonl). --strict rejects incomplete_gap observations, non-empty gaps, or failed file/history states with EXPORT_INCOMPLETE before committing to --out.",
        ]),
        examples: [
          {
            input: {
              node: "node-a",
              graph: "tg_1234567890abcdef12345678",
              from: "2026-12-20T00:00:00Z",
              to: "2026-12-20T23:59:59+00:00",
              strict: true,
              out: "./ticket-export",
            },
          },
          {
            input: {
              node: "node-a",
              out: "./ticket-export",
            },
            outputMode: "text",
          },
        ],
        fields: {
          out: {
            kind: "valueOption",
            longOption: "--out",
            placeholder: "dir",
            description:
              "Output directory where archive.jsonl is written (refuses existing archive.jsonl, transcript.jsonl, or attachments without overwriting; keeps unrelated sibling files; rejects symlinks).",
          },
          node: {
            kind: "valueOption",
            longOption: "--node",
            placeholder: "id",
            description:
              "Filter exported ticket observations by exact node ID.",
          },
          graph: {
            kind: "valueOption",
            longOption: "--graph",
            placeholder: "ticketGraphId",
            description:
              "Filter exported ticket observations by exact ticketGraphId.",
          },
          from: {
            kind: "valueOption",
            longOption: "--from",
            placeholder: "iso",
            description:
              "Inclusive start ISO-8601 timestamp with explicit offset (Z or +-HH:MM), matched on original observedAt.",
          },
          to: {
            kind: "valueOption",
            longOption: "--to",
            placeholder: "iso",
            description:
              "Inclusive end ISO-8601 timestamp with explicit offset (Z or +-HH:MM), matched on original observedAt (requires from <= to).",
          },
          strict: {
            kind: "flag",
            longOption: "--strict",
            description:
              "Fail (EXPORT_INCOMPLETE) if any exported ticket record has completeness=incomplete_gap, non-empty gaps, or failed file/history state.",
          },
          ...connectionFields,
        },
        input: ticketsExportInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                exported: {
                  description:
                    "Verified offline ticket archive export summary (recordsCount may be 0 when no observations match)",
                  exitCode: 0,
                  schema: ticketsExportOutputSchema,
                },
              },
            },
            failures: { requestFailed: requestFailedDef },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketsExportCommand(
                dependencies,
                input,
              );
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
              text: execution.text({
                description: "Human-readable English text",
                success: { exported: presentTicketsExportText },
                failures: { requestFailed: formatFailureLine },
              }),
            },
          };
        },
      }),

      ...define.command("exportGraph")({
        kind: "command",
        parent: "tickets",
        name: "export-graph",
        description:
          "Export full archived history for one ticket graph together with deduplicated write-origin turns, transcripts, attachments, and sparse usage ledgers.",
        helpSupplement: text.lines([
          'Follows only confirmed `ticketChangeOrigin` links for written ticket items (`fileState: "written"`). Same-session read-only turns, `dispatchOrigin` relatives, prompt mentions, overlapping timestamps, and failed write attempts are excluded (inspect excluded execution turns separately via `star-hub execution-events` or `star-hub export`).',
          "Writes `<out>/archive.jsonl` and downloads inline attachments into `<out>/attachments/...` while preserving external references without fetching them. Each record and usage ledger appears once, linked strictly by original identifiers; missing usage remains unset and is never allocated across tickets.",
          "Stages output before committing and refuses with EXPORT_DESTINATION_EXISTS if archive.jsonl, transcript.jsonl, or attachments already exists under --out (preserving unrelated sibling files and rejecting symlinks in --out or its ancestors). Exits 1 (notFound / NOT_FOUND) if the ticket graph is absent on this Hub. --strict rejects incomplete ticket observations, failed items, incomplete execution records, and written ticket changes whose write-origin turn has not yet arrived on the Hub.",
        ]),
        examples: [
          {
            input: {
              ticketGraphId: "tg_1234567890abcdef12345678",
              out: "./graph-export",
              strict: true,
            },
          },
          {
            input: {
              ticketGraphId: "tg_1234567890abcdef12345678",
              out: "./graph-export",
            },
            outputMode: "text",
          },
        ],
        fields: {
          ticketGraphId: {
            kind: "positional",
            placeholder: "ticketGraphId",
            description: "Exact ticket graph identifier (e.g. tg_...).",
          },
          out: {
            kind: "valueOption",
            longOption: "--out",
            placeholder: "dir",
            description:
              "Output directory where archive.jsonl and attachments/ are written (refuses existing archive.jsonl, transcript.jsonl, or attachments without overwriting; keeps unrelated sibling files; rejects symlinks).",
          },
          strict: {
            kind: "flag",
            longOption: "--strict",
            description:
              "Fail (EXPORT_INCOMPLETE) if any exported ticket or execution record is incomplete, or if a written ticket change references a write turn not yet archived on the Hub.",
          },
          ...connectionFields,
        },
        input: ticketsExportGraphInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                exported: {
                  description:
                    "Verified offline ticket-graph archive export summary",
                  exitCode: 0,
                  schema: ticketsExportGraphOutputSchema,
                },
              },
            },
            failures: {
              notFound: notFoundDef,
              requestFailed: requestFailedDef,
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketsExportGraphCommand(
                dependencies,
                input,
              );
              return res.kind === "ok"
                ? outcome.data.exported({
                    ...res.data,
                    attachmentPaths: [...res.data.attachmentPaths],
                  })
                : mapHubFailure(res, outcome, input.ticketGraphId);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: { exported: presentExportText },
                failures: {
                  notFound: formatFailureLine,
                  requestFailed: formatFailureLine,
                },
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
    const invocation = parseCliInvocation(contract, runtime.argv.slice(2));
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
