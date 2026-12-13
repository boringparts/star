export type SseFrame = {
  readonly id: string | undefined;
  readonly event: string | undefined;
  readonly data: string;
};

/**
 * Incrementally decodes a `text/event-stream` response body into SSE frames,
 * releasing the underlying stream reader when cancelled or exhausted.
 */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseFrame, void, void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentId: string | undefined;
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  const flushEvent = (): SseFrame | undefined => {
    if (
      currentId === undefined &&
      currentEvent === undefined &&
      dataLines.length === 0
    ) {
      return undefined;
    }
    const frame: SseFrame = {
      id: currentId,
      event: currentEvent,
      data: dataLines.join("\n"),
    };
    currentId = undefined;
    currentEvent = undefined;
    dataLines = [];
    return frame;
  };

  try {
    while (true) {
      if (signal?.aborted) {
        break;
      }
      const next = await reader.read();
      if (next.done) {
        break;
      }
      buffer += decoder.decode(next.value, { stream: true });

      while (true) {
        const newlineIdx = buffer.indexOf("\n");
        if (newlineIdx === -1) {
          break;
        }
        let line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        if (line.endsWith("\r")) {
          line = line.slice(0, -1);
        }
        if (line === "") {
          const frame = flushEvent();
          if (frame !== undefined) {
            yield frame;
          }
          continue;
        }
        if (line.startsWith(":")) {
          continue;
        }
        const colonIdx = line.indexOf(":");
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        const rawValue = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
        const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;

        if (field === "id") {
          currentId = value;
        } else if (field === "event") {
          currentEvent = value;
        } else if (field === "data") {
          dataLines.push(value);
        }
      }
    }

    const trailing = decoder.decode();
    if (trailing.length > 0) {
      buffer += trailing;
    }
    const lastFrame = flushEvent();
    if (lastFrame !== undefined) {
      yield lastFrame;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore stream cancellation failures during teardown.
    }
    reader.releaseLock();
  }
}
