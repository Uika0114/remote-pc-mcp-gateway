import { spawn } from "node:child_process";
import dns from "node:dns/promises";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TRYCLOUDFLARE_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const REGISTERED_RE = /Registered tunnel connection|Connection [a-f0-9-]+ registered/i;
const CLOUDFLARE_ANYCAST_EDGES = ["198.41.192.7:7844", "198.41.200.13:7844"];

function isFakeIpAddress(ip = "") {
  const parts = String(ip).trim().split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  // 198.18.0.0/15 is standard Clash / Mihomo / Sing-box TUN Fake-IP space
  return parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
}

export async function detectFakeIpTunnelEnv(lookupFn = dns.lookup) {
  try {
    const res = await lookupFn("region1.v2.argotunnel.com", { family: 4 });
    return isFakeIpAddress(res?.address || "");
  } catch {
    return false;
  }
}

export function resolveCloudflaredExecutable(explicitPath = "") {
  if (explicitPath && fs.existsSync(explicitPath)) return explicitPath;
  const localAppData = process.env.LOCALAPPDATA || "";
  const programFiles = process.env.ProgramFiles || "C:\\Program Files";
  const candidates = [
    process.env.CLOUDFLARED_EXE,
    fileURLToPath(new URL("../../tools/cloudflared.exe", import.meta.url)),
    localAppData ? path.join(localAppData, "Microsoft", "WinGet", "Links", "cloudflared.exe") : "",
    path.join(programFiles, "cloudflared", "cloudflared.exe"),
    path.join(programFiles, "Cloudflare", "Cloudflared", "cloudflared.exe"),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return process.platform === "win32" ? "cloudflared.exe" : "cloudflared";
}

export async function startCloudflareTunnel({
  mode = "quick",
  targetUrl,
  namedTunnelToken = "",
  publicHostname = "",
  cloudflaredExe = "",
  protocol = "auto",
  extraArgs = [],
  timeoutMs = 35000,
  onLog = () => {},
}) {
  const exe = resolveCloudflaredExecutable(cloudflaredExe);
  const fakeIpDetected = protocol === "auto" ? await detectFakeIpTunnelEnv() : false;
  const chosenProtocol = protocol === "auto" ? (fakeIpDetected ? "quic" : "http2") : protocol;
  const edgeArgs =
    fakeIpDetected && !extraArgs.includes("--edge")
      ? CLOUDFLARE_ANYCAST_EDGES.flatMap((ep) => ["--edge", ep])
      : [];

  let args;
  if (mode === "named") {
    if (!namedTunnelToken || !publicHostname) {
      throw new Error("namedTunnelToken and publicHostname are required for Cloudflare Named Tunnel mode");
    }
    args = [
      "tunnel",
      "--protocol",
      chosenProtocol,
      "--no-autoupdate",
      ...edgeArgs,
      ...extraArgs,
      "run",
      "--token",
      namedTunnelToken,
    ];
  } else {
    if (!targetUrl) throw new Error("targetUrl is required for Cloudflare Quick Tunnel mode");
    args = [
      "tunnel",
      "--url",
      targetUrl,
      "--protocol",
      chosenProtocol,
      "--no-autoupdate",
      ...edgeArgs,
      ...extraArgs,
    ];
  }

  const child = spawn(exe, args, {
    windowsHide: true,
    shell: process.platform === "win32" && /\.(?:cmd|bat)$/i.test(exe),
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" },
  });

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    if (child.exitCode !== null) return;
    if (process.platform === "win32" && child.pid) {
      await new Promise((resolve) => {
        const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
        killer.once("error", resolve);
        killer.once("exit", resolve);
      });
      return;
    }
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        resolve();
      }, 3000);
      child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }

  const publicOrigin = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      void close();
      reject(new Error(`Cloudflare tunnel did not report ready within ${timeoutMs}ms`));
    }, timeoutMs);

    let buffer = "";
    let discoveredOrigin = "";
    let edgeRegistered = false;

    const handleChunk = (chunk) => {
      const text = String(chunk);
      onLog(text);
      buffer = (buffer + text).slice(-24576);
      if (mode === "quick" && !discoveredOrigin) {
        const match = TRYCLOUDFLARE_RE.exec(buffer);
        if (match) discoveredOrigin = match[0].replace(/\/+$/, "");
      }
      if (!edgeRegistered && REGISTERED_RE.test(buffer)) {
        edgeRegistered = true;
      }
      if (mode === "quick" && discoveredOrigin && edgeRegistered) {
        clearTimeout(timer);
        resolve(discoveredOrigin);
      } else if (mode === "named" && edgeRegistered) {
        clearTimeout(timer);
        const cleanHost = publicHostname.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
        resolve(`https://${cleanHost}`);
      }
    };

    child.stdout.on("data", handleChunk);
    child.stderr.on("data", handleChunk);
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`Failed to launch cloudflared (${exe}): ${err.message}`));
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (!closed) reject(new Error(`cloudflared exited prematurely with code ${code}`));
    });
  });

  return {
    mode,
    protocol: chosenProtocol,
    fakeIpBypassed: fakeIpDetected,
    pid: child.pid,
    publicOrigin,
    process: child,
    close,
  };
}
