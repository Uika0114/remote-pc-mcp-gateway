export class OperationHealth {
    screenshots = [];
    ordinary = [];
    confirmation = null;
    record(tool, pageId, durationMs, ok, timings = {}, now = Date.now()) {
        const samples = tool === 'take_screenshot' ? this.screenshots : this.ordinary;
        samples.push({ pageId, durationMs, ok, timings: { ...timings }, at: now });
        if (samples.length > 5) samples.shift();
    }
    snapshot(now = Date.now()) {
        const recent = this.screenshots.filter(s => now - s.at < 600000);
        const bad = recent.filter(s => !s.ok || s.durationMs > 10000);
        const failures = recent.filter(s => !s.ok).length;
        const pages = new Set(bad.map(s => s.pageId)).size;
        const ordinary = this.ordinary.filter(s => now - s.at < 600000);
        return {
            screenshot: {
                state: recent.length === 0 ? 'unknown' : failures >= 3 ? 'unavailable' : bad.length >= 3 ? 'slow' : 'normal',
                samples: recent, bad: bad.length, failures, affectedPages: pages,
                needsConfirmation: bad.length >= 3 && pages >= 2,
                confirmation: this.confirmation,
            },
            ordinary: { state: ordinary.length === 0 ? 'unknown' : ordinary.filter(s => !s.ok).length >= 3 ? 'degraded' : 'normal', samples: ordinary },
        };
    }
}
export const operationHealth = new OperationHealth();
const memoryHistory = [];
export function runtimeHealth() {
    const memory = { ...process.memoryUsage(), at: Date.now() };
    if (!memoryHistory.length || memory.at - memoryHistory.at(-1).at >= 30000) {
        memoryHistory.push(memory);
        if (memoryHistory.length > 120) memoryHistory.shift();
    }
    return { ...operationHealth.snapshot(), memory, memoryHistory: memoryHistory.slice() };
}

let confirming = false;
let lastConfirmationAt = 0;
export async function confirmScreenshotHealth(getContext, locks, capture) {
    if (confirming || !operationHealth.snapshot().screenshot.needsConfirmation || Date.now() - lastConfirmationAt < 300000) return;
    confirming = true;
    lastConfirmationAt = Date.now();
    let guard, isolated;
    const started = Date.now();
    try {
        guard = await locks.acquire({ keys: ['browser:visual'] }, { label: 'screenshot-health-confirmation', timeoutMs: 5000 });
        const context = await getContext();
        isolated = await context.browser.createBrowserContext();
        const page = await isolated.newPage();
        await page.setContent('<title>MCP health confirmation</title><h1>Screenshot health confirmation</h1>', { timeout: 5000 });
        const captureStarted = Date.now();
        await capture(page, { type: 'jpeg', quality: 40 }, AbortSignal.timeout(10000));
        const durationMs = Date.now() - captureStarted;
        operationHealth.confirmation = { state: durationMs > 3000 ? 'slow' : 'normal', durationMs, at: Date.now() };
    } catch (error) {
        operationHealth.confirmation = { state: guard ? 'unavailable' : 'deferred', error: String(error.message), durationMs: Date.now() - started, at: Date.now() };
    } finally {
        try { await isolated?.close(); } catch {}
        guard?.dispose();
        confirming = false;
    }
}
