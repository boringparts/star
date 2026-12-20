import http from "node:http";
import { Readable } from "node:stream";

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error(
    typeof reason === "string" && reason.length > 0
      ? reason
      : "The operation was aborted.",
  );
  error.name = "AbortError";
  return error;
}

async function resolveBodyBuffer(
  body: RequestInit["body"],
): Promise<Uint8Array | undefined> {
  if (body === undefined || body === null) {
    return undefined;
  }
  if (typeof body === "string") {
    return Buffer.from(body, "utf8");
  }
  if (body instanceof Uint8Array) {
    return body;
  }
  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof URLSearchParams) {
    return Buffer.from(body.toString(), "utf8");
  }
  if (body instanceof Blob) {
    return new Uint8Array(await body.arrayBuffer());
  }
  if (body instanceof ReadableStream) {
    const chunks: Uint8Array[] = [];
    const reader = body.getReader();
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        chunks.push(next.value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks);
  }
  return Buffer.from(await new Response(body).arrayBuffer());
}

function normalizeHeaders(
  inputHeaders: RequestInit["headers"],
  defaultHost: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (inputHeaders !== undefined) {
    const parsed = new Headers(inputHeaders);
    parsed.forEach((value, key) => {
      out[key] = value;
    });
  }
  if (out.host === undefined) {
    out.host = defaultHost;
  }
  return out;
}

function toResponseHeaders(incomingHeaders: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(incomingHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

export type IpcFetchOptions = {
  /** Headers forced onto every outgoing IPC request (e.g. managed caller identity headers). */
  readonly defaultHeaders?: Readonly<Record<string, string>> | undefined;
};

/**
 * Single `node:http` `socketPath` fetch adapter for `hc<DaemonApi>`.
 * Preserves HTTP method, path, query, headers, body, streaming response (SSE/JSON),
 * and `AbortSignal` cancellation without ever using TCP sockets.
 */
export function createIpcFetch(
  socketPath: string,
  options?: IpcFetchOptions,
): typeof fetch {
  return async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const reqObj = input instanceof Request ? input : undefined;
    const rawUrl =
      reqObj !== undefined
        ? reqObj.url
        : input instanceof URL
          ? input.href
          : input;
    const url = new URL(rawUrl, "http://star.local");
    const method = (init?.method ?? reqObj?.method ?? "GET").toUpperCase();
    const signal = init?.signal ?? reqObj?.signal;

    if (signal?.aborted) {
      throw toAbortError(signal.reason);
    }

    const mergedHeaders = new Headers(reqObj?.headers);
    if (init?.headers !== undefined) {
      new Headers(init.headers).forEach((value, key) => {
        mergedHeaders.set(key, value);
      });
    }
    if (options?.defaultHeaders !== undefined) {
      for (const [key, value] of Object.entries(options.defaultHeaders)) {
        mergedHeaders.set(key, value);
      }
    }
    const headers = normalizeHeaders(mergedHeaders, url.host || "star.local");

    let bodyBytes: Uint8Array | undefined;
    if (init?.body !== undefined) {
      bodyBytes = await resolveBodyBuffer(init.body);
    } else if (reqObj !== undefined && reqObj.body !== null) {
      bodyBytes = new Uint8Array(await reqObj.arrayBuffer());
    }
    if (
      bodyBytes !== undefined &&
      headers["content-length"] === undefined &&
      headers["transfer-encoding"] === undefined
    ) {
      headers["content-length"] = String(bodyBytes.byteLength);
    }

    return await new Promise<Response>((resolve, reject) => {
      let settled = false;
      let incomingRef: http.IncomingMessage | undefined;

      const onAbort = () => {
        const abortErr = toAbortError(signal?.reason);
        clientReq.destroy(abortErr);
        incomingRef?.destroy(abortErr);
        if (!settled) {
          settled = true;
          reject(abortErr);
        }
      };

      const cleanupAbort = () => {
        signal?.removeEventListener("abort", onAbort);
      };

      const clientReq = http.request(
        {
          socketPath,
          path: `${url.pathname}${url.search}`,
          method,
          headers,
        },
        (incoming) => {
          incomingRef = incoming;
          incoming.once("close", cleanupAbort);
          incoming.once("end", cleanupAbort);

          const status = incoming.statusCode ?? 500;
          const hasNoBody =
            status === 204 || status === 304 || method === "HEAD";
          const webStream = hasNoBody
            ? null
            : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>);

          settled = true;
          resolve(
            new Response(webStream, {
              status,
              statusText: incoming.statusMessage ?? "",
              headers: toResponseHeaders(incoming.headers),
            }),
          );
        },
      );

      signal?.addEventListener("abort", onAbort, { once: true });

      clientReq.once("error", (error) => {
        signal?.removeEventListener("abort", onAbort);
        if (!settled) {
          settled = true;
          reject(error);
        }
      });

      if (bodyBytes !== undefined && bodyBytes.byteLength > 0) {
        clientReq.write(bodyBytes);
      }
      clientReq.end();
    });
  };
}
