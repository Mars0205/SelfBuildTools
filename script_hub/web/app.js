'use strict';

(function () {
  const FAVORITES_KEY = 'script-toolbox:favorites:v1';
  const STATIC_SETTINGS_KEY = 'script-toolbox:static-settings:v1:';
  const STATIC_WORKSPACE = 'GitHub Pages · 设置仅保存在当前浏览器';
  const asText = value => typeof value === 'string' ? value : '';

  // Keep navigation restricted even when an API response contains an unsafe URL.
  function isSafeUrl(value) {
    if (typeof value !== 'string' || !value || value !== value.trim()) return false;
    if (/[\\\s\u0000-\u001f\u007f-\u009f]/.test(value)) return false;
    if (value.startsWith('/')) return !value.startsWith('//');
    if (!/^https?:\/\//i.test(value)) return false;
    try {
      const url = new URL(value);
      return (url.protocol === 'http:' || url.protocol === 'https:') && !!url.hostname && !url.username && !url.password;
    } catch (_) { return false; }
  }

  function readFavorites(storage) {
    try {
      const saved = JSON.parse(storage.getItem(FAVORITES_KEY) || '[]');
      return new Set(Array.isArray(saved) ? saved.filter(id => typeof id === 'string') : []);
    } catch (_) { return new Set(); }
  }

  function createState(storage) {
    return { tools: [], workspace: '', query: '', category: '', onlyFavorites: false,
      favorites: readFavorites(storage), loading: false, saving: false, deleting: null, error: '' };
  }

  function visibleTools(state) {
    const query = state.query.trim().toLocaleLowerCase();
    return state.tools.filter(tool =>
      (!state.category || tool.category === state.category) &&
      (!state.onlyFavorites || state.favorites.has(tool.id)) &&
      (!query || [tool.name, tool.description, ...tool.tags].join(' ').toLocaleLowerCase().includes(query)));
  }

  function buildPayload(data) {
    const kind = asText(data.kind);
    const name = asText(data.name).trim();
    if (!name) throw new Error('请填写工具名称。');
    if (kind !== 'link' && kind !== 'command') throw new Error('请选择链接或命令类型。');
    const payload = { name, description: asText(data.description).trim(),
      category: asText(data.category).trim() || '未分类',
      tags: [...new Set(asText(data.tags).split(/[,，]/).map(tag => tag.trim()).filter(Boolean))],
      kind, notes: asText(data.notes).trim() };
    if (kind === 'link') {
      const rawUrl = asText(data.url);
      if (/[\\\u0000-\u001f\u007f-\u009f]/.test(rawUrl)) throw new Error('地址不能含有反斜杠或控制字符。');
      payload.url = rawUrl;
      if (!isSafeUrl(payload.url)) throw new Error('请输入 HTTP(S) 地址或以单个 / 开头的同站路径。');
    } else {
      payload.command = asText(data.command).trim();
      if (!payload.command) throw new Error('请填写需要复制的命令。');
    }
    const limits = { name: 80, description: 500, category: 30, url: 2048, command: 4000, notes: 4000 };
    const labels = { name: '工具名称', description: '工具描述', category: '分类', url: '工具地址', command: '命令', notes: '使用说明' };
    for (const [field, limit] of Object.entries(limits)) {
      if (payload[field] && [...payload[field]].length > limit) throw new Error(labels[field] + '最多允许 ' + limit + ' 个字符。');
    }
    if (payload.tags.length > 8 || payload.tags.some(tag => [...tag].length > 24)) {
      throw new Error('标签最多 8 个，每个最多 24 个字符。');
    }
    return payload;
  }

  function normalizeTools(tools) {
    if (!Array.isArray(tools)) throw new Error('服务器返回的工具列表格式不正确。');
    const ids = new Set();
    return tools.map(tool => {
      if (!tool || typeof tool.id !== 'string' || !tool.id || ids.has(tool.id) ||
          typeof tool.name !== 'string' || !['builtin', 'link', 'command'].includes(tool.kind)) {
        throw new Error('服务器返回的工具数据格式不正确。');
      }
      ids.add(tool.id);
      return { id: tool.id, name: tool.name, description: asText(tool.description),
        category: asText(tool.category) || '未分类',
        tags: Array.isArray(tool.tags) ? tool.tags.filter(tag => typeof tag === 'string') : [],
        kind: tool.kind, url: asText(tool.url), command: asText(tool.command), notes: asText(tool.notes) };
    });
  }

  function bootstrap(win) {
    const doc = win.document;
    const $ = id => doc.getElementById(id);
    let storage;
    try { storage = win.localStorage; } catch (_) { storage = null; }
    const state = createState(storage);
    const site = win.SELFBUILD_SITE || {};
    const staticMode = site.mode === 'static' || !!(doc.documentElement && doc.documentElement.dataset.mode === 'static');
    const basePath = '/' + asText(site.basePath).split('/').filter(Boolean).join('/') + '/';
    const siteBase = basePath === '//' ? '/' : basePath;
    const settingsKey = STATIC_SETTINGS_KEY + siteBase;
    let registryTools = [];
    let staticSettings = { tools: [], hiddenIds: [] };
    let storageWarning = '';
    let nextCustomId = 0;
    if (staticMode) {
      doc.documentElement.dataset.mode = 'static';
      state.workspace = STATIC_WORKSPACE;
      $('mode-label').textContent = 'GitHub Pages 静态模式';
      $('storage-description').textContent = '静态模式：新增工具和删除（隐藏）设置仅保存在当前浏览器，不会写入仓库或服务器；清除浏览器数据后会丢失。本地 API 模式则写入本机工具配置。';
    }

    function toolHref(url) {
      if (!staticMode || !url.startsWith('/')) return url;
      // Resolve dot segments before prefixing so a same-site URL stays inside this deployment.
      const parsed = new URL(url, 'https://selfbuild.invalid');
      const path = parsed.pathname;
      const suffix = parsed.search + parsed.hash;
      if (siteBase === '/' || path === siteBase.slice(0, -1) || path.startsWith(siteBase)) return path + suffix;
      return siteBase + path.slice(1) + suffix;
    }
    function readStaticSettings() {
      storageWarning = '';
      try {
        const raw = storage.getItem(settingsKey);
        if (raw === null) return { tools: [], hiddenIds: [] };
        const value = JSON.parse(raw);
        if (!value || !Array.isArray(value.tools) || !Array.isArray(value.hiddenIds) ||
            value.hiddenIds.some(id => typeof id !== 'string')) throw new Error('invalid settings');
        const tools = normalizeTools(value.tools);
        if (tools.some(tool => tool.kind === 'builtin')) throw new Error('invalid custom tool');
        // Reapply input validation to browser-stored additions, not just submitted forms.
        tools.forEach(tool => buildPayload({ ...tool, tags: tool.tags.join(',') }));
        return { tools, hiddenIds: value.hiddenIds };
      } catch (_) {
        storageWarning = '浏览器本地存储无法读取或数据损坏：仅显示站点配置；无法保存更改，请检查浏览器存储权限或清理本站数据。';
        return { tools: [], hiddenIds: [] };
      }
    }
    function mergeStaticTools(settings) {
      const ids = new Set(registryTools.map(tool => tool.id));
      return registryTools.filter(tool => tool.kind === 'builtin' || !settings.hiddenIds.includes(tool.id))
        .concat(settings.tools.filter(tool => !ids.has(tool.id)));
    }
    function writeStaticSettings(next) {
      if (storageWarning) throw new Error(storageWarning);
      try { storage.setItem(settingsKey, JSON.stringify(next)); }
      catch (_) { throw new Error('无法写入浏览器本地存储，设置未保存。请检查存储权限或可用空间。'); }
      // Commit only after storage succeeds, so failures never masquerade as persistence.
      staticSettings = next;
      state.tools = mergeStaticTools(next);
      renderCategories();
    }
    let commandText = '';
    let copying = false;
    const favoriteButtons = new Map();
    const opener = new Map();
    const busy = () => state.loading || state.saving || state.deleting !== null;

    function el(tag, className, text) {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }
    function button(text, className, action) {
      const node = el('button', className, text);
      node.type = 'button';
      node.addEventListener('click', action);
      return node;
    }
    function announce(message) { $('status').textContent = message; }
    function saveFavorites() {
      try { storage.setItem(FAVORITES_KEY, JSON.stringify([...state.favorites])); return true; }
      catch (_) { return false; /* In-memory favorites remain usable, with an explicit warning. */ }
    }
    function openDialog(dialog, focusTarget) {
      opener.set(dialog, doc.activeElement);
      dialog.showModal();
      focusTarget.focus();
    }
    for (const id of ['command-dialog', 'add-dialog']) {
      const dialog = $(id);
      dialog.addEventListener('close', () => {
        const previous = opener.get(dialog);
        if (previous && previous.isConnected) previous.focus();
        else $('add-button').focus();
        opener.delete(dialog);
      });
    }
    $('add-dialog').addEventListener('cancel', event => {
      if (state.saving) event.preventDefault();
    });

    function renderCategories() {
      const select = $('category-filter');
      const categories = [...new Set(state.tools.map(tool => tool.category))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
      if (state.category && !categories.includes(state.category)) state.category = '';
      select.replaceChildren(el('option', '', '全部分类'));
      select.firstElementChild.value = '';
      for (const category of categories) {
        const option = el('option', '', category);
        option.value = category;
        select.appendChild(option);
      }
      select.value = state.category;
    }

    function openCommand(tool) {
      commandText = tool.command;
      $('command-title').textContent = tool.name;
      $('command-content').textContent = commandText;
      $('command-notes').textContent = tool.notes;
      $('command-notes-wrap').hidden = !tool.notes;
      $('copy-status').textContent = '';
      $('copy-command').disabled = !commandText || copying;
      openDialog($('command-dialog'), $('copy-command').disabled ? $('command-close') : $('copy-command'));
    }

    function toolCard(tool) {
      const card = el('article', 'tool-card kind-' + tool.kind);
      const top = el('div', 'card-top');
      const initials = tool.id === 'listening-archive' ? 'LA' : 'EP';
      const icon = el('span', 'tool-icon', tool.kind === 'command' ? '>_' : tool.kind === 'builtin' ? initials : '↗');
      icon.setAttribute('aria-hidden', 'true');
      const favorite = button(state.favorites.has(tool.id) ? '★' : '☆', 'icon-button favorite-button', () => {
        if (state.favorites.has(tool.id)) state.favorites.delete(tool.id);
        else state.favorites.add(tool.id);
        const persisted = saveFavorites();
        render();
        announce((state.favorites.has(tool.id) ? '已收藏：' + tool.name : '已取消收藏：' + tool.name) +
          (persisted ? '' : '。浏览器存储失败：收藏更改仅本次页面有效，未持久保存。'));
        const nextButton = favoriteButtons.get(tool.id);
        if (nextButton) nextButton.focus();
        else $('favorites-button').focus();
      });
      favorite.setAttribute('aria-label', (state.favorites.has(tool.id) ? '取消收藏 ' : '收藏 ') + tool.name);
      favorite.setAttribute('aria-pressed', String(state.favorites.has(tool.id)));
      favoriteButtons.set(tool.id, favorite);
      top.appendChild(icon);
      top.appendChild(favorite);
      card.appendChild(top);
      card.appendChild(el('h3', '', tool.name));
      card.appendChild(el('p', 'tool-description', tool.description || '暂无工具描述'));
      const tags = el('div', 'tags');
      for (const tag of tool.tags) tags.appendChild(el('span', 'tag', tag));
      card.appendChild(tags);
      const bottom = el('div', 'card-bottom');
      bottom.appendChild(el('span', 'card-category', tool.category));
      const actions = el('div', 'card-actions');
      if (tool.kind !== 'builtin') {
        const remove = button(state.deleting === tool.id ? '删除中…' : '删除', 'delete-button', () => deleteTool(tool));
        remove.setAttribute('aria-label', '删除工具 ' + tool.name);
        remove.disabled = busy();
        actions.appendChild(remove);
      }
      let open;
      if (tool.kind === 'command') {
        open = button('查看命令 ↗', 'tool-open', () => openCommand(tool));
        open.setAttribute('aria-label', '查看 ' + tool.name + ' 的命令，仅复制，请在终端运行');
        open.setAttribute('aria-haspopup', 'dialog');
      } else if (isSafeUrl(tool.url)) {
        open = el('a', 'tool-open', tool.kind === 'link' ? '打开链接 ↗' : '打开工具 →');
        open.href = toolHref(tool.url);
        if (tool.kind === 'link') {
          open.target = '_blank';
          open.rel = 'noopener noreferrer';
          open.setAttribute('aria-label', '打开 ' + tool.name + '（新标签页）');
        } else open.setAttribute('aria-label', '打开 ' + tool.name);
      } else {
        open = button('地址不可用', 'tool-open', () => {});
        open.disabled = true;
        open.title = '工具地址不符合安全要求';
      }
      actions.appendChild(open);
      bottom.appendChild(actions);
      card.appendChild(bottom);
      return card;
    }

    function render() {
      const visible = visibleTools(state);
      favoriteButtons.clear();
      $('tool-grid').replaceChildren(...visible.map(toolCard));
      $('total-count').textContent = String(state.tools.length);
      $('result-count').textContent = '显示 ' + visible.length + ' / 共 ' + state.tools.length + ' 个工具';
      $('workspace').textContent = state.workspace;
      $('workspace').title = staticMode ? STATIC_WORKSPACE : state.workspace ? '工作空间：' + state.workspace : '当前工作空间';
      $('favorites-button').setAttribute('aria-pressed', String(state.onlyFavorites));
      $('favorites-button').textContent = state.onlyFavorites ? '★ 只看收藏' : '☆ 只看收藏';
      $('empty-state').hidden = state.loading || !!state.error || visible.length !== 0;
      $('error-panel').hidden = !state.error;
      $('error-message').textContent = state.error;
      $('tools-region').setAttribute('aria-busy', String(state.loading));
      $('refresh-button').disabled = busy();
      $('refresh-button').textContent = state.loading ? '加载中…' : '刷新列表';
      $('retry-button').disabled = busy();
      $('add-button').disabled = busy();
      $('save-button').disabled = busy();
      $('save-button').textContent = state.saving ? '保存中…' : '保存工具';
      $('add-cancel').disabled = state.saving;
      $('add-close').disabled = state.saving;
    }

    async function request(url, options, expectedStatus) {
      const response = await win.fetch(url, options);
      let data;
      try { data = await response.json(); }
      catch (_) { throw new Error('服务器响应无法解析，请稍后重试。'); }
      if (!response.ok || response.status !== expectedStatus) {
        throw new Error(asText(data && data.error) || '请求失败（HTTP ' + response.status + '），请重试。');
      }
      return data;
    }

    async function loadTools() {
      if (busy()) return false;
      state.loading = true;
      state.error = '';
      announce('正在加载工具列表…');
      render();
      try {
        const data = await request(staticMode ? asText(site.registryUrl) || 'tools.json' : '/api/tools', { method: 'GET', cache: 'no-store' }, 200);
        if (!data || (!staticMode && typeof data.workspace !== 'string')) throw new Error('工具列表数据格式不正确。');
        const tools = normalizeTools(data.tools);
        if (staticMode) {
          registryTools = tools;
          staticSettings = readStaticSettings();
          state.tools = mergeStaticTools(staticSettings);
          state.workspace = STATIC_WORKSPACE;
        } else {
          state.tools = tools;
          state.workspace = data.workspace;
        }
        renderCategories();
        announce('工具列表已更新，共 ' + state.tools.length + ' 个工具。' + (staticMode ? storageWarning : ''));
        return true;
      } catch (error) {
        state.error = '加载失败：' + (error.message || '请检查连接后重试。');
        announce(state.error);
        return false;
      } finally {
        state.loading = false;
        render();
      }
    }

    function syncKind() {
      const isCommand = $('tool-kind').value === 'command';
      $('url-field').hidden = isCommand;
      $('tool-url').disabled = isCommand;
      $('tool-url').required = !isCommand;
      $('command-field').hidden = !isCommand;
      $('tool-command').disabled = !isCommand;
      $('tool-command').required = isCommand;
    }

    async function saveTool(data) {
      if (busy()) return false;
      $('form-status').dataset.error = 'false';
      let payload;
      try { payload = buildPayload(data); }
      catch (error) {
        $('form-status').dataset.error = 'true';
        $('form-status').textContent = error.message;
        if (data.kind === 'link' && !isSafeUrl(asText(data.url).trim())) $('tool-url').focus();
        return false;
      }
      state.saving = true;
      $('form-status').textContent = '正在保存工具…';
      render();
      let saved = false;
      try {
        if (staticMode) {
          let id;
          do { id = 'browser-' + Date.now().toString(36) + '-' + (++nextCustomId); }
          while (registryTools.concat(staticSettings.tools).some(tool => tool.id === id));
          writeStaticSettings({ ...staticSettings, tools: staticSettings.tools.concat({ id, ...payload }) });
        } else {
          const result = await request('/api/tools', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }, 201);
          if (!result || !result.tool || typeof result.tool.id !== 'string') throw new Error('服务器未返回保存后的工具，请刷新列表确认。');
        }
        saved = true;
        $('add-form').reset();
        syncKind();
        $('add-dialog').close();
      } catch (error) {
        $('form-status').dataset.error = 'true';
        $('form-status').textContent = '保存失败：' + error.message;
      } finally {
        state.saving = false;
        render();
      }
      if (saved) {
        const loaded = staticMode || await loadTools();
        if (loaded) announce(staticMode ? '工具已添加，仅保存在当前浏览器，未写入仓库或服务器。' : '工具已添加，列表已更新。');
        $('add-button').focus();
      }
      return saved;
    }

    async function deleteTool(tool) {
      if (busy() || tool.kind === 'builtin' || !state.tools.some(item => item.id === tool.id && item.kind !== 'builtin')) return false;
      if (!win.confirm('确定删除“' + tool.name + '”吗？' + (staticMode ? '此更改仅保存在当前浏览器；站点配置项仅隐藏，不修改仓库。' : '此操作无法撤销。'))) return false;
      state.deleting = tool.id;
      announce('正在删除工具…');
      render();
      let deleted = false;
      let favoritesSaved = true;
      try {
        if (staticMode) {
          writeStaticSettings({
            tools: staticSettings.tools.filter(item => item.id !== tool.id),
            hiddenIds: [...new Set(staticSettings.hiddenIds.concat(registryTools.some(item => item.id === tool.id) ? [tool.id] : []))]
          });
        } else {
          const data = await request('/api/tools/' + encodeURIComponent(tool.id), { method: 'DELETE', headers: { 'Content-Type': 'application/json' } }, 200);
          if (!data || data.ok !== true) throw new Error('服务器未确认删除，请刷新列表确认。');
        }
        state.favorites.delete(tool.id);
        favoritesSaved = saveFavorites();
        deleted = true;
      } catch (error) { announce('删除失败：' + error.message); }
      finally { state.deleting = null; render(); }
      if (deleted) {
        const loaded = staticMode || await loadTools();
        if (loaded) announce((staticMode ? '工具已在当前浏览器删除或隐藏，未修改仓库或服务器。' : '工具已删除，列表已更新。') +
          (favoritesSaved ? '' : '收藏清理未持久保存：浏览器存储失败。'));
      }
      $('tools-region').focus();
      return deleted;
    }

    $('search-input').addEventListener('input', event => {
      state.query = event.target.value;
      render();
      announce('找到 ' + visibleTools(state).length + ' 个工具。');
    });
    $('category-filter').addEventListener('change', event => {
      state.category = event.target.value;
      render();
      announce('找到 ' + visibleTools(state).length + ' 个工具。');
    });
    $('favorites-button').addEventListener('click', () => {
      state.onlyFavorites = !state.onlyFavorites;
      render();
      announce('找到 ' + visibleTools(state).length + ' 个工具。');
    });
    $('clear-filters').addEventListener('click', () => {
      state.query = '';
      state.category = '';
      state.onlyFavorites = false;
      $('search-input').value = '';
      $('category-filter').value = '';
      render();
      announce('已清除筛选。');
      $('search-input').focus();
    });
    $('refresh-button').addEventListener('click', loadTools);
    $('retry-button').addEventListener('click', loadTools);
    $('add-button').addEventListener('click', () => {
      if (busy()) return;
      $('form-status').textContent = '';
      syncKind();
      openDialog($('add-dialog'), $('tool-name'));
    });
    $('tool-kind').addEventListener('change', syncKind);
    $('add-close').addEventListener('click', () => { if (!state.saving) $('add-dialog').close(); });
    $('add-cancel').addEventListener('click', () => { if (!state.saving) $('add-dialog').close(); });
    $('command-close').addEventListener('click', () => $('command-dialog').close());
    $('add-form').addEventListener('submit', event => {
      event.preventDefault();
      if (!$('add-form').reportValidity()) return;
      const data = Object.fromEntries(new win.FormData($('add-form')));
      saveTool(data);
    });
    $('copy-command').addEventListener('click', async () => {
      if (copying || !commandText) return;
      copying = true;
      $('copy-command').disabled = true;
      const text = commandText;
      try {
        if (!win.navigator.clipboard || !win.navigator.clipboard.writeText) throw new Error('Clipboard unavailable');
        await win.navigator.clipboard.writeText(text);
        $('copy-status').textContent = '命令已复制，请在终端运行。网页未执行任何脚本。';
      } catch (_) {
        $('copy-status').textContent = '自动复制不可用，请手动选中上方命令复制，并在终端运行。';
        $('command-content').focus();
      } finally {
        copying = false;
        $('copy-command').disabled = !commandText;
      }
    });

    syncKind();
    const ready = loadTools();
    return { state, ready, loadTools, saveTool, deleteTool, render, openCommand };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { isSafeUrl, readFavorites, createState, visibleTools, buildPayload, normalizeTools, bootstrap };
  }
  if (typeof window !== 'undefined' && window.document) bootstrap(window);
}());
