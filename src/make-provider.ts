import type { AppConfig } from "./config.js";
import { AgyProvider } from "./provider/agy.js";
import { AnthropicProvider } from "./provider/anthropic.js";
import type { ModelProvider } from "./types.js";

/** Picks the model backend from config. */
export function makeProvider(config: AppConfig): ModelProvider {
  if (config.provider === "agy") {
    return new AgyProvider({ model: config.agyModel, binary: config.agyBin, mode: config.agyMode });
  }
  if (!config.apiKey) {
    throw new Error("Set ANTHROPIC_API_KEY, or set PROVIDER=agy to run through the agy CLI.");
  }
  return new AnthropicProvider({
    apiKey: config.apiKey,
    model: config.model,
    retry: { retries: config.retries, baseDelayMs: 500, maxDelayMs: 8000 },
  });
}
