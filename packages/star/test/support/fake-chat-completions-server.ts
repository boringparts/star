import http from "node:http";

import { z } from "zod";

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

export type FakeChatStep = {
  readonly headers?: Readonly<Record<string, string>>;
  readonly delayMs?: number;
  readonly handleToolless?: boolean;
  readonly httpError?: {
    readonly status: number;
    readonly body: unknown;
    readonly headers?: Readonly<Record<string, string>>;
  };
  readonly hangUntilAborted?: boolean;
  readonly reasoningDeltas?: readonly string[];
  readonly textDeltas?: readonly string[];
  readonly text?: string;
  readonly toolCalls?: readonly FakeChatToolCallSpec[];
  readonly streamErrorAfterStart?: {
    readonly message: string;
    readonly code?: string;
  };
  readonly usage?: FakeChatUsage;
};

export type RecordedChatRequest = {
  readonly seq: number;
  readonly method: string;
  readonly url: string;
  readonly providerPrefix: string;
  readonly authorization?: string | undefined;
  readonly model?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly stream: boolean;
  readonly messages: readonly Record<string, unknown>[];
  readonly tools?: readonly unknown[] | undefined;
  readonly hasTools: boolean;
  readonly latestUserText: string;
  readonly latestToolResult?: string | undefined;
  readonly rawBody: Record<string, unknown>;
};

export type FakeChatResolverContext = {
  readonly seq: number;
  readonly request: RecordedChatRequest;
  readonly latestUserText: string;
  readonly latestToolResult?: string | undefined;
};

export type FakeChatCompletionsServerHandle = {
  readonly baseUrl: string;
  readonly recordedRequests: readonly RecordedChatRequest[];
  urlForPrefix(prefix?: string): string;
  setHandler(
    handler: (
      ctx: FakeChatResolverContext,
    ) => FakeChatStep | Promise<FakeChatStep>,
  ): void;
  setQueue(steps: readonly FakeChatStep[]): void;
  clearRequests(): void;
  close(): Promise<void>;
};

function messageContentToText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part !== "object" || part === null) {
      continue;
    }
    const parsed = z
      .looseObject({ type: z.unknown(), text: z.unknown() })
      .safeParse(part);
    if (
      parsed.success &&
      parsed.data.type === "text" &&
      typeof parsed.data.text === "string"
    ) {
      parts.push(parsed.data.text);
    }
  }
  return parts.join("\n");
}

function extractLatestUserText(
  messages: readonly Record<string, unknown>[],
): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role === "user") {
      const text = messageContentToText(msg.content);
      if (text.length > 0) {
        return text;
      }
    }
  }
  return "";
}

function extractLatestToolResult(
  messages: readonly Record<string, unknown>[],
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role === "tool") {
      return messageContentToText(msg.content);
    }
  }
  return undefined;
}

function normalizeRoutePrefix(url: string): string | undefined {
  const pathname = url.split("?")[0] ?? "";
  const match = /^(.*?)\/v1\/chat\/completions$/u.exec(pathname);
  if (match === null) {
    return undefined;
  }
  const prefix = match[1] ?? "";
  return prefix.length > 0 ? prefix : "/";
}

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

function waitAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0) {
    return Promise.resolve(!signal.aborted);
  }
  if (signal.aborted) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function readJsonBody(
  req: http.IncomingMessage,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (raw.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = z.record(z.string(), z.unknown()).parse(JSON.parse(raw));
        resolve(parsed);
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function formatSseChunk(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/**
 * Starts a deterministic `127.0.0.1` OpenAI Chat Completions SSE/JSON mock
 * server compatible with OpenCode `@opencode/ai/providers/openai-compatible`.
 * Supports multiple URL prefixes (for multi-provider isolation tests), automatic
 * handling of concurrent toolless title-generation requests, tool calls,
 * controllable stream hangs for interrupt tests, and `429`/provider errors.
 */
export async function startFakeChatCompletionsServer(): Promise<FakeChatCompletionsServerHandle> {
  const recordedRequests: RecordedChatRequest[] = [];
  let seq = 0;
  let stepQueue: FakeChatStep[] = [];
  let customHandler:
    | ((ctx: FakeChatResolverContext) => FakeChatStep | Promise<FakeChatStep>)
    | undefined;

  const server = http.createServer(async (req, res) => {
    const reqUrl = req.url ?? "/";
    const providerPrefix = normalizeRoutePrefix(reqUrl);
    if (req.method !== "POST" || providerPrefix === undefined) {
      res.statusCode = 404;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          error: { message: `Not found: ${req.method ?? "GET"} ${reqUrl}` },
        }),
      );
      return;
    }

    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    let rawBody: Record<string, unknown>;
    try {
      rawBody = await readJsonBody(req);
    } catch {
      res.statusCode = 400;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: { message: "Invalid JSON body" } }));
      return;
    }

    const messages = Array.isArray(rawBody.messages)
      ? rawBody.messages.filter(
          (item): item is Record<string, unknown> =>
            typeof item === "object" && item !== null && !Array.isArray(item),
        )
      : [];
    const tools = Array.isArray(rawBody.tools) ? rawBody.tools : undefined;
    const hasTools = tools !== undefined && tools.length > 0;
    const stream = rawBody.stream === true;
    const model = typeof rawBody.model === "string" ? rawBody.model : undefined;
    const reasoningObj = z
      .looseObject({ effort: z.string() })
      .safeParse(rawBody.reasoning);
    const reasoningEffort =
      typeof rawBody.reasoning_effort === "string"
        ? rawBody.reasoning_effort
        : reasoningObj.success
          ? reasoningObj.data.effort
          : undefined;
    const latestUserText = extractLatestUserText(messages);
    const latestToolResult = extractLatestToolResult(messages);
    const authorization =
      typeof req.headers.authorization === "string"
        ? req.headers.authorization
        : undefined;

    seq += 1;
    const recorded: RecordedChatRequest = {
      seq,
      method: req.method ?? "POST",
      url: reqUrl,
      providerPrefix,
      ...(authorization !== undefined ? { authorization } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      stream,
      messages,
      ...(tools !== undefined ? { tools } : {}),
      hasTools,
      latestUserText,
      ...(latestToolResult !== undefined ? { latestToolResult } : {}),
      rawBody,
    };
    recordedRequests.push(recorded);

    // OpenCode dispatches background title generation without `tools` alongside
    // the active turn; auto-answer it so test queues only see agent requests.
    if (!hasTools && customHandler === undefined) {
      await respondChatCompletion({
        res,
        stream,
        model: model ?? "fake-model",
        step: {
          text: "Test Session",
          usage: {
            prompt_tokens: 5,
            completion_tokens: 2,
            total_tokens: 7,
          },
        },
        signal: abortController.signal,
      });
      return;
    }

    let step: FakeChatStep;
    if (customHandler !== undefined) {
      step = await customHandler({
        seq: recorded.seq,
        request: recorded,
        latestUserText,
        ...(latestToolResult !== undefined ? { latestToolResult } : {}),
      });
      if (!hasTools && step.handleToolless !== true) {
        await respondChatCompletion({
          res,
          stream,
          model: model ?? "fake-model",
          step: {
            text: "Test Session",
            usage: {
              prompt_tokens: 5,
              completion_tokens: 2,
              total_tokens: 7,
            },
          },
          signal: abortController.signal,
        });
        return;
      }
    } else {
      step = stepQueue.shift() ?? { text: "OK" };
    }

    if (step.delayMs !== undefined && step.delayMs > 0) {
      const completedWait = await waitAbortable(
        step.delayMs,
        abortController.signal,
      );
      if (!completedWait) {
        return;
      }
    }

    if (step.httpError !== undefined) {
      res.statusCode = step.httpError.status;
      res.setHeader("content-type", "application/json");
      for (const [k, v] of Object.entries({
        ...step.headers,
        ...step.httpError.headers,
      })) {
        res.setHeader(k, v);
      }
      res.end(JSON.stringify(step.httpError.body));
      return;
    }

    await respondChatCompletion({
      res,
      stream,
      model: model ?? "fake-model",
      step,
      signal: abortController.signal,
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });

  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Expected IPv4 address for fake chat completions server");
  }
  const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

  return {
    baseUrl,
    recordedRequests,
    urlForPrefix(prefix = "") {
      if (prefix === "" || prefix === "/") {
        return baseUrl;
      }
      const normalized = prefix.startsWith("/") ? prefix : `/${prefix}`;
      return `${baseUrl}${normalized.replace(/\/+$/u, "")}`;
    },
    setHandler(handler) {
      customHandler = handler;
    },
    setQueue(steps) {
      customHandler = undefined;
      stepQueue = [...steps];
    },
    clearRequests() {
      recordedRequests.length = 0;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

async function respondChatCompletion(options: {
  readonly res: http.ServerResponse;
  readonly stream: boolean;
  readonly model: string;
  readonly step: FakeChatStep;
  readonly signal: AbortSignal;
}): Promise<void> {
  const { res, stream, model, step, signal } = options;
  const chunkId = `chatcmpl_${String(Date.now())}`;
  const created = Math.floor(Date.now() / 1000);
  const usagePayload = buildUsagePayload(step.usage);
  const textDeltas =
    step.textDeltas ?? (step.text !== undefined ? [step.text] : []);
  const reasoningDeltas = step.reasoningDeltas ?? [];
  const toolCalls = step.toolCalls ?? [];

  if (step.headers !== undefined) {
    for (const [k, v] of Object.entries(step.headers)) {
      res.setHeader(k, v);
    }
  }

  if (!stream) {
    if (step.hangUntilAborted === true) {
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return;
    }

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

  const writeChunk = (
    delta: Record<string, unknown>,
    finishReason: string | null = null,
    usage?: unknown,
  ) => {
    if (signal.aborted || res.destroyed) {
      return;
    }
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
    if (!signal.aborted && !res.destroyed) {
      res.write(
        formatSseChunk({
          error: {
            message: step.streamErrorAfterStart.message,
            code: step.streamErrorAfterStart.code ?? "server_error",
          },
        }),
      );
      res.end();
    }
    return;
  }

  if (step.hangUntilAborted === true) {
    await new Promise<void>((resolve) => {
      if (signal.aborted || res.destroyed) {
        resolve();
        return;
      }
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    return;
  }

  const finishReason = toolCalls.length > 0 ? "tool_calls" : "stop";
  writeChunk({}, finishReason, usagePayload);
  if (!signal.aborted && !res.destroyed) {
    res.write("data: [DONE]\n\n");
    res.end();
  }
}
