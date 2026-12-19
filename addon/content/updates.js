/* Shared release discovery. Native installation remains Zotero's responsibility. */
(function attachReleaseUpdates(global) {
  'use strict';
  const REPO = 'https://github.com/daxiaxiong88/zotero-research';
  const URL = 'https://raw.githubusercontent.com/daxiaxiong88/zotero-research/main/updates.json';
  const validVersion = value => typeof value === 'string' && /^\d+(?:\.\d+){1,3}$/.test(value);
  function compare(a, b) {
    const left = a.split('.').map(Number), right = b.split('.').map(Number);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      if ((left[i] || 0) !== (right[i] || 0)) { return (left[i] || 0) - (right[i] || 0); }
    }
    return 0;
  }
  function available(catalog, options) {
    if (!validVersion(options.currentVersion)) { throw new Error('Unknown installed version'); }
    if (options.kind === 'userscript') {
      const item = catalog?.userscript;
      if (!validVersion(item?.version) || !validVersion(item?.release)) { throw new Error('Invalid script release'); }
      return compare(item.version, options.currentVersion) > 0 ? {
        version: item.version, url: REPO + '/releases/download/v' + item.release + '/zotero-research-webai.user.js',
        notesUrl: REPO + '/releases/tag/v' + item.release,
      } : null;
    }
    const items = catalog?.addons?.['zotero-research@local.invalid']?.updates;
    if (!Array.isArray(items) || !items.length) { throw new Error('Invalid addon release'); }
    let latest = null, checked = false;
    for (const item of items) {
      if (!validVersion(item?.version)
        || item.update_link !== REPO + '/releases/download/v' + item.version + '/zotero-research-' + item.version + '.xpi') {
        continue;
      }
      const newer = compare(item.version, options.currentVersion) > 0;
      let compatible = true;
      if (newer && options.compatible) {
        try { compatible = options.compatible(item); } catch (_) { continue; }
      }
      checked = true;
      if (newer && compatible && (!latest || compare(item.version, latest.version) > 0)) { latest = item; }
    }
    if (!checked) { throw new Error('Invalid addon download'); }
    return latest ? {
      version: latest.version, url: latest.update_link,
      notesUrl: REPO + '/releases/tag/v' + latest.version,
    } : null;
  }
  function createChecker(options) {
    const retry = 3600000, daily = 86400000;
    let memory = {}, pending = null, unsaved = false;
    const now = options.now || Date.now;
    function read() {
      if (unsaved) { return memory; }
      try {
        const raw = options.readState();
        const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (value && typeof value === 'object' && !Array.isArray(value)) { memory = value; }
      } catch (_) { /* memory-only fallback */ }
      return memory;
    }
    function write(value) {
      memory = value;
      try { unsaved = options.writeState(value) === false; }
      catch (_) { unsaved = true; } // Ignore stale storage until a write succeeds.
    }
    function result(force) {
      const saved = read();
      try {
        const release = available(saved.catalog, options);
        // A cached upgrade is still useful offline, but cannot prove we are current.
        return release ? { status: 'available', ...release, notify: force || saved.notified !== release.version }
          : { status: saved.error ? 'unavailable' : 'current' };
      } catch (_) { return { status: 'unavailable' }; }
    }
    return {
      check(force = false) {
        if (pending) { return pending.then(() => result(force)); }
        const saved = read(), time = now(), remaining = Number(saved.nextCheckAt) - time;
        if (!force && remaining > 0 && remaining <= (saved.error ? retry : daily)) {
          return Promise.resolve(result(false));
        }
        write({ ...saved, nextCheckAt: time + retry });
        pending = (async () => {
          try {
            const catalog = await options.fetchCatalog(URL);
            available(catalog, options);
            write({ ...read(), catalog, error: false, nextCheckAt: now() + daily });
          } catch (_) { write({ ...read(), error: true }); }
        })().finally(() => { pending = null; });
        return pending.then(() => result(force));
      },
      markNotified(version) { write({ ...read(), notified: version }); },
    };
  }
  function showNotice(host, release, options = {}) {
    const doc = host.ownerDocument;
    const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
    shadow.replaceChildren(); host.hidden = false;
    const make = (tag, text) => {
      const node = doc.createElementNS('http://www.w3.org/1999/xhtml', tag);
      if (text) { node.textContent = text; } return node;
    };
    const css = make('style', `
      :host { display:block; color:#25232b; font:13px/1.5 system-ui,sans-serif; margin:8px 0; }
      :host([hidden]) { display:none!important; }
      :host([data-floating]) { position:fixed; top:16px; right:48px; width:320px; max-width:calc(100vw - 64px); z-index:2147483646; }
      section { background:#f8f6ff; padding:12px; border:1px solid #c6bfea; border-radius:8px; box-shadow:0 3px 14px #0002; }
      p { margin:5px 0; } a { color:#5842b0; margin-right:14px; } button { float:right; border:0; color:inherit; background:transparent; cursor:pointer; font:inherit; }
      @media (prefers-color-scheme:dark) { section { background:#26232e; color:#eee; } a { color:#c5b8ff; } }
    `);
    const card = make('section'); card.setAttribute('role', 'status');
    const close = make('button', '×'); close.type = 'button'; close.setAttribute('aria-label', '稍后更新');
    close.addEventListener('click', () => { host.hidden = true; });
    card.append(close, make('strong', '发现新版本 ' + release.version));
    card.append(make('p', options.kind === 'addon'
      ? '科研助手可更新。也可在“工具 → 插件”中检查更新。'
      : 'Zotero 网页连接脚本可更新。安装后刷新 AI 网页即可，无需清空对话。'));
    for (const [label, href] of [['下载更新', release.url], ['更新说明', release.notesUrl]]) {
      const link = make('a', label); link.href = href; link.target = '_blank'; link.rel = 'noopener noreferrer';
      if (options.open) { link.addEventListener('click', event => { event.preventDefault(); options.open(href); }); }
      card.appendChild(link);
    }
    host.toggleAttribute('data-floating', Boolean(options.floating));
    shadow.append(css, card);
  }
  global.ZoteroResearchUpdates = { createChecker, showNotice, validVersion };
})(this);
