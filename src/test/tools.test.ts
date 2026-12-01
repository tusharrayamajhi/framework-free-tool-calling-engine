import { test } from "node:test";
import assert from "node:assert/strict";
import { sleepMs } from "../builtin-tools.js";
import { ToolRegistry, type Tool } from "../tools.js";

test("runs tool calls in parallel", async () => {
  const registry = new ToolRegistry([sleepMs]);
  const start = Date.now();
  const results = await registry.runAll(
    [
      { type: "tool_use", id: "a", name: "sleep_ms", input: { ms: 150 } },
      { type: "tool_use", id: "b", name: "sleep_ms", input: { ms: 150 } },
    ],
    5000,
  );
  const elapsed = Date.now() - start;
  assert.equal(results.length, 2);
  assert.ok(elapsed < 280, `two 150ms calls should overlap, took ${elapsed}ms`);
});

test("a slow tool times out as an error result and aborts its signal", async () => {
  let aborted = false;
  const slow: Tool = {
    definition: { name: "slow", description: "", input_schema: {} },
    run: (_input, signal) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => resolve("late"), 1000);
        signal.addEventListener("abort", () => {
          aborted = true;
          clearTimeout(t);
          reject(new Error("aborted"));
        });
      }),
  };
  const [result] = await new ToolRegistry([slow]).runAll(
    [{ type: "tool_use", id: "x", name: "slow", input: {} }],
    50,
  );
  assert.equal(result.is_error, true);
  assert.match(result.content, /timed out after 50ms/);
  assert.equal(aborted, true);
});

test("unknown tools and thrown errors become error results without failing the batch", async () => {
  const boom: Tool = {
    definition: { name: "boom", description: "", input_schema: {} },
    run: async () => {
      throw new Error("kaboom");
    },
  };
  const results = await new ToolRegistry([boom]).runAll(
    [
      { type: "tool_use", id: "1", name: "boom", input: {} },
      { type: "tool_use", id: "2", name: "missing", input: {} },
    ],
    1000,
  );
  assert.equal(results[0].is_error, true);
  assert.match(results[0].content, /kaboom/);
  assert.equal(results[1].is_error, true);
  assert.match(results[1].content, /Unknown tool: missing/);
});
