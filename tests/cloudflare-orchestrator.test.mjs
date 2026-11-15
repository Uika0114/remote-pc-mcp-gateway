import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectFakeIpTunnelEnv, startCloudflareTunnel } from "../windows/bridge/cloudflare-tunnel.mjs";

test("detectFakeIpTunnelEnv accurately identifies 198.18.0.0/15 TUN Fake-IP DNS responses", async () => {
  assert.equal(await detectFakeIpTunnelEnv(async () => ({ address: "198.18.0.74" })), true);
  assert.equal(await detectFakeIpTunnelEnv(async () => ({ address: "198.19.255.1" })), true);
  assert.equal(await detectFakeIpTunnelEnv(async () => ({ address: "198.41.192.7" })), false);
});

test("Cloudflare Quick Tunnel waits for both trycloudflare URL and edge registration, then cleans up tree", { timeout: 15000 }, async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rmcp-cf-mock-"));
  const mockScript = path.join(tmpDir, "mock-cf.mjs");
  fs.writeFileSync(
    mockScript,
    `
    console.error("INF Requesting new quick Tunnel on trycloudflare.com...");
    setTimeout(() => {
      console.error("INF |  https://amber-ocean-bridge-42.trycloudflare.com  |");
    }, 80);
    setTimeout(() => {
      console.error("INF Registered tunnel connection connIndex=0");
    }, 160);
    setInterval(() => {}, 1000);
    `,
    "utf8",
  );
  const batPath = path.join(tmpDir, "mock-cloudflared.cmd");
  // The fixture is UTF-8; cmd.exe otherwise decodes non-ASCII TEMP paths using its legacy code page.
  fs.writeFileSync(batPath, `@echo off\r\nchcp 65001 >nul\r\n"${process.execPath}" "${mockScript}"\r\n`, "utf8");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const handle = await startCloudflareTunnel({
    mode: "quick",
    targetUrl: "http://127.0.0.1:28500",
    cloudflaredExe: batPath,
    timeoutMs: 8000,
  });

  assert.equal(handle.publicOrigin, "https://amber-ocean-bridge-42.trycloudflare.com");
  await handle.close();
});
