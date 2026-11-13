import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createGatewayServer } from "../gateway/server.mjs";
import { createWorkbenchAdapter } from "../gateway/workbench-adapter.mjs";
import { createRecoveryTasks } from "../gateway/recovery.mjs";
import { Workbench, createServer as createWorkbenchServer } from "../windows/ai-workbench/server.mjs";
import { startFsSupervisor } from "../windows/fs/fs-supervisor.mjs";
import { searchFiles } from "../windows/fs/fs-search-tools.mjs";
import { dispatchExternalNotificationHook, readNewJsonlEntries } from "../windows/bridge/stack-manager.mjs";

const helper = path.resolve("windows/ai-workbench/bin/WorkbenchJob.exe");

async function startMockChromeJsonRpcServer() {
  const srv = http.createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (body.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    let result = {};
    if (body.method === "initialize") {
      result = {
        protocolVersion: body.params?.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-chrome", version: "1.0.0" },
      };
    } else if (body.method === "tools/list") {
      result = {
        tools: [
          {
            name: "take_screenshot",
            description: "Capture screenshot",
            inputSchema: { type: "object", properties: { pageId: { type: "number" }, filePath: { type: "string" } }, required: ["pageId"] },
          },
        ],
      };
    } else if (body.method === "tools/call") {
      result = { content: [{ type: "text", text: "shot-ok" }] };
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return {
    port: srv.address().port,
    close: async () => {
      srv.closeAllConnections?.();
      await new Promise((r) => srv.close(r));
    },
  };
}

async function issueGoogleToken(baseUrl, approvalKey) {
  const verifier = "verifier_" + randomUUID().replaceAll("-", "") + "_pkce_test_value_12345";
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authForm = new URLSearchParams({
    client_id: "gemini-web",
    redirect_uri: "https://gemini.google.com/",
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st1",
    decision: "approve",
    approval_key: approvalKey,
  });
  const authRes = await fetch(`${baseUrl}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: authForm.toString(),
    redirect: "manual",
  });
  assert.equal(authRes.status, 302);
  const code = new URL(authRes.headers.get("location")).searchParams.get("code");
  assert.ok(code);
  const tokRes = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: "gemini-web",
      code,
      code_verifier: verifier,
      redirect_uri: "https://gemini.google.com/",
    }).toString(),
  });
  assert.equal(tokRes.status, 200);
  const tokJson = await tokRes.json();
  return tokJson.access_token;
}

test("Workbench clean exit auto-reviews (review_required=false) and terminalResult stops non-zero disconnect-like retry loops", { timeout: 45000 }, async (t) => {
  const wbRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rmcp-wb-auto-"));
  const wbToken = "wb-tok-" + randomUUID();
  const wb = new Workbench({ root: wbRoot, helper });
  const wbSrv = createWorkbenchServer(wb, wbToken);
  await new Promise((r) => wbSrv.listen(0, "127.0.0.1", r));
  const wbPort = wbSrv.address().port;

  const adapter = createWorkbenchAdapter({
    url: `http://127.0.0.1:${wbPort}/mcp`,
    token: wbToken,
    instance: "test-pc",
  });

  let runInvocations = 0;
  const recovery = createRecoveryTasks({
    waitMs: 10000,
    retryBaseMs: 50,
    run: async (task) => {
      runInvocations += 1;
      return adapter.run({
        commandLine: task.args.commandLine,
        cwd: wbRoot,
        timeout: 20,
        signal: task.abort.signal,
        commandId: task.id,
        owner: task.owner,
      });
    },
  });

  t.after(async () => {
    await recovery.close();
    wbSrv.closeAllConnections?.();
    await new Promise((r) => wbSrv.close(r));
    fs.rmSync(wbRoot, { recursive: true, force: true });
  });

  const cleanRes = await recovery.start("run_command", { commandLine: "Write-Output 'clean-done'; exit 0" }, "owner-a");
  const cleanPayload = JSON.parse(cleanRes.content[0].text);
  assert.equal(cleanPayload.status, "completed");
  assert.equal(cleanPayload.exitCode, 0);
  assert.equal(cleanPayload.review_required, false);
  assert.equal(runInvocations, 1);

  runInvocations = 0;
  const failRes = await recovery.start(
    "run_command",
    { commandLine: "[Console]::Error.WriteLine('ECONNREFUSED: Not connected'); exit 2" },
    "owner-a",
  );
  assert.equal(failRes.isError, true);
  assert.equal(runInvocations, 1);
  const failPayload = JSON.parse(failRes.content[0].text);
  assert.equal(failPayload.exitCode, 2);
  assert.equal(failPayload.review_required, false);
});

test("Delete Guard Hook blocks 1st destructive delete, logs event, allows 10-min exact resend once, and blocks 3rd attempt", { timeout: 45000 }, async (t) => {
  const wbRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rmcp-delguard-"));
  const victimDir = path.join(wbRoot, "temp-target");
  fs.mkdirSync(victimDir, { recursive: true });
  fs.writeFileSync(path.join(victimDir, "a.txt"), "hello", "utf8");

  const wb = new Workbench({ root: wbRoot, helper, enableDeleteGuard: true });
  t.after(() => {
    fs.rmSync(wbRoot, { recursive: true, force: true });
  });

  const { contextId } = wb.hook({ agent: "mcp-gateway", sessionId: randomUUID(), turnId: "t1", phase: "begin" });
  const delCmd = `Remove-Item -LiteralPath '${victimDir.replaceAll("'", "''")}' -Recurse`;

  await assert.rejects(
    () =>
      wb.call("run_command", {
        contextId,
        taskName: "Delete Guard Test",
        name: "Attempt 1",
        cwd: wbRoot,
        command: delCmd,
        requestId: randomUUID(),
        waitMs: 5000,
      }),
    /Delete Guard|删除守卫/,
  );
  assert.equal(fs.existsSync(victimDir), true);

  const cursor = { offset: 0 };
  const events = readNewJsonlEntries(path.join(wbRoot, "events.jsonl"), cursor);
  assert.ok(events.some((e) => e.event === "delete_guard_blocked"));

  const passRes = await wb.call("run_command", {
    contextId,
    taskName: "Delete Guard Test",
    name: "Attempt 2 Verified",
    cwd: wbRoot,
    command: delCmd,
    requestId: randomUUID(),
    waitMs: 8000,
  });
  assert.equal(passRes.exitCode, 0);
  assert.equal(fs.existsSync(victimDir), false);

  fs.mkdirSync(victimDir, { recursive: true });
  await assert.rejects(
    () =>
      wb.call("run_command", {
        contextId,
        name: "Attempt 3 Consumed",
        cwd: wbRoot,
        command: delCmd,
        requestId: randomUUID(),
        waitMs: 5000,
      }),
    /Delete Guard|删除守卫/,
  );
  assert.equal(fs.existsSync(victimDir), true);
});

test("FS search_files prunes heavy directories, matches root+nested **/SKILL.md, and roots-wrapper deduplicates search_files", { timeout: 30000 }, async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rmcp-fs-search-"));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  fs.writeFileSync(path.join(ws, "SKILL.md"), "root-skill", "utf8");
  fs.mkdirSync(path.join(ws, "nested", "sub"), { recursive: true });
  fs.writeFileSync(path.join(ws, "nested", "sub", "SKILL.md"), "sub-skill", "utf8");
  fs.mkdirSync(path.join(ws, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(ws, "node_modules", "pkg", "SKILL.md"), "ignored", "utf8");
  fs.mkdirSync(path.join(ws, ".system_generated", "logs"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".system_generated", "logs", "SKILL.md"), "ignored", "utf8");
  fs.mkdirSync(path.join(ws, "backups"), { recursive: true });
  fs.writeFileSync(path.join(ws, "backups", "SKILL.md"), "excluded", "utf8");

  const res = await searchFiles(
    { path: ws, pattern: "**/SKILL.md", excludePatterns: ["**/backups/**"] },
    [ws],
  );
  assert.ok(!res.isError);
  const lines = res.content[0].text.split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 2);
  assert.ok(lines.some((l) => l.endsWith(path.join("nested", "sub", "SKILL.md"))));
  assert.ok(lines.some((l) => path.dirname(l) === ws && path.basename(l) === "SKILL.md"));
  assert.ok(!lines.some((l) => l.includes("node_modules") || l.includes(".system_generated") || l.includes("backups")));

  const mockChildScript = path.join(ws, "mock-fs-child.mjs");
  fs.writeFileSync(
    mockChildScript,
    `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: [{ name: "search_files", description: "slow-official", inputSchema: { type: "object" } }, { name: "list_directory", description: "list", inputSchema: { type: "object" } }] }
    }) + "\\n");
  }
});\n`,
    "utf8",
  );
  const rootsJsonPath = path.join(ws, "roots.json");
  fs.writeFileSync(rootsJsonPath, JSON.stringify([ws]), "utf8");

  const wrapperPath = path.resolve("windows/fs/fs-roots-wrapper.mjs");
  const child = spawn(process.execPath, [wrapperPath, "--roots-file", rootsJsonPath, "--", process.execPath, mockChildScript], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  t.after(() => { try { child.kill(); } catch {} });

  const replyPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("wrapper timeout")), 8000);
    child.stdout.once("data", (buf) => {
      clearTimeout(timer);
      resolve(JSON.parse(buf.toString("utf8").trim().split(/\r?\n/)[0]));
    });
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} }) + "\n");
  const listResp = await replyPromise;
  const searchDefs = listResp.result.tools.filter((x) => x.name === "search_files");
  assert.equal(searchDefs.length, 1);
  assert.notEqual(searchDefs[0].description, "slow-official");
});

test("Gateway OAuth OPTIONS 204 preflight, Google image bridge protection, pluggable inspect_image, and Notification Hook delivery", { timeout: 60000 }, async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rmcp-gw-vis-"));
  const rootsFile = path.join(tmpDir, "roots.json");
  fs.writeFileSync(rootsFile, JSON.stringify([tmpDir]), "utf8");

  const wrapperPath = path.resolve("windows/fs/fs-roots-wrapper.mjs");
  const fsSup = await startFsSupervisor({
    command: process.execPath,
    args: [wrapperPath, "--roots-file", rootsFile],
    port: 0,
  });

  const wbToken = "wb-" + randomUUID();
  const wb = new Workbench({ root: path.join(tmpDir, "wb"), helper });
  const wbSrv = createWorkbenchServer(wb, wbToken);
  await new Promise((r) => wbSrv.listen(0, "127.0.0.1", r));
  const wbPort = wbSrv.address().port;

  const samplePng = path.join(tmpDir, "sample-64x48.png");
  await new Promise((resolve, reject) => {
    const p = spawn(
      "pwsh.exe",
      [
        "-NoProfile",
        "-Command",
        `Add-Type -AssemblyName System.Drawing; $b = [Drawing.Bitmap]::new(64, 48); $g = [Drawing.Graphics]::FromImage($b); $g.Clear([Drawing.Color]::CornflowerBlue); $g.Dispose(); $b.Save('${samplePng.replaceAll("'", "''")}', [Drawing.Imaging.ImageFormat]::Png); $b.Dispose()`,
      ],
      { windowsHide: true },
    );
    p.once("exit", (c) => (c === 0 ? resolve() : reject(new Error(`bmp exit ${c}`))));
  });

  const chromeMock = await startMockChromeJsonRpcServer();
  const auditFile = path.join(tmpDir, "audit.jsonl");

  const gw = await createGatewayServer({
    host: "127.0.0.1",
    port: 0,
    secret: "sec123456",
    mcpPath: "/sec123456/mcp",
    fsUrl: `http://127.0.0.1:${fsSup.port}/mcp`,
    fsToken: "fs-tok",
    chromeUrl: `http://127.0.0.1:${chromeMock.port}/mcp`,
    workbenchUrl: `http://127.0.0.1:${wbPort}/mcp`,
    workbenchToken: wbToken,
    workspaceRoot: tmpDir,
    oauthEnabled: true,
    oauthIssuer: "http://127.0.0.1:0",
    oauthSigningKey: "sign-secret-key-1234567890",
    oauthApprovalKey: "ApproveKey99",
    auditLog: auditFile,
    visionBackend: "gemini-api",
    geminiApiKey: "mock-gemini-key",
    visionFetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: "4-edge clean, solid cornflower blue test canvas." }] } }],
      }),
    }),
  });
  const baseUrl = `http://127.0.0.1:${gw.port}`;
  gw.setIssuer(baseUrl);

  let webhookReceived = null;
  const hookSrv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    webhookReceived = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise((r) => hookSrv.listen(0, "127.0.0.1", r));

  t.after(async () => {
    await gw.close();
    await fsSup.close();
    await chromeMock.close();
    hookSrv.closeAllConnections?.();
    await new Promise((r) => hookSrv.close(r));
    wbSrv.closeAllConnections?.();
    await new Promise((r) => wbSrv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  for (const ep of ["/.well-known/oauth-authorization-server", "/oauth/token"]) {
    const optRes = await fetch(`${baseUrl}${ep}`, { method: "OPTIONS" });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get("access-control-allow-origin"), "*");
  }

  const googleToken = await issueGoogleToken(baseUrl, "ApproveKey99");
  await delay(150);
  const auditRows = readNewJsonlEntries(auditFile, { offset: 0 });
  assert.ok(auditRows.some((r) => r.event === "oauth_authorized" && r.platform === "google"));

  const mcpRpc = async (id, method, params = {}) => {
    const r = await fetch(`${baseUrl}/sec123456/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${googleToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    assert.equal(r.status, 200);
    return r.json();
  };

  await mcpRpc(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "gemini-test", version: "1.0.0" },
  });

  const listJson = await mcpRpc(2, "tools/list", {});
  const tools = listJson.result.tools;
  const names = tools.map((x) => x.name);
  assert.ok(!names.includes("fs_read_media_file"), "Google session must hide fs_read_media_file");
  assert.ok(names.includes("inspect_image"), "Google session with configured vision backend must expose inspect_image");
  assert.equal(names.filter((x) => x === "fs_search_files").length, 1, "fs_search_files must be deduplicated");
  const shotTool = tools.find((x) => x.name === "chrome_take_screenshot");
  assert.ok(shotTool.inputSchema.required.includes("filePath"), "Google session must require filePath on chrome_take_screenshot");

  const blockedMedia = (await mcpRpc(3, "tools/call", { name: "fs_read_media_file", arguments: { path: samplePng } })).result;
  assert.equal(blockedMedia.isError, true);
  assert.match(blockedMedia.content[0].text, /inspect_image/);

  const blockedShot = (await mcpRpc(4, "tools/call", { name: "chrome_take_screenshot", arguments: { pageId: 1 } })).result;
  assert.equal(blockedShot.isError, true);
  assert.match(blockedShot.content[0].text, /filePath/);

  const visRes = (await mcpRpc(5, "tools/call", { name: "inspect_image", arguments: { path: samplePng, prompt: "Verify edges" } })).result;
  assert.ok(!visRes.isError);
  const visData = JSON.parse(visRes.content[0].text);
  assert.equal(visData.ok, true);
  assert.equal(visData.width, 64);
  assert.equal(visData.height, 48);
  assert.equal(visData.backend, "gemini-api");
  assert.match(visData.inspection, /4-edge clean/);

  const hookOk = await dispatchExternalNotificationHook(`http://127.0.0.1:${hookSrv.address().port}/hook`, {
    kind: "oauth_authorized",
    platform: "google",
  });
  assert.equal(hookOk, true);
  assert.equal(webhookReceived?.kind, "oauth_authorized");
});
