import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';

let legacyIds = {};
if (process.env.CHROME_MCP_PAGE_IDS_FILE && existsSync(process.env.CHROME_MCP_PAGE_IDS_FILE)) {
    legacyIds = JSON.parse(readFileSync(process.env.CHROME_MCP_PAGE_IDS_FILE, 'utf8')).targets ?? {};
}
export const PAGE_ID_MIN = 100000;
export const PAGE_ID_SPAN = 900000;
function hasPageId(existingPages, id) {
    for (const existing of existingPages) if (existing.id === id) return true;
    return false;
}
export function stablePageId(page) {
    const targetId = page.target()._targetId;
    if (!targetId) throw new Error('Cannot establish stable browser target identity');
    const seeded = legacyIds[targetId];
    if (Number.isInteger(seeded) && seeded >= 1 && seeded <= 999999) return seeded;
    return PAGE_ID_MIN + (Number.parseInt(createHash('sha256').update(targetId).digest('hex').slice(0, 8), 16) % PAGE_ID_SPAN);
}
export function resolveStablePageId(page, existingPages = []) {
    const base = stablePageId(page);
    if (!hasPageId(existingPages, base)) return base;
    const used = new Set();
    for (const existing of existingPages) used.add(existing.id);
    for (let offset = 1; offset < PAGE_ID_SPAN; offset++) {
        const candidate = PAGE_ID_MIN + ((base - PAGE_ID_MIN + offset) % PAGE_ID_SPAN);
        if (!used.has(candidate)) return candidate;
    }
    throw new Error('Page identity space exhausted; refusing ambiguous routing');
}
export const toolExecution = new AsyncLocalStorage();
export function checkToolCancellation() { toolExecution.getStore()?.signal?.throwIfAborted(); }

export async function capturePage(page, options, signal = toolExecution.getStore()?.signal) {
    signal?.throwIfAborted();
    const timings = toolExecution.getStore()?.timings ?? {};
    const started = Date.now();
    timings.queueMs = started - (toolExecution.getStore()?.startedAt ?? started);
    const session = await page.createCDPSession();
    timings.attachMs = Date.now() - started;
    let abort;
    let detachPromise;
    const detach = () => detachPromise ??= session.detach().catch(() => {});
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(new Error('Screenshot timed out; its dedicated CDP session was detached.')), 60000);
    const callerAborted = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', callerAborted, { once: true });
    if (signal?.aborted) callerAborted();
    try {
        const cancelled = new Promise((_, reject) => {
            abort = () => { void detach(); reject(controller.signal.reason); };
            controller.signal.addEventListener('abort', abort, { once: true });
            if (controller.signal.aborted) abort();
        });
        const capture = async () => {
            controller.signal.throwIfAborted();
            const focusStarted = Date.now();
            await session.send('Page.bringToFront');
            timings.focusMs = Date.now() - focusStarted;
            controller.signal.throwIfAborted();
            let clip = options.clip;
            if (clip && options.viewportRelative) {
                const { cssLayoutViewport } = await session.send('Page.getLayoutMetrics');
                controller.signal.throwIfAborted();
                clip = { ...clip, x: clip.x + cssLayoutViewport.pageX, y: clip.y + cssLayoutViewport.pageY };
            }
            if (!clip && options.fullPage) {
                const { cssContentSize } = await session.send('Page.getLayoutMetrics');
                controller.signal.throwIfAborted();
                clip = { x: 0, y: 0, width: cssContentSize.width, height: cssContentSize.height, scale: 1 };
            }
            const captureStarted = Date.now();
            const { data } = await session.send('Page.captureScreenshot', {
                format: options.type, quality: options.quality, optimizeForSpeed: true,
                captureBeyondViewport: Boolean(clip), fromSurface: true, ...(clip ? { clip } : {}),
            });
            controller.signal.throwIfAborted();
            timings.captureMs = Date.now() - captureStarted;
            return Buffer.from(data, 'base64');
        };
        return await Promise.race([capture(), cancelled]);
    } finally {
        clearTimeout(deadline);
        signal?.removeEventListener('abort', callerAborted);
        controller.signal.removeEventListener('abort', abort);
        const cleanupStarted = Date.now();
        await detach();
        timings.cleanupMs = Date.now() - cleanupStarted;
    }
}
export async function captureElement(element, options) {
    checkToolCancellation();
    await element.scrollIntoView();
    checkToolCancellation();
    const box = await element.boundingBox();
    if (!box || box.width <= 0 || box.height <= 0) throw new Error('Element has no visible screenshot bounds');
    return capturePage(element.frame.page(), { ...options, viewportRelative: true, clip: { ...box, scale: 1 } });
}
