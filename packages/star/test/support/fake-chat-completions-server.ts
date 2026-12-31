import type http from "node:http";

import { z } from "zod";

import {
  type FakeModelServer,
  type FakeModelStep,
  type ModelRequest,
  type TurnContext,
  type ModelResolverContext,
  messageRecords,
  startFakeModelServer,
  turnContext,
} from "./fake-model-server.ts";

export type FakeChatUsage = {
  readonly prompt_tokens: number;
  readonly cached_tokens?: number | undefined;
  readonly cache_creation_tokens?: number | undefined;
  readonly completion_tokens: number;
  readonly reasoning_tokens?: number | undefined;
  readonly total_tokens?: number | undefined;
  readonly cost?: number | undefined;
};

export type FakeChatToolCallSpec = {
  readonly id: string;
  readonly name: string;
  readonly arguments: string | Record<string, unknown>;
};

export type FakeChatStep = FakeModelStep & {
  /** Complete native SSE data sequence, including any final [DONE] marker. */
  readonly chunks?: readonly (Record<string, unknown> | "[DONE]")[];
  readonly reasoningDeltas?: readonly string[];
  readonly textDeltas?: readonly string[];
  readonly text?: string;
  readonly toolCalls?: readonly FakeChatToolCallSpec[];
  readonly streamErrorAfterStart?: {
    readonly message: string;
    readonly code?: string;
  };
  /** null omits usage. An omitted option supplies the default test counts. */
  readonly usage?: FakeChatUsage | null;
};

type RecordedChatRequest = ModelRequest &
  TurnContext & {
    readonly providerPrefix: string;
    readonly isTask: boolean;
    readonly messages: readonly Record<string, unknown>[];
  };

export type FakeChatResolverContext = ModelResolverContext<RecordedChatRequest>;

export type FakeChatCompletionsServerHandle = FakeModelServer<
  RecordedChatRequest,
  FakeChatStep
> & {
  urlForPrefix(prefix?: string): string;
};

function buildUsagePayload(usage: FakeChatUsage | undefined) {
  const resolved = usage ?? {
    prompt_tokens: 12,
    completion_tokens: 6,
    total_tokens: 18,
  };
  const totalTokens =
    resolved.total_tokens ??
    resolved.prompt_tokens + resolved.completion_tokens;
  return {
    prompt_tokens: resolved.prompt_tokens,
    completion_tokens: resolved.completion_tokens,
    total_tokens: totalTokens,
    ...(resolved.cached_tokens !== undefined ||
    resolved.cache_creation_tokens !== undefined
      ? {
          prompt_tokens_details: {
            ...(resolved.cached_tokens !== undefined
              ? { cached_tokens: resolved.cached_tokens }
              : {}),
            ...(resolved.cache_creation_tokens !== undefined
              ? { cache_creation_tokens: resolved.cache_creation_tokens }
              : {}),
          },
        }
      : {}),
    ...(resolved.reasoning_tokens !== undefined
      ? {
          completion_tokens_details: {
            reasoning_tokens: resolved.reasoning_tokens,
          },
        }
      : {}),
    ...(resolved.cost !== undefined ? { cost: resolved.cost } : {}),
  };
}

function formatSseChunk(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

// mcode can request a title through a dedicated tool even while an agent turn is running.
const titleTools = z.tuple([
  z.object({ function: z.object({ name: z.literal("submit_session_title") }) }),
]);

export async function startFakeChatCompletionsServer(): Promise<FakeChatCompletionsServerHandle> {
  const endpoint = "/v1/chat/completions";
  const server = await startFakeModelServer<RecordedChatRequest, FakeChatStep>({
    endpoint,
    parse(request) {
      const messages = messageRecords(request.rawBody.messages);
      return {
        ...request,
        providerPrefix:
          request.url.split("?")[0]!.slice(0, -endpoint.length) || "/",
        messages,
        isTask:
          request.hasTools && !titleTools.safeParse(request.tools).success,
        ...turnContext(messages),
      };
    },
    auxiliaryStep(request) {
      if (request.isTask) return undefined;
      if (request.hasTools) {
        return {
          toolCalls: [
            {
              id: `title_${String(request.seq)}`,
              name: "submit_session_title",
              arguments: { title: "Test Session" },
            },
          ],
        };
      }
      return request.stream
        ? {
            text: "Test Session",
            usage: { prompt_tokens: 5, completion_tokens: 2 },
          }
        : { text: "OK", usage: { prompt_tokens: 10, completion_tokens: 2 } };
    },
    defaultStep: () => ({ text: "OK" }),
    respond: respondChatCompletion,
  });
  return {
    ...server,
    urlForPrefix(prefix = "") {
      const normalized = prefix.startsWith("/") ? prefix : `/${prefix}`;
      return `${server.baseUrl}${normalized.replace(/\/+$/u, "")}`;
    },
  };
}

function respondChatCompletion(
  res: http.ServerResponse,
  request: RecordedChatRequest,
  step: FakeChatStep,
): void {
  const { stream, model = "fake-model" } = request;
  const chunkId = `chatcmpl_${String(request.seq)}`;
  const created = Math.floor(Date.now() / 1000);
  const usagePayload =
    step.usage === null ? undefined : buildUsagePayload(step.usage);
  const textDeltas =
    step.textDeltas ?? (step.text !== undefined ? [step.text] : []);
  const reasoningDeltas = step.reasoningDeltas ?? [];
  const toolCalls = step.toolCalls ?? [];

  if (!stream) {
    if (step.hangUntilAborted) return;
    const fullText = textDeltas.join("");
    const fullReasoning = reasoningDeltas.join("");
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        id: chunkId,
        object: "chat.completion",
        created,
        model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: fullText.length > 0 ? fullText : null,
              ...(fullReasoning.length > 0
                ? { reasoning_content: fullReasoning }
                : {}),
              ...(toolCalls.length > 0
                ? {
                    tool_calls: toolCalls.map((call) => ({
                      id: call.id,
                      type: "function",
                      function: {
                        name: call.name,
                        arguments:
                          typeof call.arguments === "string"
                            ? call.arguments
                            : JSON.stringify(call.arguments),
                      },
                    })),
                  }
                : {}),
            },
            finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
          },
        ],
        usage: usagePayload,
      }),
    );
    return;
  }

  res.statusCode = 200;
  res.setHeader("content-type", "text/event-stream; charset=utf-8");
  res.setHeader("cache-control", "no-cache");
  res.setHeader("connection", "keep-alive");
  res.flushHeaders();
  if (step.chunks) {
    for (const chunk of step.chunks) {
      res.write(
        chunk === "[DONE]" ? "data: [DONE]\n\n" : formatSseChunk(chunk),
      );
    }
    if (!step.hangUntilAborted) res.end();
    return;
  }

  const writeChunk = (
    delta: Record<string, unknown>,
    finishReason: string | null = null,
    usage?: unknown,
  ) => {
    res.write(
      formatSseChunk({
        id: chunkId,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
          {
            index: 0,
            delta,
            finish_reason: finishReason,
          },
        ],
        ...(usage !== undefined ? { usage } : {}),
      }),
    );
  };

  writeChunk({ role: "assistant" });

  for (const delta of reasoningDeltas) {
    writeChunk({ reasoning_content: delta });
  }
  for (const delta of textDeltas) {
    writeChunk({ content: delta });
  }

  for (let idx = 0; idx < toolCalls.length; idx += 1) {
    const call = toolCalls[idx]!;
    const argStr =
      typeof call.arguments === "string"
        ? call.arguments
        : JSON.stringify(call.arguments);
    writeChunk({
      tool_calls: [
        {
          index: idx,
          id: call.id,
          type: "function",
          function: {
            name: call.name,
            arguments: argStr,
          },
        },
      ],
    });
  }

  if (step.streamErrorAfterStart !== undefined) {
    res.write(
      formatSseChunk({
        error: {
          message: step.streamErrorAfterStart.message,
          code: step.streamErrorAfterStart.code ?? "server_error",
        },
      }),
    );
    res.end();
    return;
  }

  if (step.hangUntilAborted) return;
  const finishReason = toolCalls.length > 0 ? "tool_calls" : "stop";
  writeChunk({}, finishReason, usagePayload);
  res.end("data: [DONE]\n\n");
}
