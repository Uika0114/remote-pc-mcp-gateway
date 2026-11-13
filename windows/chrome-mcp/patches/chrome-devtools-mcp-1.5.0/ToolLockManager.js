export class ToolLockTimeoutError extends Error {
    constructor(message) { super(message); this.name = 'ToolLockTimeoutError'; }
}
export class ToolLockManager {
    static DEFAULT_ACQUIRE_TIMEOUT_MS = 30000;
    static LONG_HOLD_WARN_MS = 60000;
    #active = new Map();
    #queue = [];
    #warn;
    constructor(options = {}) { this.#warn = options.warn ?? (message => console.error(message)); }
    async acquire(scope, options = {}) {
        const keys = scope.keys ?? (scope.type === 'none' ? [] : [scope.type === 'page' ? 'page:' + scope.key : 'browser']);
        if (options.signal?.aborted) throw options.signal.reason ?? new Error('Cancelled before acquiring tool lock');
        if (!keys.length) return { dispose() {}, stage() {} };
        const { promise, resolve, reject } = Promise.withResolvers();
        const entry = { keys, label: options.label ?? 'unknown-tool', resolve, reject, since: Date.now(), stage: 'queued' };
        const timeoutMs = options.timeoutMs ?? ToolLockManager.DEFAULT_ACQUIRE_TIMEOUT_MS;
        let timer;
        const remove = error => {
            const index = this.#queue.indexOf(entry);
            if (index < 0) return;
            this.#queue.splice(index, 1);
            reject(error);
            this.#drain();
        };
        const onAbort = () => remove(options.signal.reason ?? new Error('Tool lock wait cancelled'));
        this.#queue.push(entry);
        options.signal?.addEventListener('abort', onAbort, { once: true });
        if (timeoutMs > 0) timer = setTimeout(() => remove(new ToolLockTimeoutError(
            'Tool lock timeout: ' + entry.label + ' waited for ' + keys.join(', ') + '; ' + this.describeHolders(),
        )), timeoutMs);
        this.#drain();
        try { return await promise; }
        finally { clearTimeout(timer); options.signal?.removeEventListener('abort', onAbort); }
    }
    #drain() {
        const waitingKeys = new Set();
        for (let index = 0; index < this.#queue.length;) {
            const entry = this.#queue[index];
            if (entry.keys.some(key => this.#active.has(key) || waitingKeys.has(key))) {
                for (const key of entry.keys) waitingKeys.add(key);
                index++;
                continue;
            }
            this.#queue.splice(index, 1);
            entry.since = Date.now();
            entry.stage = 'context';
            for (const key of entry.keys) this.#active.set(key, entry);
            const warning = setTimeout(() => this.#warn('[chrome-mcp-lock] ' + entry.keys.join(',') + ' held by ' + entry.label + '; stage=' + entry.stage), ToolLockManager.LONG_HOLD_WARN_MS);
            warning.unref?.();
            let released = false;
            entry.resolve({
                stage: value => { entry.stage = value; },
                dispose: () => {
                    if (released) return;
                    released = true;
                    clearTimeout(warning);
                    for (const key of entry.keys) if (this.#active.get(key) === entry) this.#active.delete(key);
                    this.#drain();
                },
            });
        }
    }
    snapshot() {
        return {
            active: [...new Set(this.#active.values())].map(entry => ({ resources: entry.keys, tool: entry.label, stage: entry.stage, elapsedMs: Date.now() - entry.since })),
            queued: this.#queue.map(entry => ({ resources: entry.keys, tool: entry.label, elapsedMs: Date.now() - entry.since })),
        };
    }
    describeHolders() {
        return this.snapshot().active.map(entry => entry.resources.join(',') + ' held by ' + entry.tool + ' (' + entry.stage + ')').join('; ') || 'no active holders';
    }
}
