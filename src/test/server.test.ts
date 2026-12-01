import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { addNumbers } from "../builtin-tools.js";
import { createServer } from "../server.js";
import { ScriptedProvider } from "../provider/scripted.js";
import { ToolRegistry } from "../tools.js";
import type { StreamEvent } from "../types.js";

test("POST /chat streams agent events as SSE and closes on done", async () => {
  const provider = new ScriptedProvider([
    [
      { type: "tool_use", id: "c1", name: "add_numbers", input: { a: 4, b: 6 } },
      { type: "message_stop", stop_reason: "tool_use" },
    ] as StreamEvent[],
    [
      { type: "text_delta", text: "It is 10." },
      { type: "message_stop", stop_reason: "end_turn" },
    ] as StreamEvent[],
  ]);
  const server = createServer({
    provider,
    tools: new ToolRegistry([addNumbers]),
    maxSteps: 4,
    maxTokens: 256,
    contextTokenBudget: 10_000,
    toolTimeoutMs: 1000,
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://127.0.0.1:${port}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task: "add 4 and 6" }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const body = await res.text();
    assert.match(body, /event: tool_call\ndata: .*"name":"add_numbers"/);
    assert.match(body, /event: tool_result\ndata: .*"content":"10"/);
    assert.match(body, /event: text_delta\ndata: .*"text":"It is 10\."/);
    assert.match(body, /event: done\ndata: .*"reason":"end_turn"/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("POST /chat rejects a missing task with 400", async () => {
  const server = createServer({
    provider: new ScriptedProvider([]),
    tools: new ToolRegistry([]),
    maxSteps: 1,
    maxTokens: 16,
    contextTokenBudget: 100,
    toolTimeoutMs: 100,
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/chat`, { method: "POST", body: "{}" });
    assert.equal(res.status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
