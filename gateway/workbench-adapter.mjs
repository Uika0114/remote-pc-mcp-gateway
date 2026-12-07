import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const TERMINAL_STATES = new Set(["exited", "stopped", "failed", "interrupted"]);
const UUID_RE = /^[a-f0-9-]{36}$/;

const jsonResult = (value, isError = false, terminalResult = false) => {
  const out = {
    content: [{ type: "text", text: JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  };
  if (terminalResult) Object.defineProperty(out, "terminalResult", { value: true });
  return out;
};

const psQuote = (value) => "'" + String(value).replaceAll("'", "''") + "'";

export const workbenchTools = [
  {
    name: "workbench_status",
    description: "Inspect the gateway command and its Windows process tree before review. Use task_id returned by run_command or Git tools.",
    inputSchema: {
      type: "object",
      properties: { task_id: { type: "string" } },
      required: ["task_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "workbench_stop",
    description: "Stop only this gateway command and its child process tree. Disconnection alone does not justify stopping a user task.",
    inputSchema: {
      type: "object",
      properties: { task_id: { type: "string" } },
      required: ["task_id"],
      additionalProperties: false,
    },
  },
  {
    name: "workbench_review",
    description: "After inspecting status and confirming this command has no remaining processes or ports, complete review using the latest revision.",
    inputSchema: {
      type: "object",
      properties: { task_id: { type: "string" }, revision: { type: "string" } },
      required: ["task_id", "revision"],
      additionalProperties: false,
    },
  },
];

export function createWorkbenchAdapter({ url, token, instance = "local-pc" }) {
  const base = String(url || "http://127.0.0.1:27623/mcp").replace(/\/mcp\/?$/, "").replace(/\/$/, "");
  const sessionIdOf = (taskId, owner) => createHash("sha256").update(JSON.stringify([instance, owner, taskId])).digest("hex");

  async function request(route, payload, signal) {
    if (!token) throw new Error("AI_WORKBENCH_TOKEN is not configured");
    const response = await fetch(base + route, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.any([AbortSignal.timeout(15000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`WORKBENCH HTTP ${response.status}`);
    }
    const data = await response.json();
    if (data.error) throw new Error(data.error.message || "Workbench error");
    return data;
  }

  async function call(name, args, signal) {
    const data = (await request("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, signal)).result;
    const text = (data?.content || [])
      .filter((x) => x.type === "text")
      .map((x) => x.text)
      .join("\n");
    if (data?.isError) throw new Error(text);
    return JSON.parse(text);
  }

  async function contextOf(taskId, owner, signal, create = false) {
    if (!UUID_RE.test(taskId) || !owner) throw new Error("Invalid gateway task identity");
    const sessionId = sessionIdOf(taskId, owner);
    const context = await request("/hook", { phase: create ? "begin" : "lookup", agent: "mcp-gateway", sessionId, turnId: taskId }, signal);
    if (!context.contextId) throw new Error("Unknown command for this owner");
    return context.contextId;
  }

  async function locate(taskId, owner, signal) {
    const contextId = await contextOf(taskId, owner, signal);
    const { tasks } = await call("get_task_status", { contextId, includeReviewed: true, includeFinished: true }, signal);
    const task = tasks.find((t) => t.commands.some((c) => c.requestId === taskId));
    if (!task) throw new Error("Unknown command for this owner");
    return { ...task, contextId };
  }

  async function finalizeCompleted({ taskId, owner, contextId, commandId, state, exitCode, timedOut, stdout, stderr, truncated }, signal) {
    let reviewRequired = true;
    if (state === "exited" && !timedOut) {
      const completeHook = await request(
        "/hook",
        { phase: "complete", agent: "mcp-gateway", sessionId: sessionIdOf(taskId, owner), contextId, turnId: taskId },
        signal,
      );
      reviewRequired = Boolean(completeHook?.required);
    }
    return jsonResult(
      {
        status: "completed",
        task_id: taskId,
        command_id: commandId,
        state,
        exitCode,
        timedOut: timedOut || false,
        stdout,
        stderr,
        truncated,
        review_required: reviewRequired,
        ...(reviewRequired ? { next_action: "Call workbench_status, inspect resources, then workbench_review with the latest revision." } : {}),
      },
      state !== "exited" || exitCode !== 0,
      true,
    );
  }

  async function poll(taskId, timeout, signal, owner, known = null) {
    let contextId = known?.contextId;
    let command = known?.commandId ? { commandId: known.commandId } : null;
    if (!contextId || !command) {
      const task = await locate(taskId, owner, signal);
      contextId = task.contextId;
      command = task.commands.find((x) => x.requestId === taskId);
    }
    if (!command) {
      return jsonResult({
        status: "needs_review",
        task_id: taskId,
        message: "No command receipt. Do not replay an uncertain submission.",
      });
    }
    let offset = 0;
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let last;
    const append = (value, extra) => {
      if (value.length + extra.length > 1024 * 1024) truncated = true;
      return (value + extra).slice(0, 1024 * 1024);
    };
    const deadline = Date.now() + timeout * 1000 + 20000;
    do {
      last = await call(
        "get_command_output",
        { contextId, commandId: command.commandId, offset, maxBytes: 65536, waitMs: 2500, entries: true },
        signal,
      );
      offset = last.nextOffset;
      truncated ||= last.truncated;
      for (const entry of last.entries || []) {
        if (entry.stream === "stderr") stderr = append(stderr, entry.text);
        else stdout = append(stdout, entry.text);
      }
      if (TERMINAL_STATES.has(last.state) && !last.settling && !last.hasMore) {
        return finalizeCompleted(
          {
            taskId,
            owner,
            contextId,
            commandId: command.commandId,
            state: last.state,
            exitCode: last.exitCode,
            timedOut: last.timedOut,
            stdout,
            stderr,
            truncated,
          },
          signal,
        );
      }
      if (!last.hasMore) await delay(80, undefined, { signal });
    } while (Date.now() < deadline);
    throw new Error("WORKBENCH connection recovery timed out");
  }

  return {
    poll,
    async run({ commandLine, exec, args, cwd, timeout, signal, commandId, owner }) {
      const contextId = await contextOf(commandId, owner, signal, true);
      const command = commandLine || `& ${[exec, ...args].map(psQuote).join(" ")}; exit $LASTEXITCODE`;
      const inlineWaitMs = Math.min(1500, Math.max(200, Math.floor((Number(timeout) || 30) * 500)));
      const first = await call(
        "run_command",
        {
          contextId,
          taskName: "网关远程命令",
          requestId: commandId,
          name: "网关远程命令",
          command,
          cwd,
          timeoutSeconds: timeout,
          waitMs: inlineWaitMs,
          entries: true,
        },
        signal,
      );
      if (first?.commandId && TERMINAL_STATES.has(first.state) && !first.settling && !first.output?.hasMore) {
        let stdout = "";
        let stderr = "";
        let truncated = Boolean(first.output?.truncated);
        const append = (value, extra) => {
          if (value.length + extra.length > 1024 * 1024) truncated = true;
          return (value + extra).slice(0, 1024 * 1024);
        };
        for (const entry of first.output?.entries || []) {
          if (entry.stream === "stderr") stderr = append(stderr, entry.text);
          else stdout = append(stdout, entry.text);
        }
        return finalizeCompleted(
          {
            taskId: commandId,
            owner,
            contextId,
            commandId: first.commandId,
            state: first.state,
            exitCode: first.exitCode,
            timedOut: first.timedOut,
            stdout,
            stderr,
            truncated,
          },
          signal,
        );
      }
      return poll(commandId, timeout, signal, owner, first?.commandId ? { contextId, commandId: first.commandId } : null);
    },
    async manage(name, args, owner, signal) {
      const task = await locate(args.task_id, owner, signal);
      const command = task.commands.find((x) => x.requestId === args.task_id);
      if (!command) throw new Error("Unknown command for this owner");
      if (name === "workbench_status") {
        return jsonResult({
          task_id: args.task_id,
          revision: task.revision,
          reviewRequired: task.reviewRequired,
          state: command.state,
          processes: command.processes,
          ports: command.ports,
          settling: command.settling,
          stale: command.stale,
          exitCode: command.exitCode,
        });
      }
      if (name === "workbench_stop") {
        return jsonResult(await call("stop_command", { contextId: task.contextId, commandId: command.commandId }, signal));
      }
      if (name !== "workbench_review") throw new Error("Unknown workbench tool");
      if (
        !TERMINAL_STATES.has(command.state) ||
        command.settling ||
        command.stale ||
        command.processes?.length ||
        command.ports?.length
      ) {
        throw new Error("Command resources are not yet clear");
      }
      const reviewed = await call("complete_review", { contextId: task.contextId, revision: args.revision, keep: [] }, signal);
      return jsonResult({ task_id: args.task_id, reviewRequired: reviewed.reviewRequired, revision: reviewed.revision });
    },
  };
}
