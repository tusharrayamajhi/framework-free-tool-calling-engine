import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message, ModelProvider, ModelRequest, StreamEvent } from "../types.js";

// Provider that runs each model turn through the `agy` CLI (print mode, stream-json output).
// agy has no tool-calling API, so tools are described in the prompt and calls are parsed from
// text between <tool_call> tags.

export const OPEN_TAG = "<tool_call>";
export const CLOSE_TAG = "</tool_call>";

// ---------- prompt ----------

export function buildPrompt(req: ModelRequest): string {
  const tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema }));
  const parts = [
    "You are the model inside an external agent loop. Reply as the assistant only.",
    "Do not use your own tools, files, shell commands, or browser. Use only the tools listed below.",
    req.system ? `System instructions:\n${req.system}` : "",
    tools.length > 0
      ? `Available tools (JSON):\n${JSON.stringify(tools)}`
      : "No tools are available. Answer in plain text.",
    tools.length > 0
      ? [
          "To call a tool, write one block per call, each on its own line, exactly in this form:",
          `${OPEN_TAG}{"id":"<unique id>","name":"<tool name>","input":{...}}${CLOSE_TAG}`,
          "Then stop. The results arrive in the next turn as [tool result for <id>].",
        ].join("\n")
      : "",
    `Conversation so far:\n${transcript(req.messages)}`,
    "Write only the assistant's next turn now.",
  ];
  return parts.filter(Boolean).join("\n\n");
}

export function transcript(messages: Message[]): string {
  return messages
    .map((m) => {
      if (typeof m.content === "string") return `[${m.role}]\n${m.content}`;
      const lines = m.content.map((b) => {
        if (b.type === "text") return b.text;
        if (b.type === "tool_use") return `${OPEN_TAG}${JSON.stringify({ id: b.id, name: b.name, input: b.input })}${CLOSE_TAG}`;
        return `[tool result for ${b.tool_use_id}${b.is_error ? " (error)" : ""}]\n${b.content}`;
      });
      return `[${m.role}]\n${lines.join("\n")}`;
    })
    .join("\n\n");
}

// ---------- tool-call stream parser ----------

export type ParsedChunk =
  | { type: "text"; text: string }
  | { type: "call"; id: string; name: string; input: unknown };

/**
 * Splits streamed text into plain text and tool calls. Tags can arrive split across chunks,
 * so a possible partial tag at the end of a chunk is held back until the next chunk arrives.
 * Malformed tool-call blocks are passed through as text, so nothing is silently lost.
 */
export class ToolCallParser {
  private buffer = "";
  private inside = false;

  push(chunk: string): ParsedChunk[] {
    this.buffer += chunk;
    const out: ParsedChunk[] = [];
    for (;;) {
      if (!this.inside) {
        const open = this.buffer.indexOf(OPEN_TAG);
        if (open >= 0) {
          if (open > 0) out.push({ type: "text", text: this.buffer.slice(0, open) });
          this.buffer = this.buffer.slice(open + OPEN_TAG.length);
          this.inside = true;
          continue;
        }
        const hold = partialTagSuffix(this.buffer, OPEN_TAG);
        const safe = this.buffer.length - hold;
        if (safe > 0) out.push({ type: "text", text: this.buffer.slice(0, safe) });
        this.buffer = this.buffer.slice(safe);
        break;
      }
      const close = this.buffer.indexOf(CLOSE_TAG);
      if (close < 0) break;
      const raw = this.buffer.slice(0, close);
      this.buffer = this.buffer.slice(close + CLOSE_TAG.length);
      this.inside = false;
      out.push(parseCall(raw));
    }
    return out;
  }

  /** Call at end of stream. An unclosed block is emitted as text. */
  flush(): ParsedChunk[] {
    const out: ParsedChunk[] = [];
    if (this.inside) {
      out.push({ type: "text", text: OPEN_TAG + this.buffer });
    } else if (this.buffer) {
      out.push({ type: "text", text: this.buffer });
    }
    this.buffer = "";
    this.inside = false;
    return out;
  }
}

/** Length of the longest suffix of s that is a proper prefix of tag. */
function partialTagSuffix(s: string, tag: string): number {
  for (let k = Math.min(tag.length - 1, s.length); k > 0; k--) {
    if (s.endsWith(tag.slice(0, k))) return k;
  }
  return 0;
}

function parseCall(raw: string): ParsedChunk {
  try {
    const obj = JSON.parse(raw.trim());
    if (obj && typeof obj.name === "string" && obj.name.length > 0) {
      const id = typeof obj.id === "string" && obj.id.length > 0 ? obj.id : `agy_${randomUUID().slice(0, 8)}`;
      return { type: "call", id, name: obj.name, input: obj.input ?? {} };
    }
  } catch {
    // fall through to text
  }
  return { type: "text", text: OPEN_TAG + raw + CLOSE_TAG };
}

// ---------- agy stream-json lines ----------

export type AgyLine =
  | { type: "text"; text: string }
  | { type: "tool"; name: string; state: string }
  | { type: "result"; ok: boolean; error?: string };

/** Parses one stream-json line from agy. Returns null for lines this adapter does not use. */
export function parseAgyLine(line: string): AgyLine | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let obj: any;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (obj.event === "step_update") {
    const s = obj.step_update ?? {};
    if (s.step_type === "agent_response" && typeof s.text_delta === "string" && s.text_delta.length > 0) {
      return { type: "text", text: s.text_delta };
    }
    if (s.step_type === "tool") {
      return { type: "tool", name: String(s.tool_name ?? "unknown"), state: String(s.state ?? "") };
    }
    return null;
  }
  if (obj.event === "result") {
    const r = obj.result ?? {};
    const ok = r.status === "SUCCESS";
    return { type: "result", ok, error: ok ? undefined : String(r.error ?? `agy status ${r.status}`) };
  }
  return null;
}

// ---------- provider ----------

export interface AgyOptions {
  model: string;
  /** Path or name of the agy executable. Defaults to "agy" on PATH. */
  binary?: string;
  /** agy execution mode. "plan" is the default and the most restrictive. */
  mode?: "plan" | "accept-edits" | "auto";
  /** Empty folder agy runs in, so its file tools have nothing of the project to touch. */
  scratchDir?: string;
  /** Windows caps a command line near 32K characters, so long prompts are rejected up front. */
  maxPromptChars?: number;
  spawnImpl?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
}

export class AgyProvider implements ModelProvider {
  constructor(private readonly opts: AgyOptions) {}

  async *stream(req: ModelRequest): AsyncGenerator<StreamEvent> {
    const prompt = buildPrompt(req);
    const maxChars = this.opts.maxPromptChars ?? 28000;
    if (prompt.length > maxChars) {
      throw new Error(`agy prompt is ${prompt.length} chars, over the ${maxChars} limit. Lower CONTEXT_TOKEN_BUDGET.`);
    }

    const scratch = this.opts.scratchDir ?? join(tmpdir(), "agy-engine-scratch");
    mkdirSync(scratch, { recursive: true });
    const spawnFn = this.opts.spawnImpl ?? spawn;
    const args = [
      `--print=${prompt}`,
      "--output-format",
      "stream-json",
      "--model",
      this.opts.model,
      "--mode",
      this.opts.mode ?? "plan",
    ];

    let child: ChildProcess;
    try {
      child = spawnFn(this.opts.binary ?? "agy", args, {
        cwd: scratch,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        signal: req.signal,
      });
    } catch (error) {
      throw new Error(`could not start agy: ${error instanceof Error ? error.message : String(error)}`);
    }

    let spawnError: Error | undefined;
    child.once("error", (e) => (spawnError = e));
    let stderr = "";
    child.stderr?.on("data", (d: Buffer | string) => (stderr += d.toString()));

    const parser = new ToolCallParser();
    const decoder = new TextDecoder();
    let pending = "";
    let sawResult = false;
    let sawCalls = false;

    try {
      for await (const chunk of child.stdout as AsyncIterable<Buffer | string>) {
        pending += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = pending.indexOf("\n")) !== -1) {
          const line = pending.slice(0, nl);
          pending = pending.slice(nl + 1);
          const events = this.handleLine(line, parser);
          for (const ev of events.chunks) {
            if (ev.type === "text") yield { type: "text_delta", text: ev.text };
            else {
              sawCalls = true;
              yield { type: "tool_use", id: ev.id, name: ev.name, input: ev.input };
            }
          }
          if (events.result) {
            sawResult = true;
            if (!events.result.ok) throw new Error(`agy failed: ${events.result.error}`);
          }
        }
      }
      pending += decoder.decode();
      if (pending.trim()) {
        const events = this.handleLine(pending, parser);
        for (const ev of events.chunks) {
          if (ev.type === "text") yield { type: "text_delta", text: ev.text };
          else {
            sawCalls = true;
            yield { type: "tool_use", id: ev.id, name: ev.name, input: ev.input };
          }
        }
        if (events.result) {
          sawResult = true;
          if (!events.result.ok) throw new Error(`agy failed: ${events.result.error}`);
        }
      }
      for (const ev of parser.flush()) {
        if (ev.type === "text") yield { type: "text_delta", text: ev.text };
      }
      if (spawnError) throw new Error(`could not start agy: ${spawnError.message}`);
      if (!sawResult) {
        throw new Error(`agy ended without a result. stderr: ${stderr.trim().slice(0, 500) || "(empty)"}`);
      }
      yield { type: "message_stop", stop_reason: sawCalls ? "tool_use" : "end_turn" };
    } finally {
      if (child.exitCode === null && !child.killed) child.kill();
    }
  }

  private handleLine(
    line: string,
    parser: ToolCallParser,
  ): { chunks: ParsedChunk[]; result?: { ok: boolean; error?: string } } {
    const parsed = parseAgyLine(line);
    if (!parsed) return { chunks: [] };
    if (parsed.type === "text") return { chunks: parser.push(parsed.text) };
    if (parsed.type === "tool") {
      // The prompt forbids agy's own tools. If one starts, stop the turn instead of letting it run.
      if (parsed.state === "ACTIVE") {
        throw new Error(`agy tried to use its own tool "${parsed.name}". Turn stopped; the prompt forbids agy tools.`);
      }
      return { chunks: [] };
    }
    return { chunks: [], result: { ok: parsed.ok, error: parsed.error } };
  }
}
