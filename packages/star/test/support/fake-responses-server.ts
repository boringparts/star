import type http from "node:http";

import {
  type FakeModelServer,
  type FakeModelStep,
  type ModelRequest,
  type TurnContext,
  messageRecords,
  startFakeModelServer,
  turnContext,
} from "./fake-model-server.ts";

export type FakeResponsesUsage = {
  readonly input_tokens: number;
  readonly cached_tokens: number;
  readonly cache_write_tokens: number;
  readonly output_tokens: number;
  readonly reasoning_tokens: number;
  readonly total_tokens: number;
};

export type FakeResponsesOutputItem =
  | {
      readonly kind: "reasoning";
      readonly id: string;
      readonly summaryDeltas?: readonly string[];
      readonly textDeltas?: readonly string[];
      readonly summary?: readonly string[];
      readonly content?: readonly string[];
    }
  | {
      readonly kind: "function_call";
      readonly id: string;
      readonly callId: string;
      readonly name: string;
      readonly arguments: Record<string, unknown>;
    }
  | {
      readonly kind: "message";
      readonly id: string;
      readonly phase?: "commentary" | "partial_answer" | "final_answer";
      readonly textDeltas?: readonly string[];
      readonly text: string;
    };

export type FakeResponsesStep = FakeModelStep & {
  /** Complete native SSE sequence. Each event uses its own type as the event name. */
  readonly events?: readonly {
    readonly type: string;
    readonly [key: string]: unknown;
  }[];
  readonly streamFailedAfterCreated?: {
    readonly code: string;
    readonly message: string;
  };
  readonly items?: readonly FakeResponsesOutputItem[];
  /** null omits usage. An omitted option supplies the default test counts. */
  readonly usage?: FakeResponsesUsage | null;
};

export type FakeRateLimitWindowInput = {
  readonly usedPercent: number;
  readonly windowDurationMins: number;
  readonly resetsAtSec: number;
};

export type FakeWhamUsageConfig = {
  readonly planType?: string;
  readonly allowed?: boolean;
  readonly limitReached?: boolean;
  readonly primary?: FakeRateLimitWindowInput | null;
  readonly secondary?: FakeRateLimitWindowInput | null;
};

type RecordedResponsesRequest = ModelRequest &
  TurnContext & {
    readonly input: readonly Record<string, unknown>[];
  };

type FakeResponsesServerHandle = FakeModelServer<
  RecordedResponsesRequest,
  FakeResponsesStep
> & {
  readonly responsesBaseUrl: string;
  readonly chatgptBaseUrl: string;
  setWhamUsage(config: FakeWhamUsageConfig): void;
};

function writeSseEvent(
  res: http.ServerResponse,
  eventName: string,
  payload: unknown,
): void {
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function defaultUsage(): FakeResponsesUsage {
  return {
    input_tokens: 20,
    cached_tokens: 4,
    cache_write_tokens: 2,
    output_tokens: 10,
    reasoning_tokens: 3,
    total_tokens: 30,
  };
}

function formatWhamWindow(win: FakeRateLimitWindowInput | null | undefined) {
  if (win === null || win === undefined) {
    return null;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    used_percent: win.usedPercent,
    limit_window_seconds: win.windowDurationMins * 60,
    reset_after_seconds: Math.max(0, win.resetsAtSec - nowSec),
    reset_at: win.resetsAtSec,
  };
}

/**
 * Starts a deterministic local `127.0.0.1` HTTP server implementing OpenAI Responses SSE
 * (`/v1/responses`) and optional local ChatGPT `/backend-api/wham/usage` for Codex harness tests.
 */
export async function startFakeResponsesServer(options?: {
  readonly whamUsage?: FakeWhamUsageConfig;
}): Promise<FakeResponsesServerHandle> {
  let whamUsage: FakeWhamUsageConfig = options?.whamUsage ?? {
    planType: "plus",
    allowed: true,
    limitReached: false,
    primary: {
      usedPercent: 15,
      windowDurationMins: 300,
      resetsAtSec: 1_797_200_000,
    },
    secondary: {
      usedPercent: 8,
      windowDurationMins: 10080,
      resetsAtSec: 1_797_600_000,
    },
  };
  const server = await startFakeModelServer<
    RecordedResponsesRequest,
    FakeResponsesStep
  >({
    endpoint: "/responses",
    parse(request) {
      const input = messageRecords(request.rawBody.input);
      return { ...request, input, ...turnContext(input) };
    },
    defaultStep: (request) => ({
      items: [
        {
          kind: "message",
          id: `msg_${String(request.seq)}`,
          phase: "final_answer",
          text: `Fake response #${String(request.seq)}`,
        },
      ],
    }),
    usage: () => ({
      plan_type: whamUsage.planType ?? "plus",
      rate_limit: {
        allowed: whamUsage.allowed ?? true,
        limit_reached: whamUsage.limitReached ?? false,
        primary_window: formatWhamWindow(whamUsage.primary),
        secondary_window: formatWhamWindow(whamUsage.secondary),
      },
    }),
    respond: respondResponses,
  });
  return {
    ...server,
    responsesBaseUrl: `${server.baseUrl}/v1`,
    chatgptBaseUrl: `${server.baseUrl}/backend-api`,
    setWhamUsage(config) {
      whamUsage = config;
    },
  };
}

function respondResponses(
  res: http.ServerResponse,
  request: RecordedResponsesRequest,
  step: FakeResponsesStep,
): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
  if (step.events) {
    for (const event of step.events) writeSseEvent(res, event.type, event);
    if (!step.hangUntilAborted) res.end();
    return;
  }
  const responseId = `resp_${String(request.seq)}`;
  writeSseEvent(res, "response.created", {
    type: "response.created",
    response: { id: responseId, status: "in_progress" },
  });

  if (step.streamFailedAfterCreated !== undefined) {
    writeSseEvent(res, "response.failed", {
      type: "response.failed",
      response: {
        id: responseId,
        status: "failed",
        error: {
          code: step.streamFailedAfterCreated.code,
          message: step.streamFailedAfterCreated.message,
        },
      },
    });
    res.end();
    return;
  }

  if (step.hangUntilAborted) {
    return;
  }

  const items = step.items ?? [];
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx]!;
    if (item.kind === "reasoning") {
      writeSseEvent(res, "response.output_item.added", {
        type: "response.output_item.added",
        output_index: idx,
        item: {
          id: item.id,
          type: "reasoning",
          summary: [],
          content: [],
        },
      });
      const summaryDeltas = item.summaryDeltas ?? [];
      if (summaryDeltas.length > 0) {
        writeSseEvent(res, "response.reasoning_summary_part.added", {
          type: "response.reasoning_summary_part.added",
          item_id: item.id,
          output_index: idx,
          summary_index: 0,
          part: { type: "summary_text", text: "" },
        });
        for (const delta of summaryDeltas) {
          writeSseEvent(res, "response.reasoning_summary_text.delta", {
            type: "response.reasoning_summary_text.delta",
            item_id: item.id,
            output_index: idx,
            summary_index: 0,
            delta,
          });
        }
      }
      for (const delta of item.textDeltas ?? []) {
        writeSseEvent(res, "response.reasoning_text.delta", {
          type: "response.reasoning_text.delta",
          item_id: item.id,
          output_index: idx,
          content_index: 0,
          delta,
        });
      }
      const summaryList =
        item.summary ??
        (summaryDeltas.length > 0 ? [summaryDeltas.join("")] : []);
      const contentList =
        item.content ??
        (item.textDeltas !== undefined && item.textDeltas.length > 0
          ? [item.textDeltas.join("")]
          : []);
      writeSseEvent(res, "response.output_item.done", {
        type: "response.output_item.done",
        output_index: idx,
        item: {
          id: item.id,
          type: "reasoning",
          summary: summaryList.map((text) => ({
            type: "summary_text",
            text,
          })),
          content: contentList.map((text) => ({
            type: "reasoning_text",
            text,
          })),
        },
      });
    } else if (item.kind === "function_call") {
      writeSseEvent(res, "response.output_item.added", {
        type: "response.output_item.added",
        output_index: idx,
        item: {
          id: item.id,
          type: "function_call",
          call_id: item.callId,
          name: item.name,
          arguments: "",
        },
      });
      writeSseEvent(res, "response.output_item.done", {
        type: "response.output_item.done",
        output_index: idx,
        item: {
          id: item.id,
          type: "function_call",
          call_id: item.callId,
          name: item.name,
          arguments: JSON.stringify(item.arguments),
        },
      });
    } else {
      writeSseEvent(res, "response.output_item.added", {
        type: "response.output_item.added",
        output_index: idx,
        item: {
          id: item.id,
          type: "message",
          role: "assistant",
          status: "in_progress",
          ...(item.phase !== undefined ? { phase: item.phase } : {}),
          content: [],
        },
      });
      for (const delta of item.textDeltas ?? []) {
        writeSseEvent(res, "response.output_text.delta", {
          type: "response.output_text.delta",
          item_id: item.id,
          output_index: idx,
          content_index: 0,
          delta,
        });
      }
      writeSseEvent(res, "response.output_item.done", {
        type: "response.output_item.done",
        output_index: idx,
        item: {
          id: item.id,
          type: "message",
          role: "assistant",
          status: "completed",
          ...(item.phase !== undefined ? { phase: item.phase } : {}),
          content: [{ type: "output_text", text: item.text }],
        },
      });
    }
  }

  const usage = step.usage === undefined ? defaultUsage() : step.usage;
  writeSseEvent(res, "response.completed", {
    type: "response.completed",
    response: {
      id: responseId,
      status: "completed",
      usage:
        usage === null
          ? undefined
          : {
              input_tokens: usage.input_tokens,
              input_tokens_details: {
                cached_tokens: usage.cached_tokens,
                cache_write_tokens: usage.cache_write_tokens,
              },
              output_tokens: usage.output_tokens,
              output_tokens_details: {
                reasoning_tokens: usage.reasoning_tokens,
              },
              total_tokens: usage.total_tokens,
            },
    },
  });
  res.end();
}
