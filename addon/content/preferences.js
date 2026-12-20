const ZRA_PREFERENCES_ROOT = 'zra-preferences-root';
const MINERU_FIELDS = {
  'zra-mineru-executable': 'mineruExecutable',
  'zra-mineru-model': 'mineruModelPath',
};
const API_FIELDS = {
  'zra-api-protocol': 'apiProtocol',
  'zra-api-base': 'apiBaseUrl',
  'zra-api-model': 'apiModel',
  'zra-api-key': 'apiKey',
};

// Zotero writes one preference at a time. Restore the group if a later write
// fails, so a new endpoint never stays paired with the old key.
function writePreferences(values) {
  const previous = [];
  try {
    for (const [preference, value] of Object.entries(values)) {
      const name = 'researchAssistant.' + preference;
      const oldValue = Zotero.Prefs.get(name);
      if (oldValue === value) continue;
      previous.push({ name, oldValue });
      if (Zotero.Prefs.set(name, value) === false || Zotero.Prefs.get(name) !== value) {
        throw new Error('Write failed');
      }
    }
    return true;
  } catch (_) {
    for (const { name, oldValue } of previous.reverse()) {
      try { Zotero.Prefs.set(name, oldValue); } catch (_) {}
    }
    return false;
  }
}

async function validAPIResponse(response, protocol) {
  // Gateways may return JSON despite stream:true, or label errors as SSE.
  // Stop at the first model event instead of waiting for the whole answer.
  const reader = response.body?.getReader?.();
  try {
    const decoder = reader && new TextDecoder();
    let buffer = '';
    let received = 0;
    while (received < 65536) {
      const { done, value } = reader ? await reader.read() : { done: true };
      const chunk = reader ? decoder.decode(value, { stream: !done }) : await response.text();
      received += chunk.length;
      buffer += chunk;
      if (/^\s*</.test(buffer)) return false;
      const json = /^\s*\{/.test(buffer);
      if (json && !done) continue;
      const frames = json ? [buffer] : buffer.split(/\r\n\r\n|\n\n|\r\r/);
      if (!done) buffer = frames.pop();
      for (const frame of frames) {
        if (!json && /^event:[ \t]*error[ \t]*$/m.test(frame)) return false;
        const payload = json ? frame : frame.split(/[\r\n]+/).filter(line => line.startsWith('data:'))
          .map(line => line.slice(5)).join('\n').trim();
        if (!payload) continue;
        if (payload === '[DONE]') return false;
        const data = JSON.parse(payload);
        if (data?.error || data?.type === 'error') return false;
        // Skip metadata or usage frames until the first model event.
        if (data?.type === 'ping') continue;
        if (protocol === 'anthropic') {
          if (data?.type === 'message_start' || data?.type === 'content_block_delta'
            || (Array.isArray(data?.content) && data.content.length > 0)) return true;
        } else if (Array.isArray(data?.choices) && data.choices.length > 0) return true;
      }
      if (done) break;
    }
    return false;
  } catch (_) { return false; }
  finally {
    try { reader?.cancel().catch(() => {}); } catch (_) {}
    try { reader?.releaseLock(); } catch (_) {}
  }
}

var ZoteroResearchPreferences = {
  _loadListener: null,
  _controlsBound: false,
  _apiBusy: false,

  bindControls() {
    if (this._controlsBound) return;
    const actions = {
      'zra-reconnect': () => this.reconnect(),
      'zra-forget-pairings': () => this.forgetPairings(),
      'zra-api-import': () => this.importFromCCSwitch(),
      'zra-api-test': () => this.testAPI(),
      'zra-api-save': () => this.save(),
      'zra-mineru-save': () => this.saveMineru(),
      'zra-browser-save': () => this.saveBrowser(),
    };
    for (const [id, action] of Object.entries(actions)) {
      const element = document.getElementById(id);
      if (element && typeof element.addEventListener === 'function') {
        element.addEventListener('click', action);
      }
    }
    this.field('zra-browser-mode')?.addEventListener?.('change', () => this.updateBrowserFields());
    this._controlsBound = true;
  },

  field(id) {
    return document.getElementById(id);
  },

  status(message) {
    const element = this.field('zra-api-status');
    if (element) element.textContent = message || '';
  },

  setAPIBusy(busy) {
    this._apiBusy = busy;
    for (const id of [...Object.keys(API_FIELDS), 'zra-api-import', 'zra-api-test', 'zra-api-save']) {
      const element = this.field(id);
      if (element) element.disabled = busy;
    }
  },

  init() {
    this.bindControls();
    const browserMode = this.field('zra-browser-mode');
    if (browserMode) browserMode.value = Zotero.Prefs.get('researchAssistant.browserMode') || (Zotero.isWin ? 'chrome' : 'default');
    const executable = this.field('zra-browser-executable');
    if (executable) executable.value = Zotero.Prefs.get('researchAssistant.browserExecutable') || '';
    this.updateBrowserFields();
    const protocol = this.field('zra-api-protocol');
    if (protocol) protocol.value = Zotero.Prefs.get('researchAssistant.apiProtocol') || 'auto';
    for (const [id, preference] of Object.entries(API_FIELDS)) {
      if (id === 'zra-api-protocol') continue;
      const element = this.field(id);
      if (element) element.value = Zotero.Prefs.get('researchAssistant.' + preference) || '';
    }
    for (const [id, preference] of Object.entries(MINERU_FIELDS)) {
      const element = document.getElementById(id);
      if (element) element.value = Zotero.Prefs.get('researchAssistant.' + preference) || '';
    }
    const backendPath = document.getElementById('zra-backend-path');
    if (backendPath) {
      backendPath.textContent = '网页 AI 通过 Zotero 本机端口 23119 直连本插件；'
        + '“设置 → 高级 → 允许其他应用与 Zotero 通信”需保持开启。';
    }
  },

  updateBrowserFields() {
    const custom = this.field('zra-browser-custom');
    if (custom) custom.hidden = this.field('zra-browser-mode')?.value !== 'custom';
  },

  forgetPairings() {
    if (!window.confirm('取消所有浏览器配对并断开当前网页？等待中的网页任务将停止。')) return;
    const status = this.field('zra-pairing-status');
    // Gecko observers run synchronously. Missing or failed observers cannot
    // confirm that the relay has revoked trust and verified the preference.
    const result = { ok: false };
    try {
      Services.obs.notifyObservers({ wrappedJSObject: result }, 'zotero-research:reconnect', 'forget-pairings');
    } catch (_) { result.ok = false; }
    if (status) status.textContent = result.ok === true
      ? '已取消浏览器配对。下次连接请在侧栏重新确认。'
      : '未能确认取消配对，旧配对可能仍有效。请检查 Zotero 偏好设置并重试。';
  },

  saveBrowser() {
    const status = this.field('zra-browser-status');
    try {
      const mode = this.field('zra-browser-mode')?.value;
      if (!['default', 'chrome', 'edge', 'custom'].includes(mode)) throw new Error('请选择有效的浏览器。');
      if (!Zotero.isWin && (mode === 'chrome' || mode === 'edge')) throw new Error('当前系统请使用“系统默认”或“自定义路径”。');
      let executable = (this.field('zra-browser-executable')?.value || '').trim();
      if (mode === 'custom') {
        executable = ZoteroResearchBrowser.normalizeExecutablePath(executable, Zotero.isWin === true);
        const file = Cc['@mozilla.org/file/local;1'].createInstance(Ci.nsIFile);
        file.initWithPath(executable);
        if (!file.exists() || !file.isFile() || !file.isExecutable()) throw new Error('浏览器路径不存在或不是可执行文件。');
      }
      if (!writePreferences({ browserExecutable: executable, browserMode: mode })) {
        throw new Error('浏览器设置保存失败，请检查 Zotero 偏好设置。');
      }
      if (status) status.textContent = '已保存，下次打开网页时生效，无需重启 Zotero。若要切换当前已连接的浏览器，请先在原网页的油猴菜单中断开连接。';
    } catch (error) {
      if (status) status.textContent = '未保存：' + String(error?.message || error);
    }
  },

  saveMineru() {
    const status = this.field('zra-mineru-status');
    const values = {};
    for (const [id, preference] of Object.entries(MINERU_FIELDS)) {
      const element = this.field(id);
      if (!element) {
        if (status) status.textContent = 'MinerU 设置尚未加载，未保存。';
        return false;
      }
      values[preference] = (element.value || '').trim();
    }
    const saved = writePreferences(values);
    if (status) status.textContent = saved ? 'MinerU 路径已保存。' : 'MinerU 路径保存失败，请检查 Zotero 偏好设置。';
    return saved;
  },

  save(imported = null) {
    if (this._apiBusy && !imported) return false;
    const values = {};
    const fields = [];
    for (const [id, preference] of Object.entries(API_FIELDS)) {
      const element = this.field(id);
      if (!element) {
        this.status('API 设置尚未加载，未保存。');
        return false;
      }
      values[preference] = imported ? imported[preference] : (element.value || '').trim();
      fields.push({ element, preference });
    }
    const base = values.apiBaseUrl;
    if (base && !ZoteroResearchBrowser.resolveAPIEndpoint(base, values.apiProtocol)) {
      this.status('Base URL 必须以 http(s):// 开头并包含有效的主机名，未保存。');
      return false;
    }

    if (!writePreferences(values)) {
      this.status('API 设置保存失败，请检查 Zotero 偏好设置。');
      return false;
    }
    if (imported) {
      for (const { element, preference } of fields) element.value = values[preference];
      return true;
    }
    this.status(base && values.apiModel
      ? '已保存。在侧栏选择“API 直连”即可使用。'
      : '已保存（字段为空时侧栏的 API 直连不可用）。');
    return true;
  },

  /** Read the provider CC Switch synced into ~/.claude/settings.json. */
  async importFromCCSwitch() {
    if (this._apiBusy) return false;
    this.setAPIBusy(true);
    const status = (message) => this.status(message);
    try {
      const home = Services.dirsvc.get('Home', Ci.nsIFile).path;
      const settingsPath = PathUtils.join(home, '.claude', 'settings.json');
      const raw = await Zotero.File.getContentsAsync(settingsPath);
      const settings = JSON.parse(raw);
      const env = settings && settings.env ? settings.env : {};
      const baseUrl = (env.ANTHROPIC_BASE_URL || '').trim();
      const apiKey = (env.ANTHROPIC_AUTH_TOKEN || '').trim() || (env.ANTHROPIC_API_KEY || '').trim();
      // CC Switch writes long-context markers like "[1M]" into the model id;
      // the gateway API expects the bare model name.
      const model = (env.ANTHROPIC_MODEL || '').trim().replace(/\[\d+[km]\]$/i, '').trim();
      if (!baseUrl || !model) {
        status('未在 ~/.claude/settings.json 中找到 CC Switch 当前提供方（需要 ANTHROPIC_BASE_URL 和 ANTHROPIC_MODEL）。');
        return false;
      }
      if (!this.save({ apiProtocol: 'anthropic', apiBaseUrl: baseUrl, apiModel: model, apiKey })) return false;
      status('已导入 CC Switch 当前提供方：' + model + ' @ ' + baseUrl + '（已保存）。');
      return true;
    } catch (_) {
      // JSON parse errors can contain fragments of the API key.
      status('导入失败，请检查 ~/.claude/settings.json 文件及其配置格式。');
      return false;
    } finally {
      this.setAPIBusy(false);
    }
  },

  async testAPI() {
    if (this._apiBusy) return false;
    const base = (this.field('zra-api-base')?.value || '').trim();
    const model = (this.field('zra-api-model')?.value || '').trim();
    const key = (this.field('zra-api-key')?.value || '').trim();
    const protocol = this.field('zra-api-protocol')?.value || 'auto';
    if (!base || !model) {
      this.status('请先填写 Base URL 和模型名称。');
      return false;
    }
    const endpoint = ZoteroResearchBrowser.resolveAPIEndpoint(base, protocol);
    if (!endpoint) {
      this.status('Base URL 必须以 http(s):// 开头并包含有效的主机名。');
      return false;
    }
    this.setAPIBusy(true);
    this.status('测试中…');
    const Controller = typeof AbortController === 'function' ? AbortController : null;
    const controller = Controller ? new Controller() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 30000) : null;
    try {
      const response = await fetch(endpoint.url, {
        method: 'POST',
        headers: ZoteroResearchBrowser.apiHeaders(endpoint.protocol, key),
        body: JSON.stringify({
          model,
          max_tokens: 16,
          stream: true,
          messages: [{ role: 'user', content: '只回答：ok' }],
        }),
        signal: controller?.signal,
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        this.status('HTTP ' + response.status + '：' + String(detail).slice(0, 200));
        return false;
      }
      if (!await validAPIResponse(response, endpoint.protocol)) {
        throw new Error('未收到有效的模型响应，请检查 Base URL 和接口协议。');
      }
      this.status('连接成功（HTTP ' + response.status + '），协议 ' + endpoint.protocol + '。');
      return true;
    } catch (error) {
      this.status('连接失败：' + (controller?.signal.aborted ? '测试请求超时。' : String(error?.message || error)));
      return false;
    } finally {
      if (timer !== null) clearTimeout(timer);
      this.setAPIBusy(false);
    }
  },

  install() {
    if (this._loadListener) return;
    const onLoad = (event) => {
      if (event?.target?.id !== ZRA_PREFERENCES_ROOT) return;
      document.removeEventListener('load', onLoad, true);
      this._loadListener = null;
      this.init();
    };
    this._loadListener = onLoad;
    document.addEventListener('load', onLoad, true);
    const root = document.getElementById(ZRA_PREFERENCES_ROOT);
    if (root) onLoad({ target: root });
  },

  reconnect() {
    Services.obs.notifyObservers(null, 'zotero-research:reconnect');
    const status = document.getElementById('zra-settings-status');
    if (status) status.textContent = '已刷新侧边栏。';
  },
};

ZoteroResearchPreferences.install();
