import http from "node:http";
import { runAgent, type AgentOptions } from "./agent.js";

/**
 * HTTP server with two routes:
 *   GET  /health            -> { ok: true }
 *   POST /chat  {"task":..} -> Server-Sent Events stream of AgentEvent objects
 * Each SSE message is: event: <type> / data: <json>. The stream closes after a "done" event.
 */
export function createServer(agentOpts: Omit<AgentOptions, "signal">): http.Server {
  return http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method !== "POST" || req.url !== "/chat") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }

    let task: unknown;
    try {
      task = JSON.parse(await readBody(req)).task;
    } catch {
      task = undefined;
    }
    if (typeof task !== "string" || task.trim() === "") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: 'body must be JSON like {"task": "..."}' }));
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });

    // Stop the model and tools if the client disconnects mid-stream.
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      for await (const ev of runAgent(task, { ...agentOpts, signal: controller.signal })) {
        res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      res.write(`event: error\ndata: ${JSON.stringify({ type: "error", message })}\n\n`);
    }
    res.end();
  });
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      data += chunk;
      if (data.length > 1_000_000) reject(new Error("body too large"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}
