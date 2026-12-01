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

## Run

```powershell
# Terminal: run one task and print streamed output
npm run cli -- "What is 2 + 3, and what time is it now?"

# Server on PORT (default 3000)
npm start
```

Call the server and watch the stream:

```powershell
curl.exe -N -X POST http://localhost:3000/chat -H "content-type: application/json" -d "{\"task\":\"Add 19 and 23\"}"
```

Each SSE message has `event: <type>` and `data: <json>`. Types: `step`, `text_delta`, `tool_call`, `tool_result`, `done`, `error`.

## Test

```powershell
npm test
```

The suite runs 21 offline tests. It needs no API key.

| File | What it covers |
|---|---|
| `src/test/truncate.test.ts` | budget truncation, tool-call pairing, role alternation, latest-turn retention |
| `src/test/retry.test.ts` | injected 503/429 failures, retry budget, non-retryable 400, Retry-After, backoff ceiling |
| `src/test/tools.test.ts` | parallel execution timing, per-tool timeout and abort, unknown-tool errors |
| `src/test/anthropic.test.ts` | stubbed HTTP: two 503s then success, SSE text and tool_use parsing, no retry on 400 |
| `src/test/agent.test.ts` | multi-step task (tool call then answer), `maxSteps` stop |
| `src/test/server.test.ts` | real HTTP server: SSE event stream, 400 on bad body |

Injected failures are the reliability check: the retry tests simulate failing responses and verify the retry count and delays.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `ANTHROPIC_API_KEY` | (required) | API key. Keep it in `.env`, never commit it |
| `ANTHROPIC_MODEL` | `claude-sonnet-5-5` | Model ID |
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
  provider/         anthropic.ts (raw HTTP + SSE), scripted.ts (offline replay)
  retry.ts          exponential backoff with jitter
  truncate.ts       token-budget history truncation
  tools.ts          tool registry, parallel runs, timeouts
  builtin-tools.ts  demo tools: get_current_time, add_numbers, sleep_ms
  server.ts         HTTP + SSE endpoint
  cli.ts, index.ts  entry points
  test/             node:test suites
```

See [DECISIONS.md](DECISIONS.md) for why it is built this way.
