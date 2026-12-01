import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { AgyProvider, TURN_SCHEMA_JSON, buildPrompt, parseAgyLine, parseTurn, transcript } from "../provider/agy.js";
import type { StreamEvent } from "../types.js";

// ---------- parseAgyLine ----------

test("parseAgyLine reads agent text, tool steps, and results from real agy output", () => {
  assert.deepEqual(
    parseAgyLine('{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"PONG"}}'),
    { type: "text", text: "PONG" },
  );
  assert.deepEqual(
    parseAgyLine('{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command"}}'),
    { type: "tool", name: "run_command", state: "ACTIVE" },
  );
  assert.deepEqual(
    parseAgyLine('{"event":"result","result":{"status":"SUCCESS","response":"x","structured_output":{"text":"hi","tool_calls":[]}}}'),
    { type: "result", ok: true, error: undefined, structured: { text: "hi", tool_calls: [] } },
  );
  assert.deepEqual(
    parseAgyLine('{"event":"result","result":{"status":"ERROR","error":"quota"}}'),
    { type: "result", ok: false, error: "quota", structured: undefined },
  );
  assert.equal(parseAgyLine('{"event":"init","init":{}}'), null);
  assert.equal(parseAgyLine("not json at all"), null);
});

// ---------- parseTurn ----------

test("parseTurn accepts text and tool calls", () => {
  assert.deepEqual(
    parseTurn({ text: "", tool_calls: [{ name: "add_numbers", input: { a: 2, b: 3 } }] }),
    { text: "", toolCalls: [{ name: "add_numbers", input: { a: 2, b: 3 } }] },
  );
  assert.deepEqual(parseTurn({ text: "done", tool_calls: [] }), { text: "done", toolCalls: [] });
});

test("parseTurn rejects output the engine cannot use", () => {
  assert.throws(() => parseTurn("just a string"), /not an object/);
  assert.throws(() => parseTurn({ tool_calls: [] }), /text must be a string/);
  assert.throws(() => parseTurn({ text: "", tool_calls: "x" }), /tool_calls must be an array/);
  assert.throws(() => parseTurn({ text: "", tool_calls: [{ input: {} }] }), /name must be a non-empty string/);
  assert.throws(() => parseTurn({ text: "", tool_calls: [{ name: "t", input: [1] }] }), /input must be an object/);
});

test("the schema requires text, tool_calls, name, and input", () => {
  const schema = JSON.parse(TURN_SCHEMA_JSON);
  assert.deepEqual(schema.required, ["text", "tool_calls"]);
  assert.deepEqual(schema.properties.tool_calls.items.required, ["name", "input"]);
});

// ---------- prompt and transcript ----------

test("buildPrompt includes tools, the schema contract, and the transcript", () => {
  const prompt = buildPrompt({
    system: "Be brief.",
    tools: [{ name: "add_numbers", description: "adds", input_schema: { type: "object" } }],
    maxTokens: 100,
    messages: [
      { role: "user", content: "add 2 and 3" },
      { role: "assistant", content: [{ type: "tool_use", id: "t9", name: "add_numbers", input: { a: 2, b: 3 } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t9", content: "5" }] },
    ],
  });
  assert.match(prompt, /Be brief\./);
  assert.match(prompt, /"name":"add_numbers"/);
  assert.match(prompt, /Reply with one JSON object/);
  assert.match(prompt, /\(called tool add_numbers with \{"a":2,"b":3\}\)/);
  assert.match(prompt, /\[tool result from add_numbers\]\n5/);
});

test("transcript labels tool results with the tool that produced them", () => {
  const text = transcript([
    { role: "assistant", content: [{ type: "tool_use", id: "a", name: "get_current_time", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "now", is_error: true }] },
  ]);
  assert.match(text, /\[tool result from get_current_time \(error\)\]\nnow/);
});

// ---------- AgyProvider with a fake spawn ----------

function fakeSpawn(stdoutLines: string[], record: { args?: string[]; cwd?: string }) {
  return ((_cmd: string, args: string[], options: any) => {
    record.args = args;
    record.cwd = options.cwd;
    const child: any = new EventEmitter();
    child.stdout = Readable.from([Buffer.from(stdoutLines.join("\n") + "\n")]);
    child.stderr = Readable.from([]);
    child.exitCode = 0;
    child.killed = false;
    child.kill = () => true;
    return child;
  }) as any;
}

const req = (text = "hi") => ({ messages: [{ role: "user" as const, content: text }], tools: [], maxTokens: 100 });

async function collect(it: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

const resultOk = (structured: unknown) =>
  JSON.stringify({ event: "result", result: { status: "SUCCESS", structured_output: structured } });

test("tool calls come from structured output as tool_use events", async () => {
  const record: { args?: string[]; cwd?: string } = {};
  const provider = new AgyProvider({
    model: "claude-sonnet-5-5-low",
    scratchDir: "C:/tmp/agy-test-scratch",
    spawnImpl: fakeSpawn(
      [
        JSON.stringify({ event: "init", init: {} }),
        resultOk({ text: "", tool_calls: [{ name: "add_numbers", input: { a: 4, b: 6 } }] }),
      ],
      record,
    ),
  });
  const events = await collect(provider.stream(req("add 4 and 6")));
  assert.equal(events.length, 2);
  assert.equal(events[0].type, "tool_use");
  assert.equal((events[0] as any).name, "add_numbers");
  assert.deepEqual((events[0] as any).input, { a: 4, b: 6 });
  assert.match((events[0] as any).id, /^agy_/);
  assert.deepEqual(events[1], { type: "message_stop", stop_reason: "tool_use" });

  // Plan mode, the schema flag, the prompt as an argument, and a scratch folder (not the project).
  const args = record.args ?? [];
  assert.equal(args[args.indexOf("--mode") + 1], "plan");
  assert.equal(args[args.indexOf("--json-schema") + 1], TURN_SCHEMA_JSON);
  assert.ok(args[0].startsWith("--print="));
  assert.match(record.cwd ?? "", /agy-test-scratch/);
});

test("a plain text answer streams as text_delta and ends with end_turn", async () => {
  const provider = new AgyProvider({
    model: "m",
    scratchDir: "C:/tmp/agy-test-scratch",
    spawnImpl: fakeSpawn([resultOk({ text: "PONG", tool_calls: [] })], {}),
  });
  assert.deepEqual(await collect(provider.stream(req())), [
    { type: "text_delta", text: "PONG" },
    { type: "message_stop", stop_reason: "end_turn" },
  ]);
});

test("text and tool calls in the same turn are both emitted", async () => {
  const provider = new AgyProvider({
    model: "m",
    scratchDir: "C:/tmp/agy-test-scratch",
    spawnImpl: fakeSpawn(
      [resultOk({ text: "Checking.", tool_calls: [{ name: "get_current_time", input: {} }] })],
      {},
    ),
  });
  const events = await collect(provider.stream(req()));
  assert.deepEqual(events.map((e) => e.type), ["text_delta", "tool_use", "message_stop"]);
});

test("an agy error result is thrown", async () => {
  const provider = new AgyProvider({
    model: "m",
    scratchDir: "C:/tmp/agy-test-scratch",
    spawnImpl: fakeSpawn([JSON.stringify({ event: "result", result: { status: "ERROR", error: "quota exceeded" } })], {}),
  });
  await assert.rejects(collect(provider.stream(req())), /agy failed: quota exceeded/);
});

test("a result without structured_output is an error", async () => {
  const provider = new AgyProvider({
    model: "m",
    scratchDir: "C:/tmp/agy-test-scratch",
    spawnImpl: fakeSpawn([JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "free text" } })], {}),
  });
  await assert.rejects(collect(provider.stream(req())), /no structured_output/);
});

test("agy starting its own tool stops the turn", async () => {
  const toolLine = JSON.stringify({
    event: "step_update",
    step_update: { step_type: "tool", state: "ACTIVE", tool_name: "run_command" },
  });
  const provider = new AgyProvider({
    model: "m",
    scratchDir: "C:/tmp/agy-test-scratch",
    spawnImpl: fakeSpawn([toolLine, resultOk({ text: "", tool_calls: [] })], {}),
  });
  await assert.rejects(collect(provider.stream(req())), /tried to use its own tool "run_command"/);
});

test("an over-long prompt is rejected before agy starts", async () => {
  let spawned = false;
  const provider = new AgyProvider({
    model: "m",
    maxPromptChars: 100,
    scratchDir: "C:/tmp/agy-test-scratch",
    spawnImpl: (() => {
      spawned = true;
      throw new Error("should not spawn");
    }) as any,
  });
  await assert.rejects(collect(provider.stream(req("x".repeat(500)))), /over the 100 limit/);
  assert.equal(spawned, false);
});
