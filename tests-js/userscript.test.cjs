const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'userscripts', 'zotero-research-webai.user.js'),
  'utf8',
);
const fixtureWindows = new Set();
test.after(() => { for (const window of fixtureWindows) window.close(); });

function setup(url = 'https://gemini.google.com/app', html = '<!doctype html><body></body>', beforeEval) {
  const dom = new JSDOM(html, {
    url,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  fixtureWindows.add(dom.window);
  dom.window.__ZRA_TEST__ = {};
  dom.window.GM_getValue = () => '';
  dom.window.GM_setValue = () => {};
  dom.window.GM_addValueChangeListener = () => {};
  dom.window.GM_registerMenuCommand = () => {};
  dom.window.GM_notification = () => {};
  dom.window.GM_xmlhttpRequest = () => ({ abort: () => {} });
  dom.window.GM_info = { script: { version: 'test' } };
  dom.window.unsafeWindow = dom.window;
  dom.window.TextDecoder = TextDecoder;
  dom.window.TextEncoder = TextEncoder;
  // Parser-only fixtures do not run browser lifecycle timers.
  dom.window.setInterval = () => 0;
  // jsdom lacks DataTransfer; the userscript only needs files/items here.
  dom.window.DataTransfer = class {
    constructor() { this.files = []; this.items = { add: (file) => this.files.push(file) }; }
  };
  dom.window.DragEvent = class extends dom.window.Event {
    constructor(type, init) { super(type, init); this.dataTransfer = init && init.dataTransfer; }
  };
  dom.window.ClipboardEvent = class extends dom.window.Event {
    constructor(type, init) { super(type, init); this.clipboardData = init && init.clipboardData; }
  };
  if (beforeEval) beforeEval(dom.window);
  dom.window.eval(SOURCE);
  dom.window.__ZRA_TEST__.window = dom.window;
  return dom.window.__ZRA_TEST__;
}

test('failure wins over an in-flight snapshot, cancels completion and frees the next poll', async t => {
  const { connector: c, window } = setup();
  t.after(() => window.close());
  const requests = [];
  c.isRunning = c.isConnected = c.supportsOrderedUpdates = true;
  c.currentTaskId = 'first';
  c.accumulatedText = 'partial';
  c.hasLock = () => true;
  let cancelled = 0;
  c.cancelGeminiCompletion = () => { cancelled++; };
  window.GM_xmlhttpRequest = req => {
    req.payload = JSON.parse(req.data);
    requests.push(req);
    return { abort() { req.aborted = true; } };
  };
  const progress = c.performUpdate();
  const failure = c.reportFailure('interrupted');
  c.onNewData('spurious completion', true, 'network');
  reply(requests[1], { ok: true });
  await failure;
  reply(requests[0], { ok: true });
  await progress;
  assert.equal(c.isSendingUpdate, false);
  assert.equal(c.currentTaskId, null);
  assert.equal(requests[0].aborted, true);
  assert.equal(cancelled, 1);
  const updates = requests.map(req => req.payload).filter(p => p.action === 'update');
  assert.equal(updates.length, 2);
  assert.equal(updates[1].updateSequence, 2);
  assert.equal(updates[1].failed, 'interrupted');
  assert.equal(updates[1].text, 'partial');
  void c.startPolling();
  assert.equal(requests.at(-1).payload.action, 'poll');
});

for (const stage of ['fill', 'send', 'throw', 'image']) {
  test('interrupt during ' + stage + ' releases the task exactly once and resumes polling', async t => {
    const { connector: c, window } = setup();
    t.after(() => window.close());
    c.startConnection = () => {};
    c.isRunning = c.isConnected = c.supportsHeartbeat = c.supportsOrderedUpdates = true;
    c.hasLock = () => true;
    const calls = [];
    window.GM_xmlhttpRequest = req => {
      const payload = JSON.parse(req.data);
      calls.push(payload);
      if (payload.action === 'update') { queueMicrotask(() => reply(req, { ok: true })); }
      return { abort() {} };
    };
    const interrupt = () => {
      c.proxy.interrupt(c.currentTaskId, c.captureEpoch);
      if (stage === 'throw') { throw new Error('second failure'); }
      return false;
    };
    const messages = [{ type: 'text', text: 'hello' }];
    if (stage === 'image') { messages.push({ type: 'image', data: 'image' }); }
    c.deliverImages = interrupt;
    c.fillInput = stage === 'send' ? () => true : interrupt;
    c.inputAccepts = () => true;
    c.refillByReplace = () => false;
    c.handleSend = interrupt;
    await c.executeTask({ id: 'failed-' + stage, messages });
    await settleBrowser();
    const updates = calls.filter(p => p.action === 'update');
    assert.equal(updates.length, 1);
    assert.match(updates[0].failed, /中断/);
    assert.equal(updates[0].isDone, true);
    assert.equal(c.lastTask.sendAcknowledged, false);
    assert.equal(c.currentTaskId, null);
    assert.equal(c.isSendingUpdate, false);
    assert.equal(calls.at(-1).action, 'poll');
  });
}

test('a pending terminal update is sent instead of renewing its lease', async t => {
  const { connector: c, window } = setup();
  t.after(() => window.close());
  c.startConnection = () => {};
  c.isRunning = c.isConnected = c.supportsHeartbeat = c.isSendingUpdate = true;
  c.currentTaskId = 'stalled';
  const updates = [];
  window.GM_xmlhttpRequest = req => {
    updates.push(JSON.parse(req.data));
    if (updates.at(-1).heartbeat) { queueMicrotask(() => reply(req, { ok: true })); }
    return { abort() {} };
  };
  c.proxy.interrupt('stalled', c.captureEpoch);
  await c.sendHeartbeat();
  await c.sendHeartbeat();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].isDone, true);
  assert.match(updates[0].failed, /中断/);
  c.resetTaskState();
});

test('empty polls and repeated offers yield to a cancellable delay', async t => {
  const { connector: c, window } = setup();
  t.after(() => window.close());
  c.startConnection = () => {};
  c.isRunning = c.isConnected = true;
  c.hasLock = () => true;
  for (const result of [{}, { offer: 'same' }]) {
    let count = 0;
    window.GM_xmlhttpRequest = req => {
      count++;
      queueMicrotask(() => reply(req, count < 4 ? result : { task: { id: 'overrun' } }));
      return { abort() {} };
    };
    c.executeTask = task => { c.currentTaskId = task.id; };
    await c.startPolling();
    await settleBrowser();
    assert.equal(count, result.offer ? 2 : 1);
    assert.ok(c.pollDelayTimer);
    c.killPoll();
    assert.equal(c.pollDelayTimer, null);
  }
});

test('a permanent relay rejection ends the task without retrying the same invalid snapshot', async t => {
  for (const error of ['INVALID_SEQUENCE', 'TEXT_TOO_LONG']) {
    const { connector: c, window } = setup();
    t.after(() => window.close());
    c.isRunning = c.isConnected = c.supportsOrderedUpdates = true;
    c.currentTaskId = 'rejected';
    c.updateSequence = 12;
    c.accumulatedText = 'received text';
    const payloads = [];
    window.GM_xmlhttpRequest = req => {
      payloads.push(JSON.parse(req.data));
      queueMicrotask(() => reply(req, payloads.length === 1 ? { error } : { ok: true }));
      return { abort() {} };
    };
    await c.performUpdate();
    await settleBrowser();
    assert.equal(c.currentTaskId, null);
    assert.ok(payloads.at(-1).failed);
    if (error === 'INVALID_SEQUENCE') { assert.equal(payloads.at(-1).updateSequence, undefined); }
    assert.ok(payloads.length <= 2);
    assert.ok(!c.cancelUpdateRetry);
  }
});

test('an expired heartbeat reconnects and a recoverable empty one resamples the page', async t => {
  const { connector: c, window } = setup();
  t.after(() => window.close());
  c.startConnection = () => {};
  c.isRunning = c.isConnected = c.supportsHeartbeat = true;
  c.currentTaskId = 'frozen';
  let connections = 0, samples = 0;
  c.handshake = () => { connections++; };
  c.sampleGeminiAnswer = () => { samples++; };
  const results = [{ ok: true, complete: true, recoverable: true }, { error: 'SESSION_EXPIRED' }];
  window.GM_xmlhttpRequest = req => {
    queueMicrotask(() => reply(req, results.shift()));
    return { abort() {} };
  };
  await c.sendHeartbeat();
  await c.sendHeartbeat();
  assert.equal(samples, 1);
  assert.equal(connections, 1);
});

test('ChatGPT DOM prefix cannot regress a network answer and a later network delta can catch up', t => {
  const { connector: c, window } = setup('https://chatgpt.com/');
  t.after(() => window.close());
  c.isRunning = c.isSendingUpdate = true;
  c.currentTaskId = 'race';
  c.onNewData('first sentence. second sentence.', false, 'network');
  c.onNewData('first sentence.', false, 'chatgpt-dom');
  assert.equal(c.accumulatedText, 'first sentence. second sentence.');
  c.onNewData('first sentence. second sentence. third', false, 'chatgpt-dom');
  c.onNewData('first sentence. second sentence. third sentence.', false, 'network');
  assert.equal(c.accumulatedText, 'first sentence. second sentence. third sentence.');
  c.onNewData('correct', false, 'network');
  c.onNewData('correct plus tentative content', false, 'chatgpt-dom');
  c.onNewData('cor', true, 'network');
  assert.equal(c.accumulatedText, 'cor', 'an authoritative final replace must win');
});

test('a short differently formatted ChatGPT DOM completion preserves the network formula and tail', t => {
  const { connector: c, window } = setup('https://chatgpt.com/');
  t.after(() => window.close());
  c.isRunning = c.isSendingUpdate = true;
  c.currentTaskId = 'latex';
  const full = '推导 $\\frac{a}{b}$。\n\n最后的说明。';
  c.onNewData(full, false, 'network');
  c.onNewData('推导 a/b。', true, 'chatgpt-dom');
  assert.equal(c.doneSignal, true);
  assert.equal(c.accumulatedText, full);
  assert.equal(c.lastDataSource, 'network');
});

test('an unacknowledged failure is never sent as success or retried as a second question', async t => {
  const { connector: c, window } = setup();
  t.after(() => window.close());
  c.isRunning = true;
  c.currentTaskId = 'failed-file';
  const updates = [];
  window.GM_xmlhttpRequest = request => {
    updates.push(JSON.parse(request.data));
    queueMicrotask(() => reply(request, {}));
    return { abort() {} };
  };
  await c.reportFailure('upload interrupted');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].failed, 'upload interrupted');
  assert.equal(c.currentTaskId, null);
  assert.equal(c.isSendingUpdate, false);
  assert.ok(!c.cancelUpdateRetry);
});

test('siteConfig routes each supported host', () => {
  const cases = [
    ['https://gemini.google.com/app', 'Gemini'],
    ['https://chat.deepseek.com/', 'DeepSeek'],
    ['https://chatgpt.com/', 'ChatGPT'],
    ['https://www.kimi.com/', 'Kimi'],
    ['https://kimi.moonshot.cn/', 'Kimi'],
    ['https://claude.ai/new', 'Claude'],
    ['https://aistudio.google.com/prompts/new_chat', 'AIStudio'],
  ];
  for (const [url, expected] of cases) {
    const api = setup(url);
    assert.equal(api.siteConfig()?.name, expected, url);
  }
  assert.equal(setup('https://example.com/').siteConfig(), null);
});

test('a claimed question stays bound to the paper even when the site changes route without a reload', () => {
  const { connector, window } = setup('https://gemini.google.com/app/paper-a');
  connector.taskRoute = connector.liveRoute();
  window.history.pushState({}, '', '/app/paper-a/?view=wide#part');
  assert.doesNotThrow(() => connector.checkTaskRoute());
  window.history.pushState({}, '', '/app/paper-b');
  assert.throws(() => connector.checkTaskRoute(), /切换对话/);
});

test('parseChatGPT assembles SSE deltas and honors [DONE]', () => {
  const api = setup();
  const raw = [
    'data: {"message":{"author":{"role":"assistant"},"content":{"content_type":"text","parts":["你好"]},"status":"in_progress"}}',
    'data: {"v":[{"p":"/message/content/parts/0","v":"，继续"}]}',
    'data: {"message":{"author":{"role":"assistant"},"content":{"content_type":"text","parts":["你好，继续"]},"status":"finished_successfully"}}',
    'data: [DONE]',
    '',
  ].join('\n');
  const parsed = api.parseChatGPT(raw);
  assert.equal(parsed.text, '你好，继续');
  assert.equal(parsed.done, true);
});

test('ChatGPT reasoning-message completion is not answer completion', () => {
  const api = setup('https://chatgpt.com/');
  const parsed = api.parseChatGPT('data: ' + JSON.stringify({ message: {
    id: 'thinking', author: { role: 'assistant' }, channel: 'analysis',
    content: { content_type: 'text', parts: ['推理过程，不是最终答案'] },
    status: 'finished_successfully', end_turn: false,
  } }) + '\n\n');
  assert.equal(parsed.text, '');
  assert.equal(parsed.done, false);
  api.window.close();
});

test('ChatGPT compact root snapshots and inherited append paths preserve every fragment', () => {
  const api = setup('https://chatgpt.com/');
  const raw = [
    { v: { message: { id: 'answer', author: { role: 'assistant' }, channel: 'final',
      content: { content_type: 'text', parts: ['第一段'] }, status: 'in_progress' } } },
    { p: '/message/content/parts/0', o: 'append', v: '\n公式：' },
    { v: '\\[x=1\\]' },
    { v: '\n最后的结论。' },
  ].map(value => 'data: ' + JSON.stringify(value) + '\n\n').join('') + 'data: [DONE]\n\n';
  const parsed = api.parseChatGPT(raw);
  assert.equal(parsed.text, '第一段\n公式：\\[x=1\\]\n最后的结论。');
  assert.equal(parsed.done, true);
  api.window.close();
});

test('ChatGPT DOM export preserves list starts, backticks and unique nested table content', t => {
  const { connector: c, window } = setup('https://chatgpt.com/');
  t.after(() => window.close());
  c.currentTaskId = 'export';
  c.isRunning = c.isSendingUpdate = true;
  c.captureChatGPTTurn();
  window.document.body.innerHTML = '<div data-message-author-role="user">question</div>'
    + '<div data-message-author-role="assistant"><ol start="4"><li>one</li><li>two</li></ol>'
    + '<p><code>a`b</code></p><table><tr><td>x</td><td>outer<table><tr><td>inner</td></tr></table></td></tr></table></div>';
  c.sampleChatGPTAnswer();
  assert.match(c.accumulatedText, /4\. one\n5\. two/);
  assert.ok(c.accumulatedText.includes('``a`b``'));
  assert.equal(c.accumulatedText.split('inner').length, 2);
});

test('ChatGPT ignores prepended history and hidden busy icons, restarting stability after blank text', t => {
  const { connector: c, window } = setup('https://chatgpt.com/',
    '<main><div data-message-author-role="user" data-message-id="old">old</div></main>'
    + '<form><textarea id="prompt-textarea"></textarea><i hidden aria-busy="true"></i></form>');
  t.after(() => window.close());
  c.currentTaskId = 'chat';
  c.isRunning = c.isSendingUpdate = true;
  c.captureChatGPTTurn();
  const main = window.document.querySelector('main');
  c.composerWatchScope = () => window.document.querySelector('form');
  main.insertAdjacentHTML('afterbegin', '<div data-message-author-role="user">earlier</div>'
    + '<div data-message-author-role="assistant">ignore</div>');
  c.sampleChatGPTAnswer();
  assert.equal(c.accumulatedText, '');
  main.insertAdjacentHTML('beforeend', '<div data-message-author-role="user">question</div>'
    + '<article><div data-message-author-role="assistant" id="reply">new</div><button aria-label="Copy"></button></article>');
  c.sampleChatGPTAnswer();
  assert.equal(c.accumulatedText, 'new');
  c.chatGPTStableSince -= 2000;
  const answer = main.querySelector('#reply');
  answer.textContent = '';
  c.sampleChatGPTAnswer();
  answer.textContent = 'new';
  c.sampleChatGPTAnswer();
  assert.equal(c.doneSignal, false);
  c.chatGPTStableSince -= 2000;
  c.sampleChatGPTAnswer();
  assert.equal(c.doneSignal, true);
});

test('ChatGPT final DOM is bound to the new turn and preserves math without duplicated glyphs', async (t) => {
  const api = setup('https://chatgpt.com/', '<!doctype html><body><main id="main">'
    + '<article><div data-message-author-role="assistant" data-message-id="old">上一轮旧答案</div><button aria-label="Copy">复制</button></article>'
    + '</main><form><textarea id="prompt-textarea"></textarea></form></body>');
  t.after(() => api.window.close());
  const connector = api.connector;
  connector.isRunning = true;
  connector.currentTaskId = 'math-turn';
  connector.isSendingUpdate = true;
  const intervals = [];
  api.window.setInterval = (...args) => { const timer = setInterval(...args); intervals.push(timer); return timer; };
  api.window.clearInterval = clearInterval;
  t.after(() => intervals.forEach(clearInterval));
  t.after(() => connector.stopDomWatcher());
  connector.startDomWatcher();
  assert.equal(connector.accumulatedText, '', 'old answer must not satisfy a new task');
  const main = api.window.document.getElementById('main');
  const user = api.window.document.createElement('div');
  user.setAttribute('data-message-author-role', 'user'); user.textContent = '请解释公式';
  main.appendChild(user);
  const turn = api.window.document.createElement('article');
  turn.innerHTML = '<div data-message-author-role="assistant" data-message-id="new">'
    + '<p>新答案：<strong>关键公式</strong></p>'
    + '<div data-math-source="\\frac{a}{b}"><span class="katex-display"><span class="katex">'
    + '<span class="katex-html">重复字形ab</span></span></span></div>'
    + '<p>最后的结论。</p></div><button data-testid="copy-turn-action-button">复制</button>';
  main.appendChild(turn);
  const stop = api.window.document.createElement('button');
  stop.setAttribute('aria-label', 'Stop generating'); main.appendChild(stop);
  connector.onNewData('网络只拿到前半段', false, 'network');
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.match(connector.accumulatedText, /\$\$\\frac\{a\}\{b\}\$\$/);
  assert.match(connector.accumulatedText, /最后的结论/);
  assert.doesNotMatch(connector.accumulatedText, /重复字形|上一轮|复制/);
  assert.equal(connector.doneSignal, false, 'a visible stop control vetoes completion');
  stop.remove();
  await new Promise(resolve => setTimeout(resolve, 1700));
  assert.equal(connector.doneSignal, true);
  const md = require('../addon/content/markdown.js');
  const rendered = api.window.document.createElement('div');
  rendered.appendChild(md.renderMarkdown(api.window.document, connector.accumulatedText));
  assert.equal(rendered.querySelectorAll('mfrac').length, 1);
  assert.match(rendered.textContent, /最后的结论/);
});

test('ChatGPT terminal response finishes sidebar rendering without legacy action buttons', async (t) => {
  const api = setup('https://chatgpt.com/', '<body><main></main><form><textarea id="prompt-textarea"></textarea></form></body>');
  t.after(() => api.window.close());
  for (const name of ['relay.js', 'markdown.js', 'panel.js']) {
    api.window.eval(fs.readFileSync(path.join(__dirname, '..', 'addon', 'content', name), 'utf8'));
  }
  const store = api.window.ZoteroResearchRelay.createRelayStore();
  t.after(() => store.destroy());
  const secret = 'chatgpt-completion-fixture';
  store.connect({ sessionSecret: secret, ai: 'ChatGPT', url: 'https://chatgpt.com/', capabilities: ['paper-session-v1'] });
  const events = [];
  store.subscribe(event => events.push(event));
  const host = api.window.document.createElement('aside');
  api.window.document.body.append(host);
  const panel = api.window.ZoteroResearchPanel.mount(host, {
    relay: store, getProvider: () => 'chatgpt', retrieveEvidence: async () => [],
  });
  t.after(() => panel.destroy());
  panel.setContext({ item_key: 'REPRO001', attachment_key: 'PDF00001', library_id: 1, title: 'Completion regression' });
  host.querySelector('[data-testid="webai-chat-input"]').value = '解释表格';
  host.querySelector('[data-testid="webai-chat-send"]').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  const { offer } = await store.poll({ sessionSecret: secret, url: 'https://chatgpt.com/' }, 0);
  const { task } = await store.poll({ sessionSecret: secret, claimId: offer, url: 'https://chatgpt.com/' }, 0);
  assert.ok(task);
  const c = api.connector;
  c.isRunning = true; c.currentTaskId = task.id; c.sessionSecret = secret;
  c.taskStartedAt = Date.now();
  c.captureChatGPTTurn();
  const updates = [];
  api.window.GM_xmlhttpRequest = options => {
    const payload = JSON.parse(options.data);
    updates.push(payload);
    options.onload({ status: 200, responseText: JSON.stringify(store.update(payload)) });
    return { abort() {} };
  };
  api.window.document.querySelector('main').innerHTML = '<div data-message-author-role="user">解释表格</div>'
    + '<section data-turn="assistant"><div><div data-message-author-role="assistant" data-message-id="answer-new">'
    + '<table><tr><th>任务</th><th>数据集</th></tr><tr><td>地震相分类</td><td>Parihaka</td></tr></table>'
    + '<p><strong>完整回答的最后一句。</strong></p></div></div><button aria-label="复制回复">复制</button></section>';
  const raw = 'data: ' + JSON.stringify({ message: {
    id: 'answer-new', author: { role: 'assistant' }, channel: 'final',
    content: { content_type: 'text', parts: ['| 任务 | 数据集 |\n| --- | --- |\n| 地震相分类 | Parihaka |\n\n**完整回答的最后一句。**'] },
    end_turn: true,
  } }) + '\n\ndata: [DONE]\n\n';
  await c.proxy.readStream(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode(raw)); controller.close();
  } }), task.id);
  c.sampleChatGPTAnswer();
  await new Promise(resolve => setTimeout(resolve, 1800));
  c.sampleChatGPTAnswer();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(events.filter(event => event.type === 'answer' && !event.error).length, 1,
    'a terminal current-turn answer must release the sidebar instead of remaining plain pending text');
  assert.equal(c.currentTaskId, null, 'the web connector must return to polling');
  assert.equal(updates.filter(update => update.isDone).length, 1);
  assert.equal(host.querySelectorAll('.zrp-md table').length, 1);
  assert.match(host.querySelector('.zrp-md strong').textContent, /完整回答的最后一句/);
  assert.equal(host.querySelectorAll('.zrp-message-assistant .zrp-hint').length, 0);
  assert.match(host.querySelector('[data-testid="webai-chat-status"]').textContent, /回答已接收/);
});

for (const veto of ['stream', 'request', 'stop', 'busy', 'no-terminal']) {
  test(`ChatGPT action-free completion still waits for ${veto}`, (t) => {
    const api = setup('https://chatgpt.com/', '<body><main></main><form><textarea id="prompt-textarea"></textarea></form></body>');
    t.after(() => api.window.close());
    const c = api.connector;
    c.isRunning = true; c.currentTaskId = 'completion-veto'; c.isSendingUpdate = true;
    c.captureChatGPTTurn();
    api.window.document.querySelector('main').innerHTML = '<div data-message-author-role="user">Q</div>'
      + '<section data-turn="assistant"><div data-message-author-role="assistant"><p>回答尚未结束</p></div></section>';
    c.chatGPTTransportDone = veto !== 'no-terminal';
    if (veto === 'stream') c.proxy.activeStreams.set(c.currentTaskId, 1);
    if (veto === 'request') c.proxy.activeRequests.set(c.currentTaskId, 1);
    if (veto === 'stop') api.window.document.querySelector('form').insertAdjacentHTML('beforeend', '<button data-testid="stop-button">停止生成</button>');
    if (veto === 'busy') api.window.document.querySelector('form').setAttribute('aria-busy', 'true');
    c.sampleChatGPTAnswer();
    c.chatGPTStableSince = Date.now() - 5000;
    c.sampleChatGPTAnswer();
    assert.equal(c.doneSignal, false, `${veto} must veto completion even after a terminal frame`);
  });
}

test('ChatGPT completed DOM recognizes localized actions in the current turn wrapper', (t) => {
  const api = setup('https://chatgpt.com/', '<body><main></main><form><textarea id="prompt-textarea"></textarea></form></body>');
  t.after(() => api.window.close());
  const c = api.connector;
  c.isRunning = true; c.currentTaskId = 'localized-actions'; c.isSendingUpdate = true;
  c.captureChatGPTTurn();
  api.window.document.querySelector('main').innerHTML = '<div data-message-author-role="user">Q</div>'
    + '<section data-turn="assistant"><div><div data-message-author-role="assistant"><p>DOM 回退的完整结论。</p></div></div>'
    + '<button aria-label="复制回复">复制</button><button aria-label="不喜欢此回复">不喜欢</button></section>';
  c.sampleChatGPTAnswer();
  c.chatGPTStableSince = Date.now() - 5000;
  c.sampleChatGPTAnswer();
  assert.equal(c.doneSignal, true, 'localized current-turn controls must complete DOM fallback without a captured network stream');
  assert.match(c.accumulatedText, /完整结论/);
});

test('a new ChatGPT request invalidates the previous transport terminal', (t) => {
  const api = setup('https://chatgpt.com/');
  t.after(() => api.window.close());
  const c = api.connector;
  c.currentTaskId = 'continued-answer'; c.chatGPTTransportDone = true;
  const release = c.proxy.beginRequest(c.currentTaskId);
  assert.equal(c.chatGPTTransportDone, false, 'a follow-up stream must not reuse a previous message terminal');
  release();
});

for (const layout of ['missing-user', 'missing-assistant', 'stale-ui']) {
  test(`ChatGPT network terminal completes independently of ${layout}`, (t) => {
    let worker;
    const wakeups = [];
    const api = setup('https://chatgpt.com/', '<body><main><article><div data-message-author-role="user" data-message-id="old-user">旧问题</div>'
      + '<div data-message-author-role="assistant" data-message-id="old-answer">旧答案</div></article></main>'
      + '<form><textarea id="prompt-textarea"></textarea></form></body>', window => {
      window.URL.createObjectURL = () => 'blob:timer'; window.URL.revokeObjectURL = () => {};
      window.Worker = class { constructor() { worker = this; } postMessage(message) { wakeups.push(message); } };
    });
    t.after(() => api.window.close());
    const c = api.connector;
    c.isRunning = true; c.currentTaskId = 'network-terminal'; c.isSendingUpdate = true;
    c.captureChatGPTTurn();
    if (layout !== 'missing-user') api.window.document.querySelector('main').insertAdjacentHTML('beforeend', '<div data-message-author-role="user">新问题</div>');
    if (layout !== 'missing-assistant') api.window.document.querySelector('main').insertAdjacentHTML('beforeend', '<article><div data-message-author-role="assistant">页面滞留的前半段</div></article>');
    if (layout === 'stale-ui') api.window.document.querySelector('form').insertAdjacentHTML('beforeend', '<div aria-busy="true"></div><button data-testid="stop-button">停止生成</button>');
    const release = c.proxy.beginRequest(c.currentTaskId);
    const full = '**网络完整回答**\n\n| 任务 | 数据集 |\n| --- | --- |\n| 地震相分类 | Parihaka |\n\n最后的结论。';
    const raw = 'data: ' + JSON.stringify({ message: {
      id: 'current-answer', author: { role: 'assistant' }, channel: 'final', recipient: 'all',
      content: { content_type: 'text', parts: [full] }, end_turn: true,
    } }) + '\n\ndata: [DONE]\n\n';
    c.proxy.handleCapture(raw, c.currentTaskId);
    c.sampleChatGPTAnswer();
    const completion = wakeups.findLast(message => message.ms === 1500);
    assert.ok(completion, 'a terminal answer must schedule completion without requiring a DOM user boundary');
    worker.onmessage({ data: completion.id });
    assert.equal(c.doneSignal, true, 'completed answer must not remain pending because the page DOM is unavailable or stale');
    assert.equal(c.accumulatedText, full, 'final network text must retain the answer tail despite partial DOM');
    release();
  });
}

test('ChatGPT terminal completion is cancelled by a new request or task reset', (t) => {
  let worker;
  const wakeups = [];
  const api = setup('https://chatgpt.com/', '<body></body>', window => {
    window.URL.createObjectURL = () => 'blob:timer'; window.URL.revokeObjectURL = () => {};
    window.Worker = class { constructor() { worker = this; } postMessage(message) { wakeups.push(message); } };
  });
  t.after(() => api.window.close());
  const c = api.connector;
  c.isRunning = true; c.currentTaskId = 'continuation'; c.isSendingUpdate = true;
  const first = c.proxy.beginRequest(c.currentTaskId);
  const raw = 'data: ' + JSON.stringify({ message: { author: { role: 'assistant' }, channel: 'final',
    content: { content_type: 'text', parts: ['第一条响应'] }, end_turn: true } }) + '\n\ndata: [DONE]\n\n';
  c.proxy.handleCapture(raw, c.currentTaskId, first.captureEpoch);
  const pending = wakeups.findLast(message => message.ms === 1500);
  assert.ok(pending);
  const second = c.proxy.beginRequest(c.currentTaskId);
  worker.onmessage({ data: pending.id });
  assert.equal(c.doneSignal, false);
  c.proxy.handleCapture(raw, c.currentTaskId, first.captureEpoch);
  assert.equal(c.chatGPTTransportDone, false, 'a late terminal from the superseded stream must not finish the new request');
  c.proxy.handleCapture(raw, c.currentTaskId, second.captureEpoch);
  const next = wakeups.findLast(message => message.ms === 1500);
  assert.notEqual(next.id, pending.id);
  c.resetTaskState('cancelled');
  worker.onmessage({ data: next.id });
  assert.equal(c.doneSignal, false);
  assert.equal(c.currentTaskId, null);
  first(); second();
});

for (const ending of ['late-tail', 'closed-transport']) {
  test(`ChatGPT message end waits for the stream terminal or ${ending}`, (t) => {
    let worker;
    const wakeups = [];
    const api = setup('https://chatgpt.com/', '<body></body>', window => {
      window.URL.createObjectURL = () => 'blob:timer'; window.URL.revokeObjectURL = () => {};
      window.Worker = class { constructor() { worker = this; } postMessage(message) { wakeups.push(message); } };
    });
    t.after(() => api.window.close());
    const c = api.connector;
    c.isRunning = true; c.currentTaskId = 'message-end'; c.isSendingUpdate = true;
    const release = c.proxy.beginRequest(c.currentTaskId);
    const frame = text => 'data: ' + JSON.stringify({ message: {
      author: { role: 'assistant' }, channel: 'final', end_turn: true,
      content: { content_type: 'text', parts: [text] },
    } }) + '\n\n';
    c.proxy.handleCapture(frame('回答前半段'), c.currentTaskId, release.captureEpoch);
    assert.equal(wakeups.some(message => message.ms === 1500), false,
      'a message end with a live response must not schedule early completion');
    let expected = '回答前半段';
    if (ending === 'late-tail') {
      expected += '\n最终结论。';
      c.proxy.handleCapture(frame(expected) + 'data: [DONE]\n\n', c.currentTaskId, release.captureEpoch);
    } else release();
    const completion = wakeups.findLast(message => message.ms === 1500);
    assert.ok(completion, 'an explicit stream terminal or a closed message-ended transport must finish');
    worker.onmessage({ data: completion.id });
    assert.equal(c.doneSignal, true);
    assert.equal(c.accumulatedText, expected);
    release();
  });
}

test('parseChatGPT treats the latest message snapshot as authoritative', () => {
  const api = setup('https://chatgpt.com/');
  const raw = [
    `data: ${JSON.stringify({
      message: {
        author: { role: 'assistant' },
        content: { content_type: 'text', parts: ['完整回答第一段\n第二段及结尾'] },
        status: 'in_progress',
      },
    })}`,
    `data: ${JSON.stringify({
      message: {
        author: { role: 'assistant' },
        content: { content_type: 'text', parts: ['完整回答第一段'] },
        status: 'in_progress',
      },
    })}`,
    'data: [DONE]',
    '',
  ].join('\n');

  const parsed = api.parseChatGPT(raw);
  assert.equal(parsed.text, '完整回答第一段');
  assert.equal(parsed.done, true);
});

test('parseChatGPT append patches preserve repeated deltas', () => {
  const api = setup('https://chatgpt.com/');
  const raw = [
    `data: ${JSON.stringify({ v: [{ p: '/message/content/parts/0', o: 'append', v: 'ha' }] })}`,
    `data: ${JSON.stringify({ v: [{ p: '/message/content/parts/0', o: 'append', v: 'ha' }] })}`,
    `data: ${JSON.stringify({ v: [{ p: '/message/content/parts/0', o: 'append', v: 'a' }] })}`,
    `data: ${JSON.stringify({ v: [{ p: '/message/content/parts/0', o: 'append', v: 'a' }] })}`,
    'data: [DONE]',
    '',
  ].join('\n');

  assert.equal(api.parseChatGPT(raw).text, 'hahaaa');
});

test('parseChatGPT applies replace and append patch operations', () => {
  const api = setup('https://chatgpt.com/');
  const raw = [
    `data: ${JSON.stringify({ v: [{ p: '/message/content/parts/0', o: 'replace', v: '替换后的正文' }] })}`,
    `data: ${JSON.stringify({ v: [{ p: '/message/content/parts/0', o: 'append', v: '，还有结尾' }] })}`,
    `data: ${JSON.stringify({ done: true })}`,
    '',
  ].join('\n');

  const parsed = api.parseChatGPT(raw);
  assert.equal(parsed.text, '替换后的正文，还有结尾');
  assert.equal(parsed.done, true);
});

test('parseChatGPT remove patch clears the target before reading its value', () => {
  const api = setup('https://chatgpt.com/');
  const raw = [
    `data: ${JSON.stringify({ v: [{ p: '/message/content/parts/0', o: 'replace', v: '正文' }] })}`,
    `data: ${JSON.stringify({ v: [{ p: '/message/content/parts/0', o: 'remove' }] })}`,
    'data: [DONE]',
    '',
  ].join('\n');

  assert.equal(api.parseChatGPT(raw).text, '');
});

test('parseChatGPT removes internal citation markers from the visible answer', () => {
  const api = setup();
  const puaStart = String.fromCodePoint(0xE200);
  const puaSeparator = String.fromCodePoint(0xE202);
  const puaEnd = String.fromCodePoint(0xE201);
  const raw = [
    `data: ${JSON.stringify({
      message: {
        author: { role: 'assistant' },
        content: {
          content_type: 'text',
          parts: [
            `先看结论${puaStart}filecite${puaSeparator}turn0file0${puaEnd}，然后说明`
              + `${puaStart}felicite${puaSeparator}return0file0${puaSeparator}L97-L108${puaEnd}。`,
          ],
        },
        status: 'finished_successfully',
      },
    })}`,
    'data: [DONE]',
    '',
  ].join('\n');

  const parsed = api.parseChatGPT(raw);
  assert.equal(parsed.text, '先看结论，然后说明。');
  assert.doesNotMatch(parsed.text, /filecite|felicite|return0file0|turn0file0/);
});

test('ChatGPT citation cleanup preserves unrelated PUA and removes incomplete markers', () => {
  const api = setup('https://chatgpt.com/');
  const puaStart = String.fromCodePoint(0xE200);
  const puaSeparator = String.fromCodePoint(0xE202);
  const puaEnd = String.fromCodePoint(0xE201);
  const ordinaryPua = String.fromCodePoint(0xE900);
  const marker = `${puaStart}filecite${puaSeparator}turn0file0${puaEnd}`;

  assert.equal(
    api.stripChatGPTInternalCitations(`前${ordinaryPua}中${marker}后`),
    `前${ordinaryPua}中后`,
  );
  assert.equal(
    api.stripChatGPTInternalCitations(`前${puaStart}filecite${puaSeparator}turn0file后`),
    '前后',
  );
  assert.equal(api.stripChatGPTInternalCitations('前filecite turn0file后'), '前后');
  assert.equal(api.stripChatGPTInternalCitations('普通 cite 文字'), '普通 cite 文字');
});

test('ChatGPT common relay boundary also removes citations from DOM fallback text', () => {
  const api = setup('https://chatgpt.com/');
  const connector = api.connector;
  const start = String.fromCodePoint(0xE200);
  const separator = String.fromCodePoint(0xE202);
  const end = String.fromCodePoint(0xE201);
  const marker = `${start}filecite${separator}turn0file0${separator}L86-L107${end}`;
  connector.isRunning = true;

  connector.onNewData(`这里的 PDF 第1页）${marker}\n\n具体来说，这是虚拟仪器。`, false);

  assert.equal(connector.accumulatedText, '这里的 PDF 第1页）\n\n具体来说，这是虚拟仪器。');
});

test('parseDeepSeek separates THINK and RESPONSE blocks', () => {
  const api = setup();
  const raw = [
    'data: {"v":[{"type":"THINK","content":"推理中"}]}',
    'data: {"v":[{"type":"RESPONSE","content":"答案"}]}',
    'data: {"v":[{"type":"RESPONSE","content":"第二段"}]}',
    '',
  ].join('\n');
  const parsed = api.parseDeepSeek(raw);
  assert.equal(parsed.text, '<think>推理中</think>\n答案第二段');
});

test('DeepSeek preserves every fragment and empty answer starts across metadata frames', () => {
  const api = setup('https://chat.deepseek.com/');
  const frames = [
    { v: { response: { fragments: [
      { type: 'THINK', content: '先分析。' },
      { type: 'RESPONSE', content: '' },
    ] } } },
    { p: 'response/fragments/-1/content', o: 'APPEND', v: '第一段。\n\n' },
    { response_message_id: 2 },
    { v: '第二段。\n\n' },
    { p: 'response/fragments', o: 'APPEND', v: [
      { type: 'RESPONSE', content: '公式：$x^2$\n\n' },
      { type: 'RESPONSE', content: '最后一段。' },
    ] },
  ];
  const raw = frames.map(frame => 'data: ' + JSON.stringify(frame)).join('\n') + '\n';
  assert.equal(api.parseDeepSeek(raw).text,
    '<think>先分析。</think>\n第一段。\n\n第二段。\n\n公式：$x^2$\n\n最后一段。');
});

test('DeepSeek applies batched relative patches and inherited batches without leaking control values', () => {
  const api = setup('https://chat.deepseek.com/');
  const frames = [
    { v: { response: { fragments: [{ type: 'RESPONSE', content: '第一段。' }] } } },
    { p: 'response', o: 'BATCH', v: [
      { p: 'accumulated_token_usage', v: 20 },
      { p: 'fragments', o: 'APPEND', v: [
        { type: 'RESPONSE', content: '\n\n第二段。' },
        { type: 'RESPONSE', content: '' },
      ] },
      { p: 'fragments/-1', o: 'BATCH', v: [
        { p: 'content', o: 'APPEND', v: '\n\n第三段。' },
        { p: 'status', o: 'SET', v: 'FINISHED' },
      ] },
    ] },
    // The parent BATCH path/operation, not its last nested child, is inherited.
    { v: [{ p: 'fragments/-2/content', o: 'APPEND', v: '补充。' }] },
    { p: 'response/fragments/-1/content', o: 'APPEND', v: '结尾。' },
    { p: 'response/status', o: 'SET', v: 'FINISHED' },
    { v: 'not answer text' },
  ];
  const raw = frames.map(frame => 'data: ' + JSON.stringify(frame)).join('\n');
  assert.equal(api.parseDeepSeek(raw).text, '第一段。\n\n第二段。补充。\n\n第三段。结尾。');
});

test('DeepSeek snapshots and SET corrections replace rather than duplicate or retain old text', () => {
  const api = setup('https://chat.deepseek.com/');
  const frames = [
    { v: { response: { fragments: [{ type: 'RESPONSE', content: '较长但错误的草稿。' }] } } },
    { p: 'response/fragments/0/content', o: 'SET', v: '正确。' },
    { p: 'response/fragments/0/content', o: 'APPEND', v: '好' },
    { v: '好' },
    { v: { response: { fragments: [{ type: 'RESPONSE', content: '正确。好好' }] } } },
    { p: 'response/fragments', o: 'APPEND', v: [{ type: 'RESPONSE', content: '尾段。' }] },
    { p: 'response/fragments/1', o: 'SET', v: { type: 'RESPONSE', content: '修正的尾段。' } },
  ];
  const raw = frames.map(frame => 'data: ' + JSON.stringify(frame)).join('\n');
  assert.equal(api.parseDeepSeek(raw).text, '正确。好好修正的尾段。');
});

test('DeepSeek preserves direct response content and does not append statuses or search metadata', () => {
  const api = setup('https://chat.deepseek.com/');
  const frames = [
    { v: { response: { content: '', fragments: [], status: 'WIP' } } },
    { p: 'response/content', o: 'APPEND', v: '开头。\n\n' },
    { v: '中间。' },
    { p: 'response', o: 'BATCH', v: [
      { p: 'content', o: 'APPEND', v: '\n\n结尾。' },
      { p: 'accumulated_token_usage', v: 30 },
      { p: 'status', v: 'FINISHED' },
    ] },
  ];
  const raw = frames.map(frame => 'data: ' + JSON.stringify(frame)).join('\n');
  assert.equal(api.parseDeepSeek(raw).text, '开头。\n\n中间。\n\n结尾。');
  assert.equal(api.parseDeepSeek('data: ' + JSON.stringify({ v: { response: { fragments: [
    { type: 'SEARCH', content: '搜索状态，不是正文' },
    { type: 'RESPONSE', content: '正文' },
  ] } } })).text, '正文');
});

test('DeepSeek keeps incomplete final frames pending until their remaining bytes arrive', () => {
  const api = setup('https://chat.deepseek.com/');
  const first = 'data: ' + JSON.stringify({ v: [{ type: 'RESPONSE', content: '完整前段。' }] }) + '\r\n\r\n';
  const final = 'data: ' + JSON.stringify({ p: 'response/fragments/-1/content', o: 'APPEND', v: '\n末段：中文 🌍 $\\alpha$' });
  const partial = first + final.slice(0, -5);
  assert.equal(api.parseDeepSeek(partial).text, '完整前段。');
  assert.equal(api.parseDeepSeek(first + final + '\r\n\r\n').text, '完整前段。\n末段：中文 🌍 $\\alpha$');
});

test('parseKimi collects text blocks and explicit done frame', () => {
  const api = setup();
  const raw = [
    'data: {"block":{"text":{"content":"部分"}}}',
    'data: {"block":{"text":{"content":"部分答案"}}}',
    'data: {"done":true}',
    '',
  ].join('\n');
  const parsed = api.parseKimi(raw);
  assert.equal(parsed.text, '部分答案');
  assert.equal(parsed.done, true);
});

test('parseClaude concatenates content_block_delta', () => {
  const api = setup();
  const raw = [
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"Cla"}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"ude"}}',
    '',
  ].join('\n');
  assert.equal(api.parseClaude(raw).text, 'Claude');
});

test('parseGemini extracts response text and terminal frame', () => {
  const api = setup();
  // Frame shape: record[2] parses to inner; inner[4][0] = result;
  // result[1][0] = response text; result[37][0][0] = think text.
  const result = [];
  result[1] = ['回答正文'];
  result[37] = [['思考']];
  const inner = [];
  inner[4] = [result];
  const payload = JSON.stringify([['wrb.fr', null, JSON.stringify(inner)]]);
  const raw = `)]}\'\n\n${payload.length}\n${payload}\n10\n[["e",10,null,null,null]]\n`;
  const parsed = api.parseGemini(raw);
  assert.equal(parsed.text, '<think>思考</think>\n回答正文');
  assert.equal(parsed.done, true);
});

function geminiWire(text, done = false, candidateState) {
  const result = []; result[1] = [text];
  if (candidateState !== undefined) result[8] = [candidateState];
  const inner = []; inner[4] = [result];
  return JSON.stringify([['wrb.fr', null, JSON.stringify(inner)]]) + (done ? '\n[["e",10,null]]' : '');
}

test('an unfinished large Gemini frame is scanned once, not restarted at every bracket in its text', (t) => {
  const api = setup();
  t.after(() => api.window.close());
  const prefix = geminiWire('第一句。') + '\n';
  const complete = geminiWire('知识沉淀：' + '['.repeat(1000) + '长公式与推导。'.repeat(20000), true);
  const partial = prefix + complete.slice(0, -45);
  const original = api.window.String.prototype.indexOf;
  let scans = 0;
  api.window.String.prototype.indexOf = function (needle, from) {
    if (needle === '[' && this.length === partial.length) scans++;
    return original.call(this, needle, from);
  };
  const start = performance.now();
  const parsed = api.parseGemini(partial);
  t.diagnostic('partial chars=' + partial.length + ', search restarts=' + scans + ', milliseconds=' + Math.round(performance.now() - start));
  assert.equal(parsed.text, '第一句。');
  assert.equal(parsed.done, false);
  assert.ok(scans <= 3, 'incomplete outer frame must wait for more bytes, not rescan nested text: ' + scans);
  const final = api.parseGemini(prefix + complete);
  assert.ok(final.text.endsWith('长公式与推导。'));
  assert.equal(final.done, true);
});

test('partial Gemini frames remain pending and malformed closed frames do not swallow the next answer', (t) => {
  const api = setup();
  t.after(() => api.window.close());
  const partial = geminiWire('已收到的正文') + '\n[["wrb.fr",null,"an unfinished string with [[1,2]] and [[[3]]';
  const parsed = api.parseGemini(partial);
  assert.equal(parsed.text, '已收到的正文');
  assert.equal(parsed.done, false);
  // Malformed *closed* frame does not prevent parsing the next complete one.
  assert.equal(api.parseGemini('[invalid]\n' + geminiWire('有效正文', true)).text, '有效正文');
});

test('completed task timing survives subsequent idle polls in the exported diagnostic', (t) => {
  const api = setup();
  t.after(() => api.window.close());
  const c = api.connector;
  c.currentTaskId = 'timing'; c.lastTask = { id: 'timing', capturedChars: 100 };
  c.recordDiagnostic('answer-progress');
  c.recordDiagnostic('update-response');
  c.currentTaskId = null;
  for (let index = 0; index < 30; index++) c.recordDiagnostic('poll-response');
  const report = c.diagnosticReport();
  assert.deepEqual(Array.from(report.lastTask.timeline, event => event.event), ['answer-progress', 'update-response']);
  assert.ok(!report.recentRuntimes[0].events.some(event => event.event === 'answer-progress'));
});

function backgroundGemini(t) {
  let worker;
  const wakeups = [];
  const api = setup('https://gemini.google.com/app', '<body></body>', window => {
    window.URL.createObjectURL = () => 'blob:worker-fixture';
    window.Worker = class {
      constructor() { worker = this; }
      postMessage(message) { wakeups.push(message); }
    };
    Object.defineProperty(window.document, 'visibilityState', { get: () => 'hidden' });
    Object.defineProperty(window.document, 'hidden', { get: () => true });
  });
  t.after(() => api.window.close());
  const c = api.connector;
  c.currentTaskId = 'background-gemini'; c.isRunning = true; c.isSendingUpdate = true;
  c.captureGeminiTurn();
  api.window.document.body.insertAdjacentHTML('beforeend', '<user-query>解释公式</user-query>'
    + '<model-response><message-content>第一句。</message-content><div aria-busy="true"></div></model-response>'
    + '<button aria-label="Stop generating">Stop</button>');
  c.sampleGeminiAnswer();
  return { api, c, wakeups, wake: message => worker.onmessage({ data: message.id }) };
}

test('background Gemini streams past its frozen first DOM sentence without foregrounding', (t) => {
  const { api, c } = backgroundGemini(t);
  const full = '第一句。\n\\[\\frac{a}{b}\\]\n最后一段结论。';
  c.proxy.handleCapture(geminiWire(full), c.currentTaskId);
  assert.equal(c.accumulatedText, full, 'network progress must not wait for a DOM repaint');
  c.sampleGeminiAnswer();
  assert.equal(c.accumulatedText, full, 'stale DOM cannot overwrite newer network text');
  assert.equal(c.doneSignal, false, 'partial response is not completion');
  assert.equal(api.window.document.querySelector('message-content').textContent, '第一句。');
});

test('page resume immediately samples the current long answer and retains lifecycle evidence without replay', (t) => {
  const { api, c } = backgroundGemini(t);
  c.lastTask = { id: c.currentTaskId };
  const id = c.currentTaskId;
  api.window.document.dispatchEvent(new api.window.Event('freeze'));
  const full = '第一句。\n知识沉淀的后续结论。';
  api.window.document.querySelector('message-content').textContent = full;
  api.window.document.dispatchEvent(new api.window.Event('resume'));
  assert.equal(c.accumulatedText, full);
  assert.equal(c.currentTaskId, id);
  assert.equal(c.doneSignal, false, 'resume does not claim completion without terminal evidence');
  const report = c.diagnosticReport();
  assert.equal(report.lifecycle.frozen, false);
  assert.deepEqual(Array.from(report.lifecycle.events, entry => entry.event), ['freeze', 'resume']);
  const stored = c.readDiagnosticHistory()[0];
  assert.equal(stored.lifecycle.events.at(-1).event, 'resume');
  assert.ok(!JSON.stringify(stored).includes(full), 'diagnostics store timing, not the answer body');
});

test('Gemini forwards a newer visible answer while a network snapshot is still behind', (t) => {
  const { api, c } = backgroundGemini(t);
  c.proxy.handleCapture(geminiWire('第一句。'), c.currentTaskId);
  const full = '第一句。接下来的解释已经在网页显示，但网络快照尚未追上。';
  api.window.document.querySelector('message-content').textContent = full;
  c.sampleGeminiAnswer();
  assert.equal(c.accumulatedText, full, 'available page text must not wait for the next network snapshot');
  assert.equal(c.doneSignal, false, 'more text alone does not mean completion');
  c.proxy.handleCapture(geminiWire('第一句。接下来的解释'), c.currentTaskId);
  assert.equal(c.accumulatedText, full, 'a lagging prefix must not roll back displayed text');
  c.proxy.handleCapture(geminiWire(full + '现在网络也继续了。'), c.currentTaskId);
  assert.equal(c.accumulatedText, full + '现在网络也继续了。');
  c.sampleGeminiAnswer();
  assert.equal(c.accumulatedText, full + '现在网络也继续了。', 'source arbitration works in both directions');
});

test('Gemini accepts DOM extensions across whitespace and a separate network thinking block', (t) => {
  const { api, c } = backgroundGemini(t);
  const result = []; result[1] = ['第一句。\n\n已有解释。']; result[37] = [['推理过程']];
  const inner = []; inner[4] = [result];
  c.proxy.handleCapture(JSON.stringify([['wrb.fr', null, JSON.stringify(inner)]]), c.currentTaskId);
  const full = '第一句。\n已有解释。\n新的一段内容。';
  api.window.document.querySelector('message-content').textContent = full;
  c.sampleGeminiAnswer();
  assert.equal(c.accumulatedText, full);
  assert.equal(c.doneSignal, false);
});

test('Gemini still accepts network corrections and a shorter terminal answer after a DOM extension', (t) => {
  const { api, c, wakeups, wake } = backgroundGemini(t);
  c.proxy.handleCapture(geminiWire('第一句。'), c.currentTaskId);
  api.window.document.querySelector('message-content').textContent = '第一句。网页提前显示的解释。';
  c.sampleGeminiAnswer();
  assert.equal(c.accumulatedText, '第一句。网页提前显示的解释。');
  c.proxy.handleCapture(geminiWire('更正：这是新的解释。'), c.currentTaskId);
  assert.equal(c.accumulatedText, '更正：这是新的解释。', 'not a choose-longest policy');
  api.window.document.querySelector('message-content').textContent += '过时的后续内容。';
  c.sampleGeminiAnswer();
  assert.equal(c.accumulatedText, '更正：这是新的解释。', 'an incompatible DOM answer cannot override a correction');
  c.proxy.handleCapture(geminiWire('结论。', true), c.currentTaskId);
  const completion = wakeups.findLast(message => message.ms === 3500);
  assert.ok(completion);
  wake(completion);
  assert.equal(c.accumulatedText, '结论。');
  assert.equal(c.doneSignal, true);
});

test('Gemini completes the latest final candidate while HTTP stays open; duplicate frames do not postpone it', t => {
  const { c, wakeups, wake } = backgroundGemini(t);
  const id = c.currentTaskId;
  const old = c.proxy.beginRequest(id);
  const current = c.proxy.beginRequest(id);
  const capture = (text, state, request) => c.proxy.handleCapture(geminiWire(text, false, state), id, request.captureEpoch);
  capture('旧请求。', 2, old);
  capture('半句', 1, current);
  assert.equal(wakeups.some(msg => msg.ms === 3500), false);
  capture('第一版结尾。', 2, current);
  const first = wakeups.find(msg => msg.ms === 3500);
  assert.ok(first);
  capture('修订中的答案', 1, current);
  wake(first);
  assert.equal(c.doneSignal, false);
  capture('完整修订。', 2, current);
  const final = wakeups.filter(msg => msg.ms === 3500).at(-1);
  capture('完整修订。', 2, current);
  wake(final);
  assert.equal(c.doneSignal, true);
  assert.equal(c.accumulatedText, '完整修订。');
  current(); old();
});

test('background Gemini completes on terminal plus closed transport using the worker, not stale UI', (t) => {
  const { c, wakeups, wake } = backgroundGemini(t);
  const release = c.proxy.beginRequest(c.currentTaskId);
  const full = '第一句。\n最终回答。';
  c.proxy.handleCapture(geminiWire(full, true), c.currentTaskId);
  assert.equal(c.doneSignal, false, 'must wait until transport actually closes');
  release();
  const completion = wakeups.find(message => message.ms === 3500);
  assert.ok(completion, 'network completion must be paced independently of page timers');
  wake(completion);
  assert.equal(c.doneSignal, true);
  assert.equal(c.accumulatedText, full);
});

test('Gemini captures the page XMLHttpRequest when the userscript sandbox has a different constructor', async (t) => {
  let PageXHR;
  const api = setup('https://gemini.google.com/app', '<!doctype html><body></body>', window => {
    PageXHR = class extends window.EventTarget {
      open() {}
      complete(text) {
        this.dispatchEvent(new window.Event('loadstart'));
        this.readyState = 4; this.responseText = text;
        this.dispatchEvent(new window.Event('readystatechange'));
        this.dispatchEvent(new window.Event('loadend'));
      }
    };
    window.unsafeWindow = { XMLHttpRequest: PageXHR };
  });
  t.after(() => api.window.close());
  const connector = api.connector;
  connector.isRunning = true; connector.currentTaskId = 'page-realm'; connector.isSendingUpdate = true;
  const result = []; result[1] = ['网页已经完整回答，侧栏必须收到。'];
  const inner = []; inner[4] = [result];
  const xhr = new PageXHR();
  xhr.open('POST', '/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate');
  xhr.complete(JSON.stringify([['wrb.fr', null, JSON.stringify(inner)]]) + '\n[["e",10,null,null,null]]');
  assert.equal(connector.accumulatedText, '网页已经完整回答，侧栏必须收到。');
  assert.equal(connector.doneSignal, false, 'wait for the post-transport quiet window');
  assert.equal(connector.proxy.activeRequests.size, 0);
  await new Promise(resolve => setTimeout(resolve, 3600));
  assert.equal(connector.doneSignal, true);
});

test('long Gemini XHR progress grows the answer before readyState changes or DOM repaints', (t) => {
  let PageXHR;
  const api = setup('https://gemini.google.com/app', '<!doctype html><body></body>', window => {
    PageXHR = class extends window.EventTarget { open() {} };
    window.unsafeWindow = { XMLHttpRequest: PageXHR };
  });
  t.after(() => api.window.close());
  const c = api.connector;
  c.isRunning = true; c.currentTaskId = 'long-distill'; c.isSendingUpdate = true;
  const xhr = new PageXHR();
  xhr.open('POST', '/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate');
  xhr.dispatchEvent(new api.window.Event('loadstart'));
  xhr.readyState = 3; xhr.responseText = geminiWire('第一句。');
  xhr.dispatchEvent(new api.window.Event('readystatechange'));
  assert.equal(c.accumulatedText, '第一句。');
  const full = '第一句。\n' + '沉淀知识及推导。\n'.repeat(1000) + '最终结论';
  xhr.responseText += '\n' + geminiWire(full);
  xhr.dispatchEvent(new api.window.Event('progress'));
  assert.equal(c.accumulatedText.length, full.length, 'stream progress must not depend on DOM visibility or a readyState transition');
  assert.ok(c.accumulatedText === full);
  assert.equal(c.doneSignal, false);
  xhr.readyState = 4;
  xhr.dispatchEvent(new api.window.Event('loadend'));
  assert.equal(c.proxy.activeRequests.size, 0);
});

test('background Gemini pauses, new requests and cancellation cannot finish an old response', (t) => {
  const { c, wakeups, wake } = backgroundGemini(t);
  c.proxy.handleCapture(geminiWire('第一句。中间部分。'), c.currentTaskId);
  c.proxy.scheduleIdle(c.currentTaskId);
  assert.equal(wakeups.some(message => message.ms === 3500), false, 'no terminal: do not complete on idle');
  c.proxy.handleCapture(geminiWire('第一句。第一条流结束。', true), c.currentTaskId);
  const stale = wakeups.find(message => message.ms === 3500);
  assert.ok(stale);
  const release = c.proxy.beginRequest(c.currentTaskId);
  wake(stale);
  assert.equal(c.doneSignal, false, 'a following request cancels the earlier completion');
  c.proxy.handleCapture(geminiWire('第一句。第二条流的最终答案。', true), c.currentTaskId);
  release();
  const next = wakeups.filter(message => message.ms === 3500).at(-1);
  c.resetTaskState('cancelled');
  c.currentTaskId = 'next-task';
  wake(next);
  assert.equal(c.accumulatedText, '');
  assert.equal(c.doneSignal, false, 'old completion must not end the next question');
});

test('background Gemini retry uses the worker and transmits the latest text once', async (t) => {
  const { api, c, wakeups, wake } = backgroundGemini(t);
  const updates = [];
  api.window.GM_xmlhttpRequest = options => {
    updates.push(JSON.parse(options.data));
    queueMicrotask(() => updates.length === 1 ? options.onerror() : reply(options, { ok: true }));
    return { abort() {} };
  };
  c.isSendingUpdate = false;
  await c.performUpdate();
  const retry = wakeups.find(message => message.ms === 500);
  assert.ok(retry, 'retry must not depend on a foreground page timer');
  c.accumulatedText = '最新完整回答'; c.doneSignal = true;
  wake(retry);
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(updates.map(update => update.text), ['第一句。', '最新完整回答']);
  assert.equal(updates[1].isDone, true);
  wake(retry);
  assert.equal(updates.length, 2, 'a late timer must not replay a delivered answer');
});

test('Gemini thinking-only terminal data never replaces or completes the answer', (t) => {
  const { c, wakeups } = backgroundGemini(t);
  const result = []; result[37] = [['仍在思考']];
  const inner = []; inner[4] = [result];
  c.proxy.handleCapture(JSON.stringify([['wrb.fr', null, JSON.stringify(inner)]]) + '\n[["e",10]]', c.currentTaskId);
  assert.equal(c.accumulatedText, '第一句。');
  assert.equal(wakeups.some(message => message.ms === 3500), false);
});

test('Gemini DOM fallback observes Stop returning to Send without a copy action and preserves the network tail', t => {
  const api = setup();
  t.after(() => api.window.close());
  const c = api.connector;
  c.isRunning = true; c.isSendingUpdate = true; c.currentTaskId = 'composer-transition';
  c.captureGeminiTurn();
  api.window.document.body.innerHTML = '<user-query>问题</user-query><model-response><message-content>第一句。</message-content></model-response>'
    + '<form><rich-textarea><div class="textarea"></div></rich-textarea><button class="send-button" aria-label="Stop generating"></button></form>';
  c.proxy.handleCapture(geminiWire('第一句。完整结论。'), c.currentTaskId);
  c.sampleGeminiAnswer();
  c.geminiStableSince = Date.now() - 5000;
  c.sampleGeminiAnswer();
  assert.equal(c.doneSignal, false);
  api.window.document.querySelector('button').setAttribute('aria-label', 'Send');
  c.geminiStableSince = Date.now() - 2000;
  c.sampleGeminiAnswer();
  assert.equal(c.doneSignal, true);
  assert.equal(c.accumulatedText, '第一句。完整结论。');
});

test('Gemini DOM fallback handles user-query with query-text instead of user-query-content', (t) => {
  const api = setup('https://gemini.google.com/app', '<!doctype html><body><main><user-query><div class="query-text">旧问题</div></user-query><model-response><message-content>旧答案</message-content></model-response></main></body>');
  t.after(() => api.window.close());
  const connector = api.connector;
  connector.isRunning = true; connector.currentTaskId = 'query-variant'; connector.isSendingUpdate = true;
  connector.captureGeminiTurn();
  api.window.document.querySelector('main').insertAdjacentHTML('beforeend', '<user-query><div class="query-text">解析图片</div></user-query><model-response><message-content><p>图片分析已经完成。</p></message-content><button data-test-id="copy-button">复制</button></model-response>');
  connector.sampleGeminiAnswer();
  connector.geminiStableSince = Date.now() - 2000;
  connector.sampleGeminiAnswer();
  assert.equal(connector.accumulatedText, '图片分析已经完成。');
  assert.equal(connector.doneSignal, true);
});

test('Gemini reads the reported nested structured-content-container without duplicating its message-content', (t) => {
  const api = setup('https://gemini.google.com/app', '<!doctype html><body><main></main></body>');
  t.after(() => api.window.close());
  const connector = api.connector;
  connector.isRunning = true; connector.currentTaskId = 'structured-body'; connector.isSendingUpdate = true;
  connector.captureGeminiTurn();
  api.window.document.querySelector('main').insertAdjacentHTML('beforeend',
    '<user-query><user-query-content>解析图片</user-query-content></user-query>'
    + '<model-response class="enable-lr26-response-chrome-updates ng-star-inserted">'
    + '<structured-content-container class="model-response-text processing-state-visible ng-star-inserted">'
    + '<message-content id="message-content-id-r_fixture"><p>已完成的图片解释，正文仅出现一次。</p></message-content>'
    + '</structured-content-container></model-response>');
  connector.sampleGeminiAnswer();
  assert.equal(connector.geminiUserNodes().length, 1);
  assert.equal(connector.accumulatedText, '已完成的图片解释，正文仅出现一次。');
  assert.equal(connector.lastDataSource, 'gemini-dom');
});

test('task diagnostics retain captured source and completion after the relay clears active state', async (t) => {
  const api = setup();
  t.after(() => api.window.close());
  const connector = api.connector;
  connector.isRunning = true;
  connector.deliverImages = async () => 'paste';
  connector.fillInput = async () => true;
  connector.inputAccepts = () => true;
  connector.handleSend = async () => true;
  connector.startDomWatcher = () => {};
  connector.startPolling = () => {};
  api.window.GM_xmlhttpRequest = options => {
    queueMicrotask(() => options.onload({ status: 200, responseText: '{"ok":true}' }));
    return { abort() {} };
  };
  await connector.executeTask({ id: 'trace', messages: [{ type: 'text', text: 'PRIVATE_QUESTION' }, { type: 'image', data: 'PRIVATE_IMAGE' }] });
  connector.onNewData('PRIVATE_ANSWER', true, 'gemini-dom');
  await settleBrowser();
  const report = connector.diagnosticReport();
  assert.equal(report.taskActive, false);
  assert.equal(report.lastTask.phase, 'finished');
  assert.equal(report.lastTask.endReason, 'delivered');
  assert.equal(report.lastTask.imageCount, 1);
  assert.equal(report.lastTask.sendAcknowledged, true);
  assert.equal(report.lastTask.captureSource, 'gemini-dom');
  assert.equal(report.lastTask.capturedChars, 'PRIVATE_ANSWER'.length);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_/);
});

test('mergeStreamText handles delta and cumulative frames without duplication', () => {
  const api = setup();
  assert.equal(api.mergeStreamText('', 'abc'), 'abc');
  assert.equal(api.mergeStreamText('abc', 'abc'), 'abc');
  assert.equal(api.mergeStreamText('abc', 'abcdef'), 'abcdef');
  assert.equal(api.mergeStreamText('abcdef', 'abc'), 'abcdef');
  assert.equal(api.mergeStreamText('abc', 'def'), 'abcdef');
});

test('network fallback does not replace a complete SSE answer with a shorter DOM snapshot', () => {
  const api = setup('https://chatgpt.com/');
  const connector = api.connector;
  connector.isRunning = true;
  connector.onNewData('SSE 完整回答，后面还有很多内容。', false);
  connector.onNewData('DOM 旧回答', false);
  connector.onNewData('', true);
  assert.equal(connector.accumulatedText, 'SSE 完整回答，后面还有很多内容。');
  assert.equal(connector.doneSignal, true);
});

test('Gemini samples an already mounted first chunk without a timer, mutation or relay wake', t => {
  const { connector: c, window } = setup('https://gemini.google.com/app');
  t.after(() => { c.stopDomWatcher(); window.close(); });
  Object.defineProperty(window.document, 'hidden', { get: () => true });
  c.isRunning = true; c.isSendingUpdate = true; c.currentTaskId = 'prepainted';
  c.captureGeminiTurn();
  window.document.body.insertAdjacentHTML('beforeend', '<user-query>问题</user-query>'
    + '<model-response><message-content><p>首段正文</p></message-content></model-response>');
  c.startDomWatcher();
  assert.equal(c.accumulatedText, '首段正文');
  assert.equal(c.doneSignal, false);
});

test('broken DeepSeek stream reports the received prefix as interrupted and never promotes it on idle', async t => {
  const { connector: c, window } = setup('https://chat.deepseek.com/');
  t.after(() => window.close());
  const updates = [];
  window.GM_xmlhttpRequest = opts => {
    const data = JSON.parse(opts.data);
    if (data.action === 'update') updates.push(data);
    reply(opts, { ok: true });
    return { abort() {} };
  };
  c.currentTaskId = 'partial-stream';
  c.isRunning = true;
  const bytes = new TextEncoder().encode('data: {"v":[{"type":"RESPONSE","content":"only a prefix"}]}\n\n');
  let delivered = false;
  await c.proxy.readStream({ getReader: () => ({
    async read() {
      if (delivered) throw new Error('synthetic transport failure');
      delivered = true;
      return { value: bytes, done: false };
    }, releaseLock() {},
  }) }, c.currentTaskId);
  await settleBrowser();
  const ends = updates.filter(entry => entry.isDone);
  assert.equal(ends.length, 1);
  assert.match(ends[0].failed || '', /中断/);
  assert.equal(ends[0].text, 'only a prefix');
  assert.equal(c.currentTaskId, null);
});

for (const fault of ['abort', 'error', 'timeout']) {
  test('Claude network interruption on XHR ' + fault + ' cannot complete the partial answer', async t => {
    const { connector: c, window } = setup('https://claude.ai/new', undefined, w => {
      w.unsafeWindow = { XMLHttpRequest: class extends w.EventTarget { open() {} } };
    });
    t.after(() => window.close());
    c.currentTaskId = 'xhr-fault'; c.isRunning = true; c.supportsOrderedUpdates = true;
    c.startPolling = c.schedulePolling = () => {};
    const updates = [];
    window.GM_xmlhttpRequest = options => {
      updates.push({ data: JSON.parse(options.data), options });
      return { abort() {} };
    };
    const xhr = new window.unsafeWindow.XMLHttpRequest();
    xhr.open('POST', '/chat_conversations/id/completion');
    xhr.dispatchEvent(new window.Event('loadstart'));
    xhr.readyState = 3;
    xhr.responseText = 'data: {"type":"completion","completion":"prefix"}\n\n';
    xhr.dispatchEvent(new window.Event('progress'));
    xhr.dispatchEvent(new window.Event(fault));
    xhr.dispatchEvent(new window.Event('loadend'));
    c.onNewData('spurious late completion', true, 'network');
    reply(updates[0].options, { ok: true });
    await settleBrowser();
    assert.equal(updates.length, 2);
    const last = updates[1].data;
    assert.equal(last.updateSequence, 2);
    assert.equal(last.text, 'prefix');
    assert.equal(last.isDone, true);
    assert.match(last.failed || '', /中断/);
    reply(updates[1].options, { ok: true });
    await settleBrowser();
    assert.equal(c.currentTaskId, null);
    assert.equal(c.proxy.activeRequests.size, 0);
  });
}

for (const [kind, suffix] of [
  ['clean', ''],
  ['partial EOF', 'data: {"p":"response/content","v":"unfinished'],
  ['provider error', 'event: error\ndata: {"error":{"code":500}}\n\n'],
]) {
  test('DeepSeek stream ends with ' + kind + ' and honors its transport state after idle', async t => {
    const { connector: c, window } = setup('https://chat.deepseek.com/');
    t.after(() => window.close());
    c.currentTaskId = 'eof'; c.isRunning = true; c.isSendingUpdate = true;
    const timers = [];
    window.setTimeout = (fn, ms) => { if (ms === 3500) timers.push(fn); return 1; };
    const release = c.proxy.beginRequest('eof');
    const raw = 'data: {"v":[{"type":"RESPONSE","content":"visible text"}]}\n\n' + suffix;
    await c.proxy.readStream(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(raw)); controller.close();
    } }), 'eof', release.captureEpoch);
    release();
    for (const tick of timers) tick();
    await Promise.resolve();
    assert.equal(c.accumulatedText, 'visible text');
    assert.equal(c.doneSignal, true);
    if (kind === 'clean') assert.ok(!c.transferError);
    else assert.match(c.transferError, /中断/);
  });
}

test('a late network interruption from a superseded request cannot fail its replacement', async t => {
  const { connector: c, window } = setup('https://chat.deepseek.com/');
  t.after(() => window.close());
  c.currentTaskId = 'replacement'; c.isRunning = true; c.isSendingUpdate = true;
  const first = c.proxy.beginRequest('replacement');
  const second = c.proxy.beginRequest('replacement');
  c.proxy.handleCapture('data: {"v":[{"type":"RESPONSE","content":"current"}]}\n', 'replacement', second.captureEpoch);
  c.proxy.handleCapture('data: {"v":[{"type":"RESPONSE","content":"stale"}]}\n', 'replacement', first.captureEpoch);
  c.proxy.interrupt('replacement', first.captureEpoch);
  first();
  assert.equal(c.doneSignal, false);
  assert.equal(c.accumulatedText, 'current');
  second();
});

test('manual DeepSeek send from a fresh route delivers the network reply to the real relay', async t => {
  const url = 'https://chat.deepseek.com/';
  const { connector: c, window } = setup(url, '<form><textarea>question</textarea></form>');
  const store = require('../addon/content/relay.js').createRelayStore();
  t.after(() => { store.destroy(); window.close(); });
  const auth = { sessionSecret: 'session-secret-0123456789', url };
  store.connect({ ...auth, ai: 'DeepSeek', capabilities: ['paper-session-v1'] });
  const id = store.enqueueTask({ messages: [{ text: 'question' }],
    meta: { provider: 'deepseek', conversation: { owner: 'A', url: '' } } });
  const { offer } = await store.poll(auth, 0);
  const { task } = await store.poll({ ...auth, claimId: offer }, 0);
  assert.equal(task.route, url);
  c.sessionSecret = auth.sessionSecret;
  c.isRunning = true; c.currentTaskId = id; c.lastTask = { id }; c.taskRoute = task.route;
  c.startPolling = c.schedulePolling = () => {};
  window.GM_xmlhttpRequest = options => {
    const data = JSON.parse(options.data);
    assert.equal(data.action, 'update');
    reply(options, store.update(data));
    return { abort() {} };
  };
  c.waitForValue = async check => check() || null;
  await c.handleSend(c.config.input.send, c.config.input.message);
  assert.equal(c.awaitingManualSend, true);
  c.isSendingUpdate = false;
  const next = url + 'a/chat/s/thread';
  window.history.pushState({}, '', next);
  c.onNewData('the actual reply', true, 'network');
  await settleBrowser();
  const answer = store.completedAnswer(id);
  assert.equal(answer.error || '', '');
  assert.equal(answer.meta.answerUrl, next);
  assert.equal(answer.text, 'the actual reply');
});

for (const [site, url, user, assistant] of [
  ['DeepSeek', 'https://chat.deepseek.com/', '<div class="_4f9bf79">question</div>', '<div class="ds-markdown">reply</div>'],
  ['AI Studio', 'https://aistudio.google.com/prompts/new_chat', '<ms-chat-turn><div class="user-prompt-container">question</div></ms-chat-turn>',
    '<ms-chat-turn data-turn-role="model">reply</ms-chat-turn>'],
  ['Kimi', 'https://www.kimi.com/', '<div class="chat-content-item-user">question</div>', '<div class="chat-content-item-assistant">reply</div>'],
  ['Claude', 'https://claude.ai/new', '<div data-testid="user-message">question</div>', '<div class="font-claude-response">reply</div>'],
]) {
  test(site + ' manual DOM recovery binds a new assistant and waits for completion', async t => {
    const { connector: c, window } = setup(url, '<main>' + user + assistant + '<button>Copy</button></main><form><textarea>question</textarea></form>');
    t.after(() => window.close());
    let tick, now = 10000;
    window.Date.now = () => now;
    window.setInterval = fn => { tick = fn; return 1; };
    c.isRunning = true; c.currentTaskId = 'manual'; c.lastTask = { id: c.currentTaskId };
    c.waitForValue = async check => check() || null;
    c.notifySidebar = async () => {};
    await c.handleSend('#missing', c.config.input.message);
    const main = window.document.querySelector('main');
    const sample = () => { now += 1000; tick(); };
    main.insertAdjacentHTML('beforeend', user);
    sample();
    assert.equal(c.accumulatedText, '', 'never echo the user prompt or an older answer');
    assert.equal(c.lastTask.sendAcknowledged, true);
    main.insertAdjacentHTML('beforeend', assistant);
    for (let i = 0; i < 8; i++) sample();
    assert.equal(c.accumulatedText, 'reply');
    assert.equal(c.doneSignal, false, 'a silent pause and the previous toolbar cannot finish a new answer');
    main.insertAdjacentHTML('beforeend', '<button aria-label="Copy response">Copy</button>');
    for (let i = 0; i < 8; i++) sample();
    assert.equal(c.doneSignal, true);
  });
}

test('manual recovery ignores edits to an old question and code header copy buttons', t => {
  const { connector: c, window } = setup('https://chat.deepseek.com/',
    '<main><div data-um-id="a">old</div><div class="ds-markdown">old reply</div></main>');
  t.after(() => window.close());
  const main = window.document.querySelector('main');
  const turn = { baseline: c.captureBaseline(c.config.input.message) };
  main.firstElementChild.append(' edited');
  assert.equal(c.manualAnswer(turn), null);
  main.insertAdjacentHTML('beforeend', '<div data-um-id="b">new</div>'
    + '<div class="ds-markdown"><header><button>Copy</button></header><pre>partial</pre></div>');
  assert.equal(c.manualAnswer(turn).isDone, false);
  main.insertAdjacentHTML('beforeend', '<button aria-label="Copy response"></button>');
  assert.equal(c.manualAnswer(turn).isDone, true);
});

test('AI Studio manual completion stays with its model turn', t => {
  const { connector: c, window } = setup('https://aistudio.google.com/prompts/new_chat', '<main></main>');
  t.after(() => window.close());
  const turn = { baseline: c.captureBaseline(c.config.input.message) };
  const main = window.document.querySelector('main');
  main.innerHTML = '<ms-chat-turn data-role="user">question</ms-chat-turn>'
    + '<ms-chat-turn data-role="model">partial<header><button>复制</button></header><pre>code</pre></ms-chat-turn>'
    + '<section><button aria-label="Copy response"></button></section>';
  assert.equal(c.manualAnswer(turn).isDone, false);
  main.querySelector('header').remove();
  assert.equal(c.manualAnswer(turn).isDone, false);
  main.querySelector('[data-role="model"]').insertAdjacentHTML('beforeend', '<button aria-label="复制回答"></button>');
  assert.equal(c.manualAnswer(turn).isDone, true);
});

test('an old stop button outside the composer cannot acknowledge the new DeepSeek prompt', async t => {
  const { connector: c, window } = setup('https://chat.deepseek.com/', '<main><button aria-label="Stop generating">Stop</button></main>'
    + '<form><textarea>question</textarea><button type="button" id="submit">Send</button></form>');
  t.after(() => window.close());
  c.isRunning = true; c.currentTaskId = 'stale-stop'; c.lastTask = { id: c.currentTaskId };
  window.Element.prototype.getBoundingClientRect = () => ({ width: 80, height: 30 });
  const doc = window.document;
  let clicks = 0;
  doc.querySelector('#submit').onclick = () => {
    clicks++;
    doc.querySelector('main').insertAdjacentHTML('beforeend', '<div class="question">question</div>');
  };
  c.waitForValue = async check => check() || null;
  c.notifySidebar = async () => {};
  await c.handleSend('#submit', '.question');
  assert.equal(clicks, 1);
});

test('a stop control active before the click cannot acknowledge an ignored send', async t => {
  const { connector: c, window } = setup('https://chat.deepseek.com/', '<form><textarea>question</textarea>'
    + '<button aria-label="Stop generating">Stop</button><button id="submit" type="button">Send</button></form>');
  t.after(() => window.close());
  c.isRunning = true; c.currentTaskId = 'ignored'; c.lastTask = { id: c.currentTaskId };
  window.Element.prototype.getBoundingClientRect = () => ({ width: 80, height: 30 });
  c.waitForValue = async check => check() || null;
  c.notifySidebar = async () => {};
  await c.handleSend('#submit', '.question');
  assert.equal(c.awaitingManualSend, true);
  assert.ok(!c.lastTask.send.acknowledgement);
});

test('ChatGPT pause between live stream chunks must not complete or truncate the answer', async (t) => {
  const api = setup('https://chatgpt.com/');
  t.after(() => api.window.close());
  const connector = api.connector;
  connector.isRunning = true;
  connector.currentTaskId = 'slow-chatgpt-answer';
  connector.isSendingUpdate = true;
  let controller;
  const stream = new ReadableStream({ start(value) { controller = value; } });
  const reading = connector.proxy.readStream(stream, connector.currentTaskId);
  t.after(() => { try { controller.close(); } catch (_) {} });
  const frame = text => 'data: ' + JSON.stringify({ message: {
    id: 'answer-1', author: { role: 'assistant' }, channel: 'final',
    content: { content_type: 'text', parts: [text] }, status: 'in_progress',
  } }) + '\n\n';
  controller.enqueue(new TextEncoder().encode(frame('第一段，后面还有推导。')));
  await new Promise(resolve => setTimeout(resolve, 3800));
  assert.equal(connector.doneSignal, false, 'a 3.5 second pause is not an end-of-answer signal');
  controller.enqueue(new TextEncoder().encode(frame('第一段，后面还有推导。\n推导完毕，最后的结论。') + 'data: [DONE]\n\n'));
  controller.close();
  await reading;
  assert.match(connector.accumulatedText, /最后的结论/);
  assert.equal(connector.doneSignal, false, 'transport completion still waits for the bound rendered answer');
});

test('network source adopts short replacements and permanently outranks stale DOM', () => {
  const api = setup('https://chatgpt.com/');
  const connector = api.connector;
  connector.isRunning = true;
  connector.onNewData('DOM 上一轮很长的旧回答。', false, 'dom');
  connector.onNewData('SSE 当前回答，完整版本', false, 'network');
  connector.onNewData('SSE 短 replace', false, 'network');
  connector.onNewData('DOM 截断但更长的旧回答。', false, 'dom');
  assert.equal(connector.accumulatedText, 'SSE 短 replace');
  api.window.close();
});

test('network readStream preserves UTF-8 when a code point crosses chunks', async (t) => {
  const api = setup('https://chatgpt.com/');
  const connector = api.connector;
  connector.isRunning = true;
  connector.currentTaskId = 'utf8-task';
  const body = [
    `data: ${JSON.stringify({
      message: {
        author: { role: 'assistant' },
        content: { content_type: 'text', parts: ['跨境'] },
        status: 'finished_successfully',
      },
    })}`,
    'data: [DONE]',
    '',
  ].join('\n');
  const bytes = new TextEncoder().encode(body);
  const splitAt = new TextEncoder().encode(body.slice(0, body.indexOf('跨'))).length + 1;
  const chunks = [bytes.slice(0, splitAt), bytes.slice(splitAt)];
  let index = 0;
  await connector.proxy.readStream({
    getReader() {
      return {
        async read() {
          if (index >= chunks.length) return { done: true, value: undefined };
          return { done: false, value: chunks[index++] };
        },
      };
    },
  }, 'utf8-task');
  assert.equal(connector.accumulatedText, '跨境');
  t.after(() => api.window.close());
});

function browserHarness({ respond, initialLock } = {}) {
  const dom = new JSDOM('<!doctype html><body></body>', {
    url: 'https://gemini.google.com/app', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const values = new Map(initialLock ? [['zra_relay_lock', JSON.stringify(initialLock)]] : []);
  const requests = [];
  const menus = new Map();
  let lockListener;
  Object.assign(dom.window, {
    __ZRA_TEST__: {},
    GM_getValue: (key, fallback) => values.get(key) ?? fallback,
    GM_setValue: (key, value) => values.set(key, value),
    GM_addValueChangeListener: (_key, listener) => { lockListener = listener; },
    GM_registerMenuCommand: (name, fn) => menus.set(name, fn),
    GM_notification() {},
    GM_info: { script: { version: 'test' } },
    GM_xmlhttpRequest(options) {
      const request = { ...options, payload: JSON.parse(options.data), aborted: false };
      requests.push(request);
      if (respond) respond(request);
      return { abort() { request.aborted = true; } };
    },
    unsafeWindow: dom.window,
  });
  dom.window.eval(SOURCE);
  return {
    dom, requests, menus, values,
    takeOver() {
      const next = JSON.stringify({ isLocked: true, tabId: 'another-page', expiresAt: Date.now() + 60000 });
      values.set('zra_relay_lock', next);
      lockListener?.('zra_relay_lock', '', next, true);
    },
  };
}

const settleBrowser = () => new Promise(resolve => setTimeout(resolve, 10));
const reply = (req, body) => req.onload({ status: 200, responseText: JSON.stringify(body) });

test('heartbeat has an independent deadline when Tampermonkey fetch ignores timeout', async (t) => {
  const api = setup();
  t.after(() => api.window.close());
  const timers = new Map();
  let serial = 0, aborted = 0, request;
  api.window.setTimeout = (fn, ms) => { timers.set(++serial, { fn, ms }); return serial; };
  api.window.clearTimeout = id => timers.delete(id);
  api.window.GM_xmlhttpRequest = options => { request = options; return { abort() { aborted++; } }; };
  const connector = api.connector;
  connector.currentTaskId = 'hung-heartbeat';
  connector.isRunning = connector.isConnected = connector.supportsHeartbeat = true;
  const pending = connector.sendHeartbeat();
  assert.equal(request.anonymous, true);
  const deadline = [...timers.values()].find(timer => timer.ms === 5000);
  assert.ok(deadline, 'a native GM timeout alone cannot bound anonymous/fetch requests');
  deadline.fn();
  await pending;
  assert.equal(aborted, 1);
  assert.match(connector.lastHeartbeatError, /Timeout/);
  assert.equal([...timers.values()].includes(deadline), false, 'heartbeat deadline must be released (navigation may own a debounce timer)');
  reply(request, { ok: true, complete: true });
  await Promise.resolve();
  assert.equal(connector.currentTaskId, 'hung-heartbeat', 'a late callback cannot end the current task');
});

test('Gemini terminal frame completes authoritative DOM without copy controls or hidden busy widgets', (t) => {
  const api = setup();
  t.after(() => api.window.close());
  const c = api.connector;
  c.isRunning = true; c.isSendingUpdate = true; c.currentTaskId = 'terminal-dom';
  c.captureGeminiTurn();
  api.window.document.body.insertAdjacentHTML('beforeend', '<user-query>问题</user-query>'
    + '<model-response><message-content><p>完整正文，含最终结论。</p></message-content>'
    + '<div hidden aria-busy="true"></div></model-response>');
  c.sampleGeminiAnswer();
  c.geminiStableSince = Date.now() - 10000;
  c.sampleGeminiAnswer();
  assert.equal(c.doneSignal, false, 'idle DOM alone does not prove the answer ended');
  c.proxy.handleCapture(JSON.stringify([['e', 10, null]]), c.currentTaskId);
  c.proxy.activeRequests.set(c.currentTaskId, 1);
  c.geminiStableSince = Date.now() - 10000;
  c.sampleGeminiAnswer();
  assert.equal(c.doneSignal, false, 'terminal frame must still wait for the active stream');
  c.proxy.activeRequests.clear();
  c.geminiStableSince = Date.now() - 2000;
  c.sampleGeminiAnswer();
  assert.equal(c.doneSignal, true, 'network completion must survive the DOM source-priority guard');
  assert.equal(c.accumulatedText, '完整正文，含最终结论。');
});

test('a pairing challenge is shown until local approval without exposing device credentials', async t => {
  const store = require('../addon/content/relay.js').createRelayStore({ pairing: {
    read: () => trusted, write: value => { trusted = value; }, hash: value => value, code: () => 'A3C7B841',
  } });
  let trusted = '';
  const h = browserHarness({ respond(req) {
    if (req.payload.action === 'connect') reply(req, store.connect(req.payload));
  } });
  t.after(() => { store.destroy(); h.dom.window.close(); });
  await settleBrowser();
  const c = h.dom.window.__ZRA_TEST__.connector;
  assert.equal(c.isConnected, false);
  assert.equal(h.requests.length, 1);
  const token = h.requests[0].payload.pairingToken;
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.notEqual(token, h.requests[0].payload.sessionSecret);
  assert.match(h.dom.window.document.querySelector('#zra-relay-status').textContent, /A3C7B841/);
  assert.equal(store.approvePairing('A3C7B841'), true);
  await c.handshake();
  assert.equal(c.isConnected, true);
  assert.equal(h.requests[1].payload.pairingToken, token);
  assert.equal(h.requests.at(-1).payload.action, 'poll');
  assert.equal(h.requests.at(-1).payload.pairingToken, undefined);
  assert.equal(JSON.stringify(c.diagnosticReport()).includes(token), false);
  assert.equal(h.dom.window.document.body.textContent.includes(token), false);
});

test('a rejected browser stops retrying and releases the lease for another tab', async t => {
  const h = browserHarness({ respond(req) {
    reply(req, req.payload.action === 'connect' ? { error: 'PAIRING_REJECTED' } : { ok: true });
  } });
  t.after(() => h.dom.window.close());
  await settleBrowser();
  const c = h.dom.window.__ZRA_TEST__.connector;
  assert.equal(c.isRunning, false);
  assert.equal(c.hasLock(), false);
  assert.equal(c.reconnectTimer, null);
  assert.equal(c.lockTimer, null);
  assert.equal(c.routeTimer, null);
  assert.match(h.dom.window.document.querySelector('#zra-relay-status').textContent, /已拒绝/);
});

test('a required pairing clears stale work and malformed challenges never display busy', async t => {
  const h = browserHarness({ respond(req) {
    if (req.payload.action === 'connect') reply(req, { error: 'PAIRING_REQUIRED', code: 'invalid' });
  } });
  t.after(() => h.dom.window.close());
  await settleBrowser();
  const c = h.dom.window.__ZRA_TEST__.connector;
  c.currentTaskId = 'old';
  c.hasPendingData = true;
  await c.handshake();
  assert.equal(c.currentTaskId, null);
  assert.equal(c.hasPendingData, false);
  assert.match(h.dom.window.document.querySelector('#zra-relay-status').textContent, /配对码.*无效/);
});

test('pairing retries keep one device token if the script manager silently drops it', async t => {
  const { connector: c, window } = setup();
  t.after(() => window.close());
  c.startConnection = () => {};
  c.isRunning = true;
  c.hasLock = () => true;
  const tokens = [];
  window.GM_xmlhttpRequest = req => {
    tokens.push(JSON.parse(req.data).pairingToken);
    queueMicrotask(() => reply(req, { error: 'PAIRING_REQUIRED', code: 'A3C7B841' }));
    return { abort() {} };
  };
  await c.handshake();
  await c.handshake();
  assert.equal(tokens.length, 2);
  assert.equal(tokens[0], tokens[1]);
  window.GM_setValue = () => { throw new Error('storage disabled'); };
  assert.equal(c.forceLock(), false);
});

test('an expired lock cannot claim work, and a cancelled navigation keeps the page connected', async t => {
  const h = browserHarness({ respond(req) {
    if (req.payload.action === 'connect') reply(req, { status: 'connected' });
  } });
  t.after(() => h.dom.window.close());
  await settleBrowser();
  const c = h.dom.window.__ZRA_TEST__.connector;
  h.dom.window.dispatchEvent(new h.dom.window.Event('beforeunload'));
  assert.ok(c.isConnected);
  h.values.set('zra_relay_lock', JSON.stringify({ ...c.getLock(), expiresAt: Date.now() - 1 }));
  assert.equal(c.hasLock(), false);
  assert.equal(c.acquireLock(), true);
  h.dom.window.dispatchEvent(new h.dom.window.Event('pagehide'));
  assert.equal(c.isConnected, false);
});

test('diagnostics evict earlier runtimes first when the combined snapshot is too large', () => {
  const { connector: c, window } = setup();
  const key = 'zra-diagnostic-trace-v1';
  window.sessionStorage.setItem(key, JSON.stringify([{ runtime: { id: 'older' }, padding: 'x'.repeat(47400) }]));
  c.lastTask = { id: 'current', timeline: [], padding: 'y'.repeat(2000) };
  c.recordDiagnostic('current-task');
  assert.equal(JSON.parse(window.sessionStorage.getItem(key))[0].lastTask.id, 'current');
  assert.equal(c.traceStorageAvailable, true);
});

test('a thinking-only stream keeps the manual DOM fallback available and preserves the thought', () => {
  const { connector: c } = setup('https://chat.deepseek.com/');
  c.currentTaskId = 'deepseek';
  c.isRunning = c.isSendingUpdate = true;
  c.domWatchInterval = 999;
  c.manualDomTick = () => {};
  c.onNewData('<think>still reasoning</think>', false, 'network');
  assert.equal(c.domWatchInterval, 999);
  c.onNewData('final answer', true, 'dom');
  assert.equal(c.accumulatedText, '<think>still reasoning</think>\nfinal answer');
});

test('a terminal reasoning frame can complete an existing fallback answer without losing it', t => {
  const { connector: c, window } = setup('https://claude.ai/');
  t.after(() => window.close());
  c.currentTaskId = 'claude';
  c.isRunning = c.isSendingUpdate = true;
  c.onNewData('answer', false, 'dom');
  c.onNewData('<think>thought', false, 'network');
  c.onNewData('answer with tail', false, 'dom');
  c.onNewData('<think>thought continues</think>', true, 'network');
  assert.equal(c.accumulatedText, '<think>thought continues</think>\nanswer with tail');
  assert.equal(c.doneSignal, true);
});

test('capture setup is idempotent and tolerates pages without XHR', t => {
  const { connector: c, window } = setup('https://chatgpt.com/', undefined, win => { win.fetch = async () => ({}); });
  t.after(() => window.close());
  const { fetch } = window, { open } = window.XMLHttpRequest.prototype;
  c.proxy.setupFetch();
  c.proxy.setupXHR();
  assert.equal(window.fetch, fetch);
  assert.equal(window.XMLHttpRequest.prototype.open, open);
  const bare = setup('https://chatgpt.com/', undefined, win => { delete win.XMLHttpRequest; });
  t.after(() => bare.window.close());
  assert.ok(bare.connector.proxy);
});

test('automatic browser handshake passes the Zotero 10 request gate', async (t) => {
  const h = browserHarness({ respond(req) {
    // Zotero's RequestHandler cancels browser requests without this protocol header.
    if (!req.headers['X-Zotero-Connector-API-Version']) req.onerror();
    else if (req.payload.action === 'connect') reply(req, { status: 'connected' });
  } });
  t.after(() => h.dom.window.close());
  await settleBrowser();
  assert.match(h.dom.window.document.getElementById('zra-relay-status').textContent, /已连接/);
  assert.deepEqual(h.requests.find(r => r.payload.action === 'connect').payload.capabilities, ['pdf-upload', 'paper-session-v1']);
  assert.equal(h.requests.find(r => r.payload.action === 'poll').headers['X-Zotero-Connector-API-Version'], '3');
});

test('SPA navigation refreshes only idle polls, never an in-flight claim', async t => {
  const h = browserHarness({ respond(req) {
    if (req.payload.action === 'connect') reply(req, { status: 'connected', capabilities: ['paper-session-v1'] });
  } });
  const { window } = h.dom;
  t.after(() => window.close());
  await settleBrowser();
  const polls = () => h.requests.filter(req => req.payload.action === 'poll');
  const first = polls()[0];
  assert.ok(first);
  window.history.pushState({}, '', '/app/new-thread?ignored=1#ignored');
  window.dispatchEvent(new window.Event('blur'));
  const latest = polls().at(-1);
  assert.equal(first.aborted, true);
  assert.equal(latest.payload.url, 'https://gemini.google.com/app/new-thread');
  assert.ok(latest.payload.routeSince > 0);
  window.dispatchEvent(new window.Event('popstate'));
  assert.equal(polls().length, 2);
  reply(latest, { offer: 'task-1' });
  await settleBrowser();
  const claim = polls().at(-1);
  assert.equal(claim.payload.claimId, 'task-1');
  assert.equal(claim.payload.routeSince, latest.payload.routeSince);
  window.history.pushState({}, '', '/app/third');
  window.dispatchEvent(new window.Event('popstate'));
  assert.equal(claim.aborted, false);
  assert.equal(polls().length, 3);
});

test('diagnostic export preserves long JSON and lastTask without a native prompt', async (t) => {
  const h = browserHarness();
  t.after(() => h.dom.window.close());
  await settleBrowser();
  const report = {
    first: 'a'.repeat(1500), lastTask: { phase: 'finished', captureSource: 'gemini-dom', capturedChars: 4321 },
    last: '中'.repeat(4000), literal: '</textarea><script>throw Error("must stay text")</script>',
  };
  h.dom.window.__ZRA_TEST__.connector.diagnosticReport = () => report;
  let nativePrompts = 0;
  h.dom.window.prompt = () => { nativePrompts++; return null; };
  h.menus.get('联动诊断（复制给开发者）')();
  assert.equal(nativePrompts, 0, 'Chrome elides long native prompt values in the middle');
  const field = h.dom.window.document.querySelector('#zra-diagnostic-dialog textarea');
  assert.ok(field?.readOnly);
  assert.deepEqual(JSON.parse(field.value), report);
  assert.equal(field.selectionEnd, field.value.length);
  assert.equal(h.dom.window.document.querySelector('#zra-diagnostic-dialog script'), null);
  h.menus.get('联动诊断（复制给开发者）')();
  assert.equal(h.dom.window.document.querySelectorAll('#zra-diagnostic-dialog').length, 1);
  h.dom.window.document.querySelector('[data-zra-diag="close"]').click();
  assert.equal(h.dom.window.document.querySelector('#zra-diagnostic-dialog'), null);
});

test('diagnostic trace survives a new runtime without resuming or resending the old task', async (t) => {
  const first = setup();
  t.after(() => first.window.close());
  const c = first.connector;
  c.isRunning = true;
  c.deliverImages = async () => 'paste';
  c.fillInput = c.inputAccepts = c.handleSend = async () => true;
  c.startDomWatcher = () => {};
  await c.executeTask({ id: 'trace-reload', messages: [
    { type: 'text', text: 'PRIVATE_QUESTION' }, { type: 'image', data: 'PRIVATE_IMAGE' },
  ] });
  c.isSendingUpdate = true;
  c.onNewData('PRIVATE_ANSWER', false, 'gemini-dom');
  first.window.dispatchEvent(new first.window.Event('pagehide'));
  const stored = first.window.sessionStorage.getItem('zra-diagnostic-trace-v1');
  assert.ok(stored, 'a destroyed runtime must leave its task evidence behind');
  assert.doesNotMatch(stored, /PRIVATE_|sessionSecret/);
  const history = JSON.parse(stored);
  for (let index = 0; index < 5; index++) history.push({ runtime: { id: 'older-' + index }, events: [] });
  const second = setup(undefined, undefined, w => w.sessionStorage.setItem('zra-diagnostic-trace-v1', JSON.stringify(history)));
  t.after(() => second.window.close());
  const report = second.connector.diagnosticReport();
  assert.equal(report.lastTask, null, 'previous task is diagnostic history, not current work');
  assert.equal(second.connector.currentTaskId, null, 'do not automatically re-send an old prompt');
  const previous = report.recentRuntimes.find(entry => entry.runtime.id === c.runtime.id);
  assert.equal(previous.lastTask.id, 'trace-reload');
  assert.equal(previous.lastTask.capturedChars, 'PRIVATE_ANSWER'.length);
  assert.equal(previous.events.at(-1).event, 'pagehide');
  assert.notEqual(report.runtime.id, c.runtime.id);
  assert.equal(report.recentRuntimes.length, 4);
  assert.ok(report.collectedAt);
});

test('diagnostic trace retains a rejected answer update without storing the answer', async (t) => {
  const api = setup();
  t.after(() => api.window.close());
  const c = api.connector;
  c.isRunning = true;
  c.fillInput = c.inputAccepts = c.handleSend = async () => true;
  c.startDomWatcher = c.startPolling = () => {};
  api.window.GM_xmlhttpRequest = options => {
    queueMicrotask(() => options.onload({ status: 200, responseText: '{"error":"UNKNOWN_TASK"}' }));
    return { abort() {} };
  };
  await c.executeTask({ id: 'rejected-trace', messages: [{ type: 'text', text: 'PRIVATE_QUESTION' }] });
  c.onNewData('PRIVATE_ANSWER', true, 'gemini-dom');
  await settleBrowser();
  const trace = c.diagnosticReport().recentRuntimes[0];
  assert.equal(trace.lastTask.lastUpdate.error, 'UNKNOWN_TASK');
  assert.equal(trace.lastTask.lastUpdate.ok, false);
  assert.equal(trace.lastTask.lastUpdate.textLength, 'PRIVATE_ANSWER'.length);
  assert.ok(trace.events.some(entry => entry.event === 'update-response'));
  assert.doesNotMatch(JSON.stringify(trace), /PRIVATE_/);
});

test('diagnostic trace is bounded and storage failure cannot stop task receipt', async (t) => {
  const api = setup();
  t.after(() => api.window.close());
  for (let index = 0; index < 60; index++) api.connector.recordDiagnostic('test-' + index);
  assert.equal(api.connector.diagnosticReport().recentRuntimes[0].events.length, 20);
  Object.defineProperty(api.window, 'sessionStorage', { get() { throw Error('blocked'); } });
  api.connector.isRunning = true;
  api.connector.fillInput = api.connector.inputAccepts = api.connector.handleSend = async () => true;
  api.connector.startDomWatcher = () => {};
  await api.connector.executeTask({ id: 'storage-blocked', messages: [{ type: 'text', text: 'hello' }] });
  const report = api.connector.diagnosticReport();
  assert.equal(report.lastTask.id, 'storage-blocked');
  assert.equal(report.lastTask.phase, 'waiting-answer');
  assert.equal(report.traceStorageAvailable, false);
});

test('diagnostic copy refreshes the snapshot at export time', async (t) => {
  const api = setup();
  t.after(() => api.window.close());
  let current = { lastTask: null };
  let copied;
  api.connector.diagnosticReport = () => current;
  Object.defineProperty(api.window.navigator, 'clipboard', { value: { writeText: async text => { copied = text; } } });
  api.connector.showDiagnostic();
  current = { lastTask: { phase: 'finished', capturedChars: 4321 } };
  api.window.document.querySelector('[data-zra-diag="copy"]').click();
  await settleBrowser();
  assert.deepEqual(JSON.parse(copied), current);
  assert.deepEqual(JSON.parse(api.window.document.querySelector('#zra-diagnostic-dialog textarea').value), current);
});

test('diagnostic task-poll evidence is not overwritten by subsequent empty polls', async (t) => {
  const h = browserHarness({ respond(req) {
    if (req.payload.action === 'connect') reply(req, { status: 'connected' });
  } });
  t.after(() => h.dom.window.close());
  await settleBrowser();
  const c = h.dom.window.__ZRA_TEST__.connector;
  // Exercise receipt independently of execution so a missing task trace can
  // still be distinguished from never having received a task in this runtime.
  c.executeTask = () => {};
  reply(h.requests.at(-1), { task: { id: 'received-without-execution', messages: [] } });
  await settleBrowser();
  void c.startPolling();
  reply(h.requests.at(-1), {});
  await settleBrowser();
  const trace = c.diagnosticReport().recentRuntimes[0];
  assert.equal(trace.lastTask, null);
  assert.equal(trace.lastPoll.taskId, null);
  assert.equal(trace.lastTaskPoll.taskId, 'received-without-execution');
  assert.equal(trace.lastTaskPoll.accepted, true);
});

test('reconnecting the same page cannot lose an image task to its aborted long poll', async (t) => {
  const store = require('../addon/content/relay.js').createRelayStore();
  const h = browserHarness({ respond(req) {
    const result = store[req.payload.action](req.payload);
    Promise.resolve(result).then(body => { if (!req.aborted) reply(req, body); });
  } });
  t.after(async () => {
    await h.dom.window.__ZRA_TEST__.connector.disconnect();
    store.destroy(); h.dom.window.close();
  });
  await settleBrowser();
  const connector = h.dom.window.__ZRA_TEST__.connector;
  // The seam under test is transport receipt, not the Gemini DOM. Keep the
  // real executeTask and diagnostics, but don't send anything to a real AI.
  connector.deliverImages = async () => 'paste';
  connector.fillInput = async () => true;
  connector.inputAccepts = () => true;
  connector.handleSend = async () => true;
  const firstPoll = h.requests.find(req => req.payload.action === 'poll');
  assert.ok(firstPoll);
  h.menus.get('🔗 连接 Zotero')();
  await settleBrowser();
  assert.equal(firstPoll.aborted, true);
  const id = store.enqueueTask({ messages: [
    { type: 'text', text: '解析图片' }, { type: 'image', data: 'aGVsbG8=', mediaType: 'image/png' },
  ] });
  await settleBrowser();
  assert.equal(connector.currentTaskId, id, 'the live page must receive the claimed task');
  assert.equal(connector.diagnosticReport().lastTask.imageCount, 1);
});

test('losing the tab lock cancels polling and never reclaims the connection', async (t) => {
  const h = browserHarness({ respond(req) {
    if (req.payload.action === 'connect') reply(req, { status: 'connected' });
  } });
  t.after(() => h.dom.window.close());
  await settleBrowser();
  const poll = h.requests.find(r => r.payload.action === 'poll');
  h.takeOver();
  assert.equal(poll.aborted, true);
  reply(poll, { error: 'SESSION_EXPIRED' });
  await settleBrowser();
  assert.equal(h.requests.filter(r => r.payload.action === 'connect').length, 1);
});

test('disconnect compensates a late successful handshake', async (t) => {
  const h = browserHarness({ respond(req) {
    if (req.payload.action === 'disconnect') reply(req, { status: 'disconnected' });
  } });
  t.after(() => h.dom.window.close());
  await settleBrowser();
  const connectRequest = h.requests[0];
  h.menus.get('🎊 断开 Zotero')();
  await settleBrowser();
  reply(connectRequest, { status: 'connected' });
  await settleBrowser();
  assert.equal(h.requests.filter(r => r.payload.action === 'disconnect').length, 2);
  assert.equal(h.requests.some(r => r.payload.action === 'poll'), false);
});

test('deliverImages 依次尝试通道，验证通过即返回', async (t) => {
  const dom = new JSDOM(
    '<!doctype html><body><textarea id="t"></textarea></body>',
    { url: 'https://gemini.google.com/app', runScripts: 'outside-only', pretendToBeVisual: true },
  );
  const values = new Map();
  t.after(() => dom.window.close());
  dom.window.__ZRA_TEST__ = {};
  Object.assign(dom.window, {
    GM_getValue: (k, f) => values.get(k) ?? f,
    GM_setValue: (k, v) => values.set(k, v),
    GM_addValueChangeListener: () => {},
    GM_registerMenuCommand: () => {},
    GM_notification: () => {},
    GM_info: { script: { version: 'test' } },
    GM_xmlhttpRequest: () => ({ abort() {} }),
    unsafeWindow: dom.window,
  });
  dom.window.setInterval = () => 0;
  // jsdom lacks these constructors; polyfill enough for the delivery paths.
  dom.window.DataTransfer = class {
    constructor() { this.files = []; this.items = { add: (file) => this.files.push(file) }; }
  };
  dom.window.DragEvent = class extends dom.window.Event {
    constructor(type, init) { super(type, init); this.dataTransfer = init && init.dataTransfer; }
  };
  dom.window.ClipboardEvent = class extends dom.window.Event {
    constructor(type, init) { super(type, init); this.clipboardData = init && init.clipboardData; }
  };
  dom.window.eval(SOURCE);
  const connector = dom.window.__ZRA_TEST__.connector;
  assert.ok(connector, 'connector exported for tests');

  // A paste handler that registers an attachment preview (blob img), like a
  // real composer would; drop stays inert so the paste channel must win.
  let pasteFiles = 0;
  const textarea = dom.window.document.getElementById('t');
  textarea.addEventListener('paste', (event) => {
    pasteFiles = event.clipboardData ? event.clipboardData.files.length : 0;
    const img = dom.window.document.createElement('img');
    img.setAttribute('src', 'blob:zotero-test');
    textarea.parentElement.appendChild(img);
  });

  const channel = await connector.deliverImages([
    { data: Buffer.from('fakepng').toString('base64'), mediaType: 'image/png' },
  ]);
  assert.equal(channel, 'paste', 'paste channel verified via the blob preview');
  assert.equal(pasteFiles, 1, 'paste event carries the built file');
});

test('image task waits for a sibling upload card to finish, sends once and never asks for manual paste', async (t) => {
  const api = setup('https://chatgpt.com/', '<!doctype html><body><main id="main"></main>'
    + '<form><input type="file" accept="image/*"><div class="input-editor">'
    + '<div id="prompt-textarea" contenteditable="true"></div></div><div id="cards"></div>'
    + '<button id="composer-submit-button" type="button" disabled>发送</button></form></body>');
  t.after(() => api.window.close());
  api.window.Element.prototype.getBoundingClientRect = () => ({ width: 200, height: 30 });
  const connector = api.connector;
  connector.isRunning = true;
  const notices = [];
  connector.notifySidebar = async text => notices.push(text);
  let fileEvents = 0;
  let otherDeliveries = 0;
  let sends = 0;
  const fileInput = api.window.document.querySelector('input[type=file]');
  const button = api.window.document.querySelector('button');
  Object.defineProperty(fileInput, 'files', { writable: true, value: null });
  fileInput.addEventListener('change', () => {
    fileEvents++;
    // Acceptance is delayed beyond the old per-channel 2.6s cutoff.
    api.window.setTimeout(() => {
      const card = api.window.document.createElement('div');
      card.setAttribute('data-testid', 'attachment-card');
      card.setAttribute('aria-busy', 'true');
      card.textContent = fileInput.files[0].name + ' 上传中';
      api.window.document.getElementById('cards').appendChild(card);
      api.window.setTimeout(() => {
        card.setAttribute('aria-busy', 'false');
        card.textContent = fileInput.files[0].name;
        button.disabled = false;
      }, 150);
    }, 2800);
  });
  const editor = api.window.document.getElementById('prompt-textarea');
  editor.addEventListener('paste', event => { if (event.clipboardData?.files?.length) otherDeliveries++; });
  editor.addEventListener('drop', () => otherDeliveries++);
  button.addEventListener('click', () => { sends++; editor.textContent = ''; button.setAttribute('aria-label', 'Stop generating'); });
  await connector.executeTask({ id: 'image-task', messages: [
    { type: 'text', text: '请解释这张截图' },
    { type: 'image', mediaType: 'image/png', data: Buffer.from('test-image').toString('base64') },
  ] });
  assert.equal(sends, 1, 'accepted image and text must be auto-sent');
  assert.equal(fileEvents, 1);
  assert.equal(otherDeliveries, 0, 'a slow accepted upload must not be pasted/dropped again');
  assert.deepEqual(notices, []);
  assert.equal(connector.awaitingManualSend, false);
});

test('file-input 通道优先：accept 含 image 的输入框直接赋 files', async (t) => {
  const dom = new JSDOM(
    '<!doctype html><body><input type="file" id="f" accept="image/*"><div id="wrap"></div></body>',
    { url: 'https://chatgpt.com/', runScripts: 'outside-only', pretendToBeVisual: true },
  );
  const values = new Map();
  t.after(() => dom.window.close());
  dom.window.__ZRA_TEST__ = {};
  Object.assign(dom.window, {
    GM_getValue: (k, f) => values.get(k) ?? f,
    GM_setValue: (k, v) => values.set(k, v),
    GM_addValueChangeListener: () => {},
    GM_registerMenuCommand: () => {},
    GM_notification: () => {},
    GM_info: { script: { version: 'test' } },
    GM_xmlhttpRequest: () => ({ abort() {} }),
    unsafeWindow: dom.window,
  });
  dom.window.setInterval = () => 0;
  dom.window.DataTransfer = class {
    constructor() { this.files = []; this.items = { add: (file) => this.files.push(file) }; }
  };
  dom.window.DragEvent = class extends dom.window.Event {
    constructor(type, init) { super(type, init); this.dataTransfer = init && init.dataTransfer; }
  };
  dom.window.ClipboardEvent = class extends dom.window.Event {
    constructor(type, init) { super(type, init); this.clipboardData = init && init.clipboardData; }
  };
  dom.window.eval(SOURCE);
  const connector = dom.window.__ZRA_TEST__.connector;

  const fileInput = dom.window.document.getElementById('f');
  // Chrome allows assigning input.files; jsdom's is read-only, so emulate it.
  Object.defineProperty(fileInput, 'files', { value: null, writable: true, configurable: true });
  fileInput.addEventListener('change', () => {
    const img = dom.window.document.createElement('img');
    img.setAttribute('src', 'blob:zotero-file');
    dom.window.document.body.appendChild(img);
  });

  const channel = await connector.deliverImages([
    { data: Buffer.from('fakepng').toString('base64'), mediaType: 'image/png' },
  ]);
  assert.equal(channel, 'file-input');
  assert.equal(fileInput.files.length, 1);
});

test('投递图片后通过附件 aria 标签确认，无需特定类名', async () => {
  const dom = new JSDOM(
    '<!doctype html><body><div id="composer"><textarea id="t"></textarea></div></body>',
    { url: 'https://gemini.google.com/app', runScripts: 'outside-only', pretendToBeVisual: true },
  );
  const values = new Map();
  dom.window.__ZRA_TEST__ = {};
  Object.assign(dom.window, {
    GM_getValue: (k, f) => values.get(k) ?? f,
    GM_setValue: (k, v) => values.set(k, v),
    GM_addValueChangeListener: () => {},
    GM_registerMenuCommand: () => {},
    GM_notification: () => {},
    GM_info: { script: { version: 'test' } },
    GM_xmlhttpRequest: () => ({ abort() {} }),
    unsafeWindow: dom.window,
  });
  dom.window.setInterval = () => 0;
  dom.window.DataTransfer = class {
    constructor() { this.files = []; this.items = { add: (file) => this.files.push(file) }; }
  };
  dom.window.DragEvent = class extends dom.window.Event {
    constructor(type, init) { super(type, init); this.dataTransfer = init && init.dataTransfer; }
  };
  dom.window.ClipboardEvent = class extends dom.window.Event {
    constructor(type, init) { super(type, init); this.clipboardData = init && init.clipboardData; }
  };
  dom.window.eval(SOURCE);
  const connector = dom.window.__ZRA_TEST__.connector;
  assert.ok(connector, 'connector exported');

  // Accessible file evidence survives site class-name changes; a neutral
  // animation or unrelated new node is no longer treated as acceptance.
  const composer = dom.window.document.getElementById('composer');
  composer.addEventListener('paste', () => {
    const chip = dom.window.document.createElement('div');
    chip.setAttribute('aria-label', 'attachment screenshot.png');
    composer.appendChild(chip);
  });

  const channel = await connector.deliverImages([
    { data: Buffer.from('fakepng').toString('base64'), mediaType: 'image/png' },
  ]);
  assert.equal(channel, 'paste', 'accessible file card confirms the channel');
  dom.window.close();
});

test('image picker rejects incompatible, disabled, busy and unrelated inputs', t => {
  const { connector: c, window } = setup('https://chatgpt.com/', '<div id="composer"><aside><input type="file" accept="image/*"></aside>'
    + '<form id="draft"><textarea id="prompt-textarea"></textarea><input type="file" accept=".pdf">'
    + '<input type="file" disabled accept="image/png"><fieldset disabled><input type="file"></fieldset>'
    + '<input type="file" aria-disabled="true"><input type="file" id="busy"></form>'
    + '</div><input type="file" hidden form="draft" accept=".png" id="owned">');
  t.after(() => window.close());
  const doc = window.document;
  Object.defineProperty(doc.querySelector('#busy'), 'files', { value: [{}] });
  assert.equal(c.pickFileInput(), doc.querySelector('#owned'));
  doc.querySelector('#owned').accept = 'image/jpeg';
  assert.equal(c.pickFileInput(), null);
});

test('cancelled image registration is not an acceptance or a retry', async t => {
  const { connector: c, window } = setup('https://chatgpt.com/', '<form><textarea id="prompt-textarea"></textarea></form>');
  t.after(() => window.close());
  c.currentTaskId = 'image'; c.isRunning = true;
  c.waitForValue = async check => { c.isRunning = false; return check(); };
  assert.equal(await c.waitRegistered(c.attachmentSnapshot(), 50), false);
  c.isRunning = true;
  await assert.rejects(c.deliverImages([{ data: 'aQ==', mediaType: 'image/png' }]), /取消/);
  assert.equal(c.lastUpload.attempts.length, 1);
  assert.equal(c.lastUpload.attempts[0].accepted, false);
});

test('image dispatch propagates a conversation switch before trying any other channel', async t => {
  const { connector: c, window } = setup('https://chatgpt.com/c/first', '<form><textarea id="prompt-textarea"></textarea></form>');
  t.after(() => window.close());
  c.currentTaskId = 'image'; c.isRunning = true; c.taskRoute = c.liveRoute();
  const editor = window.document.querySelector('textarea');
  editor.onfocus = () => window.history.pushState({}, '', '/c/second');
  const events = [];
  for (const type of ['paste', 'dragenter', 'drop']) editor.addEventListener(type, () => events.push(type));
  await assert.rejects(c.deliverImages([{ data: 'aQ==', mediaType: 'image/png' }]), /切换对话/);
  assert.deepEqual(events, []);
});

test('mixed upload follows the same local screenshot to a CDN, never a replacement thumbnail', async t => {
  const { connector: c, window } = setup('https://chatgpt.com/', '<form><textarea id="prompt-textarea"></textarea></form>');
  t.after(() => window.close());
  const editor = window.document.querySelector('textarea');
  const img = window.document.createElement('img');
  editor.addEventListener('paste', () => {
    img.src = 'blob:screenshot'; editor.after(img);
    editor.insertAdjacentHTML('afterend', '<img src="https://cdn.example/profile.png">');
  });
  c.waitAttachmentsReady = async () => {};
  const receipt = await c.deliverImages([{ data: 'aQ==', mediaType: 'image/png' }], true);
  img.src = 'https://cdn.example/screenshot.png?sig=first';
  assert.equal(receipt(), 'ready');
  img.src = 'https://cdn.example/screenshot.png?sig=renewed';
  assert.equal(receipt(), 'ready');
  img.src = 'https://cdn.example/other.png?sig=renewed';
  assert.match(receipt(), /截图附件已消失/);
  const replacement = img.cloneNode();
  replacement.src = 'https://cdn.example/pdf.png';
  img.replaceWith(replacement);
  assert.match(receipt(), /截图附件已消失/);
});

test('an initial CDN screenshot receipt stays bound to the new node and resource', async t => {
  const { connector: c, window } = setup('https://chatgpt.com/', '<form><textarea id="prompt-textarea"></textarea></form>');
  t.after(() => window.close());
  const editor = window.document.querySelector('textarea');
  const img = window.document.createElement('img');
  img.src = 'https://cdn.example/preview?id=1&sig=first';
  editor.addEventListener('paste', () => editor.after(img));
  c.waitAttachmentsReady = async () => {};
  const receipt = await c.deliverImages([{ data: 'aQ==', mediaType: 'image/png' }], true);
  img.src = 'https://cdn.example/preview?id=1&sig=second';
  assert.equal(receipt(), 'ready');
  img.src = 'https://cdn.example/preview?id=2&sig=second';
  assert.match(receipt(), /截图附件已消失/);
  img.src = 'https://cdn.example/preview?id=1&sig=second';
  editor.insertAdjacentHTML('afterend', '<div class="file-card">paper.pdf</div>');
  editor.nextElementSibling.append(img);
  assert.match(receipt(), /截图附件已消失/);
  editor.after(img.cloneNode());
  assert.match(receipt(), /截图附件已消失/);
});

test('image readiness checks visible upload status, not paper excerpts or hidden progress', async t => {
  const { connector: c, window } = setup('https://chatgpt.com/', '<form><textarea id="prompt-textarea"></textarea></form>');
  t.after(() => window.close());
  const before = c.attachmentSnapshot();
  window.document.querySelector('form').insertAdjacentHTML('beforeend', '<div class="attachment">'
    + '<span>Signal processing and scanning</span><span>论文提到了上传失败的原因</span>'
    + '<span>See fig.png - upload failed is rare</span>'
    + '<progress hidden></progress><div style="display:none"><span role="progressbar"></span></div></div>');
  let now = 1000;
  window.Date.now = () => now;
  c.waitForValue = async check => { const first = check(); now += 1000; return first || check(); };
  await c.waitAttachmentsReady(before, c.currentTaskId);
  window.document.querySelector('progress').hidden = false;
  await assert.rejects(c.waitAttachmentsReady(before, c.currentTaskId), /仍未完成/);
  window.document.querySelector('progress').outerHTML = '<span role="alert">Image upload failed. Try again.</span>';
  await assert.rejects(c.waitAttachmentsReady(before, c.currentTaskId), /上传失败/);
  const status = before.scope.querySelector('[role="alert"]');
  status.removeAttribute('role');
  for (const error of ['错误：上传失败', '提示：文件太大', '⚠ Upload failed', 'Warning: failed to upload',
    '已粘贴的文本：上传失败', '已貼上的文字：上傳失敗', 'zotero-… 上传失败']) {
    status.textContent = error;
    await assert.rejects(c.waitAttachmentsReady(before, c.currentTaskId), /上传失败/, error);
  }
  status.hidden = true;
  await c.waitAttachmentsReady(before, c.currentTaskId);
});

test('图片确认忽略 body 和 composer 的 class 动画变动', async () => {
  const api = setup(
    'https://gemini.google.com/app',
    '<!doctype html><body><div id="composer"><textarea id="t"></textarea></div></body>',
  );
  const connector = api.connector;
  const body = api.window.document.body;
  const composer = api.window.document.getElementById('composer');
  const before = connector.attachmentSnapshot();
  body.classList.add('page-animation');
  composer.classList.add('upload-animation');
  assert.equal(connector.registeredSince(before), false, 'class-only animation is not an upload acknowledgement');
  api.window.close();
});

test('body-scoped 图片确认忽略无关段落和图片 src 变化，只接受附件语义节点', async () => {
  const api = setup(
    'https://gemini.google.com/app',
    '<!doctype html><body><input type="file" id="f">'
      + '<div id="unrelated"><img id="other" src="blob:old"></div></body>',
  );
  const connector = api.connector;
  const body = api.window.document.body;
  const unrelated = api.window.document.getElementById('unrelated');
  const other = api.window.document.getElementById('other');
  const before = connector.attachmentSnapshot();
  unrelated.appendChild(api.window.document.createElement('p'));
  other.setAttribute('src', 'blob:changed');
  assert.equal(connector.registeredSince(before), false, 'unrelated body mutations are not upload confirmation');
  const attachment = api.window.document.createElement('div');
  attachment.className = 'attachment-preview';
  body.appendChild(attachment);
  assert.equal(connector.registeredSince(before), true, 'attachment-like body node confirms upload');
  api.window.close();
});

test('attachment snapshot stays inside the composer instead of accepting unrelated page previews', async (t) => {
  const api = setup('https://gemini.google.com/app',
    '<!doctype html><body><form id="composer"><textarea></textarea></form><aside></aside></body>');
  t.after(() => api.window.close());
  const connector = api.connector;
  const before = connector.attachmentSnapshot();
  const unrelated = api.window.document.createElement('img');
  unrelated.src = 'blob:unrelated-history-preview';
  api.window.document.querySelector('aside').appendChild(unrelated);
  assert.equal(connector.registeredSince(before), false);
  const attachment = api.window.document.createElement('img');
  attachment.src = 'blob:new-composer-attachment';
  api.window.document.querySelector('form').appendChild(attachment);
  assert.equal(connector.registeredSince(before), true);
});

test('attachment snapshot does not treat a different composer and its old previews as an upload', (t) => {
  const api = setup('https://gemini.google.com/app',
    '<!doctype html><body><form><textarea></textarea></form></body>');
  t.after(() => api.window.close());
  const before = api.connector.attachmentSnapshot();
  api.window.document.querySelector('form').remove();
  const form = api.window.document.createElement('form');
  form.appendChild(api.window.document.createElement('textarea'));
  const oldPreview = api.window.document.createElement('img');
  oldPreview.src = 'blob:old-other-conversation';
  form.appendChild(oldPreview);
  api.window.document.body.appendChild(form);
  assert.equal(api.connector.registeredSince(before), false);
});

test('ChatGPT enters generating state before the response section appears', async (t) => {
  const dom = new JSDOM(
    '<!doctype html><body><main id="main"></main>'
      + '<textarea id="prompt-textarea">请分析这张图片</textarea>'
      + '<button id="composer-submit-button" type="button">发送</button></body>',
    { url: 'https://chatgpt.com/', runScripts: 'outside-only', pretendToBeVisual: true },
  );
  dom.window.__ZRA_TEST__ = {};
  Object.assign(dom.window, {
    GM_getValue: (_key, fallback) => fallback,
    GM_setValue: () => {},
    GM_addValueChangeListener: () => {},
    GM_registerMenuCommand: () => {},
    GM_notification: () => {},
    GM_info: { script: { version: 'test' } },
    GM_xmlhttpRequest: () => ({ abort() {} }),
    unsafeWindow: dom.window,
  });
  dom.window.setInterval = () => 0;
  dom.window.eval(SOURCE);
  const connector = dom.window.__ZRA_TEST__.connector;
  const input = dom.window.document.getElementById('prompt-textarea');
  const button = dom.window.document.getElementById('composer-submit-button');
  // jsdom reports zero-sized elements, while the real page exposes both nodes.
  input.getBoundingClientRect = () => ({ width: 300, height: 40 });
  button.getBoundingClientRect = () => ({ width: 80, height: 32 });
  button.addEventListener('click', () => {
    // ChatGPT can switch to its generating/stop state before the new turn is
    // mounted under #main. That state is the send acknowledgement we need.
    button.disabled = true;
    button.setAttribute('aria-label', 'Stop generating');
  });

  t.after(() => dom.window.close());
  const sent = await connector.handleSend('#composer-submit-button', '#main section');
  assert.equal(sent, true);
  assert.equal(connector.awaitingManualSend, false, 'accepted send must not enter manual fallback');
});

test('disabled send control alone does not count as sent and never retries into cancel', async (t) => {
  const api = setup(
    'https://chatgpt.com/',
    '<!doctype html><body><main id="main"></main>'
      + '<textarea id="prompt-textarea">问题</textarea>'
      + '<button id="composer-submit-button" type="button">发送</button></body>',
  );
  const connector = api.connector;
  const input = api.window.document.getElementById('prompt-textarea');
  const button = api.window.document.getElementById('composer-submit-button');
  input.getBoundingClientRect = () => ({ width: 300, height: 40 });
  button.getBoundingClientRect = () => ({ width: 80, height: 32 });
  let clicks = 0;
  button.addEventListener('click', () => {
    clicks += 1;
    button.disabled = true;
  });
  connector.waitForValue = async (check) => check() || null;
  connector.notifySidebar = async () => {};

  const sent = await connector.handleSend('#composer-submit-button', '#main section');
  assert.equal(sent, true, 'manual fallback keeps the task alive');
  assert.equal(clicks, 1, 'an uncertain click is not retried as a possible cancel');
  assert.equal(connector.awaitingManualSend, true);
  t.after(() => api.window.close());
});

test('a site that submits on mousedown never receives a second click', async t => {
  const { connector: c, document, editor, log } = pdfFixture(t);
  c.currentTaskId = 'press'; c.lastTask = {};
  editor.value = 'question';
  document.querySelector('button').onmousedown = () => { editor.value = ''; };
  await c.handleSend(c.config.input.send, c.config.input.message);
  assert.equal(log.sends, 0);
  assert.equal(c.lastTask.send.acknowledgement, 'editor-cleared');
});

test('ChatGPT skips a media control and awaits a late hidden-tab acknowledgement without requesting another send', async t => {
  const { connector: c, document, editor, log } = pdfFixture(t, 'https://chatgpt.com/');
  Object.defineProperty(document, 'hidden', { value: true });
  editor.id = 'prompt-textarea';
  const send = document.querySelector('button');
  send.id = 'composer-submit-button';
  send.insertAdjacentHTML('beforebegin', '<button type="submit" aria-label="Stop recording"></button>');
  c.currentTaskId = 'background'; c.lastTask = {};
  c.waitForValue = async check => check();
  await c.handleSend(c.config.input.send, c.config.input.message);
  assert.equal(log.sends, 1);
  assert.deepEqual(log.notices, []);
  assert.ok(c.manualBaseline);
  assert.equal(c.awaitingManualSend, false);
  document.querySelector('main').innerHTML = '<div data-message-author-role="user">question</div>';
  c.sampleChatGPTAnswer();
  assert.equal(c.lastTask.sendAcknowledged, true);
});

for (const effect of ['outside-stop-before', 'outside-stop-after', 'input-cleared', 'history-remount', 'request-before', 'request-after']) {
  test(`Gemini does not acknowledge an unsent prompt from ${effect}`, async (t) => {
    const api = setup('https://gemini.google.com/app', '<body><main><user-query><user-query-content><div class="user-query-container">旧问题</div></user-query-content></user-query></main>'
      + '<aside></aside><form><rich-textarea><div class="textarea" contenteditable="true">本轮问题</div></rich-textarea>'
      + '<button class="send-button" type="button" aria-label="Send message">发送</button></form></body>');
    t.after(() => api.window.close());
    const c = api.connector;
    c.isRunning = true; c.currentTaskId = 'gemini-unsent';
    let injected = false;
    c.waitForValue = async check => {
      if (effect === 'request-before' && !injected) {
        injected = true; c.proxy.beginRequest(c.currentTaskId)();
      }
      return check() || null;
    };
    c.notifySidebar = async () => {};
    const input = api.window.document.querySelector('.textarea');
    const send = api.window.document.querySelector('.send-button');
    input.getBoundingClientRect = () => ({ width: 300, height: 40 });
    send.getBoundingClientRect = () => ({ width: 80, height: 32 });
    const outsideStop = () => api.window.document.querySelector('aside').insertAdjacentHTML('beforeend', '<button aria-label="Stop generating">停止生成</button>');
    if (effect === 'outside-stop-before') outsideStop();
    let clicks = 0;
    send.addEventListener('click', () => {
      clicks++;
      if (effect === 'outside-stop-after') outsideStop();
      if (effect === 'input-cleared') input.textContent = '';
      if (effect === 'history-remount') api.window.document.querySelector('main').innerHTML = api.window.document.querySelector('main').innerHTML;
      if (effect === 'request-after') c.proxy.beginRequest(c.currentTaskId)();
    });
    await c.handleSend(c.config.input.send, c.config.input.message);
    assert.equal(clicks, 1, 'an unrelated control must not suppress the real send click');
    assert.equal(c.awaitingManualSend, true, 'an unrelated request or DOM change does not prove this prompt was submitted');
  });
}

test('Gemini ignores edited and remounted history before a genuine new turn', t => {
  const { connector: c, window } = setup(undefined, '<main><user-query data-turn-id="old">history</user-query>'
    + '<model-response><message-content>stale</message-content></model-response></main>');
  t.after(() => window.close());
  c.isRunning = true; c.isSendingUpdate = true; c.currentTaskId = 'pending'; c.lastTask = {};
  c.captureGeminiTurn();
  c.manualBaseline = c.captureBaseline(c.config.input.message);
  const main = window.document.querySelector('main');
  main.firstElementChild.append(' updated');
  c.sampleGeminiAnswer();
  assert.ok(c.manualBaseline);
  main.innerHTML = main.innerHTML;
  c.sampleGeminiAnswer();
  assert.equal(c.accumulatedText, '');
  c.manualBaseline = null;
  c.sampleGeminiAnswer();
  assert.equal(c.accumulatedText, '');
  main.insertAdjacentHTML('beforeend', '<user-query data-turn-id="new">question</user-query>'
    + '<model-response><message-content>current</message-content></model-response>');
  c.sampleGeminiAnswer();
  assert.equal(c.accumulatedText, 'current');
});

test('Gemini send baseline counts each nested user turn once', (t) => {
  const api = setup('https://gemini.google.com/app', '<body><main><user-query><user-query-content>旧问题</user-query-content></user-query></main></body>');
  t.after(() => api.window.close());
  const c = api.connector;
  const baseline = c.captureBaseline(c.config.input.message);
  assert.equal(baseline.count, 1);
  api.window.document.querySelector('user-query-content').replaceWith(api.window.document.createElement('user-query-content'));
  api.window.document.querySelector('user-query-content').textContent = '旧问题';
  assert.equal(c.conversationAdvanced(baseline), false, 'remounting a nested content node is not a new turn');
  const main = api.window.document.querySelector('main');
  main.innerHTML = '<user-query>更早的问题</user-query>' + main.innerHTML;
  assert.equal(c.conversationAdvanced(baseline), false, 'prepending older turns during a remount is not a send');
  main.insertAdjacentHTML('beforeend', '<user-query>新问题</user-query>');
  assert.equal(c.newUserTurn(baseline, c.geminiUserNodes()), main.lastElementChild);
});

for (const phase of ['waiting', 'click']) {
  test('a transfer error during ' + phase + ' ends handleSend without acknowledgement', async t => {
    const { connector: c, window, document } = geminiPaperTile(t);
    c.currentTaskId = 'interrupted'; c.isRunning = true; c.lastTask = { sendAcknowledged: false };
    window.Element.prototype.getBoundingClientRect = () => ({ width: 80, height: 30 });
    c.waitForValue = async check => { if (phase === 'waiting') c.transferError = 'interrupted'; return check(); };
    document.querySelector('button').onclick = () => { c.transferError = 'interrupted'; };
    assert.equal(await c.handleSend(c.config.input.send, c.config.input.message), false);
    assert.equal(c.lastTask.send.clicked, phase === 'click');
    assert.equal(c.lastTask.sendAcknowledged, false);
    assert.ok(!c.lastTask.send.acknowledgement);
    assert.equal(c.awaitingManualSend, false);
  });
}

for (const phase of ['waiting', 'before-mousedown', 'mouseup']) {
  test('Gemini recognises submission during ' + phase + ' before rechecking the consumed PDF draft', async t => {
    const { connector: c, window, document, editor } = geminiPaperTile(t);
    c.currentTaskId = 'manual'; c.isRunning = true; c.lastTask = {};
    window.Element.prototype.getBoundingClientRect = () => ({ width: 80, height: 30 });
    const button = document.querySelector('button');
    editor.textContent = 'question';
    let clicks = 0;
    button.onclick = () => clicks++;
    c.waitForCondition = async check => {
      if (phase === 'waiting') {
        button.disabled = true;
        assert.equal(check(), null);
        editor.textContent = '';
        c.onNewData('answer', true, 'network');
      }
      const ready = check();
      if (phase === 'before-mousedown') {
        editor.textContent = '';
        document.body.insertAdjacentHTML('beforeend', '<user-query>question</user-query>');
      }
      return ready;
    };
    if (phase === 'mouseup') button.onmouseup = () => { editor.textContent = ''; button.setAttribute('aria-label', 'Stop generating'); };
    const checkDraft = () => { if (!editor.textContent) throw new Error('draft consumed'); };
    assert.equal(await c.handleSend(c.config.input.send, c.config.input.message, checkDraft), true);
    assert.ok(c.lastTask.send.acknowledgement);
    assert.equal(clicks, 0);
    assert.equal(c.awaitingManualSend, false);
  });
}

test('hidden Gemini click waits for the late user turn without asking for a second send', async t => {
  const api = setup(undefined, '<main><user-query>历史</user-query></main><form><rich-textarea>'
    + '<div class="textarea" contenteditable="true"></div></rich-textarea><button class="send-button">Send</button></form>',
    w => { Object.defineProperty(w.document, 'hidden', { value: true }); });
  t.after(() => api.window.close());
  const c = api.connector;
  c.isRunning = true;
  c.waitForValue = async check => check() || null;
  const doc = api.window.document;
  const notices = [];
  c.notifySidebar = async message => notices.push(message);
  api.window.Element.prototype.getBoundingClientRect = () => ({ width: 80, height: 30 });
  let clicks = 0;
  doc.querySelector('button').addEventListener('click', event => { event.preventDefault(); clicks++; });
  c.fillInput = async (_, text) => { doc.querySelector('.textarea').textContent = text; return true; };
  await c.executeTask({ id: 'hidden-click', messages: [{ type: 'text', text: '问题' }] });
  assert.equal(c.lastTask.phase, 'waiting-send-confirmation');
  assert.equal(c.awaitingManualSend, false);
  assert.equal(c.lastTask.sendAcknowledged, false);
  assert.deepEqual(notices, []);
  const main = doc.querySelector('main');
  main.innerHTML = main.innerHTML; // Gemini can redraw history while the click is pending.
  c.sampleGeminiAnswer();
  assert.equal(c.lastTask.sendAcknowledged, false);
  main.insertAdjacentHTML('beforeend', '<user-query>问题</user-query>');
  c.sampleGeminiAnswer();
  assert.equal(c.lastTask.sendAcknowledged, true);
  assert.equal(c.lastTask.phase, 'waiting-answer');
  main.insertAdjacentHTML('beforeend', '<model-response><message-content>回答</message-content></model-response>');
  c.sampleGeminiAnswer();
  assert.equal(c.accumulatedText, '回答');
  assert.equal(c.lastTask.phase, 'receiving');
  assert.equal(clicks, 1);
});

for (const tree of ['light', 'shadow']) {
  test('Gemini clicks the native send button inside the ' + tree + ' host only when enabled', async t => {
    const api = setup(undefined, '<main></main><form><rich-textarea><div class="textarea">问题</div></rich-textarea>'
      + '<gem-icon-button class="send-button"></gem-icon-button></form>');
    t.after(() => api.window.close());
    const c = api.connector;
    c.currentTaskId = 'native-send'; c.lastTask = { id: c.currentTaskId }; c.isRunning = true;
    const doc = api.window.document;
    api.window.Element.prototype.getBoundingClientRect = () => ({ width: 80, height: 30 });
    const host = doc.querySelector('gem-icon-button');
    const root = tree === 'light' ? host : host.attachShadow({ mode: 'open' });
    root.innerHTML = '<button type="button" disabled aria-label="Send message">Send</button>';
    const button = root.querySelector('button');
    let nativeClicks = 0, hostClicks = 0;
    host.addEventListener('click', event => { if (event.composedPath()[0] === host) hostClicks++; });
    button.addEventListener('click', () => {
      nativeClicks++;
      doc.querySelector('main').innerHTML = '<user-query>问题</user-query>';
    });
    c.waitForCondition = async check => {
      assert.equal(check(), null, 'the component is mounted but the native button is disabled');
      button.disabled = false;
      host.setAttribute('aria-disabled', 'true');
      assert.equal(check(), null, 'the host disables the inner button');
      host.removeAttribute('aria-disabled');
      button.setAttribute('aria-label', 'Stop generating');
      assert.equal(c.hasStreamingControl(doc.querySelector('form')), true);
      assert.equal(check(), null, 'never click a Stop button');
      button.setAttribute('aria-label', 'Send message');
      return check();
    };
    c.waitForValue = async check => check();
    await c.handleSend(c.config.input.send, c.config.input.message);
    assert.deepEqual([nativeClicks, hostClicks], [1, 0]);
    assert.equal(c.lastTask.send.buttonBefore.tag, 'button');
    assert.equal(c.lastTask.send.acknowledgement, 'new-user-turn');
  });
}

test('a send button repurposed for stopping dictation cannot be clicked or acknowledge a send', async t => {
  const { connector: c, window } = setup(undefined, '<form><rich-textarea><div class="textarea">question</div></rich-textarea>'
    + '<button type="button" class="send-button">Send</button></form>');
  t.after(() => window.close());
  c.currentTaskId = 'mic'; c.isRunning = true;
  window.Element.prototype.getBoundingClientRect = () => ({ width: 80, height: 30 });
  const button = window.document.querySelector('button');
  let clicks = 0;
  button.onmouseup = () => button.setAttribute('aria-label', 'Stop recording');
  button.onclick = () => clicks++;
  c.waitForValue = async check => check();
  c.notifySidebar = async () => {};
  await assert.rejects(c.handleSend(c.config.input.send, c.config.input.message), /发送按钮已切换/);
  assert.equal(c.composerStreaming(), false);
  assert.equal(clicks, 0);
});

test('Gemini does not click a native send button that turns into Stop on mouseup', async t => {
  const api = setup(undefined, '<form><rich-textarea><div class="textarea">问题</div></rich-textarea>'
    + '<gem-icon-button class="send-button"><button type="button">Send</button></gem-icon-button></form>');
  t.after(() => api.window.close());
  const c = api.connector;
  c.currentTaskId = 'changing-button'; c.lastTask = { id: c.currentTaskId }; c.isRunning = true;
  api.window.Element.prototype.getBoundingClientRect = () => ({ width: 80, height: 30 });
  const button = api.window.document.querySelector('button');
  button.addEventListener('mouseup', () => button.setAttribute('aria-label', 'Stop generating'));
  let clicks = 0;
  button.addEventListener('click', () => clicks++);
  await assert.rejects(c.handleSend(c.config.input.send, c.config.input.message), /发送按钮已切换/);
  assert.equal(clicks, 0);
  assert.equal(c.lastTask.send.clicked, false);
});

test('Gemini DOM-only wake finishes a stable tail when both terminal controls arrive', async t => {
  const api = setup(undefined, '<main></main><form><rich-textarea><div class="textarea"></div></rich-textarea>'
    + '<button aria-label="Stop generating"></button></form>', w => {
    Object.defineProperty(w.document, 'hidden', { value: true });
    w.setTimeout = w.setInterval = () => 1;
  });
  t.after(() => api.window.close());
  const c = api.connector;
  c.isRunning = c.isConnected = c.supportsDomWake = true;
  c.currentTaskId = 'hidden-tail';
  c.lastTask = { id: c.currentTaskId };
  c.captureGeminiTurn();
  let now = Date.now();
  api.window.Date.now = () => now;
  const doc = api.window.document;
  doc.querySelector('main').innerHTML = '<user-query>问题</user-query><model-response><message-content></message-content></model-response>';
  const body = doc.querySelector('message-content');
  body.textContent = '甲'.repeat(1323);
  const updates = [];
  let wake;
  api.window.GM_xmlhttpRequest = options => {
    const payload = JSON.parse(options.data);
    if (payload.action === 'domWake') wake = options;
    else { updates.push(payload); queueMicrotask(() => reply(options, { ok: true })); }
    return { abort() {} };
  };
  c.domWatchInterval = 1;
  const running = c.startDomWake();
  const sample = async ms => { now += ms; reply(wake, { ok: true }); await settleBrowser(); };
  await sample(2000);
  await sample(24000);
  assert.equal(updates.some(u => u.isDone), false, 'a long pause under Stop is still partial');
  body.textContent += '乙'.repeat(982);
  await sample(2000);
  body.parentElement.insertAdjacentHTML('beforeend', '<message-actions><button aria-label="Copy response"></button></message-actions>');
  doc.querySelector('form button').setAttribute('aria-label', 'Microphone');
  body.parentElement.setAttribute('aria-busy', 'true');
  await sample(2000);
  assert.equal(updates.some(u => u.isDone), false, 'busy vetoes both controls');
  body.parentElement.removeAttribute('aria-busy');
  c.proxy.activeRequests.set(c.currentTaskId, 1);
  await sample(2000);
  assert.equal(updates.some(u => u.isDone), false, 'an open request vetoes both controls');
  c.proxy.activeRequests.delete(c.currentTaskId);
  await sample(100);
  assert.deepEqual(updates.filter(u => u.isDone).map(u => u.text), [body.textContent]);
  await running;
  assert.equal(c.currentTaskId, null);
});

for (const [path, response] of [
  ['progress', { error: 'TASK_FINISHED' }],
  ['heartbeat', { error: 'UNKNOWN_TASK' }],
  ['domWake', { error: 'TASK_FINISHED' }],
  ['notice', { error: 'TASK_CLOSED', complete: true }],
  ['failure', { error: 'TASK_FINISHED' }],
  ['progress', { ok: true, complete: true }],
]) {
  test('terminal ' + path + ' reply releases the old task and claims the next: ' + JSON.stringify(response), async t => {
    const api = setup();
    t.after(() => api.window.close());
    const c = api.connector;
    c.isRunning = c.isConnected = c.supportsHeartbeat = c.supportsDomWake = true;
    c.hasLock = () => true;
    c.currentTaskId = 'old';
    c.accumulatedText = '回答';
    c.domWatchInterval = 1;
    const actions = [];
    c.executeTask = task => { c.currentTaskId = task.id; };
    api.window.GM_xmlhttpRequest = options => {
      const { action } = JSON.parse(options.data);
      if (action === 'connect') return { abort() {} }; // Ignore the fixture's startup handshake.
      actions.push(action);
      queueMicrotask(() => reply(options, action === 'poll' ? { task: { id: 'next' } } : response));
      return { abort() {} };
    };
    if (path === 'progress') await c.performUpdate();
    if (path === 'heartbeat') await c.sendHeartbeat();
    if (path === 'domWake') await c.startDomWake();
    if (path === 'notice') await c.notifySidebar('上传已就绪');
    if (path === 'failure') await c.reportFailure('网页生成失败');
    await settleBrowser();
    assert.equal(c.currentTaskId, 'next');
    assert.equal(c.isSendingUpdate, false);
    assert.equal(c.domWatchInterval, null);
    assert.deepEqual(actions, [path === 'domWake' ? 'domWake' : 'update', 'poll']);
  });
}

test('a recoverable heartbeat retains the task and a late terminal notice cannot release a replacement', async t => {
  const api = setup();
  t.after(() => api.window.close());
  const c = api.connector;
  c.currentTaskId = 'expired'; c.isRunning = c.isConnected = c.supportsHeartbeat = true;
  c.accumulatedText = '部分回答';
  let flushed = 0, notice;
  c.flushData = () => flushed++;
  api.window.GM_xmlhttpRequest = options => {
    if (JSON.parse(options.data).heartbeat) queueMicrotask(() => reply(options, { ok: true, complete: true, recoverable: true }));
    else notice = options;
    return { abort() {} };
  };
  await c.sendHeartbeat();
  assert.equal(c.currentTaskId, 'expired');
  assert.equal(flushed, 1);
  const pending = c.notifySidebar('状态');
  c.currentTaskId = 'replacement';
  reply(notice, { error: 'TASK_FINISHED' });
  await pending;
  assert.equal(c.currentTaskId, 'replacement');
});

for (const effect of ['repeated-prompt', 'cancelled']) {
  test(`Gemini send confirmation handles ${effect}`, async (t) => {
    const api = setup('https://gemini.google.com/app', '<body><main><user-query><div class="query-text">问题</div></user-query></main>'
      + '<div class="input-area"><form><rich-textarea><div class="textarea" contenteditable="true">问题</div></rich-textarea></form>'
      + '<button class="send-button" type="button">发送</button></div></body>');
    t.after(() => api.window.close());
    const c = api.connector;
    c.isRunning = true; c.currentTaskId = 'gemini-confirmation';
    c.waitForValue = async check => check() || null;
    c.notifySidebar = async () => {};
    const input = api.window.document.querySelector('.textarea');
    input.getBoundingClientRect = () => ({ width: 300, height: 40 });
    const send = api.window.document.querySelector('.send-button');
    send.getBoundingClientRect = () => ({ width: 80, height: 32 });
    let clicks = 0;
    send.addEventListener('click', () => {
      clicks++;
      if (effect === 'cancelled') { c.resetTaskState('cancelled'); return; }
      api.window.document.querySelector('main').innerHTML = '<user-query><div class="query-text">问题</div></user-query>';
      input.textContent = ''; send.setAttribute('aria-label', 'Stop generating');
    });
    assert.equal(await c.handleSend(c.config.input.send, c.config.input.message), effect !== 'cancelled');
    assert.equal(clicks, 1);
    assert.equal(c.awaitingManualSend, false);
  });
}

test('Gemini accepts a new user-query with query-text as send acknowledgement', async (t) => {
  const api = setup('https://gemini.google.com/app', '<body><main></main><form><rich-textarea><div class="textarea" contenteditable="true">问题</div></rich-textarea>'
    + '<button class="send-button" type="button">发送</button></form></body>');
  t.after(() => api.window.close());
  const c = api.connector;
  c.isRunning = true; c.currentTaskId = 'gemini-query-text';
  c.waitForValue = async check => check() || null;
  c.notifySidebar = async () => {};
  api.window.document.querySelector('.textarea').getBoundingClientRect = () => ({ width: 300, height: 40 });
  const send = api.window.document.querySelector('.send-button');
  send.getBoundingClientRect = () => ({ width: 80, height: 32 });
  send.addEventListener('click', () => api.window.document.querySelector('main').insertAdjacentHTML('beforeend', '<user-query><div class="query-text">问题</div></user-query>'));
  assert.equal(await c.handleSend(c.config.input.send, c.config.input.message), true);
  assert.equal(c.awaitingManualSend, false, 'the current user turn is sufficient evidence even before the composer clears');
});

test('Gemini commits text through the editor paste transaction before sending', async (t) => {
  const api = setup('https://gemini.google.com/app', '<body><form><rich-textarea><div class="textarea ql-editor ql-blank" contenteditable="true"></div></rich-textarea>'
    + '<button class="send-button" disabled>发送</button></form></body>');
  t.after(() => api.window.close());
  const input = api.window.document.querySelector('.textarea');
  input.getBoundingClientRect = () => ({ width: 300, height: 40 });
  api.window.DataTransfer = class { setData(type, value) { this.text = value; } getData() { return this.text; } };
  api.window.document.execCommand = () => false;
  let pastes = 0;
  input.addEventListener('paste', event => {
    event.preventDefault(); pastes++;
    setTimeout(() => {
      input.textContent = event.clipboardData.getData('text/plain');
      input.classList.remove('ql-blank');
      api.window.document.querySelector('button').disabled = false;
    }, 80);
  });
  assert.equal(await api.connector.fillInput(api.connector.config.input.text, '完整问题\n第二段'), true);
  assert.equal(pastes, 1, 'Gemini must receive one editor transaction instead of only a textContent mutation');
  assert.equal(input.classList.contains('ql-blank'), false);
  assert.equal(api.window.document.querySelector('button').disabled, false);
});

test('Gemini fallback verifies the entire prompt and never repeats an unhandled paste', async t => {
  const { connector: c, window } = setup(undefined, '<rich-textarea><div class="textarea" contenteditable="true"></div></rich-textarea>');
  t.after(() => window.close());
  const editor = window.document.querySelector('.textarea');
  editor.getBoundingClientRect = () => ({ width: 100 });
  window.DataTransfer = class { setData() {} };
  let pastes = 0;
  editor.addEventListener('paste', () => pastes++);
  window.document.execCommand = () => { editor.textContent = 'partial'; return true; };
  c.waitForValue = async check => check();
  assert.equal(await c.fillInput(c.config.input.text, 'whole prompt'), false);
  editor.textContent = '';
  window.document.execCommand = () => false;
  assert.equal(await c.refillByReplace(c.config.input.text, 'whole prompt'), true);
  assert.equal(pastes, 1);
  assert.equal(editor.textContent, 'whole prompt');
});

test('Kimi selects the editor contents for one plain text paste', async t => {
  const { connector: c, window } = setup('https://www.kimi.com/', '<div contenteditable="true">previous</div>');
  t.after(() => window.close());
  const editor = window.document.querySelector('div');
  editor.getBoundingClientRect = () => ({ width: 100 });
  window.DataTransfer = class { setData() {} };
  const selected = [];
  editor.addEventListener('paste', () => { selected.push(String(window.getSelection())); editor.textContent = 'updated'; });
  assert.equal(await c.fillInput(c.config.input.text, 'updated'), true);
  assert.deepEqual(selected, ['previous']);
});

test('Claude fills literal paragraphs when the page forbids setting innerHTML', async t => {
  const { connector: c, window } = setup('https://claude.ai/new', '<div contenteditable="true"></div>');
  t.after(() => window.close());
  const editor = window.document.querySelector('div');
  editor.getBoundingClientRect = () => ({ width: 100 });
  Object.defineProperty(editor, 'innerHTML', { set() { throw new Error('TrustedHTML required'); } });
  assert.equal(await c.fillInput(c.config.input.text, 'a < b\n\n<img>'), true);
  assert.deepEqual([...editor.children].map(p => p.textContent), ['a < b', '', '<img>']);
  assert.equal(editor.querySelector('img'), null);
});

test('Gemini DOM text in a blank Quill model is not accepted as filled input', (t) => {
  const api = setup('https://gemini.google.com/app', '<body><rich-textarea><div class="textarea ql-editor ql-blank" contenteditable="true">仅写入 DOM 的问题</div></rich-textarea></body>');
  t.after(() => api.window.close());
  assert.equal(api.connector.inputAccepts(api.connector.config.input.text, '仅写入 DOM 的问题'), false);
});

test('empty message baseline needs a real conversation advance', () => {
  const api = setup(
    'https://chatgpt.com/',
    '<!doctype html><body><main id="main"></main></body>',
  );
  const connector = api.connector;
  const baseline = connector.captureBaseline('#main section');
  assert.equal(connector.conversationAdvanced(baseline), false);
  const section = api.window.document.createElement('section');
  api.window.document.getElementById('main').appendChild(section);
  assert.equal(connector.conversationAdvanced(baseline), true);
  api.window.close();
});

test('ChatGPT editor receives one paste transaction, not a DOM-only or duplicate prompt', async (t) => {
  const api = setup('https://chatgpt.com/', '<body><form><div contenteditable="true" id="prompt-textarea">old draft</div></form></body>');
  t.after(() => api.window.close());
  const input = api.window.document.querySelector('#prompt-textarea');
  input.getBoundingClientRect = () => ({ width: 300, height: 40 });
  let pastes = 0, commands = 0;
  api.window.DataTransfer = class {
    setData(type, value) { this.value = value; }
    getData() { return this.value; }
  };
  api.window.document.execCommand = () => { commands++; return false; };
  input.addEventListener('paste', event => {
    event.preventDefault(); pastes++;
    setTimeout(() => { input.textContent = event.clipboardData.getData('text/plain'); }, 180);
  });
  assert.equal(await api.connector.fillInput(api.connector.config.input.text, 'new question'), true);
  assert.equal(input.textContent, 'new question');
  assert.equal(pastes, 1);
  assert.equal(commands, 0, 'an accepted editor transaction must not race a second insertion');
  input.textContent = 'old unrelated draft that is much longer than question';
  assert.equal(api.connector.inputAccepts(api.connector.config.input.text, 'question'), false);
});

test('ChatGPT long pasted-text attachment commits even when the editor stays empty', async (t) => {
  const api = setup('https://chatgpt.com/', '<body><form>'
    + '<div contenteditable="true" id="prompt-textarea"><p><br></p></div>'
    + '<button id="composer-submit-button" disabled>发送</button></form></body>');
  t.after(() => api.window.close());
  const document = api.window.document;
  const input = document.querySelector('#prompt-textarea');
  input.getBoundingClientRect = () => ({ width: 300, height: 40 });
  api.window.DataTransfer = class {
    setData(type, value) { this.value = value; }
    getData() { return this.value; }
  };
  let pastes = 0;
  input.addEventListener('paste', event => {
    event.preventDefault(); pastes++;
    const card = document.createElement('button');
    card.type = 'button';
    card.innerHTML = '<span>论文：SeisMoLLM Advanci...</span><span>已粘贴的文本</span>';
    input.before(card);
    document.querySelector('#composer-submit-button').disabled = false;
  });
  const prompt = '论文：SeisMoLLM Advancing Seismic Modeling\n请整理知识沉淀。\n'
    + '完整历史问题与回答。'.repeat(2000);
  assert.equal(await api.connector.fillInput(api.connector.config.input.text, prompt), true);
  assert.equal(api.connector.inputAccepts(api.connector.config.input.text, prompt), true,
    'the send preflight must recognize the same attachment accepted during fill');
  assert.equal(api.connector.readText(input), '');
  assert.equal(pastes, 1, 'an attachment accepted by ChatGPT must not be pasted a second time');
  assert.equal(api.connector.inputAccepts(api.connector.config.input.text, 'different question'), false);
  api.connector.resetTaskState();
  assert.equal(api.connector.inputAccepts(api.connector.config.input.text, prompt), false,
    'a card from a previous task cannot authorize a new send');
});

test('ChatGPT pasted-text snapshots reject old cards, history, images and composer remounts', (t) => {
  const api = setup('https://chatgpt.com/', '<body><main></main><form>'
    + '<button type="button" id="old"><span>Previous title</span><span>Pasted text</span></button>'
    + '<div contenteditable="true" id="prompt-textarea"></div></form></body>');
  t.after(() => api.window.close());
  const c = api.connector, doc = api.window.document;
  const before = c.pastedTextSnapshot();
  assert.equal(before.nodes.size, 1);
  c.chatGPTTextPaste = { taskId: c.currentTaskId, text: 'next', before };
  const check = () => c.inputAccepts(c.config.input.text, 'next');
  assert.equal(check(), false, 'an existing text card is not a new paste');
  doc.querySelector('#old').replaceWith(doc.querySelector('#old').cloneNode(true));
  assert.equal(check(), false, 're-rendering an old card is not registration');
  const duplicateTitle = doc.querySelector('#old').cloneNode(true);
  duplicateTitle.removeAttribute('id'); doc.querySelector('form').appendChild(duplicateTitle);
  assert.equal(check(), true, 'a genuinely additional text card may have the same paper title');
  duplicateTitle.remove();
  assert.equal(check(), false);
  doc.querySelector('main').innerHTML = '<button><span>new</span><span>Pasted text</span></button>';
  doc.querySelector('form').insertAdjacentHTML('beforeend', '<img src="blob:screenshot"><div aria-busy="true"></div>');
  assert.equal(check(), false, 'history, image previews and progress mutations are not text attachments');
  const newCard = doc.createElement('button');
  newCard.type = 'button'; newCard.innerHTML = '<span>next</span><span>Pasted text</span>';
  doc.querySelector('form').appendChild(newCard);
  assert.equal(check(), true);
  newCard.hidden = true;
  assert.equal(check(), false, 'hidden cards do not count');
  newCard.hidden = false;
  doc.querySelector('#prompt-textarea').textContent = 'unrelated draft';
  assert.equal(check(), false, 'a text card must not authorize sending another draft');
  doc.querySelector('#prompt-textarea').textContent = '';
  doc.querySelector('form').replaceWith(doc.querySelector('form').cloneNode(true));
  assert.equal(check(), false, 'another composer cannot inherit the paste acknowledgment');
});

test('ChatGPT text-card readiness waits for processing, then sends exactly once', async (t) => {
  const api = setup('https://chatgpt.com/', '<body><main></main><form>'
    + '<div contenteditable="true" id="prompt-textarea"></div>'
    + '<button id="composer-submit-button" disabled>Send</button></form></body>');
  t.after(() => api.window.close());
  const c = api.connector, doc = api.window.document;
  const input = doc.querySelector('#prompt-textarea'), send = doc.querySelector('#composer-submit-button');
  input.getBoundingClientRect = send.getBoundingClientRect = () => ({ width: 300, height: 40 });
  api.window.DataTransfer = class {
    setData(type, value) { this.value = value; }
    getData() { return this.value; }
  };
  let pastes = 0, sends = 0, processed = false;
  const prompt = 'FIRST QUESTION\n' + 'full history '.repeat(2000) + '\nLAST ANSWER';
  input.addEventListener('paste', event => {
    event.preventDefault(); pastes++;
    assert.equal(event.clipboardData.getData('text/plain'), prompt, 'the full transcript is preserved');
    const card = doc.createElement('button'); card.type = 'button';
    card.innerHTML = '<span>FIRST QUESTION</span><span>Pasted text</span><span role="progressbar"></span>';
    input.before(card);
    setTimeout(() => { processed = true; card.querySelector('[role="progressbar"]').remove(); send.disabled = false; }, 250);
  });
  send.addEventListener('click', event => {
    event.preventDefault(); sends++;
    assert.equal(processed, true, 'processing finishes before Send');
    send.setAttribute('aria-label', 'Stop generating');
  });
  c.isRunning = true;
  c.startDomWatcher = () => {};
  const failures = [];
  c.reportFailure = async message => { failures.push(message); };
  await c.executeTask({ id: 'long-distill', messages: [{ type: 'text', text: prompt }] });
  assert.deepEqual(failures, []);
  assert.equal(pastes, 1); assert.equal(sends, 1);
  assert.equal(c.lastTask.sendAcknowledged, true);
  assert.equal(c.lastTask.inputDelivery.mode, 'pasted-text');
  assert.equal(c.lastTask.inputDelivery.textLength, prompt.length);
  assert.doesNotMatch(JSON.stringify(c.diagnosticReport()), /FIRST QUESTION|LAST ANSWER/);
});

test('ChatGPT text attachment upload errors fail without Send or a second paste', async (t) => {
  const api = setup('https://chatgpt.com/', '<body><form>'
    + '<div contenteditable="true" id="prompt-textarea"></div></form></body>');
  t.after(() => api.window.close());
  const input = api.window.document.querySelector('#prompt-textarea');
  input.getBoundingClientRect = () => ({ width: 300, height: 40 });
  api.window.DataTransfer = class { setData() {} };
  let pastes = 0;
  input.addEventListener('paste', event => {
    event.preventDefault(); pastes++;
    input.insertAdjacentHTML('beforebegin', '<button type="button"><span>Pasted text</span><span>Upload failed</span></button>');
  });
  await assert.rejects(api.connector.fillInput(api.connector.config.input.text, 'long text'), /文本附件上传失败/);
  assert.equal(pastes, 1);
});

test('an active task cannot be replaced by the next queued task', async (t) => {
  const api = setup('https://chatgpt.com/');
  t.after(() => api.window.close());
  const connector = api.connector;
  connector.isRunning = true; connector.isConnected = true; connector.hasLock = () => true;
  connector.currentTaskId = 'still-answering'; connector.isSendingUpdate = false;
  let polls = 0;
  api.window.GM_xmlhttpRequest = () => { polls++; return { abort() {} }; };
  void connector.startPolling();
  assert.equal(polls, 0);
});

test('ChatGPT pending fetch headers veto completion until the response stream closes', async (t) => {
  const api = setup('https://chatgpt.com/');
  t.after(() => api.window.close());
  const connector = api.connector;
  connector.currentTaskId = 'pending-request'; connector.isRunning = true;
  let resolveFetch;
  api.window.fetch = () => new Promise(resolve => { resolveFetch = resolve; });
  connector.proxy.setupFetch();
  const fetch = api.window.fetch('/backend-api/f/conversation');
  assert.equal(connector.proxy.activeRequests?.get('pending-request'), 1);
  resolveFetch({ ok: true, clone: () => ({ body: new ReadableStream({ start(controller) { controller.close(); } }) }) });
  await fetch;
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(connector.proxy.activeRequests.get('pending-request') || 0, 0);
});

test('heartbeat is negotiated and never sends an empty answer to an older plugin', async (t) => {
  const api = setup('https://chatgpt.com/');
  t.after(() => api.window.close());
  const connector = api.connector;
  connector.isRunning = true; connector.isConnected = true; connector.currentTaskId = 'heartbeat';
  const requests = [];
  api.window.GM_xmlhttpRequest = options => {
    requests.push(JSON.parse(options.data));
    options.onload({ status: 200, responseText: '{"ok":true,"complete":false}' });
    return { abort() {} };
  };
  await connector.sendHeartbeat();
  assert.deepEqual(requests, []);
  connector.supportsHeartbeat = true;
  await connector.sendHeartbeat();
  assert.equal(requests[0].heartbeat, true);
  assert.equal('text' in requests[0], false);
  assert.equal(connector.currentTaskId, 'heartbeat');
});

test('a hidden ChatGPT action bar is not completion evidence', (t) => {
  const api = setup('https://chatgpt.com/', '<body><main></main><form><textarea id="prompt-textarea"></textarea></form></body>');
  t.after(() => api.window.close());
  const connector = api.connector;
  connector.isRunning = true; connector.currentTaskId = 'hidden-actions'; connector.isSendingUpdate = true;
  connector.captureChatGPTTurn();
  api.window.document.querySelector('main').innerHTML = '<div data-message-author-role="user">Q</div>'
    + '<article><div data-message-author-role="assistant">尚在回答</div>'
    + '<div hidden><button data-testid="copy-turn-action-button">Copy</button></div></article>';
  connector.sampleChatGPTAnswer(); connector.chatGPTStableSince = Date.now() - 5000;
  connector.sampleChatGPTAnswer();
  assert.equal(connector.doneSignal, false);
});

test('ChatGPT copy-code buttons are not answer completion controls', (t) => {
  const api = setup('https://chatgpt.com/', '<body><main></main><form><textarea id="prompt-textarea"></textarea></form></body>');
  t.after(() => api.window.close());
  const connector = api.connector;
  connector.isRunning = true; connector.currentTaskId = 'code-copy'; connector.isSendingUpdate = true;
  connector.captureChatGPTTurn();
  api.window.document.querySelector('main').innerHTML = '<div data-message-author-role="user">Q</div>'
    + '<article><div data-message-author-role="assistant"><pre><button aria-label="Copy">Copy code</button><code>partial</code></pre></div></article>';
  connector.sampleChatGPTAnswer(); connector.chatGPTStableSince = Date.now() - 5000;
  connector.sampleChatGPTAnswer();
  assert.equal(connector.doneSignal, false);
});

test('keepalive has a finite deadline and reports partial text as an error, never success', async (t) => {
  const api = setup('https://chatgpt.com/');
  t.after(() => api.window.close());
  const connector = api.connector;
  connector.isRunning = true; connector.isConnected = true; connector.supportsHeartbeat = true;
  connector.currentTaskId = 'timeout'; connector.taskStartedAt = Date.now() - 21 * 60 * 1000;
  connector.accumulatedText = '仍需保留的前半段';
  const requests = [];
  api.window.GM_xmlhttpRequest = options => {
    requests.push(JSON.parse(options.data)); options.onload({ status: 200, responseText: '{"ok":true}' });
    return { abort() {} };
  };
  await connector.sendHeartbeat();
  assert.match(requests[0].failed || '', /等待超时/);
  assert.equal(requests[0].text, '仍需保留的前半段');
  assert.equal(connector.currentTaskId, null);
});

test('an accepted upload that reports failure never falls through to paste or drop', async (t) => {
  const api = setup('https://chatgpt.com/', '<body><form><textarea id="prompt-textarea"></textarea></form></body>');
  t.after(() => api.window.close());
  const connector = api.connector;
  connector.isRunning = true; connector.currentTaskId = 'failed-image';
  let uploads = 0, pastes = 0;
  // Mock only the jsdom-missing FileList setter; actual delivery/confirmation runs.
  connector.pickFileInput = () => ({ set files(value) {}, dispatchEvent(event) {
    if (event.type !== 'change') return;
    uploads++;
    const card = api.window.document.createElement('div'); card.setAttribute('data-testid', 'attachment-card');
    card.textContent = 'Upload failed'; api.window.document.querySelector('form').append(card);
  } });
  api.window.document.querySelector('textarea').addEventListener('paste', () => pastes++);
  await assert.rejects(connector.deliverImages([{ data: 'aGVsbG8=', mediaType: 'image/png' }]), /上传失败/);
  assert.equal(uploads, 1); assert.equal(pastes, 0);
});

test('image preview outside the inner form is recognized without another paste or drop', async (t) => {
  const api = setup('https://chatgpt.com/', '<body><main><article><img src="blob:history"></article></main>'
    + '<div id="composer-shell"><div id="preview-row"></div><form><input type="file" accept="image/*">'
    + '<div id="prompt-textarea" contenteditable="true"></div></form></div></body>');
  t.after(() => api.window.close());
  const connector = api.connector;
  const wait = connector.waitForValue.bind(connector);
  connector.waitForValue = (check, timeout) => wait(check, timeout === 15000 ? 100 : timeout);
  const input = api.window.document.querySelector('input[type=file]');
  Object.defineProperty(input, 'files', { writable: true, value: null });
  input.addEventListener('change', () => {
    const card = api.window.document.createElement('div');
    card.style.backgroundImage = 'url("blob:uploaded-screenshot")';
    card.innerHTML = '<button aria-label="Remove screenshot.png">×</button>';
    api.window.document.querySelector('#preview-row').append(card);
  });
  let repeats = 0;
  api.window.document.querySelector('#prompt-textarea').addEventListener('paste', () => repeats++);
  api.window.document.querySelector('#prompt-textarea').addEventListener('drop', () => repeats++);
  assert.equal(await connector.deliverImages([{ data: 'aGVsbG8=', mediaType: 'image/png' }]), 'file-input');
  assert.equal(repeats, 0);
});

test('drag fallback waits for the new drop surface and always clears its overlay', async (t) => {
  const api = setup('https://chatgpt.com/', '<body><form><div id="prompt-textarea" contenteditable="true"></div></form></body>');
  t.after(() => api.window.close());
  const connector = api.connector;
  const wait = connector.waitForValue.bind(connector);
  connector.waitForValue = (check, timeout) => wait(check, timeout === 15000 ? 100 : timeout);
  const editor = api.window.document.querySelector('#prompt-textarea');
  editor.getBoundingClientRect = () => ({ left: 10, top: 20, width: 300, height: 40 });
  let overlay = null, drops = 0;
  editor.addEventListener('dragenter', () => {
    api.window.setTimeout(() => {
      overlay = api.window.document.createElement('div'); overlay.setAttribute('role', 'presentation');
      overlay.textContent = '添加任意内容'; api.window.document.body.append(overlay);
      overlay.addEventListener('drop', () => {
        drops++;
        const image = api.window.document.createElement('img'); image.src = 'blob:drop-success';
        api.window.document.querySelector('form').append(image);
      });
      overlay.addEventListener('dragleave', () => overlay.remove());
    }, 0);
  });
  api.window.document.elementFromPoint = () => overlay?.isConnected ? overlay : editor;
  assert.equal(await connector.deliverImages([{ data: 'aGVsbG8=', mediaType: 'image/png' }]), 'drop');
  assert.equal(drops, 1);
  assert.equal(overlay.isConnected, false);
});

test('Gemini DOM fallback returns the new model response, not the user query or an old answer', async (t) => {
  const api = setup('https://gemini.google.com/app', '<body><main><model-response><message-content>旧答案</message-content></model-response></main>'
    + '<form><rich-textarea><div class="textarea" contenteditable="true"></div></rich-textarea></form></body>');
  t.after(() => api.window.close());
  const intervals = [];
  api.window.setInterval = (...args) => { const id = setInterval(...args); intervals.push(id); return id; };
  api.window.clearInterval = clearInterval;
  t.after(() => intervals.forEach(clearInterval));
  const connector = api.connector;
  connector.isRunning = true; connector.currentTaskId = 'gemini-dom'; connector.isSendingUpdate = true;
  connector.startDomWatcher();
  api.window.document.querySelector('main').insertAdjacentHTML('beforeend', '<user-query-content><div class="user-query-container">解析图片</div></user-query-content>'
    + '<model-response><message-content><div class="markdown"><p>这是一张流程图。</p><p>最后的结论。</p></div></message-content>'
    + '<button aria-label="Copy response"><mat-icon data-mat-icon-name="copy"></mat-icon></button></model-response>');
  await new Promise(resolve => setTimeout(resolve, 1900));
  assert.match(connector.accumulatedText, /这是一张流程图[\s\S]*最后的结论/);
  assert.doesNotMatch(connector.accumulatedText, /旧答案|解析图片/);
  assert.equal(connector.doneSignal, true);
});

test('connected task heartbeats use the worker pacer when page intervals do not fire', async (t) => {
  let worker;
  const scheduled = [];
  const api = setup('https://gemini.google.com/app', '<body></body>', window => {
    window.URL.createObjectURL = () => 'blob:test-worker';
    window.Worker = class {
      constructor() { worker = this; }
      postMessage(message) { scheduled.push(message); }
    };
  });
  t.after(() => api.window.close());
  const connector = api.connector;
  connector.isRunning = true; connector.hasLock = () => true; connector.startPolling = () => {};
  const updates = [];
  api.window.GM_xmlhttpRequest = options => {
    const payload = JSON.parse(options.data);
    if (payload.action === 'update') updates.push(payload);
    const response = payload.action === 'connect'
      ? { status: 'connected', capabilities: ['task-heartbeat'] } : { ok: true };
    queueMicrotask(() => options.onload({ status: 200, responseText: JSON.stringify(response) }));
    return { abort() {} };
  };
  await connector.handshake();
  connector.currentTaskId = 'hidden-tab';
  const heartbeatTick = scheduled.find(message => message.ms === 10000);
  assert.ok(heartbeatTick, 'heartbeat must not depend only on page setInterval');
  worker.onmessage({ data: heartbeatTick.id });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(updates.filter(update => update.heartbeat).length, 1);
  await connector.disconnect();
});

test('manual diagnostic report contains structure and transport state without conversation or credentials', (t) => {
  const api = setup('https://chatgpt.com/c/private-conversation', '<body><form><div id="prompt-textarea" contenteditable="true">PRIVATE_QUESTION</div>'
    + '<img src="https://example.invalid/signed-image?token=PRIVATE_FILE_TOKEN"></form></body>');
  t.after(() => api.window.close());
  const connector = api.connector;
  connector.sessionSecret = 'PRIVATE_SESSION_SECRET'; connector.accumulatedText = 'PRIVATE_ANSWER';
  const report = connector.diagnosticReport();
  assert.equal(report.site, 'chatgpt.com');
  assert.equal(report.scriptVersion, 'test');
  assert.equal(report.previewCount, 1);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_|private-conversation|signed-image/);
});

test('paste preserves FileList when the native ClipboardEvent constructor ignores clipboardData', async (t) => {
  const api = setup('https://gemini.google.com/app', '<body><form><rich-textarea><div class="textarea" contenteditable="true"></div></rich-textarea></form></body>');
  t.after(() => api.window.close());
  api.window.ClipboardEvent = class extends api.window.Event {
    constructor(type, init) { super(type, init); Object.defineProperty(this, 'clipboardData', { configurable: true, get: () => null }); }
  };
  const connector = api.connector;
  const wait = connector.waitForValue.bind(connector);
  connector.waitForValue = (check, timeout) => wait(check, timeout === 15000 ? 100 : timeout);
  let count = 0;
  api.window.document.querySelector('.textarea').addEventListener('paste', event => {
    count = event.clipboardData?.files?.length || 0;
    if (!count) return;
    const image = api.window.document.createElement('img'); image.src = 'blob:paste';
    api.window.document.querySelector('form').append(image);
  });
  assert.equal(await connector.deliverImages([{ data: 'aGVsbG8=', mediaType: 'image/png' }]), 'paste');
  assert.equal(count, 1);
});

test('prompt verification also reads DOM text when CJK innerText collapses line breaks', (t) => {
  const api = setup('https://chatgpt.com/', '<body><div id="prompt-textarea" contenteditable="true"></div></body>');
  t.after(() => api.window.close());
  const editor = api.window.document.querySelector('#prompt-textarea');
  editor.textContent = '第一段。\n第二段。';
  Object.defineProperty(editor, 'innerText', { configurable: true, value: '第一段。第二段。' });
  assert.equal(api.connector.inputAccepts(api.connector.config.input.text, '第一段。\n第二段。'), true);
  editor.textContent = '不相关的旧问题';
  assert.equal(api.connector.inputAccepts(api.connector.config.input.text, '第一段。\n第二段。'), false);
});

test('Gemini completes LR26 thoughts+extensions DOM despite dormant stop icons, nested busy state, and missed streaming phase', (t) => {
  const api = setup('https://gemini.google.com/app', '<!doctype html><body><main></main>'
    + '<div class="input-area children-ready">'
    + '<rich-textarea><div class="ql-editor textarea new-input-ui ql-blank" contenteditable="true"></div></rich-textarea>'
    + '<gem-icon-button class="send-button" style="opacity: 0"><button aria-label="停止回答"><mat-icon class="stop-icon">stop</mat-icon></button></gem-icon-button>'
    + '<speech-dictation-mic-button><button aria-label="使用麦克风"><mat-icon style="display: none">stop</mat-icon><mat-icon fonticon="mic">mic</mat-icon></button></speech-dictation-mic-button>'
    + '</div></body>');
  t.after(() => api.window.close());
  const c = api.connector;
  c.isRunning = true; c.currentTaskId = 'gemini-lr26-complete'; c.isSendingUpdate = true;
  c.captureGeminiTurn();
  api.window.document.querySelector('main').insertAdjacentHTML('beforeend',
    '<div class="conversation-container">'
    + '<user-query><user-query-content>模型是否引入了物理残差项？</user-query-content></user-query>'
    + '<model-response class="enable-lr26-response-chrome-updates ng-star-inserted">'
    + '<structured-content-container class="model-response-text contains-extensions-response has-thoughts processing-state-visible">'
    + '<model-thoughts><div aria-busy="true">内部思考过程不应混入正文或阻断结束</div></model-thoughts>'
    + '<processing-state aria-busy="true">正在检索附件</processing-state>'
    + '<message-content id="message-content-id-r_seismic"><p>需要区分的是，该模型<strong>并没有</strong>引入波动方程物理残差项，用来验证重建波场是否真正遵循波传播物理规律。'
    + '<source-footnote>Learning Seismic Wavefiel...</source-footnote></p></message-content>'
    + '<message-actions><thumb-up-button><button aria-label="回答不错"><mat-icon fonticon="thumb_up">thumb_up</mat-icon></button></thumb-up-button>'
    + '<copy-button><button mattooltip="复制"><mat-icon fonticon="content_copy">content_copy</mat-icon></button></copy-button></message-actions>'
    + '</structured-content-container></model-response></div>');
  c.sampleGeminiAnswer();
  assert.equal(c.doneSignal, false);
  assert.equal(c.lastTask?.dom?.streaming ?? false, false);
  c.geminiStableSince = Date.now() - 2000;
  c.sampleGeminiAnswer();
  assert.equal(c.doneSignal, true, 'completed LR26 turn with mic button and message-actions must finish');
  assert.match(c.accumulatedText, /\*\*并没有\*\*.*遵循波传播物理规律。/);
  assert.doesNotMatch(c.accumulatedText, /内部思考过程|Learning Seismic Wavefiel|content_copy|thumb_up/);
});

test('parseGemini preserves candidateDone across trailing citation enrichment frames for the same answerId', (t) => {
  const api = setup('https://gemini.google.com/app');
  t.after(() => api.window.close());
  const frame1 = []; frame1[0] = 'r_seismic'; frame1[1] = ['重建波场遵循波传播物理规律。']; frame1[8] = [2];
  const inner1 = []; inner1[4] = [frame1];
  const frame2 = []; frame2[0] = 'r_seismic'; frame2[1] = ['重建波场遵循波传播物理规律。[cite: 1]'];
  const inner2 = []; inner2[4] = [frame2];
  const raw = JSON.stringify([['wrb.fr', null, JSON.stringify(inner1)]]) + '\n'
    + JSON.stringify([['wrb.fr', null, JSON.stringify(inner2)]]);
  const parsed = api.parseGemini(raw);
  assert.equal(parsed.text, '重建波场遵循波传播物理规律。');
  assert.equal(parsed.candidateDone, true, 'citation metadata frame without status must not clear candidateDone');
  frame2[1] = ['更新后的第一段，还在生成。'];
  const revised = raw.split('\n')[0] + '\n' + JSON.stringify([['wrb.fr', null, JSON.stringify(inner2)]]);
  assert.equal(api.parseGemini(revised).candidateDone, false);
});

test('Gemini only finishes the complete visible body of the current response', (t) => {
  const api = setup('https://gemini.google.com/app', '<body><main></main><form><rich-textarea><div class="textarea"></div></rich-textarea><button aria-label="麦克风"></button></form></body>');
  t.after(() => api.window.close());
  const c = api.connector;
  c.isRunning = c.isSendingUpdate = true;
  c.currentTaskId = 'split-answer';
  c.captureGeminiTurn();
  const main = api.window.document.querySelector('main');
  main.innerHTML = '<user-query>问题</user-query><model-response><div class="model-response-text"><processing-state aria-busy="true">检索中</processing-state></div></model-response>';
  const model = main.querySelector('model-response');
  const sampleStable = () => {
    c.sampleGeminiAnswer();
    c.geminiStableSince = Date.now() - 3000;
    c.sampleGeminiAnswer();
  };
  sampleStable();
  assert.equal(c.accumulatedText, '');
  model.insertAdjacentHTML('beforeend', '<message-content>首段</message-content>');
  sampleStable();
  assert.equal(c.doneSignal, false, 'idle microphone alone is ambiguous');
  model.setAttribute('aria-busy', 'true');
  model.insertAdjacentHTML('beforeend', '<message-actions><button aria-label="复制"></button></message-actions>');
  sampleStable();
  assert.equal(c.doneSignal, false, 'visible actions cannot override an explicitly busy answer');
  model.removeAttribute('aria-busy');
  model.insertAdjacentHTML('beforeend', '<message-content>尾段</message-content>');
  sampleStable();
  assert.equal(c.accumulatedText, '首段\n\n尾段');
  assert.equal(c.doneSignal, true);
});

test('hidden Gemini delivers later snapshots and final text before the first progress acknowledgement', async t => {
  const { api, c } = backgroundGemini(t);
  c.isSendingUpdate = false;
  c.supportsOrderedUpdates = true;
  const requests = [];
  let now = Date.now();
  api.window.Date.now = () => now;
  api.window.GM_xmlhttpRequest = options => {
    const data = JSON.parse(options.data);
    if (data.action === 'update') requests.push({ options, data });
    return { abort() {} };
  };
  const body = api.window.document.querySelector('message-content');
  for (const length of [62, 1601, 1908]) {
    now += 2100;
    body.textContent = '文'.repeat(length);
    c.sampleGeminiAnswer();
  }
  assert.deepEqual(requests.map(r => r.data.text.length), [62, 1601, 1908]);
  api.window.document.querySelector('[aria-label="Stop generating"]').remove();
  api.window.document.querySelector('[aria-busy]').remove();
  body.parentElement.insertAdjacentHTML('beforeend', '<message-actions><button aria-label="复制"></button></message-actions>');
  now += 2100;
  c.sampleGeminiAnswer();
  assert.equal(requests.at(-1).data.isDone, true);
  assert.equal(requests.at(-1).data.text.length, 1908);
  for (const request of [...requests].reverse()) reply(request.options, { ok: true });
  await settleBrowser();
  assert.equal(c.currentTaskId, null);
  assert.equal(requests.length, 4);
});

test('generation controls exclude speech, read-aloud and sharing even when the editor is absent', t => {
  const { connector: c, window } = setup(undefined, '<button></button>');
  t.after(() => window.close());
  const button = window.document.querySelector('button');
  for (const label of ['Stop recording', 'Stop sharing', '停止朗读', '终止录音', '停止共享']) {
    button.setAttribute('aria-label', label);
    button.innerHTML = '<mat-icon>stop</mat-icon>';
    assert.equal(c.hasStreamingControl(), false, label);
  }
  button.textContent = '';
  for (const label of ['Stop generating', 'Stop response', 'Cancel generation', '停止回答', '终止生成']) {
    button.setAttribute('aria-label', label);
    assert.equal(c.hasStreamingControl(), true, label);
  }
  button.setAttribute('aria-label', 'Stop');
  assert.equal(c.hasStreamingControl(), false);
  button.innerHTML = '<mat-icon aria-hidden="true" fonticon="stop"></mat-icon>';
  for (const label of ['Send message', 'Stop video', '停止思考', 'Stop']) {
    button.setAttribute('aria-label', label);
    assert.equal(c.hasStreamingControl(), false, label);
  }
  button.className = 'send-button';
  assert.equal(c.hasStreamingControl(), true);
  button.setAttribute('aria-label', 'Send message');
  assert.equal(c.stopControlKind(button), '');
});

test('Gemini sees a decorative stop glyph through a labelled shadow host, respecting CSS visibility', t => {
  const { connector: c, window } = setup(undefined, '<gem-icon-button class="send-button"></gem-icon-button>');
  t.after(() => window.close());
  const host = window.document.querySelector('gem-icon-button');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<button aria-label="Action"><mat-icon aria-hidden="true" fonticon="stop"></mat-icon></button>';
  assert.equal(c.isStreamingStopControl(host), true);
  assert.equal(c.hasStreamingControl(), true);
  // jsdom caches computed styles across in-place shadow-tree edits.
  root.querySelector('button').innerHTML = '<mat-icon style="display:none" aria-hidden="true" fonticon="stop"></mat-icon>';
  assert.equal(c.hasStreamingControl(), false);
  root.querySelector('button').innerHTML = '<mat-icon aria-hidden="true" fonticon="stop"></mat-icon>';
  root.querySelector('button').setAttribute('aria-hidden', 'true');
  assert.equal(c.hasStreamingControl(), false);
});

test('Gemini identifies visible stop glyphs and ignores hidden descendants', (t) => {
  const api = setup('https://gemini.google.com/app', '<body><button><span><mat-icon>stop</mat-icon></span></button></body>');
  t.after(() => api.window.close());
  assert.equal(api.connector.hasStreamingControl(), true);
  api.window.document.querySelector('mat-icon').setAttribute('fonticon', 'stop');
  api.window.document.querySelector('span').hidden = true;
  assert.equal(api.connector.hasStreamingControl(), false);
});

test('Gemini surfaces the error and retry control on a failed answer', (t) => {
  const api = setup();
  t.after(() => api.window.close());
  const c = api.connector;
  c.isRunning = true;
  c.currentTaskId = 'error-turn';
  c.captureGeminiTurn();
  let failure;
  c.reportFailure = message => { failure = message; };
  api.window.document.body.innerHTML = '<user-query>问题</user-query><model-response><message-content><div role="alert">生成失败</div></message-content><button aria-label="再试一次">重试</button></model-response>';
  c.sampleGeminiAnswer();
  assert.equal(failure, '生成失败');
  assert.equal(c.accumulatedText, '');
});

test('ChatGPT settles the terminal network answer on waking before reading a stale DOM', (t) => {
  const api = setup('https://chatgpt.com/');
  t.after(() => api.window.close());
  const c = api.connector;
  c.currentTaskId = 'wake-network';
  c.isRunning = c.isSendingUpdate = true;
  c.captureChatGPTTurn();
  api.window.document.body.innerHTML = '<div data-message-author-role="user">问题</div><div data-message-author-role="assistant">首段</div>';
  c.chatGPTTransportDone = c.chatGPTStreamDone = true;
  c.chatGPTNetworkText = '首段与网络完整尾段。';
  c.scheduleChatGPTCompletion();
  c.sampleChatGPTAnswer();
  assert.equal(c.doneSignal, false);
  c.chatGPTCompletionDue = Date.now() - 1;
  c.sampleChatGPTAnswer();
  assert.equal(c.doneSignal, true);
  assert.equal(c.accumulatedText, c.chatGPTNetworkText);
});

test('Gemini without Worker wakes via Zotero even when visible/occluded and finishes stalled network or DOM turns', async (t) => {
  const api = setup('https://gemini.google.com/app', '<body><main></main><div class="input-area">'
    + '<rich-textarea><div class="textarea" contenteditable="true"></div></rich-textarea>'
    + '<speech-dictation-mic-button><button aria-label="语音输入"><mat-icon fonticon="mic">mic</mat-icon></button></speech-dictation-mic-button>'
    + '</div></body>', window => {
    window.Worker = class { constructor() { throw new Error('CSP blocked worker'); } };
    // Simulate stalled page timers in an occluded window where document.hidden is still false.
    window.setTimeout = () => 1;
    window.clearTimeout = () => {};
  });
  t.after(() => api.window.close());
  const c = api.connector;
  c.isRunning = true; c.isConnected = true; c.supportsDomWake = true;
  c.currentTaskId = 'occluded-no-worker'; c.lastTask = { id: 'occluded-no-worker' };
  const updates = [];
  let wakeCalls = 0;
  let realClock = Date.now();
  api.window.Date.now = () => realClock;
  api.window.GM_xmlhttpRequest = options => {
    const payload = JSON.parse(options.data);
    if (payload.action === 'domWake') {
      wakeCalls++;
      realClock += 2100;
      queueMicrotask(() => options.onload({ status: 200, responseText: JSON.stringify({ ok: true, complete: false }) }));
    } else if (payload.action === 'update') {
      updates.push(payload);
      queueMicrotask(() => options.onload({ status: 200, responseText: JSON.stringify({ ok: true }) }));
    }
    return { abort() {} };
  };
  c.proxy.handleCapture(geminiWire('网络最终正文。', false, 2), c.currentTaskId);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(wakeCalls >= 2, 'Zotero wake loop must advance completion without Worker or page setTimeout');
  assert.equal(updates.some(u => u.isDone && u.text === '网络最终正文。'), true);
});

test('a pending DOM tick stops sampling once the task is done', t => {
  const { connector: c, window } = setup('https://chat.deepseek.com/');
  t.after(() => window.close());
  let tick, reads = 0;
  window.setInterval = fn => { tick = fn; return 1; };
  c.isRunning = true; c.currentTaskId = 'terminal';
  c.manualAnswer = () => { reads++; return null; };
  c.startDomWatcher(c.captureBaseline(c.config.input.message));
  c.doneSignal = true;
  tick();
  assert.equal(reads, 1);
  assert.equal(c.domWatchInterval, null);
});

test('DOM watcher trailing deadline captures final characters arriving within 150ms throttle window', async (t) => {
  const api = setup('https://gemini.google.com/app', '<body><main></main></body>');
  t.after(() => api.window.close());
  api.window.setInterval = () => 1;
  api.window.clearInterval = () => {};
  const c = api.connector;
  c.isRunning = true; c.currentTaskId = 'trailing-tail'; c.isSendingUpdate = true;
  c.startDomWatcher();
  t.after(() => c.stopDomWatcher());
  api.window.document.querySelector('main').innerHTML = '<user-query>问题</user-query>'
    + '<model-response><message-content id="m"><p>' + '甲'.repeat(1958) + '</p></message-content></model-response>';
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(c.accumulatedText.length, 1958);
  // Final 6 chars arrive 20ms later (< 150ms) and no further mutations ever happen.
  api.window.document.querySelector('#m p').textContent = '甲'.repeat(1958) + '最后六个字符';
  await new Promise(resolve => setTimeout(resolve, 220));
  assert.equal(c.accumulatedText.length, 1964, 'trailing mutation within 150ms must not be dropped');
});

test('a cancelled Zotero task releases the browser slot on its next wake', async (t) => {
  const api = setup('https://gemini.google.com/app');
  t.after(() => api.window.close());
  const c = api.connector;
  c.isRunning = c.isConnected = c.supportsDomWake = c.isSendingUpdate = true;
  c.domWatchInterval = 1;
  c.currentTaskId = 'cancelled-turn';
  let polled = false;
  c.startPolling = () => { polled = !c.currentTaskId && !c.isSendingUpdate; };
  api.window.GM_xmlhttpRequest = options => {
    queueMicrotask(() => reply(options, { ok: true, complete: true }));
    return { abort() {} };
  };
  await c.startDomWake();
  assert.equal(polled, true);
  assert.equal(c.domWatchInterval, null);
});

test('blocked timer worker policy leaves the page default policy alone', (t) => {
  const names = [];
  const api = setup('https://gemini.google.com/app', '<body></body>', window => {
    window.URL.createObjectURL = () => 'blob:timer';
    window.Worker = class { constructor() { throw new TypeError('TrustedScriptURL required'); } };
    window.trustedTypes = { createPolicy(name) { names.push(name); throw new TypeError('policy denied'); } };
  });
  t.after(() => api.window.close());
  assert.deepEqual(names, ['zotero-research-timer']);
  assert.equal(api.connector.diagnosticReport().transport.workerTimerAvailable, false);
});


const paper = { type: 'file', name: '研究 (1).pdf', mediaType: 'application/pdf', data: 'JVBERi0xLjQ=' };

function pdfFixture(t, url = 'https://chat.deepseek.com/') {
  const api = setup(url, '<main><article></article></main><form>'
    + '<input type="file" accept=".pdf"><textarea></textarea><section id="cards"></section>'
    + '<button class="_52c986b" type="button">发送</button></form>');
  const { document } = api.window;
  t.after(() => api.window.close());
  api.window.Element.prototype.getBoundingClientRect = () => ({ width: 120, height: 30 });
  const connector = api.connector;
  connector.isRunning = true;
  const log = { notices: [], errors: [], sends: 0, deliveries: 0 };
  const cards = document.querySelector('#cards');
  const editor = document.querySelector('textarea');
  const fileInput = document.querySelector('input');
  Object.defineProperty(fileInput, 'files', { writable: true, value: null });
  fileInput.addEventListener('change', () => log.deliveries++);
  editor.addEventListener('paste', () => log.deliveries++);
  editor.addEventListener('drop', () => log.deliveries++);
  document.querySelector('button').addEventListener('click', () => { log.sends++; editor.value = ''; });
  connector.reportFailure = async error => log.errors.push(error);
  connector.notifySidebar = async message => log.notices.push(message);
  const wait = connector.waitForValue.bind(connector);
  connector.waitForValue = (check, timeout) => wait(check, timeout === 15000 ? 45 : timeout);
  const execute = (file = paper) => connector.executeTask({ id: 'pdf-test', messages: [{ type: 'text', text: '阅读附件' }, file] });
  const card = (name = fileInput.files?.[0]?.name || paper.name) => {
    const node = document.createElement('div');
    node.className = 'file-card';
    node.textContent = name;
    cards.append(node);
    return node;
  };
  return { connector, document, fileInput, cards, editor, card, execute, log };
}

test('a newly opened web page may claim the PDF before the composer mounts', async t => {
  const h = pdfFixture(t);
  const form = h.editor.closest('form');
  form.remove();
  h.fileInput.addEventListener('change', () => h.card());
  const sending = h.execute();
  h.document.defaultView.setTimeout(() => h.document.body.append(form), 30);
  await sending;
  assert.equal(h.log.deliveries, 1);
  assert.equal(h.log.sends, 1);
  assert.deepEqual(h.log.errors, []);
});

test('PDF rejects a redrawn same-name history card, screenshot and unrelated composer changes', async t => {
  const h = pdfFixture(t);
  const old = h.card();
  h.document.querySelector('article').append(old);
  h.fileInput.addEventListener('change', () => {
    const clone = old.cloneNode(true);
    clone.insertAdjacentHTML('beforeend', '<button aria-label="Remove file 研究 (1).pdf">×</button>');
    old.replaceWith(clone);
    h.card('old-' + paper.name);
    h.card(paper.name + '.bak');
    h.cards.insertAdjacentHTML('beforeend', '<img src="blob:screenshot"><span>研究 (1).pdf</span>');
    h.document.querySelector('article').append(h.card());
  });
  await h.execute();
  assert.equal(h.log.sends, 0);
  assert.equal(h.editor.value, '');
  assert.match(h.log.errors[0], /文件名/);
  assert.equal(h.log.notices.length, 1);
});

test('PDF upload error before a matching preview stops transport fallback', async t => {
  const h = pdfFixture(t);
  h.fileInput.addEventListener('change', () => {
    h.document.body.insertAdjacentHTML('beforeend', '<aside role="alert">Unsupported file format</aside>');
  });
  await h.execute();
  assert.equal(h.log.deliveries, 1);
  assert.equal(h.log.sends, 0);
  assert.match(h.log.errors[0], /上传失败/);
});

for (const usePicker of [true, false]) {
  test('DeepSeek PDF confirmation timeout delivers once through ' + (usePicker ? 'file input' : 'drop'), async t => {
    const h = pdfFixture(t);
    if (!usePicker) { h.fileInput.accept = 'image/*'; }
    const events = [];
    for (const type of ['input', 'change', 'paste', 'drop']) {
      h.document.addEventListener(type, event => events.push(event.type));
    }
    await h.execute({ ...paper, name: 'z12ab34.pdf' });
    assert.deepEqual(events, [usePicker ? 'change' : 'drop']);
    assert.equal(h.log.sends, 0);
    assert.equal(h.editor.value, '');
    assert.match(h.log.errors[0], /文件名/);
    const diagnostic = h.connector.lastTask.pdfUpload;
    assert.deepEqual(Object.keys(diagnostic).sort(), ['channel', 'result', 'startedAt']);
    assert.ok(Number.isFinite(Date.parse(diagnostic.startedAt)));
    assert.equal(diagnostic.channel, usePicker ? 'file-input' : 'drop');
    assert.equal(diagnostic.result, 'unconfirmed');
  });
}

test('Gemini PDF paste with no preview times out without starting a drag', async t => {
  const h = geminiPaperTile(t);
  const events = [];
  for (const type of ['paste', 'dragenter', 'drop']) {
    h.editor.addEventListener(type, event => events.push(event.type));
  }
  h.connector.isRunning = true;
  h.connector.currentTaskId = 'pdf';
  h.connector.notifySidebar = async () => {};
  h.connector.waitForValue = async check => check();
  const file = new h.window.File(['%PDF'], 'z12ab34.pdf', { type: 'application/pdf' });
  await assert.rejects(h.connector.deliverPdf(file, 'pdf', []), /文件名/);
  assert.deepEqual(events, ['paste']);
});

test('a second PDF in the task uses the same channel when a picker becomes available', async t => {
  const h = pdfFixture(t);
  h.fileInput.accept = 'image/*';
  const dropped = [];
  h.editor.addEventListener('drop', event => {
    const name = event.dataTransfer.files[0].name;
    dropped.push(name);
    h.card(name);
    h.fileInput.accept = '.pdf';
  });
  const files = ['z12ab34.pdf', 'z56cd78.pdf'].map(name => ({ ...paper, name }));
  await h.connector.executeTask({ id: 'two-pdfs', messages: files });
  assert.equal(new Set(dropped).size, 2);
  assert.ok(dropped.every(name => /^z[0-9a-f]{6}\.pdf$/.test(name)));
  assert.equal(h.log.deliveries, 2);
  assert.equal(h.log.sends, 1);
  assert.deepEqual(h.log.errors, []);
  assert.equal(h.connector.lastTask.pdfUpload.result, 'confirmed');
});

test('a retained picker keeps the first PDF while the next PDF is delivered once', async t => {
  const h = pdfFixture(t);
  const files = [];
  h.fileInput.addEventListener('change', () => { files.push(h.fileInput.files[0]); h.card(); });
  h.editor.addEventListener('drop', event => {
    files.push(event.dataTransfer.files[0]);
    h.card(files.at(-1).name);
  });
  await h.connector.executeTask({ id: 'picker-retained', messages: [paper, paper] });
  assert.deepEqual(h.log.errors, []);
  assert.equal(h.fileInput.files[0], files[0]);
  assert.equal(new Set(files.map(f => f.name)).size, 2);
  assert.equal(h.log.deliveries, 2);
  assert.equal(h.log.sends, 1);
});

for (const removeOne of [false, true]) {
  test('two same-name PDFs require two separate cards at Send, removeOne=' + removeOne, async t => {
    const h = pdfFixture(t, 'https://chatgpt.com/');
    h.editor.id = 'prompt-textarea';
    const button = h.document.querySelector('button');
    button.id = 'composer-submit-button';
    h.fileInput.addEventListener('change', () => { h.card(); h.fileInput.files = []; });
    if (removeOne) button.addEventListener('mouseup', () => h.cards.firstChild.remove());
    button.addEventListener('click', () => button.setAttribute('aria-label', 'Stop generating'));
    await h.connector.executeTask({ id: 'same-name', messages: [paper, { ...paper, data: 'JVBERi0xLjU=' }] });
    assert.equal(h.log.deliveries, 2);
    assert.equal(h.log.sends, removeOne ? 0 : 1);
    if (removeOne) assert.match(h.log.errors[0], /PDF 文件卡/);
    else assert.deepEqual(h.log.errors, []);
  });
}

test('PDF matching counts the populated cards inside a persistent container, excluding placeholders', t => {
  const h = pdfFixture(t, 'https://chatgpt.com/');
  h.cards.className = 'attachment-card-container file-preview-list';
  const placeholder = h.card('');
  const cards = () => [...h.connector.pdfCards(h.editor.form, h.editor, paper.name)];
  assert.equal(h.connector.pdfCards(h.editor.form, h.editor).length, 0);
  placeholder.textContent = paper.name;
  const second = h.card();
  assert.deepEqual(cards(), [placeholder, second]);
  h.cards.className = '';
  h.cards.dataset.testid = 'attachment-container';
  for (const node of [placeholder, second]) {
    node.className = '';
    node.dataset.filename = paper.name;
  }
  assert.deepEqual(cards(), [placeholder, second]);
});

test('a single PDF card container owns its label, metadata and icon', t => {
  const h = pdfFixture(t, 'https://chatgpt.com/');
  const card = h.card('');
  card.className = 'file-card-container';
  card.innerHTML = '<span>' + paper.name + '</span><span class="file-card-icon"></span>';
  const cards = name => [...h.connector.pdfCards(h.editor.form, h.editor, name)];
  assert.deepEqual(cards(paper.name), [card]);
  card.innerHTML = '<span class="file-info">' + paper.name + '</span><span data-filename="' + paper.name + '"></span>';
  assert.deepEqual(cards(), [card]);
  assert.deepEqual(cards(paper.name), [card]);
  card.lastElementChild.className = 'file-preview';
  assert.deepEqual(cards(paper.name), [card]);
  assert.deepEqual(cards('other.pdf'), []);
  card.lastElementChild.dataset.filename = 'other.pdf';
  assert.throws(() => h.connector.assertComposerPdfs(h.editor, [paper]), /手动移除/);
});

test('PDF upload tolerates a transient editor gap only inside the original composer', async t => {
  const h = pdfFixture(t);
  h.fileInput.addEventListener('change', () => {
    h.editor.remove();
    h.card();
    h.document.defaultView.setTimeout(() => h.cards.before(h.editor.cloneNode()), 10);
  });
  await h.connector.executeTask({ id: 'remount', messages: [paper] });
  assert.deepEqual(h.log.errors, []);
  assert.equal(h.log.deliveries, 1);
  assert.equal(h.log.sends, 1);
});

test('a hidden same-name PDF cannot mask a newly uploaded visible card', async t => {
  const h = pdfFixture(t, 'https://chatgpt.com/');
  h.editor.id = 'prompt-textarea';
  h.document.querySelector('button').id = 'composer-submit-button';
  h.card().hidden = true;
  h.fileInput.addEventListener('change', () => h.card());
  await h.execute();
  assert.deepEqual(h.log.errors, []);
  assert.equal(h.log.sends, 1);
});

test('a different PDF composer cannot inherit a pending upload', async t => {
  const h = pdfFixture(t);
  h.fileInput.addEventListener('change', () => {
    h.card();
    h.editor.form.replaceWith(h.editor.form.cloneNode(true));
  });
  await h.execute();
  assert.match(h.log.errors[0], /编辑区已切换/);
  assert.equal(h.log.deliveries, 1);
  assert.equal(h.log.sends, 0);
});

test('PDF reports a delayed card error without trying a second channel', async t => {
  const h = pdfFixture(t);
  h.fileInput.addEventListener('change', () => {
    const node = h.card();
    node.insertAdjacentHTML('beforeend', '<progress></progress>');
    setTimeout(() => node.insertAdjacentHTML('beforeend', '<span>上传失败</span>'), 50);
  });
  await h.execute();
  assert.equal(h.log.deliveries, 1);
  assert.equal(h.log.sends, 0);
  assert.match(h.log.errors[0], /上传失败/);
});

test('removing a confirmed PDF while Send is disabled prevents a text-only click', async t => {
  const h = pdfFixture(t);
  const button = h.document.querySelector('button');
  button.disabled = true;
  h.fileInput.addEventListener('change', () => h.card());
  h.editor.addEventListener('input', () => setTimeout(() => {
    h.cards.replaceChildren();
    button.disabled = false;
  }, 250));
  await h.execute();
  assert.equal(h.log.sends, 0);
  assert.match(h.log.errors[0], /PDF 文件卡/);
});

test('changing tasks while the PDF is processing leaves the replacement draft alone', async t => {
  const h = pdfFixture(t);
  h.fileInput.addEventListener('change', () => {
    h.card().setAttribute('aria-busy', 'true');
    setTimeout(() => { h.connector.currentTaskId = 'new-task'; h.editor.value = '新草稿'; }, 30);
  });
  await h.execute();
  assert.equal(h.log.deliveries, 1);
  assert.equal(h.log.sends, 0);
  assert.deepEqual(h.log.errors, []);
  assert.equal(h.editor.value, '新草稿');
  assert.equal(h.log.notices.some(text => text.includes('就绪')), false);
});

test('a PDF task preserves an existing draft and one typed during upload', async t => {
  const h = pdfFixture(t);
  h.editor.value = '原草稿';
  await h.execute();
  assert.equal(h.log.deliveries, 0);
  assert.equal(h.editor.value, '原草稿');
  h.editor.value = '';
  h.fileInput.addEventListener('change', () => { h.card(); h.editor.value = '刚输入的草稿'; });
  await h.execute();
  assert.equal(h.log.sends, 0);
  assert.equal(h.editor.value, '刚输入的草稿');
  assert.match(h.log.errors[1], /草稿/);
});

test('invalid PDF data fails before changing the editor or sending the prompt', async t => {
  const h = pdfFixture(t);
  for (const data of ['', 'not base64!']) await h.execute({ ...paper, data });
  assert.equal(h.log.errors.length, 2);
  assert.equal(h.log.deliveries, 0);
  assert.equal(h.log.sends, 0);
  assert.equal(h.editor.value, '');
});


test('a PDF-only turn with a clean draft sends once', async t => {
  const h = pdfFixture(t);
  h.fileInput.addEventListener('change', () => h.card());
  h.document.querySelector('button').addEventListener('click', () => {
    h.document.querySelector('main').insertAdjacentHTML('beforeend', '<div class="_4f9bf79">附件</div>');
  });
  await h.connector.executeTask({ id: 'pdf-only', messages: [paper] });
  assert.equal(h.cards.children.length, 1);
  assert.equal(h.log.deliveries, 1);
  assert.deepEqual(h.log.errors, []);
  assert.equal(h.log.sends, 1);
});

test('a mixed request stops if the PDF upload replaces the screenshot', async t => {
  const h = pdfFixture(t);
  const imagePicker = h.document.createElement('input');
  imagePicker.type = 'file'; imagePicker.accept = 'image/*';
  h.fileInput.before(imagePicker);
  Object.defineProperty(imagePicker, 'files', { writable: true, value: null });
  imagePicker.addEventListener('change', () => h.cards.insertAdjacentHTML('beforeend', '<img src="blob:fixture">'));
  h.fileInput.addEventListener('change', () => { h.cards.replaceChildren(); h.card(); });
  await h.connector.executeTask({ id: 'mixed', messages: [paper, { type: 'text', text: '与截图对比' },
    { type: 'image', mediaType: 'image/png', data: 'cG5n' }] });
  assert.equal(h.log.sends, 0);
  assert.match(h.log.errors[0], /截图附件已消失/);
});


test('a residual PDF card blocks deselected, same-name, different-PDF and screenshot retries before editing', async t => {
  const h = pdfFixture(t);
  const old = h.card('上一轮附件');
  old.dataset.filename = paper.name;
  h.editor.value = '留给用户的草稿';
  const followup = { type: 'text', text: '追问' };
  for (const extra of [[], [paper], [{ ...paper, name: '其他.pdf' }], [{ type: 'image', data: 'aQ==' }]]) {
    await h.connector.executeTask({ id: 'retry-' + h.log.errors.length, messages: [followup, ...extra] });
    assert.match(h.log.errors.at(-1), /手动移除.*重试.*重新加载/);
  }
  assert.equal(h.log.errors.length, 4);
  assert.equal(h.log.deliveries, 0);
  assert.equal(h.log.sends, 0);
  assert.equal(h.editor.value, '留给用户的草稿');
  assert.equal(h.cards.firstChild, old);
});

test('a hidden form-owned file input blocks until its actual FileList is clear', async t => {
  const h = pdfFixture(t);
  const form = h.editor.closest('form');
  form.id = 'chat';
  h.fileInput.hidden = true;
  h.fileInput.setAttribute('form', 'chat');
  h.document.body.append(h.fileInput);
  const ask = () => h.connector.executeTask({ id: 'plain', messages: [{ type: 'text', text: '追问' }] });
  for (const file of [{ name: 'opaque', type: 'application/pdf' }, { name: 'OLD.PDF', type: '' }]) {
    h.fileInput.files = [file];
    await ask();
    assert.match(h.log.errors.at(-1), /手动移除/);
    assert.equal(h.fileInput.files[0], file);
  }
  assert.equal(h.log.errors.length, 2);
  assert.equal(h.log.sends, 0);
  h.fileInput.files = [{ name: 'draft.png', type: 'image/png' }];
  h.card('draft.png');
  h.document.querySelector('article').append(h.card());
  await ask();
  assert.equal(h.log.sends, 1);
  assert.equal(h.log.errors.length, 2);
});

test('a late residual PDF at the send button blocks the click with or without a requested PDF', async t => {
  const h = pdfFixture(t);
  const button = h.document.querySelector('button');
  h.fileInput.addEventListener('change', () => h.card());
  button.addEventListener('mouseup', () => h.card('旧附件.PDF'));
  await h.connector.executeTask({ id: 'plain', messages: [{ type: 'text', text: '追问' }] });
  h.cards.replaceChildren(); h.editor.value = '';
  await h.execute();
  assert.equal(h.log.sends, 0);
  assert.equal(h.log.errors.length, 2);
  for (const error of h.log.errors) assert.match(error, /手动移除/);
});


test('a truncated PDF card with a type badge is a draft until the user removes it', async t => {
  const h = pdfFixture(t);
  const old = h.card('截断的文件名…');
  old.insertAdjacentHTML('beforeend', '<span>PDF</span>');
  const ask = () => h.connector.executeTask({ id: 'text', messages: [{ type: 'text', text: '追问' }] });
  await ask();
  assert.equal(h.log.sends, 0);
  assert.match(h.log.errors[0], /手动移除/);
  old.remove();
  // File-format choices are not selected files. A .pdf.txt card is still text.
  h.cards.insertAdjacentHTML('beforeend', '<button type="button" data-testid="file-upload">PDF</button>');
  h.card('previous.pdf.txt');
  await ask();
  assert.equal(h.log.errors.length, 1);
  assert.equal(h.log.sends, 1);
});


function geminiPaperTile(t) {
  const api = setup('https://gemini.google.com/app',
    '<input-area-v2><section class="tray"></section><div class="input-area">'
    + '<rich-textarea><div class="textarea" contenteditable="true"></div></rich-textarea>'
    + '<button class="send-button">Send</button></div></input-area-v2><aside role="tooltip" id="hint"></aside>');
  const { document } = api.window;
  t.after(() => api.window.close());
  const editor = document.querySelector('.textarea');
  const scope = api.connector.pdfScope(editor);
  const name = 'An all-in-one network for earthquake monitoring.pdf';
  function addCard() {
    const tile = document.createElement('div');
    tile.innerHTML = '<header><span>PDF</span><button aria-label="移除">&times;</button></header>'
      + '<p><span>An all-</span><span>in-...</span><span>monitorin</span><span>g</span></p>';
    document.querySelector('.tray').append(tile);
    return tile;
  }
  return { ...api, document, scope, editor, name, addCard };
}

test('two Gemini preview components retain independent receipts for the same task', async t => {
  const h = geminiPaperTile(t);
  const c = h.connector;
  c.currentTaskId = 'pdf'; c.isRunning = true; c.notifySidebar = async () => {};
  let now = 1000;
  h.window.Date.now = () => now;
  c.waitForValue = async check => { const first = check(); now += 1000; return first || check(); };
  h.editor.addEventListener('paste', event => {
    const tile = h.document.createElement('uploader-file-preview');
    tile.textContent = event.clipboardData.files[0].name;
    h.document.querySelector('.tray').append(tile);
  });
  const uploaded = [], receipts = [];
  for (const name of ['z12ab34.pdf', 'z56cd78.pdf']) {
    const file = new h.window.File(['%PDF'], name, { type: 'application/pdf' });
    receipts.push(await c.deliverPdf(file, 'pdf', uploaded));
    uploaded.push(file);
  }
  assert.deepEqual(receipts.map(check => check()), ['ready', 'ready']);
  const extra = h.document.createElement('uploader-file-preview');
  h.document.querySelector('.tray').append(extra);
  assert.notEqual(receipts[0](), 'ready', 'an unexpected preview must still block Send');
  extra.remove();
  h.document.querySelector('uploader-file-preview').remove();
  assert.notEqual(receipts[0](), 'ready');
});

test('PDF actions can prefix a filename without hiding conflicting labels', t => {
  const h = geminiPaperTile(t);
  const tile = h.addCard();
  for (const prefix of ['预览文件：', '下载 ', 'Preview file: ', 'Download ', 'Uploading PDF: ', 'Open ', 'View file ',
    'Close PDF ', '上传文件：', '已上传 PDF：', '打开附件：', '关闭文件：']) {
    tile.setAttribute('aria-label', prefix + h.name);
    assert.deepEqual([...h.connector.pdfCards(h.scope, h.editor, h.name)], [tile], prefix);
  }
  tile.title = 'Preview other.pdf';
  assert.deepEqual([...h.connector.pdfCards(h.scope, h.editor, h.name)], []);
});

test('a confirmed Gemini hover receipt does not read or reopen the released tooltip', async t => {
  const h = geminiPaperTile(t), c = h.connector;
  c.currentTaskId = 'pdf'; c.isRunning = true; c.notifySidebar = async () => {};
  let now = 1000, probes = 0, releases = 0;
  h.window.Date.now = () => now;
  c.waitForValue = async check => { const first = check(); now += 1000; return first || check(); };
  h.editor.addEventListener('paste', () => h.document.querySelector('.tray')
    .insertAdjacentHTML('beforeend', '<uploader-file-preview>PDF</uploader-file-preview>'));
  c.probeGeminiFilename = () => {
    probes++;
    return { read() { assert.equal(releases, 0); return h.name; }, release() { releases++; } };
  };
  const file = new h.window.File(['%PDF'], h.name, { type: 'application/pdf' });
  const receipt = await c.deliverPdf(file, 'pdf', []);
  assert.equal(receipt(), 'ready');
  assert.deepEqual([probes, releases], [1, 1]);
  h.document.querySelector('uploader-file-preview').title = 'other.pdf';
  assert.notEqual(receipt(), 'ready');
});

test('Gemini ties the filename to the draft PDF tile, including a linked tooltip outside the composer', t => {
  const h = geminiPaperTile(t);
  const tile = h.addCard();
  const cards = () => [...h.connector.pdfCards(h.scope, h.editor, h.name)];
  assert.equal(h.scope.localName, 'input-area-v2');
  assert.deepEqual(cards(), [tile]);
  tile.querySelector('p').textContent = 'An all-in-…monitoring';
  assert.deepEqual(cards(), [tile]);
  const hint = h.document.getElementById('hint');
  hint.textContent = 'An all-in-different earthquake monitoring.pdf';
  tile.setAttribute('aria-describedby', 'hint');
  assert.deepEqual(cards(), [], 'an explicit conflicting file must win over matching endpoints');
  tile.querySelector('p').textContent = '不显示文件名';
  hint.textContent = h.name;
  assert.deepEqual(cards(), [tile]);
  tile.removeAttribute('aria-describedby');
  assert.deepEqual(cards(), [], 'a floating tooltip is insufficient without a reference from the tile');
  tile.querySelector('p').textContent = 'An all-in-…forecasting';
  assert.deepEqual(cards(), []);
});

test('an unmatched PDF in the Gemini draft ends the first transport without a second drop', async t => {
  const h = geminiPaperTile(t);
  const events = [];
  h.editor.addEventListener('paste', () => {
    events.push('paste');
    const tile = h.addCard();
    tile.querySelector('p').textContent = 'Another paper…monitoring';
  });
  h.editor.addEventListener('dragenter', () => events.push('dragenter'));
  h.connector.currentTaskId = 'pdf';
  h.connector.isRunning = true;
  h.connector.notifySidebar = async () => {};
  const wait = h.connector.waitForValue.bind(h.connector);
  h.connector.waitForValue = check => wait(check, 60);
  const file = new h.window.File(['%PDF'], h.name, { type: 'application/pdf' });
  await assert.rejects(h.connector.deliverPdf(file, 'pdf', []), /草稿已出现 PDF/);
  assert.deepEqual(events, ['paste']);
});

function networkFixture(t, url, fetch) {
  const api = setup(url, undefined, w => {
    w.unsafeWindow = { fetch, XMLHttpRequest: class extends w.EventTarget { open() {} } };
  });
  t.after(() => api.window.close());
  const c = api.connector;
  c.isRunning = c.isSendingUpdate = true;
  c.currentTaskId = 'wire';
  c.lastTask = { id: 'wire', networkCaptures: 0 };
  return api;
}

const sseFrames = (...frames) => frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('');
const wireStream = (...chunks) => new ReadableStream({ start(controller) {
  for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk);
  controller.close();
} });

test('wire: citation cleanup distinguishes prose and adjacent multi-file references', t => {
  const api = networkFixture(t, 'https://gemini.google.com/');
  const prose = '[cited in Smith] [citation needed] [cite this](url)';
  assert.equal(api.parseGemini(geminiWire(prose + '[cite: 1, 3]')).text, prose);
  assert.equal(api.stripChatGPTInternalCitations('x\ue200cite\ue202turn0file0\ue202turn0file1\ue202L1-L2\ue201y'), 'xy');
});

test('wire: ChatGPT applies addressed arrays as values, appends parts and promotes a late message id', t => {
  const { parseChatGPT } = networkFixture(t, 'https://chatgpt.com/');
  const p = '/message/content/parts';
  const first = { p: p + '/0', v: 'old' };
  assert.equal(parseChatGPT(sseFrames(first, { p, o: 'replace', v: [{ type: 'image' }] })).text, '');
  assert.equal(parseChatGPT(sseFrames(first, { path: p, op: 'append', value: 'tail' })).text, 'old\ntail');
  assert.equal(parseChatGPT(sseFrames(first, { p: '/message/id', o: 'replace', v: 'real' },
    { p: p + '/0', o: 'append', v: '!' })).text, 'old!');
});

test('wire: ChatGPT deltas are literal, patch lists have local paths and snapshots reset inheritance', t => {
  const { parseChatGPT } = networkFixture(t, 'https://chatgpt.com/');
  const p = '/message/content/parts/0';
  const first = { p, v: '200' };
  assert.equal(parseChatGPT(sseFrames(first, { v: '0' }, { v: 'ab' }, { v: 'bc' })).text, '2000abbc');
  const nested = { o: 'patch', v: [{ p: '/message/status', o: 'replace', v: 'in_progress' }] };
  assert.equal(parseChatGPT(sseFrames(first, nested, { v: '!' })).text, '200!');
  const message = { content: { content_type: 'text', parts: ['new'] } };
  assert.equal(parseChatGPT(sseFrames(first, { message }, { v: 'stale' })).text, 'new');
  const ended = { message: { ...message, id: 'old', end_turn: true } };
  assert.equal(parseChatGPT(sseFrames(ended, { message: { ...message, id: 'next' } })).done, false);
  const deep = '{"o":"patch","v":['.repeat(10000) + '{}' + ']}'.repeat(10000);
  assert.equal(parseChatGPT('data: ' + deep + '\n\n' + sseFrames(first)).text, '200');
});

test('wire: ChatGPT keeps an independent anonymous snapshot and resets nested patch paths', t => {
  const { parseChatGPT } = networkFixture(t, 'https://chatgpt.com/');
  const first = { message: { content: { content_type: 'text', parts: ['one'] } } };
  const second = { message: { id: 'two', content: { content_type: 'text', parts: ['two'] } } };
  const third = { message: { content: { content_type: 'text', parts: ['three'] } } };
  assert.equal(parseChatGPT(sseFrames(first, second, third)).text, 'one\n\ntwo\n\nthree');
  const patch = { o: 'patch', v: [{ v: second }, { v: 'stale' }] };
  assert.equal(parseChatGPT(sseFrames(first, { p: '/message/content/parts/0', v: '!' },
    patch, { v: 'stale' })).text, 'one!\n\ntwo');
});

test('wire: ChatGPT never inherits a deletion for a subsequent value', t => {
  const { parseChatGPT } = networkFixture(t, 'https://chatgpt.com/');
  const parts = '/message/content/parts';
  for (const op of ['remove', 'delete']) {
    const raw = sseFrames({ p: parts, v: ['drop', 'keep'] }, { path: parts + '/0', op }, { value: '!' });
    assert.equal(parseChatGPT(raw).text, 'keep!');
  }
});

test('wire: ChatGPT recognizes stream completion but errors and truncated SSE veto success', t => {
  const { parseChatGPT } = networkFixture(t, 'https://chatgpt.com/');
  const prefix = sseFrames({ p: '/message/content/parts/0', v: 'answer' });
  assert.equal(parseChatGPT(prefix + sseFrames({ type: 'message_stream_complete' })).done, true);
  const failed = parseChatGPT(prefix + sseFrames({ error: { message: 'lost' } }) + 'data: [DONE]\n\n');
  assert.equal(failed.text, 'answer');
  assert.equal(failed.failed, true);
  assert.equal(failed.done || failed.streamDone, false);
  for (const tail of ['event: done\n', 'data: {"v":"cut']) {
    const partial = parseChatGPT(prefix + tail);
    assert.equal(partial.incomplete, true);
    assert.equal(partial.done, false);
  }
});

test('wire: Claude reads multiline SSE, event names, thinking, errors and stop events', t => {
  const { parseClaude } = networkFixture(t, 'https://claude.ai/');
  const raw = 'event: content_block_delta\r\ndata: {"delta":\r\ndata: {"type":"thinking_delta","thinking":"why"}}\r\n\r\n'
    + 'event: content_block_delta\ndata: {"delta":{"text":"yes"}}\n\nevent: message_stop\ndata: {}\n\n';
  assert.equal(parseClaude(raw).text, '<think>why</think>\nyes');
  assert.equal(parseClaude(raw).done, true);
  assert.equal(parseClaude(raw + 'event: error\ndata: {}\n\n').done, false);
  assert.equal(parseClaude(sseFrames({ type: 'completion', completion: 'ok' }) + 'data: [DONE]\n\n').done, true);
});

test('wire: Claude splits adjacent multiline JSON records and waits for a pending event', t => {
  const { parseClaude } = networkFixture(t, 'https://claude.ai/');
  const raw = 'event: content_block_delta\ndata: {"delta":\ndata: {"text":"one"}\ndata: , "meta": {}\ndata: }\n'
    + 'data: {"type":"completion","completion":"two"}\n';
  assert.equal(parseClaude(raw + 'data: [DONE]\n').text, 'onetwo');
  for (const event of ['content_block_delta', 'message_stop', 'done']) {
    const partial = parseClaude(raw + 'event: ' + event + '\n');
    assert.equal(partial.incomplete, true);
    assert.equal(partial.done, false);
  }
});

test('wire: DeepSeek keeps the content path across metadata and recognizes terminal records', t => {
  const { parseDeepSeek } = networkFixture(t, 'https://chat.deepseek.com/');
  const raw = sseFrames({ p: 'response/content', o: 'APPEND', v: 'a' },
    { p: 'response/status', o: 'SET', v: 'WIP' }, { v: 'b' },
    { p: 'response/accumulated_token_usage', o: 'SET', v: 30 }, { v: 'c' });
  assert.equal(parseDeepSeek(raw).text, 'abc');
  for (const end of ['data: [DONE]\n\n', 'event: SSE_REPLY_END\ndata: {}\n\n', sseFrames({ finished: true })]) {
    assert.equal(parseDeepSeek(raw + end).done, true);
  }
  assert.equal(parseDeepSeek(raw + sseFrames({ metadata: { done: true } })).done, false);
});

test('wire: DeepSeek clears an inherited batch on an explicit non-batch path', t => {
  const { parseDeepSeek } = networkFixture(t, 'https://chat.deepseek.com/');
  const raw = sseFrames({ p: 'response', o: 'BATCH', v: [{ p: 'content', v: 'one' }] },
    { p: 'response/content', v: 'two' }, { v: [{ p: 'content', v: 'discard' }] });
  assert.equal(parseDeepSeek(raw).text, 'onetwo');
});

test('wire: DeepSeek search failure is local, answer and parent failures still win', t => {
  const { parseDeepSeek } = networkFixture(t, 'https://chat.deepseek.com/');
  const raw = sseFrames({ v: { response: { fragments: [
    { type: 'SEARCH', status: 'FAILED' }, { type: 'RESPONSE', content: 'answer' },
  ] } } }, { p: 'response/fragments/0/status', v: 'FAILED' });
  const result = parseDeepSeek(raw + 'data: [DONE]\n\n');
  assert.equal(result.text, 'answer');
  assert.equal(result.done, true);
  for (const p of ['response/fragments/-1/status', 'response/status']) {
    assert.equal(parseDeepSeek(raw + sseFrames({ p, v: 'FAILED' })).failed, true);
  }
});

test('wire: DeepSeek keeps a complete last delta at EOF without accepting a cut-off event', t => {
  const { parseDeepSeek } = networkFixture(t, 'https://chat.deepseek.com/');
  const head = sseFrames({ p: 'response/content', v: 'first' }) + 'event: SSE_REPLY_END\n';
  const full = parseDeepSeek(head + 'data: {"v":"-tail"}\n');
  assert.equal(full.text, 'first-tail');
  assert.equal(full.incomplete, false);
  assert.equal(parseDeepSeek(head + 'data: {"v":"-tail"').incomplete, true);
  assert.equal(parseDeepSeek(head + 'data: {"error":1}').failed, true);
});

test('wire: nested DeepSeek failure outranks a later DONE and keeps the prefix', async t => {
  const { connector: c } = networkFixture(t, 'https://chat.deepseek.com/');
  await c.proxy.readStream(wireStream(sseFrames({ p: 'response/content', v: 'prefix' }, {
    p: 'response', o: 'BATCH', v: [{ p: 'status', o: 'SET', v: 'ABORTED' }],
  }) + 'data: [DONE]\n\n'), 'wire');
  assert.equal(c.accumulatedText, 'prefix');
  assert.match(c.transferError, /中断/);
});

test('wire: AI Studio bounds partial array parsing and rejects malformed content shapes', t => {
  const api = networkFixture(t, 'https://aistudio.google.com/');
  const parse = api.window.JSON.parse;
  let calls = 0;
  api.window.JSON.parse = (...args) => { calls++; return parse(...args); };
  const item = text => [[[[[[null, text]]]]]];
  const good = JSON.stringify([[item('answer')]]);
  const partial = good.slice(0, -5);
  assert.equal(api.parseAIStudio(partial).text, 'answer');
  assert.ok(calls <= 3, 'JSON.parse calls: ' + calls);
  assert.equal(api.parseAIStudio('[{}]').text, '');
  assert.equal(api.parseAIStudio(JSON.stringify([[item({ hidden: true })]])).text, '');
  assert.equal(api.parseAIStudio(good + '\n\ndata: [DONE]\n\n').done, true);
});

test('wire: AI Studio handles the Google prefix, top-level errors and trailing SSE boundaries', t => {
  const { parseAIStudio } = networkFixture(t, 'https://aistudio.google.com/');
  const prefix = ")]}'\n";
  const raw = prefix + JSON.stringify([[[[[[[[null, 'answer']]]]]]]]) + '\n';
  assert.equal(parseAIStudio(raw).text, 'answer');
  assert.equal(parseAIStudio(raw + 'event: done\n').incomplete, true);
  assert.equal(parseAIStudio(raw + 'event: done\n').done, false);
  assert.equal(parseAIStudio(raw + 'event: done\n\n').done, true);
  assert.equal(parseAIStudio(prefix + '{"error":{"code":429,"details":[]}}').failed, true);
});

function kimiFrame(data, flags = 0, size) {
  const json = JSON.stringify(data);
  const payload = Buffer.from(json + ' '.repeat((size ?? Buffer.byteLength(json)) - Buffer.byteLength(json)));
  const header = Buffer.alloc(5);
  header[0] = flags;
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

test('wire: Kimi partial outer objects cannot expose nested protocol records', t => {
  const { parseKimi } = networkFixture(t, 'https://www.kimi.com/');
  assert.equal(parseKimi('{"block":{"text":{"content":"unfinished"}},"meta":{"done":true}').done, false);
  assert.equal(parseKimi('{"block":{"text":{"content":"unfinished"}}').text, '');
});

test('wire: Kimi accepts empty keepalives and trailers but rejects unknown flags and invalid UTF-8', t => {
  const { parseKimi } = networkFixture(t, 'https://www.kimi.com/');
  const empty = flags => Buffer.from([flags, 0, 0, 0, 0]);
  const good = kimiFrame({ block: { text: { content: 'ok' } } });
  assert.equal(parseKimi(empty(0)).done, false);
  const complete = parseKimi(Buffer.concat([empty(0), good, empty(2)]));
  assert.equal(complete.text, 'ok');
  assert.equal(complete.done, true);
  assert.equal(parseKimi(empty(1)).failed, true);
  const bad = kimiFrame({ block: { text: { content: 'broken' } } });
  bad[bad.indexOf('broken')] = 0xff;
  const corrupt = parseKimi(Buffer.concat([good, bad, empty(2)]));
  assert.equal(corrupt.text, 'ok');
  assert.equal(corrupt.failed, true);
  assert.equal(corrupt.done, false);
});

test('wire: Kimi ignores shorter legacy prefixes but honors explicit deltas and replacements', t => {
  const { parseKimi } = networkFixture(t, 'https://www.kimi.com/');
  const block = content => ({ block: { text: { content } } });
  const raw = sseFrames(block('answer'), block('ans'));
  assert.equal(parseKimi(raw).text, 'answer');
  assert.equal(parseKimi(raw + sseFrames({ ...block('ans'), mask: 'block.text' })).text, 'answerans');
  assert.equal(parseKimi(raw + sseFrames({ ...block('ans'), op: 'set' })).text, 'ans');
});

test('wire: Kimi splits binary envelopes by byte count and appends real deltas verbatim', async t => {
  const { connector: c } = networkFixture(t, 'https://www.kimi.com/');
  const bytes = Buffer.concat(['地🌍', '200', '0', 'a', 'a', 'ab', 'bc'].map(content =>
    kimiFrame({ mask: 'block.text', block: { text: { content } } }, 0, 123)).concat(kimiFrame({}, 2)));
  await c.proxy.readStream(wireStream(...Array.from(bytes, byte => Uint8Array.of(byte))), 'wire');
  assert.equal(c.accumulatedText, '地🌍2000aaabbc');
  assert.equal(c.doneSignal, true);
  assert.ok(!c.transferError);
});

test('wire: Kimi cannot deliver a truncated binary frame even if its JSON looks complete', async t => {
  const { connector: c } = networkFixture(t, 'https://www.kimi.com/');
  await c.proxy.readStream(wireStream(kimiFrame({ block: { text: { content: 'prefix' } } }),
    kimiFrame({ done: true }, 0, 123).subarray(0, -1)), 'wire');
  assert.equal(c.accumulatedText, 'prefix');
  assert.match(c.transferError, /中断/);
});

test('wire: cross-realm GET and concurrent auxiliary requests leave the answer stream intact', async t => {
  const path = 'https://chat.deepseek.com/api/v0/chat/completion';
  let controller;
  const main = new ReadableStream({ start(stream) { controller = stream; } });
  const responses = [
    { ok: true, clone: () => ({ body: main }) },
    new Response(null, { status: 204 }), new Response('{"done":true}'),
    new Response('event: error\ndata: {}\n\n'), new Response(null, { status: 503 }),
    new Error('failed auxiliary request'),
  ];
  const { connector: c, window } = networkFixture(t, 'https://chat.deepseek.com/', async () => {
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response;
  });
  const fetch = window.unsafeWindow.fetch;
  const mainPromise = fetch(new URL(path));
  const prefix = sseFrames({ p: 'response/content', v: 'prefix' });
  controller.enqueue(new TextEncoder().encode(prefix));
  await mainPromise;
  await settleBrowser();
  assert.equal(c.accumulatedText, 'prefix');
  const epoch = c.captureEpoch;
  for (const method of ['OPTIONS', 'GET', 'POST', 'GET']) await fetch(path, { method });
  await assert.rejects(fetch(path, { method: 'POST' }), /auxiliary/);
  await settleBrowser();
  assert.equal(c.captureEpoch, epoch);
  assert.equal(c.doneSignal, false);
  assert.equal(c.lastTask.networkChars, prefix.length);
  controller.enqueue(new TextEncoder().encode(sseFrames({ v: '-tail' }) + 'data: [DONE]\n\n'));
  controller.close();
  await settleBrowser();
  assert.equal(c.accumulatedText, 'prefix-tail');
  assert.equal(c.doneSignal, true);
  assert.ok(!c.transferError);
  assert.equal(c.proxy.activeRequests.size + c.proxy.activeStreams.size, 0);
});

test('wire: an empty matching request cannot invalidate idle completion or finish another request', async t => {
  const { connector: c, window } = networkFixture(t, 'https://chat.deepseek.com/', async () => new Response('data: [DONE]\n\n'));
  const timers = [];
  window.setTimeout = (fn, ms) => { if (ms === 3500) timers.push(fn); return 1; };
  await c.proxy.readStream(wireStream(sseFrames({ p: 'response/content', v: 'clean EOF' })), 'wire');
  await window.unsafeWindow.fetch('/completion');
  await settleBrowser();
  assert.equal(c.doneSignal, false);
  for (const fn of timers) fn();
  await Promise.resolve();
  assert.equal(c.doneSignal, true);
  assert.ok(!c.transferError);
});

test('wire: a primary HTTP failure before the first frame still interrupts', async t => {
  const { connector: c, window } = networkFixture(t, 'https://chat.deepseek.com/', async () => new Response(null, { status: 503 }));
  await window.unsafeWindow.fetch('/completion', { method: 'POST' });
  await settleBrowser();
  assert.match(c.transferError, /中断/);
  assert.equal(c.proxy.activeRequests.size, 0);
});

test('wire: XHR reuse detaches prior listeners, status zero keeps prior bytes and non-text access is safe', t => {
  const { connector: c, window } = networkFixture(t, 'https://claude.ai/');
  const url = '/chat_conversations/current/completion';
  const xhr = new window.unsafeWindow.XMLHttpRequest();
  const emit = name => xhr.dispatchEvent(new window.Event(name));
  xhr.open('POST', url);
  emit('loadstart');
  xhr.open('GET', '/other');
  assert.equal(c.proxy.activeRequests.size, 0);
  xhr.open('POST', url);
  emit('loadstart');
  xhr.responseType = 'blob';
  let accesses = 0;
  Object.defineProperty(xhr, 'responseText', { configurable: true, get() { accesses++; throw new Error('non-text'); } });
  xhr.readyState = 4;
  emit('loadend');
  assert.equal(accesses, 0);
  assert.equal(c.proxy.activeRequests.size, 0);
  delete xhr.responseText;
  xhr.open('GET', url);
  emit('loadstart');
  xhr.status = 200; xhr.responseType = 'text'; xhr.readyState = 3;
  xhr.responseText = sseFrames({ type: 'completion', completion: 'captured' });
  emit('progress');
  const chars = xhr.responseText.length;
  xhr.status = 0; xhr.readyState = 4; xhr.responseText = '';
  emit('readystatechange');
  emit('loadend');
  assert.equal(c.lastTask.networkChars, chars);
  assert.match(c.transferError, /中断/);
  assert.equal(c.proxy.activeRequests.size, 0);
});

test('wire: concurrent Gemini XHR metadata and a failed probe cannot displace the answer', t => {
  const { connector: c, window } = networkFixture(t, 'https://gemini.google.com/');
  const open = method => {
    const xhr = new window.unsafeWindow.XMLHttpRequest();
    xhr.open(method, '/StreamGenerate');
    xhr.dispatchEvent(new window.Event('loadstart'));
    xhr.status = 200; xhr.readyState = 3;
    return xhr;
  };
  const main = open('POST');
  main.responseText = geminiWire('first');
  main.dispatchEvent(new window.Event('progress'));
  const epoch = c.captureEpoch;
  for (const method of ['GET', 'POST', 'HEAD']) {
    const aux = open(method);
    aux.responseText = '[["e",10]]';
    aux.readyState = 4;
    if (method === 'POST') aux.dispatchEvent(new window.Event('error'));
    aux.dispatchEvent(new window.Event('loadend'));
  }
  assert.equal(c.captureEpoch, epoch);
  assert.equal(c.geminiNetworkText, 'first');
  assert.equal(c.geminiTransportDone, false);
  main.readyState = 4; main.responseText += '\n' + geminiWire('first and last', true);
  main.dispatchEvent(new window.Event('loadend'));
  assert.equal(c.accumulatedText, 'first and last');
  assert.equal(c.geminiTransportDone, true);
  assert.equal(c.proxy.activeRequests.size, 0);
});

test('wire: a malformed UTF-8 byte does not lose later complete frames', async t => {
  const { connector: c } = networkFixture(t, 'https://claude.ai/');
  await c.proxy.readStream(wireStream('data: {"type":"completion","completion":"a', Uint8Array.of(255),
    'b"}\n\n', sseFrames({ type: 'message_stop' })), 'wire');
  assert.equal(c.accumulatedText, 'a\ufffdb');
  assert.equal(c.doneSignal, true);
  assert.ok(!c.transferError);
});

for (const cause of ['superseded', 'task reset']) {
  test('wire: idle cloned reader is cancelled on ' + cause, async t => {
    const { connector: c } = networkFixture(t, 'https://chat.deepseek.com/');
    let cancelled = 0;
    const reading = c.proxy.readStream(new ReadableStream({ cancel() { cancelled++; } }), 'wire');
    if (cause === 'task reset') c.resetTaskState('cancelled');
    else c.proxy.beginRequest('wire')();
    await settleBrowser();
    assert.equal(cancelled, 1);
    await reading;
    assert.equal(c.proxy.activeStreams.size, 0);
    assert.ok(!c.transferError);
  });
}

test('wire: a UTF-8 code point cut off at EOF still interrupts a real answer', async t => {
  const { connector: c } = networkFixture(t, 'https://claude.ai/');
  await c.proxy.readStream(wireStream(sseFrames({ type: 'completion', completion: 'visible' }),
    Uint8Array.of(0xf0, 0x9f)), 'wire');
  assert.equal(c.accumulatedText, 'visible');
  assert.match(c.transferError, /中断/);
});

test('wire: reopening an unfinished XHR for an unrelated URL cannot finalize its prefix', t => {
  const { connector: c, window } = networkFixture(t, 'https://claude.ai/');
  const xhr = new window.unsafeWindow.XMLHttpRequest();
  xhr.open('POST', '/chat_conversations/id/completion');
  xhr.dispatchEvent(new window.Event('loadstart'));
  xhr.readyState = 3;
  xhr.responseText = sseFrames({ type: 'completion', completion: 'partial' });
  xhr.dispatchEvent(new window.Event('progress'));
  xhr.open('GET', '/other');
  assert.equal(c.proxy.activeRequests.size, 0);
  assert.equal(c.accumulatedText, 'partial');
  assert.match(c.transferError, /中断/);
});

test('wire: an implicit root DeepSeek batch cannot hide a failure behind a delta path', async t => {
  const { connector: c } = networkFixture(t, 'https://chat.deepseek.com/');
  await c.proxy.readStream(wireStream(sseFrames({ p: 'response/content', v: 'prefix' },
    { o: 'BATCH', v: [{ p: 'status', v: 'FAILED' }] })), 'wire');
  assert.match(c.transferError, /中断/);
});

test('wire: a failed auxiliary frame with no answer cannot displace established text', async t => {
  const { connector: c, window } = networkFixture(t, 'https://claude.ai/', async () =>
    new Response(sseFrames({ type: 'content_block_delta', delta: { thinking: 'probe' } }, { type: 'error' })));
  await c.proxy.readStream(wireStream(sseFrames({ type: 'completion', completion: 'answer' })), 'wire');
  await window.unsafeWindow.fetch('/chat_conversations/id/completion', { method: 'POST' });
  await settleBrowser();
  assert.equal(c.accumulatedText, 'answer');
  assert.ok(!c.transferError);
});

test('wire: Kimi binary XHR reads array buffers and honors the Connect error trailer', t => {
  const { connector: c, window } = networkFixture(t, 'https://www.kimi.com/');
  const xhr = new window.unsafeWindow.XMLHttpRequest();
  xhr.open('POST', '/ChatService/Chat');
  xhr.dispatchEvent(new window.Event('loadstart'));
  xhr.readyState = 4;
  xhr.responseType = 'arraybuffer';
  xhr.response = new Uint8Array(Buffer.concat([
    kimiFrame({ block: { text: { content: 'answer' } } }, 0, 123),
    kimiFrame({ error: { code: 'unavailable' } }, 2),
  ])).buffer;
  xhr.dispatchEvent(new window.Event('loadend'));
  assert.equal(c.accumulatedText, 'answer');
  assert.match(c.transferError, /中断/);
  assert.equal(c.proxy.activeRequests.size, 0);
});

test('wire: DeepSeek split terminal event preserves an error after the event name', async t => {
  const { connector: c } = networkFixture(t, 'https://chat.deepseek.com/');
  const prefix = sseFrames({ p: 'response/content', v: 'prefix' });
  await c.proxy.readStream(wireStream(prefix + 'event: SSE_REPLY_END\n', 'data: {"error":1}\n\n'), 'wire');
  assert.equal(c.accumulatedText, 'prefix');
  assert.match(c.transferError, /中断/);
  assert.equal(c.doneSignal, true);
});

test('wire: DeepSeek split terminal event includes the final delta before completing', async t => {
  const { connector: c, parseDeepSeek } = networkFixture(t, 'https://chat.deepseek.com/');
  const head = sseFrames({ p: 'response/content', v: 'prefix' }) + 'event: SSE_REPLY_END\r\n';
  const tail = 'data: {"v":"-tail"}\r\n';
  await c.proxy.readStream(wireStream(head, tail, '\r\n'), 'wire');
  assert.equal(c.accumulatedText, 'prefix-tail');
  assert.equal(c.doneSignal, true);
  assert.ok(!c.transferError);
  assert.equal(parseDeepSeek(head + tail).done, false);
});

test('wire: pending GET returning 204 cannot hide a concurrent POST failure', async t => {
  let finishGet;
  const pending = new Promise(resolve => { finishGet = resolve; });
  const { connector: c, window } = networkFixture(t, 'https://chat.deepseek.com/', async (_, init) =>
    init?.method === 'POST' ? new Response(null, { status: 503 }) : pending);
  const fetch = window.unsafeWindow.fetch;
  const get = fetch('/completion');
  await fetch('/completion', { method: 'POST' });
  await settleBrowser();
  finishGet(new Response(null, { status: 204 }));
  await get;
  await settleBrowser();
  assert.equal(c.proxy.activeRequests.size, 0);
  assert.match(c.transferError, /中断/);
  assert.equal(c.doneSignal, true);
});

test('wire: DeepSeek split terminal event cut off at EOF cannot complete the prefix', async t => {
  const { connector: c } = networkFixture(t, 'https://chat.deepseek.com/');
  const prefix = sseFrames({ p: 'response/content', v: 'prefix' });
  await c.proxy.readStream(wireStream(prefix, 'event: SSE_REPLY_END\n'), 'wire');
  assert.equal(c.accumulatedText, 'prefix');
  assert.match(c.transferError, /中断/);
});

test('wire: pending GET with a real answer survives a concurrent POST failure', async t => {
  let finishGet;
  const pending = new Promise(resolve => { finishGet = resolve; });
  const { connector: c, window } = networkFixture(t, 'https://chat.deepseek.com/', async (_, init) =>
    init?.method === 'POST' ? new Response(null, { status: 503 }) : pending);
  const fetch = window.unsafeWindow.fetch;
  const get = fetch('/completion');
  await fetch('/completion', { method: 'POST' });
  await settleBrowser();
  assert.equal(c.doneSignal, false);
  finishGet(new Response(sseFrames({ p: 'response/content', v: 'answer' })));
  await get;
  await settleBrowser();
  assert.equal(c.accumulatedText, 'answer');
  assert.equal(c.proxy.activeRequests.size, 0);
  assert.ok(!c.transferError);
});
