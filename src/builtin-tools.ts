import type { Tool } from "./tools.js";

// Small demo tools. sleep_ms is used to show parallel execution and timeouts.

export const getCurrentTime: Tool = {
  definition: {
    name: "get_current_time",
    description: "Returns the current time in UTC as an ISO 8601 string.",
    input_schema: { type: "object", properties: {} },
  },
  async run() {
    return new Date().toISOString();
  },
};

export const addNumbers: Tool = {
  definition: {
    name: "add_numbers",
    description: "Adds two numbers and returns the sum.",
    input_schema: {
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
      required: ["a", "b"],
    },
  },
  async run(input) {
    const { a, b } = input as { a: number; b: number };
    return String(a + b);
  },
};

export const sleepMs: Tool = {
  definition: {
    name: "sleep_ms",
    description: "Waits for the given number of milliseconds, then returns a confirmation.",
    input_schema: {
      type: "object",
      properties: { ms: { type: "number" } },
      required: ["ms"],
    },
  },
  run(input, signal) {
    const { ms } = input as { ms: number };
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => resolve(`slept ${ms}ms`), ms);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      });
    });
  },
};

export const builtinTools: Tool[] = [getCurrentTime, addNumbers, sleepMs];
