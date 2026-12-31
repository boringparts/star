import http from "node:http";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";

import { z } from "zod";

export type FakeModelStep = {
  readonly headers?: Readonly<Record<string, string>>;
  readonly delayMs?: number;
  readonly httpError?: {
    readonly status: number;
    readonly body: unknown;
    readonly headers?: Readonly<Record<string, string>>;
  };
  readonly hangUntilAborted?: boolean;
};

export type ModelRequest = {
  readonly seq: number;
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly model: string | undefined;
  readonly reasoningEffort: string | undefined;
  readonly stream: boolean;
  readonly tools: readonly unknown[] | undefined;
  readonly hasTools: boolean;
  readonly rawBody: Record<string, unknown>;
  /** Aborted on client disconnect or shutdown while the response is pending. */
  readonly signal: AbortSignal;
  /** Set only after the server finishes sending the response. */
  responseStatus?: number;
};

export type TurnContext = {
  readonly latestUserText: string;
  readonly latestToolResult: string | undefined;
};

export type ModelResolverContext<Request> = TurnContext & {
  readonly seq: number;
  readonly request: Request;
};

type Handler<Request, Step> = (
  ctx: ModelResolverContext<Request>,
) => Step | Promise<Step>;

export type FakeModelServer<Request, Step> = {
  readonly baseUrl: string;
  readonly recordedRequests: readonly Request[];
  /** Replaces the queue. Auxiliary requests bypass both the handler and the queue. */
  setHandler(handler: Handler<Request, Step>): void;
  /** Replaces the handler. Tasks receive the protocol's default reply after the last step. */
  setQueue(steps: readonly Step[]): void;
  clearRequests(): void;
  close(): Promise<void>;
};

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (
      typeof part === "object" &&
      part !== null &&
      "text" in part &&
      typeof part.text === "string"
    ) {
      parts.push(part.text);
    }
  }
  return parts.join("\n");
}

// Keep the full history in the recorded request. Only the latest user's tools
// can advance this turn's scenario.
export function turnContext(
  history: readonly Record<string, unknown>[],
): TurnContext {
  let latestToolResult: string | undefined;
  for (let i = history.length - 1; i >= 0; i--) {
    const item = history[i]!;
    if (item.role === "user") {
      return { latestUserText: contentText(item.content), latestToolResult };
    }
    if (item.role === "tool") latestToolResult ??= contentText(item.content);
    if (item.type === "function_call_output") {
      latestToolResult ??= contentText(item.output);
    }
  }
  return { latestUserText: "", latestToolResult };
}

export function messageRecords(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is Record<string, unknown> =>
      typeof item === "object" && item !== null && !Array.isArray(item),
  );
}

export async function startFakeModelServer<
  Request extends ModelRequest & TurnContext,
  Step extends FakeModelStep,
>(options: {
  readonly endpoint: string;
  readonly parse: (request: ModelRequest) => Request;
  readonly respond: (
    res: http.ServerResponse,
    request: Request,
    step: Step,
  ) => void;
  readonly defaultStep: (request: Request) => Step;
  readonly auxiliaryStep?: (request: Request) => Step | undefined;
  readonly usage?: () => unknown;
}): Promise<FakeModelServer<Request, Step>> {
  const recordedRequests: Request[] = [];
  const pending = new Set<AbortController>();
  const failures: unknown[] = [];
  let seq = 0;
  let queue: Step[] = [];
  let handler: Handler<Request, Step> | undefined;

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = req.url ?? "/";
    const pathname = url.split("?")[0]!;
    const method = req.method ?? "GET";
    if (method === "HEAD") {
      res.writeHead(200).end();
      return;
    }
    if (pathname.endsWith("/responses/input_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ input_tokens: 10 }));
      return;
    }
    if (pathname.endsWith("/wham/usage") && options.usage) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(options.usage()));
      return;
    }
    if (method !== "POST" || !pathname.endsWith(options.endpoint)) {
      res.writeHead(404).end();
      return;
    }

    const controller = new AbortController();
    pending.add(controller);
    res.once("close", () => {
      pending.delete(controller);
      if (!res.writableEnded) controller.abort();
    });
    let rawBody: Record<string, unknown>;
    try {
      rawBody = z
        .record(z.string(), z.unknown())
        .parse(JSON.parse(await text(req)));
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid JSON body" } }));
      return;
    }

    const tools = Array.isArray(rawBody.tools) ? rawBody.tools : undefined;
    const reasoning = z
      .object({ effort: z.string() })
      .safeParse(rawBody.reasoning);
    const request = options.parse({
      seq: ++seq,
      method,
      url,
      authorization: req.headers.authorization,
      model: typeof rawBody.model === "string" ? rawBody.model : undefined,
      reasoningEffort:
        typeof rawBody.reasoning_effort === "string"
          ? rawBody.reasoning_effort
          : reasoning.data?.effort,
      stream: rawBody.stream === true,
      tools,
      hasTools: Boolean(tools?.length),
      rawBody,
      signal: controller.signal,
    });
    recordedRequests.push(request);
    res.once("finish", () => {
      pending.delete(controller);
      request.responseStatus = res.statusCode;
    });

    const step =
      options.auxiliaryStep?.(request) ??
      queue.shift() ??
      (handler
        ? await handler({
            seq: request.seq,
            request,
            latestUserText: request.latestUserText,
            latestToolResult: request.latestToolResult,
          })
        : options.defaultStep(request));
    if (step.delayMs) {
      await delay(step.delayMs, undefined, { signal: request.signal });
    }
    if (request.signal.aborted) return;
    for (const [key, value] of Object.entries(step.headers ?? {})) {
      res.setHeader(key, value);
    }
    if (step.httpError) {
      res.writeHead(step.httpError.status, {
        "content-type": "application/json",
        ...step.httpError.headers,
      });
      res.end(JSON.stringify(step.httpError.body));
      return;
    }
    options.respond(res, request, step);
  }

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (
        res.destroyed &&
        error instanceof Error &&
        error.name === "AbortError"
      ) {
        return;
      }
      failures.push(error);
      res.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a TCP listener");
  }
  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    recordedRequests,
    setHandler(next) {
      handler = next;
      queue = [];
    },
    setQueue(steps) {
      handler = undefined;
      queue = [...steps];
    },
    clearRequests() {
      recordedRequests.length = 0;
    },
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const controller of pending) controller.abort();
        server.closeAllConnections();
      });
      if (failures.length) {
        throw new AggregateError(failures, "Fake model request failed");
      }
    },
  };
}
