import {
  hubDiagnosticsSchema,
  hubDispatchedPageResponseSchema,
  hubExecutionEventsPageResponseSchema,
  hubExecutionWindowQuerySchema,
  hubExportExecutionQuerySchema,
  hubExportTicketsQuerySchema,
  hubGraphTicketsPageResponseSchema,
  hubMilestonesListResponseSchema,
  hubModelsResponseSchema,
  hubNodeDetailResponseSchema,
  hubNodesResponseSchema,
  hubOriginTicketChangesPageResponseSchema,
  hubQuotasQuerySchema,
  hubQuotasResponseSchema,
  hubSessionDetailResponseSchema,
  hubSessionHistoryPageResponseSchema,
  hubSessionsResponseSchema,
  hubTicketGraphsPageResponseSchema,
  hubTicketHistoryPageResponseSchema,
  hubTicketObservationDetailResponseSchema,
  hubTicketObservationsPageResponseSchema,
  hubTicketObservationsQuerySchema,
  hubToolCallHistoryPageResponseSchema,
  hubTurnDetailResponseSchema,
  hubTurnHistoryPageResponseSchema,
  ledgerPageResponseSchema,
  toolCallDetailResponseSchema,
  toolsPageResponseSchema,
  transcriptPageResponseSchema,
  transcriptRecordSchema,
  turnsPageResponseSchema,
  type AgentSessionSummaryStatus,
  type ArchiveExportOutput,
  type HubDiagnostics,
  type HubDispatchedPageResponse,
  type HubExecutionEventsPageResponse,
  type HubGraphTicketsPageResponse,
  type HubMilestonesListResponse,
  type HubModelsResponse,
  type HubNodeDetailResponse,
  type HubNodesResponse,
  type HubOriginTicketChangesPageResponse,
  type HubQuotasResponse,
  type HubSessionDetailResponse,
  type HubSessionHistoryPageResponse,
  type HubSessionsResponse,
  type HubTicketGraphsPageResponse,
  type HubTicketHistoryPageResponse,
  type HubTicketObservationDetailResponse,
  type HubTicketObservationsPageResponse,
  type HubToolCallHistoryPageResponse,
  type HubTurnDetailResponse,
  type HubTurnHistoryPageResponse,
  type LedgerPageResponse,
  type MilestoneEvent,
  type TicketObservationOperation,
  type ToolCallDetailResponse,
  type ToolsPageResponse,
  type TranscriptPageResponse,
  type TranscriptRecord,
  type TurnsPageResponse,
} from "@star/protocol";
import {
  deliverArchiveExportBundleToDirectory,
  deliverSingleAttachmentToFile,
  deliverTicketArchiveExport,
  ExportDeliveryError,
  validateAttachmentOutputPath,
  validateExportDirectoryDestination,
  type ExportAttachmentPayload,
} from "@star/protocol/export-delivery";
import type { z } from "zod";

import {
  checkHubProtocolResponse,
  createAbortedFailure,
  formatHubErrorDetail,
  formatHubValidationIssues,
  isAbortError,
  mapHubRequestException,
  readHubHttpFailure,
  redactHubFailure,
  resolveHubConnection,
  type HubCliDependencies,
  type HubClient,
  type HubConnectionFailure,
} from "../rpc/hub-client.ts";

export type HubQueryResult<T> =
  | { readonly kind: "ok"; readonly data: T }
  | HubConnectionFailure;

type ConnectionInput = {
  readonly hubUrl?: string | undefined;
  readonly token?: string | undefined;
};

class HubAttachmentFetchFailure extends Error {
  readonly failure: HubConnectionFailure;

  constructor(failure: HubConnectionFailure) {
    super(failure.message);
    this.name = "HubAttachmentFetchFailure";
    this.failure = failure;
  }
}

function requestInit(
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal | undefined,
) {
  return {
    headers,
    ...(signal !== undefined ? { init: { signal } } : {}),
  };
}

async function withHubRequest<T>(
  deps: HubCliDependencies,
  connInput: ConnectionInput,
  run: (ctx: {
    readonly client: HubClient;
    readonly baseUrl: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly signal: AbortSignal | undefined;
  }) => Promise<HubQueryResult<T>>,
): Promise<HubQueryResult<T>> {
  const conn = resolveHubConnection({
    hubUrl: connInput.hubUrl,
    token: connInput.token,
    env: deps.env,
  });
  if (!conn.ok) {
    return conn.failure;
  }

  try {
    const result = await run({
      client: conn.client,
      baseUrl: conn.baseUrl,
      headers: conn.headers,
      signal: deps.signal,
    });
    return result.kind === "failure"
      ? redactHubFailure(result, conn.headers)
      : result;
  } catch (error) {
    return redactHubFailure(
      mapHubRequestException(error, conn.baseUrl, deps.signal),
      conn.headers,
    );
  }
}

async function parseHubJsonResponse<Schema extends z.ZodType>(options: {
  readonly response: {
    readonly status: number;
    readonly headers: Headers | Readonly<Record<string, string | undefined>>;
    readonly body?: { cancel(): Promise<unknown> } | null;
    text(): Promise<string>;
    json(): Promise<unknown>;
  };
  readonly baseUrl: string;
  readonly signal: AbortSignal | undefined;
  readonly schema: Schema;
}): Promise<HubQueryResult<z.output<Schema>>> {
  const { response, baseUrl, signal, schema } = options;
  const protocolFailure = await checkHubProtocolResponse(response, baseUrl);
  if (protocolFailure !== undefined) {
    return protocolFailure;
  }
  if (response.status !== 200) {
    return readHubHttpFailure(response, baseUrl, signal);
  }
  let rawText: string;
  try {
    rawText = await response.text();
  } catch (error) {
    return mapHubRequestException(error, baseUrl, signal);
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    return {
      kind: "failure",
      code: "INVALID_RESPONSE",
      statusCode: 200,
      message: `Hub at '${baseUrl}' returned invalid JSON in HTTP 200 response: ${formatHubErrorDetail(error)}`,
    };
  }
  const validated = schema.safeParse(parsedJson);
  if (!validated.success) {
    const issueSummary = formatHubValidationIssues(
      validated.error.issues.slice(0, 3),
      "root",
    );
    return {
      kind: "failure",
      code: "INVALID_RESPONSE",
      statusCode: 200,
      message: `Hub at '${baseUrl}' returned an unexpected HTTP 200 payload (${issueSummary || "schema validation failed"}).`,
    };
  }
  return { kind: "ok", data: validated.data };
}

async function openHubAttachmentPayload(options: {
  readonly client: HubClient;
  readonly baseUrl: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal | undefined;
  readonly attachmentId: string;
  readonly expectedByteLength?: number | undefined;
  readonly expectedSha256?: string | undefined;
}): Promise<ExportAttachmentPayload> {
  let response: Awaited<
    ReturnType<HubClient["api"]["v2"]["attachments"][":attachmentId"]["$get"]>
  >;
  try {
    response = await options.client.api.v2.attachments[":attachmentId"].$get(
      { param: { attachmentId: options.attachmentId } },
      requestInit(options.headers, options.signal),
    );
  } catch (error) {
    throw new HubAttachmentFetchFailure(
      mapHubRequestException(error, options.baseUrl, options.signal),
    );
  }

  const protocolFailure = await checkHubProtocolResponse(
    response,
    options.baseUrl,
  );
  if (protocolFailure !== undefined) {
    throw new HubAttachmentFetchFailure(protocolFailure);
  }
  if (response.status !== 200) {
    throw new HubAttachmentFetchFailure(
      await readHubHttpFailure(response, options.baseUrl, options.signal),
    );
  }
  if (options.signal?.aborted) {
    await response.body?.cancel().catch(() => {});
    throw new HubAttachmentFetchFailure(createAbortedFailure(options.baseUrl));
  }
  if (response.body === null) {
    throw new HubAttachmentFetchFailure({
      kind: "failure",
      code: "EXPORT_FAILED",
      message: `Attachment '${options.attachmentId}' returned an empty response body.`,
    });
  }

  const contentLengthRaw = response.headers.get("content-length")?.trim();
  let declaredContentLength: number | undefined;
  if (contentLengthRaw !== undefined && contentLengthRaw.length > 0) {
    if (!/^\d+$/u.test(contentLengthRaw)) {
      await response.body.cancel().catch(() => {});
      throw new HubAttachmentFetchFailure({
        kind: "failure",
        code: "EXPORT_FAILED",
        message: `Attachment '${options.attachmentId}' returned invalid Content-Length '${contentLengthRaw}'.`,
      });
    }
    declaredContentLength = Number(contentLengthRaw);
    if (
      options.expectedByteLength !== undefined &&
      declaredContentLength !== options.expectedByteLength
    ) {
      await response.body.cancel().catch(() => {});
      throw new HubAttachmentFetchFailure({
        kind: "failure",
        code: "EXPORT_FAILED",
        message: `Attachment '${options.attachmentId}' Content-Length (${String(declaredContentLength)}) does not match expected byteLength (${String(options.expectedByteLength)}).`,
      });
    }
  }

  const headerSha256 = response.headers
    .get("x-content-sha256")
    ?.trim()
    .toLowerCase();
  const normalizedExpectedSha = options.expectedSha256?.trim().toLowerCase();
  if (
    headerSha256 !== undefined &&
    headerSha256.length > 0 &&
    normalizedExpectedSha !== undefined &&
    headerSha256 !== normalizedExpectedSha
  ) {
    await response.body.cancel().catch(() => {});
    throw new HubAttachmentFetchFailure({
      kind: "failure",
      code: "EXPORT_FAILED",
      message: `Attachment '${options.attachmentId}' X-Content-Sha256 (${headerSha256}) does not match expected sha256 (${normalizedExpectedSha}).`,
    });
  }

  return {
    bytes: response.body,
    ...(declaredContentLength !== undefined
      ? { byteLength: declaredContentLength }
      : {}),
    ...(headerSha256 !== undefined && headerSha256.length > 0
      ? { sha256: headerSha256 }
      : {}),
  };
}

function mapAttachmentDeliveryFailure(
  error: unknown,
  baseUrl: string,
  signal: AbortSignal | undefined,
): HubConnectionFailure {
  if (error instanceof HubAttachmentFetchFailure) {
    return error.failure;
  }
  if (error instanceof ExportDeliveryError) {
    if (error.category === "aborted") {
      return createAbortedFailure(baseUrl);
    }
    if (
      error.category === "invalid_argument" ||
      error.code === "ATTACHMENT_WRITE_FAILED"
    ) {
      return {
        kind: "failure",
        code: "WRITE_FAILED",
        message: error.message,
      };
    }
    return {
      kind: "failure",
      code: "EXPORT_FAILED",
      message: error.message,
    };
  }
  if (signal?.aborted || isAbortError(error)) {
    return createAbortedFailure(baseUrl);
  }
  return {
    kind: "failure",
    code: "WRITE_FAILED",
    message: formatHubErrorDetail(error),
  };
}

function mapExportDeliveryFailure(
  error: unknown,
  baseUrl: string,
  signal: AbortSignal | undefined,
): HubConnectionFailure {
  if (error instanceof HubAttachmentFetchFailure) {
    return error.failure;
  }
  if (error instanceof ExportDeliveryError) {
    if (error.category === "aborted") {
      return createAbortedFailure(baseUrl);
    }
    if (error.category === "state_conflict") {
      return {
        kind: "failure",
        code:
          error.code === "EXPORT_DESTINATION_EXISTS"
            ? "EXPORT_DESTINATION_EXISTS"
            : error.code === "EXPORT_INCOMPLETE"
              ? "EXPORT_INCOMPLETE"
              : "EXPORT_FAILED",
        message: error.message,
      };
    }
    return {
      kind: "failure",
      code: "EXPORT_FAILED",
      message: error.message,
    };
  }
  if (signal?.aborted || isAbortError(error)) {
    return createAbortedFailure(baseUrl);
  }
  return {
    kind: "failure",
    code: "EXPORT_FAILED",
    message: `Export failed: ${formatHubErrorDetail(error)}`,
  };
}

/** Queries `GET /api/v2/nodes` via `hc<HubApi>`. */
export async function executeNodesCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly node?: string | undefined;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubNodesResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v2.nodes.$get(
        {
          query: {
            ...(input.node !== undefined ? { nodeId: input.node } : {}),
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubNodesResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v2/nodes/:nodeId` via `hc<HubApi>`. */
export async function executeNodeCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & { readonly nodeId: string },
): Promise<HubQueryResult<HubNodeDetailResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v2.nodes[":nodeId"].$get(
        { param: { nodeId: input.nodeId } },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubNodeDetailResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v2/models` via `hc<HubApi>` preserving multi-slash model IDs. */
export async function executeModelsCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly node?: string | undefined;
    readonly harness?: string | undefined;
    readonly provider?: string | undefined;
    readonly model?: string | undefined;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubModelsResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v2.models.$get(
        {
          query: {
            ...(input.node !== undefined ? { nodeId: input.node } : {}),
            ...(input.harness !== undefined ? { harness: input.harness } : {}),
            ...(input.provider !== undefined
              ? { provider: input.provider }
              : {}),
            ...(input.model !== undefined ? { model: input.model } : {}),
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubModelsResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v2/quotas` via `hc<HubApi>` for advisory historical quota snapshots. */
export async function executeQuotasCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly node?: string | undefined;
    readonly harness?: string | undefined;
    readonly from?: string | undefined;
    readonly to?: string | undefined;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubQuotasResponse>> {
  const parsedQuery = hubQuotasQuerySchema.safeParse({
    ...(input.node !== undefined ? { nodeId: input.node } : {}),
    ...(input.harness !== undefined ? { harness: input.harness } : {}),
    ...(input.from !== undefined ? { from: input.from } : {}),
    ...(input.to !== undefined ? { to: input.to } : {}),
    ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
  });
  if (!parsedQuery.success) {
    const issueMsg = formatHubValidationIssues(parsedQuery.error.issues);
    return {
      kind: "failure",
      code: "BAD_REQUEST",
      message: issueMsg || "Invalid quota query parameters.",
    };
  }

  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v2.quotas.$get(
        {
          query: {
            ...(parsedQuery.data.nodeId !== undefined
              ? { nodeId: parsedQuery.data.nodeId }
              : {}),
            ...(parsedQuery.data.harness !== undefined
              ? { harness: parsedQuery.data.harness }
              : {}),
            ...(parsedQuery.data.from !== undefined
              ? { from: parsedQuery.data.from }
              : {}),
            ...(parsedQuery.data.to !== undefined
              ? { to: parsedQuery.data.to }
              : {}),
            ...(parsedQuery.data.cursor !== undefined
              ? { cursor: parsedQuery.data.cursor }
              : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubQuotasResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v2/sessions` via `hc<HubApi>`. */
export async function executeSessionsCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly node?: string | undefined;
    readonly status?: AgentSessionSummaryStatus | undefined;
    readonly harness?: string | undefined;
    readonly provider?: string | undefined;
    readonly model?: string | undefined;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubSessionsResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v2.sessions.$get(
        {
          query: {
            ...(input.node !== undefined ? { nodeId: input.node } : {}),
            ...(input.status !== undefined
              ? { summaryStatus: input.status }
              : {}),
            ...(input.harness !== undefined ? { harness: input.harness } : {}),
            ...(input.provider !== undefined
              ? { provider: input.provider }
              : {}),
            ...(input.model !== undefined ? { model: input.model } : {}),
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubSessionsResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v2/sessions/:sessionId/turns` via `hc<HubApi>`. */
export async function executeTurnsCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly sessionId: string;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<TurnsPageResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v2.sessions[":sessionId"].turns.$get(
        {
          param: { sessionId: input.sessionId },
          query: {
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: turnsPageResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v2/sessions/:sessionId` via `hc<HubApi>`. */
export async function executeSessionCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly sessionId: string;
  },
): Promise<HubQueryResult<HubSessionDetailResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v2.sessions[":sessionId"].$get(
        {
          param: { sessionId: input.sessionId },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubSessionDetailResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v2/sessions/:sessionId/history` via `hc<HubApi>`. */
export async function executeSessionHistoryCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly sessionId: string;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubSessionHistoryPageResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v2.sessions[":sessionId"].history.$get(
        {
          param: { sessionId: input.sessionId },
          query: {
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubSessionHistoryPageResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v2/turns/:turnId` via `hc<HubApi>`. */
export async function executeTurnCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly turnId: string;
  },
): Promise<HubQueryResult<HubTurnDetailResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v2.turns[":turnId"].$get(
        {
          param: { turnId: input.turnId },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubTurnDetailResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v2/turns/:turnId/history` via `hc<HubApi>`. */
export async function executeTurnHistoryCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly turnId: string;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubTurnHistoryPageResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v2.turns[":turnId"].history.$get(
        {
          param: { turnId: input.turnId },
          query: {
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubTurnHistoryPageResponseSchema,
      });
    },
  );
}

async function executeScopedHubQuery<T>(options: {
  readonly id: string;
  readonly fetchBySession: () => Promise<HubQueryResult<T>>;
  readonly fetchByTurn: () => Promise<HubQueryResult<T>>;
}): Promise<HubQueryResult<T>> {
  // Prefix-hint dual lookup only falls back when the primary endpoint confirms
  // the session or turn itself does not exist (never on tool-level 404 or 409).
  if (options.id.startsWith("trn_")) {
    const first = await options.fetchByTurn();
    if (
      first.kind === "failure" &&
      first.statusCode === 404 &&
      first.serverCode === "TURN_NOT_FOUND"
    ) {
      const second = await options.fetchBySession();
      if (
        second.kind === "failure" &&
        second.statusCode === 404 &&
        second.serverCode === "SESSION_NOT_FOUND"
      ) {
        return first;
      }
      return second;
    }
    return first;
  }

  const first = await options.fetchBySession();
  if (
    first.kind === "failure" &&
    first.statusCode === 404 &&
    first.serverCode === "SESSION_NOT_FOUND"
  ) {
    const second = await options.fetchByTurn();
    if (
      second.kind === "failure" &&
      second.statusCode === 404 &&
      second.serverCode === "TURN_NOT_FOUND"
    ) {
      return first;
    }
    return second;
  }
  return first;
}

/** Queries `GET /api/v2/{sessions/:id|turns/:id}/dispatched` via `hc<HubApi>` with prefix-hint fallback. */
export async function executeDispatchedCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly id: string;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubDispatchedPageResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const query = {
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      };
      const init = requestInit(headers, signal);
      return executeScopedHubQuery({
        id: input.id,
        fetchBySession: async () =>
          parseHubJsonResponse({
            response: await client.api.v2.sessions[
              ":sessionId"
            ].dispatched.$get({ param: { sessionId: input.id }, query }, init),
            baseUrl,
            signal,
            schema: hubDispatchedPageResponseSchema,
          }),
        fetchByTurn: async () =>
          parseHubJsonResponse({
            response: await client.api.v2.turns[":turnId"].dispatched.$get(
              { param: { turnId: input.id }, query },
              init,
            ),
            baseUrl,
            signal,
            schema: hubDispatchedPageResponseSchema,
          }),
      });
    },
  );
}

/** Queries `GET /api/v2/{sessions/:id|turns/:id}/ledger` via `hc<HubApi>` with prefix-hint fallback. */
export async function executeLedgerCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly id: string;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<LedgerPageResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const query = {
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      };
      const init = requestInit(headers, signal);
      return executeScopedHubQuery({
        id: input.id,
        fetchBySession: async () =>
          parseHubJsonResponse({
            response: await client.api.v2.sessions[":sessionId"].ledger.$get(
              { param: { sessionId: input.id }, query },
              init,
            ),
            baseUrl,
            signal,
            schema: ledgerPageResponseSchema,
          }),
        fetchByTurn: async () =>
          parseHubJsonResponse({
            response: await client.api.v2.turns[":turnId"].ledger.$get(
              { param: { turnId: input.id }, query },
              init,
            ),
            baseUrl,
            signal,
            schema: ledgerPageResponseSchema,
          }),
      });
    },
  );
}

export type HubMilestoneStreamItem =
  | { readonly kind: "milestone"; readonly event: MilestoneEvent }
  | HubConnectionFailure;

/**
 * Streams archived milestones from `GET /api/v2/{sessions|turns}/:id/milestones`
 * using prefix-hinted dual lookup and automatic ascending batch continuation
 * when `--after-seq` is given without `--tail`.
 */
export async function* streamHubMilestones(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly id: string;
    readonly tail?: string | undefined;
    readonly afterSeq?: string | undefined;
  },
): AsyncGenerator<HubMilestoneStreamItem, void, void> {
  const conn = resolveHubConnection({
    hubUrl: input.hubUrl,
    token: input.token,
    env: deps.env,
  });
  if (!conn.ok) {
    yield conn.failure;
    return;
  }

  const fail = (failure: HubConnectionFailure): HubConnectionFailure =>
    redactHubFailure(failure, conn.headers);

  if (deps.signal?.aborted) {
    yield fail(createAbortedFailure(conn.baseUrl));
    return;
  }

  const fetchMilestonePage = async (
    scope: "session" | "turn",
    afterSeqValue: string | undefined,
  ): Promise<HubQueryResult<HubMilestonesListResponse>> => {
    const query = {
      ...(input.tail !== undefined ? { tail: input.tail } : {}),
      ...(afterSeqValue !== undefined ? { afterSeq: afterSeqValue } : {}),
    };
    try {
      const res =
        scope === "turn"
          ? await conn.client.api.v2.turns[":turnId"].milestones.$get(
              { param: { turnId: input.id }, query },
              requestInit(conn.headers, deps.signal),
            )
          : await conn.client.api.v2.sessions[":sessionId"].milestones.$get(
              { param: { sessionId: input.id }, query },
              requestInit(conn.headers, deps.signal),
            );
      return await parseHubJsonResponse({
        response: res,
        baseUrl: conn.baseUrl,
        signal: deps.signal,
        schema: hubMilestonesListResponseSchema,
      });
    } catch (error) {
      return mapHubRequestException(error, conn.baseUrl, deps.signal);
    }
  };

  const primaryScope = input.id.startsWith("trn_") ? "turn" : "session";
  const fallbackScope = primaryScope === "turn" ? "session" : "turn";
  const fallbackOnCode =
    primaryScope === "turn" ? "TURN_NOT_FOUND" : "SESSION_NOT_FOUND";

  let resolvedScope: "session" | "turn" = primaryScope;
  let pageResult = await fetchMilestonePage(primaryScope, input.afterSeq);
  if (pageResult.kind === "failure") {
    if (
      pageResult.statusCode === 404 &&
      pageResult.serverCode === fallbackOnCode
    ) {
      const fallbackResult = await fetchMilestonePage(
        fallbackScope,
        input.afterSeq,
      );
      if (fallbackResult.kind === "failure") {
        if (
          fallbackResult.statusCode === 404 &&
          (fallbackResult.serverCode === "TURN_NOT_FOUND" ||
            fallbackResult.serverCode === "SESSION_NOT_FOUND")
        ) {
          yield fail({
            kind: "failure",
            code: "NOT_FOUND",
            statusCode: 404,
            serverCode: fallbackResult.serverCode,
            message: `No session or turn found for '${input.id}'.`,
          });
          return;
        }
        yield fail(fallbackResult);
        return;
      }
      resolvedScope = fallbackScope;
      pageResult = fallbackResult;
    } else {
      yield fail(pageResult);
      return;
    }
  }

  const shouldAutoContinue =
    input.afterSeq !== undefined && input.tail === undefined;
  let currentAfterSeq =
    input.afterSeq !== undefined ? Number(input.afterSeq) : undefined;
  let page = pageResult.data;

  while (true) {
    for (const event of page.milestones) {
      if (deps.signal?.aborted) {
        yield fail(createAbortedFailure(conn.baseUrl));
        return;
      }
      if (currentAfterSeq !== undefined && event.sequence <= currentAfterSeq) {
        yield fail({
          kind: "failure",
          code: "INVALID_RESPONSE",
          statusCode: 200,
          message: `Hub at '${conn.baseUrl}' returned out-of-order milestone sequence ${String(event.sequence)}.`,
        });
        return;
      }
      yield { kind: "milestone", event };
    }

    if (!shouldAutoContinue || page.hasMore !== true) {
      return;
    }

    const nextAfterSeq = page.nextAfterSeq;
    if (
      page.milestones.length === 0 ||
      nextAfterSeq === undefined ||
      (currentAfterSeq !== undefined && nextAfterSeq <= currentAfterSeq)
    ) {
      yield fail({
        kind: "failure",
        code: "INVALID_RESPONSE",
        statusCode: 200,
        message: `Hub at '${conn.baseUrl}' returned a non-advancing milestone cursor.`,
      });
      return;
    }

    currentAfterSeq = nextAfterSeq;
    if (deps.signal?.aborted) {
      yield fail(createAbortedFailure(conn.baseUrl));
      return;
    }

    const nextResult = await fetchMilestonePage(
      resolvedScope,
      String(currentAfterSeq),
    );
    if (nextResult.kind === "failure") {
      yield fail(nextResult);
      return;
    }
    page = nextResult.data;
  }
}

/** Queries `GET /api/v2/{sessions/:id|turns/:id}/tools` via `hc<HubApi>` with prefix-hint fallback. */
export async function executeToolsCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly id: string;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<ToolsPageResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const query = {
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      };
      const init = requestInit(headers, signal);
      return executeScopedHubQuery({
        id: input.id,
        fetchBySession: async () =>
          parseHubJsonResponse({
            response: await client.api.v2.sessions[":sessionId"].tools.$get(
              { param: { sessionId: input.id }, query },
              init,
            ),
            baseUrl,
            signal,
            schema: toolsPageResponseSchema,
          }),
        fetchByTurn: async () =>
          parseHubJsonResponse({
            response: await client.api.v2.turns[":turnId"].tools.$get(
              { param: { turnId: input.id }, query },
              init,
            ),
            baseUrl,
            signal,
            schema: toolsPageResponseSchema,
          }),
      });
    },
  );
}

/**
 * Queries `GET /api/v2/{sessions/:id|turns/:id}/tool?toolCallId=...` via `hc<HubApi>`.
 *
 * Strictly never falls back across scope on `TOOL_CALL_NOT_FOUND` (404) or
 * `TOOL_CALL_TURN_MISMATCH` (409).
 */
export async function executeToolCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly id: string;
    readonly toolCallId: string;
  },
): Promise<HubQueryResult<ToolCallDetailResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const query = { toolCallId: input.toolCallId };
      const init = requestInit(headers, signal);
      return executeScopedHubQuery({
        id: input.id,
        fetchBySession: async () =>
          parseHubJsonResponse({
            response: await client.api.v2.sessions[":sessionId"].tool.$get(
              { param: { sessionId: input.id }, query },
              init,
            ),
            baseUrl,
            signal,
            schema: toolCallDetailResponseSchema,
          }),
        fetchByTurn: async () =>
          parseHubJsonResponse({
            response: await client.api.v2.turns[":turnId"].tool.$get(
              { param: { turnId: input.id }, query },
              init,
            ),
            baseUrl,
            signal,
            schema: toolCallDetailResponseSchema,
          }),
      });
    },
  );
}

/**
 * Queries `GET /api/v2/{sessions/:id|turns/:id}/tool/history?toolCallId=...`
 * via `hc<HubApi>`.
 *
 * Strictly never falls back across scope on `TOOL_CALL_NOT_FOUND` (404) or
 * `TOOL_CALL_TURN_MISMATCH` (409).
 */
export async function executeToolHistoryCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly id: string;
    readonly toolCallId: string;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubToolCallHistoryPageResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const query = {
        toolCallId: input.toolCallId,
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      };
      const init = requestInit(headers, signal);
      return executeScopedHubQuery({
        id: input.id,
        fetchBySession: async () =>
          parseHubJsonResponse({
            response: await client.api.v2.sessions[
              ":sessionId"
            ].tool.history.$get(
              { param: { sessionId: input.id }, query },
              init,
            ),
            baseUrl,
            signal,
            schema: hubToolCallHistoryPageResponseSchema,
          }),
        fetchByTurn: async () =>
          parseHubJsonResponse({
            response: await client.api.v2.turns[":turnId"].tool.history.$get(
              { param: { turnId: input.id }, query },
              init,
            ),
            baseUrl,
            signal,
            schema: hubToolCallHistoryPageResponseSchema,
          }),
      });
    },
  );
}

/** Queries `GET /api/v2/{sessions/:id|turns/:id}/transcript` via `hc<HubApi>` with prefix-hint fallback. */
export async function executeTranscriptCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly id: string;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<TranscriptPageResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const query = {
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      };
      const init = requestInit(headers, signal);
      return await executeScopedHubQuery({
        id: input.id,
        fetchBySession: async () =>
          parseHubJsonResponse({
            response: await client.api.v2.sessions[
              ":sessionId"
            ].transcript.$get({ param: { sessionId: input.id }, query }, init),
            baseUrl,
            signal,
            schema: transcriptPageResponseSchema,
          }),
        fetchByTurn: async () =>
          parseHubJsonResponse({
            response: await client.api.v2.turns[":turnId"].transcript.$get(
              { param: { turnId: input.id }, query },
              init,
            ),
            baseUrl,
            signal,
            schema: transcriptPageResponseSchema,
          }),
      });
    },
  );
}

/** Queries `GET /api/v2/transcript-entries/:entryId` via `hc<HubApi>`. */
export async function executeEntryCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & { readonly entryId: string },
): Promise<HubQueryResult<TranscriptRecord>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v2["transcript-entries"][":entryId"].$get(
        { param: { entryId: input.entryId } },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: transcriptRecordSchema,
      });
    },
  );
}

/** Downloads an inline attachment via `GET /api/v2/attachments/:attachmentId` with byte & SHA-256 verification. */
export async function executeAttachmentCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly attachmentId: string;
    readonly out: string;
  },
): Promise<
  HubQueryResult<{
    readonly attachmentId: string;
    readonly outPath: string;
    readonly byteLength: number;
    readonly sha256: string;
  }>
> {
  const conn = resolveHubConnection({
    hubUrl: input.hubUrl,
    token: input.token,
    env: deps.env,
  });
  if (!conn.ok) {
    return conn.failure;
  }

  try {
    validateAttachmentOutputPath(input.out, deps.cwd);
    const payload = await openHubAttachmentPayload({
      client: conn.client,
      baseUrl: conn.baseUrl,
      headers: conn.headers,
      signal: deps.signal,
      attachmentId: input.attachmentId,
    });
    const written = await deliverSingleAttachmentToFile({
      bytes: payload.bytes,
      outputPath: input.out,
      cwd: deps.cwd,
      ...(payload.byteLength !== undefined
        ? { expectedByteSize: payload.byteLength }
        : {}),
      ...(payload.sha256 !== undefined
        ? { expectedSha256: payload.sha256 }
        : {}),
      signal: deps.signal,
    });
    return {
      kind: "ok",
      data: {
        attachmentId: input.attachmentId,
        outPath: written.outputPath,
        byteLength: written.byteSize,
        sha256: written.sha256,
      },
    };
  } catch (error) {
    return redactHubFailure(
      mapAttachmentDeliveryFailure(error, conn.baseUrl, deps.signal),
      conn.headers,
    );
  }
}

/** Queries `GET /api/v2/diagnostics` via `hc<HubApi>`. */
export async function executeDiagnosticsCommand(
  deps: HubCliDependencies,
  input: ConnectionInput,
): Promise<HubQueryResult<HubDiagnostics>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v2.diagnostics.$get(
        undefined,
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubDiagnosticsSchema,
      });
    },
  );
}

/** Queries `GET /api/v2/execution-events` via `hc<HubApi>` ordered by original observedAt. */
export async function executeExecutionEventsCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly node?: string | undefined;
    readonly session?: string | undefined;
    readonly turn?: string | undefined;
    readonly from?: string | undefined;
    readonly to?: string | undefined;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubExecutionEventsPageResponse>> {
  const parsedQuery = hubExecutionWindowQuerySchema.safeParse({
    ...(input.node !== undefined ? { nodeId: input.node } : {}),
    ...(input.session !== undefined ? { sessionId: input.session } : {}),
    ...(input.turn !== undefined ? { turnId: input.turn } : {}),
    ...(input.from !== undefined ? { from: input.from } : {}),
    ...(input.to !== undefined ? { to: input.to } : {}),
    ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
  });
  if (!parsedQuery.success) {
    const issueMsg = formatHubValidationIssues(parsedQuery.error.issues);
    return {
      kind: "failure",
      code: "BAD_REQUEST",
      message: issueMsg || "Invalid execution-events query parameters.",
    };
  }

  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v2["execution-events"].$get(
        {
          query: {
            ...(parsedQuery.data.nodeId !== undefined
              ? { nodeId: parsedQuery.data.nodeId }
              : {}),
            ...(parsedQuery.data.sessionId !== undefined
              ? { sessionId: parsedQuery.data.sessionId }
              : {}),
            ...(parsedQuery.data.turnId !== undefined
              ? { turnId: parsedQuery.data.turnId }
              : {}),
            ...(parsedQuery.data.from !== undefined
              ? { from: parsedQuery.data.from }
              : {}),
            ...(parsedQuery.data.to !== undefined
              ? { to: parsedQuery.data.to }
              : {}),
            ...(parsedQuery.data.cursor !== undefined
              ? { cursor: parsedQuery.data.cursor }
              : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubExecutionEventsPageResponseSchema,
      });
    },
  );
}

/**
 * Incrementally streams `GET /api/v2/export/execution` to `archive.jsonl`,
 * downloads each inline attachment referenced by `transcript_entry` records via
 * `GET /api/v2/attachments/:attachmentId` with byte/hash verification, preserves
 * external references without fetching them, and commits files atomically only
 * after full completion.
 */
async function deliverHubArchiveExportStream(options: {
  readonly deps: HubCliDependencies;
  readonly input: ConnectionInput & {
    readonly out: string;
    readonly strict?: boolean | undefined;
  };
  readonly exportKind: "execution_window" | "ticket_graph";
  readonly endpointLabel: string;
  readonly openStream: (args: {
    readonly client: HubClient;
    readonly headers: Readonly<Record<string, string>>;
    readonly signal: AbortSignal | undefined;
  }) => Promise<{
    readonly status: number;
    readonly headers: Headers | Readonly<Record<string, string | undefined>>;
    readonly body: ReadableStream<Uint8Array> | null;
    json(): Promise<unknown>;
  }>;
}): Promise<HubQueryResult<ArchiveExportOutput>> {
  const { deps, input } = options;
  const conn = resolveHubConnection({
    hubUrl: input.hubUrl,
    token: input.token,
    env: deps.env,
  });
  if (!conn.ok) {
    return conn.failure;
  }

  try {
    validateExportDirectoryDestination(input.out, deps.cwd);
  } catch (error) {
    return mapExportDeliveryFailure(error, conn.baseUrl, deps.signal);
  }

  let exportResponse: Awaited<ReturnType<typeof options.openStream>>;
  try {
    exportResponse = await options.openStream({
      client: conn.client,
      headers: conn.headers,
      signal: deps.signal,
    });
  } catch (error) {
    return redactHubFailure(
      mapHubRequestException(error, conn.baseUrl, deps.signal),
      conn.headers,
    );
  }

  const protocolFailure = await checkHubProtocolResponse(
    exportResponse,
    conn.baseUrl,
  );
  if (protocolFailure !== undefined) {
    return redactHubFailure(protocolFailure, conn.headers);
  }
  if (exportResponse.status !== 200) {
    return redactHubFailure(
      await readHubHttpFailure(exportResponse, conn.baseUrl, deps.signal),
      conn.headers,
    );
  }
  if (deps.signal?.aborted) {
    await exportResponse.body?.cancel().catch(() => {});
    return redactHubFailure(createAbortedFailure(conn.baseUrl), conn.headers);
  }
  const rawContentType =
    exportResponse.headers instanceof Headers
      ? exportResponse.headers.get("content-type")
      : (exportResponse.headers["content-type"] ??
        exportResponse.headers["Content-Type"]);
  const mediaType = rawContentType?.split(";")[0]?.trim().toLowerCase();
  if (
    mediaType !== "application/x-ndjson" &&
    mediaType !== "application/ndjson" &&
    mediaType !== "application/jsonl"
  ) {
    await exportResponse.body?.cancel().catch(() => {});
    const contentTypeDetail =
      mediaType !== undefined && mediaType.length > 0
        ? `unexpected Content-Type '${mediaType}'`
        : "missing Content-Type";
    return redactHubFailure(
      {
        kind: "failure",
        code: "INVALID_RESPONSE",
        statusCode: 200,
        message: `Hub at '${conn.baseUrl}' returned ${contentTypeDetail} for NDJSON ${options.endpointLabel}.`,
      },
      conn.headers,
    );
  }
  if (exportResponse.body === null) {
    return {
      kind: "failure",
      code: "EXPORT_FAILED",
      message: `Hub ${options.endpointLabel} endpoint returned an empty response body.`,
    };
  }

  try {
    const delivered = await deliverArchiveExportBundleToDirectory({
      stream: exportResponse.body,
      outputDir: input.out,
      exportKind: options.exportKind,
      cwd: deps.cwd,
      ...(input.strict !== undefined ? { strict: input.strict } : {}),
      ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
      fetchAttachment: (att, signal) =>
        openHubAttachmentPayload({
          client: conn.client,
          baseUrl: conn.baseUrl,
          headers: conn.headers,
          signal,
          attachmentId: att.attachmentId,
          expectedByteLength: att.byteLength,
          expectedSha256: att.sha256,
        }),
    });

    return {
      kind: "ok",
      data: delivered,
    };
  } catch (error) {
    return redactHubFailure(
      mapExportDeliveryFailure(error, conn.baseUrl, deps.signal),
      conn.headers,
    );
  }
}

export async function executeExportCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly out: string;
    readonly node?: string | undefined;
    readonly session?: string | undefined;
    readonly turn?: string | undefined;
    readonly from?: string | undefined;
    readonly to?: string | undefined;
    readonly strict?: boolean | undefined;
  },
): Promise<HubQueryResult<ArchiveExportOutput>> {
  const parsedQuery = hubExportExecutionQuerySchema.safeParse({
    ...(input.node !== undefined ? { nodeId: input.node } : {}),
    ...(input.session !== undefined ? { sessionId: input.session } : {}),
    ...(input.turn !== undefined ? { turnId: input.turn } : {}),
    ...(input.from !== undefined ? { from: input.from } : {}),
    ...(input.to !== undefined ? { to: input.to } : {}),
  });
  if (!parsedQuery.success) {
    const issueMsg = formatHubValidationIssues(parsedQuery.error.issues);
    return {
      kind: "failure",
      code: "BAD_REQUEST",
      message: issueMsg || "Invalid export query parameters.",
    };
  }

  return deliverHubArchiveExportStream({
    deps,
    input,
    exportKind: "execution_window",
    endpointLabel: "export",
    openStream: ({ client, headers, signal }) =>
      client.api.v2.export.execution.$get(
        {
          query: parsedQuery.data,
        },
        requestInit(headers, signal),
      ),
  });
}

/**
 * Incrementally streams `GET /api/v2/export/ticket-graph/:ticketGraphId` to
 * `<out>/archive.jsonl`, downloads inline attachments referenced by write-turn
 * `transcript_entry` records without fetching external references, verifies
 * protocol v2 headers, schema, uniqueness, reserved names, and optional
 * `--strict` completeness (including missing archived write turns).
 */
export async function executeTicketsExportGraphCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly ticketGraphId: string;
    readonly out: string;
    readonly strict?: boolean | undefined;
  },
): Promise<HubQueryResult<ArchiveExportOutput>> {
  return deliverHubArchiveExportStream({
    deps,
    input,
    exportKind: "ticket_graph",
    endpointLabel: "ticket-graph export",
    openStream: ({ client, headers, signal }) =>
      client.api.v2.export["ticket-graph"][":ticketGraphId"].$get(
        {
          param: { ticketGraphId: input.ticketGraphId },
        },
        requestInit(headers, signal),
      ),
  });
}

/** Queries `GET /api/v2/ticket-graphs` via `hc<HubApi>`. */
export async function executeTicketsGraphsCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly node?: string | undefined;
    readonly graph?: string | undefined;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubTicketGraphsPageResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v2["ticket-graphs"].$get(
        {
          query: {
            ...(input.node !== undefined ? { nodeId: input.node } : {}),
            ...(input.graph !== undefined
              ? { ticketGraphId: input.graph }
              : {}),
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubTicketGraphsPageResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v2/ticket-graphs/:ticketGraphId/tickets` via `hc<HubApi>`. */
export async function executeTicketsListCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly ticketGraphId: string;
    readonly node?: string | undefined;
    readonly replica?: string | undefined;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubGraphTicketsPageResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v2["ticket-graphs"][
        ":ticketGraphId"
      ].tickets.$get(
        {
          param: { ticketGraphId: input.ticketGraphId },
          query: {
            ...(input.node !== undefined ? { nodeId: input.node } : {}),
            ...(input.replica !== undefined ? { copyRoot: input.replica } : {}),
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubGraphTicketsPageResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v2/ticket-graphs/:ticketGraphId/tickets/:ticketId/history` via `hc<HubApi>`. */
export async function executeTicketsHistoryCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly ticketGraphId: string;
    readonly ticketId: string;
    readonly node?: string | undefined;
    readonly replica?: string | undefined;
    readonly includeContent?: boolean | undefined;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubTicketHistoryPageResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v2["ticket-graphs"][
        ":ticketGraphId"
      ].tickets[":ticketId"].history.$get(
        {
          param: {
            ticketGraphId: input.ticketGraphId,
            ticketId: input.ticketId,
          },
          query: {
            ...(input.node !== undefined ? { nodeId: input.node } : {}),
            ...(input.replica !== undefined ? { copyRoot: input.replica } : {}),
            ...(input.includeContent === true
              ? { includeContent: "true" }
              : {}),
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubTicketHistoryPageResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v2/ticket-observations` via `hc<HubApi>`. */
export async function executeTicketsObservationsCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly graph?: string | undefined;
    readonly ticket?: string | undefined;
    readonly node?: string | undefined;
    readonly replica?: string | undefined;
    readonly operation?: TicketObservationOperation | undefined;
    readonly from?: string | undefined;
    readonly to?: string | undefined;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubTicketObservationsPageResponse>> {
  const checked = hubTicketObservationsQuerySchema.safeParse({
    ...(input.graph !== undefined ? { ticketGraphId: input.graph } : {}),
    ...(input.ticket !== undefined ? { ticketId: input.ticket } : {}),
    ...(input.node !== undefined ? { nodeId: input.node } : {}),
    ...(input.replica !== undefined ? { copyRoot: input.replica } : {}),
    ...(input.operation !== undefined ? { operation: input.operation } : {}),
    ...(input.from !== undefined ? { from: input.from } : {}),
    ...(input.to !== undefined ? { to: input.to } : {}),
    ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
  });
  if (!checked.success) {
    return {
      kind: "failure",
      code: "BAD_REQUEST",
      message: formatHubValidationIssues(checked.error.issues),
    };
  }
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v2["ticket-observations"].$get(
        {
          query: {
            ...(input.graph !== undefined
              ? { ticketGraphId: input.graph }
              : {}),
            ...(input.ticket !== undefined ? { ticketId: input.ticket } : {}),
            ...(input.node !== undefined ? { nodeId: input.node } : {}),
            ...(input.replica !== undefined ? { copyRoot: input.replica } : {}),
            ...(input.operation !== undefined
              ? { operation: input.operation }
              : {}),
            ...(input.from !== undefined ? { from: input.from } : {}),
            ...(input.to !== undefined ? { to: input.to } : {}),
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubTicketObservationsPageResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v2/ticket-observations/:factId` via `hc<HubApi>`. */
export async function executeTicketsObservationDetailCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly factId: string;
    readonly includeContent?: boolean | undefined;
  },
): Promise<HubQueryResult<HubTicketObservationDetailResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v2["ticket-observations"][":factId"].$get(
        {
          param: { factId: input.factId },
          query:
            input.includeContent === true ? { includeContent: "true" } : {},
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubTicketObservationDetailResponseSchema,
      });
    },
  );
}

/**
 * Queries `GET /api/v2/turns/:turnId/ticket-changes` or
 * `GET /api/v2/sessions/:sessionId/ticket-changes`, routing by ID prefix
 * (`trn_` vs `ses_`) with exact primary-404 fallback.
 */
export async function executeTicketChangesCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly id: string;
    readonly includeContent?: boolean | undefined;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubOriginTicketChangesPageResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const query = {
        ...(input.includeContent === true
          ? { includeContent: "true" as const }
          : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      };
      return executeScopedHubQuery({
        id: input.id,
        fetchByTurn: async () => {
          const res = await client.api.v2.turns[":turnId"][
            "ticket-changes"
          ].$get(
            {
              param: { turnId: input.id },
              query,
            },
            requestInit(headers, signal),
          );
          return parseHubJsonResponse({
            response: res,
            baseUrl,
            signal,
            schema: hubOriginTicketChangesPageResponseSchema,
          });
        },
        fetchBySession: async () => {
          const res = await client.api.v2.sessions[":sessionId"][
            "ticket-changes"
          ].$get(
            {
              param: { sessionId: input.id },
              query,
            },
            requestInit(headers, signal),
          );
          return parseHubJsonResponse({
            response: res,
            baseUrl,
            signal,
            schema: hubOriginTicketChangesPageResponseSchema,
          });
        },
      });
    },
  );
}

/**
 * Incrementally streams `GET /api/v2/export/tickets` to `<out>/archive.jsonl`,
 * verifying protocol v2 headers, schema, uniqueness, destination reserved names
 * (`archive.jsonl`, `transcript.jsonl`, `attachments`), and optional `--strict`
 * completeness without mixing in execution records.
 */
export async function executeTicketsExportCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly out: string;
    readonly node?: string | undefined;
    readonly graph?: string | undefined;
    readonly from?: string | undefined;
    readonly to?: string | undefined;
    readonly strict?: boolean | undefined;
  },
): Promise<HubQueryResult<ArchiveExportOutput>> {
  const parsedQuery = hubExportTicketsQuerySchema.safeParse({
    ...(input.node !== undefined ? { nodeId: input.node } : {}),
    ...(input.graph !== undefined ? { ticketGraphId: input.graph } : {}),
    ...(input.from !== undefined ? { from: input.from } : {}),
    ...(input.to !== undefined ? { to: input.to } : {}),
  });
  if (!parsedQuery.success) {
    const issueMsg = formatHubValidationIssues(parsedQuery.error.issues);
    return {
      kind: "failure",
      code: "BAD_REQUEST",
      message: issueMsg || "Invalid ticket export query parameters.",
    };
  }

  const conn = resolveHubConnection({
    hubUrl: input.hubUrl,
    token: input.token,
    env: deps.env,
  });
  if (!conn.ok) {
    return conn.failure;
  }

  try {
    validateExportDirectoryDestination(input.out, deps.cwd);
  } catch (error) {
    return mapExportDeliveryFailure(error, conn.baseUrl, deps.signal);
  }

  let exportResponse: Awaited<
    ReturnType<HubClient["api"]["v2"]["export"]["tickets"]["$get"]>
  >;
  try {
    exportResponse = await conn.client.api.v2.export.tickets.$get(
      {
        query: parsedQuery.data,
      },
      requestInit(conn.headers, deps.signal),
    );
  } catch (error) {
    return redactHubFailure(
      mapHubRequestException(error, conn.baseUrl, deps.signal),
      conn.headers,
    );
  }

  const protocolFailure = await checkHubProtocolResponse(
    exportResponse,
    conn.baseUrl,
  );
  if (protocolFailure !== undefined) {
    return redactHubFailure(protocolFailure, conn.headers);
  }
  if (exportResponse.status !== 200) {
    return redactHubFailure(
      await readHubHttpFailure(exportResponse, conn.baseUrl, deps.signal),
      conn.headers,
    );
  }
  if (deps.signal?.aborted) {
    await exportResponse.body?.cancel().catch(() => {});
    return redactHubFailure(createAbortedFailure(conn.baseUrl), conn.headers);
  }
  const mediaType = exportResponse.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  if (
    mediaType !== "application/x-ndjson" &&
    mediaType !== "application/ndjson" &&
    mediaType !== "application/jsonl"
  ) {
    await exportResponse.body?.cancel().catch(() => {});
    const contentTypeDetail =
      mediaType !== undefined && mediaType.length > 0
        ? `unexpected Content-Type '${mediaType}'`
        : "missing Content-Type";
    return redactHubFailure(
      {
        kind: "failure",
        code: "INVALID_RESPONSE",
        statusCode: 200,
        message: `Hub at '${conn.baseUrl}' returned ${contentTypeDetail} for NDJSON ticket export.`,
      },
      conn.headers,
    );
  }
  if (exportResponse.body === null) {
    return {
      kind: "failure",
      code: "EXPORT_FAILED",
      message: "Hub ticket export endpoint returned an empty response body.",
    };
  }

  try {
    const delivered = await deliverTicketArchiveExport({
      stream: exportResponse.body,
      outputDir: input.out,
      cwd: deps.cwd,
      ...(input.strict !== undefined ? { strict: input.strict } : {}),
      ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
    });
    return {
      kind: "ok",
      data: delivered,
    };
  } catch (error) {
    return redactHubFailure(
      mapExportDeliveryFailure(error, conn.baseUrl, deps.signal),
      conn.headers,
    );
  }
}
