import type { ToolRegistry } from "./tools.js";
import { truncateHistory } from "./truncate.js";
import type { ContentBlock, Message, ModelProvider, ToolUseBlock } from "./types.js";

export interface AgentOptions {
  provider: ModelProvider;
  tools: ToolRegistry;
  system?: string;
  /** Hard cap on model calls, so a looping agent always stops. */
  maxSteps: number;
  maxTokens: number;
  /** Approximate token budget for the history sent to the model on each step. */
  contextTokenBudget: number;
  toolTimeoutMs: number;
  signal?: AbortSignal;
}

export type AgentEvent =
  | { type: "step"; step: number }
  | { type: "text_delta"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; content: string; isError: boolean }
  | { type: "done"; reason: "end_turn" | "max_steps"; steps: number };

/**
 * The agent loop: call the model, run any requested tools in parallel, feed results back,
 * and repeat until the model answers without tool calls or maxSteps is reached.
 */
export async function* runAgent(task: string, opts: AgentOptions): AsyncGenerator<AgentEvent> {
  const history: Message[] = [{ role: "user", content: task }];

  for (let step = 1; step <= opts.maxSteps; step++) {
    yield { type: "step", step };

    const { messages, dropped } = truncateHistory(history, opts.contextTokenBudget);
    const system =
      dropped > 0
        ? `${opts.system ?? ""}\n\n[${dropped} earlier messages were removed to fit the context budget.]`.trim()
        : opts.system;

    let text = "";
    const toolUses: ToolUseBlock[] = [];
    for await (const ev of opts.provider.stream({
      system,
      messages,
      tools: opts.tools.definitions(),
      maxTokens: opts.maxTokens,
      signal: opts.signal,
    })) {
      if (ev.type === "text_delta") {
        text += ev.text;
        yield { type: "text_delta", text: ev.text };
      } else if (ev.type === "tool_use") {
        toolUses.push({ type: "tool_use", id: ev.id, name: ev.name, input: ev.input });
      }
    }

    const blocks: ContentBlock[] = [];
    if (text) blocks.push({ type: "text", text });
    blocks.push(...toolUses);
    if (blocks.length > 0) history.push({ role: "assistant", content: blocks });

    if (toolUses.length === 0) {
      yield { type: "done", reason: "end_turn", steps: step };
      return;
    }

    for (const call of toolUses) {
      yield { type: "tool_call", id: call.id, name: call.name, input: call.input };
    }
    const results = await opts.tools.runAll(toolUses, opts.toolTimeoutMs);
    for (const r of results) {
      yield { type: "tool_result", id: r.tool_use_id, content: r.content, isError: r.is_error === true };
    }
    history.push({ role: "user", content: results });
  }

  yield { type: "done", reason: "max_steps", steps: opts.maxSteps };
}
