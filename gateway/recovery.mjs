import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { laneForTool } from "./service-lanes.mjs";

export const RECOVERY_INSTRUCTIONS =
  "Temporary filesystem, Workbench/Git, Chrome MCP and tunnel disconnections are recoverable. " +
  "Do not end the user's task on Not connected, FS_RECOVERING, or a recovering/running response. " +
  "When a tool returns task_id, call wait with that exact task_id repeatedly until a terminal result, then continue the original task. " +
  "Never resubmit the original operation while its task_id is active. " +
  "If status is retry_later without task_id, call wait without task_id, then retry the original call. " +
  "If status is needs_review, inspect the actual result after recovery; never blindly repeat writes, deletes, commands, or browser actions. " +
  "RESPONSE_TOO_LARGE is a size limit: use bounded text reads or a smaller image copy.";

export const waitTool = {
  name: "wait",
  description:
    "Wait for an existing running/recovering tool task, then continue the original user task. Always use the returned task_id; never resubmit an active mutation. Without task_id, wait briefly before retrying a capacity-rejected request.",
  inputSchema: {
    type: "object",
    properties: {
      task_id: { type: "string", maxLength: 80 },
      wait_ms: { type: "integer", minimum: 100, maximum: 20000 },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false },
};

export const recoveringError = (error) =>
  /Not connected|Connection closed|connection.*(?:reset|refused|terminated)|ECONNRESET|ECONNREFUSED|EPIPE|fetch failed|FS_RECOVERING|CMD_RECOVERING|upstream unavailable|socket hang up|HTTP 50[234]|queue (?:is full|wait timed out)|Session not found|session.*expired|Request timed out|Screenshot timed out|aborted due to timeout|connection recovery timed out|backend.*(?:exited|disconnect|deadline)|transport disconnected/i.test(
    String(error?.message || error),
  );

export const resultText = (result) =>
  (result?.content || [])
    .filter((x) => x.type === "text")
    .map((x) => x.text)
    .join("\n");

export const stateResult = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

const DEFAULT_MAX_PER_LANE = Object.freeze({ fs: 80, discovery: 40, git: 32, chrome: 32, cmd: 24 });

export function createRecoveryTasks({
  run,
  audit = async () => {},
  journal,
  shouldJournal = () => true,
  totalMs = 120000,
  waitMs = 18000,
  retryBaseMs = 1000,
  maxActive = 180,
  maxPerLane = DEFAULT_MAX_PER_LANE,
  maxBytes = 32 * 1024 * 1024,
  maxRetained = 256,
  ttlMs = 10 * 60000,
  chromeRetryMs = 30000,
  chromeTotalMs = 1200000,
}) {
  const tasks = new Map();
  let stopped = false;
  const laneLimit = (lane) => (typeof maxPerLane === "object" && maxPerLane !== null ? maxPerLane[lane] ?? 32 : maxPerLane);

  function sweep() {
    const remove = (id, task) => {
      tasks.delete(id);
      if (task?.persistJournal !== false) {
        void journal?.remove(id).catch(() => {});
      }
    };
    for (const [id, task] of tasks) {
      if (task.finished && Date.now() - task.finished > ttlMs) remove(id, task);
    }
    let retained = [...tasks.values()].reduce((sum, task) => sum + (task.bytes || 0), 0);
    for (const [id, task] of tasks) {
      if (retained <= maxBytes && tasks.size <= maxRetained) break;
      if (task.finished) {
        retained -= task.bytes || 0;
        remove(id, task);
      }
    }
  }

  const timer = setInterval(sweep, 30000);
  timer.unref();

  async function execute(task) {
    const deadline = Date.now() + (laneForTool(task.name) === "chrome" ? chromeTotalMs : Math.max(totalMs, task.timeout * 1000 + 20000));
    task.deadline = deadline;
    const deadlineTimer = setTimeout(() => task.abort.abort(new Error("Recovery deadline exceeded")), deadline - Date.now());
    try {
      for (;;) {
        task.attempts += 1;
        try {
          const result = await run(task);
          if (result?.isError && !result.terminalResult && recoveringError(resultText(result))) {
            throw new Error(resultText(result));
          }
          task.result = result;
          break;
        } catch (error) {
          if (error.outcomeUnknown) {
            task.result = stateResult({
              status: "needs_review",
              task_id: task.id,
              tool: task.name,
              message:
                "Connection lost after an operation was sent. Verify its actual filesystem/browser result after recovery before deciding whether another operation is needed. Do not replay blindly.",
            });
            break;
          }
          if (stopped || !recoveringError(error) || Date.now() >= deadline) {
            task.result = {
              ...stateResult({
                status: "failed",
                task_id: task.id,
                tool: task.name,
                message: String(error.message).slice(0, 500),
                attempts: task.attempts,
                progress_preserved: true,
              }),
              isError: true,
            };
            break;
          }
          task.state = "recovering";
          if (!task.persistJournal && journal) {
            task.persistJournal = true;
            await journal.save(task).catch(() => {});
          }
          await audit("tool_recovering", {
            task: task.id,
            tool: task.name,
            attempt: task.attempts,
            error: String(error.message).replace(/https?:\/\/\S+/g, "[endpoint]").slice(0, 300),
          });
          await delay(
            Math.min(
              laneForTool(task.name) === "chrome" ? chromeRetryMs : retryBaseMs * 2 ** Math.min(task.attempts - 1, 3),
              Math.max(1, deadline - Date.now()),
            ),
            undefined,
            { signal: task.abort.signal },
          );
        }
      }
    } catch (error) {
      task.result = { ...stateResult({ status: "failed", message: String(error.message).slice(0, 200) }), isError: true };
    } finally {
      clearTimeout(deadlineTimer);
      task.finished = Date.now();
      task.state = "completed";
      task.args = undefined;
      let bytes = Buffer.byteLength(JSON.stringify(task.result));
      if (bytes > 6 * 1024 * 1024) {
        task.result = {
          ...stateResult({ status: "failed", message: "RESPONSE_TOO_LARGE: read a smaller text range or image copy." }),
          isError: true,
        };
        bytes = 256;
      }
      task.bytes = bytes;
      if (!stopped && task.persistJournal) await journal?.save(task).catch(() => {});
      sweep();
      await audit("recovery_task_complete", {
        task: task.id,
        tool: task.name,
        attempts: task.attempts,
        durationMs: Date.now() - task.created,
        bytes: task.bytes,
        rss: process.memoryUsage().rss,
        ok: !task.result?.isError,
      });
    }
  }

  async function wait(id, owner, duration = waitMs) {
    await initialized;
    const task = tasks.get(id);
    if (!task || task.owner !== owner) {
      return {
        ...stateResult({ status: "failed", message: "Unknown or expired recovery task; do not replay an uncertain mutation." }),
        isError: true,
      };
    }
    let timeout;
    await Promise.race([
      task.done,
      new Promise((resolve) => {
        timeout = setTimeout(resolve, Math.min(20000, Math.max(1, duration)));
      }),
    ]);
    clearTimeout(timeout);
    return task.finished
      ? task.result
      : stateResult({
          status: task.state,
          task_id: id,
          tool: task.name,
          attempts: task.attempts,
          retry_after_ms: 1000,
          next_action:
            "Call wait with this task_id; continue the original task when complete. Do not resubmit. If wait is absent from cached tools, call run_command with wait_command.",
          wait_command: `__gateway_wait__ ${id}`,
        });
  }

  const initialized = (async () => {
    for (const item of (await journal?.load()) || []) {
      const task = {
        ...item,
        abort: new AbortController(),
        state: "completed",
        persistJournal: true,
        bytes: item.result ? Buffer.byteLength(JSON.stringify(item.result)) : 0,
      };
      tasks.set(task.id, task);
      if (!task.finished && (laneForTool(task.name) === "cmd" || laneForTool(task.name) === "git")) {
        task.restored = true;
        task.state = "recovering";
        task.timeout = task.timeout || 120;
        task.args = { timeout: task.timeout };
        task.done = execute(task);
      } else {
        if (!task.finished) {
          task.finished = Date.now();
          task.result = stateResult({
            status: "needs_review",
            task_id: task.id,
            tool: task.name,
            message: "Gateway restarted before the result was saved. Inspect the actual outcome; do not replay mutations.",
          });
        }
        task.done = Promise.resolve();
      }
    }
    sweep();
  })();

  return {
    async start(name, args, owner) {
      await initialized;
      sweep();
      const active = [...tasks.values()].filter((t) => !t.finished);
      const lane = laneForTool(name);
      if (stopped || active.length >= maxActive || active.filter((t) => laneForTool(t.name) === lane).length >= laneLimit(lane)) {
        return stateResult({
          status: "retry_later",
          submitted: false,
          retry_after_ms: 1000,
          next_action: "Call wait without task_id, then retry this request.",
        });
      }
      const persistJournal = Boolean(journal && shouldJournal(name, args));
      const task = {
        id: randomUUID(),
        name,
        args,
        owner,
        created: Date.now(),
        timeout: Math.max(1, Math.min(600, Number(args.timeout) || 120)),
        abort: new AbortController(),
        attempts: 0,
        state: "running",
        persistJournal,
      };
      tasks.set(task.id, task);
      if (persistJournal) {
        try {
          await journal.save(task);
        } catch {
          tasks.delete(task.id);
          throw new Error("Task journal unavailable; operation was not submitted");
        }
      }
      task.done = execute(task);
      return wait(task.id, owner);
    },
    wait,
    stats: () => ({
      activeTasks: [...tasks.values()].filter((t) => !t.finished).length,
      recoveringTasks: [...tasks.values()].filter((t) => !t.finished && t.state === "recovering").length,
      retainedTasks: tasks.size,
      retainedResultBytes: [...tasks.values()].reduce((n, t) => n + (t.bytes || 0), 0),
    }),
    async close() {
      await initialized;
      stopped = true;
      clearInterval(timer);
      for (const task of tasks.values()) task.abort.abort();
      await Promise.allSettled([...tasks.values()].map((t) => t.done));
      tasks.clear();
    },
  };
}
