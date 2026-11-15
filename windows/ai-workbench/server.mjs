import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const terminal = new Set(["exited", "stopped", "failed", "interrupted"]);
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const STALE = 7 * DAY;
const WAIT_MAX = 15000;
const ROOT_GRACE = 1500;

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const read = (file, fallback = null) => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) { if (e.code === "ENOENT") return fallback; throw e; }
};
function write(file, value) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
}
function required(value, name, max = 512) {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${name} must be a non-empty string (max ${max} chars)`);
  }
  return value;
}
function id(value, name) {
  required(value, name, 80);
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error(`Invalid ${name}`);
  return value;
}
function locked(directory) {
  try {
    const fd = fs.openSync(path.join(directory, "owner.lock"), "r+");
    fs.closeSync(fd);
    return false;
  } catch (e) {
    if (e.code === "ENOENT") return false;
    if (["EBUSY", "EACCES", "EPERM"].includes(e.code)) return true;
    throw e;
  }
}

const str = (description) => ({ type: "string", description });
const tool = (name, description, properties, requiredFields) => ({
  name,
  description,
  inputSchema: { type: "object", properties, required: requiredFields, additionalProperties: false },
});

const contextField = str("Session contextId provided by hook");
export const tools = [
  tool(
    "run_command",
    "Execute a PowerShell 7 command supervised by a Windows Job Object.",
    {
      contextId: contextField,
      taskName: str("Task name on first command in session"),
      name: str("Command label"),
      command: str("PowerShell 7 command body"),
      cwd: str("Windows absolute working directory"),
      requestId: str("Idempotent request ID"),
      waitMs: { type: "integer", minimum: 0, maximum: WAIT_MAX },
      timeoutSeconds: { type: "integer", minimum: 1, maximum: 600 },
      entries: { type: "boolean" },
    },
    ["contextId", "name", "command", "cwd", "requestId"],
  ),
  tool(
    "get_task_status",
    "Query task status, processes, ports, and review revision.",
    {
      contextId: contextField,
      includeReviewed: { type: "boolean" },
      includeFinished: { type: "boolean" },
    },
    ["contextId"],
  ),
  tool(
    "get_command_output",
    "Read incremental stdout/stderr output and exit status for a command.",
    {
      contextId: contextField,
      commandId: str("Command ID"),
      offset: { type: "integer", minimum: 0 },
      maxBytes: { type: "integer", minimum: 1024, maximum: 65536 },
      waitMs: { type: "integer", minimum: 0, maximum: WAIT_MAX },
      entries: { type: "boolean" },
    },
    ["contextId", "commandId"],
  ),
  tool(
    "stop_command",
    "Terminate a command and its entire process tree via Windows Job Object.",
    { contextId: contextField, commandId: str("Command ID") },
    ["contextId", "commandId"],
  ),
  tool(
    "complete_review",
    "Complete resource review using the latest revision.",
    {
      contextId: contextField,
      revision: str("Latest revision from get_task_status"),
      waitingForUser: str("Optional reason when keeping running commands for user confirmation"),
      keep: {
        type: "array",
        items: {
          type: "object",
          properties: { commandId: str("Command ID"), reason: str("Reason to keep running") },
          required: ["commandId", "reason"],
          additionalProperties: false,
        },
      },
    },
    ["contextId", "revision", "keep"],
  ),
];

const legacyTools = new Set(["start_task"]);
const panelTools = new Set(["get_command_output", "stop_command"]);

export const GATEWAY_DELETE_PREFILTER =
  /\b(?:rm|Remove-Item|rmdir|rd|del)\b|Directory\]::Delete|shutil\.rmtree|\bgit\b[\s\S]{0,120}\b(?:reset|clean|restore|checkout)\b|[-/]EncodedCommand\b|\.(?:ps1|sh|py|bat|cmd)(?:$|[\s'";|&)])/i;

function resolveDefaultPwsh() {
  const candidates = [
    process.env.AI_WORKBENCH_PWSH,
    ...(process.env.PATH || "").split(path.delimiter).filter(Boolean)
      .map((directory) => path.join(directory.replace(/^"|"$/g, ""), "pwsh.exe")),
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || "pwsh.exe";
}

export class Workbench {
  constructor({
    root,
    helper,
    pwsh = resolveDefaultPwsh(),
    deleteGuard,
    enableDeleteGuard = process.env.AI_WORKBENCH_ENABLE_DELETE_GUARD !== "0",
  }) {
    fs.mkdirSync(path.resolve(root), { recursive: true });
    this.root = fs.realpathSync.native(path.resolve(root));
    this.helper = path.resolve(helper);
    this.pwsh = pwsh;
    const defaultGuard = path.join(HERE, "delete-guard.ps1");
    this.deleteGuard = enableDeleteGuard ? (deleteGuard ?? process.env.AI_WORKBENCH_DELETE_GUARD ?? defaultGuard) : "";
    this.guardStateDir = path.join(this.root, "delete-guard");
    this.eventsLog = path.join(this.root, "events.jsonl");
    this.starting = new Set();
    this.finals = new Map();
    for (const sub of ["tasks", "commands", "contexts", "sessions"]) {
      fs.mkdirSync(path.join(this.root, sub), { recursive: true });
    }
  }

  recordEvent(event, detail = {}) {
    try {
      fs.appendFileSync(this.eventsLog, `${JSON.stringify({ ts: new Date().toISOString(), event, ...detail })}\n`, "utf8");
    } catch {}
  }

  file(kind, key) { return path.join(this.root, kind, `${id(key, kind)}.json`); }
  task(tagId) { const task = read(this.file("tasks", tagId)); if (!task) throw new Error("Task not found"); return task; }
  context(contextId) { const c = read(this.file("contexts", contextId)); if (!c) throw new Error("Invalid contextId"); return c; }
  directory(commandId) { return path.join(this.root, "commands", id(commandId, "commandId")); }
  tasks() { return fs.readdirSync(path.join(this.root, "tasks")).filter((f) => f.endsWith(".json")).map((f) => read(path.join(this.root, "tasks", f))); }
  saveTask(task) { write(this.file("tasks", task.tagId), task); this.indexAdd(task); }
  sessionTag(sessionKey) { return `t_${digest(["session", sessionKey]).slice(0, 32)}`; }
  indexAdd(task) {
    if (!this.index || !task) return;
    let tags = this.index.get(task.sessionKey);
    if (!tags) this.index.set(task.sessionKey, (tags = new Set()));
    tags.add(task.tagId);
  }

  sessionTasks(sessionKey) {
    if (!this.index) {
      this.index = new Map();
      for (const task of this.tasks()) this.indexAdd(task);
    }
    const tags = new Set(this.index.get(sessionKey) ?? []);
    const result = [];
    tags.add(this.sessionTag(sessionKey));
    for (const tagId of tags) {
      const task = read(this.file("tasks", tagId));
      if (task?.sessionKey === sessionKey) {
        result.push(task);
        this.indexAdd(task);
      } else {
        this.index.get(sessionKey)?.delete(tagId);
      }
    }
    return result;
  }

  state(commandId) {
    let st = this.finals.get(commandId);
    if (!st) {
      st = this.readState(commandId);
      if (terminal.has(st.state) && !st.settling) this.finals.set(commandId, st);
    }
    return st;
  }

  readState(commandId) {
    const dir = this.directory(commandId);
    const st = read(path.join(dir, "status.json"));
    if (st && terminal.has(st.state)) return { ...st, settling: locked(dir) };
    const started = read(path.join(dir, "started.json"));
    if (started && !locked(dir)) {
      return { ...st, commandId, state: "interrupted", processes: [], ports: [], error: "Supervisor exited; Job Object closed", settling: false };
    }
    if (st) return { ...st, stale: Date.now() - Date.parse(st.updatedAt) > 10000 };
    return { commandId, state: started ? "starting" : "queued", processes: [], ports: [] };
  }

  snapshot(tagId, task = this.task(tagId)) {
    const commands = task.commands.map((c) => ({
      ...c,
      ...this.state(c.commandId),
      keepReason: task.review?.keep?.find((k) => k.commandId === c.commandId)?.reason ?? null,
    }));
    const revision = digest([
      task.generation,
      commands.map((c) => [c.commandId, c.state, Boolean(c.settling), Boolean(c.stale), (c.processes ?? []).map((p) => [p.pid, p.startedAt]).sort(), c.ports]),
    ]);
    return {
      ...task,
      commands,
      revision,
      reviewRequired: task.review?.revision !== revision,
      reviewState: task.review?.revision === revision ? "reviewed" : task.waiting?.revision === revision ? "waiting" : "pending",
    };
  }

  brief(snap) {
    return {
      ...(snap.contextOnly ? {} : { tagId: snap.tagId }),
      name: snap.name,
      revision: snap.revision,
      reviewState: snap.reviewState,
      reviewRequired: snap.reviewRequired,
      ...(snap.reviewState === "waiting" ? { waiting: { reason: snap.waiting.reason, at: snap.waiting.at } } : {}),
      commandCount: snap.commands.length,
    };
  }

  commandView(c) {
    const done = terminal.has(c.state) && !c.settling;
    const view = { commandId: c.commandId, requestId: c.requestId, name: c.name, state: c.state, exitCode: c.exitCode ?? null };
    for (const key of ["timedOut", "settling", "stale"]) if (c[key]) view[key] = true;
    if (c.keepReason) view.keepReason = c.keepReason;
    if (c.error) view.error = c.error;
    if (!done) {
      if (c.rootExitedAt) {
        view.rootExitCode = c.rootExitCode ?? null;
        view.rootExitedAt = c.rootExitedAt;
      }
      view.processes = (c.processes ?? []).map((p) => ({ pid: p.pid, parentPid: p.parentPid ?? null, name: p.name }));
      view.ports = c.ports ?? [];
    }
    return view;
  }

  commandReply(c) {
    const { requestId, name, ...view } = this.commandView(c);
    return view;
  }

  view(snap, includeFinished = false) {
    return {
      ...this.brief(snap),
      commands: snap.commands.filter((c) => includeFinished || !terminal.has(c.state) || c.settling).map((c) => this.commandView(c)),
    };
  }

  status({ history = false, tagId = null, now = Date.now() } = {}) {
    const tasks = [];
    let total = 0;
    let selected = null;
    for (const task of this.tasks()) {
      const snap = this.snapshot(task.tagId, task);
      total += 1;
      if (snap.tagId === tagId) selected = snap;
      const running = snap.commands.some((c) => !terminal.has(c.state));
      const lastAt = Math.max(...[snap.createdAt, snap.review?.at, snap.waiting?.at, ...snap.commands.map((c) => c.createdAt)].map((v) => Date.parse(v) || 0));
      const active = snap.reviewState !== "reviewed" || running || Boolean(snap.review?.keep?.length);
      if (history || active || now - lastAt < DAY) {
        tasks.push({
          tagId: snap.tagId,
          name: snap.name,
          agent: snap.agent,
          createdAt: snap.createdAt,
          lastAt: new Date(lastAt).toISOString(),
          reviewState: snap.reviewState,
          reviewRequired: snap.reviewRequired,
          running,
          commandCount: snap.commands.length,
        });
      }
    }
    return { ok: true, pid: process.pid, total, tasks, selected };
  }

  prune({ now = Date.now(), reviewedAgeMs = DAY } = {}) {
    const result = { at: new Date(now).toISOString(), archivedTasks: 0, archivedCommands: 0, errors: [] };
    write(path.join(this.root, "prune-last.json"), result);
    return result;
  }

  dispatch(commandId) {
    if (this.starting.has(commandId)) return;
    const dir = this.directory(commandId);
    if (read(path.join(dir, "started.json"))) return;
    this.starting.add(commandId);
    const child = spawn(this.helper, [dir], { windowsHide: true, detached: true, stdio: "ignore" });
    child.once("error", (e) => {
      this.starting.delete(commandId);
      write(path.join(dir, "status.json"), { commandId, state: "failed", error: e.message, processes: [], ports: [] });
    });
    child.once("exit", () => this.starting.delete(commandId));
    child.unref();
  }

  recover() {
    for (const task of this.tasks()) {
      for (const c of task.commands) {
        if (this.state(c.commandId).state === "queued") this.dispatch(c.commandId);
      }
    }
  }

  sessionOf(contextId) {
    const c = this.context(contextId);
    const session = read(this.file("sessions", c.sessionKey));
    if (!session) throw new Error("Session for contextId does not exist");
    return session;
  }

  async callInSession(name, args) {
    const session = this.sessionOf(args.contextId);
    if (name === "get_task_status") {
      const snaps = this.sessionTasks(session.sessionKey).map((t) => this.snapshot(t.tagId, t));
      return { tasks: snaps.filter((s) => args.includeReviewed || s.reviewState !== "reviewed").map((s) => this.view(s, Boolean(args.includeFinished))) };
    }
    if (name === "run_command") {
      const tagId = this.sessionTag(session.sessionKey);
      let task = read(this.file("tasks", tagId));
      if (!task) {
        const title = required(args.taskName || "Gateway Task", "taskName", 120).trim();
        task = {
          tagId,
          name: title,
          contextId: session.contextId,
          sessionKey: session.sessionKey,
          agent: session.agent,
          createdAt: new Date().toISOString(),
          generation: 0,
          commands: [],
          review: null,
          contextOnly: true,
        };
      }
      return this.runCommand(task, args);
    }
    const tasks = this.sessionTasks(session.sessionKey);
    if (name === "complete_review") {
      const task =
        tasks.find((t) => this.snapshot(t.tagId, t).revision === args.revision) ??
        this.tasks().find((t) => t && this.snapshot(t.tagId, t).revision === args.revision);
      if (!task) throw new Error("Resource state changed; query get_task_status again before complete_review");
      return this.completeReview(task, args);
    }
    const task =
      tasks.find((t) => t.commands.some((c) => c.commandId === args.commandId)) ??
      this.tasks().find((t) => t?.commands.some((c) => c.commandId === args.commandId));
    if (!task) throw new Error("commandId not found");
    return this.commandAction(name, task.commands.find((c) => c.commandId === args.commandId), args);
  }

  async call(name, args, { panel = false } = {}) {
    if (!panel && args.contextId !== undefined && args.tagId === undefined && name !== "start_task") {
      return this.callInSession(name, args);
    }
    if (name === "start_task") {
      const context = this.context(args.contextId);
      const taskTitle = required(args.name, "name", 120).trim();
      const tagId = this.sessionTag(context.sessionKey);
      const existing = read(this.file("tasks", tagId));
      if (existing?.contextOnly) throw new Error("Session task accepts contextId only");
      if (!existing) {
        this.saveTask({
          tagId,
          name: taskTitle,
          contextId: context.contextId,
          sessionKey: context.sessionKey,
          agent: context.agent,
          createdAt: new Date().toISOString(),
          generation: 0,
          commands: [],
          review: null,
        });
      } else if (existing.contextId !== context.contextId) {
        this.saveTask({ ...existing, contextId: context.contextId });
      }
      return this.brief(this.snapshot(tagId));
    }
    if (args.tagId === undefined) throw new Error("contextId is required");
    const task = this.task(args.tagId);
    if (task.contextOnly && !panel) throw new Error("Task accepts contextId only");
    if (name === "get_task_status") return this.view(this.snapshot(task.tagId, task), Boolean(args.includeFinished));
    if (name === "run_command") return this.runCommand(task, args);
    if (name === "complete_review") return this.completeReview(task, args);
    const row = task.commands.find((c) => c.commandId === args.commandId);
    if (!row) throw new Error("commandId does not belong to tagId");
    return this.commandAction(name, row, args);
  }

  async runCommand(task, args) {
    const key = required(args.requestId, "requestId", 160);
    const command = required(args.command, "command", 256 * 1024);
    const cwd = required(args.cwd, "cwd", 4096);
    const title = required(args.name, "name", 160);
    if (!path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error("cwd must be an existing Windows absolute directory");
    const timeoutSeconds = args.timeoutSeconds;
    if (timeoutSeconds !== undefined && (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 600)) {
      throw new Error("timeoutSeconds must be an integer 1..600");
    }
    const fingerprint = digest(timeoutSeconds === undefined ? [command, cwd, title] : [command, cwd, title, timeoutSeconds]);
    let row = task.commands.find((c) => c.requestId === key);
    if (row && row.fingerprint !== fingerprint) throw new Error("requestId already used for a different command");
    if (!row) {
      const session = read(this.file("sessions", task.sessionKey));
      if (!session) throw new Error("Session does not exist");
      task.contextId = session.contextId;
      task.turnId = session.turnId;
      if (!fs.existsSync(this.helper) || !fs.existsSync(this.pwsh)) {
        throw new Error(`WorkbenchJob helper (${this.helper}) or PowerShell (${this.pwsh}) is missing`);
      }
      if (this.deleteGuard && GATEWAY_DELETE_PREFILTER.test(command)) {
        await this.checkDeleteGuard(command);
      }
      const commandId = `c_${randomUUID()}`;
      const dir = this.directory(commandId);
      fs.mkdirSync(dir);
      write(path.join(dir, "spec.json"), { commandId, command, cwd, pwsh: this.pwsh, timeoutSeconds });
      row = { commandId, requestId: key, fingerprint, name: title, command, cwd, timeoutSeconds, createdAt: new Date().toISOString() };
      task.commands.push(row);
      task.generation += 1;
      task.review = null;
      this.saveTask(task);
      this.dispatch(commandId);
    }
    await this.wait(row.commandId, Math.min(Math.max(args.waitMs ?? 1000, 0), WAIT_MAX), true);
    const st = this.state(row.commandId);
    const output = this.output(row.commandId, 0, 16384, Boolean(args.entries));
    if (terminal.has(st.state) && !st.settling && !output.hasMore) delete output.nextOffset;
    return { ...this.commandReply({ ...row, ...st }), output };
  }

  checkDeleteGuard(command) {
    if (!fs.existsSync(this.deleteGuard)) {
      throw new Error("[Delete Guard] Guard script is missing; blocked by fail-closed policy");
    }
    return new Promise((resolve, reject) => {
      const child = spawn(
        this.pwsh,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", this.deleteGuard, "-Flavor", "antigravity", "-StateDir", this.guardStateDir],
        {
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill(); }, 8000);
      child.stdout.on("data", (b) => { stdout = (stdout + b).slice(-16384); });
      child.stderr.on("data", (b) => { stderr = (stderr + b).slice(-4096); });
      child.on("error", (e) => { clearTimeout(timer); reject(new Error(`Delete guard failed: ${e.message}`)); });
      child.stdin.on("error", () => {});
      child.on("close", () => {
        clearTimeout(timer);
        if (timedOut) return reject(new Error("Delete guard timed out"));
        let parsed = null;
        try { parsed = JSON.parse(stdout.trim()); } catch {}
        if (parsed?.decision === "allow") return resolve();
        const reason = parsed?.reason || stderr.trim() || "Blocked by delete guard";
        this.recordEvent("delete_guard_blocked", {
          commandPreview: String(command).replace(/\s+/g, " ").slice(0, 180),
          reason: String(reason).slice(0, 300),
        });
        reject(new Error(reason));
      });
      child.stdin.end(JSON.stringify({ command }));
    });
  }

  completeReview(task, args) {
    const snapshot = this.snapshot(task.tagId, task);
    if (args.revision !== snapshot.revision) throw new Error("Resource state changed; query get_task_status again");
    if (!Array.isArray(args.keep)) throw new Error("keep must be an array");
    if (args.waitingForUser) required(args.waitingForUser, "waitingForUser", 2000);
    if (args.waitingForUser && snapshot.commands.some((c) => !terminal.has(c.state) || c.settling)) {
      const session = read(this.file("sessions", task.sessionKey));
      task.waiting = { contextId: session.contextId, turnId: session.turnId, revision: snapshot.revision, reason: args.waitingForUser, at: new Date().toISOString() };
      this.saveTask(task);
      return this.brief(this.snapshot(task.tagId));
    }
    const seen = new Set();
    for (const k of args.keep) {
      if (seen.has(k.commandId)) throw new Error("Duplicate keep entry");
      seen.add(k.commandId);
      required(k.reason, "reason", 2000);
      if (!snapshot.commands.some((c) => c.commandId === k.commandId && c.state === "running")) {
        throw new Error("Only running commands of this task may be kept");
      }
    }
    for (const c of snapshot.commands) {
      if (c.stale || c.settling || ["queued", "starting"].includes(c.state)) throw new Error("Command state is still settling");
      if (!terminal.has(c.state) && !seen.has(c.commandId)) throw new Error(`Command ${c.commandId} is still running; stop it or specify keep reason`);
    }
    task.waiting = null;
    task.review = { revision: snapshot.revision, keep: args.keep, at: new Date().toISOString(), ...(args.waitingForUser ? { note: args.waitingForUser } : {}) };
    this.saveTask(task);
    return this.brief(this.snapshot(task.tagId));
  }

  async commandAction(name, row, args) {
    if (name === "get_command_output") {
      await this.wait(row.commandId, Math.min(Math.max(args.waitMs ?? 0, 0), WAIT_MAX), true);
      const { processes, ports, ...view } = this.commandReply({ ...row, ...this.state(row.commandId) });
      return { ...view, ...this.output(row.commandId, args.offset ?? 0, args.maxBytes ?? 16384, Boolean(args.entries)) };
    }
    if (name === "stop_command") {
      const st = this.state(row.commandId);
      if (!terminal.has(st.state)) write(path.join(this.directory(row.commandId), "stop.json"), { commandId: row.commandId, requestedAt: new Date().toISOString() });
      await this.wait(row.commandId, 10000);
      const result = this.state(row.commandId);
      if (!terminal.has(result.state) || result.settling) throw new Error("Stop not yet confirmed; poll commandId");
      return this.commandReply({ ...row, ...result });
    }
    throw new Error("Unknown tool");
  }

  async wait(commandId, ms, untilRoot = false) {
    const rootAlreadyExited = Boolean(this.state(commandId).rootExitedAt);
    let rootSeen = 0;
    for (const end = Date.now() + ms; Date.now() < end;) {
      const st = this.state(commandId);
      if (terminal.has(st.state) && !st.settling) return;
      if (untilRoot && !rootAlreadyExited && st.rootExitedAt) {
        rootSeen ||= Date.now();
        if (Date.now() - rootSeen >= ROOT_GRACE) return;
      }
      await delay(Math.min(100, Math.max(1, end - Date.now())));
    }
  }

  output(commandId, offset, maxBytes, withEntries = false) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("offset must be a non-negative integer");
    const clampedMax = Math.min(Math.max(maxBytes, 1024), 65536);
    const dir = this.directory(commandId);
    const log = path.join(dir, "output.jsonl");
    let base = 0;
    try { base = Number(fs.readFileSync(path.join(dir, "output.base"), "utf8")); } catch (e) { if (e.code !== "ENOENT") throw e; }
    let fd;
    try { fd = fs.openSync(log, "r"); }
    catch (e) { if (e.code === "ENOENT") return { text: "", nextOffset: base, ...(offset < base ? { truncated: true } : {}) }; throw e; }
    try {
      const size = fs.fstatSync(fd).size;
      const head = Buffer.alloc(Math.min(size, 128));
      fs.readSync(fd, head, 0, head.length, 0);
      if (head.toString("utf8").startsWith('{"logBase":')) {
        const newline = head.indexOf(10);
        if (newline < 0) return { text: "", nextOffset: offset, hasMore: true };
        base = JSON.parse(head.subarray(0, newline).toString("utf8")).logBase;
      }
      const start = Math.max(offset - base, 0);
      const buffer = Buffer.alloc(Math.min(clampedMax + 65536, Math.max(size - start, 0)));
      const n = fs.readSync(fd, buffer, 0, buffer.length, start);
      let end = buffer.subarray(0, Math.min(n, clampedMax)).lastIndexOf(10) + 1;
      if (!end) end = buffer.subarray(0, n).indexOf(10) + 1;
      const entries = buffer.subarray(0, end).toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.stream);
      const stderr = entries.filter((e) => e.stream === "stderr").map((e) => e.text).join("");
      return {
        text: entries.map((e) => e.text).join(""),
        ...(stderr ? { stderr } : {}),
        ...(withEntries ? { entries } : {}),
        nextOffset: base + start + end,
        ...(offset < base ? { truncated: true } : {}),
        ...(start + end < size ? { hasMore: true } : {}),
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  hook(event) {
    const agent = required(event.agent, "agent", 64);
    const sessionId = required(event.sessionId, "sessionId", 512);
    const sessionKey = `s_${digest([agent, sessionId]).slice(0, 32)}`;
    const file = this.file("sessions", sessionKey);
    let session = read(file);
    if (event.phase === "lookup") return { contextId: session?.contextId ?? null };
    if (event.phase === "begin" || event.phase === "session") {
      const newTurn = event.phase === "begin" && !(event.continuation && session);
      const turn = newTurn ? required(event.turnId, "turnId", 512) : session?.turnId ?? null;
      if (!session || session.turnId !== turn) {
        const contextId = session?.contextId ?? `x_${digest([sessionKey]).slice(0, 32)}`;
        session = { sessionKey, contextId, turnId: turn, agent, updatedAt: new Date().toISOString() };
        write(this.file("contexts", contextId), session);
        write(file, session);
      }
      return { contextId: session.contextId };
    }
    if (event.phase === "bind") {
      if (!session) throw new Error("Session not initialized");
      const alias = id(event.contextId, "contextId");
      const aliasFile = this.file("contexts", alias);
      const previous = read(aliasFile);
      if (previous && previous.contextId !== session.contextId) throw new Error("contextId already bound to another session");
      write(aliasFile, session);
      return { contextId: session.contextId };
    }
    if (!session) return { required: false, tasks: [] };
    if ((event.contextId && event.contextId !== session.contextId) || (event.turnId && event.turnId !== session.turnId)) {
      return { required: false, stale: true, tasks: [] };
    }
    const pending = [];
    for (const task of this.sessionTasks(sessionKey)) {
      const snap = this.snapshot(task.tagId, task);
      if (!snap.reviewRequired) continue;
      if (snap.commands.every((c) => terminal.has(c.state) && !c.settling)) {
        this.saveTask({ ...task, waiting: null, review: { revision: snap.revision, keep: [], at: new Date().toISOString(), auto: true } });
        continue;
      }
      if (!(task.waiting?.turnId === session.turnId && task.waiting?.revision === snap.revision)) {
        pending.push(snap);
      }
    }
    return {
      contextId: session.contextId,
      required: pending.length > 0,
      tasks: pending.map((t) => ({
        ...(t.contextOnly ? {} : { tagId: t.tagId }),
        name: t.name,
        revision: t.revision,
        commands: t.commands.filter((c) => !terminal.has(c.state) || c.settling).map((c) => this.commandView(c)),
      })),
    };
  }
}

export function createServer(workbench, token) {
  const send = (res, status, value) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    res.end(value === undefined ? undefined : JSON.stringify(value));
  };
  const server = http.createServer(async (req, res) => {
    try {
      const received = Buffer.from(req.headers.authorization ?? "");
      const expected = Buffer.from(`Bearer ${token}`);
      if (req.headers.origin || received.length !== expected.length || !timingSafeEqual(received, expected)) {
        return send(res, 401, { error: "unauthorized" });
      }
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        return send(res, 200, { ok: true, name: "ai-workbench", pid: process.pid, root: workbench.root });
      }
      if (req.method === "GET" && url.pathname === "/status") {
        return send(res, 200, workbench.status({ history: url.searchParams.get("history") === "1", tagId: url.searchParams.get("tagId") }));
      }
      if (req.method === "POST" && url.pathname === "/prune") return send(res, 200, workbench.prune({ reviewedAgeMs: 0 }));
      if (req.method === "DELETE" && url.pathname === "/mcp") return send(res, 204);
      if (req.method !== "POST" || !["/mcp", "/hook", "/panel"].includes(url.pathname)) {
        return send(res, 405, { error: "method not allowed" });
      }
      let bytes = 0;
      const chunks = [];
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) return send(res, 413, { error: "request too large" });
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (url.pathname === "/hook") return send(res, 200, workbench.hook(body));
      if (url.pathname === "/panel") {
        if (body.method !== "tools/call" || !panelTools.has(body.params?.name)) {
          return send(res, 400, { error: "Panel supports get_command_output and stop_command only" });
        }
        try {
          return send(res, 200, {
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: JSON.stringify(await workbench.call(body.params.name, body.params.arguments ?? {}, { panel: true })) }] },
          });
        } catch (e) {
          return send(res, 200, { jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: e.message }] } });
        }
      }
      if (body.id === undefined) return send(res, 202);
      let result;
      if (body.method === "initialize") {
        result = {
          protocolVersion: body.params?.protocolVersion ?? "2025-03-26",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "ai-workbench", version: "1.0.0" },
          instructions: "Windows PowerShell 7 Workbench supervised by Job Object.",
        };
      } else if (body.method === "ping") result = {};
      else if (body.method === "tools/list") result = { tools };
      else if (body.method === "tools/call") {
        try {
          if (!tools.some((t) => t.name === body.params?.name) && !legacyTools.has(body.params?.name)) throw new Error("Unknown tool");
          result = { content: [{ type: "text", text: JSON.stringify(await workbench.call(body.params.name, body.params.arguments ?? {})) }] };
        } catch (e) {
          result = { isError: true, content: [{ type: "text", text: e.message }] };
        }
      } else {
        return send(res, 200, { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } });
      }
      send(res, 200, { jsonrpc: "2.0", id: body.id, result });
    } catch (e) {
      if (!res.headersSent) send(res, 400, { error: e.message });
    }
  });
  server.requestTimeout = 15000;
  server.on("clientError", (_error, socket) => socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"));
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (key, fallback) => {
    const i = process.argv.indexOf(key);
    return i < 0 ? fallback : process.argv[i + 1];
  };
  const root = path.resolve(arg("--root", path.join(HERE, "state")));
  fs.mkdirSync(root, { recursive: true });
  const tokenFile = path.join(root, "token");
  const explicitToken = arg("--token", process.env.AI_WORKBENCH_TOKEN || "");
  if (explicitToken) {
    fs.writeFileSync(tokenFile, explicitToken, { mode: 0o600 });
  } else if (!fs.existsSync(tokenFile)) {
    fs.writeFileSync(tokenFile, randomUUID() + randomUUID(), { mode: 0o600, flag: "wx" });
  }
  const wb = new Workbench({
    root,
    helper: arg("--helper", path.join(HERE, "bin", "WorkbenchJob.exe")),
    pwsh: arg("--pwsh", undefined),
    enableDeleteGuard: !process.argv.includes("--disable-delete-guard") && process.env.AI_WORKBENCH_ENABLE_DELETE_GUARD !== "0",
  });
  const server = createServer(wb, fs.readFileSync(tokenFile, "utf8").trim());
  const port = Number(arg("--port", "27623"));
  server.listen(port, "127.0.0.1", () => {
    wb.recover();
    console.log(`READY ai-workbench http://127.0.0.1:${port}`);
  });
  server.on("error", (e) => {
    console.error(e.message);
    process.exitCode = e.code === "EADDRINUSE" ? 98 : 1;
  });
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      server.closeAllConnections?.();
      server.close(() => process.exit(0));
    });
  }
}
