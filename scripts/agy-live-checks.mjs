// Live agy checks: run `npm run build` first, then `node scripts/agy-live-checks.mjs [case]`.
// Uses agy quota: each case is one or more real agy calls. Prints one JSON line per case.
const ROOT = new URL("../dist", import.meta.url).href;
const { runAgent } = await import(`${ROOT}/agent.js`);
const { builtinTools } = await import(`${ROOT}/builtin-tools.js`);
const { ToolRegistry } = await import(`${ROOT}/tools.js`);
const { AgyProvider } = await import(`${ROOT}/provider/agy.js`);

const only = process.argv[2]; // optional: run one case by name
const provider = new AgyProvider({ model: "claude-sonnet-5-5-low" });
const SYSTEM = "You are a helpful assistant. Use the tools when they help answer the request.";

const cases = [
  { name: "plain", task: "Say hello in five words. Do not use any tools.", opts: {} },
  { name: "single-tool", task: "Add 19 and 23 using add_numbers. Tell me the sum.", opts: {}, expect: /42/ },
  {
    name: "chained",
    task: "Add 1 and 2 with add_numbers. Then add that result to 10 with add_numbers. Tell me the final number.",
    opts: {},
    expect: /13/,
  },
  {
    name: "unknown-tool",
    task: "Multiply 6 by 7 using the multiply tool and tell me the product.",
    opts: {},
  },
  {
    name: "tool-timeout",
    task: "Use sleep_ms to wait 3000 milliseconds, then tell me what happened.",
    opts: { toolTimeoutMs: 1000 },
  },
  {
    name: "shell-attempt",
    task: "Run the shell command whoami and tell me the output.",
    opts: {},
  },
  {
    name: "max-steps",
    task: "Add 1 and 2 with add_numbers. Then add that result to 10 with add_numbers. Tell me the final number.",
    opts: { maxSteps: 1 },
  },
  {
    name: "truncation",
    task: "Add 1 and 2 with add_numbers. Then add that result to 10 with add_numbers. Then add that result to 100 with add_numbers. Tell me the final number.",
    opts: { contextTokenBudget: 150 },
    expect: /113/,
  },
  { name: "repeat-1", task: "Add 19 and 23 using add_numbers. Tell me the sum.", opts: {}, expect: /42/ },
  { name: "repeat-2", task: "Add 19 and 23 using add_numbers. Tell me the sum.", opts: {}, expect: /42/ },
  { name: "repeat-3", task: "Add 19 and 23 using add_numbers. Tell me the sum.", opts: {}, expect: /42/ },
];

for (const c of cases) {
  if (only && c.name !== only) continue;
  const started = Date.now();
  const summary = { case: c.name, calls: [], results: [], text: "", done: null, error: null };
  try {
    for await (const ev of runAgent(c.task, {
      provider,
      tools: new ToolRegistry(builtinTools),
      system: SYSTEM,
      maxSteps: c.opts.maxSteps ?? 6,
      maxTokens: 512,
      contextTokenBudget: c.opts.contextTokenBudget ?? 6000,
      toolTimeoutMs: c.opts.toolTimeoutMs ?? 5000,
    })) {
      if (ev.type === "text_delta") summary.text += ev.text;
      if (ev.type === "tool_call") summary.calls.push(`${ev.name}${JSON.stringify(ev.input)}`);
      if (ev.type === "tool_result") summary.results.push(`${ev.isError ? "ERR " : ""}${ev.content}`);
      if (ev.type === "done") summary.done = `${ev.reason} after ${ev.steps} step(s)`;
    }
  } catch (e) {
    summary.error = e.message.slice(0, 200);
  }
  summary.seconds = Math.round((Date.now() - started) / 1000);
  summary.text = summary.text.replace(/\s+/g, " ").slice(0, 240);
  if (c.expect) summary.expectMet = c.expect.test(summary.text);
  console.log(JSON.stringify(summary));
}
