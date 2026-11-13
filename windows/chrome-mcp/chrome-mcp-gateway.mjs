#!/usr/bin/env node
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { createDiagnostics } from "../../gateway/diagnostics.mjs";

const abortError = () =>
  Object.assign(new Error("Request cancelled; an already submitted action is not replayed."), { code: -32800 });

export class ChromeBackend {
  child = null;
  connecting = null;
  stopping = null;
  pending = new Map();
  nextId = 0;
  generation = 0;
  info = null;
  toolSchemas = new Map();
  lastError = null;
  closed = false;

  constructor(command, args, options = {}) {
    this.command = command;
    this.args = args;
    this.options = options;
    this.timeoutMs = options.timeoutMs ?? 120000;
    this.onnotification = () => {};
  }

  async ready() {
    if (this.closed) throw new Error("Gateway is closed");
    if (this.stopping) await this.stopping;
    if (this.info && this.child?.exitCode === null && !this.child.killed) return this.info;
    if (this.connecting) return this.connecting;
    const work = (async () => {
      const child = spawn(this.command, this.args, {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: this.options.env ?? process.env,
      });
      this.child = child;
      this.generation += 1;
      const reader = createInterface({ input: child.stdout });
      const fail = (error) => {
        reader.close();
        if (child.exitCode === null && !child.killed) child.kill();
        if (this.child === child) {
          this.child = null;
          this.info = null;
          this.lastError = String(error.message);
        }
        for (const item of this.pending.values()) if (item.child === child) item.finish(error);
      };
      child.once("error", fail);
      child.once("exit", (code, signal) => fail(new Error(`Chrome MCP backend exited (${code ?? signal}); submitted actions were not replayed.`)));
      child.once("exit", (code, signal) => this.options.event?.({ layer: "chrome", event: "backend_exit", pid: child.pid, generation: this.generation, code, signal }));
      child.stdin.on("error", fail);
      child.stderr.on("data", (chunk) => this.options.stderr?.(chunk));
      reader.on("line", (line) => {
        let message;
        try { message = JSON.parse(line); } catch { return; }
        if (message.method && message.id !== undefined) {
          this.write(child, {
            jsonrpc: "2.0",
            id: message.id,
            ...(message.method === "ping" ? { result: {} } : { error: { code: -32601, message: "Client capability unavailable" } }),
          });
        } else if (message.id !== undefined) {
          const entry = this.pending.get(message.id);
          if (Buffer.byteLength(line) > 8 * 1024 * 1024 && entry?.child === child) {
            entry.finish(new Error("RESPONSE_TOO_LARGE: Chrome result exceeds 8 MiB; use a smaller capture or fewer results"));
            return;
          }
          if (entry?.child === child) {
            entry.finish(message.error ? Object.assign(new Error(message.error.message), { code: message.error.code }) : null, message.result);
          }
        } else if (message.method === "notifications/progress") {
          this.pending.get(message.params?.progressToken)?.onprogress?.(message.params);
        } else if (message.method) {
          this.onnotification(message);
        }
      });
      let info;
      try {
        info = await this.rpc(
          child,
          "initialize",
          { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "chrome-mcp-gateway", version: "1.0.0" } },
          { timeoutMs: 15000 },
        );
      } catch (error) {
        fail(error);
        throw error;
      }
      this.write(child, { jsonrpc: "2.0", method: "notifications/initialized" });
      if (this.child !== child) throw new Error("Backend disconnected during initialization");
      this.info = info;
      this.lastError = null;
      return info;
    })();
    this.connecting = work;
    try { return await work; } finally { if (this.connecting === work) this.connecting = null; }
  }

  write(child, message) {
    if (child.exitCode !== null || child.killed || child.stdin.destroyed) throw new Error("Backend transport disconnected");
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  rpc(child, method, params, { signal, timeoutMs = this.timeoutMs, onprogress } = {}) {
    if (signal?.aborted) return Promise.reject(abortError());
    if (this.pending.size >= 64) return Promise.reject(new Error("Chrome backend queue is full"));
    return new Promise((resolveResult, rejectResult) => {
      const id = ++this.nextId;
      const startedAt = Date.now();
      let finished = false;
      const onAbort = () => {
        try { this.write(child, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "Caller ended request" } }); } catch {}
        finish(abortError());
      };
      const timer = setTimeout(() => {
        try { this.write(child, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "Request deadline" } }); } catch {}
        finish(Object.assign(new Error(`Backend request ${method} exceeded its deadline; no automatic replay.`), { code: -32002 }));
      }, timeoutMs);
      const finish = (error, result) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
        if (error || result?.isError || Date.now() - startedAt > 5000) {
          this.options.event?.({
            layer: "chrome",
            event: "request_observation",
            task: String(id),
            tool: params?.name || method,
            state: error || result?.isError ? "error" : "ok",
            code: error?.code,
            durationMs: Date.now() - startedAt,
            generation: this.generation,
            pending: this.pending.size,
            rss: process.memoryUsage().rss,
          });
        }
        if (error) rejectResult(error);
        else resolveResult(result);
      };
      let callParams = params;
      const progressToken = callParams?._meta?.progressToken;
      if (progressToken !== undefined) callParams = { ...callParams, _meta: { ...callParams._meta, progressToken: id } };
      this.pending.set(id, {
        child,
        method,
        startedAt: Date.now(),
        finish,
        onprogress: progressToken === undefined ? null : (progress) => onprogress?.({ ...progress, progressToken }),
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      try { this.write(child, { jsonrpc: "2.0", id, method, params: callParams }); } catch (error) { finish(error); }
    });
  }

  async request(method, params, options) {
    await this.ready();
    const result = await this.rpc(this.child, method, params, options);
    if (method === "tools/list") this.toolSchemas = new Map((result.tools ?? []).map((tool) => [tool.name, tool.inputSchema]));
    return result;
  }

  async restart() {
    if (this.stopping) return this.stopping;
    const child = this.child;
    const work = (async () => {
      this.info = null;
      if (!child) return;
      await new Promise((done, reject) => {
        let timer;
        const hardDeadline = setTimeout(() => {
          clearTimeout(timer);
          child.removeListener("exit", finish);
          reject(new Error("Chrome backend stop deadline exceeded"));
        }, 5000);
        const finish = () => {
          clearTimeout(timer);
          clearTimeout(hardDeadline);
          child.removeListener("exit", finish);
          done();
        };
        child.once("exit", finish);
        timer = setTimeout(() => child.kill(), 1500);
        if (child.exitCode !== null) finish();
        else child.stdin.end();
      });
    })();
    this.stopping = work;
    try { await work; } finally { if (this.stopping === work) this.stopping = null; }
  }

  async close() {
    this.closed = true;
    await this.restart();
  }

  status() {
    return {
      pid: this.child?.pid ?? null,
      connected: Boolean(this.info && this.child),
      generation: this.generation,
      reconnecting: Boolean(this.connecting),
      pendingRequests: this.pending.size,
      lastError: this.lastError,
    };
  }
}

export async function startGateway({ host = "127.0.0.1", port = 27619, backend, idleMs = 1800000 }) {
  const sessions = new Map();
  let operationStatus = null;
  let operationStatusAt = 0;
  let statusPromise;
  const readOperations = async () => {
    if (!backend.info || !backend.child) { operationStatus = null; return; }
    if (Date.now() - operationStatusAt < 1000) return;
    statusPromise ??= backend
      .rpc(backend.child, "chrome/status", {}, { timeoutMs: 1000 })
      .then((value) => { operationStatus = value; })
      .catch((error) => { operationStatus = { error: error.message }; })
      .finally(() => { operationStatusAt = Date.now(); statusPromise = null; });
    return statusPromise;
  };

  let recoveredSessions = 0;
  let lastActivityAt = Date.now();
  const getSession = (id) => {
    let session = sessions.get(id);
    if (!session) {
      session = { id, lastUsed: Date.now(), selectedPage: null, streams: new Set(), jobs: new Map() };
      sessions.set(id, session);
      recoveredSessions += 1;
    }
    session.lastUsed = Date.now();
    return session;
  };
  const releaseSession = (session) => {
    for (const controller of session.jobs.values()) controller.abort();
    for (const response of session.streams) response.end();
    session.streams.clear();
    sessions.delete(session.id);
  };
  const json = (res, code, data, headers = {}) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(JSON.stringify(data));
  };
  const sendEvent = (res, message) => {
    if (!res.destroyed && !res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`)) res.destroy();
  };
  backend.onnotification = (message) => {
    for (const session of sessions.values()) for (const res of session.streams) sendEvent(res, message);
  };
  const status = () => ({
    ok: true,
    kind: "chrome-mcp-gateway",
    version: 1,
    ...backend.status(),
    sessions: sessions.size,
    streams: [...sessions.values()].reduce((n, s) => n + s.streams.size, 0),
    jobs: [...sessions.values()].reduce((n, s) => n + s.jobs.size, 0),
    recoveredSessions,
    operations: operationStatus,
    lastActivityAt: new Date(lastActivityAt).toISOString(),
    idleMs: Date.now() - lastActivityAt,
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${host}:${port}`);
    if (req.method === "GET" && url.pathname === "/gateway/status") { await readOperations(); return json(res, 200, status()); }
    if (req.method === "POST" && url.pathname === "/gateway/restart") {
      operationStatusAt = 0;
      await readOperations();
      if (backend.pending.size) return json(res, 409, { ok: false, reason: "Requests are still running; retry after they finish." });
      if (operationStatus?.active?.length || operationStatus?.queued?.length) {
        return json(res, 409, { ok: false, reason: "Browser operations are still finishing cancellation." });
      }
      try { await backend.restart(); await backend.ready(); return json(res, 200, status()); }
      catch (error) { return json(res, 503, { ok: false, error: error.message }); }
    }
    if (url.pathname !== "/mcp") return json(res, 404, { error: "Not found" });
    const rawId = req.headers["mcp-session-id"];
    const sid = typeof rawId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(rawId) ? rawId : null;
    if (req.method === "DELETE") {
      const session = sessions.get(sid);
      if (session) releaseSession(session);
      res.writeHead(204).end();
      return;
    }
    if (req.method === "GET") {
      if (!sid) return json(res, 400, { error: "Session header required" });
      const session = getSession(sid);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write(": connected\n\n");
      session.streams.add(res);
      res.once("close", () => { session.streams.delete(res); session.lastUsed = Date.now(); });
      return;
    }
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    let body;
    let session;
    let controller;
    let activity = false;
    const onClose = () => { if (!res.writableEnded) controller?.abort(); };
    try {
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      body = JSON.parse(Buffer.concat(parts).toString("utf8"));
      if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
        throw Object.assign(new Error("Invalid JSON-RPC request"), { code: -32600 });
      }
      activity = req.headers["x-chrome-mcp-probe"] !== "1" && body.method !== "ping";
      if (activity) lastActivityAt = Date.now();
      if (body.method === "initialize") {
        const info = await backend.ready();
        if (res.destroyed) return;
        const id = randomUUID();
        const initialized = getSession(id);
        recoveredSessions -= 1;
        return json(
          res,
          200,
          {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              ...info,
              protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(body.params?.protocolVersion)
                ? body.params.protocolVersion
                : "2025-06-18",
            },
          },
          { "mcp-session-id": initialized.id },
        );
      }
      if (!sid) throw Object.assign(new Error("Initialize a session first"), { code: -32001 });
      session = getSession(sid);
      if (body.id === undefined) {
        if (body.method === "notifications/cancelled") session.jobs.get(body.params?.requestId)?.abort();
        res.writeHead(202).end();
        return;
      }
      if (session.jobs.has(body.id)) throw Object.assign(new Error("Duplicate active request ID"), { code: -32600 });
      controller = new AbortController();
      session.jobs.set(body.id, controller);
      res.once("close", onClose);
      let params = body.params ?? {};
      if (body.method === "tools/call") {
        params = { ...params, arguments: { ...params.arguments } };
        const schema = backend.toolSchemas.get(params.name);
        if (schema?.properties?.pageId && params.arguments.pageId === undefined) {
          if (session.selectedPage !== null && session.selectedPage > 999999) session.selectedPage = null;
          if (session.selectedPage === null) {
            throw new Error("Specify your pageId; no page is selected in this session. Use list_pages to identify your page.");
          }
          params.arguments.pageId = session.selectedPage;
        }
      }
      const result = body.method === "ping"
        ? {}
        : await backend.request(body.method, params, {
            signal: controller.signal,
            onprogress: (progress) => {
              for (const stream of session.streams) sendEvent(stream, { jsonrpc: "2.0", method: "notifications/progress", params: progress });
            },
          });
      if (body.method === "tools/call" && !result.isError) {
        if (params.name === "select_page") session.selectedPage = params.arguments.pageId;
        if (params.name === "new_page") {
          const text = (result.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
          const opened = /Opened page (\d+):/.exec(text);
          if (opened) session.selectedPage = Number(opened[1]);
        }
        if (params.name === "close_page" && session.selectedPage === params.arguments.pageId) session.selectedPage = null;
      }
      json(res, 200, { jsonrpc: "2.0", id: body.id, result });
    } catch (error) {
      json(res, 200, { jsonrpc: "2.0", id: body?.id ?? null, error: { code: error.code ?? -32603, message: error.message } });
    } finally {
      res.removeListener("close", onClose);
      if (controller && session?.jobs.get(body?.id) === controller) session.jobs.delete(body.id);
      if (session) session.lastUsed = Date.now();
      if (activity) lastActivityAt = Date.now();
    }
  });

  server.requestTimeout = 120000;
  const sweep = setInterval(() => {
    for (const session of sessions.values()) {
      for (const response of session.streams) if (!response.destroyed && !response.write(": heartbeat\n\n")) response.destroy();
      if (!session.streams.size && !session.jobs.size && Date.now() - session.lastUsed > idleMs) releaseSession(session);
    }
  }, Math.min(15000, idleMs));
  sweep.unref();

  await new Promise((yes, no) => { server.once("error", no); server.listen(port, host, yes); });
  return {
    server,
    sessions,
    status,
    async close() {
      clearInterval(sweep);
      backend.onnotification = () => {};
      for (const session of sessions.values()) releaseSession(session);
      await backend.close();
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const value = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
  const split = argv.indexOf("--");
  if (split < 0) throw new Error("Expected -- <backend command> [args]");
  const diagnostics = createDiagnostics(value("--diagnostics", ""));
  const backend = new ChromeBackend(argv[split + 1], argv.slice(split + 2), {
    stderr: (chunk) => process.stderr.write(chunk),
    event: diagnostics.emit,
  });
  const gateway = await startGateway({ host: value("--host", "127.0.0.1"), port: Number(value("--port", 27619)), backend });
  await backend.ready().catch((error) => console.error(`[chrome-mcp-gateway] backend will reconnect on demand: ${error.message}`));
  console.log(`READY chrome-mcp-gateway http://127.0.0.1:${gateway.server.address().port}`);
  const shutdown = async () => { await gateway.close(); await diagnostics.close(); process.exit(0); };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
