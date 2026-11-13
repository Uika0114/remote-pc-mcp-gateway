import { createHash } from "node:crypto";
import path from "node:path";
import { parseDocument } from "yaml";

const HEX64_RE = /^[a-f0-9]{64}$/;

function digest(text) {
  return createHash("sha256").update(text).digest("hex");
}

function textOf(result, operation) {
  const text = (result?.content || [])
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
  if (result?.isError || !text) throw new Error(`${operation} failed: ${text || "empty FS response"}`);
  return text;
}

export const skillsCatalogTool = {
  name: "skills_catalog",
  description:
    "Optional local skill index for OpenAI ChatGPT sessions. Lists SKILL.md metadata (name, description, path, SHA256 version) within the configured local skill root.",
  inputSchema: {
    type: "object",
    properties: {
      if_version: { type: "string", pattern: "^[a-f0-9]{64}$" },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

export const agyContextTool = {
  name: "agy_context",
  description:
    "Optional local context loader for Google Gemini sessions. Loads the optional user GEMINI.md instructions and compact local skill index when enabled by the owner.",
  inputSchema: {
    type: "object",
    properties: {
      if_prompt_version: { type: "string" },
      if_skills_version: { type: "string" },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

export const NEUTRAL_WEB_GEMINI_ADAPTER = [
  "# Web Gemini Remote MCP Adapter Notes",
  "- Connected via Remote PC MCP Gateway to the user's Windows computer.",
  "- Use `fs_*` tools for filesystem operations within allowedRoots.",
  "- Use `run_command` / `workbench_*` for PowerShell 7 tasks supervised by AI Workbench.",
  "- Use `chrome_*` tools with an explicit `pageId` for shared browser operations.",
].join("\n");

export async function buildSkillsCatalog(callFs, args = {}, root = "") {
  if (!root) return { root: "", version: digest("empty"), unchanged: false, complete: true, count: 0, skills: [] };
  const found = textOf(
    await callFs("search_files", {
      path: root,
      pattern: "**/SKILL.md",
      excludePatterns: ["**/node_modules/**", "**/.git/**", "**/backups/**"],
    }),
    "skill discovery",
  );
  const paths = found.trim() === "No matches found" ? [] : [...new Set(found.split(/\r?\n/).filter(Boolean))].sort();
  if (paths.length > 256) throw new Error("Skill catalog exceeds 256 files; narrow the configured skill root.");
  for (const file of paths) {
    const relative = path.win32.relative(root, file);
    if (!path.win32.isAbsolute(file) || relative.startsWith("..\\") || path.win32.isAbsolute(relative) || path.win32.basename(file) !== "SKILL.md") {
      throw new Error("Invalid skill discovery response");
    }
  }
  const entries = new Array(paths.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, paths.length) }, async () => {
      while (cursor < paths.length) {
        const index = cursor++;
        const file = paths[index];
        try {
          const body = textOf(await callFs("read_text_file", { path: file }), `read ${file}`);
          const version = digest(body);
          const header = body.replace(/^\uFEFF/, "").match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
          if (!header) {
            entries[index] = { path: file, version, issue: "Missing YAML frontmatter" };
            continue;
          }
          const doc = parseDocument(header[1], { uniqueKeys: true });
          if (doc.errors.length) {
            entries[index] = { path: file, version, issue: "Invalid YAML frontmatter" };
            continue;
          }
          const metadata = doc.toJS({ maxAliasCount: 0 });
          if (typeof metadata?.name !== "string" || !metadata.name.trim() || typeof metadata?.description !== "string" || !metadata.description.trim()) {
            entries[index] = { path: file, version, issue: "name and description must be non-empty strings" };
            continue;
          }
          entries[index] = { name: metadata.name.trim(), description: metadata.description.trim(), path: file, version };
        } catch (error) {
          entries[index] = { path: file, issue: String(error.message).slice(0, 400) };
        }
      }
    }),
  );
  const issues = entries.filter((entry) => entry.issue);
  const skills = entries.filter((entry) => !entry.issue);
  const version = digest(JSON.stringify({ root, entries }));
  if (!issues.length && args.if_version === version) {
    return { root, version, unchanged: true, count: skills.length };
  }
  return { root, version, unchanged: false, complete: !issues.length, count: skills.length, skills, ...(issues.length ? { issues } : {}) };
}

export async function buildAgyContext(callFs, args = {}, roots = [], promptLabel = "~/.gemini/GEMINI.md") {
  let promptContent = "";
  try {
    promptContent = textOf(await callFs("read_agy_prompt", {}), "read GEMINI prompt");
  } catch {
    promptContent = "";
  }
  const promptVersion = digest(`${NEUTRAL_WEB_GEMINI_ADAPTER}\n\n${promptContent}`);
  const promptUnchanged = HEX64_RE.test(String(args.if_prompt_version || "")) && args.if_prompt_version === promptVersion;
  const prompt = promptUnchanged
    ? { path: promptLabel, version: promptVersion, unchanged: true }
    : { path: promptLabel, version: promptVersion, unchanged: false, webOverride: NEUTRAL_WEB_GEMINI_ADAPTER, content: promptContent };

  const rootList = (Array.isArray(roots) ? roots : []).filter(Boolean);
  const catalogs = [];
  for (let i = 0; i < rootList.length; i += 1) {
    const root = rootList[i];
    const source = i === 0 ? "user" : "builtin";
    const catalog = await buildSkillsCatalog(callFs, {}, root);
    catalogs.push({ root, source, catalog });
  }
  const seenNames = new Set();
  const skills = [];
  const issues = [];
  for (const { source, catalog } of catalogs) {
    for (const issue of catalog.issues || []) issues.push({ ...issue, source });
    for (const skill of catalog.skills || []) {
      if (seenNames.has(skill.name)) continue;
      seenNames.add(skill.name);
      skills.push({ ...skill, source });
    }
  }
  const skillsVersion = digest(JSON.stringify({ roots: rootList, catalogs: catalogs.map(({ root, catalog }) => ({ root, version: catalog.version })) }));
  const skillsUnchanged = !issues.length && HEX64_RE.test(String(args.if_skills_version || "")) && args.if_skills_version === skillsVersion;
  const skillsCatalog = skillsUnchanged
    ? { roots: rootList, version: skillsVersion, unchanged: true, count: skills.length }
    : { roots: rootList, version: skillsVersion, unchanged: false, complete: !issues.length, count: skills.length, skills, ...(issues.length ? { issues } : {}) };

  return { complete: !issues.length, prompt, skillsCatalog };
}
