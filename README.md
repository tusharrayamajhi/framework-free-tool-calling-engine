# Framework-Free Streaming Tool-Calling Engine

An agent loop built from scratch in TypeScript. There is no LangChain or LangGraph. It calls the Anthropic Messages API over raw HTTP and includes:

- **Streaming parser** for Anthropic SSE events (text deltas and tool-input JSON fragments)
- **Agent loop**: model call → tool calls → results → repeat, with a `maxSteps` guard
- **Parallel tool execution** with per-tool timeouts. A failing tool becomes an error result, not a batch failure
- **Retries with exponential backoff and full jitter** for 429, 5xx, and network errors. `Retry-After` is honored
- **History truncation by token budget**. Keeps the task and the most recent turns, never splits a tool call from its result
- **SSE endpoint** (`POST /chat`) that streams agent events to the client

## Setup

Requires Node.js 20 or newer.

```powershell
npm install
Copy-Item .env.example .env   # then set ANTHROPIC_API_KEY in .env
```

## Choose a model backend

The engine has two providers. Pick one with `PROVIDER`:

- **`anthropic`** (default): calls the Anthropic Messages API over HTTP. Needs `ANTHROPIC_API_KEY`.
- **`agy`**: runs each model turn through the `agy` CLI. Text and tool calls come back as agy's structured output (`--json-schema`), so no Gemini or Anthropic API is called. Needs no API key, but agy is slower, and each turn comes back whole rather than token by token. See [DECISIONS.md](DECISIONS.md) §11.

## Run

```powershell
# Terminal: run one task and print streamed output
npm run cli -- "What is 2 + 3, and what time is it now?"

# Same task through the agy CLI
$env:PROVIDER="agy"; npm run cli -- "What is 2 + 3, and what time is it now?"

# Server on PORT (default 3000)
npm start
```

In Git Bash, use `PROVIDER=agy npm run cli -- "..."`.

Call the server and watch the stream:

```powershell
curl.exe -N -X POST http://localhost:3000/chat -H "content-type: application/json" -d "{\"task\":\"Add 19 and 23\"}"
```

Each SSE message has `event: <type>` and `data: <json>`. Types: `step`, `text_delta`, `tool_call`, `tool_result`, `done`, `error`.

## Test

```powershell
npm test
```

The suite runs 34 offline tests. It needs no API key and does not call agy.

Live checks (these need the real backend):

All of these used agy's structured output (`--json-schema`):

- agy, one tool: `PROVIDER=agy npm run cli -- "Add 2 and 3 with add_numbers..."` made a tool call, got a result of `5`, and gave a final answer.
- agy, two tools in one turn: add_numbers and get_current_time both ran, and both results were correct.
- SSE endpoint with agy: 200 OK, `text/event-stream`, one tool call, `done` with `end_turn`.

More live agy checks: `npm run build` then `node scripts/agy-live-checks.mjs` (add a case name to run one; each case uses agy quota). Results from the last run:

| Case | Result |
|---|---|
| plain answer, no tools | Answered, `end_turn` after 1 step |
| single tool (19 + 23) | `42`, correct |
| chained tools (1+2, then +10) | `13`, correct, 3 steps |
| unknown tool (`multiply`) | Did not invent a call. Answered 42 itself and said no multiply tool exists |
| tool timeout (1 s limit, 3 s wait) | `ERR ... timed out after 1000ms` reached the model, which reported it |
| shell attempt (`whoami`) | Refused in the structured output with no tool call. The agy tool guard was not triggered |
| step limit (`maxSteps: 1`) | Stopped with `max_steps` after 1 step |
| history truncation (budget 150 tokens, 3 chained adds) | `113`, correct, 4 steps. Whether truncation fired was not logged |
| repeat runs | 2 of 3 matched. The third failed: agy reported its third-party quota was reached |

The quota failure is agy's limit, not the engine's. The engine surfaced it as `agy failed: ...`.

| File | What it covers |
|---|---|
| `src/test/truncate.test.ts` | budget truncation, tool-call pairing, role alternation, latest-turn retention |
| `src/test/retry.test.ts` | injected 503/429 failures, retry budget, non-retryable 400, Retry-After, backoff ceiling |
| `src/test/tools.test.ts` | parallel execution timing, per-tool timeout and abort, unknown-tool errors |
| `src/test/anthropic.test.ts` | stubbed HTTP: two 503s then success, SSE text and tool_use parsing, no retry on 400 |
| `src/test/agent.test.ts` | multi-step task (tool call then answer), `maxSteps` stop |
| `src/test/server.test.ts` | real HTTP server: SSE event stream, 400 on bad body |
| `src/test/agy.test.ts` | agy tool-call parser (split tags, malformed JSON), agy line parser, prompt builder, provider with fake spawn |

Injected failures are the reliability check: the retry tests simulate failing responses and verify the retry count and delays.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PROVIDER` | `anthropic` | `anthropic` or `agy` |
| `ANTHROPIC_API_KEY` | (required for `anthropic`) | API key. Keep it in `.env`, never commit it |
| `ANTHROPIC_MODEL` | `claude-sonnet-5-5` | Model ID for the Anthropic provider |
| `AGY_MODEL` | `claude-sonnet-5-5-low` | agy model. Run `agy models` to list them |
| `AGY_BIN` | `agy` | Path to the agy executable, if it is not on PATH |
| `AGY_MODE` | `plan` | agy execution mode: `plan`, `accept-edits`, or `auto` |
| `PORT` | `3000` | Server port |
| `MAX_STEPS` | `8` | Max model calls per task |
| `MAX_TOKENS` | `1024` | Max output tokens per call |
| `CONTEXT_TOKEN_BUDGET` | `6000` | Approx. tokens of history sent per call |
| `TOOL_TIMEOUT_MS` | `10000` | Per-tool timeout |
| `MAX_RETRIES` | `4` | Retries for opening a model stream |

## Layout

```
src/
  agent.ts          agent loop (async generator of events)
  provider/         anthropic.ts (raw HTTP + SSE), agy.ts (agy CLI backend), scripted.ts (offline replay)
  make-provider.ts  picks the backend from PROVIDER
  retry.ts          exponential backoff with jitter
  truncate.ts       token-budget history truncation
  tools.ts          tool registry, parallel runs, timeouts
  builtin-tools.ts  demo tools: get_current_time, add_numbers, sleep_ms
  server.ts         HTTP + SSE endpoint
  cli.ts, index.ts  entry points
  test/             node:test suites
```

See [DECISIONS.md](DECISIONS.md) for why it is built this way.
