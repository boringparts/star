import http from "node:http";

import { z } from "zod";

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

export type FakeResponsesStep = {
  readonly headers?: Readonly<Record<string, string>>;
  readonly delayMs?: number;
  readonly httpError?: {
    readonly status: number;
    readonly body: unknown;
  };
  readonly streamFailedAfterCreated?: {
    readonly code: string;
    readonly message: string;
  };
  readonly hangUntilAborted?: boolean;
  readonly items?: readonly FakeResponsesOutputItem[];
  readonly usage?: FakeResponsesUsage;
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

export type RecordedResponsesRequest = {
  readonly seq: number;
  readonly url: string;
  readonly method: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly input: readonly unknown[];
  readonly tools?: readonly unknown[];
  readonly rawBody: Record<string, unknown>;
};

export type FakeResponsesResolverContext = {
  readonly seq: number;
  readonly request: RecordedResponsesRequest;
  readonly latestUserText: string;
  readonly latestFunctionCallOutput: string | undefined;
};

export type FakeResponsesServerHandle = {
  readonly baseUrl: string;
  readonly responsesBaseUrl: string;
  readonly chatgptBaseUrl: string;
  readonly recordedRequests: readonly RecordedResponsesRequest[];
  setHandler(
    handler: (
      ctx: FakeResponsesResolverContext,
    ) => FakeResponsesStep | Promise<FakeResponsesStep>,
  ): void;
  setQueue(steps: readonly FakeResponsesStep[]): void;
  setWhamUsage(config: FakeWhamUsageConfig): void;
  clearRequests(): void;
  close(): Promise<void>;
};

function extractLatestUserText(input: readonly unknown[]): string {
  for (let i = input.length - 1; i >= 0; i -= 1) {
    const item = input[i];
    if (typeof item !== "object" || item === null) continue;
    const rec = item as {
      readonly type?: unknown;
      readonly role?: unknown;
      readonly content?: unknown;
    };
    if (
      rec.type === "message" &&
      rec.role === "user" &&
      Array.isArray(rec.content)
    ) {
      const texts: string[] = [];
      for (const part of rec.content) {
        if (
          typeof part === "object" &&
          part !== null &&
          "text" in part &&
          typeof part.text === "string"
        ) {
          texts.push(part.text);
        }
      }
      if (texts.length > 0) {
        return texts.join("\n");
      }
    }
  }
  return "";
}

function extractLatestFunctionCallOutput(
  input: readonly unknown[],
): string | undefined {
  for (let i = input.length - 1; i >= 0; i -= 1) {
    const item = input[i];
    if (typeof item !== "object" || item === null) continue;
    const rec = item as { readonly type?: unknown; readonly output?: unknown };
    if (rec.type === "function_call_output" && typeof rec.output === "string") {
      return rec.output;
    }
  }
  return undefined;
}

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
  readonly handler?: (
    ctx: FakeResponsesResolverContext,
  ) => FakeResponsesStep | Promise<FakeResponsesStep>;
  readonly whamUsage?: FakeWhamUsageConfig;
}): Promise<FakeResponsesServerHandle> {
  const recordedRequests: RecordedResponsesRequest[] = [];
  const openSockets = new Set<http.ServerResponse>();
  let queue: FakeResponsesStep[] = [];
  let activeHandler = options?.handler;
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
  let seq = 0;

  const server = http.createServer((req, res) => {
    const reqUrl = req.url ?? "/";
    const method = req.method ?? "GET";

    if (reqUrl.includes("/wham/usage")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          plan_type: whamUsage.planType ?? "plus",
          rate_limit: {
            allowed: whamUsage.allowed ?? true,
            limit_reached: whamUsage.limitReached ?? false,
            primary_window: formatWhamWindow(whamUsage.primary),
            secondary_window: formatWhamWindow(whamUsage.secondary),
          },
        }),
      );
      return;
    }

    if (!reqUrl.endsWith("/responses") || method !== "POST") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ error: { message: `Unknown route ${reqUrl}` } }),
      );
      return;
    }

    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      void (async () => {
        seq += 1;
        const currentSeq = seq;
        const parsed = z.looseObject({}).parse(JSON.parse(raw));
        const inputArr = Array.isArray(parsed.input) ? parsed.input : [];
        const reasoningObj =
          typeof parsed.reasoning === "object" && parsed.reasoning !== null
            ? (parsed.reasoning as { readonly effort?: unknown })
            : undefined;
        const record: RecordedResponsesRequest = {
          seq: currentSeq,
          url: reqUrl,
          method,
          ...(typeof parsed.model === "string" ? { model: parsed.model } : {}),
          ...(typeof reasoningObj?.effort === "string"
            ? { reasoningEffort: reasoningObj.effort }
            : {}),
          input: inputArr,
          ...(Array.isArray(parsed.tools) ? { tools: parsed.tools } : {}),
          rawBody: parsed,
        };
        recordedRequests.push(record);

        const ctx: FakeResponsesResolverContext = {
          seq: currentSeq,
          request: record,
          latestUserText: extractLatestUserText(inputArr),
          latestFunctionCallOutput: extractLatestFunctionCallOutput(inputArr),
        };

        let step: FakeResponsesStep;
        if (queue.length > 0) {
          step = queue.shift()!;
        } else if (activeHandler !== undefined) {
          step = await activeHandler(ctx);
        } else {
          step = {
            items: [
              {
                kind: "message",
                id: `msg_${String(currentSeq)}`,
                phase: "final_answer",
                text: `Fake response #${String(currentSeq)}`,
              },
            ],
          };
        }

        if (step.delayMs !== undefined && step.delayMs > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, step.delayMs);
            res.once("close", () => {
              clearTimeout(timer);
              resolve();
            });
          });
          if (res.destroyed || res.writableEnded) {
            return;
          }
        }

        if (step.httpError !== undefined) {
          res.writeHead(step.httpError.status, {
            "content-type": "application/json",
            ...step.headers,
          });
          res.end(JSON.stringify(step.httpError.body));
          return;
        }

        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          ...step.headers,
        });
        openSockets.add(res);
        res.once("close", () => {
          openSockets.delete(res);
        });

        const responseId = `resp_${String(currentSeq)}`;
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

        const usage = step.usage ?? defaultUsage();
        writeSseEvent(res, "response.completed", {
          type: "response.completed",
          response: {
            id: responseId,
            status: "completed",
            usage: {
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
      })();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (addr === null || typeof addr !== "object") {
    throw new Error("Expected bound TCP AddressInfo for FakeResponsesServer.");
  }
  const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

  return {
    baseUrl,
    responsesBaseUrl: `${baseUrl}/v1`,
    chatgptBaseUrl: `${baseUrl}/backend-api`,
    recordedRequests,
    setHandler(handler) {
      queue = [];
      activeHandler = handler;
    },
    setQueue(steps) {
      queue = [...steps];
    },
    setWhamUsage(config) {
      whamUsage = config;
    },
    clearRequests() {
      recordedRequests.length = 0;
    },
    async close() {
      for (const sock of openSockets) {
        sock.destroy();
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
