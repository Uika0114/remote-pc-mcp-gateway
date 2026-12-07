#!/usr/bin/env node
import http from "node:http";
import { probeFilesystem } from "./fs-mcp-health.mjs";

function readArg(name, fallback = "") {
  const index = process.argv.indexOf(name);
  if (index >= 0 && index + 1 < process.argv.length) return process.argv[index + 1];
  return fallback;
}

const listenHost = readArg("--listen-host", "127.0.0.1");
const listenPort = Number.parseInt(readArg("--listen-port", "0"), 10);
const upstreamHost = readArg("--upstream-host", "127.0.0.1");
const upstreamPort = Number.parseInt(readArg("--upstream-port", "0"), 10);
const token = process.env.REMOTE_LOCAL_FS_MCP_TOKEN || "";

if (!listenPort || !upstreamPort || !token) {
  console.error("Usage: fs-bearer-proxy.mjs --listen-port <port> --upstream-port <port>; REMOTE_LOCAL_FS_MCP_TOKEN is required");
  process.exit(2);
}

let healthCache = { ts: 0, ok: false, detail: "" };
let healthPending;

async function checkUpstreamHealth() {
  const healthUrl = `http://${upstreamHost}:${upstreamPort}/healthz`;
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(2000) });
    if (res.status !== 404 && res.status !== 405) {
      const body = await res.json().catch(() => ({}));
      return {
        ok: res.ok && body.ok !== false,
        detail: String(body.detail || (res.ok ? "filesystem supervisor ready" : `HTTP ${res.status}`)),
      };
    }
    await res.body?.cancel();
  } catch (error) {
    return {
      ok: false,
      detail: `filesystem supervisor unreachable: ${String(error.message).slice(0, 180)}`,
    };
  }
  return probeFilesystem(`http://${upstreamHost}:${upstreamPort}/mcp`);
}

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/healthz") {
    req.resume();
    const finishHz = ({ ok, detail }) => {
      res.writeHead(ok ? 200 : 503, { "content-type": "application/json; charset=utf-8", connection: "close" });
      res.end(JSON.stringify({ ok, upstream: `${upstreamHost}:${upstreamPort}`, detail }));
    };
    if (Date.now() - healthCache.ts < 2500) {
      res.writeHead(healthCache.ok ? 200 : 503, { "content-type": "application/json; charset=utf-8", connection: "close" });
      res.end(JSON.stringify({ ok: healthCache.ok, upstream: `${upstreamHost}:${upstreamPort}`, detail: `${healthCache.detail} (cached)` }));
      return;
    }
    healthPending ||= checkUpstreamHealth()
      .then((result) => (healthCache = { ts: Date.now(), ...result }))
      .finally(() => { healthPending = undefined; });
    void healthPending.then(finishHz);
    return;
  }

  if (req.headers.authorization !== `Bearer ${token}`) {
    res.writeHead(401, { "content-type": "application/json; charset=utf-8", connection: "close" });
    res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
    req.resume();
    return;
  }

  const headers = { ...req.headers };
  headers.host = `${upstreamHost}:${upstreamPort}`;

  const upstreamReq = http.request(
    { host: upstreamHost, port: upstreamPort, method: req.method, path: req.url, headers },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.statusMessage || "", upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );

  upstreamReq.on("error", (error) => {
    if (!res.headersSent) res.writeHead(502, { "content-type": "application/json; charset=utf-8", connection: "close" });
    res.end(JSON.stringify({ ok: false, error: `upstream unavailable: ${error.message}` }));
  });

  req.pipe(upstreamReq);
});

server.on("clientError", (_error, socket) => {
  try { socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"); } catch {}
});

server.listen(listenPort, listenHost, () => {
  console.log(`READY fs-bearer-proxy http://${listenHost}:${listenPort} -> http://${upstreamHost}:${upstreamPort}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.closeAllConnections?.();
    server.close(() => process.exit(0));
  });
}
