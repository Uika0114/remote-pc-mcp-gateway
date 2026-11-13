import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const index = args.indexOf("--root");
if (index < 0) throw new Error("--root required");
fs.mkdirSync(path.resolve(args[index + 1]), { recursive: true });
const root = fs.realpathSync.native(path.resolve(args[index + 1]));
fs.writeFileSync(path.join(root, "supervisor.json"), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), root }));

function log(event, detail) {
  const file = path.join(root, "supervisor.log");
  if (fs.existsSync(file) && fs.statSync(file).size > 256 * 1024) fs.renameSync(file, `${file}.previous`);
  fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), event, ...detail })}\n`);
}

let activeChild = null;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    try { activeChild?.kill(signal); } catch {}
    process.exit(0);
  });
}

let failures = 0;
while (true) {
  const started = Date.now();
  const child = spawn(process.execPath, [path.join(here, "server.mjs"), ...args], { windowsHide: true, stdio: "ignore", env: process.env });
  activeChild = child;
  log("start", { pid: child.pid });
  const code = await new Promise((resolve) => {
    child.once("error", (e) => { log("error", { message: e.message }); resolve(1); });
    child.once("exit", resolve);
  });
  log("exit", { pid: child.pid, code });
  if (code === 98) break;
  failures = Date.now() - started > 30000 ? 0 : failures + 1;
  await delay(Math.min(1000 * 2 ** Math.min(failures, 5), 30000));
}
