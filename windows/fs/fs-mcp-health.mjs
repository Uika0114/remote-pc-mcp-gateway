export async function probeFilesystem(url, timeoutMs = 2500) {
  const signal = AbortSignal.timeout(timeoutMs);
  let sessionId;
  let protocolVersion = "2025-06-18";
  const headers = () => ({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": protocolVersion,
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
  });

  async function rpc(message) {
    const response = await fetch(url, { method: "POST", headers: headers(), body: JSON.stringify(message), signal });
    sessionId ||= response.headers.get("mcp-session-id");
    if (!response.ok) throw new Error(`MCP HTTP ${response.status}`);
    if (message.id === undefined) {
      await response.body?.cancel();
      return undefined;
    }
    const raw = await response.text();
    const messages = response.headers.get("content-type")?.includes("text/event-stream")
      ? raw
          .split(/\r?\n\r?\n/)
          .map((block) =>
            block
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart())
              .join("\n"),
          )
          .filter(Boolean)
          .map((text) => JSON.parse(text))
      : [JSON.parse(raw)];
    const reply = messages.find((item) => item.id === message.id);
    if (!reply) throw new Error("MCP response missing");
    if (reply.error) throw new Error(`MCP ${reply.error.code}: ${reply.error.message}`);
    return reply.result;
  }

  let result;
  try {
    const init = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion, capabilities: {}, clientInfo: { name: "filesystem-health", version: "1.0.0" } },
    });
    if (!init?.protocolVersion) throw new Error("MCP initialization invalid");
    protocolVersion = init.protocolVersion;
    await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    const allowed = await rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_allowed_directories", arguments: {} },
    });
    if (allowed?.isError || !allowed?.content?.some((item) => item.type === "text" && item.text.trim())) {
      throw new Error("filesystem directory query failed");
    }
    result = { ok: true, detail: "filesystem MCP directory query succeeded" };
  } catch (error) {
    result = { ok: false, detail: `filesystem MCP unavailable: ${String(error.message).slice(0, 180)}` };
  } finally {
    if (sessionId) {
      try {
        const response = await fetch(url, { method: "DELETE", headers: headers(), signal: AbortSignal.timeout(500) });
        await response.body?.cancel();
      } catch {}
    }
  }
  return result;
}
