# Decisions

## 1. TypeScript on Node, not Python
Node 22 ships `fetch`, `ReadableStream`, and `AbortController`, so streaming and cancellation need no dependencies. The only dev dependencies are `typescript` and `@types/node`.

## 2. Raw HTTP and hand-written SSE parsing, no SDK
The brief says "provider SDK/HTTP only" and asks for a streaming parser. The adapter (`src/provider/anthropic.ts`) posts to `/v1/messages` with `stream: true` and parses `event:`/`data:` frames itself. The parsing is split into pure functions (`readSSE`, `toStreamEvents`), so tests feed them fake events without network access.

## 3. Provider-neutral events, Anthropic-shaped history
`StreamEvent` is the interface between provider and agent. History uses Anthropic content blocks directly, so no conversion layer is needed. Swapping in another provider means implementing `ModelProvider.stream`.

## 4. Retry only before the first token
Retries cover opening the stream: a 429, 5xx, or network failure on the POST. Once tokens have been emitted, a mid-stream failure is surfaced to the caller and not retried. Retrying mid-stream would replay text the user already saw, and would also re-run tool calls.

## 5. Backoff with full jitter and Retry-After
Delay is `random() * min(max, base * 2^attempt)`. Full jitter spreads out clients that hit a rate limit together. A `Retry-After` header overrides it, capped at `maxDelayMs`. Only 429, 5xx, and `fetch failed` are retryable. Other 4xx responses fail immediately, since retrying a bad request won't help.

## 6. Tool errors become results, not exceptions
A failed, timed-out, or unknown tool returns `is_error: true` with a message. The model sees the failure and can recover, and one bad tool does not cancel the batch. Timeouts reject the race before aborting the tool, so the error message is the timeout, not the tool's own abort error (caught by a test).

## 7. Parallel by default
All tool calls in one model turn run with `Promise.all`. Calls from a single turn are usually independent. A test checks that two 150 ms calls finish in under 280 ms.

## 8. Truncation keeps units, not messages
An assistant `tool_use` message and the user `tool_result` message that answers it form one unit. Truncation drops whole units, so a result is never orphaned. The kept tail always starts with an assistant unit, so user and assistant roles still alternate. The most recent unit is always kept, even if it alone exceeds the budget, so the model never loses the latest result.

Token counts are estimated at 4 characters per token. This is a heuristic, not a real tokenizer, so `CONTEXT_TOKEN_BUDGET` is approximate. Summarizing the dropped middle, which the brief mentions, is not implemented. The engine tells the model how many messages were removed. Summarization would cost an extra model call and is left as a follow-up.

## 9. Client disconnect cancels the run
The SSE handler aborts the model request and tool calls when the client disconnects, so no work continues after the client leaves.

## 10. Known gaps
- The live Anthropic path has not been run against the real API. It needs `ANTHROPIC_API_KEY`. The tests use stubbed `fetch` and scripted providers. The live runs so far went through agy (§11).
- No latency or cost benchmark yet. The brief's goal is not strictly measurable, so none was added.
- No input validation of tool arguments against `input_schema`. Tools currently cast their input.

## 11. The agy provider: a CLI as the model backend
`PROVIDER=agy` runs each model turn as `agy --print=<prompt> --output-format stream-json`. The adapter is in `src/provider/agy.ts`. The reasons, and the limits, are below.

**Why this design**
- agy has no tool-calling API. Tools are listed in the prompt, and the model writes calls as `<tool_call>{"id","name","input"}</tool_call>`. A streaming parser (`ToolCallParser`) turns those into `tool_use` events. It handles tags split across chunks, and passes malformed blocks through as text.
- The prompt goes on the command line, because stdin and NDJSON input were not accepted by this agy build (probed). The command line is capped near 32K characters on Windows, so `maxPromptChars` is 28,000. The engine's `CONTEXT_TOKEN_BUDGET` keeps history under that. An over-long prompt is rejected before agy starts.
- Each turn is a new agy conversation. The full history is resent every time, so the adapter is stateless.
- Spawn uses an argument array with no shell, and runs in an empty temp folder (`agy-engine-scratch`), not the project.

**Limits you should know**
- **agy has its own tools** (shell, file read and write, browser, and more). The probe showed that even in `plan` mode the model tried `run_command`. The permission check blocked it, but the model still attempted it. The adapter treats any *started* agy tool step as an error and stops the turn. This is a guard, not a sandbox. It depends on agy's permission check and on the model following the prompt.
- **Each call carries about 36k input tokens** of agy's own context (the probe reported this for a one-line prompt). Expect a few seconds of latency per turn and a noticeable share of agy's quota. The Anthropic provider is much cheaper per call.
- **Tool use is text-based**, so the model can mis-format a call. Malformed calls reach the user as text, not as tool calls. This is a weaker contract than Anthropic's native tool use.
- `AGY_MODE` defaults to `plan`. `accept-edits` and `auto` are available, but nothing here needs them, and `auto` lets agy act without asking.

**What was verified live** (through the agy provider):
- One tool: `add_numbers` ran and the final answer was `5`.
- Two tools in one turn: `add_numbers` and `get_current_time` both ran and both results were correct.
- SSE endpoint: 200 OK, one tool call, `done` with `end_turn`.

The Anthropic adapter is still unverified live.
