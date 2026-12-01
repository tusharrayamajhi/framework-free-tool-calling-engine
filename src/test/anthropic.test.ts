import { test } from "node:test";
import assert from "node:assert/strict";
import { HttpError } from "../errors.js";
import { AnthropicProvider } from "../provider/anthropic.js";
import type { StreamEvent } from "../types.js";

const sse = (events: object[]) =>
  events.map((e: any) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

const streamBody = sse([
  { type: "message_start", message: {} },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "add_numbers", input: {} } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"a":' } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "1}" } },
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "tool_use" } },
  { type: "message_stop" },
]);

function fakeFetch(responses: Array<() => Response>) {
  const calls: string[] = [];
  const fn = (async (url: string) => {
    calls.push(url);
    const next = responses.shift();
    if (!next) throw new Error("no more fake responses");
    return next();
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const provider = (fetchImpl: typeof fetch) =>
  new AnthropicProvider({
    apiKey: "test-key",
    model: "claude-sonnet-5-5",
    fetchImpl,
    retry: { retries: 4, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {} },
  });

const collect = async (it: AsyncIterable<StreamEvent>) => {
  const out: StreamEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
};

test("retries 503 responses, then parses text and tool_use from the stream", async () => {
  const { fn, calls } = fakeFetch([
    () => new Response('{"error":"overloaded"}', { status: 503 }),
    () => new Response('{"error":"overloaded"}', { status: 529 }),
    () => new Response(streamBody, { status: 200, headers: { "content-type": "text/event-stream" } }),
  ]);
  const events = await collect(
    provider(fn).stream({ messages: [{ role: "user", content: "hi" }], tools: [], maxTokens: 100 }),
  );
  assert.equal(calls.length, 3, "two injected failures then success");
  assert.deepEqual(
    events.filter((e) => e.type === "text_delta").map((e: any) => e.text),
    ["Hel", "lo"],
  );
  assert.deepEqual(events.find((e) => e.type === "tool_use"), {
    type: "tool_use",
    id: "toolu_1",
    name: "add_numbers",
    input: { a: 1 },
  });
  assert.deepEqual(events[events.length - 1], { type: "message_stop", stop_reason: "tool_use" });
});

test("does not retry a 400 response", async () => {
  const { fn, calls } = fakeFetch([() => new Response('{"error":"bad"}', { status: 400 })]);
  await assert.rejects(
    collect(provider(fn).stream({ messages: [{ role: "user", content: "hi" }], tools: [], maxTokens: 100 })),
    (err: unknown) => err instanceof HttpError && err.status === 400,
  );
  assert.equal(calls.length, 1);
});
