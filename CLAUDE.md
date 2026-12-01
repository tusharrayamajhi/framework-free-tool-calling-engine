# Framework-Free Streaming Tool-Calling Engine

> Role: Agentic AI / Applied AI Engineer · Project 1
> Build order: 1 of 40 · Status: done (34 offline tests pass; live checks passed via agy structured output; Anthropic API not yet run)

## Goal
Build an agent from scratch (zero LangChain/LangGraph) with manual message-history truncation, exponential backoff retries, parallel tool execution, and SSE token streaming.

## Stack
TypeScript (Node.js) or async Python, provider SDK/HTTP only, SSE

## Build plan
1. Provider adapter over raw HTTP with streaming parser
2. Agent loop: model call -> tool calls -> results -> repeat, with max-step guard
3. Parallel tool execution with per-tool timeouts; exponential backoff with jitter for 429/5xx
4. Message-history truncation by token budget (keep system + recent turns, summarize the middle); SSE endpoint

## Definition of done
Agent completes multi-tool tasks; streams tokens over SSE; retries verified with injected failures; unit tests for truncation.

## Working rules for Claude
- Never commit secrets. Keep keys in `.env` and commit `.env.example` only.
- Use synthetic or public data. Do not use real customer data or PHI.
- Keep a `README.md` in this folder updated with setup, run, and test commands once built.
- Add tests for the core logic and an evaluation or benchmark where the goal says measurable.
- Log decisions in a `DECISIONS.md` file when you choose between approaches.
