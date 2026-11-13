function getToolLockScope(tool, params) {
    if (tool.name === 'list_pages') return { type: 'none' };
    const keys = [];
    if (['take_screenshot', 'new_page', 'close_page', 'select_page', 'resize_page', 'move_pages_to_new_window'].includes(tool.name)) keys.push('browser:visual');
    if (typeof params.pageId === 'number') keys.push('page:' + params.pageId);
    if (Array.isArray(params.pageIds)) for (const pageId of new Set(params.pageIds)) if (typeof pageId === 'number') keys.push('page:' + pageId);
    if (tool.name === 'resize_page') keys.push('browser:window-resize');
    if (/^(performance_|.*heapsnapshot|screencast_)/.test(tool.name) || tool.name === 'lighthouse_audit') keys.push('browser:profiling');
    if (/^(install|uninstall|reload|trigger|list)_extension/.test(tool.name)) keys.push('browser:extensions');
    if (!keys.length) keys.push('browser:other');
    return { keys };
}
