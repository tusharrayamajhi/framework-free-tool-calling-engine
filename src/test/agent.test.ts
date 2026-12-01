import { test } from "node:test";
import assert from "node:assert/strict";
import { runAgent, type AgentEvent } from "../agent.js";
import { addNumbers } from "../builtin-tools.js";
import { ToolRegistry } from "../tools.js";
import { ScriptedProvider } from "../provider/scripted.js";
import type { StreamEvent } from "../types.js";

const baseOpts = (provider: ScriptedProvider, maxSteps = 5) => ({
  provider,
  tools: new ToolRegistry([addNumbers]),
  system: "test",
  maxSteps,
  maxTokens: 256,
  contextTokenBudget: 10_000,
  toolTimeoutMs: 1000,
});

async function collect(it: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

test("completes a multi-step task: tool call, result, then final answer", async () => {
  const provider = new ScriptedProvider([
    [
      { type: "tool_use", id: "c1", name: "add_numbers", input: { a: 2, b: 3 } },
      { type: "message_stop", stop_reason: "tool_use" },
    ] as StreamEvent[],
    [
      { type: "text_delta", text: "The answer is 5." },
      { type: "message_stop", stop_reason: "end_turn" },
    ] as StreamEvent[],
  ]);
  const events = await collect(runAgent("add 2 and 3", baseOpts(provider)));

  assert.deepEqual(
    events.map((e) => e.type),
    ["step", "tool_call", "tool_result", "step", "text_delta", "done"],
  );
  const result = events.find((e) => e.type === "tool_result") as any;
  assert.equal(result.content, "5");
  assert.equal(result.isError, false);
  assert.deepEqual(events[events.length - 1], { type: "done", reason: "end_turn", steps: 2 });

  // The second model call must see the tool result, linked by id.
  const second = provider.requests[1].messages;
  const last = second[second.length - 1];
  assert.equal(last.role, "user");
  assert.equal((last.content as any[])[0].tool_use_id, "c1");
});

test("stops at maxSteps when the model keeps calling tools", async () => {
  const turn: StreamEvent[] = [
    { type: "tool_use", id: "loop", name: "add_numbers", input: { a: 1, b: 1 } },
    { type: "message_stop", stop_reason: "tool_use" },
  ];
  const provider = new ScriptedProvider([turn, turn, turn]);
  const events = await collect(runAgent("loop forever", baseOpts(provider, 3)));
  assert.deepEqual(events[events.length - 1], { type: "done", reason: "max_steps", steps: 3 });
  assert.equal(provider.requests.length, 3);
});
