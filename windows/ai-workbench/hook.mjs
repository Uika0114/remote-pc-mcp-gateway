#!/usr/bin/env node
// Optional Local CLI Session & Resource Review Hook for AI Workbench
// Supports Claude Code, OpenAI Codex CLI, Google Gemini CLI, Antigravity, Cursor, and Windsurf.
// Opt-in only: not installed into global CLI configs unless configured by the user.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const arg = (key, fallback) => {
  const i = process.argv.indexOf(key);
  return i < 0 ? fallback : process.argv[i + 1];
};
const agent = arg("--agent", "codex");
const endpoint = arg("--url", "http://127.0.0.1:18623");
const root = arg("--state", path.join(os.homedir(), ".remote-pc-mcp-gateway", "cli-hooks"));
const tokenFile = arg("--token-file", path.join(path.dirname(fileURLToPath(import.meta.url)), "state", "token"));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const prefix = "[AI Workbench Review]";

let localFile;
let state = {};
let eventName = "";
let isAgy = false;

function replaceFile(temp, file) {
  for (let i = 1; ; i += 1) {
    try {
      fs.renameSync(temp, file);
      return;
    } catch (error) {
      if (!["EPERM", "EACCES", "EBUSY"].includes(error.code) || i >= 6) {
        try { fs.unlinkSync(temp); } catch {}
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * i);
    }
  }
}

function save() {
  if (!localFile) return;
  const temp = `${localFile}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state));
  replaceFile(temp, localFile);
}

function emit(value) {
  process.stdout.write(JSON.stringify(value));
}

function block(reason) {
  if (agent === "windsurf") {
    process.stderr.write(reason);
    process.exitCode = 2;
  } else if (eventName === "PreToolUse") {
    emit(
      isAgy
        ? { decision: "deny", reason }
        : { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } },
    );
  } else if (isAgy && ["SessionStart", "PreInvocation"].includes(eventName)) {
    emit({ injectSteps: [{ systemMessage: { systemMessage: reason } }] });
  } else if (isAgy) {
    emit({ decision: "continue", reason });
  } else {
    emit({ decision: agent === "gemini" ? "deny" : "block", reason });
  }
}

async function request(body) {
  const token = fs.readFileSync(tokenFile, "utf8").trim();
  let last;
  for (let i = 0; i < 2; i += 1) {
    try {
      const response = await fetch(`${endpoint}/hook`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(3500),
      });
      const value = await response.json();
      if (!response.ok) throw new Error(value.error ?? `HTTP ${response.status}`);
      return value;
    } catch (error) {
      last = error;
    }
  }
  throw last;
}

try {
  const chunks = [];
  let bytes = 0;
  for await (const c of process.stdin) {
    bytes += c.length;
    if (bytes > 8 * 1024 * 1024) throw new Error("hook input too large");
    chunks.push(c);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, ""));
  isAgy = Boolean(input.conversationId);
  const inferredAgyEvent = isAgy
    ? input.toolCall
      ? "PreToolUse"
      : input.terminationReason !== undefined || input.executionNum !== undefined || input.finalModelOutput !== undefined || input.fullyIdle !== undefined
        ? "Stop"
        : input.invocationNum !== undefined || input.initialNumSteps !== undefined
          ? "PreInvocation"
          : "SessionStart"
    : "";
  const event = (input.hook_event_name ?? input.agent_action_name ?? arg("--event", "")) || inferredAgyEvent;
  eventName = event;
  const sessionId = input.session_id ?? input.sessionId ?? input.trajectory_id ?? input.conversationId;
  if (!sessionId) throw new Error("missing session identifier");

  fs.mkdirSync(root, { recursive: true });
  localFile = path.join(root, `${hash(`${agent}:${sessionId}`)}.json`);
  if (fs.existsSync(localFile)) state = JSON.parse(fs.readFileSync(localFile, "utf8"));

  const guide = (contextId) =>
    `AI Workbench session contextId=${contextId} (persistent across turns). Pass this contextId when calling ai-workbench tools (pass taskName on the first run_command). Cleanly exited commands auto-review at turn end; stop any unneeded background processes before finishing.`;

  if (event === "SessionStart") {
    const result = await request({ agent, sessionId, phase: "session" });
    state = { ...state, contextId: result.contextId };
    save();
    if (isAgy) emit({ injectSteps: [{ systemMessage: { systemMessage: guide(result.contextId) } }] });
    else emit({ hookSpecificOutput: { hookEventName: event, additionalContext: guide(result.contextId) } });
  } else if (["UserPromptSubmit", "BeforeAgent", "pre_user_prompt", "PreInvocation"].includes(event)) {
    if (isAgy && Number(input.invocationNum ?? 0) > 0) {
      emit({});
      process.exit(0);
    }
    const continuation = Boolean(input.stop_hook_active);
    const nativeTurnId = input.turn_id ?? input.execution_id ?? input.executionId;
    const turnId = continuation && state.turnId ? state.turnId : String(nativeTurnId ?? randomUUID());
    const result = await request({ agent, sessionId, turnId, phase: "begin", continuation });
    state = {
      ...state,
      contextId: result.contextId,
      turnId,
      nativeTurnId,
      beganAt: input.timestamp ?? new Date().toISOString(),
      ...(!continuation ? { failureReported: false, blockedFingerprint: null, blocks: 0, totalBlocks: 0 } : {}),
    };
    save();
    const text = guide(result.contextId);
    if (agent === "windsurf" || agent === "kiro") process.stdout.write(text);
    else if (isAgy) emit(continuation ? {} : { injectSteps: [{ systemMessage: { systemMessage: text } }] });
    else emit({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });
  } else if (["PreToolUse", "pre_mcp_tool_use"].includes(event)) {
    if (isAgy) emit({ decision: "allow" });
  } else if (["Stop", "AfterAgent", "post_cascade_response"].includes(event)) {
    const result = await request({ agent, sessionId, contextId: state.contextId, turnId: state.turnId, phase: "complete" });
    if (result.required) {
      const fingerprint = hash(JSON.stringify(result.tasks));
      const count = state.blockedFingerprint === fingerprint ? (state.blocks ?? 0) + 1 : 1;
      const canBlock = (state.totalBlocks ?? 0) < 2 && count <= 2;
      state.blockedFingerprint = fingerprint;
      state.blocks = count;
      if (canBlock && agent !== "windsurf") state.totalBlocks = (state.totalBlocks ?? 0) + 1;
      save();
      const describe = (c) => `${c.name} (commandId=${c.commandId}, pids=${(c.processes ?? []).map((p) => `${p.name}:${p.pid}`).join(",") || "none"})`;
      const reason = `${prefix} Active background Workbench commands still need review: ${result.tasks
        .map((t) => `${t.name} (revision=${t.revision}): ${(t.commands ?? []).map(describe).join("; ")}`)
        .join("; ")}. Stop unneeded commands via stop_command or call complete_review with keep reasons.`;
      if (canBlock && agent !== "windsurf") block(reason);
      else emit({ systemMessage: "AI Workbench review still pending; check active tasks." });
    } else {
      state.blocks = 0;
      save();
      if (agent === "codex" || isAgy) emit({});
    }
  }
} catch (error) {
  if (!state.failureReported && (state.totalBlocks ?? 0) < 2) {
    state.failureReported = true;
    state.totalBlocks = (state.totalBlocks ?? 0) + 1;
    try { save(); } catch {}
    block(`${prefix} Unable to verify Workbench resources: ${error.message}`);
  } else if (isAgy) {
    emit(eventName === "PreToolUse" ? { decision: "allow" } : {});
  } else {
    emit({ systemMessage: "AI Workbench unavailable; resource review pending." });
  }
}
