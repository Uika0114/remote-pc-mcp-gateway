import path from "node:path";

const READ_ONLY_TOOLS = new Set([
  "list_allowed_directories",
  "list_directory",
  "list_directory_with_sizes",
  "directory_tree",
  "directory_tree_limited",
  "search_files",
  "grep_files",
  "read_file",
  "read_text_file",
  "read_multiple_files",
  "read_media_file",
  "read_file_lines",
  "get_file_info",
]);

const WRITE_TOOLS = new Set([
  "write_file",
  "edit_file",
  "edit_file_at_line",
  "create_directory",
  "move_file",
]);

const BLOCKED_GIT_TOKENS = new Set([
  "commit",
  "clean",
  "checkout",
  "merge",
  "rebase",
  "reset",
  "restore",
  "push",
  "pull",
  "fetch",
  "branch",
  "tag",
  "worktree",
]);

const ALLOWED_COMMANDS = new Set(["git", "npm", "npx"]);
const MAX_COMMAND_LINE_LENGTH = 16 * 1024;

const READ_ONLY_CHROME_TOOLS = new Set([
  "list_pages",
  "take_snapshot",
  "take_screenshot",
  "list_console_messages",
  "get_console_message",
  "list_network_requests",
  "get_network_request",
  "wait_for",
  "lighthouse_audit",
  "performance_analyze_insight",
  "take_heapsnapshot",
]);

const DESTRUCTIVE_CHROME_TOOLS = new Set([
  "close_page",
  "evaluate_script",
]);

const SOURCE_PREFIXES = Object.freeze({ fs: "fs_", chrome: "chrome_" });
const DISABLED_STATELESS_CHROME_TOOLS = new Set(["select_page"]);

export function normalizeMode(value) {
  return String(value || "readonly").toLowerCase() === "readwrite" ? "readwrite" : "readonly";
}

export function filterUpstreamTools(tools, mode) {
  const normalizedMode = normalizeMode(mode);
  return (Array.isArray(tools) ? tools : []).filter((tool) => {
    if (!tool || typeof tool.name !== "string") return false;
    if (READ_ONLY_TOOLS.has(tool.name)) return true;
    return normalizedMode === "readwrite" && WRITE_TOOLS.has(tool.name);
  });
}

export function isUpstreamToolAllowed(name, mode) {
  if (READ_ONLY_TOOLS.has(name)) return true;
  return normalizeMode(mode) === "readwrite" && WRITE_TOOLS.has(name);
}

export function namespaceTool(source, tool) {
  const prefix = SOURCE_PREFIXES[source];
  if (!prefix || !tool || typeof tool.name !== "string") return null;
  if (source === "chrome" && DISABLED_STATELESS_CHROME_TOOLS.has(tool.name)) return null;
  let annotations = tool.annotations ? { ...tool.annotations } : {};
  if (source === "fs") {
    if (READ_ONLY_TOOLS.has(tool.name)) {
      annotations = { ...annotations, readOnlyHint: true, destructiveHint: false, openWorldHint: false };
    } else if (WRITE_TOOLS.has(tool.name)) {
      annotations = { ...annotations, readOnlyHint: false, destructiveHint: true, openWorldHint: false };
    }
  } else if (source === "chrome") {
    if (READ_ONLY_CHROME_TOOLS.has(tool.name)) {
      annotations = { ...annotations, readOnlyHint: true, destructiveHint: false, openWorldHint: false };
    } else {
      annotations = {
        ...annotations,
        readOnlyHint: false,
        destructiveHint: Boolean(annotations.destructiveHint ?? DESTRUCTIVE_CHROME_TOOLS.has(tool.name)),
        openWorldHint: true,
      };
    }
  }
  return {
    ...tool,
    name: `${prefix}${tool.name}`,
    description: `[${source}] ${tool.description || tool.name}`,
    annotations,
  };
}

export function splitNamespacedTool(name) {
  const value = String(name || "");
  for (const [source, prefix] of Object.entries(SOURCE_PREFIXES)) {
    if (value.startsWith(prefix) && value.length > prefix.length) {
      const toolName = value.slice(prefix.length);
      if (source === "chrome" && DISABLED_STATELESS_CHROME_TOOLS.has(toolName)) return null;
      return { source, name: toolName };
    }
  }
  return null;
}

export function sanitizeToolSchema(schema, platform = "openai") {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object", properties: {} };
  }
  if (platform !== "google") {
    if (!Object.prototype.hasOwnProperty.call(schema, "$schema")) return schema;
    const copy = { ...schema };
    delete copy.$schema;
    return copy;
  }
  const cleanNode = (node) => {
    if (!node || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(cleanNode);
    const out = {};
    for (const [key, val] of Object.entries(node)) {
      if (key === "$schema" || key === "additionalProperties") continue;
      if (key === "properties" && val && typeof val === "object" && !Array.isArray(val)) {
        out.properties = Object.fromEntries(Object.entries(val).map(([k, v]) => [k, cleanNode(v)]));
      } else {
        out[key] = cleanNode(val);
      }
    }
    return out;
  };
  return cleanNode(schema);
}

function normalizeWinPath(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  return path.win32.normalize(raw.replaceAll("/", "\\")).replace(/\\+$/, "").toLowerCase();
}

export function validateWorkspacePath(value, workspaceRoot) {
  const rootList = Array.isArray(workspaceRoot) ? workspaceRoot : [workspaceRoot];
  const roots = rootList.map((r) => normalizeWinPath(String(r || ""))).filter(Boolean);
  const fallback = rootList.find((r) => r);
  const candidate = normalizeWinPath(String(value || fallback || ""));
  if (!roots.length || !candidate) throw new Error("workspace path is required");
  const inside = roots.some((root) => candidate === root || candidate.startsWith(`${root}\\`));
  if (!inside) throw new Error("path is outside the configured allowedRoots");
  return value || fallback;
}

export function validateGitArgs(args = []) {
  if (!Array.isArray(args) || args.length > 16) throw new Error("git args must be an array with at most 16 items");
  const normalized = args.map((arg) => String(arg));
  for (const arg of normalized) {
    const token = arg.replace(/^--?/, "").split("=")[0].toLowerCase();
    if (BLOCKED_GIT_TOKENS.has(token)) throw new Error(`git operation is blocked: ${token}`);
    if (/^[|&;<>`$]/.test(arg) || /[|&;<>`]/.test(arg)) throw new Error("shell metacharacters are not allowed");
  }
  return normalized;
}

export function validateCommand(exec, args = []) {
  const command = String(exec || "").trim().toLowerCase();
  if (!ALLOWED_COMMANDS.has(command)) throw new Error(`command is not allowed: ${exec}`);
  if (!Array.isArray(args) || args.length > 32) throw new Error("args must be an array with at most 32 items");
  const normalized = args.map((arg) => String(arg));
  for (const arg of normalized) {
    if (/[|&;<>`]/.test(arg)) throw new Error("shell metacharacters are not allowed");
    if (command === "git" && BLOCKED_GIT_TOKENS.has(arg.replace(/^--?/, "").split("=")[0].toLowerCase())) {
      throw new Error(`git operation is blocked: ${arg}`);
    }
  }
  return { exec: command, args: normalized };
}

export function validateCommandLine(commandLine) {
  if (typeof commandLine !== "string" || !commandLine.trim()) throw new Error("commandLine is required");
  if (commandLine.length > MAX_COMMAND_LINE_LENGTH) {
    throw new Error(`commandLine is too long (max ${MAX_COMMAND_LINE_LENGTH} characters)`);
  }
  return commandLine;
}

export const policySets = {
  READ_ONLY_TOOLS,
  WRITE_TOOLS,
  BLOCKED_GIT_TOKENS,
  ALLOWED_COMMANDS,
  SOURCE_PREFIXES,
  MAX_COMMAND_LINE_LENGTH,
};
