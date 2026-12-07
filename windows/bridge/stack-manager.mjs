#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { startCloudflareTunnel } from "./cloudflare-tunnel.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");

function arg(name, fallback = "") {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

function writeAtomicJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  for (let i = 0; i < 5; i += 1) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch {}
  }
  try { fs.copyFileSync(tmp, filePath); fs.unlinkSync(tmp); } catch {}
}

function testTcp(port, host = "127.0.0.1", timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
  });
}

async function waitHttpOk(url, headers = {}, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(2000) });
      if (res.ok) return true;
    } catch {}
    await delay(250);
  }
  return false;
}

export function readNewJsonlEntries(filePath, cursor) {
  if (!fs.existsSync(filePath)) return [];
  let stat;
  try { stat = fs.statSync(filePath); } catch { return []; }
  if (stat.size < cursor.offset) cursor.offset = 0;
  if (stat.size === cursor.offset) return [];
  const length = Math.min(stat.size - cursor.offset, 256 * 1024);
  const buf = Buffer.alloc(length);
  let bytesRead = 0;
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    bytesRead = fs.readSync(fd, buf, 0, length, cursor.offset);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  const chunk = buf.subarray(0, bytesRead);
  const lastNewline = chunk.lastIndexOf(10);
  if (lastNewline < 0) return [];
  cursor.offset += lastNewline + 1;
  return chunk
    .subarray(0, lastNewline)
    .toString("utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    })
    .filter(Boolean);
}

export function dispatchExternalNotificationHook(hookTarget, eventPayload, pwsh = "pwsh.exe") {
  const target = String(hookTarget || "").trim();
  if (!target) return Promise.resolve(false);
  const body = JSON.stringify(eventPayload);
  if (/^https?:\/\//i.test(target)) {
    return fetch(target, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body,
      signal: AbortSignal.timeout(8000),
    })
      .then((r) => r.ok)
      .catch(() => false);
  }
  return new Promise((resolve) => {
    const child = spawn(pwsh, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", target], {
      windowsHide: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolve(false);
    }, 8000);
    child.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(body);
  });
}

export function ensureInitializedConfig(configPath) {
  const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
  let dirty = false;
  const ensureHex = (val, bytes = 32) => {
    if (!val || val === "GENERATE_ON_FIRST_RUN") {
      dirty = true;
      return randomBytes(bytes).toString("hex");
    }
    return val;
  };
  const ensureKey = (val) => {
    if (!val || val === "GENERATE_ON_FIRST_RUN") {
      dirty = true;
      return randomBytes(24).toString("base64url");
    }
    return val;
  };

  raw.gateway ||= {};
  raw.gateway.secret = ensureHex(raw.gateway.secret, 24);
  raw.gateway.oauthSigningKey = ensureHex(raw.gateway.oauthSigningKey, 32);
  raw.gateway.approvalKey = ensureKey(raw.gateway.approvalKey);

  if (!raw.guardsAndHooks || typeof raw.guardsAndHooks !== "object") {
    raw.guardsAndHooks = {};
    dirty = true;
  }
  const ghDefaults = {
    enableDeleteGuard: true,
    enableTrayNotifications: false,
    notifyOnDeleteBlocked: true,
    notifyOnOAuthAuthorized: true,
    notifyOnServiceError: true,
    notifyOnTaskIdleComplete: false,
    idleCompleteSeconds: 25,
    notificationHookCommand: "",
    visionBackend: "auto",
    geminiApiKey: "",
    openaiApiKey: "",
  };
  for (const [k, defVal] of Object.entries(ghDefaults)) {
    if (raw.guardsAndHooks[k] === undefined) {
      raw.guardsAndHooks[k] = defVal;
      dirty = true;
    }
  }

  raw.tokens ||= {};
  raw.tokens.fsToken = ensureHex(raw.tokens.fsToken, 32);
  raw.tokens.workbenchToken = ensureHex(raw.tokens.workbenchToken, 32);

  if (!Array.isArray(raw.allowedRoots) || !raw.allowedRoots.length) {
    raw.allowedRoots = [REPO_ROOT];
    dirty = true;
  }

  if (dirty) writeAtomicJson(configPath, raw);
  return raw;
}

export function buildGatewayEnv(cfg, resolvedState, logsDir, publicOrigin) {
  const gh = cfg.guardsAndHooks || {};
  const visionBackend = String(gh.visionBackend || "auto");
  const cliVision = ["cli-auto", "codex-cli", "gemini-cli"].includes(visionBackend) ? "1" : "0";
  return {
    MCP_GATEWAY_HOST: "127.0.0.1",
    MCP_GATEWAY_PORT: String(cfg.gateway.localPort),
    MCP_GATEWAY_SECRET: cfg.gateway.secret,
    MCP_GATEWAY_MCP_PATH: `/${cfg.gateway.secret}/mcp`,
    MCP_GATEWAY_MODE: cfg.gateway.mode || "readwrite",
    MCP_GATEWAY_ENABLE_COMMANDS: cfg.gateway.enableCommands ? "1" : "0",
    MCP_GATEWAY_ENABLE_CHROME: cfg.gateway.enableChrome ? "1" : "0",
    MCP_GATEWAY_ENABLE_CONTEXT_TOOLS: cfg.gateway.enableContextTools ? "1" : "0",
    MCP_GATEWAY_VISION_BACKEND: visionBackend,
    MCP_GATEWAY_ENABLE_CLI_VISION: cliVision,
    MCP_GATEWAY_GEMINI_API_KEY: String(gh.geminiApiKey || ""),
    MCP_GATEWAY_OPENAI_API_KEY: String(gh.openaiApiKey || ""),
    MCP_GATEWAY_OAUTH_ENABLED: "1",
    MCP_GATEWAY_OAUTH_ISSUER: publicOrigin,
    MCP_GATEWAY_OAUTH_SIGNING_KEY: cfg.gateway.oauthSigningKey,
    MCP_GATEWAY_OAUTH_APPROVAL_KEY: cfg.gateway.approvalKey,
    MCP_GATEWAY_OAUTH_CLIENT_STORE: path.join(resolvedState, "oauth-clients.json"),
    MCP_GATEWAY_TASK_DIR: path.join(resolvedState, "gateway-tasks"),
    MCP_GATEWAY_AUDIT_LOG: path.join(logsDir, "gateway-audit.jsonl"),
    MCP_GATEWAY_INSTANCE_LABEL: cfg.instanceLabel || "Windows-PC",
    MCP_GATEWAY_WORKSPACE_ROOT: cfg.allowedRoots[0],
    LOCAL_FS_MCP_URL: `http://127.0.0.1:${cfg.localPorts.fsBearer}/mcp`,
    LOCAL_FS_MCP_TOKEN: cfg.tokens.fsToken,
    LOCAL_CHROME_MCP_URL: `http://127.0.0.1:${cfg.localPorts.chromeMcp}/mcp`,
    AI_WORKBENCH_URL: `http://127.0.0.1:${cfg.localPorts.workbench}/mcp`,
    AI_WORKBENCH_TOKEN: cfg.tokens.workbenchToken,
  };
}

export async function startLocalStack({ configPath, stateDir, sandbox = false, cloudflaredExe = "" }) {
  const resolvedConfig = path.resolve(configPath);
  const resolvedState = path.resolve(stateDir);
  fs.mkdirSync(resolvedState, { recursive: true });
  const logsDir = path.join(resolvedState, "logs");
  fs.mkdirSync(logsDir, { recursive: true });

  const cfg = ensureInitializedConfig(resolvedConfig);
  const gh = cfg.guardsAndHooks || {};
  const statusFile = path.join(resolvedState, "runtime-status.json");
  const controlFile = path.join(resolvedState, "control-cmd.json");
  const rootsFile = path.join(resolvedState, "allowed-roots.json");
  writeAtomicJson(rootsFile, cfg.allowedRoots);

  const ownedChildren = new Set();
  let tunnelHandle = null;
  let stopping = false;

  const runtime = {
    pid: process.pid,
    sandbox,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    mode: cfg.connectionMode || "cloudflare-quick",
    phase: "starting",
    publicOrigin: "",
    mcpUrl: "",
    approvalKey: cfg.gateway.approvalKey,
    deleteGuardEnabled: gh.enableDeleteGuard !== false,
    trayNotificationsEnabled: Boolean(gh.enableTrayNotifications),
    visionBackend: String(gh.visionBackend || "auto"),
    services: {
      fsMcp: { ok: false, port: cfg.localPorts.fsBearer, pid: null },
      workbench: { ok: false, port: cfg.localPorts.workbench, pid: null },
      chromeMcp: { ok: false, port: cfg.localPorts.chromeMcp, pid: null },
      gateway: { ok: false, port: cfg.gateway.localPort, pid: null },
      tunnel: { ok: false, detail: "starting", pid: null },
    },
    recentEvents: [],
    lastError: "",
  };

  const emitNotificationEvent = (kind, level, title, message) => {
    const item = {
      id: randomUUID(),
      ts: new Date().toISOString(),
      kind,
      level,
      title,
      message,
    };
    runtime.recentEvents.push(item);
    if (runtime.recentEvents.length > 25) {
      runtime.recentEvents.splice(0, runtime.recentEvents.length - 25);
    }
    if (gh.notificationHookCommand) {
      void dispatchExternalNotificationHook(gh.notificationHookCommand, item);
    }
  };

  let lastStatusSignature = "";
  const statusSignature = () =>
    JSON.stringify({
      phase: runtime.phase,
      publicOrigin: runtime.publicOrigin,
      mcpUrl: runtime.mcpUrl,
      lastError: runtime.lastError,
      services: runtime.services,
      recentEvents: runtime.recentEvents,
    });

  const flushStatus = (force = false) => {
    const nextSig = statusSignature();
    if (!force && nextSig === lastStatusSignature) return;
    lastStatusSignature = nextSig;
    runtime.updatedAt = new Date().toISOString();
    writeAtomicJson(statusFile, runtime);
  };
  flushStatus(true);

  function spawnOwned(label, command, args, envExtra = {}) {
    const outStream = fs.openSync(path.join(logsDir, `${label}.out.log`), "a");
    const errStream = fs.openSync(path.join(logsDir, `${label}.err.log`), "a");
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ["ignore", outStream, errStream],
      env: {
        ...process.env,
        NO_PROXY: "127.0.0.1,localhost",
        no_proxy: "127.0.0.1,localhost",
        ...envExtra,
      },
    });
    ownedChildren.add(child);
    child.once("exit", () => {
      ownedChildren.delete(child);
      try { fs.closeSync(outStream); } catch {}
      try { fs.closeSync(errStream); } catch {}
    });
    return child;
  }

  async function killOwnedProcess(child) {
    if (!child || child.exitCode !== null) return;
    if (process.platform === "win32" && child.pid) {
      await new Promise((resolve) => {
        const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        killer.once("error", resolve);
        killer.once("exit", resolve);
      });
    } else {
      try { child.kill("SIGTERM"); } catch {}
    }
  }

  async function stopAll() {
    if (stopping) return;
    stopping = true;
    runtime.phase = "stopping";
    flushStatus();
    if (tunnelHandle) {
      await tunnelHandle.close().catch(() => {});
      tunnelHandle = null;
    }
    await Promise.allSettled([...ownedChildren].map((c) => killOwnedProcess(c)));
    runtime.phase = "stopped";
    for (const svc of Object.values(runtime.services)) svc.ok = false;
    flushStatus();
  }

  const wbStateRoot = path.join(resolvedState, "workbench");
  const wbEventsFile = path.join(wbStateRoot, "events.jsonl");
  const gwAuditFile = path.join(logsDir, "gateway-audit.jsonl");
  const wbCursor = { offset: fs.existsSync(wbEventsFile) ? fs.statSync(wbEventsFile).size : 0 };
  const gwCursor = { offset: fs.existsSync(gwAuditFile) ? fs.statSync(gwAuditFile).size : 0 };
  let lastToolCallAt = 0;
  let idlePending = false;

  try {
    // 1. Start Local Filesystem MCP Supervisor + Bearer Proxy
    const fsWrapper = path.join(REPO_ROOT, "windows", "fs", "fs-roots-wrapper.mjs");
    const fsSupervisor = path.join(REPO_ROOT, "windows", "fs", "fs-supervisor.mjs");
    const fsBearer = path.join(REPO_ROOT, "windows", "fs", "fs-bearer-proxy.mjs");

    const fsSupProc = spawnOwned(
      "fs-supervisor",
      process.execPath,
      [
        fsSupervisor,
        "--port",
        String(cfg.localPorts.fsInternal),
        "--diagnostics",
        path.join(logsDir, "fs-diag.jsonl"),
        "--",
        process.execPath,
        fsWrapper,
        "--roots-file",
        rootsFile,
      ],
      { MCP_ENABLE_CONTEXT_TOOLS: cfg.gateway.enableContextTools ? "1" : "0" },
    );
    spawnOwned(
      "fs-bearer",
      process.execPath,
      [
        fsBearer,
        "--listen-port",
        String(cfg.localPorts.fsBearer),
        "--upstream-port",
        String(cfg.localPorts.fsInternal),
      ],
      { REMOTE_LOCAL_FS_MCP_TOKEN: cfg.tokens.fsToken },
    );
    runtime.services.fsMcp.pid = fsSupProc.pid;

    // 2. Start AI Workbench (with Delete Guard enabled by default unless disabled in config)
    const wbHelper = path.join(REPO_ROOT, "windows", "ai-workbench", "bin", "WorkbenchJob.exe");
    const wbServer = path.join(REPO_ROOT, "windows", "ai-workbench", "server.mjs");
    const wbArgs = [
      wbServer,
      "--root",
      wbStateRoot,
      "--port",
      String(cfg.localPorts.workbench),
      "--token",
      cfg.tokens.workbenchToken,
      "--helper",
      wbHelper,
    ];
    if (gh.enableDeleteGuard === false) wbArgs.push("--disable-delete-guard");
    if (cfg.gateway.enableCommands) {
      const wbProc = spawnOwned("ai-workbench", process.execPath, wbArgs, {
        AI_WORKBENCH_ENABLE_DELETE_GUARD: gh.enableDeleteGuard === false ? "0" : "1",
        ...(cfg.workbenchPwsh ? { AI_WORKBENCH_PWSH: cfg.workbenchPwsh, DOTNET_ROOT: path.join(REPO_ROOT, "tools/dotnet") } : {}),
      });
      runtime.services.workbench.pid = wbProc.pid;
    }

    // 3. Start or Reuse Chrome MCP Gateway
    if (cfg.gateway.enableChrome) {
      if (cfg.localPorts.reuseExistingChromeMcp && (await testTcp(cfg.localPorts.chromeMcp))) {
        runtime.services.chromeMcp.ok = true;
      } else {
        const chromeGw = path.join(REPO_ROOT, "windows", "chrome-mcp", "chrome-mcp-gateway.mjs");
        const devtoolsEntry = path.join(REPO_ROOT, "windows", "node_modules", "chrome-devtools-mcp", "build", "src", "bin", "chrome-devtools-mcp.js");
        const chromeProc = spawnOwned("chrome-mcp-gateway", process.execPath, [
          chromeGw,
          "--port",
          String(cfg.localPorts.chromeMcp),
          "--diagnostics",
          path.join(logsDir, "chrome-diag.jsonl"),
          "--",
          process.execPath,
          devtoolsEntry,
          ...(cfg.localPorts.chromeAutoConnect ? ["--autoConnect", "--no-usage-statistics"] : [`--browserUrl=http://127.0.0.1:${cfg.localPorts.chromeCdp}`]),
          "--experimental-page-id-routing",
        ]);
        runtime.services.chromeMcp.pid = chromeProc.pid;
      }
    }

    const [fsOk, wbOk] = await Promise.all([
      waitHttpOk(`http://127.0.0.1:${cfg.localPorts.fsBearer}/healthz`, {}, 20000),
      cfg.gateway.enableCommands ? waitHttpOk(`http://127.0.0.1:${cfg.localPorts.workbench}/health`, { Authorization: `Bearer ${cfg.tokens.workbenchToken}` }, 15000) : Promise.resolve(true),
    ]);
    runtime.services.fsMcp.ok = fsOk;
    runtime.services.workbench.ok = wbOk;
    if (cfg.gateway.enableChrome && !runtime.services.chromeMcp.ok) {
      runtime.services.chromeMcp.ok = await waitHttpOk(`http://127.0.0.1:${cfg.localPorts.chromeMcp}/gateway/status`, {}, 15000);
    }
    flushStatus();

    if (!fsOk || !wbOk) {
      throw new Error(`Local upstream failed health check (fs=${fsOk}, workbench=${wbOk})`);
    }

    // 4. Start Public Ingress + Gateway according to connectionMode
    const CF_MODE_BY_CONNECTION_MODE = { "cloudflare-quick": "quick", "cloudflare-named": "named", "cloudflare-named-local": "named-local" };
    const cfMode = CF_MODE_BY_CONNECTION_MODE[cfg.connectionMode];
    if (cfMode) {
      tunnelHandle = await startCloudflareTunnel({
        mode: cfMode,
        targetUrl: `http://127.0.0.1:${cfg.gateway.localPort}`,
        namedTunnelToken: cfg.cloudflare?.namedTunnelToken || "",
        publicHostname: cfg.cloudflare?.publicHostname || "",
        configFile: cfg.cloudflare?.configFile || "",
        cloudflaredExe,
      });
      runtime.publicOrigin = tunnelHandle.publicOrigin;
      runtime.services.tunnel = { ok: true, detail: `${cfMode} (${tunnelHandle.publicOrigin})`, pid: tunnelHandle.pid };

      const gwEntry = path.join(REPO_ROOT, "gateway", "server.mjs");
      const gwProc = spawnOwned("mcp-gateway", process.execPath, [gwEntry], buildGatewayEnv(cfg, resolvedState, logsDir, runtime.publicOrigin));
      runtime.services.gateway.pid = gwProc.pid;
      const gwOk = await waitHttpOk(`http://127.0.0.1:${cfg.gateway.localPort}/healthz`, {}, 15000);
      runtime.services.gateway.ok = gwOk;
      if (!gwOk) throw new Error("Local MCP Gateway failed health check");
      runtime.mcpUrl = `${runtime.publicOrigin}/${cfg.gateway.secret}/mcp`;
      runtime.phase = "running";
      flushStatus();
    } else if (cfg.connectionMode === "local-only") {
      runtime.publicOrigin = `http://127.0.0.1:${cfg.gateway.localPort}`;
      const gwEntry = path.join(REPO_ROOT, "gateway", "server.mjs");
      const gwProc = spawnOwned("mcp-gateway", process.execPath, [gwEntry], buildGatewayEnv(cfg, resolvedState, logsDir, runtime.publicOrigin));
      runtime.services.gateway.pid = gwProc.pid;
      runtime.services.gateway.ok = await waitHttpOk(`http://127.0.0.1:${cfg.gateway.localPort}/healthz`, {}, 15000);
      runtime.services.tunnel = { ok: true, detail: "local-loopback", pid: null };
      runtime.mcpUrl = `${runtime.publicOrigin}/${cfg.gateway.secret}/mcp`;
      runtime.phase = "running";
      flushStatus();
    } else if (cfg.connectionMode === "vps-ssh") {
      const vps = cfg.vps || {};
      if (!vps.host || !vps.sshKeyPath) throw new Error("VPS host and sshKeyPath are required in vps-ssh mode");
      const pwshRunner = path.join(REPO_ROOT, "deploy", "run-vps-tunnel.ps1");
      const sshProc = spawnOwned("vps-ssh-tunnel", "pwsh.exe", [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        pwshRunner,
        "-ConfigPath",
        resolvedConfig,
        "-StateDir",
        resolvedState,
      ]);
      const httpsPort = Number(vps.httpsPort) || 443;
      runtime.services.tunnel = { ok: true, detail: `ssh ${vps.user || "root"}@${vps.host}:${vps.sshPort || 22}`, pid: sshProc.pid };
      runtime.services.gateway = { ok: true, port: httpsPort, pid: null };
      const domain = vps.domain || `mcp.${String(vps.host).replaceAll(".", "-")}.sslip.io`;
      runtime.publicOrigin = httpsPort === 443 ? `https://${domain}` : `https://${domain}:${httpsPort}`;
      runtime.mcpUrl = `${runtime.publicOrigin}/${cfg.gateway.secret}/mcp`;
      runtime.phase = "running";
      flushStatus();
    }
  } catch (error) {
    runtime.phase = "error";
    runtime.lastError = error.message;
    flushStatus();
    await stopAll();
    throw error;
  }

  let pollBusy = false;
  let pollTicks = 0;
  const pollTimer = setInterval(async () => {
    if (stopping || pollBusy) return;
    pollBusy = true;
    try {
      if (fs.existsSync(controlFile)) {
        try {
          const cmd = JSON.parse(fs.readFileSync(controlFile, "utf8"));
          fs.unlinkSync(controlFile);
          if (cmd.action === "stop") {
            clearInterval(pollTimer);
            await stopAll();
            process.exit(0);
          }
        } catch {}
      }

      pollTicks += 1;
      const runHealthProbes = pollTicks % 3 === 1;
      if (runHealthProbes) {
        const prevFs = runtime.services.fsMcp.ok;
        const prevWb = runtime.services.workbench.ok;
        const prevGw = runtime.services.gateway.ok;

        runtime.services.fsMcp.ok = await waitHttpOk(`http://127.0.0.1:${cfg.localPorts.fsBearer}/healthz`, {}, 2000);
        runtime.services.workbench.ok = cfg.gateway.enableCommands ? await waitHttpOk(
          `http://127.0.0.1:${cfg.localPorts.workbench}/health`,
          { Authorization: `Bearer ${cfg.tokens.workbenchToken}` },
          2000,
        ) : true;
        if (cfg.gateway.enableChrome) {
          runtime.services.chromeMcp.ok = await waitHttpOk(`http://127.0.0.1:${cfg.localPorts.chromeMcp}/gateway/status`, {}, 2000);
        }
        if (cfg.connectionMode !== "vps-ssh") {
          runtime.services.gateway.ok = await waitHttpOk(`http://127.0.0.1:${cfg.gateway.localPort}/healthz`, {}, 2000);
        }

        if (gh.notifyOnServiceError !== false) {
          if (prevFs && !runtime.services.fsMcp.ok) emitNotificationEvent("service_error", "error", "Filesystem MCP Offline", "Local Filesystem MCP health check failed.");
          if (prevWb && !runtime.services.workbench.ok) emitNotificationEvent("service_error", "error", "AI Workbench Offline", "Local AI Workbench health check failed.");
          if (prevGw && !runtime.services.gateway.ok) emitNotificationEvent("service_error", "error", "MCP Gateway Offline", "Local OAuth MCP Gateway health check failed.");
        }
      }

      for (const row of readNewJsonlEntries(wbEventsFile, wbCursor)) {
        if (row.event === "delete_guard_blocked" && gh.notifyOnDeleteBlocked !== false) {
          emitNotificationEvent(
            "delete_blocked",
            "warning",
            "Delete Guard Paused Command",
            `Paused destructive command for 2-step check: ${String(row.commandPreview || "").slice(0, 120)}`,
          );
        }
      }

      for (const row of readNewJsonlEntries(gwAuditFile, gwCursor)) {
        if (row.event === "oauth_authorized" && gh.notifyOnOAuthAuthorized !== false) {
          emitNotificationEvent(
            "oauth_authorized",
            "info",
            "New OAuth MCP Connection",
            `Authorized ${row.platform === "google" ? "Google Gemini" : "OpenAI ChatGPT"} (${row.clientName || row.clientId}).`,
          );
        }
        if (row.event === "tool_call") {
          lastToolCallAt = Date.now();
          idlePending = true;
        }
      }

      const idleSec = Math.max(10, Number(gh.idleCompleteSeconds) || 25);
      if (gh.notifyOnTaskIdleComplete && idlePending && lastToolCallAt > 0 && Date.now() - lastToolCallAt >= idleSec * 1000) {
        idlePending = false;
        emitNotificationEvent("task_idle_complete", "info", "MCP Task Activity Settled", `No tool calls for ${idleSec}s — remote AI turn may be ready for review.`);
      }

      flushStatus();
    } finally {
      pollBusy = false;
    }
  }, 1500);
  pollTimer.unref();

  return { runtime, statusFile, stop: async () => { clearInterval(pollTimer); await stopAll(); } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const configPath = arg("--config", path.join(REPO_ROOT, "config", "config.local.json"));
  const stateDir = arg("--state-dir", path.join(REPO_ROOT, "state"));
  const sandbox = process.argv.includes("--sandbox");
  const cloudflaredExe = arg("--cloudflared", "");

  const handle = await startLocalStack({ configPath, stateDir, sandbox, cloudflaredExe });
  console.log(`READY stack-manager mcpUrl=${handle.runtime.mcpUrl}`);

  const shutdown = async () => {
    await handle.stop();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
