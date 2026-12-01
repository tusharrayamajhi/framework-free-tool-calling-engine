import type { ModelProvider, ModelRequest, StreamEvent } from "../types.js";

/**
 * Offline provider that replays canned turns. Used by tests and for running the agent without an API key.
 * Each stream() call consumes the next turn. Requests are snapshotted so tests can inspect them.
 */
export class ScriptedProvider implements ModelProvider {
  readonly requests: ModelRequest[] = [];

  constructor(private readonly turns: StreamEvent[][]) {}

  async *stream(req: ModelRequest): AsyncGenerator<StreamEvent> {
    this.requests.push({ ...req, messages: JSON.parse(JSON.stringify(req.messages)) });
    const turn = this.turns.shift();
    if (!turn) throw new Error("ScriptedProvider: no turns left");
    for (const ev of turn) yield ev;
  }
}
