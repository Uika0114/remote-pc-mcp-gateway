import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

function b64url(value) {
  return Buffer.from(value).toString("base64url");
}

const CORS_HEADERS = Object.freeze({
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, accept, mcp-protocol-version",
});

function jsonResponse(status, value, headers = {}) {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS_HEADERS, ...headers },
    body: JSON.stringify(value),
  };
}

function errorResponse(status, error, description) {
  return jsonResponse(status, { error, ...(description ? { error_description: description } : {}) });
}

function htmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function parseForm(body) {
  return new URLSearchParams(String(body || ""));
}

const GOOGLE_REDIRECT_ORIGINS = new Set([
  "https://oauth-redirect.googleusercontent.com",
  "https://oauth-redirect-sandbox.googleusercontent.com",
  "https://vertexaisearch.cloud.google.com",
  "https://gemini.google.com",
]);

function isRedirectUri(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.hostname === "localhost" || url.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

function isGoogleRedirectUri(value) {
  try {
    const url = new URL(value);
    return GOOGLE_REDIRECT_ORIGINS.has(url.origin);
  } catch {
    return false;
  }
}

function isGoogleClient(redirectUris = [], clientName = "") {
  if (/gemini|google/i.test(String(clientName || ""))) return true;
  return redirectUris.some((uri) => {
    try {
      const host = new URL(uri).hostname.toLowerCase();
      return host === "google.com" || host.endsWith(".google.com") || host.endsWith(".googleusercontent.com");
    } catch {
      return false;
    }
  });
}

function parseBasicCredentials(authorization) {
  const header = String(authorization || "");
  if (!header.startsWith("Basic ")) return { clientId: "", clientSecret: "" };
  try {
    const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
    const sep = decoded.indexOf(":");
    if (sep < 0) return { clientId: decodeURIComponent(decoded), clientSecret: "" };
    const rawId = decoded.slice(0, sep);
    const rawSecret = decoded.slice(sep + 1);
    try {
      return { clientId: decodeURIComponent(rawId), clientSecret: decodeURIComponent(rawSecret) };
    } catch {
      return { clientId: rawId, clientSecret: rawSecret };
    }
  } catch {
    return { clientId: "", clientSecret: "" };
  }
}

function safeEqualText(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  return bufA.length > 0 && bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function addQuery(url, values) {
  const target = new URL(url);
  for (const [key, value] of Object.entries(values)) target.searchParams.set(key, value);
  return target.toString();
}

function envInt(name, fallback, min, max) {
  const value = Number.parseInt(process.env[name] || "", 10);
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

function renderAuthorizeHtml({ appLabel, instanceLabel, hiddenInputs, lang = "en", errorMsg = "" }) {
  const initialZh = lang === "zh" ? "true" : "false";
  return `<!doctype html>
<html lang="${lang === "zh" ? "zh-CN" : "en"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize ${htmlEscape(appLabel)} · Remote PC MCP Gateway</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    font-family: 'Segoe UI', -apple-system, BlinkMacSystemFont, 'Microsoft YaHei UI', sans-serif;
    background: light-dark(#f4f6fb, #0f1420); color: light-dark(#141b2d, #e8edf7); padding: 24px;
  }
  .card {
    width: 100%; max-width: 520px; border-radius: 18px; padding: 28px 30px;
    background: light-dark(#ffffff, #171e2e);
    border: 1px solid light-dark(#dde3f0, #28334d);
    box-shadow: 0 18px 44px rgba(0, 0, 0, 0.12);
  }
  .top { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
  .badge {
    display: inline-flex; align-items: center; gap: 8px; padding: 5px 12px; border-radius: 999px;
    font-size: 12.5px; font-weight: 600;
    background: light-dark(#eaf2ff, #1d2f57); color: light-dark(#1b5cff, #8ab8ff);
  }
  .lang-btn {
    border: 1px solid light-dark(#cfd7e6, #32405f); background: transparent;
    color: inherit; border-radius: 8px; padding: 5px 10px; font-size: 12.5px; cursor: pointer;
  }
  h1 { margin: 0 0 8px; font-size: 22px; line-height: 1.3; }
  .sub { margin: 0 0 18px; font-size: 14px; color: light-dark(#52607a, #9fb0cf); line-height: 1.55; }
  .scopes {
    margin: 0 0 20px; padding: 14px 16px; border-radius: 12px;
    background: light-dark(#f7f9fc, #111827); border: 1px solid light-dark(#e5eaf3, #232e46);
  }
  .scopes-title { font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; color: light-dark(#5f6d87, #8ea0c2); margin-bottom: 8px; }
  .scopes ul { margin: 0; padding-left: 18px; font-size: 13.5px; line-height: 1.7; }
  .err {
    margin: 0 0 14px; padding: 10px 12px; border-radius: 10px; font-size: 13px;
    background: light-dark(#fff0f0, #3b1820); color: light-dark(#c62828, #ff8a8a);
    border: 1px solid light-dark(#ffcdd2, #692836);
  }
  label { display: block; font-size: 13.5px; font-weight: 600; margin-bottom: 7px; }
  .input-wrap { display: flex; gap: 8px; margin-bottom: 8px; }
  input[type="password"], input[type="text"] {
    flex: 1; padding: 11px 13px; border-radius: 10px; font-size: 14px;
    border: 1px solid light-dark(#c7d1e3, #334263);
    background: light-dark(#ffffff, #0e1422); color: inherit;
  }
  .toggle-vis {
    padding: 0 12px; border-radius: 10px; border: 1px solid light-dark(#c7d1e3, #334263);
    background: light-dark(#f5f7fb, #1c263b); color: inherit; cursor: pointer; font-size: 12.5px;
  }
  .hint { font-size: 12.5px; color: light-dark(#64728c, #8fa1c2); margin: 0 0 20px; }
  .actions { display: flex; gap: 10px; }
  .btn-primary {
    flex: 1; padding: 12px 18px; border-radius: 10px; border: none; cursor: pointer;
    font-size: 14.5px; font-weight: 600; background: #2563eb; color: #ffffff;
  }
  .btn-primary:hover { background: #1d4ed8; }
</style>
</head>
<body>
  <div class="card">
    <div class="top">
      <span class="badge">Remote PC MCP Gateway · ${htmlEscape(instanceLabel)}</span>
      <button type="button" class="lang-btn" id="langSwitch">中文 / EN</button>
    </div>
    <h1 id="tTitle">Authorize ${htmlEscape(appLabel)} MCP Access</h1>
    <p class="sub" id="tSub">Grant <strong>${htmlEscape(appLabel)}</strong> authenticated access to your Windows computer bridge (${htmlEscape(instanceLabel)}).</p>
    ${errorMsg ? `<div class="err">${htmlEscape(errorMsg)}</div>` : ""}
    <div class="scopes">
      <div class="scopes-title" id="tScopeHdr">Permitted Capabilities</div>
      <ul>
        <li id="tS1">Filesystem read/write strictly bounded to your configured Allowed Directories</li>
        <li id="tS2">Shared Chrome MCP automation isolated per browser tab (explicit pageId)</li>
        <li id="tS3">Job-Object supervised PowerShell 7 Workbench commands</li>
      </ul>
    </div>
    <form method="post" action="/oauth/authorize">
      ${hiddenInputs}
      <input type="hidden" name="decision" value="approve">
      <label for="approvalKey" id="tKeyLbl">Owner Approval Key</label>
      <div class="input-wrap">
        <input id="approvalKey" type="password" name="approval_key" autocomplete="off" placeholder="Paste your Owner Approval Key..." required>
        <button type="button" class="toggle-vis" id="visBtn">Show</button>
      </div>
      <p class="hint" id="tHint">Copy the Owner Approval Key from your Windows Remote PC MCP Control Panel or System Tray menu.</p>
      <div class="actions">
        <button type="submit" class="btn-primary" id="tSubmit">Approve &amp; Connect ${htmlEscape(appLabel)}</button>
      </div>
    </form>
  </div>
<script>
  const app = ${JSON.stringify(appLabel)};
  const inst = ${JSON.stringify(instanceLabel)};
  let zh = ${initialZh};
  const i18n = {
    en: {
      title: "Authorize " + app + " MCP Access",
      sub: "Grant " + app + " authenticated access to your Windows computer bridge (" + inst + ").",
      hdr: "Permitted Capabilities",
      s1: "Filesystem read/write strictly bounded to your configured Allowed Directories",
      s2: "Shared Chrome MCP automation isolated per browser tab (explicit pageId)",
      s3: "Job-Object supervised PowerShell 7 Workbench commands",
      lbl: "Owner Approval Key",
      ph: "Paste your Owner Approval Key...",
      hint: "Copy the Owner Approval Key from your Windows Remote PC MCP Control Panel or System Tray menu.",
      btn: "Approve & Connect " + app,
      show: "Show", hide: "Hide"
    },
    zh: {
      title: "授权 " + app + " 连接本机 MCP 网关",
      sub: "允许 " + app + " 通过加密网关安全调用你本机 Windows（" + inst + "）中已授权的工具能力。",
      hdr: "本次授予的受控权限",
      s1: "文件读写与搜索（严格限制在你勾选的允许目录白名单内）",
      s2: "共享 Chrome 浏览器自动化（强制按独立 pageId 隔离标签页）",
      s3: "受 Windows Job Object 进程树监护的 PowerShell 7 命令工作台",
      lbl: "所有者授权密钥（Owner Approval Key）",
      ph: "粘贴面板中的 Owner Approval Key...",
      hint: "请在 Windows 右下角小托盘或控制面板点击「复制 Approval Key」后粘贴到此处。",
      btn: "确认授权并连接 " + app,
      show: "显示", hide: "隐藏"
    }
  };
  const inp = document.getElementById("approvalKey");
  const visBtn = document.getElementById("visBtn");
  function applyLang() {
    const t = zh ? i18n.zh : i18n.en;
    document.getElementById("tTitle").textContent = t.title;
    document.getElementById("tSub").textContent = t.sub;
    document.getElementById("tScopeHdr").textContent = t.hdr;
    document.getElementById("tS1").textContent = t.s1;
    document.getElementById("tS2").textContent = t.s2;
    document.getElementById("tS3").textContent = t.s3;
    document.getElementById("tKeyLbl").textContent = t.lbl;
    inp.placeholder = t.ph;
    document.getElementById("tHint").textContent = t.hint;
    document.getElementById("tSubmit").textContent = t.btn;
    visBtn.textContent = inp.type === "password" ? t.show : t.hide;
  }
  document.getElementById("langSwitch").addEventListener("click", () => { zh = !zh; applyLang(); });
  visBtn.addEventListener("click", () => { inp.type = inp.type === "password" ? "text" : "password"; applyLang(); });
  applyLang();
</script>
</body>
</html>`;
}

export function createOAuthService({ enabled, issuer, mcpPath, secret, approvalKey, clientStore, instanceLabel = "Windows-PC", onEvent }) {
  const active = Boolean(enabled);
  const cleanMcpPath = String(mcpPath || "/mcp").replace(/\/+$/, "");
  let currentIssuer = String(issuer || "http://127.0.0.1:8787").replace(/\/+$/, "");

  function endpoints() {
    const protectedResource = `${currentIssuer}${cleanMcpPath}`;
    const resourceMetadataUrl = `${currentIssuer}/.well-known/oauth-protected-resource`;
    const authorizationMetadataUrl = `${currentIssuer}/.well-known/oauth-authorization-server`;
    return { protectedResource, resourceMetadataUrl, authorizationMetadataUrl };
  }

  function setIssuer(nextIssuer) {
    const cleaned = String(nextIssuer || "").trim().replace(/\/+$/, "");
    if (!cleaned) throw new Error("issuer must be non-empty");
    currentIssuer = cleaned;
  }

  const clients = new Map();
  if (clientStore && existsSync(clientStore)) {
    try {
      for (const [id, client] of JSON.parse(readFileSync(clientStore, "utf8"))) clients.set(id, client);
    } catch {}
  }

  clients.set("gemini-web", {
    builtin: true,
    platform: "google",
    redirectUris: [...GOOGLE_REDIRECT_ORIGINS].map((origin) => `${origin}/`),
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
  });

  function persistClients() {
    if (!clientStore) return;
    mkdirSync(path.dirname(clientStore), { recursive: true });
    const entries = [...clients].filter(([, client]) => !client?.builtin);
    writeFileSync(`${clientStore}.tmp`, JSON.stringify(entries), { encoding: "utf8", mode: 0o600 });
    renameSync(`${clientStore}.tmp`, clientStore);
  }

  const codes = new Map();
  const signingKey = String(secret || "");
  const ownerKey = String(approvalKey || "");
  if (active && (!signingKey || !ownerKey)) {
    throw new Error("OAuth signing and owner approval keys are required when OAuth is enabled");
  }

  const maxClients = envInt("MCP_GATEWAY_OAUTH_MAX_CLIENTS", 256, 1, 4096);
  const maxCodes = envInt("MCP_GATEWAY_OAUTH_MAX_CODES", 512, 1, 8192);
  const clientTtlMs = envInt("MCP_GATEWAY_OAUTH_CLIENT_TTL_MS", 365 * 24 * 60 * 60 * 1000, 60_000, 365 * 24 * 60 * 60 * 1000);
  const codeTtlMs = 5 * 60 * 1000;
  const accessTtlSec = 30 * 24 * 60 * 60;
  const refreshTtlSec = 365 * 24 * 60 * 60;

  function normalizeResource(value) {
    const { protectedResource } = endpoints();
    const trimmed = String(value || "").trim().replace(/\/+$/, "");
    if (!trimmed || trimmed === currentIssuer || trimmed === protectedResource) return protectedResource;
    return null;
  }

  function resolvePlatform(client, clientId) {
    const id = String(clientId || "");
    if (client?.platform === "google" || id === "gemini-web" || id.startsWith("gemini-")) return "google";
    if (client?.redirectUris && isGoogleClient(client.redirectUris, client.clientName)) return "google";
    return "openai";
  }

  function signToken(prefix, payloadObj) {
    const payload = b64url(JSON.stringify(payloadObj));
    const signature = createHmac("sha256", signingKey).update(`${prefix}.${payload}`).digest("base64url");
    return `${prefix}.${payload}.${signature}`;
  }

  function verifySignedToken(value, prefix) {
    const raw = String(value || "");
    if (!active || !raw.startsWith(`${prefix}.`)) return null;
    const parts = raw.split(".");
    if (parts.length !== 3) return null;
    let actual;
    try {
      actual = Buffer.from(parts[2], "base64url");
    } catch {
      return null;
    }
    const expected = createHmac("sha256", signingKey).update(`${prefix}.${parts[1]}`).digest();
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    try {
      const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
      if (normalizeResource(payload.aud) !== endpoints().protectedResource) return null;
      if (!(Number(payload.exp) > Math.floor(Date.now() / 1000))) return null;
      return payload;
    } catch {
      return null;
    }
  }

  function sweepExpired() {
    const now = Date.now();
    for (const [clientId, client] of clients) {
      if (client?.builtin) continue;
      if (now - (client.lastUsedAt || client.createdAt) > clientTtlMs) clients.delete(clientId);
    }
    for (const [code, record] of codes) {
      if (record.expiresAt <= now) codes.delete(code);
    }
  }
  const sweepTimer = setInterval(sweepExpired, 60_000);
  sweepTimer.unref();

  const supportedScopes = ["mcp:tools", "offline_access"];

  function register(body) {
    sweepExpired();
    if (clients.size >= maxClients) return errorResponse(429, "slow_down", "too many registered OAuth clients");
    let payload;
    try {
      payload = JSON.parse(String(body || "{}"));
    } catch {
      return errorResponse(400, "invalid_client_metadata");
    }
    const redirectUris = Array.isArray(payload.redirect_uris) ? payload.redirect_uris.map(String).filter(isRedirectUri) : [];
    if (!redirectUris.length) return errorResponse(400, "invalid_client_metadata", "redirect_uris must contain an HTTPS or localhost URI");
    const clientName = String(payload.client_name || "MCP Client");
    const platform = isGoogleClient(redirectUris, clientName) ? "google" : "openai";
    const requestedAuth = String(payload.token_endpoint_auth_method || "none");
    const authMethod = ["client_secret_post", "client_secret_basic"].includes(requestedAuth) ? requestedAuth : "none";
    const clientSecret = authMethod === "none" ? "" : randomBytes(24).toString("base64url");
    const clientId = `${platform === "google" ? "gemini" : "chatgpt"}-${randomBytes(18).toString("hex")}`;
    clients.set(clientId, {
      clientName,
      platform,
      authMethod,
      ...(clientSecret ? { clientSecret } : {}),
      redirectUris,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    });
    persistClients();
    return jsonResponse(201, {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      client_name: clientName,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: authMethod,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  }

  function authorize(method, url, body, acceptLanguage = "") {
    sweepExpired();
    const params = method === "GET" ? url.searchParams : parseForm(body);
    const clientId = String(params.get("client_id") || "");
    const redirectUri = String(params.get("redirect_uri") || "");
    const responseType = String(params.get("response_type") || "");
    const codeChallenge = String(params.get("code_challenge") || "");
    const challengeMethod = String(params.get("code_challenge_method") || "");
    const state = String(params.get("state") || "");
    const scope = String(params.get("scope") || "mcp:tools").trim() || "mcp:tools";
    const langParam = String(params.get("lang") || "");
    const lang = langParam === "zh" || (!langParam && /^zh/i.test(acceptLanguage)) ? "zh" : "en";

    const client = clients.get(clientId);
    const redirectAllowed = client?.builtin
      ? isGoogleRedirectUri(redirectUri)
      : Boolean(client && client.redirectUris.includes(redirectUri));
    if (!client || !redirectAllowed) return errorResponse(400, "invalid_request", "unknown client or redirect_uri");
    const targetResource = normalizeResource(params.get("resource"));
    if (!targetResource) return errorResponse(400, "invalid_target", "invalid resource indicator");
    client.lastUsedAt = Date.now();
    if (!client.builtin) persistClients();
    if (responseType !== "code" || !codeChallenge || challengeMethod !== "S256") {
      return errorResponse(400, "invalid_request", "PKCE S256 authorization code is required");
    }

    const hidden = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "resource", "scope"]
      .map((key) => `<input type="hidden" name="${key}" value="${htmlEscape(params.get(key) || "")}">`)
      .join("");
    const appLabel = resolvePlatform(client, clientId) === "google" ? "Google Gemini" : "OpenAI ChatGPT";

    if (method === "GET") {
      return {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        body: renderAuthorizeHtml({ appLabel, instanceLabel, hiddenInputs: hidden, lang }),
      };
    }

    if (String(params.get("decision") || "") !== "approve") return errorResponse(400, "access_denied");
    const submittedKey = Buffer.from(String(params.get("approval_key") || "").trim());
    const expectedKey = Buffer.from(ownerKey);
    if (submittedKey.length !== expectedKey.length || !timingSafeEqual(submittedKey, expectedKey)) {
      return {
        status: 403,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        body: renderAuthorizeHtml({
          appLabel,
          instanceLabel,
          hiddenInputs: hidden,
          lang,
          errorMsg: lang === "zh" ? "授权密钥不正确，请从本机面板重新复制后再试。" : "Invalid Owner Approval Key. Copy it from your local panel and try again.",
        }),
      };
    }
    if (codes.size >= maxCodes) return errorResponse(429, "slow_down", "too many pending authorization codes");
    const code = randomBytes(32).toString("base64url");
    codes.set(code, {
      clientId,
      redirectUri,
      codeChallenge,
      resource: targetResource,
      scope,
      expiresAt: Date.now() + codeTtlMs,
    });
    try {
      onEvent?.({
        type: "oauth_authorized",
        platform: resolvePlatform(client, clientId),
        clientId,
        clientName: client?.clientName || clientId,
      });
    } catch {}
    return {
      status: 302,
      headers: { location: addQuery(redirectUri, { code, ...(state ? { state } : {}) }), "cache-control": "no-store" },
      body: "",
    };
  }

  function token(body, authorization) {
    sweepExpired();
    const params = parseForm(body);
    const grantType = String(params.get("grant_type") || "");
    const basic = parseBasicCredentials(authorization);
    const clientId = String(params.get("client_id") || basic.clientId || "");
    const clientSecret = String(params.get("client_secret") || basic.clientSecret || "");
    if (params.get("resource") && !normalizeResource(params.get("resource"))) {
      return errorResponse(400, "invalid_target", "invalid resource indicator");
    }
    const { protectedResource } = endpoints();

    if (grantType === "authorization_code") {
      const codeValue = String(params.get("code") || "");
      const record = codes.get(codeValue);
      if (!record || record.expiresAt < Date.now() || record.clientId !== clientId) return errorResponse(400, "invalid_grant");
      codes.delete(codeValue);
      const client = clients.get(clientId);
      if (client?.clientSecret && clientSecret && !safeEqualText(clientSecret, client.clientSecret)) {
        return errorResponse(401, "invalid_client", "invalid client_secret");
      }
      if (client) client.lastUsedAt = Date.now();
      const verifier = String(params.get("code_verifier") || "");
      const expectedChallenge = b64url(createHash("sha256").update(verifier).digest());
      if (!verifier || expectedChallenge !== record.codeChallenge || String(params.get("redirect_uri") || "") !== record.redirectUri) {
        return errorResponse(400, "invalid_grant");
      }
      const now = Math.floor(Date.now() / 1000);
      const platform = resolvePlatform(client, clientId);
      const sub = platform === "google" ? "gemini" : "chatgpt";
      const accessToken = signToken("rmcp", { typ: "at", sub, platform, client_id: clientId, aud: protectedResource, iat: now, exp: now + accessTtlSec });
      const refreshToken = signToken("rmcpr", { typ: "rt", sub, platform, client_id: clientId, aud: protectedResource, iat: now, exp: now + refreshTtlSec, scope: record.scope || "mcp:tools" });
      return jsonResponse(200, {
        access_token: accessToken,
        refresh_token: refreshToken,
        token_type: "Bearer",
        expires_in: accessTtlSec,
        scope: record.scope || "mcp:tools",
      });
    }

    if (grantType === "refresh_token") {
      const refreshTokenValue = String(params.get("refresh_token") || "");
      const rtPayload = verifySignedToken(refreshTokenValue, "rmcpr");
      if (!rtPayload || rtPayload.typ !== "rt") return errorResponse(400, "invalid_grant", "invalid or expired refresh_token");
      const targetClientId = String(rtPayload.client_id || "");
      if (!targetClientId || (clientId && clientId !== targetClientId)) return errorResponse(400, "invalid_grant");
      const client = clients.get(targetClientId);
      if (client?.clientSecret && clientSecret && !safeEqualText(clientSecret, client.clientSecret)) {
        return errorResponse(401, "invalid_client", "invalid client_secret");
      }
      if (client) client.lastUsedAt = Date.now();
      const now = Math.floor(Date.now() / 1000);
      const platform = rtPayload.platform === "google" ? "google" : resolvePlatform(client, targetClientId);
      const sub = platform === "google" ? "gemini" : "chatgpt";
      const accessToken = signToken("rmcp", { typ: "at", sub, platform, client_id: targetClientId, aud: protectedResource, iat: now, exp: now + accessTtlSec });
      return jsonResponse(200, {
        access_token: accessToken,
        refresh_token: refreshTokenValue,
        token_type: "Bearer",
        expires_in: accessTtlSec,
        scope: String(rtPayload.scope || "mcp:tools"),
      });
    }

    return errorResponse(400, "unsupported_grant_type");
  }

  function authenticate(value) {
    const payload = verifySignedToken(value, "rmcp");
    if (!payload || (payload.typ !== undefined && payload.typ !== "at")) return { ok: false };
    const clientId = String(payload.client_id || "unknown");
    const client = clients.get(clientId);
    if (client) client.lastUsedAt = Date.now();
    const platform = payload.platform === "google" ? "google" : resolvePlatform(client, clientId);
    return { ok: true, clientId, platform };
  }

  function handle(method, pathname, url, body, authorization, acceptLanguage = "") {
    if (!active) return null;
    const { protectedResource } = endpoints();
    const isProtectedResourcePath =
      pathname === "/.well-known/oauth-protected-resource" || pathname.startsWith("/.well-known/oauth-protected-resource/");
    const isAuthServerPath =
      pathname === "/.well-known/oauth-authorization-server" ||
      pathname.startsWith("/.well-known/oauth-authorization-server/") ||
      pathname === "/.well-known/openid-configuration" ||
      pathname.startsWith("/.well-known/openid-configuration/");
    const isKnownOAuthEndpoint =
      isProtectedResourcePath ||
      isAuthServerPath ||
      pathname === "/oauth/register" ||
      pathname === "/oauth/authorize" ||
      pathname === "/oauth/token";

    if (method === "OPTIONS" && isKnownOAuthEndpoint) {
      return {
        status: 204,
        headers: { ...CORS_HEADERS, "cache-control": "public, max-age=300" },
        body: "",
      };
    }
    if (method === "GET" && isProtectedResourcePath) {
      return jsonResponse(
        200,
        {
          resource: protectedResource,
          authorization_servers: [currentIssuer],
          bearer_methods_supported: ["header"],
          scopes_supported: supportedScopes,
        },
        { "cache-control": "no-store" },
      );
    }
    if (method === "GET" && isAuthServerPath) {
      return jsonResponse(
        200,
        {
          issuer: currentIssuer,
          authorization_endpoint: `${currentIssuer}/oauth/authorize`,
          token_endpoint: `${currentIssuer}/oauth/token`,
          registration_endpoint: `${currentIssuer}/oauth/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
          code_challenge_methods_supported: ["S256"],
          scopes_supported: supportedScopes,
        },
        { "cache-control": "no-store" },
      );
    }
    if (pathname === "/oauth/register" && method === "POST") return register(body);
    if (pathname === "/oauth/authorize" && (method === "GET" || method === "POST")) return authorize(method, url, body, acceptLanguage);
    if (pathname === "/oauth/token" && method === "POST") return token(body, authorization);
    return null;
  }

  return {
    enabled: active,
    get issuer() {
      return currentIssuer;
    },
    get resource() {
      return endpoints().protectedResource;
    },
    get resourceMetadataUrl() {
      return endpoints().resourceMetadataUrl;
    },
    get authorizationMetadataUrl() {
      return endpoints().authorizationMetadataUrl;
    },
    get challengeHeader() {
      return `Bearer resource_metadata="${endpoints().resourceMetadataUrl}"`;
    },
    setIssuer,
    handle,
    authenticate,
    verifyAccessToken: (value) => authenticate(value).ok,
    close: () => clearInterval(sweepTimer),
  };
}
