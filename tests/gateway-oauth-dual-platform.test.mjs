import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGatewayServer } from "../gateway/server.mjs";
import { startFsSupervisor } from "../windows/fs/fs-supervisor.mjs";

function pkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

test("OAuth 2.1 + PKCE + Approval Key + OpenAI vs Google Gemini schema & dynamic issuer contract", { timeout: 40000 }, async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rmcp-gw-test-"));
  const rootsFile = path.join(tmpDir, "roots.json");
  fs.writeFileSync(rootsFile, JSON.stringify([tmpDir]), "utf8");
  fs.writeFileSync(path.join(tmpDir, "hello.txt"), "hello-from-local-pc\n", "utf8");

  const wrapperPath = path.resolve("windows/fs/fs-roots-wrapper.mjs");
  const fsSup = await startFsSupervisor({
    command: process.execPath,
    args: [wrapperPath, "--roots-file", rootsFile],
    port: 0,
  });

  const gw = await createGatewayServer({
    host: "127.0.0.1",
    port: 0,
    secret: "testsecret123",
    mcpPath: "/testsecret123/mcp",
    fsUrl: `http://127.0.0.1:${fsSup.port}/mcp`,
    fsToken: "unused-direct-sup",
    enableChrome: false,
    enableCommands: true,
    enableContextTools: false,
    oauthEnabled: true,
    oauthIssuer: "https://initial-demo.trycloudflare.com",
    oauthSigningKey: "signing-key-abc-1234567890",
    oauthApprovalKey: "owner-approval-xyz",
    oauthClientStore: path.join(tmpDir, "clients.json"),
    taskDir: path.join(tmpDir, "tasks"),
    auditLog: path.join(tmpDir, "audit.jsonl"),
    workspaceRoot: tmpDir,
  });

  t.after(async () => {
    await gw.close();
    await fsSup.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${gw.port}`;

  // 1. Dynamic issuer update (Quick Tunnel runtime synchronization)
  gw.setIssuer("https://live-tunnel-example.trycloudflare.com");
  const metaRes = await fetch(`${base}/.well-known/oauth-authorization-server`);
  assert.equal(metaRes.status, 200);
  const meta = await metaRes.json();
  assert.equal(meta.issuer, "https://live-tunnel-example.trycloudflare.com");

  // 2. Unauthenticated MCP request returns 401 with OAuth resource_metadata challenge
  const unauth = await fetch(`${base}/testsecret123/mcp`, { method: "POST" });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get("www-authenticate") || "", /resource_metadata=/);

  // 3. Register Google Gemini client & complete PKCE + Owner Approval Key flow
  const regGoogle = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Google Gemini Connector",
      redirect_uris: ["https://oauth-redirect.googleusercontent.com/r/demo"],
    }),
  });
  assert.equal(regGoogle.status, 201);
  const googleClient = await regGoogle.json();
  assert.match(googleClient.client_id, /^gemini-/);

  const pkceG = pkcePair();
  // Wrong approval key -> 403
  const badAuth = await fetch(`${base}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: googleClient.client_id,
      redirect_uri: "https://oauth-redirect.googleusercontent.com/r/demo",
      response_type: "code",
      code_challenge: pkceG.challenge,
      code_challenge_method: "S256",
      decision: "approve",
      approval_key: "wrong-key",
    }),
  });
  assert.equal(badAuth.status, 403);

  // Correct approval key -> 302 with code
  const okAuth = await fetch(`${base}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: googleClient.client_id,
      redirect_uri: "https://oauth-redirect.googleusercontent.com/r/demo",
      response_type: "code",
      code_challenge: pkceG.challenge,
      code_challenge_method: "S256",
      decision: "approve",
      approval_key: "owner-approval-xyz",
    }),
  });
  assert.equal(okAuth.status, 302);
  const code = new URL(okAuth.headers.get("location")).searchParams.get("code");
  assert.ok(code);

  const tokRes = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: googleClient.client_id,
      redirect_uri: "https://oauth-redirect.googleusercontent.com/r/demo",
      code_verifier: pkceG.verifier,
    }),
  });
  assert.equal(tokRes.status, 200);
  const { access_token: googleToken, refresh_token: googleRefresh } = await tokRes.json();
  assert.ok(googleToken && googleRefresh);

  // 4. Google Gemini MCP session: verify tools/list strips additionalProperties & $schema, and fs_read_text_file works
  const mcpRpc = async (token, id, method, params = {}) => {
    const r = await fetch(`${base}/testsecret123/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    assert.equal(r.status, 200);
    return r.json();
  };

  await mcpRpc(googleToken, 1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "gemini", version: "1.0" },
  });
  const listReply = await mcpRpc(googleToken, 2, "tools/list");
  const tools = listReply.result.tools;
  assert.ok(tools.some((x) => x.name === "fs_read_text_file"));
  assert.ok(tools.some((x) => x.name === "run_command"));
  for (const tool of tools) {
    assert.equal("additionalProperties" in tool.inputSchema, false, `Google schema must strip additionalProperties on ${tool.name}`);
    assert.equal("$schema" in tool.inputSchema, false);
  }

  const readReply = await mcpRpc(googleToken, 3, "tools/call", {
    name: "fs_read_text_file",
    arguments: { path: path.join(tmpDir, "hello.txt") },
  });
  assert.equal(readReply.result.isError, undefined);
  assert.match(readReply.result.content[0].text, /hello-from-local-pc/);
});
