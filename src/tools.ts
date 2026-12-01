import type { ToolDefinition, ToolResultBlock, ToolUseBlock } from "./types.js";

export interface Tool {
  definition: ToolDefinition;
  /** Receives an AbortSignal that fires when the call times out. Returns the text result. */
  run(input: unknown, signal: AbortSignal): Promise<string>;
}

export class ToolRegistry {
  private readonly tools: Map<string, Tool>;

  constructor(tools: Tool[]) {
    this.tools = new Map(tools.map((t) => [t.definition.name, t]));
  }

  definitions(): ToolDefinition[] {
    return [...this.tools.values()].map((t) => t.definition);
  }

  /** Runs every call in parallel. Failures become is_error results, so one bad tool never fails the batch. */
  runAll(calls: ToolUseBlock[], timeoutMs: number): Promise<ToolResultBlock[]> {
    return Promise.all(calls.map((call) => this.runOne(call, timeoutMs)));
  }

  private async runOne(call: ToolUseBlock, timeoutMs: number): Promise<ToolResultBlock> {
    const tool = this.tools.get(call.name);
    if (!tool) {
      return { type: "tool_result", tool_use_id: call.id, content: `Unknown tool: ${call.name}`, is_error: true };
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const content = await Promise.race([
        tool.run(call.input, controller.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            // Reject before aborting, so the timeout error wins the race over the tool's own abort error.
            reject(new Error(`timed out after ${timeoutMs}ms`));
            controller.abort();
          }, timeoutMs);
        }),
      ]);
      return { type: "tool_result", tool_use_id: call.id, content };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        type: "tool_result",
        tool_use_id: call.id,
        content: `Tool ${call.name} failed: ${reason}`,
        is_error: true,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
