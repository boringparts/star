import assert from "node:assert/strict";
import { test } from "node:test";

import { startFakeChatCompletionsServer } from "../support/fake-chat-completions-server.ts";
import { startFakeResponsesServer } from "../support/fake-responses-server.ts";

const prompt = {
  role: "user",
  type: "message",
  content: [{ type: "text", text: "run" }],
};
const task = { tools: [{ type: "function", name: "shell" }], stream: true };

function post(url: string, body: unknown, signal?: AbortSignal) {
  return fetch(url, {
    method: "POST",
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

void test("independent model queues keep native tool calls, message phases and missing usage across probes and titles", async (t) => {
  const [chat, responses] = await Promise.all([
    startFakeChatCompletionsServer(),
    startFakeResponsesServer(),
  ]);
  t.after(() => chat.close());
  t.after(() => responses.close());
  const chatUrl = `${chat.urlForPrefix("one")}/v1/chat/completions`;
  const responsesUrl = `${responses.responsesBaseUrl}/responses`;
  chat.setQueue([
    {
      text: "chat reply",
      toolCalls: [{ id: "tc", name: "shell", arguments: '{"command":' }],
      usage: null,
    },
  ]);
  responses.setQueue([
    {
      items: [
        { kind: "message", id: "m", phase: "commentary", text: "checking" },
        {
          kind: "function_call",
          id: "fn",
          callId: "c",
          name: "exec_command",
          arguments: { cmd: "pwd" },
        },
        {
          kind: "message",
          id: "f",
          phase: "final_answer",
          text: "responses reply",
        },
      ],
      usage: null,
    },
  ]);
  assert.equal((await fetch(chatUrl, { method: "HEAD" })).status, 200);
  assert.deepEqual(
    await (await post(`${chat.baseUrl}/v1/responses/input_tokens`, {})).json(),
    { input_tokens: 10 },
  );
  const title = await post(chatUrl, { stream: true, messages: [prompt] });
  assert.match(await title.text(), /Test Session/u);
  const toolTitle = await post(chatUrl, {
    stream: true,
    messages: [prompt],
    tools: [{ type: "function", function: { name: "submit_session_title" } }],
  });
  assert.match(await toolTitle.text(), /submit_session_title/u);
  assert.equal(
    (await fetch(`${responses.chatgptBaseUrl}/wham/usage`)).status,
    200,
  );
  const [a, b] = await Promise.all([
    post(chatUrl, { ...task, messages: [prompt] }).then((response) =>
      response.text(),
    ),
    post(responsesUrl, { ...task, input: [prompt] }).then((response) =>
      response.text(),
    ),
  ]);
  assert.equal(chat.recordedRequests.length, 3);
  assert.equal(chat.recordedRequests[2]?.providerPrefix, "/one");
  assert.equal(responses.recordedRequests.length, 1);
  assert.match(a, /chat reply.*tool_calls.*shell.*command.*\[DONE\]/su);
  assert.match(
    b,
    /response\.created.*commentary.*checking.*function_call.*exec_command.*final_answer.*responses reply.*response\.completed/su,
  );
  assert.doesNotMatch(a, /usage|responses reply/u);
  assert.doesNotMatch(b, /usage|chat reply/u);
});

void test("both protocols record HTTP errors and abort hanging streams without consuming another instance's queue", async (t) => {
  const chat = await startFakeChatCompletionsServer();
  t.after(() => chat.close());
  const responses = await startFakeResponsesServer();
  t.after(() => responses.close());
  for (const [server, url, body] of [
    [
      chat,
      `${chat.baseUrl}/v1/chat/completions`,
      { ...task, messages: [prompt] },
    ],
    [
      responses,
      `${responses.responsesBaseUrl}/responses`,
      { ...task, input: [prompt] },
    ],
  ] as const) {
    server.setQueue([
      {
        httpError: {
          status: 503,
          body: { error: "retry" },
          headers: { "Retry-After": "1" },
        },
      },
      { hangUntilAborted: true },
    ]);
    const failure = await post(url, body);
    assert.equal(failure.status, 503);
    assert.equal(failure.headers.get("retry-after"), "1");
    assert.deepEqual(await failure.json(), { error: "retry" });
    const controller = new AbortController();
    const stream = await post(url, body, controller.signal);
    assert.equal(stream.status, 200);
    assert.equal(server.recordedRequests[0]?.responseStatus, 503);
    const pending = server.recordedRequests[1]!.signal;
    assert.equal(pending.aborted, false);
    const canceled = new Promise<void>((resolve) =>
      pending.addEventListener("abort", () => resolve(), { once: true }),
    );
    controller.abort();
    await assert.rejects(stream.text(), { name: "AbortError" });
    await canceled;
  }
});

void test("native stream failures and provider fields arrive without synthetic completion events", async (t) => {
  const chat = await startFakeChatCompletionsServer();
  t.after(() => chat.close());
  const responses = await startFakeResponsesServer();
  t.after(() => responses.close());
  const error = {
    message: "generation failed",
    code: "model_error",
    request_id: "native-42",
  };
  chat.setQueue([
    {
      chunks: [
        { choices: [{ index: 0, delta: { reasoning_content: "thinking" } }] },
        { error },
      ],
    },
  ]);
  responses.setQueue([
    {
      events: [
        { type: "response.created", response: { id: "r1" } },
        { type: "response.failed", response: { id: "r1", error } },
      ],
    },
  ]);
  const a = await post(`${chat.baseUrl}/v1/chat/completions`, {
    ...task,
    messages: [prompt],
  });
  const b = await post(`${responses.responsesBaseUrl}/responses`, {
    ...task,
    input: [prompt],
  });
  const chatStream = await a.text();
  const responsesStream = await b.text();
  assert.match(chatStream, /thinking.*generation failed.*native-42/su);
  assert.doesNotMatch(chatStream, /\[DONE\]/u);
  assert.match(
    responsesStream,
    /event: response\.created.*event: response\.failed.*native-42/su,
  );
  assert.doesNotMatch(responsesStream, /response\.completed/u);
});

void test("closing a hanging chat stream preserves the other server's queued non-streaming reply", async (t) => {
  const hanging = await startFakeChatCompletionsServer();
  t.after(() => hanging.close());
  const other = await startFakeChatCompletionsServer();
  t.after(() => other.close());
  hanging.setQueue([{ hangUntilAborted: true }]);
  other.setQueue([{ text: "other", usage: null }]);
  const pending = await post(`${hanging.baseUrl}/v1/chat/completions`, {
    ...task,
    messages: [prompt],
  });
  const aborted = assert.rejects(pending.text());
  await hanging.close();
  assert.equal(hanging.recordedRequests[0]?.signal.aborted, true);
  await aborted;
  const reply = await post(`${other.baseUrl}/v1/chat/completions`, {
    tools: task.tools,
    stream: false,
    messages: [{ role: "user", content: "another" }],
  });
  const body = await reply.text();
  assert.match(body, /"content":"other"/u);
  assert.doesNotMatch(body, /usage/u);
  assert.deepEqual(
    other.recordedRequests.map((request) => request.latestUserText),
    ["another"],
  );
});
