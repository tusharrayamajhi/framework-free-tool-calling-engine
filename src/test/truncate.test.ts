import { test } from "node:test";
import assert from "node:assert/strict";
import { estimateTokens, truncateHistory } from "../truncate.js";
import type { Message } from "../types.js";

const text = (role: "user" | "assistant", t: string): Message => ({ role, content: t });
const big = "x".repeat(400); // about 104 tokens per message

// task, then 5 tool round-trips (assistant tool_use + user tool_result), then a final answer
function toolHistory(): Message[] {
  const msgs: Message[] = [text("user", "task")];
  for (let i = 0; i < 5; i++) {
    msgs.push({ role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "add_numbers", input: { a: i, b: big } }] });
    msgs.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: big }] });
  }
  msgs.push(text("assistant", "done"));
  return msgs;
}

test("returns history unchanged when under budget", () => {
  const msgs = [text("user", "hi"), text("assistant", "hello")];
  const out = truncateHistory(msgs, 10_000);
  assert.equal(out.dropped, 0);
  assert.deepEqual(out.messages, msgs);
});

test("keeps the first task and the most recent messages, drops the middle", () => {
  const msgs = toolHistory();
  const out = truncateHistory(msgs, 400);
  assert.ok(out.dropped > 0, "something should be dropped");
  assert.equal(out.messages[0], msgs[0], "first task message is kept");
  assert.equal(out.messages[out.messages.length - 1], msgs[msgs.length - 1], "latest message is kept");
  assert.equal(out.messages.length + out.dropped, msgs.length);
});

test("never orphans a tool_result from its tool_use", () => {
  const out = truncateHistory(toolHistory(), 300).messages;
  out.forEach((m, i) => {
    if (Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result")) {
      const prev = out[i - 1];
      assert.ok(prev, "tool_result must have a preceding message");
      const ids = (prev.content as any[]).filter((b) => b.type === "tool_use").map((b) => b.id);
      for (const b of m.content as any[]) {
        if (b.type === "tool_result") assert.ok(ids.includes(b.tool_use_id), `orphan result ${b.tool_use_id}`);
      }
    }
  });
});

test("roles alternate after truncation", () => {
  const out = truncateHistory(toolHistory(), 300).messages;
  for (let i = 1; i < out.length; i++) {
    assert.notEqual(out[i].role, out[i - 1].role, `roles repeat at index ${i}`);
  }
});

test("always keeps the most recent unit even when it alone exceeds the budget", () => {
  const msgs = [text("user", "task"), text("assistant", big), text("user", "follow up"), text("assistant", big)];
  const out = truncateHistory(msgs, 10);
  assert.equal(out.messages[out.messages.length - 1], msgs[msgs.length - 1]);
});

test("estimateTokens grows with content length", () => {
  assert.ok(estimateTokens(text("user", big)) > estimateTokens(text("user", "short")));
});
