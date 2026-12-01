import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message, ModelProvider, ModelRequest, StreamEvent } from "../types.js";

// Provider that runs each model turn through the `agy` CLI. The turn's output is forced into a
// JSON schema with agy's --json-schema flag, so text and tool calls come back as structured data.
// No Gemini or Anthropic API is called here; agy is the only model access.

/** The shape agy must return each turn. agy validates the output against this schema. */
export const TURN_SCHEMA = {
  type: "object",
  properties: {
    text: { type: "string", description: "What to tell the user. Empty while only calling tools." },
    tool_calls: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string", description: "Name of a tool from the provided list." },
          input: { type: "object", description: "Arguments for the tool, as a JSON object." },
        },
        required: ["name", "input"],
        additionalProperties: false,
      },
    },
  },
  required: ["text", "tool_calls"],
  additionalProperties: false,
} as const;

export const TURN_SCHEMA_JSON = JSON.stringify(TURN_SCHEMA);

export interface TurnOutput {
  text: string;
  toolCalls: Array<{ name: string; input: Record<string, unknown> }>;
}

// ---------- prompt ----------

export function buildPrompt(req: ModelRequest): string {
  const tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema }));
  const parts = [
    "You are the model inside an external agent loop.",
    "Reply with one JSON object that matches the required schema. Do not use your own tools, files, shell, or browser.",
    "Fields: text is what to tell the user (leave it empty while you are only calling tools). tool_calls lists the tools to run now, each as {name, input}. Use an empty list when you have the final answer.",
    req.system ? `System instructions:\n${req.system}` : "",
    tools.length > 0
      ? `Available tools (JSON):\n${JSON.stringify(tools)}`
      : "No tools are available. Set tool_calls to an empty list.",
    "Tool results appear in the conversation below. Use them to decide the next step.",
    `Conversation so far:\n${transcript(req.messages)}`,
    "Produce the next assistant turn now.",
  ];
  return parts.filter(Boolean).join("\n\n");
}

/** Renders history as plain text. Tool results are labeled with the name of the tool that produced them. */
export function transcript(messages: Message[]): string {
  const names = new Map<string, string>();
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content) if (b.type === "tool_use") names.set(b.id, b.name);
  }
  return messages
    .map((m) => {
      if (typeof m.content === "string") return `[${m.role}]\n${m.content}`;
      const lines = m.content.map((b) => {
        if (b.type === "text") return b.text;
        if (b.type === "tool_use") return `(called tool ${b.name} with ${JSON.stringify(b.input)})`;
        const from = names.get(b.tool_use_id) ?? "unknown tool";
        return `[tool result from ${from}${b.is_error ? " (error)" : ""}]\n${b.content}`;
      });
      return `[${m.role}]\n${lines.join("\n")}`;
    })
    .join("\n\n");
}

// ---------- structured output ----------

/** Checks agy's structured output and returns it typed. Throws on any shape the engine can't use. */
export function parseTurn(value: unknown): TurnOutput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("agy structured output is not an object");
  }
  const v = value as Record<string, unknown>;
  if (typeof v.text !== "string") throw new Error("agy structured output: text must be a string");
  if (!Array.isArray(v.tool_calls)) throw new Error("agy structured output: tool_calls must be an array");
  const toolCalls = v.tool_calls.map((c, i) => {
    const call = c as Record<string, unknown> | null;
    if (!call || typeof call.name !== "string" || call.name.length === 0) {
      throw new Error(`agy structured output: tool_calls[${i}].name must be a non-empty string`);
    }
    if (!call.input || typeof call.input !== "object" || Array.isArray(call.input)) {
      throw new Error(`agy structured output: tool_calls[${i}].input must be an object`);
    }
    return { name: call.name, input: call.input as Record<string, unknown> };
  });
  return { text: v.text, toolCalls };
}

// ---------- agy stream-json lines ----------

export type AgyLine =
  | { type: "text"; text: string }
  | { type: "tool"; name: string; state: string }
  | { type: "result"; ok: boolean; error?: string; structured?: unknown };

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
    return {
      type: "result",
      ok,
      error: ok ? undefined : String(r.error ?? `agy status ${r.status}`),
      structured: r.structured_output,
    };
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
      "--json-schema",
      TURN_SCHEMA_JSON,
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

    const state: { result?: AgyResultLine } = {};
    const decoder = new TextDecoder();
    let pending = "";

    try {
      for await (const chunk of child.stdout as AsyncIterable<Buffer | string>) {
        pending += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = pending.indexOf("\n")) !== -1) {
          this.handleLine(pending.slice(0, nl), state);
          pending = pending.slice(nl + 1);
        }
      }
      pending += decoder.decode();
      if (pending.trim()) this.handleLine(pending, state);

      if (spawnError) throw new Error(`could not start agy: ${spawnError.message}`);
      if (!state.result) {
        throw new Error(`agy ended without a result. stderr: ${stderr.trim().slice(0, 500) || "(empty)"}`);
      }
      if (!state.result.ok) throw new Error(`agy failed: ${state.result.error}`);
      if (state.result.structured === undefined) {
        throw new Error("agy returned no structured_output. Check that the agy version supports --json-schema.");
      }

      const turn = parseTurn(state.result.structured);
      if (turn.text) yield { type: "text_delta", text: turn.text };
      for (const call of turn.toolCalls) {
        yield { type: "tool_use", id: `agy_${randomUUID().slice(0, 8)}`, name: call.name, input: call.input };
      }
      yield { type: "message_stop", stop_reason: turn.toolCalls.length > 0 ? "tool_use" : "end_turn" };
    } finally {
      if (child.exitCode === null && !child.killed) child.kill();
    }
  }

  private handleLine(line: string, state: { result?: AgyResultLine }): void {
    const parsed = parseAgyLine(line);
    if (!parsed) return;
    if (parsed.type === "tool" && parsed.state === "ACTIVE") {
      // The prompt forbids agy's own tools. If one starts, stop the turn instead of letting it run.
      throw new Error(`agy tried to use its own tool "${parsed.name}". Turn stopped; the prompt forbids agy tools.`);
    }
    if (parsed.type === "result") state.result = parsed;
  }
}

type AgyResultLine = Extract<AgyLine, { type: "result" }>;
