// Appended to tools/pages.js by apply-chrome-devtools-mcp-patches.mjs.
export const movePagesToNewWindow = defineTool({
    name: 'move_pages_to_new_window',
    description: 'Move existing pages (tabs) into one new browser window without reloading them; page IDs stay the same. ' +
        'Requires the Remote PC Tab Mover extension (windows/chrome-mcp/chrome-tab-mover-extension) loaded in this Chrome.',
    annotations: {
        category: ToolCategory.NAVIGATION,
        readOnlyHint: false,
    },
    schema: {
        pageIds: zod
            .array(zod.number().int())
            .min(1)
            .max(20)
            .describe('IDs of the pages to move, in the tab order wanted in the new window. Call list_pages to get page IDs.'),
        focused: zod
            .boolean()
            .optional()
            .describe('Whether the new window takes focus. Default true.'),
        maximized: zod
            .boolean()
            .optional()
            .describe('Whether to maximize the new window. Default false.'),
    },
    blockedByDialog: false,
    verifyFilesSchema: [],
    handler: async (request, response, context) => {
        const pageIds = request.params.pageIds;
        if (new Set(pageIds).size !== pageIds.length) {
            throw new Error('pageIds must not repeat.');
        }
        const pages = pageIds.map(pageId => context.getPageById(pageId));
        const result = await moveTargetsToNewWindow(pages[0].pptrPage.browser(), pages.map(page => page.pptrPage.target()._targetId), {
            focused: request.params.focused !== false,
            maximized: request.params.maximized === true,
        });
        response.appendResponseLine('Moved pages ' + pageIds.join(', ') + ' to new window ' + result.windowId + ' (' + result.tabs.length + ' tabs).');
    },
});
