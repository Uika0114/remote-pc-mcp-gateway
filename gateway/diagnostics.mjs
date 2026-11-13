import { promises as fs } from "node:fs";
import path from "node:path";

// Bounded event metadata only. Never records command text, file contents, URLs, or credentials.
const ALLOWED_FIELDS = new Set([
  "layer", "event", "task", "tool", "pid", "generation", "code", "signal",
  "state", "reason", "attempt", "attempts", "durationMs", "bytes", "limit",
  "rss", "pending", "dropped",
]);

export function createDiagnostics(file, { maxBytes = 2 * 1024 * 1024, maxFiles = 3, intervalMs = 1000, maxPending = 128 } = {}) {
  let queue = [];
  let working;
  let dropped = 0;
  const last = new Map();

  function emit(event) {
    if (!file) return;
    const item = { ts: new Date().toISOString() };
    for (const [key, value] of Object.entries(event || {})) {
      if (!ALLOWED_FIELDS.has(key)) continue;
      item[key] = typeof value === "string"
        ? value.replace(/https?:\/\/\S+/g, "[endpoint]").slice(0, 180)
        : value;
    }
    const dedupKey = [item.layer, item.event, item.reason, item.state, item.code].join(":");
    if (!item.task && Date.now() - (last.get(dedupKey) || 0) < 10000) return;
    last.set(dedupKey, Date.now());
    if (last.size > 128) last.delete(last.keys().next().value);
    if (queue.length >= maxPending) {
      dropped += 1;
      return;
    }
    queue.push(item);
  }

  async function flush() {
    if (working) return working;
    if (!queue.length || !file) return;
    const batch = queue;
    queue = [];
    if (dropped) {
      batch.push({ ts: new Date().toISOString(), event: "diagnostics_dropped", dropped });
      dropped = 0;
    }
    working = (async () => {
      try {
        await fs.mkdir(path.dirname(file), { recursive: true });
        const content = batch.map((x) => JSON.stringify(x)).join("\n") + "\n";
        const size = await fs.stat(file).then((s) => s.size, () => 0);
        if (size + Buffer.byteLength(content) > maxBytes) {
          for (let i = maxFiles - 1; i >= 1; i -= 1) {
            await fs.rm(`${file}.${i + 1}`, { force: true });
            await fs.rename(`${file}.${i}`, `${file}.${i + 1}`).catch(() => {});
          }
          await fs.rm(`${file}.1`, { force: true });
          await fs.rename(file, `${file}.1`).catch(() => {});
        }
        await fs.appendFile(file, content, { mode: 0o600 });
      } catch {
        dropped += batch.length;
      }
    })().finally(() => {
      working = undefined;
    });
    return working;
  }

  const timer = setInterval(() => {
    void flush();
  }, intervalMs);
  timer.unref();

  return {
    emit,
    flush,
    stats: () => ({ pending: queue.length, dropped }),
    async close() {
      clearInterval(timer);
      await flush();
      await flush();
    },
  };
}
