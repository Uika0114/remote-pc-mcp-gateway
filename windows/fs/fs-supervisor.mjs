import http from "node:http";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createDiagnostics } from "../../gateway/diagnostics.mjs";

export async function startFsSupervisor({ command, args, port, probeMs = 5000, retryMs = 1000, onEvent = () => {} }) {
  let backend;
  let opening;
  let restartTimer;
  let stopped = false;
  let failures = 0;
  let probeBusy = false;
  let state = "recovering";
  let reason = "starting";
  let generation = 0;
  let lastHealthy = 0;
  let restarts = 0;
  let recoveringSince = Date.now();
  const requests = new Set();
  const event = (name, detail = {}) => onEvent({ ts: new Date().toISOString(), event: name, ...detail });

  async function stopBackend(old) {
    if (!old) return;
    old.intentional = true;
    if (old.transport.pid && process.platform === "win32") {
      await new Promise((resolve) => {
        const p = spawn("taskkill.exe", ["/PID", String(old.transport.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        p.once("error", resolve);
        p.once("exit", resolve);
      });
    }
    await old.client.close().catch(() => {});
  }

  function schedule(why, immediate = false) {
    if (stopped || restartTimer || opening) return;
    state = "recovering";
    reason = why;
    recoveringSince ||= Date.now();
    const wait = immediate ? 0 : Math.min(8000, retryMs * 2 ** Math.min(failures, 3));
    event("recovery_scheduled", { reason: why, delayMs: wait });
    restartTimer = setTimeout(() => {
      restartTimer = undefined;
      void open();
    }, wait);
  }

  async function open() {
    if (stopped || opening) return opening;
    opening = (async () => {
      const old = backend;
      backend = undefined;
      await stopBackend(old);
      if (stopped) return;
      const myGeneration = ++generation;
      const client = new Client({ name: "local-fs-supervisor", version: "1.0.0" });
      const transport = new StdioClientTransport({
        command,
        args,
        stderr: "pipe",
        env: { ...process.env, REMOTE_FS_RESPONSE_LIMIT: "8388608" },
      });
      const entry = { client, transport, generation: myGeneration, intentional: false };
      backend = entry;
      transport.stderr?.on("data", (chunk) => {
        const text = String(chunk);
        for (const line of text.split("\n")) {
          try {
            const x = JSON.parse(line);
            if (x.event === "filesystem_response_rejected" || x.event === "filesystem_child_exit") {
              event(x.event, { bytes: x.bytes, limit: x.limit, code: x.code, signal: x.signal });
            }
          } catch {}
        }
      });
      client.onclose = () => {
        if (!entry.intentional && backend === entry && !stopped) {
          state = "recovering";
          reason = "filesystem child exited";
          event("backend_exit", { generation: myGeneration });
          schedule(reason, true);
        }
      };
      client.onerror = (error) => event("backend_error", { message: String(error.message).slice(0, 300) });
      try {
        await client.connect(transport, { timeout: 10000 });
        const check = await client.callTool({ name: "list_allowed_directories", arguments: {} }, undefined, { timeout: 3500 });
        if (check.isError) throw new Error("filesystem directory query failed");
        if (stopped || backend !== entry) return;
        state = "ready";
        reason = "";
        lastHealthy = Date.now();
        failures = 0;
        recoveringSince = 0;
        restarts += 1;
        event("backend_ready", { pid: transport.pid, generation: myGeneration });
      } catch (error) {
        state = "recovering";
        reason = String(error.message).slice(0, 250);
        failures += 1;
        await stopBackend(entry);
        if (backend === entry) backend = undefined;
      }
    })().finally(() => {
      opening = undefined;
      if (state !== "ready" && !stopped) schedule(reason);
    });
    return opening;
  }

  async function ready() {
    const deadline = Date.now() + 10000;
    while (!stopped && state !== "ready" && Date.now() < deadline) await delay(100);
    if (stopped || state !== "ready" || !backend) {
      throw new Error("FS_RECOVERING: filesystem backend is reconnecting; retry after recovery");
    }
    return backend.client;
  }

  const timer = setInterval(async () => {
    if (probeBusy || state !== "ready" || !backend) return;
    probeBusy = true;
    const observed = backend;
    try {
      const result = await observed.client.callTool({ name: "list_allowed_directories", arguments: {} }, undefined, { timeout: 2500 });
      if (result.isError) throw new Error("directory query failed");
      if (backend === observed) {
        failures = 0;
        lastHealthy = Date.now();
      }
    } catch {
      if (backend === observed && ++failures >= 2) {
        state = "recovering";
        schedule("two filesystem probes failed", true);
      }
    } finally {
      probeBusy = false;
    }
  }, probeMs);
  timer.unref();

  const status = () => ({
    ok: state === "ready",
    supervisor: true,
    state,
    recoveringSince,
    detail: reason || "filesystem MCP directory query succeeded",
    generation,
    restarts,
    lastHealthy,
    activeRequests: requests.size,
    memory: process.memoryUsage().rss,
  });

  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(state === "ready" ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify(status()));
      return;
    }
    if (req.url !== "/mcp" || req.method !== "POST") {
      res.writeHead(req.method === "GET" ? 405 : 404, { allow: "POST" });
      res.end();
      return;
    }
    if (requests.size >= 64) {
      res.writeHead(503);
      res.end("FS_RECOVERING: request capacity reached");
      return;
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const mcp = new Server({ name: "shared-local-filesystem", version: "1.0.0" }, { capabilities: { tools: {} } });
    requests.add(mcp);
    mcp.setRequestHandler(ListToolsRequestSchema, async () => (await ready()).listTools());
    mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
      const client = await ready();
      const started = Date.now();
      const task = randomUUID();
      try {
        const result = await client.callTool(request.params, undefined, { timeout: 120000 });
        const bytes = Buffer.byteLength(JSON.stringify(result));
        if (result.isError || Date.now() - started > 5000 || bytes > 1024 * 1024) {
          event("tool_observation", {
            task,
            tool: request.params.name,
            state: result.isError ? "error" : "ok",
            durationMs: Date.now() - started,
            bytes,
            generation,
            rss: process.memoryUsage().rss,
          });
        }
        return result;
      } catch (error) {
        event("tool_transport_error", { task, tool: request.params.name, durationMs: Date.now() - started, code: error.code, generation });
        throw error;
      }
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "FS_RECOVERING", message: String(error.message).slice(0, 200) }));
      }
    } finally {
      await mcp.close().catch(() => {});
      requests.delete(mcp);
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  void open();

  return {
    status,
    port: server.address().port,
    close: async () => {
      stopped = true;
      state = "stopped";
      clearInterval(timer);
      clearTimeout(restartTimer);
      await Promise.allSettled([...requests].map((item) => item.close()));
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      if (opening) await opening;
      await stopBackend(backend);
      backend = undefined;
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const split = process.argv.indexOf("--");
  const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
  if (split < 0 || !port) throw new Error("Expected --port <port> -- <command> [args]");
  const logIndex = process.argv.indexOf("--diagnostics");
  const diagnostics = createDiagnostics(logIndex > 0 ? process.argv[logIndex + 1] : "");
  const supervisor = await startFsSupervisor({
    command: process.argv[split + 1],
    args: process.argv.slice(split + 2),
    port,
    onEvent: (item) => diagnostics.emit({ ...item, layer: "fs" }),
  });
  console.log(`READY fs-supervisor http://127.0.0.1:${supervisor.port}`);
  let closing = false;
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, async () => {
      if (closing) return;
      closing = true;
      await supervisor.close();
      await diagnostics.close();
      process.exit(0);
    });
  }
}
