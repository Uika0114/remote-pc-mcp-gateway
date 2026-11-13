import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyPageIsolation } from './chrome-mcp-page-isolation-patches.mjs';
import { applyResourcePatches } from './chrome-mcp-resource-patches.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const candidates = [
    path.resolve(root, '..', 'node_modules', 'chrome-devtools-mcp'),
    path.join(root, 'node_modules', 'chrome-devtools-mcp'),
];
const packageRoot = candidates.find(p => fs.existsSync(path.join(p, 'package.json'))) || candidates[0];
const stageIndex = process.argv.indexOf('--stage-dir');
const sourceRoot = stageIndex >= 0 ? path.resolve(process.argv[stageIndex + 1]) : path.join(packageRoot, 'build', 'src');
const patchRoot = path.join(root, 'patches', 'chrome-devtools-mcp-1.5.0');
const expectedVersion = '1.5.0';

const packageJson = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
if (packageJson.version !== expectedVersion) {
    throw new Error('Refusing to patch chrome-devtools-mcp ' + packageJson.version + '; expected pinned version ' + expectedVersion + '.');
}

function readSource(name) {
    const file = path.join(sourceRoot, name);
    const raw = fs.readFileSync(file, 'utf8');
    return { file, eol: raw.includes('\r\n') ? '\r\n' : '\n', text: raw.replace(/\r\n/g, '\n') };
}

function replaceOnce(text, before, after, label) {
    if (text.includes(after)) return text;
    const first = text.indexOf(before);
    const last = text.lastIndexOf(before);
    if (first < 0 || first !== last) throw new Error('Patch anchor mismatch for ' + label + '.');
    return text.slice(0, first) + after + text.slice(first + before.length);
}

function replaceFirst(text, before, after, label) {
    if (text.includes(after)) return text;
    const first = text.indexOf(before);
    if (first < 0) throw new Error('Patch anchor missing for ' + label + '.');
    return text.slice(0, first) + after + text.slice(first + before.length);
}

const updates = new Map();

{
    const source = readSource('index.js');
    let text = source.text;
    text = replaceOnce(text, "import { Mutex } from './Mutex.js';", "import { ToolLockManager } from './ToolLockManager.js';", 'index lock import');
    text = replaceOnce(text, '    const toolMutex = new Mutex();', '    const toolLockManager = new ToolLockManager();', 'index lock creation');
    text = replaceOnce(text, 'new ToolHandler(tool, serverArgs, getContext, toolMutex)', 'new ToolHandler(tool, serverArgs, getContext, toolLockManager)', 'index lock injection');
    updates.set(source.file, { ...source, text });
}

{
    const source = readSource('ToolHandler.js');
    let text = source.text;
    const scopeSnippet = fs.readFileSync(path.join(patchRoot, 'tool-lock-scope.snippet.js'), 'utf8').trim().replace(/\r\n/g, '\n').replace(/^\/\/[^\n]*\n/, '');
    const currentScopeStart = text.indexOf('function getToolLockScope(');
    if (currentScopeStart >= 0) {
        const end = text.indexOf('function formatArgumentNames(', currentScopeStart);
        if (end < 0) throw new Error('Tool scope end missing');
        text = text.slice(0, currentScopeStart) + scopeSnippet + '\n' + text.slice(end);
    }
    if (!text.includes('function getToolLockScope(')) {
        const anchor = ['function isPageScopedTool(tool) {', "    return 'pageScoped' in tool && tool.pageScoped === true;", '}'].join('\n');
        text = replaceOnce(text, anchor, anchor + '\n' + scopeSnippet, 'tool lock scope');
    }
    if (text.includes('toolMutex')) text = text.replaceAll('toolMutex', 'toolLockManager');
    if (!text.includes('toolLockManager')) throw new Error('ToolHandler lock field was not found.');
    const lockTimeoutBlock = [
        '        let guard;',
        '        try {',
        '            guard = await this.toolLockManager.acquire(getToolLockScope(this.tool, params), { label: this.tool.name });',
        '        }',
        '        catch (lockError) {',
        "            if (lockError && lockError.name === 'ToolLockTimeoutError') {",
        '                logger?.(`${this.tool.name} lock timeout: ${lockError.message}`);',
        "                return { content: [{ type: 'text', text: lockError.message }], isError: true };",
        '            }',
        '            throw lockError;',
        '        }',
    ].join('\n');
    if (!text.includes('ToolLockTimeoutError')) {
        text = replaceOnce(text, '        const guard = await this.toolLockManager.acquire();', '        const guard = await this.toolLockManager.acquire(getToolLockScope(this.tool, params));', 'tool scoped acquire');
        text = replaceOnce(text, '        const guard = await this.toolLockManager.acquire(getToolLockScope(this.tool, params));', lockTimeoutBlock, 'tool lock timeout handling');
    }
    updates.set(source.file, { ...source, text });
}

{
    const source = readSource('PageCollector.js');
    let text = source.text;
    text = replaceOnce(text, "import { createIdGenerator, stableIdSymbol, } from './utils/id.js';", [
        "import { createIdGenerator, stableIdSymbol, } from './utils/id.js';",
        'const MAX_RESOURCES_PER_NAVIGATION = 2000;',
    ].join('\n'), 'collector cap constant');
    text = replaceOnce(text, '            navigations[0].push(withId);\n', [
        '            navigations[0].push(withId);',
        '            if (navigations[0].length > MAX_RESOURCES_PER_NAVIGATION) {',
        '                navigations[0].splice(0, navigations[0].length - MAX_RESOURCES_PER_NAVIGATION);',
        '            }',
        '',
    ].join('\n'), 'collector cap enforcement');
    updates.set(source.file, { ...source, text });
}

{
    const source = readSource(path.join('tools', 'pages.js'));
    let text = source.text;
    const resizeHelpers = fs.readFileSync(path.join(patchRoot, 'resize-page-helpers.snippet.js'), 'utf8').trim().replace(/\r\n/g, '\n').replace(/^\/\/[^\n]*\n/, '');
    if (!text.includes('const WINDOW_STATE_POLL_MS = 100;')) {
        const anchor = "import { CLOSE_PAGE_ERROR, definePageTool, defineTool, timeoutSchema, } from './ToolDefinition.js';";
        text = replaceOnce(text, anchor, anchor + '\n' + resizeHelpers, 'resize helpers');
    }
    if (!text.includes("response.appendResponseLine('Selected page '")) {
        text = replaceOnce(text, '        context.selectPage(page);', [
            '        context.selectPage(page);',
            "        response.appendResponseLine('Selected page ' + request.params.pageId + ': ' + page.pptrPage.url());",
        ].join('\n'), 'select page response');
    }
    text = replaceOnce(text, '            await context.closePage(request.params.pageId);', [
        '            await context.closePage(request.params.pageId);',
        "            response.appendResponseLine('Closed page ' + request.params.pageId + '.');",
    ].join('\n'), 'close page response');
    if (!text.includes("response.appendResponseLine('Opened page '")) {
        text = replaceOnce(text, [
            '            }), request.params.allowList, request.params.timeout);',
            '            response.setIncludePages(true);',
        ].join('\n'), [
            '            }), request.params.allowList, request.params.timeout);',
            "            response.appendResponseLine('Opened page ' + context.getPageId(page.pptrPage) + ': ' + page.pptrPage.url());",
            '            response.setIncludePages(true);',
        ].join('\n'), 'new page response');
    }
    const oldResizeHandler = [
        '    handler: async (request, response, _context) => {',
        '        const page = request.page;',
        '        try {',
        '            const browser = page.pptrPage.browser();',
        '            const windowId = await page.pptrPage.windowId();',
        '            const bounds = await browser.getWindowBounds(windowId);',
        "            if (bounds.windowState === 'fullscreen') {",
        '                // Have to call this twice on Ubuntu when the window is in fullscreen mode.',
        "                await browser.setWindowBounds(windowId, { windowState: 'normal' });",
        "                await browser.setWindowBounds(windowId, { windowState: 'normal' });",
        '            }',
        "            else if (bounds.windowState !== 'normal') {",
        "                await browser.setWindowBounds(windowId, { windowState: 'normal' });",
        '            }',
        '        }',
        '        catch {',
        '            // Window APIs are not supported on all platforms',
        '        }',
        '        await page.pptrPage.resize({',
        '            contentWidth: request.params.width,',
        '            contentHeight: request.params.height,',
        '        });',
        '        response.setIncludePages(true);',
        '    },',
    ].join('\n');
    const newResizeHandler = [
        '    handler: async (request, response, context) => {',
        '        const page = request.page;',
        '        let windowControl;',
        '        try {',
        '            const browser = page.pptrPage.browser();',
        '            const windowId = await page.pptrPage.windowId();',
        '            await ensureNormalWindow(browser, windowId);',
        '            windowControl = { browser, windowId };',
        '        }',
        '        catch (error) {',
        "            logger?.('Window state normalization is unavailable', error);",
        '        }',
        '        const resize = () => page.pptrPage.resize({ contentWidth: request.params.width, contentHeight: request.params.height });',
        '        try { await resize(); }',
        '        catch (error) {',
        '            if (!isWindowStateResizeRace(error)) throw error;',
        '            const browser = windowControl?.browser ?? page.pptrPage.browser();',
        '            const windowId = windowControl?.windowId ?? (await page.pptrPage.windowId());',
        '            await ensureNormalWindow(browser, windowId);',
        '            await resize();',
        '        }',
        "        response.appendResponseLine('Resized page ' + context.getPageId(page.pptrPage) + ' to ' + request.params.width + 'x' + request.params.height + '.');",
        '    },',
    ].join('\n');
    text = replaceOnce(text, oldResizeHandler, newResizeHandler, 'resize handler');
    let includePagesSeen = false;
    text = text.replace(/^\s*response\.setIncludePages\(true\);\n/gm, line => {
        if (!includePagesSeen) { includePagesSeen = true; return line; }
        return '';
    });
    if (!includePagesSeen) throw new Error('list_pages include marker is missing.');
    text = text.replace(/^\s*response\.setListThirdPartyDeveloperTools\(\);\n/gm, '');
    text = text.replace(/^\s*response\.setListWebMcpTools\(\);\n/gm, '');
    if (!text.includes("from '../PageWindowMover.js';")) {
        const anchor = "import { CLOSE_PAGE_ERROR, definePageTool, defineTool, timeoutSchema, } from './ToolDefinition.js';";
        text = replaceOnce(text, anchor, anchor + "\nimport { movePagesToNewWindow as moveTargetsToNewWindow } from '../PageWindowMover.js';", 'move pages import');
    }
    const moveTool = fs.readFileSync(path.join(patchRoot, 'move-pages-tool.snippet.js'), 'utf8').trim().replace(/\r\n/g, '\n').replace(/^\/\/[^\n]*\n/, '');
    const moveMarker = 'export const movePagesToNewWindow = defineTool({';
    const existingMoveIdx = text.indexOf(moveMarker);
    text = (existingMoveIdx >= 0 ? text.slice(0, existingMoveIdx).replace(/\n*$/, '\n') : text.replace(/\n*$/, '\n')) + moveTool + '\n';
    updates.set(source.file, { ...source, text });
}

{
    const source = readSource('McpResponse.js');
    let text = source.text;
    text = replaceOnce(text, ['                const structuredPages = [];', '                for (const page of regularPages) {'].join('\n'), [
        '                const structuredPages = [];',
        '                const regularPageTitles = await Promise.all(regularPages.map(fetchPageTitle));',
        '                for (const [index, page] of regularPages.entries()) {',
    ].join('\n'), 'parallel regular page titles');
    text = replaceFirst(text, '                    const title = await fetchPageTitle(page);', '                    const title = regularPageTitles[index];', 'regular page title result');
    text = replaceOnce(text, ['                    const structuredExtensionPages = [];', '                    for (const page of extensionPages) {'].join('\n'), [
        '                    const structuredExtensionPages = [];',
        '                    const extensionPageTitles = await Promise.all(extensionPages.map(fetchPageTitle));',
        '                    for (const [index, page] of extensionPages.entries()) {',
    ].join('\n'), 'parallel extension page titles');
    text = replaceOnce(text, '                        const title = await fetchPageTitle(page);', '                        const title = extensionPageTitles[index];', 'extension page title result');
    updates.set(source.file, { ...source, text });
}

updates.set(path.join(sourceRoot, 'ToolLockManager.js'), {
    file: path.join(sourceRoot, 'ToolLockManager.js'),
    eol: '\n',
    text: fs.readFileSync(path.join(patchRoot, 'ToolLockManager.js'), 'utf8').replace(/\r\n/g, '\n'),
});
updates.set(path.join(sourceRoot, 'PageWindowMover.js'), {
    file: path.join(sourceRoot, 'PageWindowMover.js'),
    eol: '\n',
    text: fs.readFileSync(path.join(patchRoot, 'PageWindowMover.js'), 'utf8').replace(/\r\n/g, '\n'),
});

applyPageIsolation({ updates, readSource, replaceOnce, root, patchRoot, sourceRoot });
applyResourcePatches({ updates, readSource, replaceOnce, patchRoot, sourceRoot });

const changed = [];
for (const update of updates.values()) {
    const output = update.text.replace(/\n/g, update.eol);
    const current = fs.existsSync(update.file) ? fs.readFileSync(update.file, 'utf8') : null;
    if (current === output) continue;
    if (!process.argv.includes('--dry-run')) fs.writeFileSync(update.file, output, 'utf8');
    changed.push(path.relative(root, update.file));
}

console.log(changed.length === 0 ? '[chrome-mcp-patch] 1.5.0 patches already applied.' : '[chrome-mcp-patch] applied: ' + changed.join(', '));
