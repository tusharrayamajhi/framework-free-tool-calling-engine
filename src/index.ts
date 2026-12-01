import { createServer } from "./server.js";
import { builtinTools } from "./builtin-tools.js";
import { loadConfig } from "./config.js";
import { AnthropicProvider } from "./provider/anthropic.js";
import { ToolRegistry } from "./tools.js";

const config = loadConfig();
if (!config.apiKey) {
  console.error("Set ANTHROPIC_API_KEY (see .env.example). Use `npm run cli` with ANTHROPIC_API_KEY unset only for tests.");
  process.exit(1);
}

const server = createServer({
  provider: new AnthropicProvider({
    apiKey: config.apiKey,
    model: config.model,
    retry: { retries: config.retries, baseDelayMs: 500, maxDelayMs: 8000 },
  }),
  tools: new ToolRegistry(builtinTools),
  system: "You are a helpful assistant. Use the tools when they help answer the request.",
  maxSteps: config.maxSteps,
  maxTokens: config.maxTokens,
  contextTokenBudget: config.contextTokenBudget,
  toolTimeoutMs: config.toolTimeoutMs,
});

server.listen(config.port, () => {
  console.log(`tool-calling engine listening on http://localhost:${config.port} (model: ${config.model})`);
});
