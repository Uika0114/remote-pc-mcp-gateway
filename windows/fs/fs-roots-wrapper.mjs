#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { NEW_TOOLS, NEW_TOOL_NAMES, handleNewTool } from "./fs-search-tools.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function readArg(name, fallback = "") {
  const index = process.argv.indexOf(name);
  if (index >= 0 && index + 1 < process.argv.length) return process.argv[index + 1];
  return fallback;
}

const rootsFile = readArg("--roots-file", "");
const rootsB64 = readArg("--roots-b64", process.env.REMOTE_LOCAL_FS_ALLOWED_ROOTS_JSON_B64 || "");
let allowedRoots = [];
try {
  const rootsJson = rootsFile ? fs.readFileSync(rootsFile, "utf8") : Buffer.from(rootsB64, "base64").toString("utf8");
  allowedRoots = JSON.parse(rootsJson);
} catch (error) {
  console.error(`Invalid allowed roots configuration: ${error.message}`);
  process.exit(3);
}

allowedRoots = (Array.isArray(allowedRoots) ? allowedRoots : []).filter((root) => {
  if (typeof root !== "string" || !root.trim()) return false;
  const normalized = root.replace(/[\\/]+$/, "");
  if (/^[A-Za-z]:$/i.test(normalized)) return false;
  if (/^[A-Za-z]:[\\/]Users[\\/][^\\/]+$/i.test(normalized)) return false;
  try {
    return fs.statSync(root).isDirectory();
  } catch {
    return false;
  }
});

if (allowedRoots.length < 1) {
  console.error("At least one valid allowed root is required");
  process.exit(4);
}

const localServerEntry = path.resolve(HERE, "..", "node_modules", "@modelcontextprotocol", "server-filesystem", "dist", "index.js");
const separatorIndex = process.argv.indexOf("--");

let command;
let args;
if (separatorIndex >= 0 && separatorIndex < process.argv.length - 1) {
  command = process.argv[separatorIndex + 1];
  args = process.argv.slice(separatorIndex + 2);
  const pkgIdx = args.indexOf("@modelcontextprotocol/server-filesystem");
  if (pkgIdx >= 0) args = [...args.slice(0, pkgIdx + 1), ...allowedRoots];
} else if (fs.existsSync(localServerEntry)) {
  command = process.execPath;
  args = [localServerEntry, ...allowedRoots];
} else {
  command = process.platform === "win32" ? "npx.cmd" : "npx";
  args = ["-y", "@modelcontextprotocol/server-filesystem", ...allowedRoots];
}

if (process.platform === "win32" && /[\\/]npx\.cmd$/i.test(command)) {
  const npxCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npx-cli.js");
  if (fs.existsSync(npxCli)) {
    command = process.execPath;
    args = [npxCli, ...args];
  }
}

const child = spawn(command, args, {
  stdio: ["pipe", "pipe", "inherit"],
  shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(command),
  windowsHide: true,
  env: process.env,
});

const responseLimit = Number(process.env.REMOTE_FS_RESPONSE_LIMIT || 0);
function oversizedResult() {
  return {
    isError: true,
    content: [{
      type: "text",
      text: "FS_RESPONSE_TOO_LARGE: response exceeds the safe 8 MiB transport budget. Read text in smaller ranges, or create a smaller image copy.",
    }],
  };
}

function preflightTooLarge(message) {
  if (!responseLimit || message.method !== "tools/call") return false;
  const { name, arguments: toolArgs = {} } = message.params || {};
  if (!["read_media_file", "read_file", "read_text_file", "read_multiple_files"].includes(name)) return false;
  if (toolArgs.head || toolArgs.tail) return false;
  let total = 0;
  for (const file of name === "read_multiple_files" ? toolArgs.paths || [] : [toolArgs.path]) {
    try {
      const real = fs.realpathSync(file);
      const under = allowedRoots.some((root) => {
        const rel = path.relative(fs.realpathSync(root), real);
        return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
      });
      if (!under) continue;
      total += fs.statSync(real).size;
    } catch { continue; }
  }
  return total > Math.floor(responseLimit * (name === "read_media_file" ? 0.7 : 0.45));
}

child.on("error", (error) => {
  console.error(`Failed to spawn filesystem MCP server: ${error.message}`);
  process.exit(5);
});

child.on("exit", (code, signal) => {
  console.error(JSON.stringify({ event: "filesystem_child_exit", code, signal, ts: new Date().toISOString() }));
  process.exit(signal ? 128 : (code ?? 0));
});

function writeJson(stream, message) {
  stream.write(`${JSON.stringify(message)}\n`);
}

function writeToParent(message) {
  let line = JSON.stringify(message);
  if (responseLimit && Buffer.byteLength(line, "utf8") > responseLimit && Object.prototype.hasOwnProperty.call(message, "id")) {
    console.error(JSON.stringify({ event: "filesystem_response_rejected", bytes: Buffer.byteLength(line), limit: responseLimit }));
    line = JSON.stringify({ jsonrpc: "2.0", id: message.id, result: oversizedResult() });
  }
  process.stdout.write(`${line}\n`);
}

const toolsListIds = new Set();
const childLines = readline.createInterface({ input: child.stdout });
childLines.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { process.stdout.write(`${line}\n`); return; }
  if (message && message.method === "roots/list" && Object.prototype.hasOwnProperty.call(message, "id")) {
    writeJson(child.stdin, {
      jsonrpc: "2.0",
      id: message.id,
      result: { roots: allowedRoots.map((root) => ({ uri: root, name: root })) },
    });
    return;
  }
  if (message && Object.prototype.hasOwnProperty.call(message, "id") && toolsListIds.has(message.id) && Array.isArray(message.result?.tools)) {
    toolsListIds.delete(message.id);
    for (const tool of message.result.tools) delete tool.outputSchema;
    message.result.tools = message.result.tools.filter((tool) => !NEW_TOOL_NAMES.has(tool.name)).concat(NEW_TOOLS);
    writeToParent(message);
    return;
  }
  if (Object.prototype.hasOwnProperty.call(message, "id") && message.result && typeof message.result === "object" && message.result.structuredContent !== undefined) {
    delete message.result.structuredContent;
    writeToParent(message);
    return;
  }
  writeToParent(message);
});

const parentLines = readline.createInterface({ input: process.stdin });
parentLines.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { child.stdin.write(`${line}\n`); return; }
  if (preflightTooLarge(message)) {
    writeToParent({ jsonrpc: "2.0", id: message.id, result: oversizedResult() });
    return;
  }
  if (message && message.method === "tools/list" && Object.prototype.hasOwnProperty.call(message, "id")) {
    toolsListIds.add(message.id);
    child.stdin.write(`${line}\n`);
    return;
  }
  if (message && message.method === "tools/call" && Object.prototype.hasOwnProperty.call(message, "id") && NEW_TOOL_NAMES.has(message.params?.name)) {
    const id = message.id;
    const name = message.params.name;
    const toolArgs = message.params.arguments || {};
    Promise.resolve()
      .then(() => handleNewTool(name, toolArgs, allowedRoots))
      .then((result) => writeToParent({ jsonrpc: "2.0", id, result }))
      .catch((err) => writeToParent({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: `ERROR: ${name} threw: ${err?.message || String(err)}` }], isError: true },
      }));
    return;
  }
  child.stdin.write(`${line}\n`);
});
parentLines.on("close", () => child.stdin.end());

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    try { child.kill(signal); } catch {}
    process.exit(signal === "SIGINT" ? 130 : 143);
  });
}
