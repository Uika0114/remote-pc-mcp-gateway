export const laneForTool = (name) =>
  name.startsWith("chrome_")
    ? "chrome"
    : name.startsWith("git_")
      ? "git"
      : name === "run_command" || name === "inspect_image"
        ? "cmd"
        : "fs";

export const DEFAULT_LANE_CONFIG = Object.freeze({
  fs: { limit: 20, queue: 60, timeout: 45000 },
  discovery: { limit: 8, queue: 32, timeout: 30000 },
  git: { limit: 8, queue: 24, timeout: 30000 },
  chrome: { limit: 8, queue: 24, timeout: 60000 },
  cmd: { limit: 6, queue: 18, timeout: 60000 },
});

export class Semaphore {
  constructor(limit, queueLimit = 12, waitTimeoutMs = 30000) {
    this.limit = limit;
    this.queueLimit = queueLimit;
    this.waitTimeoutMs = waitTimeoutMs;
    this.active = 0;
    this.waiters = [];
  }

  async acquire(signal) {
    signal?.throwIfAborted();
    if (this.active < this.limit && !this.waiters.length) {
      this.active += 1;
      return;
    }
    if (this.waiters.length >= this.queueLimit) {
      throw new Error("gateway concurrency queue is full");
    }
    await new Promise((resolve, reject) => {
      const entry = { resolve };
      const remove = (error) => {
        const at = this.waiters.indexOf(entry);
        if (at < 0) return;
        this.waiters.splice(at, 1);
        entry.dispose();
        reject(error);
      };
      const abort = () => remove(signal.reason || new Error("request cancelled"));
      const timer = setTimeout(() => remove(new Error("gateway concurrency queue wait timed out")), this.waitTimeoutMs);
      entry.dispose = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      };
      this.waiters.push(entry);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  release() {
    const entry = this.waiters.shift();
    if (entry) {
      entry.dispose();
      entry.resolve();
    } else {
      this.active -= 1;
    }
  }

  async run(fn, signal) {
    await this.acquire(signal);
    try {
      signal?.throwIfAborted();
      return await fn();
    } finally {
      this.release();
    }
  }
}

export function createServiceLanes(limitOrConfig = DEFAULT_LANE_CONFIG, queue = 12, timeout = 30000) {
  const names = ["fs", "discovery", "git", "chrome", "cmd"];
  const lanes = typeof limitOrConfig === "object" && limitOrConfig !== null
    ? Object.fromEntries(
        names.map((name) => {
          const cfg = { ...DEFAULT_LANE_CONFIG[name], ...(limitOrConfig[name] || {}) };
          return [name, new Semaphore(cfg.limit, cfg.queue, cfg.timeout)];
        }),
      )
    : Object.fromEntries(
        names.map((name) => [
          name,
          new Semaphore(name === "discovery" ? Math.min(2, Math.max(1, limitOrConfig)) : limitOrConfig, queue, timeout),
        ]),
      );

  return {
    run: (name, fn, signal) => (lanes[name] || lanes.fs).run(fn, signal),
    stats: () =>
      Object.fromEntries(
        Object.entries(lanes).map(([name, s]) => [
          name,
          { active: s.active, queued: s.waiters.length, limit: s.limit, queueLimit: s.queueLimit },
        ]),
      ),
  };
}
