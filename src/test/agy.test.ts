import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { AgyProvider, ToolCallParser, buildPrompt, parseAgyLine } from "../provider/agy.js";
import type { StreamEvent } from "../types.js";

const OPEN = "<tool_call>";
const CLOSE = "</tool_call>";

// ---------- ToolCallParser ----------

test("parser passes plain text through", () => {
  const p = new ToolCallParser();
  assert.deepEqual(p.push("Hello there"), [{ type: "text", text: "Hello there" }]);
  assert.deepEqual(p.flush(), []);
});

test("parser handles a tool call whose opening tag is split across chunks", () => {
  const p = new ToolCallParser();
  const a = p.push("Hi <tool_ca");
  const b = p.push(`ll>{"id":"c1","name":"add_numbers","input":{"a":1,"b":2}}${CLOSE} done`);
  const all = [...a, ...b];
  assert.deepEqual(all, [
    { type: "text", text: "Hi " },
    { type: "call", id: "c1", name: "add_numbers", input: { a: 1, b: 2 } },
    { type: "text", text: " done" },
  ]);
});

test("parser handles a closing tag split across chunks", () => {
  const p = new ToolCallParser();
  const out = [
    ...p.push(`${OPEN}{"name":"get_current_time","input":{}}</tool`),
    ...p.push("_call>"),
  ];
  assert.deepEqual(out, [{ type: "call", id: out[0] && (out[0] as any).id, name: "get_current_time", input: {} }]);
  assert.match((out[0] as any).id, /^agy_/, "missing id gets a generated one");
});

test("malformed tool-call JSON is passed through as text, not dropped", () => {
  const p = new ToolCallParser();
  const out = p.push(`${OPEN}not json${CLOSE}`);
  assert.deepEqual(out, [{ type: "text", text: `${OPEN}not json${CLOSE}` }]);
});

test("an unclosed tool-call block is flushed as text", () => {
  const p = new ToolCallParser();
  p.push(`${OPEN}{"name":"x"`);
  assert.deepEqual(p.flush(), [{ type: "text", text: `${OPEN}{"name":"x"` }]);
});

test("a stray '<' that is not a tag is emitted as text", () => {
  const p = new ToolCallParser();
  const out = [...p.push("1 < 2 and "), ...p.push("3 > 2"), ...p.flush()];
  const text = out.map((c) => (c.type === "text" ? c.text : "")).join("");
  assert.equal(text, "1 < 2 and 3 > 2");
});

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
    parseAgyLine('{"event":"result","result":{"status":"SUCCESS","response":"PONG\\n"}}'),
    { type: "result", ok: true, error: undefined },
  );
  assert.deepEqual(
    parseAgyLine('{"event":"result","result":{"status":"ERROR","error":"quota"}}'),
    { type: "result", ok: false, error: "quota" },
  );
  assert.equal(parseAgyLine('{"event":"init","init":{}}'), null);
  assert.equal(parseAgyLine("not json at all"), null);
});

// ---------- buildPrompt ----------

test("buildPrompt includes tools, the call protocol, and the transcript with real tool ids", () => {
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
  assert.ok(prompt.includes(OPEN), "protocol tells the model the call format");
  assert.match(prompt, /"id":"t9"/);
  assert.match(prompt, /\[tool result for t9\]\n5/);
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

const step = (text: string) =>
  JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: text } });
const result = (status: string, error?: string) =>
  JSON.stringify({ event: "result", result: { status, ...(error ? { error } : {}) } });

test("streams text and a parsed tool call, then stops with tool_use", async () => {
  const record: { args?: string[]; cwd?: string } = {};
  const provider = new AgyProvider({
    model: "claude-sonnet-5-5-low",
    scratchDir: "C:/tmp/agy-test-scratch",
    spawnImpl: fakeSpawn(
      [
        JSON.stringify({ event: "init", init: {} }),
        step("Checking. "),
        step(`${OPEN}{"id":"x1","name":"add_numbers","input":{"a":4,"b":6}}${CLOSE}`),
        result("SUCCESS"),
      ],
      record,
    ),
  });
  const events = await collect(provider.stream(req("add 4 and 6")));
  assert.deepEqual(events, [
    { type: "text_delta", text: "Checking. " },
    { type: "tool_use", id: "x1", name: "add_numbers", input: { a: 4, b: 6 } },
    { type: "message_stop", stop_reason: "tool_use" },
  ]);
  // Runs in plan mode, in a scratch folder, with the prompt passed as an argument.
  assert.ok(record.args?.includes("--mode") && record.args?.[record.args.indexOf("--mode") + 1] === "plan");
  assert.ok(record.args?.[0].startsWith("--print="));
  assert.match(record.cwd ?? "", /agy-test-scratch/);
});

test("a plain answer ends with end_turn", async () => {
  const provider = new AgyProvider({
    model: "m",
    scratchDir: "C:/tmp/agy-test-scratch",
    spawnImpl: fakeSpawn([step("PONG"), result("SUCCESS")], {}),
  });
  const events = await collect(provider.stream(req()));
  assert.deepEqual(events, [
    { type: "text_delta", text: "PONG" },
    { type: "message_stop", stop_reason: "end_turn" },
  ]);
});

test("an agy error result is thrown", async () => {
  const provider = new AgyProvider({
    model: "m",
    scratchDir: "C:/tmp/agy-test-scratch",
    spawnImpl: fakeSpawn([result("ERROR", "quota exceeded")], {}),
  });
  await assert.rejects(collect(provider.stream(req())), /agy failed: quota exceeded/);
});

test("agy starting its own tool stops the turn", async () => {
  const toolLine = JSON.stringify({
    event: "step_update",
    step_update: { step_type: "tool", state: "ACTIVE", tool_name: "run_command" },
  });
  const provider = new AgyProvider({
    model: "m",
    scratchDir: "C:/tmp/agy-test-scratch",
    spawnImpl: fakeSpawn([toolLine, result("SUCCESS")], {}),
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
