export const TAB_MOVER_EXTENSION_ID = 'flmodkekpoamhjhdigpgfganpgchfbok';
const EXTENSION_READY_TIMEOUT_MS = 5000;
const EXTENSION_POLL_MS = 100;
function delay(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}
async function moveTabsInExtension({ targetIds, focused, maximized }) {
    const targets = await chrome.debugger.getTargets();
    const tabIds = targetIds.map(targetId => {
        const match = targets.find(target => target.id === targetId && typeof target.tabId === 'number');
        if (!match) throw new Error('Tab for target ' + targetId + ' is not visible to the extension.');
        return match.tabId;
    });
    const sourceTabs = await Promise.all(tabIds.map(tabId => chrome.tabs.get(tabId)));
    const created = await chrome.windows.create({ tabId: tabIds[0], focused });
    if (tabIds.length > 1) await chrome.tabs.move(tabIds.slice(1), { windowId: created.id, index: -1 });
    await chrome.tabs.update(tabIds[0], { active: true });
    if (maximized) await chrome.windows.update(created.id, { state: 'maximized' });
    const moved = await chrome.tabs.query({ windowId: created.id });
    return {
        windowId: created.id,
        sourceWindowIds: [...new Set(sourceTabs.map(tab => tab.windowId))],
        tabs: moved.map(tab => ({ tabId: tab.id, index: tab.index, title: tab.title })),
    };
}
async function evaluate(session, expression) {
    const { result, exceptionDetails } = await session.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
}
async function waitForExtensionPage(helper, extensionId) {
    const probe = "location.href + '|' + (typeof chrome === 'object' && typeof chrome.tabs?.move === 'function' && typeof chrome.debugger?.getTargets === 'function')";
    const deadline = Date.now() + EXTENSION_READY_TIMEOUT_MS;
    let last = '';
    do {
        last = String(await evaluate(helper, probe).catch(() => ''));
        const [href, ready] = last.split('|');
        if (href.startsWith('chrome-extension://' + extensionId + '/') && ready === 'true') return;
        if (href.startsWith('chrome-error://')) break;
        await delay(EXTENSION_POLL_MS);
    } while (Date.now() < deadline);
    throw new Error('Tab Mover extension ' + extensionId + ' is not installed or enabled in Chrome. Load windows/chrome-mcp/chrome-tab-mover-extension in chrome://extensions.');
}
async function openHelperTarget(browserSession, url, hidden) {
    if (hidden) {
        try {
            const { targetId } = await browserSession.send('Target.createTarget', { url, background: true, hidden: true });
            return { targetId, helper: 'hidden' };
        } catch {}
    }
    const { targetId } = await browserSession.send('Target.createTarget', { url, background: true });
    return { targetId, helper: 'background' };
}
export async function movePagesToNewWindow(browser, targetIds, options = {}) {
    if (!Array.isArray(targetIds) || targetIds.length === 0) throw new Error('At least one page is required.');
    if (new Set(targetIds).size !== targetIds.length) throw new Error('Pages must not repeat.');
    const extensionId = options.extensionId ?? TAB_MOVER_EXTENSION_ID;
    const url = 'chrome-extension://' + extensionId + '/mover.html';
    const browserSession = await browser.target().createCDPSession();
    let helperTargetId;
    try {
        const opened = await openHelperTarget(browserSession, url, options.hidden !== false);
        helperTargetId = opened.targetId;
        const { sessionId } = await browserSession.send('Target.attachToTarget', { targetId: helperTargetId, flatten: true });
        const helper = browserSession.connection()?.session(sessionId);
        if (!helper) throw new Error('Extension helper session is unavailable.');
        await waitForExtensionPage(helper, extensionId);
        const argument = JSON.stringify({ targetIds, focused: options.focused !== false, maximized: options.maximized === true });
        const result = await evaluate(helper, '(' + moveTabsInExtension.toString() + ')(' + argument + ')');
        return { ...result, helper: opened.helper };
    } finally {
        if (helperTargetId) await browserSession.send('Target.closeTarget', { targetId: helperTargetId }).catch(() => {});
        await browserSession.detach().catch(() => {});
    }
}
