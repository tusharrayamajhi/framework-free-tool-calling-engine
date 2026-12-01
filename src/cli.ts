import { runAgent } from "./agent.js";
import { builtinTools } from "./builtin-tools.js";
import { loadConfig } from "./config.js";
import { makeProvider } from "./make-provider.js";
import { ToolRegistry } from "./tools.js";

// Usage: node dist/cli.js "What is 2 + 3, and what time is it?"
// Set PROVIDER=agy to run through the agy CLI instead of the Anthropic API.
const task = process.argv.slice(2).join(" ").trim();
if (!task) {
  console.error('usage: node dist/cli.js "your task"');
  process.exit(1);
}

const config = loadConfig();
const provider = makeProvider(config);

for await (const ev of runAgent(task, {
  provider,
  tools: new ToolRegistry(builtinTools),
  system: "You are a helpful assistant. Use the tools when they help answer the request.",
  maxSteps: config.maxSteps,
  maxTokens: config.maxTokens,
  contextTokenBudget: config.contextTokenBudget,
  toolTimeoutMs: config.toolTimeoutMs,
})) {
  switch (ev.type) {
    case "text_delta":
      process.stdout.write(ev.text);
      break;
    case "tool_call":
      console.error(`\n[tool] ${ev.name} ${JSON.stringify(ev.input)}`);
      break;
    case "tool_result":
      console.error(`[result${ev.isError ? " error" : ""}] ${ev.content}`);
      break;
    case "done":
      console.error(`\n[done: ${ev.reason} after ${ev.steps} step(s)]`);
      break;
  }
}
