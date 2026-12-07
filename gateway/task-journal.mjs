import { promises as fs } from "node:fs";
import path from "node:path";

export function createTaskJournal(directory, { ttlMs = 1800000, maxBytes = 32 * 1024 * 1024, maxEntries = 256 } = {}) {
  const valid = (id) => /^[a-f0-9-]{36}$/.test(id);
  let chain = Promise.resolve();
  let dirReady = false;
  const ensureDir = async () => {
    if (dirReady) return;
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    dirReady = true;
  };
  const serialize = (fn) => {
    const work = chain.then(fn);
    chain = work.catch(() => {});
    return work;
  };

  return {
    async load() {
      if (!directory) return [];
      await ensureDir();
      const probe = path.join(directory, `.startup-check-${process.pid}`);
      await fs.writeFile(probe, "", { mode: 0o600 });
      await fs.unlink(probe);
      const names = await fs.readdir(directory);
      const result = [];
      let bytes = 0;
      for (const name of names) {
        if (!name.endsWith(".json") || !valid(name.slice(0, -5))) continue;
        const file = path.join(directory, name);
        try {
          const stat = await fs.stat(file);
          if (
            Date.now() - stat.mtimeMs > ttlMs ||
            stat.size > 6 * 1024 * 1024 + 4096 ||
            bytes + stat.size > maxBytes ||
            result.length >= maxEntries
          ) {
            await fs.unlink(file);
            continue;
          }
          const item = JSON.parse(await fs.readFile(file, "utf8"));
          if (item.id !== name.slice(0, -5) || typeof item.owner !== "string" || typeof item.name !== "string") continue;
          result.push(item);
          bytes += stat.size;
        } catch {}
      }
      return result;
    },
    save(task) {
      if (!directory) return Promise.resolve();
      return serialize(async () => {
        if (!valid(task.id)) throw new Error("Invalid task journal id");
        await ensureDir();
        const record = {
          id: task.id,
          owner: task.owner,
          name: task.name,
          created: task.created,
          timeout: task.timeout,
          attempts: task.attempts,
          ...(task.finished ? { finished: task.finished, result: task.result } : {}),
        };
        const target = path.join(directory, `${task.id}.json`);
        try {
          await fs.writeFile(`${target}.tmp`, JSON.stringify(record), { mode: 0o600 });
        } catch (err) {
          if (err?.code === "ENOENT") {
            dirReady = false;
            await ensureDir();
            await fs.writeFile(`${target}.tmp`, JSON.stringify(record), { mode: 0o600 });
          } else {
            throw err;
          }
        }
        await fs.rename(`${target}.tmp`, target);
      });
    },
    remove(id) {
      if (!directory || !valid(id)) return Promise.resolve();
      return serialize(() => fs.rm(path.join(directory, `${id}.json`), { force: true }));
    },
  };
}
