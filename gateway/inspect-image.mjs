const SUPPORTED_IMAGE_RE = /\.(?:png|jpe?g|webp|gif|bmp)$/i;
const MAX_PROMPT_LENGTH = 4000;

export const DEFAULT_INSPECT_PROMPT = [
  "Visually inspect this image and provide an objective, concrete report (respond in the user's language if specified):",
  "1) Four-edge check: verify whether any text, UI controls, or borders are clipped or flush against the top, bottom, left, or right canvas edges, or whether margins are severely imbalanced;",
  "2) Integrity check: confirm whether the image is blank/solid-color, stuck on a loading skeleton, showing an error dialog (e.g. 404/500/Something went wrong), or blocked by a CAPTCHA/security page;",
  "3) Content & legible text: summarize the main layout, key UI control states, and clearly legible labels/values.",
].join("\n");

export const inspectImageTool = {
  name: "inspect_image",
  description:
    "Visually inspect a local raster image file (.png, .jpg, .jpeg, .webp, .gif, .bmp) inside allowed workspace directories using an isolated multimodal vision backend, returning pixel dimensions, byte size, 4-edge clipping/margin verification, and detailed visual findings. In Google Gemini Web, always use inspect_image instead of fs_read_media_file (whose image blocks are stripped to {} by Google's cloud bridge).",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Absolute Windows path to the image file inside an allowed workspace directory.",
      },
      prompt: {
        type: "string",
        description: "Optional specific visual checklist or questions to verify on the image.",
      },
    },
    required: ["path"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

export function resolveVisionBackendConfig(env = process.env, overrides = {}) {
  const requested = String(overrides.visionBackend ?? env.MCP_GATEWAY_VISION_BACKEND ?? "auto").trim().toLowerCase();
  const geminiApiKey = String(overrides.geminiApiKey ?? env.MCP_GATEWAY_GEMINI_API_KEY ?? env.GEMINI_API_KEY ?? "").trim();
  const geminiModel = String(overrides.geminiVisionModel ?? env.MCP_GATEWAY_GEMINI_VISION_MODEL ?? "gemini-2.5-flash").trim();
  const openaiApiKey = String(overrides.openaiApiKey ?? env.MCP_GATEWAY_OPENAI_API_KEY ?? env.OPENAI_API_KEY ?? "").trim();
  const openaiBaseUrl = String(overrides.openaiBaseUrl ?? env.MCP_GATEWAY_OPENAI_BASE_URL ?? env.OPENAI_BASE_URL ?? "https://api.openai.com/v1")
    .trim()
    .replace(/\/+$/, "");
  const openaiModel = String(overrides.openaiVisionModel ?? env.MCP_GATEWAY_OPENAI_VISION_MODEL ?? "gpt-4.1-mini").trim();
  const enableCliVision =
    overrides.enableCliVision ?? ["1", "true", "yes", "on"].includes(String(env.MCP_GATEWAY_ENABLE_CLI_VISION || "").toLowerCase());

  if (requested === "disabled" || requested === "off" || requested === "none") {
    return { enabled: false, mode: "disabled" };
  }
  if (requested === "gemini-api") {
    return { enabled: Boolean(geminiApiKey), mode: "gemini-api", geminiApiKey, geminiModel };
  }
  if (requested === "openai-api") {
    return { enabled: Boolean(openaiApiKey), mode: "openai-api", openaiApiKey, openaiBaseUrl, openaiModel };
  }
  if (requested === "codex-cli" || requested === "gemini-cli" || requested === "cli-auto") {
    return { enabled: true, mode: requested };
  }
  // auto mode: prefer lightweight zero-subprocess API keys, then explicit CLI opt-in
  if (geminiApiKey) return { enabled: true, mode: "gemini-api", geminiApiKey, geminiModel };
  if (openaiApiKey) return { enabled: true, mode: "openai-api", openaiApiKey, openaiBaseUrl, openaiModel };
  if (enableCliVision) return { enabled: true, mode: "cli-auto" };
  return { enabled: false, mode: "disabled" };
}

export function validateInspectImageArgs(args = {}) {
  const rawPath = String(args?.path || "").trim();
  if (!rawPath) throw new Error("image path is required");
  if (!SUPPORTED_IMAGE_RE.test(rawPath)) {
    throw new Error("inspect_image only supports .png, .jpg, .jpeg, .webp, .gif, or .bmp files");
  }
  const customPrompt = String(args?.prompt || "").trim();
  if (customPrompt.length > MAX_PROMPT_LENGTH) {
    throw new Error(`prompt is too long (max ${MAX_PROMPT_LENGTH} characters)`);
  }
  const prompt = customPrompt ? `${DEFAULT_INSPECT_PROMPT}\n\nAdditional focus:\n${customPrompt}` : DEFAULT_INSPECT_PROMPT;
  return { rawPath, prompt };
}

export function buildImageReadProbeCommandLine(validatedPath) {
  const payloadB64 = Buffer.from(JSON.stringify({ path: String(validatedPath) }), "utf8").toString("base64");
  return [
    "$ErrorActionPreference = 'Stop';",
    `$req = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payloadB64}')) | ConvertFrom-Json;`,
    "$fi = [IO.FileInfo]::new([string]$req.path);",
    "if (-not $fi.Exists -or $fi.Length -le 0) { throw \"Image file missing or empty: $($fi.FullName)\" };",
    "Add-Type -AssemblyName System.Drawing;",
    "$img = [Drawing.Image]::FromFile($fi.FullName);",
    "try {",
    "  $w = $img.Width; $h = $img.Height;",
    "  $ms = [IO.MemoryStream]::new();",
    "  try {",
    "    if ($fi.Length -gt 3145728 -or $w -gt 2048 -or $h -gt 2048) {",
    "      $scale = [Math]::Min(2048.0 / [Math]::Max(1, $w), 2048.0 / [Math]::Max(1, $h));",
    "      if ($scale -gt 1.0) { $scale = 1.0 };",
    "      $nw = [Math]::Max(1, [int][Math]::Round($w * $scale));",
    "      $nh = [Math]::Max(1, [int][Math]::Round($h * $scale));",
    "      $bmp = [Drawing.Bitmap]::new($nw, $nh);",
    "      try {",
    "        $g = [Drawing.Graphics]::FromImage($bmp);",
    "        try { $g.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic; $g.DrawImage($img, 0, 0, $nw, $nh) } finally { $g.Dispose() };",
    "        $bmp.Save($ms, [Drawing.Imaging.ImageFormat]::Png);",
    "        $mime = 'image/png';",
    "      } finally { $bmp.Dispose() }",
    "    } else {",
    "      $ext = $fi.Extension.ToLowerInvariant();",
    "      $mime = switch ($ext) { '.jpg' { 'image/jpeg' } '.jpeg' { 'image/jpeg' } '.webp' { 'image/webp' } '.gif' { 'image/gif' } '.bmp' { 'image/bmp' } default { 'image/png' } };",
    "      $bytesRaw = [IO.File]::ReadAllBytes($fi.FullName);",
    "      $ms.Write($bytesRaw, 0, $bytesRaw.Length);",
    "    }",
    "    $b64 = [Convert]::ToBase64String($ms.ToArray());",
    "  } finally { $ms.Dispose() }",
    "} finally { $img.Dispose() };",
    "[Console]::Out.Write(([pscustomobject]@{ ok = $true; path = $fi.FullName; width = $w; height = $h; bytes = $fi.Length; mimeType = $mime; data = $b64 } | ConvertTo-Json -Compress))",
  ].join("\n");
}

export function buildCliInspectImageCommandLine(validatedPath, prompt, cliMode = "cli-auto") {
  const payloadB64 = Buffer.from(
    JSON.stringify({ path: String(validatedPath), prompt: String(prompt), cliMode: String(cliMode) }),
    "utf8",
  ).toString("base64");

  return [
    "$ErrorActionPreference = 'Stop';",
    `$req = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payloadB64}')) | ConvertFrom-Json;`,
    "$fi = [IO.FileInfo]::new([string]$req.path);",
    "if (-not $fi.Exists -or $fi.Length -le 0) { throw \"Image file missing or empty: $($fi.FullName)\" };",
    "Add-Type -AssemblyName System.Drawing;",
    "$img = [Drawing.Image]::FromFile($fi.FullName);",
    "try { $w = $img.Width; $h = $img.Height } finally { $img.Dispose() };",
    "$tag = [guid]::NewGuid().ToString('N');",
    "$outFile = [IO.Path]::Combine([IO.Path]::GetTempPath(), \"gw_vis_${tag}.txt\");",
    "$errFile = [IO.Path]::Combine([IO.Path]::GetTempPath(), \"gw_vis_${tag}.err\");",
    "try {",
    "  $mode = [string]$req.cliMode;",
    "  $hasCodex = [bool](Get-Command codex -ErrorAction SilentlyContinue);",
    "  $hasGemini = [bool](Get-Command gemini -ErrorAction SilentlyContinue);",
    "  if ($mode -eq 'codex-cli' -or ($mode -eq 'cli-auto' -and $hasCodex)) {",
    "    if (-not $hasCodex) { throw 'codex CLI is not installed on PATH' };",
    "    [string]$req.prompt | & codex exec --ephemeral --skip-git-repo-check -c 'mcp_servers={}' -s read-only --dangerously-bypass-approvals-and-sandbox -c 'model_reasoning_effort=\"low\"' -i $fi.FullName -o $outFile - 2>$errFile | Out-Null;",
    "    $code = $LASTEXITCODE;",
    "    $visionText = if ([IO.File]::Exists($outFile)) { [IO.File]::ReadAllText($outFile, [Text.UTF8Encoding]::new($false)).Trim() } else { '' };",
    "  } elseif ($mode -eq 'gemini-cli' -or ($mode -eq 'cli-auto' -and $hasGemini)) {",
    "    if (-not $hasGemini) { throw 'gemini CLI is not installed on PATH' };",
    "    $rawOut = & gemini -p (\"@\" + $fi.FullName + \"`n\" + [string]$req.prompt) 2>$errFile;",
    "    $code = $LASTEXITCODE;",
    "    $visionText = ($rawOut -join \"`n\").Trim();",
    "  } else {",
    "    throw 'No local vision CLI (codex or gemini) found on PATH. Configure GEMINI_API_KEY or OPENAI_API_KEY in Gateway settings.'",
    "  }",
    "  if ($code -ne 0 -or -not $visionText) {",
    "    $errText = if ([IO.File]::Exists($errFile)) { [IO.File]::ReadAllText($errFile, [Text.UTF8Encoding]::new($false)).Trim() } else { '' };",
    "    throw \"Vision inspection failed (exit=$code): $errText\"",
    "  };",
    "  [Console]::Out.Write(([pscustomobject]@{ ok = $true; path = $fi.FullName; width = $w; height = $h; bytes = $fi.Length; backend = $mode; inspection = $visionText } | ConvertTo-Json -Compress -Depth 4))",
    "} finally {",
    "  if ([IO.File]::Exists($outFile)) { [IO.File]::Delete($outFile) };",
    "  if ([IO.File]::Exists($errFile)) { [IO.File]::Delete($errFile) }",
    "}",
  ].join("\n");
}

export async function callVisionApi({ config, mimeType, base64Data, prompt, signal, fetchImpl = fetch }) {
  if (config.mode === "gemini-api") {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.geminiModel)}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: prompt },
              { inline_data: { mime_type: mimeType, data: base64Data } },
            ],
          },
        ],
      }),
      signal: AbortSignal.any([AbortSignal.timeout(45000), ...(signal ? [signal] : [])]),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(`Gemini Vision API HTTP ${response.status}: ${payload?.error?.message || "request failed"}`);
    }
    const text = (payload?.candidates?.[0]?.content?.parts || [])
      .map((p) => p?.text || "")
      .join("\n")
      .trim();
    if (!text) throw new Error("Gemini Vision API returned empty text");
    return text;
  }

  if (config.mode === "openai-api") {
    const endpoint = `${config.openaiBaseUrl}/chat/completions`;
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.openaiApiKey}`,
      },
      body: JSON.stringify({
        model: config.openaiModel,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: `data:${mimeType};base64,${base64Data}` } },
            ],
          },
        ],
      }),
      signal: AbortSignal.any([AbortSignal.timeout(45000), ...(signal ? [signal] : [])]),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(`OpenAI Vision API HTTP ${response.status}: ${payload?.error?.message || "request failed"}`);
    }
    const content = payload?.choices?.[0]?.message?.content;
    const text = Array.isArray(content) ? content.map((c) => c?.text || "").join("\n").trim() : String(content || "").trim();
    if (!text) throw new Error("OpenAI Vision API returned empty text");
    return text;
  }

  throw new Error(`Unsupported API vision mode: ${config.mode}`);
}
