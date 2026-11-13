import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Workbench } from "../windows/ai-workbench/server.mjs";

const helper = path.resolve("windows/ai-workbench/bin/WorkbenchJob.exe");
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  do {
    if (await fn()) return;
    await delay(100);
  } while (Date.now() < end);
  throw new Error("Timed out waiting for Workbench condition");
}

test("AI Workbench Job Object executes PowerShell 7, tracks child processes, kills entire tree on stop, and completes review", { timeout: 60000 }, async (t) => {
  assert.ok(fs.existsSync(helper), `Expected built WorkbenchJob.exe at ${helper}`);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rmcp-wb-test-"));
  const wb = new Workbench({ root, helper });

  t.after(async () => {
    for (const task of wb.tasks()) {
      for (const c of task.commands) {
        await wb.call("stop_command", { tagId: task.tagId, commandId: c.commandId }, { panel: true }).catch(() => {});
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const { contextId } = wb.hook({ agent: "test-suite", sessionId: randomUUID(), turnId: "turn-1", phase: "begin" });
  const shortRes = await wb.call("run_command", {
    contextId,
    taskName: "Workbench Unit Test",
    name: "Echo Exit Code",
    cwd: root,
    command: "Write-Output 'wb-ok-42'; exit 0",
    requestId: randomUUID(),
    waitMs: 8000,
  });
  assert.equal(shortRes.exitCode, 0);
  assert.match(shortRes.output.text, /wb-ok-42/);

  // Spawn background child process and ensure stop_command terminates the whole Job Object tree
  const bgRes = await wb.call("run_command", {
    contextId,
    name: "Background Node Child",
    cwd: root,
    command: `& '${process.execPath.replaceAll("'", "''")}' -e 'setInterval(()=>{},1000)'`,
    requestId: randomUUID(),
    waitMs: 500,
  });
  await until(() => wb.state(bgRes.commandId).processes?.some((p) => p.name === "node"));
  const childPids = wb.state(bgRes.commandId).processes.map((p) => p.pid);
  assert.ok(childPids.length > 0 && childPids.every(alive));

  await wb.call("stop_command", { contextId, commandId: bgRes.commandId });
  assert.ok(childPids.every((pid) => !alive(pid)), "All Job Object child processes must terminate on stop_command");

  const status = await wb.call("get_task_status", { contextId });
  assert.equal(status.tasks.length, 1);
  const reviewed = await wb.call("complete_review", {
    contextId,
    revision: status.tasks[0].revision,
    keep: [],
  });
  assert.equal(reviewed.reviewRequired, false);
});
