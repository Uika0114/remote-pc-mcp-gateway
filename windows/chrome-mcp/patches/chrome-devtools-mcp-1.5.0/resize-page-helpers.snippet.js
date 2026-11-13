const WINDOW_STATE_POLL_MS = 100;
const WINDOW_STATE_TIMEOUT_MS = 1500;
function delay(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}
async function waitForNormalWindow(browser, windowId) {
    const deadline = Date.now() + WINDOW_STATE_TIMEOUT_MS;
    do {
        const bounds = await browser.getWindowBounds(windowId);
        if (bounds.windowState === 'normal') return;
        await delay(WINDOW_STATE_POLL_MS);
    } while (Date.now() < deadline);
    throw new Error('Window did not return to normal state within ' + WINDOW_STATE_TIMEOUT_MS + 'ms.');
}
async function ensureNormalWindow(browser, windowId) {
    const bounds = await browser.getWindowBounds(windowId);
    if (bounds.windowState === 'fullscreen') {
        await browser.setWindowBounds(windowId, { windowState: 'normal' });
        await browser.setWindowBounds(windowId, { windowState: 'normal' });
    } else if (bounds.windowState !== 'normal') {
        await browser.setWindowBounds(windowId, { windowState: 'normal' });
    }
    if (bounds.windowState !== 'normal') await waitForNormalWindow(browser, windowId);
}
function isWindowStateResizeRace(error) {
    const message = error && 'message' in error ? String(error.message) : String(error);
    return message.includes('Restore window to normal state before setting content size');
}
