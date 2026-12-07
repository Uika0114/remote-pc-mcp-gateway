#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const CAP = {
  grepDefaultResults: 60,
  grepMaxResults: 400,
  grepMaxContext: 6,
  searchDefaultResults: 500,
  searchMaxResults: 2000,
  searchMaxVisited: 80000,
  readDefaultLimit: 400,
  readMaxLines: 4000,
  treeDefaultDepth: 2,
  treeMaxDepth: 8,
  treeMaxEntries: 2000,
  maxOutputChars: 60000,
};

const DEFAULT_EXCLUDES = [
  "node_modules", ".git", "dist", "build", "coverage",
  ".next", ".nuxt", "out", "bin", ".vite", ".turbo",
  ".godot", "__pycache__", ".pytest_cache",
  ".system_generated", "antigravity-browser-profile",
];

const WIN = process.platform === "win32";
const rootsRealCache = new Map();
let cachedRgBinary = null;

function resolveRgBinary() {
  if (cachedRgBinary) return cachedRgBinary;
  const exts = WIN ? [".exe"] : [""];
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const rawDir of dirs) {
    const dir = rawDir.replace(/^"|"$/g, "");
    for (const ext of exts) {
      const cand = path.join(dir, `rg${ext}`);
      try {
        if (!fs.existsSync(cand) || !fs.statSync(cand).isFile()) continue;
        const probe = spawnSync(cand, ["--version"], { windowsHide: true, timeout: 1500, stdio: "ignore" });
        if (probe.status === 0) {
          cachedRgBinary = cand;
          return cand;
        }
      } catch {}
    }
  }
  cachedRgBinary = "rg";
  return cachedRgBinary;
}

async function realpathSafe(p) {
  try { return await fsp.realpath(p); }
  catch { return null; }
}

async function getRealRoots(allowedRoots) {
  const key = JSON.stringify(allowedRoots || []);
  if (rootsRealCache.has(key)) return rootsRealCache.get(key);
  const out = [];
  for (const r of allowedRoots || []) {
    const resolved = path.resolve(r);
    const real = await realpathSafe(resolved);
    out.push(real || resolved);
  }
  rootsRealCache.set(key, out);
  return out;
}

function isUnder(child, root) {
  let c = child;
  let p = root;
  if (WIN) {
    c = c.toLowerCase();
    p = p.toLowerCase();
  }
  const pSep = p.endsWith(path.sep) ? p : p + path.sep;
  return c === p || c.startsWith(pSep);
}

async function assertUnderRoots(target, allowedRoots) {
  if (typeof target !== "string" || !target.length) {
    const e = new Error("path must be a non-empty string");
    e.code = "EBADPATH";
    throw e;
  }
  const resolved = path.resolve(target);
  const real = await realpathSafe(resolved);
  const check = real || resolved;
  const realRoots = await getRealRoots(allowedRoots);
  const ok = realRoots.some((rr) => isUnder(check, rr));
  if (!ok) {
    const e = new Error(`path not within allowed directories: ${target}`);
    e.code = "EACCES_ROOT";
    throw e;
  }
  return check;
}

function clampInt(v, def, min, max) {
  const n = Number.isFinite(Number(v)) ? Math.floor(Number(v)) : def;
  return Math.max(min, Math.min(max, n));
}

function truncateText(text, extraNote) {
  if (text.length <= CAP.maxOutputChars) return text;
  const note = `\n... [truncated at ${CAP.maxOutputChars} chars${extraNote ? "; " + extraNote : ""}]`;
  const room = Math.max(0, CAP.maxOutputChars - note.length);
  return text.slice(0, room) + note;
}

function textResult(text) {
  return { content: [{ type: "text", text }] };
}

function errorResult(message) {
  return { content: [{ type: "text", text: `ERROR: ${message}` }], isError: true };
}

function globToRegExp(glob) {
  let re = "^";
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i += 1;
        if (glob[i + 1] === "/") i += 1;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if ("\\^$+.()|{}[]".indexOf(c) >= 0) {
      re += "\\" + c;
    } else if (c === "/") {
      re += "/";
    } else {
      re += c;
    }
  }
  return new RegExp(re + "$");
}

function compileGlobs(globs) {
  return (globs || []).map((g) => {
    const neg = g.startsWith("!");
    const body = neg ? g.slice(1) : g;
    return { re: globToRegExp(body), hasSlash: body.indexOf("/") >= 0, neg };
  });
}

function matchesGlobs(fullPath, root, compiled) {
  if (!compiled.length) return true;
  const rel = path.relative(root, fullPath).split(path.sep).join("/");
  const base = path.basename(fullPath);
  const hit = (g) => g.re.test(rel) || (!g.hasSlash && g.re.test(base));
  if (compiled.some((g) => g.neg && hit(g))) return false;
  const inc = compiled.filter((g) => !g.neg);
  return !inc.length || inc.some(hit);
}

const REGEX_HINT_RE = /\||\.\*|\.\+|\\[dswbDSWB]/;
const RG_LINE_NO_RE = /(\d+)([:-])/y;

function displayPath(p) {
  return p.split(path.sep).join("/");
}

function formatGroups(groups, maxResults) {
  const lines = [];
  let shown = 0;
  let total = 0;
  for (const g of groups) {
    let started = false;
    let gap = false;
    for (const r of g.rows) {
      if (r.sep) {
        gap = started;
        continue;
      }
      total += 1;
      if (shown >= maxResults) continue;
      if (!started) {
        lines.push(displayPath(g.file));
        started = true;
      } else if (gap) {
        lines.push("--");
      }
      gap = false;
      lines.push(`${r.n}${r.match ? ":" : "-"}${r.text}`);
      shown += 1;
    }
  }
  return { text: lines.join("\n"), shown, total };
}

function finishGrep(opts, groups, note, uncounted = 0) {
  const { text, shown, total: kept } = formatGroups(groups, opts.maxResults);
  const total = kept + uncounted;
  let out = text;
  if (!total) {
    out = "(no matches)";
    if (!opts.isRegex && REGEX_HINT_RE.test(opts.pattern)) {
      out += "\n[hint: pattern looks like a regular expression but is_regex is false (literal search); set is_regex: true]";
    }
  }
  let finalNote = note;
  if (!finalNote && total > shown) finalNote = `${total - shown}+ more lines omitted; raise max_results or narrow pattern/glob`;
  if (finalNote) out += `\n... [${finalNote}]`;
  return textResult(truncateText(out, finalNote));
}

export async function grepFiles(args = {}, allowedRoots = []) {
  if (!args.path) return errorResult("grep_files requires 'path'");
  if (typeof args.pattern !== "string" || !args.pattern.length) return errorResult("grep_files requires non-empty 'pattern'");
  let root;
  try { root = await assertUnderRoots(args.path, allowedRoots); }
  catch (e) { return errorResult(e.message); }
  let isFile;
  try { isFile = (await fsp.stat(root)).isFile(); }
  catch (e) { return errorResult(`grep_files failed: ${e.message}`); }

  const opts = {
    root,
    isFile,
    pattern: args.pattern,
    isRegex: Boolean(args.is_regex),
    context: clampInt(args.context, 0, 0, CAP.grepMaxContext),
    maxResults: clampInt(args.max_results, CAP.grepDefaultResults, 1, CAP.grepMaxResults),
    globs: [].concat(args.glob || []).filter((g) => typeof g === "string" && g.length),
  };

  try {
    return await grepWithRg(opts);
  } catch (e) {
    if (e && (e.code === "ENOENT" || e.rgFallback)) {
      try { return await grepWithJs(opts); }
      catch (e2) { return errorResult(`grep_files (js fallback) failed: ${e2.message}`); }
    }
    return errorResult(`grep_files failed: ${e.message}`);
  }
}

function grepWithRg(opts) {
  return new Promise((resolve, reject) => {
    const cwd = opts.isFile ? path.dirname(opts.root) : opts.root;
    const target = opts.isFile ? path.basename(opts.root) : ".";
    const rgArgs = ["--line-number", "--with-filename", "--null", "--color", "never"];
    if (!opts.isRegex) rgArgs.push("--fixed-strings");
    if (opts.context > 0) rgArgs.push("--context", String(opts.context));
    for (const g of opts.globs) rgArgs.push("--glob", g);
    for (const ex of DEFAULT_EXCLUDES) rgArgs.push("--glob", `!**/${ex}/**`);
    rgArgs.push("--", opts.pattern, target);

    const child = spawn(resolveRgBinary(), rgArgs, { windowsHide: true, cwd });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    let pend = [];
    let err = "";
    let outChars = 0;
    let stopped = null;
    const byFile = new Map();
    let last = null;
    let lastRel = null;
    let lastFile = null;
    let kept = 0;
    let uncounted = 0;

    const take = (line) => {
      const z = line.indexOf("\0");
      if (z < 0) {
        if (line === "--" && last && kept < opts.maxResults) last.rows.push({ sep: true });
        return;
      }
      if (kept >= opts.maxResults) {
        uncounted += 1;
        return;
      }
      RG_LINE_NO_RE.lastIndex = z + 1;
      const m = RG_LINE_NO_RE.exec(line);
      if (!m) return;
      const rel = line.slice(0, z);
      if (rel !== lastRel) {
        lastRel = rel;
        lastFile = path.resolve(cwd, rel);
      }
      let g = byFile.get(lastFile);
      if (!g) {
        g = { file: lastFile, rows: [] };
        byFile.set(lastFile, g);
      } else if (last !== g) {
        g.rows.push({ sep: true });
      }
      g.rows.push({ n: Number(m[1]), match: m[2] === ":", text: line.slice(RG_LINE_NO_RE.lastIndex) });
      kept += 1;
      last = g;
    };

    const emit = (line) => {
      take(line.charCodeAt(line.length - 1) === 13 ? line.slice(0, -1) : line);
      if (kept >= opts.maxResults && uncounted > 0) stopped = "limit";
    };

    child.on("error", reject);
    child.stdout.on("data", (d) => {
      if (stopped) return;
      outChars += d.length;
      let start = 0;
      let nl;
      while (!stopped && (nl = d.indexOf("\n", start)) >= 0) {
        let piece = d.slice(start, nl);
        if (pend.length) {
          pend.push(piece);
          piece = pend.join("");
          pend = [];
        }
        emit(piece);
        start = nl + 1;
      }
      if (!stopped && start < d.length) pend.push(d.slice(start));
      if (!stopped && outChars > CAP.maxOutputChars * 2) stopped = "memory";
      if (stopped) {
        pend = [];
        try { child.kill(); } catch {}
      }
    });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => {
      if (code !== 0 && code !== 1 && !stopped) {
        const failure = new Error(err.trim() || `ripgrep error (exit ${code})`);
        if (code !== 2) failure.rgFallback = true;
        return reject(failure);
      }
      if (!stopped && pend.length) emit(pend.join(""));
      const note = stopped === "memory"
        ? "output truncated early to protect memory; narrow the search"
        : stopped === "limit"
          ? `more lines omitted (search stopped at max_results=${opts.maxResults}); raise max_results or narrow pattern/glob`
          : undefined;
      resolve(finishGrep(opts, [...byFile.values()], note, uncounted));
    });
  });
}

async function grepWithJs(opts) {
  const matcher = opts.isRegex ? new RegExp(opts.pattern) : { test: (line) => line.indexOf(opts.pattern) >= 0 };
  const compiled = compileGlobs(opts.globs);
  const groups = [];
  let collected = 0;
  let scanned = 0;
  const excludes = new Set(DEFAULT_EXCLUDES);

  async function scanFile(full) {
    if (collected >= opts.maxResults) return;
    if (!matchesGlobs(full, opts.root, compiled)) return;
    scanned += 1;
    if (scanned > 20000) return;
    let content;
    try { content = await fsp.readFile(full, "utf8"); }
    catch { return; }
    const fileLines = content.split(/\r?\n/);
    if (fileLines.length && fileLines[fileLines.length - 1] === "") fileLines.pop();
    const show = new Map();
    for (let i = 0; i < fileLines.length; i += 1) {
      if (!matcher.test(fileLines[i])) continue;
      const lo = Math.max(0, i - opts.context);
      const hi = Math.min(fileLines.length - 1, i + opts.context);
      for (let j = lo; j <= hi; j += 1) show.set(j, show.get(j) === true || j === i);
    }
    if (!show.size) return;
    const rows = [];
    let prev = -2;
    for (const j of [...show.keys()].sort((a, b) => a - b)) {
      if (collected >= opts.maxResults) break;
      if (opts.context > 0 && prev >= 0 && j > prev + 1) rows.push({ sep: true });
      rows.push({ n: j + 1, match: show.get(j), text: fileLines[j] });
      collected += 1;
      prev = j;
    }
    groups.push({ file: full, rows });
  }

  async function walk(dir) {
    if (collected >= opts.maxResults) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch { return; }
    for (const ent of entries) {
      if (collected >= opts.maxResults) return;
      if (excludes.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { await walk(full); continue; }
      if (ent.isFile()) await scanFile(full);
    }
  }

  if (opts.isFile) await scanFile(opts.root);
  else await walk(opts.root);

  return finishGrep(opts, groups, collected >= opts.maxResults ? `capped at ${opts.maxResults} lines; narrow pattern/glob` : undefined);
}

export async function readFileLines(args = {}, allowedRoots = []) {
  if (!args.path) return errorResult("read_file_lines requires 'path'");
  let resolved;
  try { resolved = await assertUnderRoots(args.path, allowedRoots); }
  catch (e) { return errorResult(e.message); }
  if (args.offset != null && !(Number(args.offset) >= 1)) return errorResult("offset must be a 1-based line number >= 1");
  const offset = clampInt(args.offset, 1, 1, Number.MAX_SAFE_INTEGER);
  const limit = clampInt(args.limit, CAP.readDefaultLimit, 1, CAP.readMaxLines);
  try {
    const stat = await fsp.stat(resolved);
    if (!stat.isFile()) return errorResult(`not a file: ${args.path}`);
    const content = await fsp.readFile(resolved, args.encoding || "utf8");
    const allLines = content.split(/\r?\n/);
    const start = offset - 1;
    const slice = allLines.slice(start, start + limit);
    if (!slice.length) return textResult(`(no lines in range; file has ${allLines.length} lines)`);
    const numbered = slice.map((l, i) => `${start + i + 1}\t${l}`).join("\n");
    const end = start + slice.length;
    let text = numbered;
    if (offset > 1 || end < allLines.length) text += `\n... [showing lines ${offset}-${end} of ${allLines.length}]`;
    return textResult(truncateText(text));
  } catch (e) {
    return errorResult(`read_file_lines failed: ${e.message}`);
  }
}

export async function directoryTreeLimited(args = {}, allowedRoots = []) {
  if (!args.path) return errorResult("directory_tree_limited requires 'path'");
  let root;
  try { root = await assertUnderRoots(args.path, allowedRoots); }
  catch (e) { return errorResult(e.message); }
  const maxDepth = clampInt(args.max_depth, CAP.treeDefaultDepth, 0, CAP.treeMaxDepth);
  const excludes = new Set([...DEFAULT_EXCLUDES, ...[].concat(args.exclude || []).filter((x) => typeof x === "string")]);
  const dirsOnly = Boolean(args.dirs_only);

  const lines = [];
  let count = 0;
  let truncated = false;

  async function walk(dir, depth, prefix) {
    if (truncated) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch { return; }
    entries.sort((a, b) => {
      const ad = a.isDirectory();
      const bd = b.isDirectory();
      if (ad !== bd) return ad ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const ent of entries) {
      if (truncated) return;
      if (excludes.has(ent.name)) continue;
      const isDir = ent.isDirectory();
      if (dirsOnly && !isDir) continue;
      if (count >= CAP.treeMaxEntries) { truncated = true; return; }
      count += 1;
      lines.push(`${prefix}${ent.name}${isDir ? "/" : ""}`);
      if (isDir && depth < maxDepth) await walk(path.join(dir, ent.name), depth + 1, prefix + "  ");
    }
  }

  try {
    const stat = await fsp.stat(root);
    if (!stat.isDirectory()) return errorResult(`not a directory: ${args.path}`);
    await walk(root, 0, "");
    let text = lines.length ? lines.join("\n") : "(empty)";
    if (truncated) text += `\n... [truncated at ${CAP.treeMaxEntries} entries; reduce max_depth or add exclude]`;
    return textResult(truncateText(text));
  } catch (e) {
    return errorResult(`directory_tree_limited failed: ${e.message}`);
  }
}

function buildDiff(relPath, oldBlock, newBlock, startLine) {
  const oldLines = oldBlock.length ? oldBlock.split(/\r?\n/) : [];
  const newLines = newBlock.length ? newBlock.split(/\r?\n/) : [];
  const parts = [`--- ${relPath} (lines ${startLine}-${startLine + Math.max(oldLines.length, 1) - 1})`, `+++ ${relPath} (edited)`];
  for (const l of oldLines) parts.push(`- ${l}`);
  for (const l of newLines) parts.push(`+ ${l}`);
  return parts.join("\n");
}

const MISMATCH_SHOW_LINES = 10;
function mismatchReport(expected, actual, startLine, endLine) {
  const ex = expected.split("\n");
  const ac = actual.split("\n");
  let i = 0;
  while (i < ex.length && i < ac.length && ex[i] === ac[i]) i += 1;
  const at = startLine + i;
  const show = (arr) => arr.slice(i, i + MISMATCH_SHOW_LINES).join("\n") || "(no more lines)";
  return (
    `verification failed: lines ${startLine}-${endLine} do not match expected_text (expected ${ex.length} lines, actual ${ac.length} lines); first difference at line ${at}\n` +
    `--- expected (from line ${at}) ---\n${show(ex)}\n--- actual (from line ${at}) ---\n${show(ac)}`
  );
}

export async function editFileAtLine(args = {}, allowedRoots = []) {
  if (!args.path) return errorResult("edit_file_at_line requires 'path'");
  let resolved;
  try { resolved = await assertUnderRoots(args.path, allowedRoots); }
  catch (e) { return errorResult(e.message); }
  if (!(Number(args.start_line) >= 1)) return errorResult("edit_file_at_line requires 'start_line' (1-based, >= 1)");
  if (typeof args.new_text !== "string") return errorResult("edit_file_at_line requires 'new_text' (string)");
  const startLine = clampInt(args.start_line, 1, 1, Number.MAX_SAFE_INTEGER);
  const endLine = args.end_line != null ? clampInt(args.end_line, startLine, 1, Number.MAX_SAFE_INTEGER) : startLine;
  if (endLine < startLine) return errorResult("end_line must be >= start_line");
  const dryRun = Boolean(args.dry_run);

  try {
    const orig = await fsp.readFile(resolved, "utf8");
    const eol = orig.includes("\r\n") ? "\r\n" : "\n";
    const lines = orig.split(/\r?\n/);
    if (startLine > lines.length) return errorResult(`start_line ${startLine} beyond file length ${lines.length}`);
    const s = startLine - 1;
    const e = Math.min(endLine, lines.length);
    const oldBlock = lines.slice(s, e).join(eol);

    if (typeof args.expected_text === "string") {
      const normExpected = args.expected_text.replace(/\r\n/g, "\n");
      const normActual = oldBlock.replace(/\r\n/g, "\n");
      if (normExpected !== normActual) return errorResult(mismatchReport(normExpected, normActual, startLine, endLine));
    }

    const newBlockLines = args.new_text === "" ? [] : args.new_text.split(/\r?\n/);
    const updatedContent = [...lines.slice(0, s), ...newBlockLines, ...lines.slice(e)].join(eol);
    if (dryRun) return textResult(`[dry_run] no file written\n${truncateText(buildDiff(args.path, oldBlock, args.new_text, startLine))}`);
    await fsp.writeFile(resolved, updatedContent, "utf8");
    const removed = e - s;
    const added = newBlockLines.length;
    const now = added ? `now ${startLine}-${startLine + added - 1}` : "deleted";
    return textResult(`edited ${args.path} lines ${startLine}-${e} -> ${now} (${removed} -> ${added} lines)`);
  } catch (e) {
    return errorResult(`edit_file_at_line failed: ${e.message}`);
  }
}

function searchGlobBodyToRegExp(pat) {
  const norm = pat.replace(/\\/g, "/").replace(/^\.\//, "");
  let re = "";
  for (let i = 0; i < norm.length; i += 1) {
    if (norm.startsWith("**/", i)) {
      re += "(?:.+/)?";
      i += 2;
    } else if (norm.slice(i) === "/**") {
      re += "(?:/.*)?";
      i += 2;
    } else if (norm.startsWith("/**/", i)) {
      re += "/(?:.+/)?";
      i += 3;
    } else if (norm.startsWith("**", i)) {
      re += ".*";
      i += 1;
    } else {
      const c = norm[i];
      if (c === "*") re += "[^/]*";
      else if (c === "?") re += "[^/]";
      else if (c === "{") {
        const close = norm.indexOf("}", i + 1);
        if (close > i + 1) {
          const alts = norm.slice(i + 1, close).split(",").map((s) => searchGlobBodyToRegExp(s));
          re += `(?:${alts.join("|")})`;
          i = close;
        } else re += "\\{";
      } else if (c === "[") {
        const close = norm.indexOf("]", i + 1);
        if (close > i + 1) {
          const inner = norm.slice(i + 1, close);
          re += "[" + (inner.startsWith("!") ? "^" + inner.slice(1) : inner) + "]";
          i = close;
        } else re += "\\[";
      } else if ("\\^$+.()|{}".indexOf(c) >= 0) re += "\\" + c;
      else re += c;
    }
  }
  return re;
}

function compileSearchGlob(pat) {
  return new RegExp(`^${searchGlobBodyToRegExp(pat)}$`, WIN ? "i" : "");
}

function toRgRootedGlob(pat) {
  const n = pat.replace(/\\/g, "/").replace(/^\.\//, "");
  return n.startsWith("**/") || n === "**" ? n : `/${n}`;
}

function searchFilesWithRg({ walkRoot, normPattern, rawExcludes, matchRe, excludeRes, maxResults, realRoots, includeDirs = false }) {
  return new Promise((resolve, reject) => {
    const globFlag = WIN ? "--iglob" : "--glob";
    const rgArgs = ["--files", "--hidden", "--no-ignore", "--color", "never"];
    for (const ex of DEFAULT_EXCLUDES) rgArgs.push(globFlag, `!**/${ex}/**`);
    for (const ep of rawExcludes) rgArgs.push(globFlag, `!${toRgRootedGlob(ep)}`);
    if (!includeDirs) rgArgs.push(globFlag, toRgRootedGlob(normPattern));
    rgArgs.push(".");

    const child = spawn(resolveRgBinary(), rgArgs, { windowsHide: true, cwd: walkRoot });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    let rem = "";
    let err = "";
    const rawRelPaths = [];
    const seenDirs = includeDirs ? new Set() : null;
    let stopped = false;

    const tryAddCandidate = (rel) => {
      if (stopped) return;
      if (!matchRe.test(rel) || excludeRes.some((re) => re.test(rel))) return;
      if (rawRelPaths.length >= maxResults) {
        stopped = true;
        try { child.kill(); } catch {}
        return;
      }
      rawRelPaths.push(rel);
    };

    const pushLine = (line) => {
      const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (!clean) return;
      const rel = clean.replace(/\\/g, "/").replace(/^\.\//, "");
      if (includeDirs) {
        let slash = rel.indexOf("/");
        while (slash > 0 && !stopped) {
          const dirRel = rel.slice(0, slash);
          const dirKey = WIN ? dirRel.toLowerCase() : dirRel;
          if (!seenDirs.has(dirKey)) {
            seenDirs.add(dirKey);
            tryAddCandidate(dirRel);
          }
          slash = rel.indexOf("/", slash + 1);
        }
      }
      tryAddCandidate(rel);
    };

    child.on("error", reject);
    child.stdout.on("data", (chunk) => {
      if (stopped) return;
      const combined = rem + chunk;
      let start = 0;
      let nl;
      while (!stopped && (nl = combined.indexOf("\n", start)) >= 0) {
        pushLine(combined.slice(start, nl));
        start = nl + 1;
      }
      rem = stopped ? "" : combined.slice(start);
    });
    child.stderr.on("data", (d) => { err = (err + d).slice(-1000); });
    child.on("close", async (code) => {
      if (code !== 0 && code !== 1 && !stopped) return reject(new Error(err.trim() || `rg --files error (exit ${code})`));
      if (!stopped && rem) pushLine(rem);
      const matches = [];
      for (const rel of rawRelPaths) {
        const full = path.join(walkRoot, ...rel.split("/"));
        try {
          const st = await fsp.lstat(full);
          if (st.isSymbolicLink()) {
            const real = await realpathSafe(full);
            if (!real || !realRoots.some((rr) => isUnder(real, rr))) continue;
          }
          matches.push(full);
        } catch {}
      }
      resolve({
        matches,
        stopReason: stopped ? `capped at ${maxResults} matches; raise max_results or narrow pattern` : null,
      });
    });
  });
}

export async function searchFiles(args = {}, allowedRoots = []) {
  if (!args.path) return errorResult("search_files requires 'path'");
  if (typeof args.pattern !== "string" || !args.pattern.length) return errorResult("search_files requires non-empty 'pattern'");
  let root;
  try { root = await assertUnderRoots(args.path, allowedRoots); }
  catch (e) { return errorResult(e.message); }
  const resolvedInput = path.resolve(args.path);
  let rootStat;
  let walkRoot = root;
  try {
    rootStat = await fsp.stat(root);
    if (!(await fsp.lstat(resolvedInput)).isSymbolicLink()) walkRoot = resolvedInput;
  } catch (e) { return errorResult(`search_files failed: ${e.message}`); }
  if (!rootStat.isDirectory()) return errorResult(`not a directory: ${args.path}`);

  const maxResults = clampInt(args.max_results, CAP.searchDefaultResults, 1, CAP.searchMaxResults);
  const normPattern = args.pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  const canRecurse = normPattern.includes("/") || normPattern.includes("**") || normPattern.includes("{");
  const rawExcludes = [].concat(args.excludePatterns || []).filter((p) => typeof p === "string" && p.length);
  const matchRe = compileSearchGlob(normPattern);
  const excludeRes = rawExcludes.map(compileSearchGlob);
  const defaultExcludes = new Set(WIN ? DEFAULT_EXCLUDES.map((x) => x.toLowerCase()) : DEFAULT_EXCLUDES);
  const realRoots = await getRealRoots(allowedRoots);

  if (canRecurse) {
    try {
      const looksLikeFilePattern = /\.[^./*?]+$/.test(normPattern);
      const rgRes = await searchFilesWithRg({
        walkRoot,
        normPattern,
        rawExcludes,
        matchRe,
        excludeRes,
        maxResults,
        realRoots,
        includeDirs: !looksLikeFilePattern,
      });
      let out = rgRes.matches.length ? rgRes.matches.join("\n") : "No matches found";
      if (rgRes.stopReason) out += `\n... [${rgRes.stopReason}]`;
      return textResult(truncateText(out, rgRes.stopReason));
    } catch {}
  }

  const visitedSymlinkDirs = new Set([WIN ? root.toLowerCase() : root]);
  const matches = [];
  let visitedEntries = 0;
  let visitedDirs = 0;
  let stopReason = null;

  async function walk(dir, relPrefix) {
    if (stopReason) return;
    visitedDirs += 1;
    if ((visitedDirs & 63) === 0) await new Promise((r) => setImmediate(r));
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch { return; }
    for (const ent of entries) {
      if (stopReason) return;
      visitedEntries += 1;
      if (visitedEntries > CAP.searchMaxVisited) {
        stopReason = `scan limit (${CAP.searchMaxVisited} entries) reached; narrow path or pattern`;
        return;
      }
      const nameKey = WIN ? ent.name.toLowerCase() : ent.name;
      if (defaultExcludes.has(nameKey)) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (excludeRes.some((re) => re.test(rel))) continue;

      const full = path.join(dir, ent.name);
      let isDir = ent.isDirectory();
      if (ent.isSymbolicLink()) {
        const real = await realpathSafe(full);
        if (!real || !realRoots.some((rr) => isUnder(real, rr))) continue;
        try {
          const st = await fsp.stat(real);
          isDir = st.isDirectory();
          if (isDir) {
            const symKey = WIN ? real.toLowerCase() : real;
            if (visitedSymlinkDirs.has(symKey)) continue;
            visitedSymlinkDirs.add(symKey);
          }
        } catch { continue; }
      }

      if (matchRe.test(rel)) {
        if (matches.length >= maxResults) {
          stopReason = `capped at ${maxResults} matches; raise max_results or narrow pattern`;
          return;
        }
        matches.push(full);
      }
      if (isDir && canRecurse) await walk(full, rel);
    }
  }

  await walk(walkRoot, "");
  if (!matches.length) return textResult("No matches found");
  let out = matches.join("\n");
  if (stopReason) out += `\n... [${stopReason}]`;
  return textResult(truncateText(out, stopReason));
}

export async function readTextFile(args = {}, allowedRoots = []) {
  if (!args.path) return errorResult("read_text_file requires 'path'");
  let resolved;
  try { resolved = await assertUnderRoots(args.path, allowedRoots); } catch (e) { return errorResult(e.message); }
  try {
    const stat = await fsp.stat(resolved);
    if (!stat.isFile()) return errorResult(`not a file: ${args.path}`);
    const content = await fsp.readFile(resolved, "utf8");
    if (args.head != null) {
      const n = clampInt(args.head, 100, 1, 10000);
      return textResult(truncateText(content.split(/\r?\n/).slice(0, n).join("\n")));
    }
    if (args.tail != null) {
      const n = clampInt(args.tail, 100, 1, 10000);
      return textResult(truncateText(content.split(/\r?\n/).slice(-n).join("\n")));
    }
    return textResult(truncateText(content));
  } catch (e) {
    return errorResult(`read_text_file failed: ${e.message}`);
  }
}

export async function readMediaFile(args = {}, allowedRoots = []) {
  if (!args.path) return errorResult("read_media_file requires 'path'");
  let resolved;
  try { resolved = await assertUnderRoots(args.path, allowedRoots); } catch (e) { return errorResult(e.message); }
  try {
    const buf = await fsp.readFile(resolved);
    const ext = path.extname(resolved).toLowerCase();
    const mimeMap = {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".webp": "image/webp",
      ".gif": "image/gif",
      ".mp3": "audio/mpeg",
      ".wav": "audio/wav",
    };
    const mimeType = mimeMap[ext] || "application/octet-stream";
    if (mimeType.startsWith("image/")) {
      return { content: [{ type: "image", data: buf.toString("base64"), mimeType }] };
    }
    return { content: [{ type: "text", text: `data:${mimeType};base64,${buf.toString("base64")}` }] };
  } catch (e) {
    return errorResult(`read_media_file failed: ${e.message}`);
  }
}

export async function readAgyPrompt() {
  const promptFile = process.env.MCP_GEMINI_PROMPT_FILE || path.join(os.homedir(), ".gemini", "GEMINI.md");
  try {
    const stat = await fsp.stat(promptFile);
    if (!stat.isFile()) return errorResult(`not a file: ${promptFile}`);
    const content = await fsp.readFile(promptFile, "utf8");
    return textResult(truncateText(content));
  } catch (e) {
    return errorResult(`read_agy_prompt failed: ${e.message}`);
  }
}

export const NEW_TOOLS = [
  {
    name: "search_files",
    description:
      "Recursively search for files and directories matching a glob pattern (e.g. '*.ext' in current directory, '**/*.ext' in all subdirectories). Excludes node_modules/.git/dist/.system_generated etc by default. Returns full paths to matching items. Enforces allowed directories.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Starting directory (within allowed directories)" },
        pattern: { type: "string", description: "Glob pattern relative to path, e.g. '**/SKILL.md' or '**/*.ts'" },
        excludePatterns: { type: "array", items: { type: "string" }, description: "Optional glob patterns to exclude, e.g. ['**/backups/**']" },
        max_results: { type: "number", description: `Max matching paths returned (1-${CAP.searchMaxResults}, default ${CAP.searchDefaultResults})` },
      },
      required: ["path", "pattern"],
    },
  },
  {
    name: "read_text_file",
    description: "Read the complete text contents of a file (or first/last N lines via head/tail). Enforces allowed directories.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File to read (within allowed directories)" },
        head: { type: "number", description: "Optional first N lines" },
        tail: { type: "number", description: "Optional last N lines" },
      },
      required: ["path"],
    },
  },
  {
    name: "read_media_file",
    description: "Read an image or media file and return it as a base64 content block with MIME type. Enforces allowed directories.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Media file path (within allowed directories)" },
      },
      required: ["path"],
    },
  },
  {
    name: "grep_files",
    description: "Search file CONTENT (ripgrep-backed, JS fallback). Returns matching lines with optional context. Enforces allowed directories.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File or directory to search (within allowed directories)" },
        pattern: { type: "string", description: "Search string (literal by default)" },
        is_regex: { type: "boolean", description: "Treat pattern as a regular expression" },
        glob: { type: "array", items: { type: "string" }, description: "Include/exclude globs" },
        context: { type: "number", description: "Context lines around each match (0-6)" },
        max_results: { type: "number", description: "Max match/context lines returned (1-400)" },
      },
      required: ["path", "pattern"],
    },
  },
  {
    name: "read_file_lines",
    description: "Read a line RANGE of a file (1-based offset + limit), returned with line numbers. Enforces allowed directories.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File to read (within allowed directories)" },
        offset: { type: "number", description: "1-based starting line (default 1)" },
        limit: { type: "number", description: "Number of lines (1-4000, default 400)" },
        encoding: { type: "string", description: "Text encoding (default utf8)" },
      },
      required: ["path"],
    },
  },
  {
    name: "directory_tree_limited",
    description: "Depth-limited recursive directory tree, excluding node_modules/.git/dist by default. Enforces allowed directories.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory (within allowed directories)" },
        max_depth: { type: "number", description: "Max recursion depth (0-8, default 2)" },
        exclude: { type: "array", items: { type: "string" }, description: "Extra directory/file names to skip" },
        dirs_only: { type: "boolean", description: "Only list directories" },
      },
      required: ["path"],
    },
  },
  {
    name: "edit_file_at_line",
    description: "Replace a line range [start_line, end_line] with new_text. Optional expected_text verification and dry_run.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File to edit (within allowed directories)" },
        start_line: { type: "number", description: "1-based first line to replace" },
        end_line: { type: "number", description: "1-based last line to replace (inclusive)" },
        new_text: { type: "string", description: "Replacement text (empty string deletes the range)" },
        expected_text: { type: "string", description: "Optional exact current text guard" },
        dry_run: { type: "boolean", description: "Preview without writing" },
      },
      required: ["path", "start_line", "new_text"],
    },
  },
  ...(process.env.MCP_ENABLE_CONTEXT_TOOLS === "1"
    ? [
        {
          name: "read_agy_prompt",
          description: "Read the optional user GEMINI.md instructions file when enabled by the owner. Read-only.",
          inputSchema: { type: "object", properties: {} },
        },
      ]
    : []),
];

export const NEW_TOOL_NAMES = new Set([
  "search_files",
  "read_text_file",
  "read_media_file",
  "grep_files",
  "read_file_lines",
  "directory_tree_limited",
  "edit_file_at_line",
  "read_agy_prompt",
]);

export async function handleNewTool(name, args, allowedRoots) {
  switch (name) {
    case "search_files": return searchFiles(args, allowedRoots);
    case "read_text_file": return readTextFile(args, allowedRoots);
    case "read_media_file": return readMediaFile(args, allowedRoots);
    case "grep_files": return grepFiles(args, allowedRoots);
    case "read_file_lines": return readFileLines(args, allowedRoots);
    case "directory_tree_limited": return directoryTreeLimited(args, allowedRoots);
    case "edit_file_at_line": return editFileAtLine(args, allowedRoots);
    case "read_agy_prompt":
      if (process.env.MCP_ENABLE_CONTEXT_TOOLS !== "1") return errorResult("read_agy_prompt is disabled");
      return readAgyPrompt();
    default: return errorResult(`unknown tool: ${name}`);
  }
}
