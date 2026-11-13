import fs from 'node:fs';
import path from 'node:path';

export function applyPageIsolation({ updates, readSource, replaceOnce, patchRoot, sourceRoot }) {
    const edit = (name, apply) => {
        const original = readSource(name);
        const source = updates.get(original.file) ?? original;
        updates.set(source.file, { ...source, text: apply(source.text) });
    };
    const replace = (text, before, after) => replaceOnce(text, before, after, 'page isolation: ' + before.slice(0, 65));
    edit('index.js', text => {
        text = replace(text, 'import { McpServer, SetLevelRequestSchema,', 'import { zod, McpServer, SetLevelRequestSchema,');
        text = replace(text, '    let context;\n    async function getContext() {', [
            '    let context;', '    let contextPromise;',
            '    function getContext() {',
            '        if (context?.browser?.connected) return Promise.resolve(context);',
            '        return contextPromise ??= connectContext().finally(() => { contextPromise = null; });',
            '    }', '    async function connectContext() {',
        ].join('\n'));
        text = replace(text, '            context = await McpContext.from(browser, logger, {',
            '            context?.dispose();\n            context = await McpContext.from(browser, logger, {');
        text = replace(text, '        }, async (params) => {\n            return await toolHandler.handle(params);',
            '        }, async (params, extra) => {\n            return await toolHandler.handle(params, { signal: extra.signal });');
        if (!text.includes("zod.literal('chrome/status')")) text = replace(text, '    const toolLockManager = new ToolLockManager();',
            "    const toolLockManager = new ToolLockManager();\n    server.server.setRequestHandler(zod.object({ method: zod.literal('chrome/status') }), async () => toolLockManager.snapshot());");
        return text;
    });
    edit('ToolHandler.js', text => {
        if (!text.includes("from './PageRuntime.js'")) text = replace(text, "import { pageIdSchema } from './tools/ToolDefinition.js';",
            "import { pageIdSchema } from './tools/ToolDefinition.js';\nimport { toolExecution, checkToolCancellation } from './PageRuntime.js';");
        if (!text.includes('async handleScoped(')) text = replace(text, '    async handle(params) {', [
            '    async handle(params, options = {}) {',
            '        return toolExecution.run(options, () => this.handleScoped(params, options));',
            '    }', '    async handleScoped(params, { signal } = {}) {',
            '        checkToolCancellation();',
            "        if (this.serverArgs.experimentalPageIdRouting && 'pageId' in this.inputSchema && typeof params.pageId !== 'number' && !params.serviceWorkerId) {",
            "            return { isError: true, content: [{ type: 'text', text: 'Specify your pageId; shared default page selection is disabled.' }] };",
            '        }',
        ].join('\n'));
        text = replace(text, '{ label: this.tool.name });', '{ label: this.tool.name, signal });');
        text = replace(text, '            await context.detectOpenDevToolsWindows();', [
            '            checkToolCancellation();',
            "            if (this.serverArgs.experimentalDevtools && typeof params.pageId === 'number') {",
            '                await context.detectOpenDevToolsWindows(context.getPageById(params.pageId).pptrPage);',
            '            }', "            guard.stage('handler');",
        ].join('\n'));
        text = replace(text, '                if (isPageScopedTool(this.tool)) {', '                checkToolCancellation();\n                if (isPageScopedTool(this.tool)) {');
        text = replace(text, '            const { content, structuredContent } = await response.handle(',
            "            checkToolCancellation();\n            guard.stage('response');\n            const { content, structuredContent } = await response.handle(");
        return text;
    });
    edit('browser.js', text => {
        text = replace(text, 'export async function ensureBrowserConnected(options) {', [
            'let connectPromise;', 'export async function ensureBrowserConnected(options) {',
            '    if (browser?.connected) return browser;',
            '    return connectPromise ??= connectSharedBrowser(options).finally(() => { connectPromise = null; });',
            '}', 'async function connectSharedBrowser(options) {',
        ].join('\n'));
        return replace(text, '    const connectOptions = {', '    const connectOptions = {\n        protocolTimeout: 60000,');
    });
    edit('McpContext.js', text => {
        text = "import { resolveStablePageId } from './PageRuntime.js';\n" + text
            .replace("import { stablePageId } from './PageRuntime.js';\n", '')
            .replace("import { resolveStablePageId } from './PageRuntime.js';\n", '');
        text = replace(text, '    async createPagesSnapshot() {', [
            '    #pagesRefresh = null;', '    async createPagesSnapshot() {',
            '        return this.#pagesRefresh ??= this.refreshPagesRegistry().finally(() => { this.#pagesRefresh = null; });',
            '    }', '    async refreshPagesRegistry() {',
        ].join('\n'));
        const legacyPageIdBlock = [
            '                const id = stablePageId(page);',
            "                if ([...this.#mcpPages.values()].some(existing => existing.id === id)) throw new Error('Page identity collision; refusing ambiguous routing');",
            '                mcpPage = new McpPage(page, id);',
        ].join('\n');
        const resolvedPageIdBlock = [
            '                const id = resolveStablePageId(page, this.#mcpPages.values());',
            '                mcpPage = new McpPage(page, id);',
        ].join('\n');
        if (text.includes(legacyPageIdBlock)) {
            text = replace(text, legacyPageIdBlock, resolvedPageIdBlock);
        } else {
            text = replace(text, '                mcpPage = new McpPage(page, this.#nextPageId++);', resolvedPageIdBlock);
        }
        text = replace(text, '        this.selectPage(this.#getMcpPage(page));', '        // Session-local selection is maintained by the HTTP gateway.');
        text = replace(text, '        await this.createPagesSnapshot();\n        // Session-local selection', '        await this.createPagesSnapshot();\n        if (!this.#mcpPages.has(page)) await this.createPagesSnapshot();\n        // Session-local selection');
        text = text.replace('        await this.detectOpenDevToolsWindows();\n        return this.#pages;', '        return this.#pages;');
        text = replace(text, "    async detectOpenDevToolsWindows() {\n        this.logger?.('Detecting open DevTools windows');\n        const { pages } = await this.#getAllPages();",
            "    async detectOpenDevToolsWindows(targetPage) {\n        const pages = targetPage ? [targetPage] : [];\n        this.logger?.('Detecting DevTools for the requested page only');");
        text = text.replace('        const activeTargets = new Set(allTargets);\n        for (const target of this.#extensionPages.keys()) if (!activeTargets.has(target)) this.#extensionPages.delete(target);\n        for (const [name, ctx] of this.#isolatedContexts) if (ctx.closed) this.#isolatedContexts.delete(name);\n', '');
        text = replace(text, '        const allTargets = this.browser.targets();', [
            '        const allTargets = this.browser.targets();',
            '        const liveContexts = new Set(this.browser.browserContexts());',
            '        for (const [name, ctx] of this.#isolatedContexts) if (!liveContexts.has(ctx)) this.#isolatedContexts.delete(name);',
        ].join('\n'));
        text = replace(text, '        await context.#init();\n        return context;', '        try { await context.#init(); }\n        catch (error) { context.dispose(); throw error; }\n        return context;');
        return text;
    });
    edit(path.join('tools', 'ToolDefinition.js'), text => replace(
        text,
        "    pageId: zod.number().describe('Targets a specific page by ID.'),",
        "    pageId: zod.number().int().describe('Targets a specific page by ID.'),",
    ));
    edit(path.join('tools', 'pages.js'), text => {
        text = replace(text, '        context.selectPage(page);', '        // The gateway records selection per HTTP session; never mutate the shared selected page.');
        return text.replaceAll(
            '        pageId: zod\n            .number()\n            .describe(',
            '        pageId: zod\n            .number()\n            .int()\n            .describe(',
        );
    });
    edit(path.join('tools', 'screenshot.js'), text => {
        text = "import { capturePage, captureElement, checkToolCancellation } from '../PageRuntime.js';\n" + text.replace("import { capturePage, captureElement, checkToolCancellation } from '../PageRuntime.js';\n", '');
        text = text.replaceAll('await page.screenshot({', 'await capturePage(page, {').replaceAll('await element.screenshot({', 'await captureElement(element, {');
        text = replace(text, '            const format = request.params.format;', '            try {\n            const format = request.params.format;');
        text = replace(text, '            }\n        },\n    };\n});', '            }\n            } finally { await element?.dispose().catch(() => {}); }\n        },\n    };\n});');
        return replace(text, '            if (request.params.filePath) {', '            checkToolCancellation();\n            if (request.params.filePath) {');
    });
    edit('McpResponse.js', text => {
        const before = "    return Promise.race([\n        page.title().catch(() => ''),\n        new Promise(resolve => setTimeout(() => resolve(''), 1000)),\n    ]);";
        return replace(text, before, [
            '    let timer;', '    try {', '        return await Promise.race([',
            "            page.title().catch(() => ''),", "            new Promise(resolve => { timer = setTimeout(() => resolve(''), 1000); }),",
            '        ]);', '    } finally { clearTimeout(timer); }',
        ].join('\n'));
    });
    edit('PageCollector.js', text => {
        text = replace(text, '    #listeners = new WeakMap();', '    #listeners = new Map();');
        if (!text.includes('for (const page of this.#listeners.keys())')) text = replace(text, '    dispose() {\n        this.#browser.off(', '    dispose() {\n        for (const page of this.#listeners.keys()) this.cleanupPageDestroyed(page);\n        this.#browser.off(');
        text = replace(text, '    #listeners = new Map();', '    #listeners = new Map();\n    disposed = false;');
        text = replace(text, '    dispose() {\n        for (const page', '    dispose() {\n        this.disposed = true;\n        for (const page');
        text = replace(text, '    addPage(page) {\n        this.#initializePage(page);', '    addPage(page) {\n        if (this.disposed || page.isClosed()) return;\n        this.#initializePage(page);');
        text = replace(text, '    addPage(page) {\n        super.addPage(page);', '    addPage(page) {\n        if (this.disposed || page.isClosed()) return;\n        super.addPage(page);');
        text = replace(text, "        listeners['framenavigated'] = (frame) => {", "        listeners['close'] = () => this.cleanupPageDestroyed(page);\n        listeners['framenavigated'] = (frame) => {");
        return replace(text, '        this.storage.delete(page);', '        this.#listeners.delete(page);\n        this.storage.delete(page);');
    });
    edit('McpPage.js', text => {
        return replace(text, "        this.pptrPage.off('dialog', this.#dialogHandler);", [
            "        this.pptrPage.off('dialog', this.#dialogHandler);",
            '        this.clearDialog();', '        this.textSnapshot = null;',
            '        this.uniqueBackendNodeIdToMcpId.clear();',
            '        for (const handle of this.extraHandles.splice(0)) void handle.dispose().catch(() => {});',
        ].join('\n'));
    });
    const file = path.join(sourceRoot, 'PageRuntime.js');
    updates.set(file, { file, eol: '\n', text: fs.readFileSync(path.join(patchRoot, 'PageRuntime.js'), 'utf8').replace(/\r\n/g, '\n') });
}
