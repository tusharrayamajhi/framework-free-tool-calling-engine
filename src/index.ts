import { createServer } from "./server.js";
import { builtinTools } from "./builtin-tools.js";
import { loadConfig } from "./config.js";
import { makeProvider } from "./make-provider.js";
import { ToolRegistry } from "./tools.js";

const config = loadConfig();
const provider = makeProvider(config);

const server = createServer({
  provider,
  tools: new ToolRegistry(builtinTools),
  system: "You are a helpful assistant. Use the tools when they help answer the request.",
  maxSteps: config.maxSteps,
  maxTokens: config.maxTokens,
  contextTokenBudget: config.contextTokenBudget,
  toolTimeoutMs: config.toolTimeoutMs,
});

const label = config.provider === "agy" ? `agy:${config.agyModel}` : config.model;
server.listen(config.port, () => {
  console.log(`tool-calling engine listening on http://localhost:${config.port} (provider: ${label})`);
});
