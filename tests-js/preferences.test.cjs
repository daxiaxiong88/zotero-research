const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function preferences({ fetchImpl = async () => assert.fail('unexpected API request') } = {}) {
  const fields = new Map();
  const events = [];
  const listeners = new Map();
  let fragmentRoot = null;
  const getElementById = (id) => {
    if (id === 'zra-preferences-root') return fragmentRoot;
    if (!fields.has(id)) {
      fields.set(id, {
        value: '',
        textContent: id === 'zra-backend-path' ? '初始占位' : '',
      });
    }
    return fields.get(id);
  };
  const document = {
    getElementById,
    addEventListener: (type, listener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener: (type, listener) => listeners.get(type)?.delete(listener),
    dispatchLoad: (target) => {
      for (const listener of listeners.get('load') || []) listener({ target });
    },
  };
  const context = vm.createContext({
    document,
    setTimeout,
    clearTimeout,
    AbortController,
    TextDecoder,
    URL,
    fetch: fetchImpl,
    Zotero: {
      Prefs: {
        values: new Map([
          ['researchAssistant.apiProtocol', 'auto'],
          ['researchAssistant.apiBaseUrl', ''],
          ['researchAssistant.apiModel', ''],
          ['researchAssistant.apiKey', ''],
        ]),
        get(name) { return this.values.get(name) || ''; },
        set(name, value) { this.values.set(name, value); },
      },
    },
    Services: { obs: { notifyObservers: (...args) => events.push(args) } },
  });
  for (const file of ['browser.js', 'preferences.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../addon/content', file), 'utf8'), context);
  }
  return {
    api: context.ZoteroResearchPreferences,
    context: context,
    fields,
    events,
    mockCCSwitch(env) {
      context.Ci = { nsIFile: 'file' };
      context.Services.dirsvc = { get: () => ({ path: '/home/test' }) };
      context.PathUtils = { join: path.posix.join };
      context.Zotero.File = { getContentsAsync: async (file) => {
        assert.equal(file, '/home/test/.claude/settings.json');
        return JSON.stringify({ env });
      } };
    },
    mountFragment() {
      fragmentRoot = { id: 'zra-preferences-root' };
      getElementById('zra-backend-path');
      getElementById('zra-reconnect');
      getElementById('zra-settings-status');
      getElementById('zra-api-status');
      document.dispatchLoad(fragmentRoot);
    },
  };
}

test('Zotero 10 preference fragments initialize after the framework-dispatched load event', () => {
  const h = preferences();
  h.mountFragment();
  assert.match(h.fields.get('zra-backend-path').textContent, /23119/);
  assert.match(h.fields.get('zra-backend-path').textContent, /允许其他应用/);
});

test('reconnect button refreshes the sidebar through the lifecycle observer', () => {
  const h = preferences();
  h.mountFragment();
  h.api.reconnect();
  assert.deepEqual(h.events, [[null, 'zotero-research:reconnect']]);
  assert.match(h.fields.get('zra-settings-status').textContent, /已刷新/);
});

test('forgetting browsers only reports success beside the button after a positive local acknowledgement', t => {
  const { JSDOM } = require('jsdom');
  const content = name => fs.readFileSync(path.join(__dirname, '../addon/content', name), 'utf8');
  const dom = new JSDOM(content('preferences.xhtml'), { contentType: 'application/xhtml+xml', runScripts: 'outside-only' });
  const { window } = dom;
  t.after(() => window.close());
  window.Zotero = { Prefs: { get() { return ''; } } };
  window.eval(content('preferences.js'));
  const button = window.document.getElementById('zra-forget-pairings');
  const status = button.parentNode.querySelector('[role="status"]');
  assert.ok(status);
  let calls = 0, result;
  window.Services = { obs: { notifyObservers(subject, topic, action) {
    calls++;
    assert.equal(topic, 'zotero-research:reconnect');
    assert.equal(action, 'forget-pairings');
    if (result === 'throw') throw new Error('unavailable');
    if (result !== undefined) subject.wrappedJSObject.ok = result;
  } } };
  window.confirm = () => false;
  button.click();
  assert.equal(calls, 0);
  window.confirm = () => true;
  for (result of [true, false, undefined, 'throw']) {
    button.click();
    assert.match(status.textContent, result === true ? /已取消/ : /失败|未能/);
    if (result !== true) assert.doesNotMatch(status.textContent, /已取消/);
  }
  for (const label of window.document.getElementsByTagNameNS('http://www.w3.org/1999/xhtml', 'label')) {
    assert.ok(window.document.getElementById(label.getAttribute('for')), label.textContent);
  }
});

test('a silently rejected browser mode change rolls back the path and reports failure', () => {
  const h = preferences();
  const prefs = h.context.Zotero.Prefs;
  prefs.set('researchAssistant.browserMode', 'custom');
  prefs.set('researchAssistant.browserExecutable', 'old.exe');
  h.mountFragment();
  h.api.field('zra-browser-mode').value = 'default';
  h.api.field('zra-browser-executable').value = '';
  const set = prefs.set.bind(prefs);
  prefs.set = (name, value) => value === 'default' ? undefined : set(name, value);
  h.api.saveBrowser();
  assert.match(h.api.field('zra-browser-status').textContent, /未保存|失败/);
  assert.equal(prefs.get('researchAssistant.browserExecutable'), 'old.exe');
});

test('no credential-bearing fields beyond the optional API key', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'addon', 'content', 'preferences.js'),
    'utf8',
  );
  // The direct-API key is a deliberate, user-entered local preference.
  assert.match(source, /apiProtocol|apiBaseUrl|apiModel|apiKey/);
  assert.doesNotMatch(source, /secret/i);
  assert.doesNotMatch(source, /sk-[A-Za-z0-9]{8,}/, 'no hardcoded API keys');
  const xhtml = fs.readFileSync(
    path.join(__dirname, '..', 'addon', 'content', 'preferences.xhtml'),
    'utf8',
  );
  assert.ok(xhtml.includes('API 直连'), 'API 直连配置区存在');
  // The old Ollama local-model fields are gone; the MinerU model directory
  // is a deliberate new local preference for deep parsing.
  assert.ok(!xhtml.includes('本地模型名称'), '旧本地模型字段已移除');
  assert.ok(xhtml.includes('MinerU'), 'MinerU 深度解析配置区存在');
});

test('save persists API fields into Zotero preferences', () => {
  const h = preferences();
  h.mountFragment();
  const api = h.api;
  api.field('zra-api-protocol').value = 'anthropic';
  api.field('zra-api-base').value = 'https://api.example.com/anthropic';
  api.field('zra-api-model').value = 'test-model';
  api.field('zra-api-key').value = 'sk-test';
  assert.equal(api.save(), true);
  const values = h.context.Zotero.Prefs.values;
  assert.equal(values.get('researchAssistant.apiProtocol'), 'anthropic');
  assert.equal(values.get('researchAssistant.apiBaseUrl'), 'https://api.example.com/anthropic');
  assert.equal(values.get('researchAssistant.apiModel'), 'test-model');
  assert.equal(values.get('researchAssistant.apiKey'), 'sk-test');
  assert.match(api.field('zra-api-status').textContent, /已保存/);
});

test('save reports invalid API settings and keeps the saved provider', () => {
  const h = preferences();
  h.mountFragment();
  h.api.field('zra-api-base').value = 'missing-scheme.example.org';
  h.api.field('zra-mineru-model').value = 'draft-path';
  assert.equal(h.api.save(), false);
  assert.equal(h.context.Zotero.Prefs.get('researchAssistant.apiBaseUrl'), '');
  assert.equal(h.context.Zotero.Prefs.values.has('researchAssistant.mineruModelPath'), false);
  assert.match(h.api.field('zra-api-status').textContent, /http/);
});

test('API and MinerU saves are independent and failed MinerU writes roll back the path pair', () => {
  const h = preferences();
  const prefs = h.context.Zotero.Prefs;
  prefs.set('researchAssistant.mineruExecutable', 'old.exe');
  prefs.set('researchAssistant.mineruModelPath', 'old-path');
  h.mountFragment();
  h.api.field('zra-mineru-executable').value = 'new.exe';
  h.api.field('zra-mineru-model').value = 'new-path';
  h.api.field('zra-api-base').value = 'https://api.example.org';
  assert.equal(h.api.save(), true);
  assert.equal(prefs.get('researchAssistant.mineruExecutable'), 'old.exe');
  const set = prefs.set.bind(prefs);
  prefs.set = (name, value) => value === 'new-path' ? false : set(name, value);
  assert.equal(h.api.saveMineru(), false);
  assert.equal(prefs.get('researchAssistant.mineruExecutable'), 'old.exe');
  assert.equal(prefs.get('researchAssistant.mineruModelPath'), 'old-path');
  assert.match(h.api.field('zra-mineru-status').textContent, /失败|未保存/);
});

test('failed CC Switch imports keep unsaved fields and saved settings intact', async () => {
  const h = preferences();
  const prefs = h.context.Zotero.Prefs;
  prefs.set('researchAssistant.apiBaseUrl', 'https://old.example.org');
  prefs.set('researchAssistant.apiKey', 'old-key');
  h.mountFragment();
  h.api.field('zra-api-protocol').value = 'openai';
  h.api.field('zra-api-base').value = 'https://draft.example.org';
  h.api.field('zra-api-model').value = 'draft-model';
  h.api.field('zra-api-key').value = 'draft-key';
  h.api.field('zra-mineru-model').value = 'draft-path';
  const form = () => Array.from(h.fields, ([id, field]) => [id, field.value]);
  const before = form();
  const saved = new Map(prefs.values);
  const provider = {
    ANTHROPIC_BASE_URL: 'https://new.example.org', ANTHROPIC_MODEL: 'new-model', ANTHROPIC_AUTH_TOKEN: 'new-key',
  };
  for (const invalid of [
    { ANTHROPIC_BASE_URL: 'missing-scheme.example.org' },
    { ANTHROPIC_BASE_URL: 'https://' },
    { ANTHROPIC_BASE_URL: '  ' },
    { ANTHROPIC_MODEL: '  [1M] ' },
    { ANTHROPIC_MODEL: {} },
  ]) {
    h.mockCCSwitch({ ...provider, ...invalid });
    assert.equal(await h.api.importFromCCSwitch(), false);
    const message = h.api.field('zra-api-status').textContent;
    assert.match(message, /Base URL|提供方|失败/);
    assert.doesNotMatch(message, /已导入|已保存|new-key/);
    assert.deepEqual(form(), before);
    assert.deepEqual(prefs.values, saved);
  }
  h.mockCCSwitch(provider);
  const set = prefs.set.bind(prefs);
  for (const fail of [() => { throw new Error('write failed'); }, () => undefined]) {
    prefs.set = (name, value) => value === 'new-key' ? fail() : set(name, value);
    assert.equal(await h.api.importFromCCSwitch(), false);
    assert.match(h.api.field('zra-api-status').textContent, /失败|未保存/);
    assert.deepEqual(form(), before);
    assert.deepEqual(prefs.values, saved);
  }
});

test('CC Switch imports only the normalized API settings and confirms successful storage', async () => {
  const h = preferences();
  h.mountFragment();
  h.api.field('zra-mineru-model').value = 'draft-path';
  h.mockCCSwitch({
    ANTHROPIC_BASE_URL: ' https://gateway.example.org/anthropic ',
    ANTHROPIC_MODEL: ' test-model [1M] ',
    ANTHROPIC_API_KEY: ' test-key ',
  });
  assert.equal(await h.api.importFromCCSwitch(), true);
  const values = h.context.Zotero.Prefs.values;
  for (const [field, name, expected] of [
    ['protocol', 'apiProtocol', 'anthropic'], ['base', 'apiBaseUrl', 'https://gateway.example.org/anthropic'],
    ['model', 'apiModel', 'test-model'], ['key', 'apiKey', 'test-key'],
  ]) {
    assert.equal(values.get('researchAssistant.' + name), expected);
    assert.equal(h.api.field('zra-api-' + field).value, expected);
  }
  assert.equal(values.has('researchAssistant.mineruModelPath'), false);
  const message = h.api.field('zra-api-status').textContent;
  assert.match(message, /已导入.*已保存/);
  assert.doesNotMatch(message, /test-key/);
});

test('API connection tests use the same protocol and normalized endpoint as direct requests', async () => {
  const calls = [];
  let cancelled = 0;
  const h = preferences({
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const event = options.headers['anthropic-version']
        ? 'event: message_start\r\ndata: {"type":"message_start","message":{}}\r\n\r\n'
        : 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n';
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(': heartbeat\n\n' + event.slice(0, 12)));
          controller.enqueue(new TextEncoder().encode(event.slice(12)));
        },
        cancel() { cancelled++; },
      }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
    },
  });
  h.mountFragment();
  h.api.field('zra-api-protocol').value = 'openai';
  h.api.field('zra-api-base').value = 'https://api.example.test/v1/';
  h.api.field('zra-api-model').value = 'test-model';
  h.api.field('zra-api-key').value = 'test-key';
  await h.api.testAPI();
  assert.equal(calls[0].url, 'https://api.example.test/v1/chat/completions');
  assert.equal(JSON.parse(calls[0].options.body).stream, true);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-key');
  assert.match(h.api.field('zra-api-status').textContent, /协议 openai/);

  h.api.field('zra-api-protocol').value = 'auto';
  h.api.field('zra-api-base').value = 'https://gateway.example.test/anthropic/v1';
  await h.api.testAPI();
  assert.equal(calls[1].url, 'https://gateway.example.test/anthropic/v1/messages');
  assert.equal(JSON.parse(calls[1].options.body).stream, true);
  assert.equal(calls[1].options.headers['anthropic-version'], '2023-06-01');
  assert.equal(calls[1].options.headers['x-api-key'], 'test-key');
  assert.equal(calls[1].options.headers.Authorization, 'Bearer test-key');
  assert.match(h.api.field('zra-api-status').textContent, /协议 anthropic/);
  assert.equal(cancelled, 2, 'successful probes cancel/drain their response body');
});

test('API probes skip SSE metadata but require a model event before an error or end', async () => {
  const { validAPIResponse } = preferences().context;
  for (const [protocol, metadata, model] of [
    ['openai', '{"choices":[],"usage":{}}', '{"choices":[{"delta":{"content":"ok"}}]}'],
    ['anthropic', '{"type":"metadata"}', '{"type":"message_start"}'],
  ]) {
    const probe = body => validAPIResponse(new Response('data: ' + metadata + '\n\n' + body), protocol);
    const event = 'data: ' + model + '\n\n';
    assert.equal(await probe(event), true, protocol);
    assert.equal(await probe(''), false);
    assert.equal(await probe('data: [DONE]\n\n' + event), false);
    assert.equal(await probe('data: {"type":"error"}\n\n' + event), false);
    assert.equal(await probe('event: error\r\ndata: {"message":"denied"}\r\n\r\n' + event), false);
  }
});

test('keyless connection tests preserve versioned routes and infer the protocol from the path', async () => {
  const calls = [];
  const h = preferences({ fetchImpl: async (url, { headers }) => {
    calls.push({ url, headers });
    return new Response(JSON.stringify(headers['anthropic-version'] ? { content: [{ text: 'ok' }] }
      : { choices: [{ message: { content: 'ok' } }] }), { headers: { 'Content-Type': 'application/json' } });
  } });
  h.mountFragment();
  h.api.field('zra-api-model').value = 'model';
  const host = 'https://gateway.example.org';
  for (const [base, endpoint, protocol] of [
    ['/anthropic?foo=1', '/anthropic/v1/messages?foo=1', 'anthropic'],
    ['/v1beta/openai', '/v1beta/openai/chat/completions', 'openai'],
    ['/v2.0/', '/v2.0/chat/completions', 'openai'],
  ]) {
    h.api.field('zra-api-base').value = host + base;
    await h.api.testAPI();
    const { url, headers } = calls.at(-1);
    assert.equal(url, host + endpoint);
    assert.equal('Authorization' in headers, false);
    assert.equal('x-api-key' in headers, false);
    assert.match(h.api.field('zra-api-status').textContent, new RegExp('协议 ' + protocol));
  }
});

test('invalid API probes never send a request', async () => {
  let sent = 0;
  const h = preferences({ fetchImpl: async () => { sent++; } });
  h.mountFragment();
  h.api.field('zra-api-model').value = 'model';
  for (const base of ['file:///tmp', 'missing-scheme.test', 'https://', 'https://bad host.test']) {
    h.api.field('zra-api-base').value = base;
    await h.api.testAPI();
    assert.equal(sent, 0);
    assert.match(h.api.field('zra-api-status').textContent, /Base URL/);
  }
});

test('HTTP 200 login pages and API errors do not pass a connection test even with SSE headers', async () => {
  let response;
  const h = preferences({ fetchImpl: async () => response });
  h.mountFragment();
  h.api.field('zra-api-base').value = 'https://gateway.example.org';
  h.api.field('zra-api-model').value = 'model';
  for (const [type, body] of [
    ['text/html; charset=utf-8', '<html>login</html>'],
    ['application/json', '<html>redirect</html>'],
    ['application/json', '{"error":{"message":"access denied"}}'],
    ['text/event-stream', '<html>login</html>'],
    ['text/event-stream', 'event: error\ndata: {"error":{"message":"access denied"}}\n\n'],
    ['text/event-stream', ': heartbeat\n\ndata: [DONE]\n\n'],
  ]) {
    response = new Response(body, { headers: { 'Content-Type': type } });
    await h.api.testAPI();
    assert.match(h.api.field('zra-api-status').textContent, /失败|无效/);
    assert.ok(response.bodyUsed);
  }
});

test('connection tests and CC Switch imports reject overlapping actions and unlock after failure', async () => {
  let requests = 0, imports = 0, pending;
  const h = preferences({ fetchImpl: () => { requests++; return pending; } });
  h.mountFragment();
  h.mockCCSwitch({});
  h.context.Zotero.File.getContentsAsync = () => { imports++; return pending; };
  h.api.field('zra-api-base').value = 'https://gateway.example.org';
  h.api.field('zra-api-model').value = 'model';
  const actions = ['zra-api-import', 'zra-api-test', 'zra-api-save'];
  for (const start of [() => h.api.testAPI(), () => h.api.importFromCCSwitch()]) {
    let complete;
    pending = new Promise(resolve => { complete = resolve; });
    const running = start();
    const duplicates = [h.api.testAPI(), h.api.importFromCCSwitch()];
    complete(new Response('invalid'));
    assert.ok(actions.every(id => h.api.field(id).disabled));
    await Promise.all([running, ...duplicates]);
    assert.ok(actions.every(id => !h.api.field(id).disabled));
  }
  assert.equal(requests, 1);
  assert.equal(imports, 1);
});
