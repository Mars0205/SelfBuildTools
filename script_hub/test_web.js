'use strict';
// Run with: node --test script_hub/test_web.js (no browser, server or packages required).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = require('./web/app.js');
const html = fs.readFileSync(path.join(__dirname, 'web/index.html'), 'utf8');
const fixtures = [
  { id: 'epub', name: 'TXT 转 EPUB', description: '电子书转换', category: '文件转换', tags: ['TXT', 'EPUB'], kind: 'builtin', url: '/txt2epub' },
  { id: 'word', name: 'Word 模板', description: '文档助手', category: '文档工具', tags: ['Office'], kind: 'command', command: 'python word.py', notes: '先备份文件' },
  { id: 'blender', name: 'Blender 脚本', description: '批量渲染', category: '创作工具', tags: ['3D'], kind: 'link', url: 'https://example.com/blender' }
];
const response = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

class Element {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase(); this.doc = doc; this.children = []; this.attributes = {};
    this.listeners = {}; this.dataset = {}; this.value = ''; this.hidden = false; this.disabled = false;
    this.isConnected = true; this.className = ''; this._text = ''; this.open = false;
  }
  set innerHTML(_) { throw new Error('Unsafe HTML insertion attempted'); }
  set textContent(value) { this._text = String(value); this.replaceChildren(); }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  get firstElementChild() { return this.children[0]; }
  appendChild(child) { this.children.push(child); child.isConnected = true; return child; }
  replaceChildren(...children) {
    const disconnect = node => { node.isConnected = false; node.children.forEach(disconnect); };
    this.children.forEach(disconnect); this.children = [];
    children.forEach(child => this.appendChild(child));
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name]; }
  addEventListener(name, handler) { (this.listeners[name] ||= []).push(handler); }
  async fire(name, properties = {}) {
    const event = { target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...properties };
    for (const handler of this.listeners[name] || []) await handler(event);
    return event;
  }
  focus() { this.doc.activeElement = this; }
  showModal() { this.open = true; }
  close() { this.open = false; for (const handler of this.listeners.close || []) handler({ target: this }); }
  reportValidity() { return true; }
  reset() { this.doc.getElementById('tool-kind').value = 'link'; }
}

function setup(options = {}) {
  const doc = { elements: {}, activeElement: null, documentElement: { dataset: options.staticMarkup ? { mode: 'static' } : {} },
    getElementById(id) { if (!this.elements[id]) throw new Error('Missing DOM id: ' + id); return this.elements[id]; },
    createElement(tag) { return new Element(tag, this); } };
  for (const match of html.matchAll(/<([a-z][a-z0-9]*)\b[^>]*\bid="([^"]+)"[^>]*>/g)) {
    doc.elements[match[2]] = new Element(match[1], doc);
  }
  doc.elements['tool-kind'].value = 'link';
  const calls = []; const copied = []; const confirmations = [];
  let tools = structuredClone(options.tools || fixtures);
  const storage = options.storage || { getItem: () => '[]', setItem() {} };
  const win = { document: doc, localStorage: storage, SELFBUILD_SITE: options.site, location: { href: 'https://example.github.io/selfbuild_tools/' }, navigator: { clipboard: { writeText: async text => copied.push(text) } },
    confirm: message => { confirmations.push(message); return options.confirm !== false; },
    fetch: async (url, config) => {
      calls.push({ url, ...config });
      if (options.fetch) return options.fetch(url, config, calls);
      if (config.method === 'GET') return response(options.site || options.staticMarkup ? { tools } : { tools, workspace: '/local/workspace' });
      if (config.method === 'POST') {
        const tool = { id: 'new-tool', ...JSON.parse(config.body) }; tools.push(tool); return response({ tool }, 201);
      }
      if (config.method === 'DELETE') { tools = tools.filter(tool => tool.id !== decodeURIComponent(url.split('/').pop())); return response({ ok: true }); }
      throw new Error('Unexpected request');
    } };
  if (options.storageGetterThrows) Object.defineProperty(win, 'localStorage', { get() { throw new Error('denied'); } });
  const controller = app.bootstrap(win);
  return { ...controller, doc, win, calls, copied, confirmations, $: id => doc.getElementById(id) };
}
function descendants(node) { return node.children.flatMap(child => [child, ...descendants(child)]); }
function classNode(root, className) { return descendants(root).find(node => node.className.split(' ').includes(className)); }

test('URL allowlist rejects executable schemes, network paths, backslashes and controls', () => {
  for (const value of ['https://example.com/a?q=1', 'http://localhost:8000/', '/txt2epub', '/', '/中文']) assert.equal(app.isSafeUrl(value), true, value);
  for (const value of ['javascript:alert(1)', 'data:text/html,evil', '//evil.test', '/\\evil', 'https:\\evil.test', 'https:///\\evil', '/a\nb', '/a\tb', '/a\x00b', '/a\x7fb', '/a\x85b', 'relative/path', ' https://example.com', '/space here', 'https://example.com/a b', 'https://user:pass@example.com', 'https://user@example.com', 'https://', '', null]) assert.equal(app.isSafeUrl(value), false, String(value));
});

test('payload validates types, preserves text, deduplicates tags, omits irrelevant fields', () => {
  const data = app.buildPayload({ name: '<img onerror=x>', kind: 'link', url: '/hello', tags: ' one, two，one ', command: 'ignored' });
  assert.equal(data.name, '<img onerror=x>'); assert.deepEqual(data.tags, ['one', 'two']); assert.equal(data.category, '未分类'); assert.equal('command' in data, false);
  assert.deepEqual(app.buildPayload({ name: 'x', kind: 'command', command: ' echo hi ', url: 'javascript:x' }).command, 'echo hi');
  for (const data of [{ name: '', kind: 'link', url: '/x' }, { name: 'x', kind: 'builtin' }, { name: 'x', kind: 'command', command: '  ' }, { name: 'x', kind: 'link', url: '/x\n' }, { name: 'x', kind: 'link', url: '//evil' }]) assert.throws(() => app.buildPayload(data));
});

test('payload enforces backend field and tag limits', () => {
  const base = { name: 'x', kind: 'command', command: 'echo hi' };
  for (const [field, size] of Object.entries({ name: 81, description: 501, category: 31, command: 4001, notes: 4001 })) {
    assert.throws(() => app.buildPayload({ ...base, [field]: 'a'.repeat(size) }), /最多允许/);
  }
  assert.throws(() => app.buildPayload({ ...base, tags: 'a'.repeat(25) }), /标签/);
  assert.throws(() => app.buildPayload({ ...base, tags: 'a,b,c,d,e,f,g,h,i' }), /标签/);
  assert.throws(() => app.buildPayload({ ...base, kind: 'link', url: '/' + 'a'.repeat(2048) }), /最多允许/);
});

test('favorites survive malformed or inaccessible local storage', () => {
  for (const storage of [null, { getItem() { throw new Error(); } }, { getItem: () => '{broken' }, { getItem: () => '{}' }]) assert.equal(app.createState(storage).favorites.size, 0);
  assert.deepEqual([...app.readFavorites({ getItem: () => '["word",42,"word"]' })], ['word']);
});

test('search includes name, description and tags; combines category and favorites', () => {
  const state = app.createState(null); state.tools = app.normalizeTools(fixtures);
  for (const [query, id] of [['txt', 'epub'], [' 文档助手 ', 'word'], ['office', 'word'], ['3d', 'blender']]) { state.query = query; assert.deepEqual(app.visibleTools(state).map(tool => tool.id), [id]); }
  state.query = ''; state.category = '文档工具'; state.onlyFavorites = true;
  assert.equal(app.visibleTools(state).length, 0); state.favorites.add('word'); assert.equal(app.visibleTools(state).length, 1);
  assert.throws(() => app.normalizeTools({})); assert.throws(() => app.normalizeTools([fixtures[0], fixtures[0]]));
});

test('initial load renders cards, root API URL, counts and safe link attributes', async () => {
  const ui = setup(); await ui.ready;
  assert.equal(ui.calls[0].url, '/api/tools'); assert.equal(ui.state.loading, false);
  assert.equal(ui.$('total-count').textContent, '3'); assert.match(ui.$('result-count').textContent, /3.*3/);
  assert.equal(ui.$('tools-region').getAttribute('aria-busy'), 'false');
  const cards = ui.$('tool-grid').children; assert.equal(cards.length, 3);
  assert.equal(classNode(cards[0], 'delete-button'), undefined);
  const link = classNode(cards[2], 'tool-open'); assert.equal(link.href, 'https://example.com/blender');
  assert.equal(link.target, '_blank'); assert.equal(link.rel, 'noopener noreferrer');
  assert.equal(classNode(cards[0], 'tool-open').href, '/txt2epub');
});

test('API-provided hostile text never becomes markup and unsafe links are disabled', async () => {
  const tool = { ...fixtures[2], name: '<img src=x onerror=alert(1)>', description: '<script>bad()</script>', tags: ['<svg>'], url: 'javascript:bad()' };
  const ui = setup({ fetch: async () => response({ tools: [tool], workspace: '<script>x</script>' }) }); await ui.ready;
  assert.match(ui.$('tool-grid').textContent, /<img src=x/); assert.match(ui.$('tool-grid').textContent, /<script>/);
  const open = classNode(ui.$('tool-grid'), 'tool-open'); assert.equal(open.tagName, 'BUTTON'); assert.equal(open.disabled, true); assert.equal(open.href, undefined);
});

test('filters, empty state, clear and in-memory favorites work when storage writes fail', async () => {
  const ui = setup({ storage: { getItem: () => '[]', setItem() { throw new Error('quota'); } } }); await ui.ready;
  await classNode(ui.$('tool-grid').children[1], 'favorite-button').fire('click');
  assert.equal(ui.state.favorites.has('word'), true);
  await ui.$('favorites-button').fire('click'); assert.equal(ui.$('tool-grid').children.length, 1);
  assert.equal(ui.$('favorites-button').getAttribute('aria-pressed'), 'true');
  ui.$('search-input').value = 'missing'; await ui.$('search-input').fire('input');
  assert.equal(ui.$('empty-state').hidden, false); assert.match(ui.$('result-count').textContent, /0.*3/);
  await ui.$('clear-filters').fire('click'); assert.equal(ui.$('tool-grid').children.length, 3); assert.equal(ui.doc.activeElement, ui.$('search-input'));
  ui.$('category-filter').value = '文件转换'; await ui.$('category-filter').fire('change'); assert.equal(ui.$('tool-grid').children.length, 1);
  const blocked = setup({ storageGetterThrows: true }); await blocked.ready; assert.equal(blocked.$('tool-grid').children.length, 3);
});

test('load errors expose retry and retry clears errors', async () => {
  let attempts = 0;
  const ui = setup({ fetch: async () => { if (++attempts === 1) throw new Error('offline'); return response({ tools: fixtures, workspace: '/work' }); } });
  await ui.ready; assert.equal(ui.$('error-panel').hidden, false); assert.match(ui.$('status').textContent, /offline/); assert.equal(ui.$('retry-button').disabled, false);
  await ui.$('retry-button').fire('click'); assert.equal(ui.$('error-panel').hidden, true); assert.equal(ui.state.tools.length, 3);
});

test('concurrent loads and mutations during loading are rejected', async () => {
  const pending = deferred(); const ui = setup({ fetch: () => pending.promise });
  assert.equal(ui.state.loading, true); assert.equal(ui.$('add-button').disabled, true);
  assert.equal(await ui.loadTools(), false); assert.equal(await ui.saveTool({ name: 'x', kind: 'command', command: 'x' }), false);
  assert.equal(await ui.deleteTool(fixtures[1]), false); assert.equal(ui.calls.length, 1);
  pending.resolve(response({ tools: fixtures, workspace: '/work' })); await ui.ready; assert.equal(ui.state.loading, false);
});

test('add dialog initial focus, conditional fields, cancel and focus restoration', async () => {
  const ui = setup(); await ui.ready;
  ui.$('add-button').focus(); await ui.$('add-button').fire('click'); assert.equal(ui.$('add-dialog').open, true); assert.equal(ui.doc.activeElement, ui.$('tool-name'));
  ui.$('tool-kind').value = 'command'; await ui.$('tool-kind').fire('change'); assert.equal(ui.$('url-field').hidden, true); assert.equal(ui.$('tool-url').disabled, true); assert.equal(ui.$('tool-command').required, true);
  const cancel = await ui.$('add-dialog').fire('cancel'); assert.equal(cancel.defaultPrevented, false); ui.$('add-dialog').close(); assert.equal(ui.doc.activeElement, ui.$('add-button'));
});

test('save sends JSON, handles API errors, guards duplicates, and refreshes on success', async () => {
  const ui = setup(); await ui.ready; await ui.$('add-button').fire('click');
  assert.equal(await ui.saveTool({ name: '新工具', kind: 'link', url: 'javascript:bad' }), false); assert.equal(ui.calls.length, 1);
  const saved = await ui.saveTool({ name: '新工具', description: '<b>text</b>', kind: 'command', command: 'echo hello', notes: '终端运行', tags: 'a,b' });
  assert.equal(saved, true); assert.equal(ui.$('add-dialog').open, false); assert.equal(ui.state.tools.length, 4);
  const post = ui.calls.find(call => call.method === 'POST'); assert.equal(post.headers['Content-Type'], 'application/json'); assert.equal(JSON.parse(post.body).command, 'echo hello');
  assert.equal(ui.calls.at(-1).method, 'GET');
  const pending = deferred(); ui.win.fetch = async () => pending.promise;
  const saving = ui.saveTool({ name: 'x', kind: 'command', command: 'echo x' });
  assert.equal(ui.state.saving, true); assert.equal(await ui.saveTool({ name: 'x', kind: 'command', command: 'echo x' }), false);
  assert.equal((await ui.$('add-dialog').fire('cancel')).defaultPrevented, true);
  pending.resolve(response({ error: '<script>保存失败</script>' }, 400)); assert.equal(await saving, false);
  assert.equal(ui.state.saving, false); assert.match(ui.$('form-status').textContent, /<script>保存失败/); assert.equal(ui.$('save-button').disabled, false);
});

test('delete requires confirmation, never deletes builtin, sends JSON header and guards duplicates', async () => {
  const ui = setup(); await ui.ready;
  assert.equal(await ui.deleteTool(fixtures[0]), false); assert.equal(ui.confirmations.length, 0);
  ui.win.confirm = () => false; assert.equal(await ui.deleteTool(fixtures[1]), false); assert.equal(ui.calls.length, 1);
  ui.win.confirm = () => true; assert.equal(await ui.deleteTool(fixtures[1]), true);
  const deletion = ui.calls.find(call => call.method === 'DELETE'); assert.equal(deletion.url, '/api/tools/word'); assert.equal(deletion.headers['Content-Type'], 'application/json'); assert.equal(deletion.body, undefined);
  assert.equal(ui.state.tools.some(tool => tool.id === 'word'), false);
  const pending = deferred(); ui.win.fetch = async () => pending.promise;
  const deleting = ui.deleteTool(fixtures[2]); assert.equal(ui.state.deleting, 'blender'); assert.equal(await ui.deleteTool(fixtures[2]), false);
  pending.resolve(response({ error: '无法删除' }, 500)); assert.equal(await deleting, false); assert.equal(ui.state.deleting, null); assert.match(ui.$('status').textContent, /删除失败/);
});

test('command modal only copies text, explains terminal execution, restores focus and reports clipboard failure', async () => {
  const ui = setup(); await ui.ready;
  const open = classNode(ui.$('tool-grid').children[1], 'tool-open'); open.focus(); await open.fire('click');
  assert.equal(ui.$('command-dialog').open, true); assert.equal(ui.doc.activeElement, ui.$('copy-command'));
  assert.equal(ui.$('command-content').textContent, 'python word.py'); assert.equal(ui.$('command-notes').textContent, '先备份文件');
  await ui.$('copy-command').fire('click'); assert.deepEqual(ui.copied, ['python word.py']); assert.match(ui.$('copy-status').textContent, /网页未执行/);
  await ui.$('command-close').fire('click'); assert.equal(ui.doc.activeElement, open);
  ui.openCommand(fixtures[1]); ui.win.navigator.clipboard.writeText = async () => { throw new Error('denied'); };
  await ui.$('copy-command').fire('click'); assert.match(ui.$('copy-status').textContent, /手动选中/); assert.equal(ui.doc.activeElement, ui.$('command-content'));
  assert.equal(ui.calls.length, 1, 'Viewing/copying commands makes no execution requests');
});

function memoryStorage() {
  const values = new Map();
  return { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)) };
}
const staticSite = { mode: 'static', basePath: '/selfbuild_tools/', registryUrl: 'tools.json' };
const staticFixtures = [
  { id: 'txt2epub', name: 'TXT 转 EPUB', kind: 'builtin', url: '/tools/txt2epub/' },
  { id: 'site-link', name: '站内链接', kind: 'link', url: '/help/' },
  { id: 'site-command', name: '配置命令', kind: 'command', command: 'echo config' },
  { id: 'external', name: '外部链接', kind: 'link', url: 'https://example.com/path' }
];

test('static registry GET is relative to homepage, merges configured tools without workspace and prefixes local anchors', async () => {
  const ui = setup({ site: staticSite, tools: staticFixtures, storage: memoryStorage() }); await ui.ready;
  assert.deepEqual(ui.calls.map(call => [call.method, call.url]), [['GET', 'tools.json']]);
  assert.equal(new URL(ui.calls[0].url, ui.win.location.href).pathname, '/selfbuild_tools/tools.json');
  assert.equal(ui.state.tools.length, 4); assert.equal(ui.state.error, '');
  assert.match(ui.$('workspace').textContent, /GitHub Pages.*仅保存在当前浏览器/);
  assert.match(ui.$('storage-description').textContent, /不会写入仓库或服务器/);
  assert.match(ui.$('storage-description').textContent, /本地 API 模式/);
  const cards = ui.$('tool-grid').children;
  assert.equal(classNode(cards[0], 'tool-open').href, '/selfbuild_tools/tools/txt2epub/');
  assert.equal(classNode(cards[1], 'tool-open').href, '/selfbuild_tools/help/');
  assert.equal(classNode(cards[3], 'tool-open').href, 'https://example.com/path');
  assert.equal(classNode(cards[0], 'delete-button'), undefined);
  assert.equal(await ui.deleteTool(ui.state.tools[0]), false);
  assert.equal(ui.confirmations.length, 0);
});

test('static initial defaults come only from actual registry, and registryUrl is configurable', async () => {
  const configured = JSON.parse(fs.readFileSync(path.join(__dirname, 'tools.json'), 'utf8'));
  const ui = setup({ site: { ...staticSite, registryUrl: './data/custom-tools.json' }, tools: configured.tools, storage: memoryStorage() }); await ui.ready;
  assert.deepEqual(ui.state.tools, app.normalizeTools(configured.tools));
  assert.equal(ui.calls[0].url, './data/custom-tools.json');
  for (const [index, tool] of configured.tools.entries()) {
    if (tool.kind === 'builtin') assert.equal(classNode(ui.$('tool-grid').children[index], 'tool-open').href, staticSite.basePath + tool.url.slice(1));
  }
});

test('static additions persist independently of favorites across refresh/reload and deletion', async () => {
  const storage = memoryStorage();
  const options = { site: staticSite, tools: staticFixtures, storage };
  const ui = setup(options); await ui.ready;
  await classNode(ui.$('tool-grid').children[0], 'favorite-button').fire('click');
  await ui.$('add-button').fire('click');
  assert.equal(await ui.saveTool({ name: '<img onerror=x>', kind: 'link', url: '/custom/', tags: 'a,a,b' }), true);
  assert.match(ui.$('status').textContent, /仅保存在当前浏览器.*未写入仓库/);
  assert.equal(ui.$('add-dialog').open, false);
  const added = ui.state.tools.at(-1);
  assert.equal(added.name, '<img onerror=x>'); assert.deepEqual(added.tags, ['a', 'b']);
  assert.equal(classNode(ui.$('tool-grid').children.at(-1), 'tool-open').href, '/selfbuild_tools/custom/');
  assert.equal(ui.calls.length, 1, 'Static mutations never POST or DELETE');
  assert.equal(storage.values.size, 2, 'Favorites and static modifications use separate keys');
  const reloaded = setup(options); await reloaded.ready;
  assert.equal(reloaded.state.favorites.has('txt2epub'), true);
  assert.equal(reloaded.state.tools.at(-1).id, added.id);
  assert.equal(await reloaded.saveTool({ name: '浏览器命令', kind: 'command', command: 'echo local' }), true);
  reloaded.openCommand(reloaded.state.tools.at(-1));
  await reloaded.$('copy-command').fire('click'); assert.deepEqual(reloaded.copied, ['echo local']);
  assert.equal(await reloaded.deleteTool(added), true);
  assert.equal(await reloaded.loadTools(), true);
  assert.equal(reloaded.state.tools.some(tool => tool.id === added.id), false);
  const final = setup(options); await final.ready;
  assert.equal(final.state.tools.some(tool => tool.id === added.id), false);
  assert.equal(final.state.tools.at(-1).command, 'echo local');
  assert.ok(reloaded.calls.every(call => call.method === 'GET'));
  assert.match(reloaded.confirmations[0], /仅保存在当前浏览器.*不修改仓库/);
});

test('static deletion of registry link/command stores hidden IDs, never hides builtin, and isolates sites', async () => {
  const storage = memoryStorage();
  const options = { site: staticSite, tools: staticFixtures, storage };
  const ui = setup(options); await ui.ready;
  assert.equal(await ui.deleteTool(ui.state.tools[1]), true);
  assert.equal(await ui.deleteTool(ui.state.tools.find(tool => tool.id === 'site-command')), true);
  const [key, raw] = [...storage.values].find(([key]) => key.includes('static-settings'));
  const saved = JSON.parse(raw);
  assert.deepEqual(saved.tools, []); assert.deepEqual(saved.hiddenIds, ['site-link', 'site-command']);
  saved.hiddenIds.push('txt2epub'); storage.setItem(key, JSON.stringify(saved));
  const reloaded = setup(options); await reloaded.ready;
  assert.deepEqual(reloaded.state.tools.map(tool => tool.id), ['txt2epub', 'external']);
  const otherSite = setup({ ...options, site: { ...staticSite, basePath: '/other/' } }); await otherSite.ready;
  assert.equal(otherSite.state.tools.length, 4);
  assert.equal(classNode(otherSite.$('tool-grid').children[0], 'tool-open').href, '/other/tools/txt2epub/');
});

test('static storage write failures leave additions and deletions uncommitted and report explicit failure', async () => {
  const storage = { getItem: () => null, setItem() { throw new Error('quota'); } };
  const ui = setup({ site: staticSite, tools: staticFixtures, storage }); await ui.ready;
  await ui.$('add-button').fire('click');
  assert.equal(await ui.saveTool({ name: '失败工具', kind: 'link', url: '/new/' }), false);
  assert.equal(ui.state.tools.length, 4); assert.equal(ui.$('add-dialog').open, true);
  assert.match(ui.$('form-status').textContent, /保存失败.*无法写入浏览器本地存储.*未保存/);
  assert.equal(ui.$('form-status').dataset.error, 'true'); assert.equal(ui.$('save-button').disabled, false);
  assert.equal(await ui.deleteTool(ui.state.tools[1]), false);
  assert.equal(ui.state.tools.length, 4); assert.match(ui.$('status').textContent, /删除失败.*未保存/);
  assert.equal(ui.calls.length, 1);
  await classNode(ui.$('tool-grid').children[0], 'favorite-button').fire('click');
  assert.equal(ui.state.favorites.has('txt2epub'), true);
  assert.match(ui.$('status').textContent, /收藏更改仅本次页面有效，未持久保存/);
});

test('static inaccessible or malformed storage still loads registry but never claims settings persisted', async () => {
  for (const options of [
    { storageGetterThrows: true },
    { storage: { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } } },
    { storage: { getItem: () => '{bad', setItem() { assert.fail('Corrupt settings must not be overwritten'); } } }
  ]) {
    const ui = setup({ site: staticSite, tools: staticFixtures, ...options }); await ui.ready;
    assert.equal(ui.state.tools.length, 4); assert.match(ui.$('status').textContent, /存储无法读取或数据损坏/);
    assert.equal(await ui.saveTool({ name: 'x', kind: 'command', command: 'echo x' }), false);
    assert.match(ui.$('form-status').textContent, /保存失败.*无法保存更改/);
    assert.equal(await ui.deleteTool(ui.state.tools[1]), false);
    assert.equal(ui.state.tools.length, 4);
  }
});

test('static mode keeps URL safety/length validation and supports root hosting, prefixed paths and markup fallback', async () => {
  const ui = setup({ site: staticSite, tools: staticFixtures, storage: memoryStorage() }); await ui.ready;
  for (const url of ['javascript:bad()', '//evil.test', '/space here', '/' + 'a'.repeat(2048)]) {
    assert.equal(await ui.saveTool({ name: 'x', kind: 'link', url }), false);
  }
  assert.equal(ui.state.tools.length, 4);
  assert.equal(await ui.saveTool({ name: '已有前缀', kind: 'link', url: '/selfbuild_tools/already/' }), true);
  assert.equal(classNode(ui.$('tool-grid').children.at(-1), 'tool-open').href, '/selfbuild_tools/already/');
  assert.equal(await ui.saveTool({ name: '路径规范化', kind: 'link', url: '/../../help/?q=1#section' }), true);
  assert.equal(classNode(ui.$('tool-grid').children.at(-1), 'tool-open').href, '/selfbuild_tools/help/?q=1#section');
  const root = setup({ staticMarkup: true, tools: [staticFixtures[0]], storage: memoryStorage() }); await root.ready;
  assert.equal(root.calls[0].url, 'tools.json');
  assert.equal(classNode(root.$('tool-grid'), 'tool-open').href, '/tools/txt2epub/');
  assert.match(root.$('mode-label').textContent, /静态模式/);
});

test('HTML uses relative resources and provides accessible live and modal semantics', () => {
  assert.match(html, /href="\.\/style\.css"/); assert.match(html, /src="\.\/app\.js"/);
  assert.match(html, /class="brand" href="\.\/"/);
  assert.match(html, /<html lang="zh-CN">/); assert.doesNotMatch(html, /site-config\.js|data-mode="static"/);
  assert.match(html, /aria-live="polite"/); assert.match(html, /<dialog[^>]+aria-labelledby=/);
  assert.match(html, /仅复制命令，请在终端运行/);
  const source = fs.readFileSync(path.join(__dirname, 'web/app.js'), 'utf8');
  assert.doesNotMatch(source, /\.innerHTML\s*=/); assert.doesNotMatch(source, /\beval\s*\(|new Function\s*\(/);
});
