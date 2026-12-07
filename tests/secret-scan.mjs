#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set([".git", "node_modules", ".codexflow", "_dev", "bin", "bin-prev", "bin-next", "obj", "state", "logs", "tools", "runtime"]);
const BINARY_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".exe", ".dll", ".pdb", ".zip", ".nupkg"]);

const ALLOWED_IPV4 = new Set([
  "127.0.0.1",
  "0.0.0.0",
  "198.41.192.7",
  "198.41.200.13",
]);

function isAllowedIpv4(ip) {
  if (ALLOWED_IPV4.has(ip)) return true;
  if (ip.startsWith("203.0.113.")) return true; // RFC 5737 TEST-NET-3 documentation example range
  if (ip.startsWith("198.18.") || ip.startsWith("198.19.")) return true; // RFC 2544 / Fake-IP range
  return false;
}

const ALLOWED_EMAILS = new Set([
  "noreply@users.noreply.github.com",
]);

const ALLOWED_WIN_USERS = new Set([
  "demo",
  "public",
  "default",
  "example",
]);

const PATH_RULES = [
  { label: "Backup or temporary file left in repository", re: /\.(?:bak|old)(?:$|[-.])/i },
  { label: "Live local config or host-record file", re: /(?:^|[\\/])(?:config\.local\.json|host-record\.json|vm-trusted-hosts|secret\.env)$/i },
];

const LINE_RULES = [
  {
    label: "PEM or OpenSSH private key header",
    test: (line) => new RegExp("-----BEGIN " + "[A-Z0-9 ]*PRIVATE KEY-----").test(line),
  },
  {
    label: "Cloud or API secret token prefix",
    test: (line) => /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|AIzaSy[A-Za-z0-9_-]{30,})\b/.test(line),
  },
  {
    label: "Non-documentation sslip.io host",
    test: (line) => /\b(?!203-0-113-\d+\.sslip\.io)[0-9]{1,3}(?:-[0-9]{1,3}){3}\.sslip\.io\b/i.test(line),
  },
  {
    label: "Personal Windows user profile path",
    test: (line) => {
      const m = line.match(/[A-Za-z]:[\\/]+Users[\\/]+([A-Za-z0-9._-]+)/i);
      if (!m) return false;
      return !ALLOWED_WIN_USERS.has(m[1].toLowerCase());
    },
  },
  {
    label: "Non-placeholder email address",
    test: (line) => {
      const matches = line.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
      return matches.some((raw) => {
        const email = raw.toLowerCase();
        if (ALLOWED_EMAILS.has(email)) return false;
        if (email.endsWith("@example.com") || email.endsWith("@example.org")) return false;
        return true;
      });
    },
  },
  {
    label: "Unapproved literal IPv4 address",
    test: (line) => {
      const matches = line.match(/\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g) || [];
      return matches.some((ip) => !isAllowedIpv4(ip));
    },
  },
];

const findings = [];
let scannedFiles = 0;

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(REPO_ROOT, full);
    for (const rule of PATH_RULES) {
      if (rule.re.test(rel)) {
        findings.push({ file: rel, line: 0, rule: rule.label });
      }
    }
    if (entry.isDirectory()) {
      walk(full);
      continue;
    }
    if (!entry.isFile()) continue;
    scannedFiles += 1;
    const ext = path.extname(entry.name).toLowerCase();
    if (BINARY_EXTS.has(ext)) continue;
    if (fs.statSync(full).size > 8 * 1024 * 1024) continue;

    const text = fs.readFileSync(full, "utf8");
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      for (const rule of LINE_RULES) {
        if (rule.test(lines[i])) {
          findings.push({ file: rel, line: i + 1, rule: rule.label });
        }
      }
    }
  }
}

walk(REPO_ROOT);

if (findings.length > 0) {
  console.error(`[secret-scan] FAILED with ${findings.length} finding(s):`);
  for (const f of findings) console.error(`  - ${f.file}:${f.line} -> ${f.rule}`);
  process.exit(1);
}

console.log(`[secret-scan] PASSED (${scannedFiles} files scanned including scanner itself, 0 sensitive patterns found).`);
