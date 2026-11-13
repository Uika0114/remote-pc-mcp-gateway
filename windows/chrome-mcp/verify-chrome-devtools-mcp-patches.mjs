import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(root, "..", "node_modules", "chrome-devtools-mcp", "build", "src");
const requiredFiles = [
  "ToolLockManager.js",
  "PageRuntime.js",
  "PageWindowMover.js",
  "RuntimeHealth.js",
  "ToolHandler.js",
  "McpContext.js",
];

for (const rel of requiredFiles) {
  const full = path.join(pkgDir, rel);
  if (!fs.existsSync(full)) {
    throw new Error(`Missing patched Chrome MCP file: ${full}`);
  }
}

const handlerText = fs.readFileSync(path.join(pkgDir, "ToolHandler.js"), "utf8");
if (!handlerText.includes("ToolLockTimeoutError") || !handlerText.includes("handleScoped")) {
  throw new Error("ToolHandler.js does not contain expected isolation patches");
}
const pagesText = fs.readFileSync(path.join(pkgDir, "tools", "pages.js"), "utf8");
if (!pagesText.includes("move_pages_to_new_window")) {
  throw new Error("tools/pages.js does not contain move_pages_to_new_window patch");
}
console.log("[chrome-mcp-verify] All 1.5.0 isolation and window-mover patches verified.");
