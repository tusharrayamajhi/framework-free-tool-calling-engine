export interface AppConfig {
  /** "anthropic" (default) calls the Anthropic HTTP API. "agy" runs each turn through the agy CLI. */
  provider: "anthropic" | "agy";
  apiKey: string | undefined;
  model: string;
  agyModel: string;
  agyBin: string | undefined;
  agyMode: "plan" | "accept-edits" | "auto";
  port: number;
  maxSteps: number;
  maxTokens: number;
  contextTokenBudget: number;
  toolTimeoutMs: number;
  retries: number;
}

/** Reads configuration from environment variables, with safe defaults. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const num = (value: string | undefined, fallback: number) => {
    const n = Number(value);
    return value !== undefined && Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const provider = env.PROVIDER === "agy" ? "agy" : "anthropic";
  const mode = env.AGY_MODE === "accept-edits" || env.AGY_MODE === "auto" ? env.AGY_MODE : "plan";
  return {
    provider,
    apiKey: env.ANTHROPIC_API_KEY,
    model: env.ANTHROPIC_MODEL ?? "claude-sonnet-5-5",
    agyModel: env.AGY_MODEL ?? "claude-sonnet-5-5-low",
    agyBin: env.AGY_BIN || undefined,
    agyMode: mode,
    port: num(env.PORT, 3000),
    maxSteps: num(env.MAX_STEPS, 8),
    maxTokens: num(env.MAX_TOKENS, 1024),
    contextTokenBudget: num(env.CONTEXT_TOKEN_BUDGET, 6000),
    toolTimeoutMs: num(env.TOOL_TIMEOUT_MS, 10000),
    retries: num(env.MAX_RETRIES, 4),
  };
}
