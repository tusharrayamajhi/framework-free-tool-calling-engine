import type { ContentBlock, Message } from "./types.js";

/** Rough token estimate: about 4 characters per token, plus a small per-message overhead. */
export function estimateTokens(message: Message): number {
  const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
  return Math.ceil(text.length / 4) + 4;
}

const hasBlock = (message: Message, type: ContentBlock["type"]): boolean =>
  Array.isArray(message.content) && message.content.some((b) => b.type === type);

/**
 * Groups messages into atomic units. An assistant tool_use message and the user tool_result
 * message that answers it form one unit, so truncation can never orphan a tool result.
 */
function toUnits(messages: Message[]): Message[][] {
  const units: Message[][] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const next = messages[i + 1];
    if (msg.role === "assistant" && hasBlock(msg, "tool_use") && next && next.role === "user" && hasBlock(next, "tool_result")) {
      units.push([msg, next]);
      i++;
    } else {
      units.push([msg]);
    }
  }
  return units;
}

export interface TruncateResult {
  messages: Message[];
  /** How many messages were removed from the middle of the history. */
  dropped: number;
}

/**
 * Keeps the first unit (the task) and the most recent units that fit the token budget.
 * The middle of the history is dropped. Rules:
 * - The most recent unit is always kept, even if it alone exceeds the budget.
 * - Tool calls and their results are never split.
 * - The kept tail starts with an assistant unit, so user/assistant roles still alternate.
 */
export function truncateHistory(messages: Message[], maxTokens: number): TruncateResult {
  const units = toUnits(messages);
  const cost = (unit: Message[]) => unit.reduce((sum, m) => sum + estimateTokens(m), 0);
  const total = units.reduce((sum, unit) => sum + cost(unit), 0);
  if (total <= maxTokens || units.length <= 1) return { messages, dropped: 0 };

  const head = units[0];
  let used = cost(head);
  const kept: Message[][] = [];
  for (let i = units.length - 1; i >= 1; i--) {
    const c = cost(units[i]);
    if (kept.length > 0 && used + c > maxTokens) break;
    used += c;
    kept.unshift(units[i]);
  }
  while (kept.length > 0 && kept[0][0].role !== "assistant") {
    used -= cost(kept[0]);
    kept.shift();
  }

  const result = [...head, ...kept.flat()];
  return { messages: result, dropped: messages.length - result.length };
}
