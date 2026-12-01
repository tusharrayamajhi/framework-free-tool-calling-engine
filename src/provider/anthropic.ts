import { HttpError } from "../errors.js";
import { defaultRetry, withRetry, type RetryOptions } from "../retry.js";
import type { ModelProvider, ModelRequest, StreamEvent } from "../types.js";

export interface AnthropicOptions {
  apiKey: string;
  model: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  retry?: RetryOptions;
}

/**
 * Anthropic Messages API over raw HTTP, no SDK. Retries apply only to opening the stream
 * (before any token is emitted). A failure mid-stream is surfaced to the caller.
 */
export class AnthropicProvider implements ModelProvider {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: AnthropicOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async *stream(req: ModelRequest): AsyncGenerator<StreamEvent> {
    const body = {
      model: this.opts.model,
      max_tokens: req.maxTokens,
      stream: true,
      messages: req.messages,
      ...(req.system ? { system: req.system } : {}),
      ...(req.tools.length > 0 ? { tools: req.tools } : {}),
    };
    const url = `${this.opts.baseUrl ?? "https://api.anthropic.com"}/v1/messages`;

    const res = await withRetry(async () => {
      const r = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.opts.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
        signal: req.signal,
      });
      if (!r.ok) {
        throw new HttpError(r.status, `Anthropic API ${r.status}: ${await r.text()}`, parseRetryAfter(r.headers.get("retry-after")));
      }
      return r;
    }, this.opts.retry ?? defaultRetry);

    if (!res.body) throw new Error("Anthropic response had no body");
    yield* toStreamEvents(readSSE(res.body));
  }
}

export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) ? seconds * 1000 : undefined;
}

/** Decodes a Server-Sent Events byte stream into parsed JSON objects from its `data:` lines. */
export async function* readSSE(body: ReadableStream<Uint8Array>): AsyncGenerator<Record<string, any>> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, "\n");
    let end: number;
    while ((end = buffer.indexOf("\n\n")) !== -1) {
      const event = parseSSEEvent(buffer.slice(0, end));
      buffer = buffer.slice(end + 2);
      if (event) yield event;
    }
  }
  buffer += decoder.decode().replace(/\r\n/g, "\n");
  const tail = parseSSEEvent(buffer);
  if (tail) yield tail;
}

function parseSSEEvent(raw: string): Record<string, any> | null {
  const data = raw
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
  if (!data || data === "[DONE]") return null;
  return JSON.parse(data);
}

/**
 * Maps Anthropic stream events to provider-neutral StreamEvents. Tool input arrives as partial
 * JSON fragments; it is assembled and emitted once the content block closes.
 */
export async function* toStreamEvents(events: AsyncIterable<Record<string, any>>): AsyncGenerator<StreamEvent> {
  type Block = { type: "text" } | { type: "tool_use"; id: string; name: string; json: string };
  const blocks = new Map<number, Block>();
  let stopReason: string | null = null;

  for await (const ev of events) {
    switch (ev.type) {
      case "error":
        throw new Error(`Anthropic stream error: ${ev.error?.message ?? JSON.stringify(ev.error)}`);
      case "content_block_start": {
        const b = ev.content_block;
        blocks.set(ev.index, b.type === "tool_use" ? { type: "tool_use", id: b.id, name: b.name, json: "" } : { type: "text" });
        break;
      }
      case "content_block_delta": {
        const d = ev.delta;
        if (d.type === "text_delta") {
          yield { type: "text_delta", text: d.text };
        } else if (d.type === "input_json_delta") {
          const b = blocks.get(ev.index);
          if (b?.type === "tool_use") b.json += d.partial_json;
        }
        break;
      }
      case "content_block_stop": {
        const b = blocks.get(ev.index);
        if (b?.type === "tool_use") {
          yield { type: "tool_use", id: b.id, name: b.name, input: b.json ? JSON.parse(b.json) : {} };
        }
        blocks.delete(ev.index);
        break;
      }
      case "message_delta":
        stopReason = ev.delta?.stop_reason ?? stopReason;
        break;
      case "message_stop":
        yield { type: "message_stop", stop_reason: stopReason };
        return;
    }
  }
}
