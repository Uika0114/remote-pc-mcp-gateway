import fs from 'node:fs';
import path from 'node:path';

export function applyResourcePatches({ updates, readSource, replaceOnce, patchRoot, sourceRoot }) {
    const edit = (name, transform) => {
        const original = readSource(name);
        const source = updates.get(original.file) ?? original;
        updates.set(source.file, { ...source, text: transform(source.text) });
    };
    const replace = (s, a, b) => replaceOnce(s, a, b, 'resource health: ' + a.slice(0, 50));
    edit('third_party/index.js', text => {
        if (text.includes('// MCP lazy source-map backport')) return text;
        const start = text.indexOf('class SourceMapManager extends ObjectWrapper {');
        const end = text.indexOf('async function loadSourceMap(', start);
        if (start < 0 || end < 0) throw new Error('SourceMapManager anchor missing');
        let part = text.slice(start, end);
        part = replace(part, '        return clientData.sourceMapPromise;', `        // MCP lazy source-map backport: load only maps requested for symbolication.
        return clientData.sourceMapPromise ??= clientData.load?.() ?? Promise.resolve(undefined);`);
        part = replace(part, 'sourceMapPromise: Promise.resolve(undefined),', 'sourceMapPromise: null,');
        part = replace(part, 'clientData.sourceMapPromise =\n                        loadSourceMap(', 'clientData.load = () =>\n                        loadSourceMap(');
        return text.slice(0, start) + part + text.slice(end);
    });
    edit('devtools/DevToolsConnectionAdapter.js', text => {
        text = replace(text, '    #connection;', `    #connection;
    #rootSession;
    #attached = session => this.#startForwardingCdpEvents(session);
    #detached = session => this.#stopForwardingCdpEvents(session);`);
        text = replace(text, "        session.on(CDPSessionEvent.SessionAttached, this.#startForwardingCdpEvents.bind(this));\n        session.on(CDPSessionEvent.SessionDetached, this.#stopForwardingCdpEvents.bind(this));", `        this.#rootSession = session;
        session.on(CDPSessionEvent.SessionAttached, this.#attached);
        session.on(CDPSessionEvent.SessionDetached, this.#detached);`);
        text = replace(text, '    send(method, params, sessionId) {', `    dispose() {
        this.#rootSession.off(CDPSessionEvent.SessionAttached, this.#attached);
        this.#rootSession.off(CDPSessionEvent.SessionDetached, this.#detached);
        for (const { session, handler } of this.#sessionEventHandlers.values()) session.off('*', handler);
        this.#sessionEventHandlers.clear();
        this.#observers.clear();
    }
    send(method, params, sessionId) {`);
        text = replace(text, '        const handler = this.#handleEvent.bind(this, session.id());', `        this.#stopForwardingCdpEvents(session);
        const handler = this.#handleEvent.bind(this, session.id());`);
        text = replace(text, 'this.#sessionEventHandlers.set(session.id(), handler);', 'this.#sessionEventHandlers.set(session.id(), { session, handler });');
        text = replace(text, 'const handler = this.#sessionEventHandlers.get(session.id());', 'const handler = this.#sessionEventHandlers.get(session.id())?.handler;');
        return replace(text, "            session.off('*', handler);", "            session.off('*', handler);\n            this.#sessionEventHandlers.delete(session.id());");
    });
    edit('devtools/DevtoolsUtils.js', text => {
        text = replace(text, '    #universes = new WeakMap();', '    #universes = new Map();\n    #disposed = false;');
        text = replace(text, 'targetUniverse => this.#universes.set(page, targetUniverse)', `targetUniverse => {
                    if (this.#disposed || page.isClosed()) this.#release(targetUniverse);
                    else this.#universes.set(page, targetUniverse);
                }`);
        text = replace(text, "    dispose() {\n        this.#browser.off('targetcreated'", "    dispose() {\n        this.#disposed = true;\n        for (const item of this.#universes.values()) this.#release(item);\n        this.#universes.clear();\n        this.#browser.off('targetcreated'");
        text = replace(text, '    #onTargetCreated = async (target) => {', `    #release(item) {
        try { item.target?.dispose('MCP page/context disposed'); } catch {}
        item.connection?.dispose();
        void item.session?.detach().catch(() => {});
    }
    #onTargetCreated = async (target) => {`);
        text = replace(text, 'if (!page || this.#universes.has(page)) {', 'if (this.#disposed || !page || page.isClosed() || this.#universes.has(page)) {');
        text = replace(text, '            this.#universes.set(page, await this.#createUniverseFor(page));', `            const item = await this.#createUniverseFor(page);
            if (this.#disposed || page.isClosed()) this.#release(item);
            else this.#universes.set(page, item);`);
        text = replace(text, '            this.#universes.delete(page);', '            this.#release(this.#universes.get(page));\n            this.#universes.delete(page);');
        return replace(text, '    return { target, universe, session };', '    return { target, universe, session, connection };');
    });
    edit('index.js', text => {
        text = replace(text, "import { ToolLockManager } from './ToolLockManager.js';", "import { ToolLockManager } from './ToolLockManager.js';\nimport { runtimeHealth } from './RuntimeHealth.js';");
        return replace(text, 'async () => toolLockManager.snapshot());', 'async () => ({ ...toolLockManager.snapshot(), health: runtimeHealth() }));');
    });
    edit('ToolHandler.js', text => {
        text = replace(text, "import { toolExecution, checkToolCancellation } from './PageRuntime.js';", "import { toolExecution, checkToolCancellation, capturePage } from './PageRuntime.js';\nimport { operationHealth, confirmScreenshotHealth } from './RuntimeHealth.js';");
        return replace(text, '        return toolExecution.run(options, () => this.handleScoped(params, options));', `        const started = Date.now();
        const scope = { ...options, timings: {}, startedAt: started };
        let result;
        try {
            result = await toolExecution.run(scope, () => this.handleScoped(params, scope));
            return result;
        } finally {
            if (this.tool.name !== 'list_pages') {
                operationHealth.record(this.tool.name, params.pageId, Date.now() - started, Boolean(result && !result.isError), scope.timings);
                if (this.tool.name === 'take_screenshot') void confirmScreenshotHealth(this.getContext, this.toolLockManager, capturePage).catch(() => {});
            }
        }`);
    });
    const file = path.join(sourceRoot, 'RuntimeHealth.js');
    updates.set(file, { file, eol: '\n', text: fs.readFileSync(path.join(patchRoot, 'RuntimeHealth.js'), 'utf8') });
}
