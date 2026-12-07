import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { mkdir, open, readFile, rename, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  filterUpstreamTools,
  isUpstreamToolAllowed,
  namespaceTool,
  normalizeMode,
  sanitizeToolSchema,
  splitNamespacedTool,
  validateCommand,
  validateCommandLine,
  validateGitArgs,
  validateWorkspacePath,
} from "./policy.mjs";
import { createOAuthService } from "./oauth.mjs";
import { agyContextTool, buildAgyContext, buildSkillsCatalog, skillsCatalogTool } from "./context-tools.mjs";
import {
  buildCliInspectImageCommandLine,
  buildImageReadProbeCommandLine,
  callVisionApi,
  inspectImageTool,
  resolveVisionBackendConfig,
  validateInspectImageArgs,
} from "./inspect-image.mjs";
import { createRecoveryTasks, RECOVERY_INSTRUCTIONS, recoveringError, resultText, stateResult, waitTool } from "./recovery.mjs";
import { createServiceLanes, DEFAULT_LANE_CONFIG, laneForTool, Semaphore } from "./service-lanes.mjs";
import { createTaskJournal } from "./task-journal.mjs";
import { createWorkbenchAdapter, workbenchTools } from "./workbench-adapter.mjs";

function readEnv(primary, legacy, fallback = "") {
  if (process.env[primary] !== undefined && process.env[primary] !== "") return process.env[primary];
  if (legacy && process.env[legacy] !== undefined && process.env[legacy] !== "") return process.env[legacy];
  return fallback;
}

function envInt(primary, legacy, fallback, min, max) {
  const value = Number.parseInt(readEnv(primary, legacy, ""), 10);
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

function envBool(primary, legacy, fallback = false) {
  const value = String(readEnv(primary, legacy, "")).toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  return fallback;
}

export async function createGatewayServer(overrides = {}) {
  const host = overrides.host ?? readEnv("MCP_GATEWAY_HOST", "CHATGPT_GATEWAY_HOST", "127.0.0.1");
  const port = overrides.port ?? envInt("MCP_GATEWAY_PORT", "CHATGPT_GATEWAY_PORT", 8787, 1, 65535);
  const secret = String(overrides.secret ?? readEnv("MCP_GATEWAY_SECRET", "CHATGPT_GATEWAY_SECRET", ""));
  const mcpPath = String(overrides.mcpPath ?? readEnv("MCP_GATEWAY_MCP_PATH", "CHATGPT_GATEWAY_MCP_PATH", secret ? `/${secret}/mcp` : ""));
  const mode = normalizeMode(overrides.mode ?? readEnv("MCP_GATEWAY_MODE", "CHATGPT_GATEWAY_MODE", "readwrite"));
  const enableCommands = overrides.enableCommands ?? envBool("MCP_GATEWAY_ENABLE_COMMANDS", "CHATGPT_GATEWAY_ENABLE_COMMANDS", true);
  const enableChrome = overrides.enableChrome ?? envBool("MCP_GATEWAY_ENABLE_CHROME", "CHATGPT_GATEWAY_ENABLE_CHROME", true);
  const enableContextTools = overrides.enableContextTools ?? envBool("MCP_GATEWAY_ENABLE_CONTEXT_TOOLS", "CHATGPT_GATEWAY_ENABLE_CONTEXT_TOOLS", false);
  const visionConfig = resolveVisionBackendConfig(process.env, overrides);
  const visionFetch = overrides.visionFetch ?? fetch;
  const fsUrl = String(overrides.fsUrl ?? readEnv("LOCAL_FS_MCP_URL", "", "http://127.0.0.1:10849/mcp"));
  const fsToken = String(overrides.fsToken ?? readEnv("LOCAL_FS_MCP_TOKEN", "", ""));
  const chromeUrl = String(overrides.chromeUrl ?? readEnv("LOCAL_CHROME_MCP_URL", "", "http://127.0.0.1:27619/mcp"));
  const chromeToken = String(overrides.chromeToken ?? readEnv("LOCAL_CHROME_MCP_TOKEN", "", ""));
  const chromeToolTimeoutMs = envInt("MCP_GATEWAY_CHROME_TOOL_TIMEOUT_MS", "CHATGPT_GATEWAY_CHROME_TOOL_TIMEOUT_MS", 120_000, 1_000, 600_000);
  const workspaceRoot = String(overrides.workspaceRoot ?? readEnv("MCP_GATEWAY_WORKSPACE_ROOT", "CHATGPT_WORKSPACE_ROOT", process.cwd()));
  const idleMs = envInt("MCP_GATEWAY_IDLE_MS", "CHATGPT_GATEWAY_IDLE_MS", 15 * 60 * 1000, 30_000, 24 * 60 * 60 * 1000);
  const maxSessions = envInt("MCP_GATEWAY_MAX_SESSIONS", "CHATGPT_GATEWAY_MAX_SESSIONS", 32, 1, 128);
  const stateless = overrides.stateless ?? envBool("MCP_GATEWAY_STATELESS", "CHATGPT_GATEWAY_STATELESS", true);
  const cleanupTimeoutMs = envInt("MCP_GATEWAY_CLEANUP_TIMEOUT_MS", "CHATGPT_GATEWAY_CLEANUP_TIMEOUT_MS", 3000, 100, 30_000);
  const oauthEnabled = overrides.oauthEnabled ?? envBool("MCP_GATEWAY_OAUTH_ENABLED", "CHATGPT_GATEWAY_OAUTH_ENABLED", true);
  const oauthIssuer = String(overrides.oauthIssuer ?? readEnv("MCP_GATEWAY_OAUTH_ISSUER", "CHATGPT_GATEWAY_OAUTH_ISSUER", `http://${host}:${port}`)).replace(/\/+$/, "");
  const instanceLabel = String(overrides.instanceLabel ?? readEnv("MCP_GATEWAY_INSTANCE_LABEL", "CHATGPT_GATEWAY_INSTANCE_LABEL", "Windows-PC"));
  const defaultAudit = process.platform === "win32"
    ? path.join(os.tmpdir(), "remote-pc-mcp-gateway", "audit.jsonl")
    : "/var/log/remote-pc-mcp-gateway/audit.jsonl";
  const auditLog = overrides.auditLog ?? readEnv("MCP_GATEWAY_AUDIT_LOG", "CHATGPT_GATEWAY_AUDIT_LOG", defaultAudit);
  const auditMaxBytes = 10 * 1024 * 1024;
  const auditMaxFiles = 5;

  if (!secret || !mcpPath || !fsToken) {
    throw new Error("MCP_GATEWAY_SECRET, MCP_GATEWAY_MCP_PATH and LOCAL_FS_MCP_TOKEN are required");
  }

  let auditWriteChain = Promise.resolve();
  let auditHandle = null;
  let auditBytes = 0;
  let auditDirReady = false;
  let auditClosed = false;

  async function ensureAuditHandle() {
    if (auditHandle) return auditHandle;
    if (!auditDirReady) {
      await mkdir(path.dirname(auditLog), { recursive: true });
      auditDirReady = true;
    }
    auditHandle = await open(auditLog, "a");
    try {
      auditBytes = (await auditHandle.stat()).size;
    } catch {
      auditBytes = 0;
    }
    return auditHandle;
  }

  async function rotateAuditIfNeeded() {
    if (!auditLog || auditBytes < auditMaxBytes) return;
    if (auditHandle) {
      try { await auditHandle.close(); } catch {}
      auditHandle = null;
    }
    try {
      const current = await stat(auditLog);
      if (current.size < auditMaxBytes) {
        auditBytes = current.size;
        return;
      }
      for (let index = auditMaxFiles - 1; index >= 1; index -= 1) {
        try { await rename(`${auditLog}.${index}`, `${auditLog}.${index + 1}`); } catch {}
      }
      try { await rename(auditLog, `${auditLog}.1`); } catch {}
      auditBytes = 0;
    } catch {}
  }

  async function audit(event, fields = {}) {
    if (!auditLog || auditClosed) return;
    const entry = { ts: new Date().toISOString(), event, ...fields };
    const line = `${JSON.stringify(entry)}\n`;
    const lineBytes = Buffer.byteLength(line);
    const write = auditWriteChain.then(async () => {
      if (auditClosed) return;
      await ensureAuditHandle();
      await rotateAuditIfNeeded();
      const fh = await ensureAuditHandle();
      await fh.write(line, null, "utf8");
      auditBytes += lineBytes;
    });
    auditWriteChain = write.catch(() => {
      if (auditHandle) {
        const old = auditHandle;
        auditHandle = null;
        void old.close().catch(() => {});
      }
    });
    try { await write; } catch {}
  }

  async function closeAudit() {
    auditClosed = true;
    try { await auditWriteChain; } catch {}
    if (auditHandle) {
      const fh = auditHandle;
      auditHandle = null;
      try { await fh.close(); } catch {}
    }
  }

  const workbench = createWorkbenchAdapter({
    url: overrides.workbenchUrl ?? readEnv("AI_WORKBENCH_URL", "", "http://127.0.0.1:27623/mcp"),
    token: overrides.workbenchToken ?? readEnv("AI_WORKBENCH_TOKEN", "", ""),
    instance: instanceLabel,
  });

  const oauth = createOAuthService({
    enabled: oauthEnabled,
    issuer: oauthIssuer,
    mcpPath,
    secret: overrides.oauthSigningKey ?? readEnv("MCP_GATEWAY_OAUTH_SIGNING_KEY", "CHATGPT_GATEWAY_OAUTH_SIGNING_KEY", ""),
    approvalKey: overrides.oauthApprovalKey ?? readEnv("MCP_GATEWAY_OAUTH_APPROVAL_KEY", "CHATGPT_GATEWAY_OAUTH_APPROVAL_KEY", ""),
    clientStore: overrides.oauthClientStore ?? readEnv("MCP_GATEWAY_OAUTH_CLIENT_STORE", "CHATGPT_GATEWAY_OAUTH_CLIENT_STORE", ""),
    instanceLabel,
    onEvent: (evt) => {
      void audit("oauth_authorized", { platform: evt.platform, clientId: evt.clientId, clientName: evt.clientName });
    },
  });

  const SERVER_NAME = "remote-pc-mcp-gateway";
  const SERVER_TITLE = "Remote PC MCP Gateway";
  const SERVER_VERSION = "1.0.0";
  const DISCOVERY_PROTOCOL_VERSION = "2025-06-18";
  const MULTI_CLIENT_INSTRUCTIONS =
    "Shared browser safety: in stateless multi-client mode, always pass an explicit pageId to every chrome_* tool call (call chrome_list_pages or chrome_new_page first to obtain your pageId), and never close or mutate tabs belonging to the user or another client.";
  const GOOGLE_BRIDGE_INSTRUCTIONS = visionConfig.enabled
    ? "Google Gemini Web MCP bridge strips inline image blocks to {}. Always pass an explicit filePath when calling chrome_take_screenshot, and call inspect_image({ path, prompt }) instead of fs_read_media_file."
    : "Google Gemini Web MCP bridge strips inline image blocks to {}. Always pass an explicit filePath when calling chrome_take_screenshot; do not call fs_read_media_file.";
  const DEFAULT_GATEWAY_INSTRUCTIONS =
    `Provides one authenticated gateway to your ${instanceLabel} workspace: namespaced FS read/write tools within allowedRoots, Git inspection, Chrome MCP browser tools, and bounded PowerShell 7 execution via AI Workbench.`;
  const instructionsFile = readEnv("MCP_GATEWAY_INSTRUCTIONS_FILE", "CHATGPT_GATEWAY_INSTRUCTIONS_FILE", "");
  const baseInstructions = instructionsFile ? await readFile(instructionsFile, "utf8") : DEFAULT_GATEWAY_INSTRUCTIONS;
  const serverInstructions = `${RECOVERY_INSTRUCTIONS}\n\n${MULTI_CLIENT_INSTRUCTIONS}\n\n${baseInstructions}`;
  const googleServerInstructions = `${RECOVERY_INSTRUCTIONS}\n\n${MULTI_CLIENT_INSTRUCTIONS}\n\n${GOOGLE_BRIDGE_INSTRUCTIONS}\n\n${baseInstructions}`;

  const READ_CHROME_TOOLS = new Set([
    "list_pages", "take_snapshot", "take_screenshot", "get_console_message",
    "list_console_messages", "get_network_request", "list_network_requests",
  ]);
  const READ_FS_TOOLS = new Set([
    "read_file", "read_text_file", "read_media_file", "read_multiple_files", "list_directory",
    "list_directory_with_sizes", "directory_tree", "directory_tree_limited", "search_files",
    "get_file_info", "list_allowed_directories", "read_file_lines", "grep_files",
  ]);

  function isEphemeralReadOnlyTool(name, args) {
    if (name.startsWith("git_") || name === "skills_catalog" || name === "agy_context") return true;
    if (name.startsWith("fs_")) {
      const sub = name.slice(3);
      return READ_FS_TOOLS.has(sub) || Boolean(args?.dryRun) || Boolean(args?.dry_run);
    }
    return false;
  }

  const serviceLanes = createServiceLanes(DEFAULT_LANE_CONFIG);
  const sessions = new Map();
  const statelessSessions = new Set();
  const operationContexts = new Set();
  const sourceCatalogs = new Map();
  const fileWriteLocks = new Map();
  let sharedFsUpstream = null;
  let sharedFsConnecting = null;
  const chromeOwnerPool = new Map();
  const chromeOwnerConnecting = new Map();
  let gatewayClosing = false;

  const recovery = createRecoveryTasks({
    run: runRecoverableTask,
    audit,
    journal: createTaskJournal(overrides.taskDir ?? readEnv("MCP_GATEWAY_TASK_DIR", "CHATGPT_GATEWAY_TASK_DIR", "")),
    shouldJournal: (name, args) => !isEphemeralReadOnlyTool(name, args),
    waitMs: envInt("MCP_GATEWAY_WAIT_MS", "CHATGPT_GATEWAY_WAIT_MS", 18000, 100, 20000),
    totalMs: envInt("MCP_GATEWAY_RECOVERY_MS", "CHATGPT_GATEWAY_RECOVERY_MS", 120000, 1000, 600000),
    retryBaseMs: envInt("MCP_GATEWAY_RETRY_MS", "CHATGPT_GATEWAY_RETRY_MS", 1000, 50, 8000),
  });

  function sessionTag(id) {
    return createHash("sha256").update(String(id)).digest("hex").slice(0, 12);
  }

  function textResult(text, isError = false) {
    return { content: [{ type: "text", text: String(text) }], ...(isError ? { isError: true } : {}) };
  }

  function toolError(error) {
    return textResult(error instanceof Error ? error.message : String(error), true);
  }

  const filesOnly = !enableCommands && !enableChrome && !enableContextTools;

  function customTools(platform = "openai") {
    if (filesOnly) return [];
    const tools = [
      ...workbenchTools,
      waitTool,
      ...(enableContextTools ? [platform === "google" ? agyContextTool : skillsCatalogTool] : []),
      {
        name: "git_status",
        description: "Read git status for the configured workspace. Read-only.",
        inputSchema: { type: "object", properties: { cwd: { type: "string" }, extra_args: { type: "array", items: { type: "string" } } } },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "git_diff",
        description: "Read git diff for the configured workspace. Read-only.",
        inputSchema: { type: "object", properties: { cwd: { type: "string" }, extra_args: { type: "array", items: { type: "string" } } } },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "git_log",
        description: "Read recent git history for the configured workspace. Read-only.",
        inputSchema: { type: "object", properties: { cwd: { type: "string" }, extra_args: { type: "array", items: { type: "string" } } } },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "git_show",
        description: "Read a git object or commit for the configured workspace. Read-only.",
        inputSchema: { type: "object", properties: { cwd: { type: "string" }, extra_args: { type: "array", items: { type: "string" } } } },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
    ];
    if (enableCommands) {
      tools.push({
        name: "run_command",
        description:
          "Run a PowerShell 7 command through AI Workbench. cwd is bounded by FS allowedRoots; the native monitor enforces timeout for the complete process tree. If review_required is true, call workbench_status and workbench_review.",
        inputSchema: {
          type: "object",
          properties: {
            commandLine: { type: "string", minLength: 1, maxLength: 16384 },
            cwd: { type: "string" },
            timeout: { type: "integer", minimum: 1, maximum: 600 },
          },
          required: ["commandLine"],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: true },
      });
      if (platform === "google" && visionConfig.enabled) {
        tools.push(inspectImageTool);
      }
    }
    return tools;
  }

  function makeSession(initialPlatform = "openai") {
    let session;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: stateless ? undefined : () => randomUUID(),
      enableJsonResponse: true,
      keepAliveMs: 0,
      onsessioninitialized: async (id) => {
        session.id = id;
        sessions.set(id, session);
        await audit("session_open", { session: sessionTag(id) });
      },
      onsessionclosed: async (id) => {
        await closeSession(id, false);
      },
    });

    const mcpServer = new Server(
      { name: SERVER_NAME, title: SERVER_TITLE, version: SERVER_VERSION },
      {
        capabilities: { tools: { listChanged: true } },
        instructions: initialPlatform === "google" ? googleServerInstructions : serverInstructions,
      },
    );

    session = {
      id: "",
      server: mcpServer,
      transport,
      upstreams: new Map(),
      upstreamPromises: new Map(),
      toolsCache: null,
      lastActivity: Date.now(),
      active: 0,
      gate: new Semaphore(1),
      closing: false,
      abort: new AbortController(),
      platform: initialPlatform,
    };

    transport.onclose = () => {
      if (session.id) void closeSession(session.id, false);
    };
    transport.onerror = () => {};

    mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
      session.lastActivity = Date.now();
      return serviceLanes.run(
        "discovery",
        async () => {
          const sources = enableChrome ? ["fs", "chrome"] : ["fs"];
          const results = await Promise.allSettled(
            sources.map(async (source) => {
              const client = await ensureUpstream(session, source);
              try {
                const result = await client.listTools(undefined, { timeout: 8000, signal: session.abort.signal });
                const mapped = (source === "fs" ? filterUpstreamTools(result.tools, mode) : result.tools)
                  .map((tool) => namespaceTool(source, tool))
                  .filter(Boolean);
                sourceCatalogs.set(source, mapped);
                return mapped;
              } catch (err) {
                if (recoveringError(err)) invalidateUpstream(session, source, client);
                throw err;
              }
            }),
          );
          const platform = session.platform || "openai";
          const tools = [...customTools(platform)];
          for (let i = 0; i < sources.length; i += 1) {
            const result = results[i];
            const list = result.status === "fulfilled" ? result.value : (sourceCatalogs.get(sources[i]) || []);
            if (result.status !== "fulfilled") {
              await audit("discovery_degraded", {
                source: sources[i],
                error: String(result.reason?.message).replace(/https?:\/\/\S+/g, "[endpoint]").slice(0, 200),
              });
            }
            for (const item of list) {
              if (platform === "google" && item.name === "fs_read_media_file") continue;
              tools.push(item);
            }
          }
          for (let i = 0; i < tools.length; i += 1) {
            let schema = sanitizeToolSchema(tools[i].inputSchema, platform);
            let desc = tools[i].description || "";
            if (platform === "google" && tools[i].name === "chrome_take_screenshot") {
              const reqList = Array.isArray(schema.required) ? schema.required : [];
              schema = { ...schema, required: [...new Set([...reqList, "filePath"])] };
              desc = visionConfig.enabled
                ? `${desc} In Google Gemini Web, inline image blocks are stripped to {}; always pass an explicit absolute filePath inside an allowed directory, then call inspect_image({ path: filePath, prompt }).`
                : `${desc} In Google Gemini Web, inline image blocks are stripped to {}; always pass an explicit absolute filePath inside an allowed directory.`;
            }
            tools[i] = {
              ...tools[i],
              inputSchema: schema,
              description: `${desc} If status is running/recovering with task_id, call wait until complete; do not resubmit or stop the user's task.`,
            };
          }
          session.toolsCache = tools;
          await audit("tools_list", { session: sessionTag(session.id), platform, count: tools.length });
          return { tools };
        },
        session.abort.signal,
      );
    });

    mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
      session.lastActivity = Date.now();
      const name = String(request.params.name || "");
      if (filesOnly && (!name.startsWith("fs_") || !isUpstreamToolAllowed(name.slice(3), mode))) {
        return toolError(`tool is disabled by files-only gateway policy: ${name}`);
      }
      const args = request.params.arguments || {};
      session.active += 1;
      try {
        if (name === "run_command" && /^__gateway_wait__ [a-f0-9-]{36}$/.test(args.commandLine || "")) {
          const waited = await recovery.wait(args.commandLine.slice(17), session.owner);
          await audit("tool_wait", { session: sessionTag(session.id), hasTask: true, fallback: true, ok: !waited?.isError });
          return waited;
        }
        if (name === "wait") {
          const startedAt = Date.now();
          const waited = !args.task_id
            ? (await delay(Math.min(20000, Math.max(100, Number(args.wait_ms) || 1000))), stateResult({ status: "ready_to_retry", ...recovery.stats() }))
            : await recovery.wait(args.task_id, session.owner, Number(args.wait_ms) || 18000);
          await audit("tool_wait", { session: sessionTag(session.id), hasTask: Boolean(args.task_id), elapsedMs: Date.now() - startedAt, ok: !waited?.isError });
          return waited;
        }
        if ((name === "agy_context" || name === "skills_catalog") && !enableContextTools) {
          return toolError(`tool is disabled by gateway configuration: ${name}`);
        }
        if ((name === "agy_context" || name === "inspect_image") && session.platform !== "google") {
          await audit("tool_call", { session: sessionTag(session.id), tool: name, ok: false, error: "platform_mismatch" });
          return toolError(`tool is not enabled for this client platform: ${name}`);
        }
        if (name === "inspect_image" && !visionConfig.enabled) {
          return toolError(
            "inspect_image vision backend is not configured. Configure GEMINI_API_KEY, OPENAI_API_KEY, or enable CLI vision in the Gateway panel / config.",
          );
        }
        if (session.platform === "google" && name === "fs_read_media_file") {
          await audit("tool_call", { session: sessionTag(session.id), tool: name, ok: false, error: "google_image_bridge_unsupported" });
          return toolError(
            visionConfig.enabled
              ? "Google Gemini Web strips MCP image content blocks to an empty object ({}). Do NOT call fs_read_media_file or read base64 text. Call inspect_image({ path, prompt }) instead."
              : "Google Gemini Web strips MCP image content blocks to an empty object ({}). Do NOT call fs_read_media_file or read base64 text. Configure a vision backend in the Gateway panel to enable inspect_image.",
          );
        }
        if (session.platform === "google" && name === "chrome_take_screenshot" && !String(args.filePath || "").trim()) {
          await audit("tool_call", { session: sessionTag(session.id), tool: name, ok: false, error: "google_screenshot_filepath_required" });
          return toolError(
            visionConfig.enabled
              ? "Google Gemini Web strips inline MCP image blocks to {}. Pass an explicit absolute filePath (inside an allowed workspace directory) to chrome_take_screenshot, then call inspect_image({ path: filePath, prompt })."
              : "Google Gemini Web strips inline MCP image blocks to {}. Pass an explicit absolute filePath (inside an allowed workspace directory) to chrome_take_screenshot.",
          );
        }
        if (
          name === "skills_catalog" ||
          name === "agy_context" ||
          name === "inspect_image" ||
          name.startsWith("fs_") ||
          name.startsWith("git_") ||
          name === "run_command" ||
          name.startsWith("chrome_")
        ) {
          const result = await recovery.start(name, args, session.owner);
          await audit("tool_call", { session: sessionTag(session.id), tool: name, ok: !result?.isError });
          return result;
        }
        const result = await serviceLanes.run(laneForTool(name), () => callTool(session, name, args), session.abort.signal);
        await audit("tool_call", { session: sessionTag(session.id), tool: name, ok: !result?.isError });
        return result;
      } catch (error) {
        await audit("tool_call", {
          session: sessionTag(session.id),
          tool: name,
          ok: false,
          error: String(error.message).replace(/https?:\/\/\S+/g, "[endpoint]").slice(0, 300),
        });
        return toolError(error);
      } finally {
        session.active -= 1;
        session.lastActivity = Date.now();
      }
    });

    session.connectPromise = mcpServer.connect(transport);
    return session;
  }

  async function runRecoverableTask(task) {
    const context = {
      id: task.id,
      commandId: task.id,
      owner: task.owner,
      abort: new AbortController(),
    };
    operationContexts.add(context);
    const cancel = () => context.abort.abort(task.abort.signal.reason);
    task.abort.signal.addEventListener("abort", cancel, { once: true });
    if (task.abort.signal.aborted) cancel();
    try {
      return await serviceLanes.run(
        laneForTool(task.name),
        () => (task.restored ? workbench.poll(task.id, task.timeout, context.abort.signal, task.owner) : callTool(context, task.name, task.args)),
        context.abort.signal,
      );
    } finally {
      context.abort.abort();
      task.abort.signal.removeEventListener("abort", cancel);
      operationContexts.delete(context);
    }
  }

  function invalidateUpstream(session, source, failedClient) {
    if (source === "fs") {
      if (sharedFsUpstream && (!failedClient || sharedFsUpstream.client === failedClient)) {
        const old = sharedFsUpstream;
        sharedFsUpstream = null;
        void closeUpstream(old);
      }
      return;
    }
    const ownerKey = String(session?.owner || session?.id || "anon");
    const entry = chromeOwnerPool.get(ownerKey);
    if (entry && (!failedClient || entry.client === failedClient)) {
      chromeOwnerPool.delete(ownerKey);
      void closeUpstream(entry);
    }
  }

  async function connectPooledClient(source, sessionLabel) {
    const config = source === "chrome" ? { url: chromeUrl, token: chromeToken } : { url: fsUrl, token: fsToken };
    const client = new Client({ name: `remote-pc-mcp-gateway-${source}`, version: "1.0.0" });
    const headers = config.token ? { Authorization: `Bearer ${config.token}` } : {};
    const transport = new StreamableHTTPClientTransport(new URL(config.url), {
      requestInit: { headers },
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 250, maxReconnectionDelay: 500 },
    });
    try {
      await client.connect(transport, { timeout: 15_000 });
      if (gatewayClosing) {
        await closeUpstream({ client, transport });
        throw new Error("gateway is closing");
      }
      await audit("upstream_open", { session: sessionLabel, source });
      return { client, transport, lastUsed: Date.now() };
    } catch (error) {
      await closeUpstream({ client, transport });
      throw error;
    }
  }

  async function ensureUpstream(session, source = "fs") {
    session?.abort?.signal?.throwIfAborted();
    if (gatewayClosing) throw new Error("gateway is closing");
    if (source === "chrome") {
      if (!enableChrome) throw new Error("Chrome MCP is disabled by gateway policy");
      const ownerKey = String(session?.owner || session?.id || "anon");
      const existing = chromeOwnerPool.get(ownerKey);
      if (existing) {
        existing.lastUsed = Date.now();
        return existing.client;
      }
      if (chromeOwnerConnecting.has(ownerKey)) return chromeOwnerConnecting.get(ownerKey);
      if (chromeOwnerPool.size >= 16) {
        let oldestKey = null;
        let oldestTs = Infinity;
        for (const [k, v] of chromeOwnerPool) {
          if (v.lastUsed < oldestTs) {
            oldestTs = v.lastUsed;
            oldestKey = k;
          }
        }
        if (oldestKey !== null) {
          const evicted = chromeOwnerPool.get(oldestKey);
          chromeOwnerPool.delete(oldestKey);
          void closeUpstream(evicted);
        }
      }
      const promise = connectPooledClient("chrome", sessionTag(ownerKey)).then((entry) => {
        const drop = () => {
          if (chromeOwnerPool.get(ownerKey) === entry) chromeOwnerPool.delete(ownerKey);
        };
        entry.client.onclose = drop;
        entry.transport.onclose = drop;
        chromeOwnerPool.set(ownerKey, entry);
        return entry.client;
      });
      chromeOwnerConnecting.set(ownerKey, promise);
      try {
        return await promise;
      } finally {
        chromeOwnerConnecting.delete(ownerKey);
      }
    }

    if (sharedFsUpstream) {
      sharedFsUpstream.lastUsed = Date.now();
      return sharedFsUpstream.client;
    }
    if (sharedFsConnecting) return sharedFsConnecting;
    const promise = connectPooledClient("fs", sessionTag(session?.owner || session?.id || "shared-fs")).then((entry) => {
      const drop = () => {
        if (sharedFsUpstream === entry) sharedFsUpstream = null;
      };
      entry.client.onclose = drop;
      entry.transport.onclose = drop;
      sharedFsUpstream = entry;
      return entry.client;
    });
    sharedFsConnecting = promise;
    try {
      return await promise;
    } finally {
      sharedFsConnecting = null;
    }
  }

  function normalizeLockKey(rawPath) {
    const text = String(rawPath || "").trim();
    return text ? text.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase() : "";
  }

  function getWriteLockKeys(toolName, args) {
    if (!args || typeof args !== "object") return [];
    if (toolName === "move_file") {
      return [...new Set([normalizeLockKey(args.source), normalizeLockKey(args.destination)].filter(Boolean))].sort();
    }
    if ((toolName === "write_file" || toolName === "edit_file" || toolName === "edit_file_at_line") && !args.dry_run) {
      const key = normalizeLockKey(args.path);
      return key ? [key] : [];
    }
    return [];
  }

  async function withFileWriteLocks(keys, fn) {
    if (!keys.length) return fn();
    const [first, ...rest] = keys;
    const previous = fileWriteLocks.get(first) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    fileWriteLocks.set(first, tail);
    await previous;
    try {
      return await withFileWriteLocks(rest, fn);
    } finally {
      release();
      if (fileWriteLocks.get(first) === tail) fileWriteLocks.delete(first);
    }
  }

  let workspaceRootsCache = [workspaceRoot];
  let workspaceRootsRefreshedAt = 0;

  async function refreshWorkspaceRoots() {
    const now = Date.now();
    if (now - workspaceRootsRefreshedAt < 5_000) return workspaceRootsCache;
    workspaceRootsRefreshedAt = now;
    let client;
    try {
      client = await ensureUpstream({ owner: "roots-cache" }, "fs");
      const res = await client.callTool({ name: "list_allowed_directories", arguments: {} }, undefined, { timeout: 5_000 });
      const text = (res?.content || []).map((c) => (c?.type === "text" ? c.text : "")).join("\n");
      const roots = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^[A-Za-z]:[\\/]/.test(line) || line.startsWith("/"));
      if (roots.length) workspaceRootsCache = [workspaceRoot, ...roots];
    } catch (err) {
      if (recoveringError(err)) invalidateUpstream({ owner: "roots-cache" }, "fs", client);
    }
    return workspaceRootsCache;
  }

  async function resolveWorkspaceCwd(value) {
    try {
      return validateWorkspacePath(value, workspaceRootsCache);
    } catch {
      try { await refreshWorkspaceRoots(); } catch {}
      return validateWorkspacePath(value, workspaceRootsCache);
    }
  }

  function execDirectGit(gitArgs, cwd, timeoutSec, signal) {
    return new Promise((resolve, reject) => {
      const child = spawn("git", ["--no-optional-locks", ...gitArgs], {
        cwd,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_OPTIONAL_LOCKS: "0",
        },
      });
      let stdout = "";
      let stderr = "";
      let truncated = false;
      let timedOut = false;
      let settled = false;
      const capAppend = (cur, chunk) => {
        const str = chunk.toString("utf8");
        if (cur.length + str.length > 1024 * 1024) truncated = true;
        return cur.length >= 1024 * 1024 ? cur : (cur + str).slice(0, 1024 * 1024);
      };
      const onAbort = () => {
        try { child.kill(); } catch {}
      };
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill(); } catch {}
      }, timeoutSec * 1000);
      signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (chunk) => { stdout = capAppend(stdout, chunk); });
      child.stderr.on("data", (chunk) => { stderr = capAppend(stderr, chunk); });
      child.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      });
      child.once("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve({
          exitCode: timedOut ? 124 : (code ?? 1),
          timedOut,
          stdout,
          stderr,
          truncated,
        });
      });
    });
  }

  async function callGit(name, args, signal, commandId, owner) {
    const cwd = await resolveWorkspaceCwd(args.cwd);
    const extra = validateGitArgs(args.extra_args || []);
    const prefix = {
      git_status: ["status", "--short"],
      git_diff: ["diff", "--no-ext-diff"],
      git_log: ["log", "--oneline", "-20"],
      git_show: ["show", "--stat"],
    }[name];
    if (!prefix) return toolError(`unknown git tool: ${name}`);
    const fullArgs = prefix.concat(extra);
    try {
      const res = await execDirectGit(fullArgs, cwd, 60, signal);
      const out = textResult(
        JSON.stringify({
          status: "completed",
          task_id: commandId,
          command_id: commandId,
          state: "exited",
          exitCode: res.exitCode,
          timedOut: res.timedOut,
          stdout: res.stdout,
          stderr: res.stderr,
          ...(res.truncated ? { truncated: true } : {}),
          review_required: false,
        }),
        res.timedOut || res.exitCode !== 0,
      );
      Object.defineProperty(out, "terminalResult", { value: true });
      return out;
    } catch (err) {
      if (err?.code === "ENOENT") {
        return workbench.run({ exec: "git", args: fullArgs, cwd, timeout: 120, signal, commandId, owner });
      }
      throw err;
    }
  }

  async function callCommand(args, signal, commandId, owner) {
    if (!enableCommands) return toolError("command execution is disabled");
    const commandLine = validateCommandLine(args.commandLine);
    const cwd = await resolveWorkspaceCwd(args.cwd);
    const timeout = Number.isFinite(Number(args.timeout)) ? Math.max(1, Math.min(600, Math.floor(Number(args.timeout)))) : 120;
    return workbench.run({ commandLine, cwd, timeout, signal, commandId, owner });
  }

  async function callInspectImage(args, signal, commandId, owner) {
    if (!enableCommands) return toolError("command execution is disabled");
    if (!visionConfig.enabled) return toolError("inspect_image vision backend is not configured");
    const { rawPath, prompt } = validateInspectImageArgs(args);
    const validatedPath = await resolveWorkspaceCwd(rawPath);
    const cwd = path.win32.dirname(validatedPath);

    if (visionConfig.mode === "gemini-api" || visionConfig.mode === "openai-api") {
      const probeCmd = buildImageReadProbeCommandLine(validatedPath);
      const wbRes = await workbench.run({ commandLine: probeCmd, cwd, timeout: 45, signal, commandId, owner });
      if (wbRes?.isError) return wbRes;
      let parsed;
      try { parsed = JSON.parse(resultText(wbRes)); } catch { return wbRes; }
      const probeData = JSON.parse(String(parsed.stdout || "{}").trim());
      const visionText = await callVisionApi({
        config: visionConfig,
        mimeType: probeData.mimeType || "image/png",
        base64Data: probeData.data,
        prompt,
        signal,
        fetchImpl: visionFetch,
      });
      const out = textResult(
        JSON.stringify({
          ok: true,
          path: probeData.path || validatedPath,
          width: probeData.width,
          height: probeData.height,
          bytes: probeData.bytes,
          backend: visionConfig.mode,
          inspection: visionText,
        }),
      );
      Object.defineProperty(out, "terminalResult", { value: true });
      return out;
    }

    const commandLine = buildCliInspectImageCommandLine(validatedPath, prompt, visionConfig.mode);
    const wbRes = await workbench.run({ commandLine, cwd, timeout: 90, signal, commandId, owner });
    if (wbRes?.isError) return wbRes;
    try {
      const parsed = JSON.parse(resultText(wbRes));
      const stdout = String(parsed.stdout || "").trim();
      if (stdout.startsWith("{")) {
        const out = textResult(stdout);
        Object.defineProperty(out, "terminalResult", { value: true });
        return out;
      }
    } catch {}
    return wbRes;
  }

  async function callTool(session, name, args) {
    if (workbenchTools.some((tool) => tool.name === name)) {
      return workbench.manage(name, args, session.owner, session.abort.signal);
    }
    if (name === "skills_catalog") {
      const upstream = await ensureUpstream(session, "fs");
      const root = readEnv("MCP_GATEWAY_CODEX_SKILLS_ROOT", "CHATGPT_GATEWAY_SKILLS_ROOT", "");
      const catalog = await buildSkillsCatalog(
        (tool, arguments_) => upstream.callTool({ name: tool, arguments: arguments_ }, undefined, { signal: session.abort.signal }),
        args,
        root,
      );
      if (catalog.complete === false && catalog.issues?.some((item) => recoveringError(item.issue))) {
        throw new Error("FS_RECOVERING: skill catalog read interrupted");
      }
      return textResult(JSON.stringify(catalog), catalog.complete === false);
    }
    if (name === "agy_context") {
      const upstream = await ensureUpstream(session, "fs");
      const rootsRaw = readEnv("MCP_GATEWAY_GEMINI_SKILL_ROOTS", "CHATGPT_GATEWAY_AGY_SKILL_ROOTS", "");
      const roots = rootsRaw ? rootsRaw.split(";").map((s) => s.trim()).filter(Boolean) : [];
      const contextData = await buildAgyContext(
        (tool, arguments_) => upstream.callTool({ name: tool, arguments: arguments_ }, undefined, { signal: session.abort.signal }),
        args,
        roots,
      );
      if (contextData.complete === false && contextData.skillsCatalog?.issues?.some((item) => recoveringError(item.issue))) {
        throw new Error("FS_RECOVERING: agy context read interrupted");
      }
      return textResult(JSON.stringify(contextData), contextData.complete === false);
    }
    if (name === "inspect_image") return callInspectImage(args, session.abort.signal, session.commandId, session.owner);
    if (name.startsWith("git_")) return callGit(name, args, session.abort.signal, session.commandId, session.owner);
    if (name === "run_command") return callCommand(args, session.abort.signal, session.commandId, session.owner);
    const target = splitNamespacedTool(name);
    if (!target) return toolError(`tool is not enabled by gateway policy: ${name}`);
    if (target.source === "fs" && !isUpstreamToolAllowed(target.name, mode)) {
      return toolError(`tool is not enabled by gateway policy: ${name}`);
    }
    if (target.source === "chrome" && !enableChrome) return toolError("Chrome MCP is disabled by gateway policy");
    const lockKeys = target.source === "fs" ? getWriteLockKeys(target.name, args) : [];
    return withFileWriteLocks(lockKeys, async () => {
      const upstream = await ensureUpstream(session, target.source);
      try {
        const result = await upstream.callTool(
          { name: target.name, arguments: args },
          undefined,
          { timeout: target.source === "chrome" ? chromeToolTimeoutMs : 60000, signal: session.abort.signal },
        );
        if (result?.isError && recoveringError(resultText(result))) throw new Error(resultText(result));
        return result;
      } catch (error) {
        if (recoveringError(error)) {
          invalidateUpstream(session, target.source, upstream);
          if (!(target.source === "chrome" ? READ_CHROME_TOOLS : READ_FS_TOOLS).has(target.name)) {
            error.outcomeUnknown = true;
          }
        }
        throw error;
      }
    });
  }

  async function closeUpstream({ client, transport }) {
    let timer;
    try {
      await Promise.race([
        Promise.resolve().then(() => transport?.terminateSession()),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("upstream cleanup timed out")), cleanupTimeoutMs);
        }),
      ]);
    } catch {} finally {
      clearTimeout(timer);
      try { await client?.close(); } catch {}
    }
  }

  async function closeSession(id, closeTransport = true) {
    const session = sessions.get(id);
    if (session) await disposeSession(session, closeTransport);
  }

  async function disposeSession(session, closeTransport = true) {
    if (session.closing) return session.closePromise;
    session.closing = true;
    session.abort.abort(new Error("request session closed"));
    session.closePromise = (async () => {
      try {
        if (closeTransport) {
          try { await session.transport.close(); } catch {}
        }
        await Promise.allSettled([...session.upstreamPromises.values()]);
        await Promise.allSettled([...session.upstreams.values()].map(closeUpstream));
        session.upstreams.clear();
      } finally {
        const closedId = session.id;
        if (closedId) sessions.delete(closedId);
        statelessSessions.delete(session);
        if (closedId) await audit("session_close", { session: sessionTag(closedId) });
      }
    })();
    return session.closePromise;
  }

  function pathMatches(pathname) {
    return pathname === mcpPath || pathname === `${mcpPath}/`;
  }

  function isOAuthPath(pathname) {
    return pathname.startsWith("/.well-known/") || pathname.startsWith("/oauth/");
  }

  function readBody(req, limit = 1024 * 1024) {
    return new Promise((resolve, reject) => {
      let total = 0;
      const chunks = [];
      req.on("data", (chunk) => {
        total += chunk.length;
        if (total > limit) {
          reject(new Error("request body is too large"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  async function handleRequest(req, res) {
    const parsed = new URL(req.url || "/", `http://${host}:${port}`);
    res.setHeader("x-content-type-options", "nosniff");

    if (req.method === "GET" && parsed.pathname === "/healthz") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          issuer: oauth.issuer,
          ...recovery.stats(),
          activeSessions: sessions.size + statelessSessions.size,
          serviceLanes: serviceLanes.stats(),
          mode,
          commands: enableCommands,
          chrome: enableChrome,
          contextTools: enableContextTools,
          visionBackend: visionConfig.mode,
        }),
      );
      return;
    }

    if (oauth.enabled && isOAuthPath(parsed.pathname)) {
      const body = req.method === "POST" ? await readBody(req) : "";
      const response = oauth.handle(
        req.method,
        parsed.pathname,
        parsed,
        body,
        req.headers.authorization || "",
        String(req.headers["accept-language"] || ""),
      );
      if (response) {
        res.writeHead(response.status, response.headers || {});
        res.end(response.body || "");
        return;
      }
    }

    if (!pathMatches(parsed.pathname)) {
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "not found" }));
      return;
    }

    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-methods", "GET,POST,DELETE,OPTIONS");
    res.setHeader("access-control-allow-headers", "content-type,accept,mcp-session-id,last-event-id,mcp-protocol-version,authorization");
    res.setHeader("access-control-expose-headers", "mcp-session-id");
    res.setHeader("cache-control", "no-store");
    if (oauth.enabled) res.setHeader("link", `<${oauth.resourceMetadataUrl}>; rel="oauth-protected-resource"`);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    let authInfo = { ok: true, clientId: req.headers.authorization || "local", platform: "openai" };
    if (oauth.enabled) {
      const authorization = String(req.headers.authorization || "");
      const bearer = authorization.match(/^Bearer\s+(.+)$/i)?.[1] || "";
      authInfo = oauth.authenticate(bearer);
      if (!authInfo.ok) {
        res.writeHead(401, {
          "content-type": "application/json; charset=utf-8",
          "www-authenticate": oauth.challengeHeader,
        });
        res.end(JSON.stringify({ error: "unauthorized", error_description: "Bearer OAuth access token required" }));
        return;
      }
    }

    if (req.method === "POST") {
      const accept = String(req.headers.accept || "");
      if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
        req.headers.accept = "application/json, text/event-stream";
      }
    }

    const requestedId = String(req.headers["mcp-session-id"] || "");
    let session = requestedId ? sessions.get(requestedId) : null;
    if (!session) {
      if (requestedId) {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "unknown or expired session" }));
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ name: SERVER_NAME, version: SERVER_VERSION, protocolVersion: DISCOVERY_PROTOCOL_VERSION }));
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "session is required" }));
        return;
      }
      if (sessions.size >= maxSessions) {
        res.writeHead(429, { "content-type": "application/json; charset=utf-8", "retry-after": "30" });
        res.end(JSON.stringify({ ok: false, error: "too many active MCP sessions" }));
        return;
      }
      session = makeSession(authInfo.platform);
      if (stateless) statelessSessions.add(session);
    }

    session.lastActivity = Date.now();
    const disconnect = () => {
      if (!res.writableEnded && stateless) void disposeSession(session);
    };
    res.once("close", disconnect);
    session.owner = sessionTag(authInfo.clientId);
    session.platform = authInfo.platform;
    try {
      await session.connectPromise;
      await session.transport.handleRequest(req, res);
    } finally {
      res.off("close", disconnect);
      if (stateless && !session.id) await disposeSession(session);
    }
  }

  const httpServer = http.createServer((req, res) => {
    void handleRequest(req, res).catch((error) => {
      console.error(`gateway request failed: ${error.stack || error}`);
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "internal gateway error" }));
    });
  });

  httpServer.headersTimeout = 65_000;
  httpServer.requestTimeout = 120_000;
  httpServer.keepAliveTimeout = 5_000;

  const chromeIdleTtlMs = Math.min(idleMs, 5 * 60_000);
  const sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (!session.active && now - session.lastActivity > idleMs) void closeSession(id, true);
    }
    for (const [ownerKey, entry] of chromeOwnerPool) {
      if (now - entry.lastUsed > chromeIdleTtlMs) {
        chromeOwnerPool.delete(ownerKey);
        void closeUpstream(entry);
      }
    }
  }, Math.min(idleMs, 60_000));
  sweepTimer.unref();

  async function close() {
    gatewayClosing = true;
    clearInterval(sweepTimer);
    oauth.close();
    await recovery.close();
    for (const id of [...sessions.keys()]) await closeSession(id, true);
    await Promise.allSettled([...statelessSessions].map((session) => disposeSession(session)));
    await Promise.allSettled([sharedFsConnecting, ...chromeOwnerConnecting.values()].filter(Boolean));
    const pooled = [sharedFsUpstream, ...chromeOwnerPool.values()].filter(Boolean);
    sharedFsUpstream = null;
    chromeOwnerPool.clear();
    await Promise.allSettled(pooled.map(closeUpstream));
    httpServer.closeIdleConnections?.();
    httpServer.closeAllConnections?.();
    await new Promise((resolve) => httpServer.close(() => resolve()));
    await closeAudit();
  }

  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, resolve);
  });

  return {
    server: httpServer,
    port: httpServer.address().port,
    host,
    mcpPath,
    oauth,
    setIssuer: (next) => oauth.setIssuer(next),
    close,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const instance = await createGatewayServer();
  console.log(
    `READY remote-pc-mcp-gateway http://${instance.host}:${instance.port}${instance.mcpPath} issuer=${instance.oauth.issuer}`,
  );
  const shutdown = async (sig) => {
    await instance.close();
    console.error(`stopped on ${sig}`);
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}

export {
  filterUpstreamTools,
  namespaceTool,
  sanitizeToolSchema,
  splitNamespacedTool,
  validateCommand,
  validateCommandLine,
  validateGitArgs,
  validateWorkspacePath,
};
