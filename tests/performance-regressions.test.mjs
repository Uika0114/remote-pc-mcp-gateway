import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createGatewayServer } from "../gateway/server.mjs";
import { Workbench, createServer as createWorkbenchServer, mightNeedDeleteGuard } from "../windows/ai-workbench/server.mjs";
import { startFsSupervisor } from "../windows/fs/fs-supervisor.mjs";
import { searchFiles } from "../windows/fs/fs-search-tools.mjs";
import { readNewJsonlEntries } from "../windows/bridge/stack-manager.mjs";

const helper = path.resolve("windows/ai-workbench/bin/WorkbenchJob.exe");

test("mightNeedDeleteGuard skips cold pwsh on clean scripts while blocking script-wrapped and EncodedCommand deletes", { timeout: 45000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rmcp-guard-fast-"));
  const wb = new Workbench({ root: path.join(dir, "wb"), helper, enableDeleteGuard: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cleanPy = path.join(dir, "inspect_only.py");
  fs.writeFileSync(cleanPy, "import sys\nprint('read-only check ok')\n", "utf8");
  const dangerPy = path.join(dir, "wipe_tree.py");
  fs.writeFileSync(dangerPy, "import shutil\nshutil.rmtree('victim')\n", "utf8");

  assert.equal(mightNeedDeleteGuard(`python "${cleanPy}"`, dir, wb.guardStateDir), false);
  assert.equal(mightNeedDeleteGuard("pwsh -NoProfile -File ./nonexistent_readonly.ps1", dir, wb.guardStateDir), false);
  assert.equal(mightNeedDeleteGuard(`python "${dangerPy}"`, dir, wb.guardStateDir), true);

  const encodedDanger = Buffer.from("Remove-Item -Recurse -Force ./foo", "utf16le").toString("base64");
  assert.equal(mightNeedDeleteGuard(`pwsh -EncodedCommand ${encodedDanger}`, dir, wb.guardStateDir), true);

  // Verify Workbench end-to-end blocks script-wrapped delete on 1st attempt via delete-guard.ps1
  const { contextId } = wb.hook({ agent: "mcp-gateway", sessionId: randomUUID(), turnId: "t-script", phase: "begin" });
  await assert.rejects(
    () =>
      wb.call("run_command", {
        contextId,
        taskName: "Script Guard Check",
        name: "Run Danger Script",
        cwd: dir,
        command: `python "${dangerPy}"`,
        requestId: randomUUID(),
        waitMs: 5000,
      }),
    /Delete Guard|删除守卫/,
  );
});

test("Workbench.prune archives old reviewed tasks and sessions while protecting active and unreviewed tasks", { timeout: 45000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rmcp-prune-"));
  const wb = new Workbench({ root, helper, enableDeleteGuard: false });
  t.after(async () => {
    for (const task of wb.tasks()) {
      for (const c of task.commands || []) {
        await wb.call("stop_command", { tagId: task.tagId, commandId: c.commandId }, { panel: true }).catch(() => {});
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const now = Date.now();
  const fourDaysAgoIso = new Date(now - 4 * 24 * 3600e3).toISOString();

  // Create 4 old reviewed tasks
  for (let i = 0; i < 4; i += 1) {
    const sid = `old-reviewed-${i}-${randomUUID()}`;
    const { contextId } = wb.hook({ agent: "mcp-gateway", sessionId: sid, turnId: `turn-${i}`, phase: "begin" });
    const r = await wb.call("run_command", {
      contextId,
      taskName: `Old Task ${i}`,
      name: "Quick Echo",
      cwd: root,
      command: `Write-Output 'done-${i}'; exit 0`,
      requestId: randomUUID(),
      waitMs: 5000,
    });
    assert.equal(r.exitCode, 0);
    wb.hook({ agent: "mcp-gateway", sessionId: sid, contextId, turnId: `turn-${i}`, phase: "complete" });

    // Backdate timestamps so they exceed grace and retention age
    const sessionKey = wb.context(contextId).sessionKey;
    const tagId = wb.sessionTag(sessionKey);
    const task = wb.task(tagId);
    const ts = new Date(now - (4 * 24 * 3600e3) + i * 1000).toISOString();
    task.createdAt = ts;
    for (const c of task.commands) c.createdAt = ts;
    if (task.review) task.review.at = ts;
    wb.saveTask(task);
    const oldTime = new Date(ts);
    fs.utimesSync(wb.file("sessions", sessionKey), oldTime, oldTime);
    fs.utimesSync(wb.file("contexts", contextId), oldTime, oldTime);
  }

  // Create 1 unreviewed task (must NOT be pruned even if backdated)
  const unrevSid = `unreviewed-${randomUUID()}`;
  const { contextId: unrevCtx } = wb.hook({ agent: "mcp-gateway", sessionId: unrevSid, turnId: "turn-u", phase: "begin" });
  await wb.call("run_command", {
    contextId: unrevCtx,
    taskName: "Unreviewed Task",
    name: "Needs Review",
    cwd: root,
    command: "Write-Output 'unreviewed'; exit 0",
    requestId: randomUUID(),
    waitMs: 5000,
  });
  const unrevSessionKey = wb.context(unrevCtx).sessionKey;
  const unrevTagId = wb.sessionTag(unrevSessionKey);
  const unrevTask = wb.task(unrevTagId);
  unrevTask.createdAt = fourDaysAgoIso;
  for (const c of unrevTask.commands) c.createdAt = fourDaysAgoIso;
  wb.saveTask(unrevTask);

  const res = wb.prune({ now, reviewedAgeMs: 24 * 3600e3, minRetained: 1, maxRetained: 10 });
  assert.equal(res.errors.length, 0);
  assert.equal(res.archivedTasks, 3, "Should archive 3 of the 4 old reviewed tasks, keeping minRetained=1");
  assert.equal(res.archivedCommands, 3);
  assert.equal(res.archivedSessions, 3);
  assert.ok(fs.existsSync(wb.file("tasks", unrevTagId)), "Unreviewed task must never be pruned");
});

test("Gateway pools FS upstream connections, executes git_* directly without Workbench churn, skips disk journal on reads, and accelerates searchFiles", { timeout: 60000 }, async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rmcp-perf-e2e-"));
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(path.join(repoDir, "packages", "target-folder"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "packages", "target-folder", "index.mjs"), "export const ok = 1;\n", "utf8");

  execFileSync("git", ["init"], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["add", "."], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, windowsHide: true });

  const rootsFile = path.join(tmpDir, "roots.json");
  fs.writeFileSync(rootsFile, JSON.stringify([tmpDir]), "utf8");

  const fsSup = await startFsSupervisor({
    command: process.execPath,
    args: [path.resolve("windows/fs/fs-roots-wrapper.mjs"), "--roots-file", rootsFile],
    port: 0,
  });

  const wbToken = "wb-perf-" + randomUUID();
  const wb = new Workbench({ root: path.join(tmpDir, "wb"), helper, enableDeleteGuard: true });
  const wbSrv = createWorkbenchServer(wb, wbToken);
  await new Promise((r) => wbSrv.listen(0, "127.0.0.1", r));

  const taskDir = path.join(tmpDir, "tasks");
  const auditFile = path.join(tmpDir, "audit.jsonl");
  const gw = await createGatewayServer({
    host: "127.0.0.1",
    port: 0,
    secret: "perfsec",
    mcpPath: "/perfsec/mcp",
    fsUrl: `http://127.0.0.1:${fsSup.port}/mcp`,
    fsToken: "fs-tok",
    enableChrome: false,
    enableCommands: true,
    oauthEnabled: false,
    workspaceRoot: tmpDir,
    taskDir,
    auditLog: auditFile,
    workbenchUrl: `http://127.0.0.1:${wbSrv.address().port}/mcp`,
    workbenchToken: wbToken,
  });

  t.after(async () => {
    await gw.close();
    await fsSup.close();
    wbSrv.closeAllConnections?.();
    await new Promise((r) => wbSrv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  let rpcId = 0;
  const callTool = async (name, args = {}) => {
    const r = await fetch(`http://127.0.0.1:${gw.port}/perfsec/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(r.status, 200);
    return (await r.json()).result;
  };

  // 1. 4 consecutive FS reads should reuse 1 single FS upstream connection & write 0 task journal files
  for (let i = 0; i < 4; i += 1) {
    const res = await callTool("fs_read_text_file", { path: path.join(repoDir, "packages", "target-folder", "index.mjs") });
    assert.notEqual(res.isError, true);
  }
  const journalAfterReads = fs.existsSync(taskDir) ? fs.readdirSync(taskDir).filter((f) => f.endsWith(".json")) : [];
  assert.equal(journalAfterReads.length, 0, "Ephemeral read-only FS calls must not write task-journal JSON payloads");

  // Mutating write MUST still persist to task-journal
  const writeTarget = path.join(tmpDir, "mutated.txt");
  const writeRes = await callTool("fs_write_file", { path: writeTarget, content: "persisted\n" });
  assert.notEqual(writeRes.isError, true);
  const journalAfterWrite = fs.readdirSync(taskDir).filter((f) => f.endsWith(".json"));
  assert.equal(journalAfterWrite.length, 1, "Mutating FS write must still persist to task-journal");

  // 2. Direct read-only git_status & git_log should finish rapidly without creating Workbench tasks
  const gitStart = Date.now();
  const gs = await callTool("git_status", { cwd: repoDir });
  const gl = await callTool("git_log", { cwd: repoDir });
  const gitElapsedMs = Date.now() - gitStart;
  assert.notEqual(gs.isError, true);
  assert.notEqual(gl.isError, true);
  const glJson = JSON.parse(gl.content[0].text);
  assert.equal(glJson.status, "completed");
  assert.equal(glJson.exitCode, 0);
  assert.match(glJson.stdout, /init/);
  assert.equal(wb.tasks().length, 0, "Direct read-only git_* must not create Workbench tasks/files");
  assert.ok(gitElapsedMs < 600, `Expected fast direct git_* execution, got ${gitElapsedMs}ms`);

  // 3. Fast run_command via inline waitMs + event-driven WorkbenchJob should complete without 750ms sleep penalty
  const cmdStart = Date.now();
  const cmdRes = await callTool("run_command", {
    commandLine: "Write-Output 'fast-inline-ok'; exit 0",
    cwd: repoDir,
    timeout: 15,
  });
  const cmdElapsedMs = Date.now() - cmdStart;
  assert.notEqual(cmdRes.isError, true);
  const cmdJson = JSON.parse(cmdRes.content[0].text);
  assert.equal(cmdJson.exitCode, 0);
  assert.match(cmdJson.stdout, /fast-inline-ok/);
  assert.equal(cmdJson.review_required, false);
  assert.ok(cmdElapsedMs < 1200, `Expected fast inline run_command, got ${cmdElapsedMs}ms`);

  // 4. Verify FS upstream connection was opened only once across all FS calls + roots resolution
  await delay(50);
  const auditEvents = readNewJsonlEntries(auditFile, { offset: 0 });
  const fsOpens = auditEvents.filter((e) => e.event === "upstream_open" && e.source === "fs");
  assert.equal(fsOpens.length, 1, `Expected 1 pooled FS upstream_open, got ${fsOpens.length}`);

  // 5. Directory-aware rg searchFiles matches directory names without falling back to slow JS crawl
  const dirSearch = await searchFiles({ path: repoDir, pattern: "**/target-folder" }, [tmpDir]);
  assert.notEqual(dirSearch.isError, true);
  assert.match(dirSearch.content[0].text, /target-folder/);
});
