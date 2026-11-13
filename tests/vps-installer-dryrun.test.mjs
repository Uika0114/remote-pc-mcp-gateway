import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function findBash() {
  const candidates = [
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    "/bin/bash",
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

test("install-vps.sh stages non-destructive Caddy conf.d, preserves existing Caddyfile, and syncs vision/guard env in --dry-run", { timeout: 25000 }, (t) => {
  const bash = findBash();
  if (!bash) {
    t.skip("Git Bash not found on this machine");
    return;
  }
  const script = path.resolve("deploy/install-vps.sh").replaceAll("\\", "/");
  const syntax = spawnSync(bash, ["-n", script], { encoding: "utf8", windowsHide: true });
  assert.equal(syntax.status, 0, syntax.stderr);

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "rmcp-vps-dryrun-"));
  t.after(() => fs.rmSync(stageDir, { recursive: true, force: true }));

  const caddyDir = path.join(stageDir, "etc", "caddy");
  fs.mkdirSync(caddyDir, { recursive: true });
  fs.writeFileSync(path.join(caddyDir, "Caddyfile"), "blog.example.com {\n  respond \"existing site\" 200\n}\n", "utf8");

  const destUnix = stageDir.replaceAll("\\", "/");
  const srcUnix = path.resolve("gateway").replaceAll("\\", "/");
  const run = spawnSync(
    bash,
    [
      script,
      "--dry-run",
      "--dest-root",
      destUnix,
      "--src-dir",
      srcUnix,
      "--domain",
      "mcp.203-0-113-10.sslip.io",
      "--secret",
      "dryrunsecret99",
      "--approval-key",
      "dryrunapproval88",
      "--vision-backend",
      "cli-auto",
      "--enable-chrome",
      "0",
    ],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(run.status, 0, `stderr=${run.stderr}\nstdout=${run.stdout}`);
  const summary = JSON.parse(run.stdout.trim().split(/\r?\n/).pop());
  assert.equal(summary.installed, true);
  assert.equal(summary.mcpUrl, "https://mcp.203-0-113-10.sslip.io/dryrunsecret99/mcp");

  assert.ok(fs.existsSync(path.join(stageDir, "opt", "remote-pc-mcp-gateway", "server.mjs")));
  assert.ok(fs.existsSync(path.join(stageDir, "etc", "systemd", "system", "remote-pc-mcp-gateway.service")));
  assert.ok(fs.existsSync(path.join(stageDir, "usr", "local", "sbin", "mcp-gateway-uninstall")));
  assert.ok(fs.existsSync(path.join(caddyDir, "conf.d", "remote-pc-mcp-gateway.caddy")));

  const mergedCaddyfile = fs.readFileSync(path.join(caddyDir, "Caddyfile"), "utf8");
  assert.match(mergedCaddyfile, /blog\.example\.com/);
  assert.match(mergedCaddyfile, /import .*conf\.d\/\*\.caddy/);
  const backups = fs.readdirSync(caddyDir).filter((n) => n.startsWith("Caddyfile.bak."));
  assert.equal(backups.length, 1);

  const secretEnv = fs.readFileSync(path.join(stageDir, "etc", "remote-pc-mcp-gateway", "secret.env"), "utf8");
  assert.match(secretEnv, /MCP_GATEWAY_VISION_BACKEND=cli-auto/);
  assert.match(secretEnv, /MCP_GATEWAY_ENABLE_CLI_VISION=1/);
  assert.match(secretEnv, /MCP_GATEWAY_ENABLE_CHROME=0/);
  assert.match(secretEnv, /MCP_GATEWAY_ENABLE_DELETE_GUARD=1/);
});
