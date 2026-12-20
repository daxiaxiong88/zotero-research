const test = require('node:test');
const assert = require('node:assert/strict');
const relay = require('../addon/content/relay.js');

function makeStore(options = {}) {
  let clock = 0;
  const timers = [];
  const setTimeoutFn = (fn, ms) => { timers.push({ fn, ms, at: clock }); return timers.length; };
  const clearTimeoutFn = () => {};
  const store = relay.createRelayStore({
    now: () => clock,
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    ...options,
  });
  return { store, tick: (ms) => { clock += ms; } };
}

const SECRET = 'session-secret-0123456789';

test('unclaimed, expired and switched clients never change the answer, even without a sequence', async () => {
  const { store } = makeStore();
  connect(store);
  const id = store.enqueueTask({ messages: [{ text: 'q' }], meta: {} });
  assert.equal(store.update({ sessionSecret: SECRET, id, text: 'early' }).error, 'UNKNOWN_TASK');
  await store.poll({ sessionSecret: SECRET }, 0);
  assert.equal(store.connect({ sessionSecret: 'x'.repeat(1000) }).error, 'INVALID_SESSION');
  assert.equal(store.update({ sessionSecret: SECRET, id, text: 'actual' }).ok, true);
  connect(store, 'second-session');
  assert.equal(store.update({ sessionSecret: 'second-session', id, text: 'foreign' }).error, 'UNKNOWN_TASK');
  store.destroy();
  assert.equal(store.connect({ sessionSecret: SECRET }).error, 'SESSION_EXPIRED');
  assert.throws(() => store.enqueueTask({ messages: [{ text: 'queued' }] }), /关闭/);
});

test('destroy retires outstanding wake timers and resolves their waiters', async () => {
  const timers = new Set();
  const { store } = makeStore({
    setTimeout: fn => { timers.add(fn); return fn; }, clearTimeout: fn => timers.delete(fn),
  });
  connect(store);
  const id = store.enqueueTask({ messages: [{ text: 'q' }] });
  await store.poll({ sessionSecret: SECRET }, 0);
  const waiting = store.domWake({ sessionSecret: SECRET, id });
  store.destroy();
  assert.equal(timers.size, 0);
  assert.equal((await waiting).error, 'SESSION_EXPIRED');
});

test('a local pairing must be confirmed once, cannot be approved by connect, and expires', async () => {
  let trusted = '', serial = 10000000;
  const pairing = {
    hash: token => 'digest-' + token, code: () => String(serial++),
    read: () => trusted, write: value => { trusted = value; },
  };
  const { store, tick } = makeStore({ pairing });
  const payload = { sessionSecret: SECRET, ai: 'Gemini', pairingToken: 'b'.repeat(64) };
  assert.ok(store.connect({ sessionSecret: SECRET }).error);
  const attempt = store.connect(payload);
  assert.equal(attempt.error, 'PAIRING_REQUIRED');
  assert.equal(store.state().connected, false);
  assert.equal(store.approvePairing('00000000'), false);
  assert.equal(store.connect({ ...payload, code: attempt.code }).error, 'PAIRING_REQUIRED');
  assert.equal((await store.poll(payload, 0)).error, 'SESSION_EXPIRED');
  tick(121000);
  assert.equal(store.approvePairing(attempt.code), false);
  const second = store.connect(payload);
  assert.notEqual(second.code, attempt.code);
  assert.equal(store.approvePairing(second.code), true);
  assert.equal(store.state().connected, false);
  assert.equal(store.connect(payload).status, 'connected');
  assert.equal(store.connect({ ...payload, pairingToken: 'c'.repeat(64), sessionSecret: 'untrusted' }).error, 'PAIRING_REQUIRED');
  assert.deepEqual(await store.poll(payload, 0), {});
  assert.doesNotMatch(JSON.stringify(store.state()), /bbbbbb|digest|secret/);
  store.destroy();
  const next = makeStore({ pairing }).store;
  assert.equal(next.connect(payload).status, 'connected');
  assert.equal(next.forgetPairings(), true);
  assert.equal(trusted, '[]');
  assert.equal((await next.poll(payload, 0)).error, 'SESSION_EXPIRED');
  assert.equal(next.connect(payload).error, 'PAIRING_REQUIRED');
  next.destroy();
});

test('a local rejection frees the slot for other browsers but blocks retries of the rejected token', () => {
  let serial = 10000000;
  const { store, tick } = makeStore({ pairing: {
    hash: token => 'digest-' + token, code: () => String(serial++),
    read: () => '[]', write: () => assert.fail('a rejection must not grant or revoke trust'),
  } });
  const request = token => store.connect({ sessionSecret: SECRET, pairingToken: token.repeat(64) });
  const { code } = request('a');
  assert.deepEqual(request('b'), { error: 'PAIRING_BUSY' });
  assert.equal(store.rejectPairing('00000000'), false);
  assert.equal(store.rejectPairing(code), true);
  assert.equal(store.state().pairingCode, undefined);
  const other = request('b');
  assert.equal(other.error, 'PAIRING_REQUIRED');
  assert.equal(store.approvePairing(code), false);
  assert.equal(store.rejectPairing(code), false);
  assert.deepEqual(request('a'), { error: 'PAIRING_REJECTED' });
  assert.equal(store.rejectPairing(other.code), true);
  tick(119999);
  assert.deepEqual(request('a'), { error: 'PAIRING_REJECTED' });
  tick(1);
  assert.equal(request('a').error, 'PAIRING_REQUIRED');
  const expired = store.state().pairingCode;
  tick(120000);
  assert.equal(store.rejectPairing(expired), false);
});

test('forgetting trust reports write and readback failures and stops old credentials for this run', async () => {
  const payload = { sessionSecret: SECRET, pairingToken: 'b'.repeat(64) };
  for (const failure of ['throw', 'silent', 'false', 'read', 'corrupt']) {
    let saved = '["old"]', fail = false;
    const pairing = {
      hash: () => 'old', code: () => 'ABCD1234',
      read() {
        if (fail && failure === 'read') throw new Error('read failed');
        return fail && failure === 'corrupt' ? 'invalid' : saved;
      },
      write(value) {
        if (fail && failure === 'throw') throw new Error('write failed');
        if (fail && failure === 'false') return false;
        if (!fail) saved = value;
      },
    };
    const { store } = makeStore({ pairing });
    assert.equal(store.connect(payload).status, 'connected');
    const id = store.enqueueTask({ messages: [{ text: 'queued' }] });
    fail = true;
    assert.equal(store.forgetPairings(), false, failure);
    fail = false;
    assert.equal((await store.poll(payload, 0)).error, 'SESSION_EXPIRED');
    assert.ok(store.completedAnswer(id).error);
    assert.equal(store.connect(payload).error, 'PAIRING_REQUIRED');
    assert.equal(store.forgetPairings(), true);
    assert.equal(saved, '[]');
    assert.equal(store.state().pairingCode, undefined);
  }
});

test('route spelling changes cannot discard ownership or trigger a false switch', async () => {
  const { store } = makeStore();
  const url = 'https://gemini.google.com/app/test';
  const auth = { sessionSecret: SECRET, ai: 'Gemini', capabilities: ['paper-session-v1'], url };
  store.connect({ ...auth, url: url + '/?private=1#launch' });
  assert.equal(store.state().url, url);
  const meta = { provider: 'Gemini', conversation: { owner: 'paper', url } };
  const id = store.enqueueTask({ meta, messages: [{ text: 'q' }] });
  assert.equal((await store.poll({ ...auth, claimId: id }, 0)).task.route, url);
  await store.poll({ ...auth, url: url + '/#foo' }, 0);
  assert.ok(store.checkConversation({ provider: 'Gemini', conversation: { owner: 'different', url } }));
});

test('only known conversation and blank routes can be used, without query/hash data', () => {
  for (const [provider, home, thread] of [
    ['gemini', 'gemini.google.com/app', 'gemini.google.com/app/thread'],
    ['chatgpt', 'chatgpt.com/', 'chatgpt.com/c/thread'],
    ['deepseek', 'chat.deepseek.com/', 'chat.deepseek.com/a/chat/s/thread'],
    ['kimi', 'www.kimi.com/', 'kimi.moonshot.cn/chat/thread'],
    ['claude', 'claude.ai/new', 'claude.ai/chat/thread'],
    ['aistudio', 'aistudio.google.com/app/prompts/new_chat', 'aistudio.google.com/prompts/thread'],
  ]) {
    assert.equal(relay.conversationRoute(provider, 'https://' + home).fresh, true);
    assert.deepEqual(relay.conversationRoute(provider, 'https://' + thread + '?x=private#xyz'), {
      fresh: false, url: 'https://' + thread,
    });
    assert.equal(relay.conversationRoute(provider, 'https://example.com/' + thread), null);
    assert.equal(relay.conversationRoute(provider, 'http://' + thread), null);
  }
});

test('follow the current chat for all supported services and pin the answer to the claimed URL', async () => {
  for (const [provider, ai, prefix] of [
    ['gemini', 'Gemini', 'https://gemini.google.com/app/'],
    ['chatgpt', 'ChatGPT', 'https://chatgpt.com/c/'],
    ['deepseek', 'DeepSeek', 'https://chat.deepseek.com/a/chat/s/'],
    ['kimi', 'Kimi', 'https://www.kimi.com/chat/'],
    ['kimi', 'Kimi', 'https://kimi.moonshot.cn/chat/'],
    ['claude', 'Claude', 'https://claude.ai/chat/'],
    ['aistudio', 'AI Studio', 'https://aistudio.google.com/app/prompts/'],
  ]) {
    const { store } = makeStore();
    const auth = { sessionSecret: SECRET, url: prefix + 'old' };
    store.connect({ ...auth, ai, capabilities: ['paper-session-v1', 'pdf-upload'] });
    const conversation = { owner: 'A', follow: true, observedUrl: auth.url, startedAt: 200,
      connectionId: store.state().connectionId };
    const id = store.enqueueTask({ messages: [{ text: 'ask' }, { type: 'file', name: 'a.pdf', mediaType: 'application/pdf', data: 'YQ==' }],
      meta: { provider, conversation } });
    const { offer } = await store.poll(auth, 0);
    assert.equal(offer, id);
    const { task } = await store.poll({ ...auth, claimId: id, url: prefix + 'current', routeSince: 100 }, 0);
    assert.equal(task?.route, prefix + 'current', ai);
    assert.equal(task.messages[1].name, 'a.pdf');
    assert.equal(store.update({ ...auth, id, url: task.route, sent: true, text: 'right' }).ok, true);
    assert.equal(store.update({ ...auth, id, url: prefix + 'other', sent: true, text: 'wrong', isDone: true }).error, 'TASK_CLOSED');
    assert.equal(store.completedAnswer(id).text, 'right');
    store.destroy();
  }
});

test('a follow request cannot jump to another tab, service, invalid page, or a chat opened mid-send', async () => {
  for (const scenario of ['tab', 'service', 'settings', 'after-click', 'unknown-upload']) {
    const { store } = makeStore();
    const old = 'https://chat.deepseek.com/a/chat/s/old';
    const auth = { sessionSecret: SECRET, url: old, ai: 'DeepSeek', capabilities: ['paper-session-v1', 'pdf-upload'] };
    store.connect(auth);
    const conversation = { owner: 'A', follow: true, observedUrl: old, startedAt: 100, connectionId: store.state().connectionId };
    const messages = [{ text: 'private' }];
    if (scenario === 'unknown-upload') messages.push({ type: 'image', data: 'YQ==' });
    const id = store.enqueueTask({ messages, meta: { provider: 'deepseek', conversation } });
    const { offer } = await store.poll(auth, 0);
    const claim = { ...auth, url: old + 'changed', claimId: offer, routeSince: 20 };
    if (scenario === 'service') claim.url = 'https://chatgpt.com/c/xyz';
    if (scenario === 'settings') claim.url = 'https://chat.deepseek.com/settings';
    if (scenario === 'after-click') claim.routeSince = 120;
    if (scenario === 'unknown-upload') claim.routeSince = 0;
    if (scenario === 'tab') {
      claim.sessionSecret = 'another-session';
      store.connect(claim);
    }
    assert.deepEqual(await store.poll(claim, 0), {}, scenario);
    assert.ok(store.completedAnswer(id).error, scenario);
    assert.equal(store.state().queue, 0);
    store.destroy();
  }
});

test('a stale long poll only receives an offer and changing the page before claim blocks the body and attachment', async () => {
  const { store } = makeStore();
  const url = 'https://gemini.google.com/app/one';
  const auth = { sessionSecret: SECRET, url };
  const request = { messages: [{ text: 'private' }, { type: 'file', name: 'private.pdf', data: 'YQ==', mediaType: 'application/pdf' }],
    meta: { provider: 'gemini', conversation: { owner: 'A', url } } };
  store.connect({ ...auth, ai: 'Gemini', capabilities: ['pdf-upload'] });
  assert.throws(() => store.enqueueTask(request), /更新.*脚本/);
  store.connect({ ...auth, ai: 'Gemini', capabilities: ['paper-session-v1', 'pdf-upload'] });
  const polling = store.poll(auth);
  const id = store.enqueueTask(request);
  assert.deepEqual(await polling, { offer: id });
  const result = await store.poll({ ...auth, url: url + 'changed', claimId: id }, 0);
  assert.deepEqual(result, {});
  assert.match(store.completedAnswer(id).error, /不匹配/);
  assert.equal(store.state().queue, 0);
  assert.deepEqual(await store.poll({ ...auth, claimId: id }, 0), {});
});

test('new page launch, ownership, cancellation, and transition to a saved thread are isolated', async () => {
  const { store } = makeStore();
  const url = 'https://gemini.google.com/app';
  const auth = { sessionSecret: SECRET, url };
  const conversation = { owner: 'A', url: '', launch: 'new' };
  const request = { messages: [{ text: 'one' }], meta: { provider: 'gemini', conversation } };
  store.connect({ ...auth, ai: 'Gemini', capabilities: ['paper-session-v1'], launch: 'other' });
  assert.throws(() => store.enqueueTask(request), /切到本文/);
  store.connect({ ...auth, ai: 'Gemini', capabilities: ['paper-session-v1'], launch: 'new' });
  const gone = store.enqueueTask(request);
  assert.deepEqual(await store.poll(auth, 0), { offer: gone });
  store.cancelTask(gone);
  assert.deepEqual(await store.poll({ ...auth, claimId: gone }, 0), {});
  const id = store.enqueueTask(request);
  const { offer } = await store.poll(auth, 0);
  const { task } = await store.poll({ ...auth, claimId: offer }, 0);
  assert.equal(task.route, url);
  assert.throws(() => store.enqueueTask({ ...request, meta: { provider: 'gemini', conversation: { owner: 'B', url: '' } } }), /不匹配/);
  const next = url + '/one';
  const update = { ...auth, id, url: next, sent: true, text: 'correct answer' };
  assert.deepEqual(store.update(update), { ok: true });
  assert.equal(store.state().url, next);
  assert.equal(store.update({ ...update, text: 'different answer', url: url + '/two', isDone: true }).error, 'TASK_CLOSED');
  const answer = store.completedAnswer(id);
  assert.equal(answer.meta.answerUrl, next);
  assert.equal(answer.text, 'correct answer');
  assert.match(answer.error, /切换对话/);
});

test('an update cannot bind an overlong conversation path or store it as the answer URL', async () => {
  const { store } = makeStore();
  const auth = { sessionSecret: SECRET, url: 'https://gemini.google.com/app' };
  store.connect({ ...auth, ai: 'Gemini', capabilities: ['paper-session-v1'] });
  const id = store.enqueueTask({ messages: [{ text: 'q' }], meta: { provider: 'gemini', conversation: { owner: 'A' } } });
  await store.poll({ ...auth, claimId: id }, 0);
  const url = auth.url + '/' + 'a'.repeat(500);
  assert.equal(store.update({ ...auth, id, sent: true, url, text: 'wrong' }).error, 'TASK_CLOSED');
  assert.equal(store.state().url, auth.url);
  assert.equal(store.completedAnswer(id).meta.answerUrl, undefined);
});

test('overview materials contain all short-paper text, independent of query language', () => {
  const result = relay.overviewMaterial([
    { number: 1, text: 'Abstract and methods.' },
    { number: 2, text: '' },
    { number: 3, text: 'Results and limitations.' },
  ]);
  assert.equal(result.kind, 'full-text');
  assert.deepEqual(result.spans.map(s => [s.page, s.text]), [
    [1, 'Abstract and methods.'], [3, 'Results and limitations.'],
  ]);
});

test('long-paper overview includes beginning, middle and end within its explicit budget', () => {
  const pages = Array.from({ length: 30 }, (_, i) => ({ number: i + 1, text: 'H'.repeat(2000) + 'T'.repeat(2000) }));
  const result = relay.overviewMaterial(pages, 1600);
  assert.equal(result.kind, 'overview-excerpts');
  assert.ok(result.spans.some(s => s.page === 1));
  assert.ok(result.spans.some(s => s.page > 10 && s.page < 20));
  assert.ok(result.spans.some(s => s.page === 30));
  assert.ok(result.spans.some(s => /^T+$/.test(s.text)), 'tail paragraphs must not disappear');
  assert.ok(result.spans.reduce((n, s) => n + s.text.length, 0) <= 1600);
});

function connect(store, secret = SECRET) {
  const result = store.connect({ sessionSecret: secret, ai: 'Gemini', url: 'https://gemini.google.com/' });
  assert.equal(result.status, 'connected');
}

test('rankEvidence scores keyword pages and strips empty queries', () => {
  const pages = [
    { number: 1, text: 'The methods section describes a randomized experiment with 40 samples.' },
    { number: 2, text: 'Results: measured improvement in the experiment group.' },
    { number: 3, text: '完全不同的中文内容，讨论别的主题。' },
  ];
  const spans = relay.rankEvidence(pages, 'experiment results', 2);
  assert.equal(spans.length, 2);
  assert.ok(spans[0].score >= spans[1].score);
  assert.match(spans[0].text, /experiment/);
  assert.equal(relay.rankEvidence(pages, '   ', 3).length, 0);
  // CJK query hits the Chinese page.
  const chinese = relay.rankEvidence(pages, '中文', 1);
  assert.equal(chinese.length, 1);
  assert.match(chinese[0].text, /中文/);
});

test('connect supersedes old page and old page sees SESSION_EXPIRED', async () => {
  const { store } = makeStore();
  connect(store, 'secret-old-1234567890');
  connect(store, 'secret-new-1234567890');
  assert.deepEqual(await store.poll({ sessionSecret: 'secret-old-1234567890' }, 0), { error: 'SESSION_EXPIRED' });
  assert.deepEqual(await store.poll({ sessionSecret: 'secret-new-1234567890' }, 0), {});
});

test('poll claims queued task; waiting poll resolves on enqueue', async () => {
  const { store } = makeStore();
  connect(store);
  const id = store.enqueueTask({ messages: [{ text: '总结本页' }], meta: { title: 'P' } });
  const polled = await store.poll({ sessionSecret: SECRET }, 0);
  assert.equal(polled.task.id, id);
  assert.equal(polled.task.messages[0].text, '总结本页');
  // Queue drained: a second poll with waitMs=0 returns empty.
  assert.deepEqual(await store.poll({ sessionSecret: SECRET }, 0), {});
});

test('DOM wake shares one wait per claimed task and returns its current status', async () => {
  const waits = [];
  const { store } = makeStore({ setTimeout(fn, ms) {
    if (ms === 2000) waits.push(fn);
    return 1;
  } });
  connect(store);
  const id = store.enqueueTask({ messages: [{ text: 'q' }] });
  const payload = { sessionSecret: SECRET, id };
  assert.deepEqual(await store.domWake({ ...payload, sessionSecret: 'wrong' }), { error: 'SESSION_EXPIRED' });
  assert.deepEqual(await store.domWake(payload), { error: 'UNKNOWN_TASK' });
  assert.deepEqual(await store.domWake({ ...payload, id: 'unknown' }), { error: 'UNKNOWN_TASK' });
  assert.equal(waits.length, 0);
  await store.poll({ sessionSecret: SECRET }, 0);
  const first = store.domWake(payload);
  const duplicate = store.domWake(payload);
  assert.equal(waits.length, 1);
  waits.shift()();
  for (const reply of await Promise.all([first, duplicate])) {
    assert.deepEqual(reply, { ok: true, complete: false });
  }
  const last = store.domWake(payload);
  store.cancelTask(id);
  waits.shift()();
  assert.deepEqual(await last, { ok: true, complete: true });
  store.destroy();
});

test('closing a task or disconnecting retires in-flight DOM waits without a timer tick', async () => {
  for (const action of ['cancel', 'deliver', 'disconnect']) {
    const { store, timers } = timedStore();
    connect(store);
    const id = store.enqueueTask({ messages: [{ text: 'q' }] });
    const auth = { sessionSecret: SECRET, id };
    await store.poll(auth, 0);
    const pending = store.domWake(auth);
    if (action === 'disconnect') store.disconnect(auth);
    else if (action === 'cancel') store.cancelTask(id);
    else store.update({ ...auth, text: 'done', isDone: true });
    assert.equal(timers.size, 0, action);
    const expected = action === 'disconnect' ? { error: 'SESSION_EXPIRED' } : { ok: true, complete: true };
    assert.deepEqual(await pending, expected);
    assert.deepEqual(await store.domWake(auth), expected);
  }
});

test('waiting poll resolves when a task is enqueued later', async () => {
  const { store } = makeStore();
  connect(store);
  const pending = store.poll({ sessionSecret: SECRET }); // long wait
  await new Promise((resolve) => setTimeout(resolve, 10));
  store.enqueueTask({ messages: [{ text: 'hello' }], meta: {} });
  const result = await pending;
  assert.equal(result.task.messages[0].text, 'hello');
});

test('same-session reconnect discards abandoned polls without cancelling an active task', async () => {
  const { store } = makeStore();
  connect(store);
  const claimed = store.enqueueTask({ messages: [{ text: 'already executing' }] });
  await store.poll({ sessionSecret: SECRET }, 0);
  let oldReply;
  const old = store.poll({ sessionSecret: SECRET }).then(result => { oldReply = result; });
  connect(store);
  await Promise.resolve();
  assert.deepEqual(oldReply, {}, 'an obsolete poll is released even when the secret stays the same');
  assert.equal(store._tasks.get(claimed).complete, false, 'an already executing task is not resent or cancelled');
  const live = store.poll({ sessionSecret: SECRET });
  const queued = store.enqueueTask({ messages: [{ text: 'new message' }] });
  assert.equal((await live).task.id, queued);
  await old;
  store.destroy();
});

test('a retry replaces the abandoned waiting poll and gets the task exactly once', async () => {
  const { store } = makeStore();
  connect(store);
  let oldReply;
  const old = store.poll({ sessionSecret: SECRET }).then(result => { oldReply = result; });
  const live = store.poll({ sessionSecret: SECRET });
  await Promise.resolve();
  assert.deepEqual(oldReply, {}, 'a new poll retires the previous same-session request');
  const id = store.enqueueTask({ messages: [{ text: 'image question' }] });
  assert.equal((await live).task.id, id);
  assert.deepEqual(await store.poll({ sessionSecret: SECRET }, 0), {});
  await old;
  store.destroy();
});

test('update streams progress and finalizes with done', async () => {
  const { store } = makeStore();
  connect(store);
  const events = [];
  store.subscribe((event) => events.push(event));
  const id = store.enqueueTask({ messages: [{ text: 'q' }], meta: { title: 'T' } });
  await store.poll({ sessionSecret: SECRET }, 0);
  assert.deepEqual(store.update({ sessionSecret: SECRET, id, text: '部分', isDone: false }), { ok: true });
  assert.deepEqual(store.update({ sessionSecret: SECRET, id, text: '部分+完整', isDone: true }), { ok: true });
  const kinds = events.map((event) => event.type);
  assert.deepEqual(kinds, ['progress', 'answer']);
  assert.equal(events[1].text, '部分+完整');
  // Duplicate completion is idempotent.
  assert.deepEqual(store.update({ sessionSecret: SECRET, id, text: '部分+完整', isDone: true }), { ok: true });
  assert.equal(events.length, 2);
  assert.deepEqual(store.update({ sessionSecret: SECRET, id, text: 'x', isDone: true }), { error: 'TASK_CLOSED', complete: true });
  assert.equal(store._tasks.get(id).text, '部分+完整');
});

test('late progress and duplicate final snapshots never overwrite a newer revision', async () => {
  const { store } = makeStore();
  connect(store);
  const events = [];
  store.subscribe(event => events.push(event));
  const id = store.enqueueTask({ messages: [{ text: 'q' }] });
  await store.poll({ sessionSecret: SECRET }, 0);
  function submit(updateSequence, text, isDone = false) {
    return store.update({ sessionSecret: SECRET, id, updateSequence, text, isDone });
  }
  assert.equal(submit(2, '第二段').ok, true);
  assert.equal(submit(1, '首句').duplicate, true);
  assert.equal(submit(4, '终稿', true).ok, true);
  assert.equal(submit(3, '下一段').duplicate, true);
  assert.equal(submit(4, '终稿', true).duplicate, true);
  assert.deepEqual(events.map(event => [event.type, event.text]), [['progress', '第二段'], ['answer', '终稿']]);
  store.destroy();
});

test('rejects foreign secret, unknown task, oversized text', async () => {
  const { store } = makeStore();
  connect(store);
  const id = store.enqueueTask({ messages: [{ text: 'q' }], meta: {} });
  await store.poll({ sessionSecret: SECRET }, 0);
  assert.deepEqual(store.update({ sessionSecret: 'wrong-secret-123456', id, text: 'x' }), { error: 'SESSION_EXPIRED' });
  assert.deepEqual(store.update({ sessionSecret: SECRET, id: 'nope', text: 'x' }), { error: 'UNKNOWN_TASK' });
  assert.deepEqual(
    store.update({ sessionSecret: SECRET, id, text: 'a'.repeat(200001), isDone: true }),
    { error: 'TEXT_TOO_LONG' },
  );
});

test('failTask marks the task failed and notifies with error', async () => {
  const { store } = makeStore();
  connect(store);
  const events = [];
  store.subscribe((event) => events.push(event));
  const id = store.enqueueTask({ messages: [{ text: 'q' }], meta: {} });
  await store.poll({ sessionSecret: SECRET }, 0);
  store.failTask(id, '未找到发送按钮');
  const answer = events.find((event) => event.type === 'answer');
  assert.equal(answer.error, '未找到发送按钮');
  assert.equal(answer.done, true);
});

test('disconnect clears session; reconnect works', async () => {
  const { store } = makeStore();
  connect(store);
  assert.deepEqual(store.disconnect({ sessionSecret: SECRET }), { status: 'disconnected' });
  assert.deepEqual(await store.poll({ sessionSecret: SECRET }, 0), { error: 'SESSION_EXPIRED' });
  connect(store);
  assert.equal(store.state().connected, true);
});

test('enqueue rejects empty messages and overflow queue', () => {
  const { store } = makeStore();
  connect(store);
  assert.throws(() => store.enqueueTask({ messages: [], meta: {} }), /不能为空/);
  for (let index = 0; index < 8; index += 1) store.enqueueTask({ messages: [{ text: 'q' }], meta: {} });
  assert.throws(() => store.enqueueTask({ messages: [{ text: 'q' }], meta: {} }), /过多/);
});

test('update accepts a failed flag and surfaces the error', async () => {
  const { store } = makeStore();
  connect(store);
  const events = [];
  store.subscribe((event) => events.push(event));
  const id = store.enqueueTask({ messages: [{ text: 'q' }], meta: {} });
  await store.poll({ sessionSecret: SECRET }, 0);
  assert.deepEqual(
    store.update({ sessionSecret: SECRET, id, text: '', isDone: true, failed: '无法填充输入框' }),
    { ok: true },
  );
  const answer = events.find((event) => event.type === 'answer');
  assert.equal(answer.error, '无法填充输入框');
  assert.equal(answer.done, true);
});

test('takeover releases old polls and hands a task to exactly the latest current poll', async () => {
  const { store } = makeStore();
  connect(store);
  const oldPoll = store.poll({ sessionSecret: SECRET });
  const newSecret = 'new-page-session-secret';
  connect(store, newSecret);
  const firstPoll = store.poll({ sessionSecret: newSecret });
  const secondPoll = store.poll({ sessionSecret: newSecret });
  const id = store.enqueueTask({ messages: [{ text: 'one task' }] });
  assert.deepEqual(await oldPoll, { error: 'SESSION_EXPIRED' });
  assert.deepEqual(await firstPoll, {});
  assert.equal((await secondPoll).task.id, id);
  store.disconnect({ sessionSecret: newSecret });
});

test('disconnect terminates claimed tasks so the sidebar can retry explicitly', async () => {
  const { store } = makeStore();
  connect(store);
  const events = [];
  store.subscribe(event => events.push(event));
  const id = store.enqueueTask({ messages: [{ text: 'question' }] });
  await store.poll({ sessionSecret: SECRET }, 0);
  store.disconnect({ sessionSecret: SECRET });
  assert.equal(events.find(event => event.type === 'answer' && event.id === id)?.done, true);
});

test('stale claims are failed and freed after the timeout', async () => {
  let clock = 0;
  const timers = [];
  const store = relay.createRelayStore({
    now: () => clock,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
  });
  connect(store);
  const events = [];
  store.subscribe((event) => events.push(event));
  const id = store.enqueueTask({ messages: [{ text: 'q' }], meta: {} });
  await store.poll({ sessionSecret: SECRET }, 0);
  clock += 91000; // beyond STALE_CLAIM_MS with no update heartbeat
  await store.poll({ sessionSecret: SECRET }, 0);
  const answer = events.find((event) => event.type === 'answer' && event.error);
  assert.ok(answer, 'stale task failed with an error');
  assert.match(answer.error, /长时间未回传/);
  // The slot is free: a new task flows through immediately.
  const id2 = store.enqueueTask({ messages: [{ text: 'q2' }], meta: {} });
  const polled = await store.poll({ sessionSecret: SECRET }, 0);
  assert.equal(polled.task.id, id2);
});

test('progress updates refresh the claim heartbeat and carry notices', async () => {
  let clock = 0;
  const store = relay.createRelayStore({
    now: () => clock,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
  });
  const timers = [];
  const events = [];
  connect(store);
  store.subscribe((event) => events.push(event));
  const id = store.enqueueTask({ messages: [{ text: 'q' }], meta: {} });
  await store.poll({ sessionSecret: SECRET }, 0);
  clock += 60000;
  store.update({ sessionSecret: SECRET, id, text: '部分', isDone: false, notice: '请到网页手动点击发送' });
  clock += 60000; // 120s since claim, but the heartbeat refreshed at 60s
  await store.poll({ sessionSecret: SECRET }, 0);
  const failed = events.find((event) => event.type === 'answer' && event.error);
  assert.equal(failed, undefined, 'heartbeat keeps the claim alive');
  const progress = events.find((event) => event.type === 'progress');
  assert.equal(progress.notice, '请到网页手动点击发送');
});

test('enqueueTask prunes completed tasks older than 30 minutes', async () => {
  const { store, tick } = makeStore();
  connect(store);
  const id = store.enqueueTask({ messages: [{ text: 'q1' }], meta: {} });
  await store.poll({ sessionSecret: SECRET }, 0);
  store.update({ sessionSecret: SECRET, id, text: 'done', isDone: true });
  assert.ok(store._tasks.has(id), 'completed task kept for late updates');
  tick(31 * 60 * 1000);
  store.enqueueTask({ messages: [{ text: 'q2' }], meta: {} });
  assert.equal(store._tasks.has(id), false, 'stale completed task pruned on enqueue');
});

test('enqueueTask preserves image messages and rejects oversized ones', () => {
  const { store } = makeStore();
  connect(store);
  const id = store.enqueueTask({
    messages: [
      { text: '请看这张截图' },
      { type: 'image', data: 'aGVsbG8=', mediaType: 'image/png' },
    ],
    meta: {},
  });
  const messages = store._tasks.get(id).messages;
  assert.equal(messages[0].type, 'text');
  assert.equal(messages[1].type, 'image');
  assert.equal(messages[1].data, 'aGVsbG8=');
  assert.equal(messages[1].mediaType, 'image/png');
  assert.throws(() => store.enqueueTask({
    messages: [{ type: 'image', data: 'x'.repeat(6_000_001), mediaType: 'image/png' }],
    meta: {},
  }), /截图缺失或超过大小限制/);
});

function timedStore() {
  let clock = 0;
  let serial = 0;
  const timers = new Map();
  const store = relay.createRelayStore({
    now: () => clock,
    setTimeout: (fn, delay) => { const id = ++serial; timers.set(id, { fn, at: clock + delay }); return id; },
    clearTimeout: id => timers.delete(id),
  });
  function advance(ms) {
    clock += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.at <= clock) { timers.delete(id); timer.fn(); }
    }
  }
  return { store, advance, timers };
}

test('keeping a Gemini partial closes ordered retries, heartbeats and DOM wakes while the next task is queued', async () => {
  const { store, advance } = timedStore();
  connect(store);
  const events = [];
  store.subscribe(event => events.push(event));
  const enqueue = text => store.enqueueTask({ messages: [{ text }], meta: { provider: 'gemini' } });
  const id = enqueue('first');
  const payload = { id, sessionSecret: SECRET };
  assert.equal(store.finishPartialTask(id), null);
  await store.poll(payload, 0);
  assert.equal(store.finishPartialTask(id), null);
  store.update({ ...payload, updateSequence: 1, text: '收到的正文' });
  for (let beat = 0; beat < 3; beat++) {
    advance(60000);
    assert.deepEqual(store.update({ ...payload, heartbeat: true }), { ok: true, complete: false });
  }
  const wake = store.domWake(payload);
  const kept = store.finishPartialTask(id);
  assert.equal(kept.keptPartial, true);
  assert.equal(kept.text, '收到的正文');
  assert.equal(events.at(-1), kept);
  const next = enqueue('next');
  advance(2000);
  assert.deepEqual(await wake, { ok: true, complete: true });
  assert.deepEqual(store.update({ ...payload, heartbeat: true }), { ok: true, complete: true });
  for (const late of [{ updateSequence: 1 }, { updateSequence: 2 }, { isDone: true }]) {
    assert.deepEqual(store.update({ ...payload, ...late, text: '迟到的旧内容' }), { error: 'TASK_CLOSED', complete: true });
  }
  assert.deepEqual(events.map(event => event.type), ['progress', 'answer']);
  assert.equal(store.finishPartialTask(id).text, kept.text);
  assert.equal((await store.poll({ sessionSecret: SECRET }, 0)).task.id, next);
  store.update({ sessionSecret: SECRET, id: next, isDone: true, text: '下一轮已完成' });
  assert.equal(events.at(-1).text, '下一轮已完成');
  store.destroy();
});

test('delayed full answer replaces a timed-out prefix for the same latest claimed task', async () => {
  const { store, advance } = timedStore();
  connect(store);
  const events = [];
  store.subscribe(e => events.push(e));
  const id = store.enqueueTask({ messages: [{ text: '解释无因果遮挡' }] });
  await store.poll({ sessionSecret: SECRET }, 0);
  store.update({ sessionSecret: SECRET, id, text: '**无因果遮挡' });
  advance(91000);
  assert.equal(store._tasks.get(id).complete, true);
  const heartbeat = store.update({ sessionSecret: SECRET, id, heartbeat: true });
  assert.equal(heartbeat.recoverable, true, 'timeout is not an acknowledgement of full delivery');
  const partial = '**无因果遮挡**\n' + '已抓取正文。'.repeat(200);
  store.update({ sessionSecret: SECRET, id, text: partial });
  assert.equal(store._tasks.get(id).text, partial, 'never silently discard the captured answer');
  assert.equal(store._tasks.get(id).complete, true, 'late progress must not lock the sidebar again');
  const full = partial + '\n最终结论。';
  store.update({ sessionSecret: SECRET, id, text: full, isDone: true });
  assert.equal(store._tasks.get(id).text, full);
  assert.equal(store._tasks.get(id).error, '');
  assert.equal(events.at(-1).type, 'answer');
  assert.equal(events.at(-1).error, '');
  assert.equal((await store.poll({ sessionSecret: SECRET }, 0)).task, undefined, 'never resend the prompt');
  store.destroy();
});

for (const stop of ['cancel', 'new-task', 'new-session', 'disconnect', 'expired', 'unclaimed']) {
  test(`late recovery cannot revive a ${stop} task`, async () => {
    const { store, advance } = timedStore();
    connect(store);
    const id = store.enqueueTask({ messages: [{ text: 'Q' }] });
    if (stop !== 'unclaimed') await store.poll({ sessionSecret: SECRET }, 0);
    advance(91000);
    let secret = SECRET;
    if (stop === 'cancel') store.cancelTask(id);
    if (stop === 'new-task') store.enqueueTask({ messages: [{ text: 'next' }] });
    if (stop === 'new-session') { secret += '-new'; connect(store, secret); }
    if (stop === 'disconnect') { store.disconnect({ sessionSecret: secret }); connect(store, secret); }
    if (stop === 'expired') advance(20 * 60000);
    const result = store.update({ sessionSecret: secret, id, text: 'must not revive', isDone: true });
    assert.equal(result.error, ['new-session', 'unclaimed'].includes(stop) ? 'UNKNOWN_TASK' : 'TASK_CLOSED');
    assert.equal(store._tasks.get(id).text, '');
    assert.notEqual(store.update({ sessionSecret: secret, id, heartbeat: true }).recoverable, true);
    store.destroy();
  });
}

for (const claimed of [false, true]) {
  test(`no browser activity: ${claimed ? 'claimed' : 'unclaimed'} task expires autonomously and frees queue`, async () => {
    const { store, advance, timers } = timedStore();
    connect(store);
    const events = [];
    store.subscribe(e => events.push(e));
    const id = store.enqueueTask({ messages: [{ text: 'Q' }] });
    if (claimed) await store.poll({ sessionSecret: SECRET }, 0);
    advance(91000);
    assert.ok(events.some(e => e.type === 'answer' && e.id === id && e.error));
    assert.deepEqual(await store.poll({ sessionSecret: SECRET }, 0), {});
    assert.equal(store._queue.length, 0);
    assert.equal(timers.size, 0, 'no watchdog left without active work');
    store.destroy();
  });
}

test('autonomous timeout respects progress heartbeats and destroys all timers', async () => {
  const { store, advance, timers } = timedStore();
  connect(store);
  const id = store.enqueueTask({ messages: [{ text: 'Q' }] });
  await store.poll({ sessionSecret: SECRET }, 0);
  advance(60000);
  store.update({ sessionSecret: SECRET, id, text: 'partial' });
  advance(60000);
  assert.equal(store._tasks.get(id).complete, false);
  advance(31000);
  assert.equal(store._tasks.get(id).complete, true);
  assert.equal(store._tasks.get(id).text, 'partial');
  assert.equal(timers.size, 0);
  store.enqueueTask({ messages: [{ text: 'next' }] });
  store.destroy();
  assert.equal(timers.size, 0);
});

test('transport heartbeat keeps slow uploads and reasoning alive without overwriting the partial answer', async () => {
  const { store, advance } = timedStore();
  connect(store);
  const events = [];
  store.subscribe(event => events.push(event));
  const id = store.enqueueTask({ messages: [{ text: 'Q' }] });
  await store.poll({ sessionSecret: SECRET }, 0);
  store.update({ sessionSecret: SECRET, id, text: '已收到的回答', notice: '正在处理图片' });
  const before = events.length;
  advance(60000);
  store.update({ sessionSecret: SECRET, id, heartbeat: true });
  assert.equal(store._tasks.get(id).text, '已收到的回答');
  assert.equal(events.length, before, 'a heartbeat is not a new/empty answer');
  advance(60000);
  assert.equal(store._tasks.get(id).complete, false);
  store.destroy();
});

test('cancelled navigation tasks cannot later be delivered to the browser', async () => {
  const { store, timers } = timedStore();
  connect(store);
  const id = store.enqueueTask({ messages: [{ text: 'old paper' }] });
  store.cancelTask(id);
  store.cancelTask(id);
  assert.equal(timers.size, 0);
  assert.equal(store._queue.length, 0);
  assert.deepEqual(await store.poll({ sessionSecret: SECRET }, 0), {});
});

test('selected provider must match the connected page, including late connections', async () => {
  const { store } = makeStore();
  connect(store); // Gemini
  assert.throws(() => store.enqueueTask({ messages: [{ text: 'Q' }], meta: { provider: 'chatgpt' } }), /ChatGPT|chatgpt/);
  store.disconnect({ sessionSecret: SECRET });
  const id = store.enqueueTask({ messages: [{ text: 'Q' }], meta: { provider: 'chatgpt' } });
  connect(store);
  assert.deepEqual(await store.poll({ sessionSecret: SECRET }, 0), {});
  assert.match(store._tasks.get(id).error, /打开网页/);
  store.connect({ sessionSecret: SECRET, ai: 'AIStudio' });
  const studio = store.enqueueTask({ messages: [{ text: 'Q' }], meta: { provider: 'aistudio' } });
  assert.equal((await store.poll({ sessionSecret: SECRET }, 0)).task.id, studio);
});

test('PDFs require a capable web client even when queued before connecting', async () => {
  const { store } = makeStore();
  const messages = [{ type: 'file', mediaType: 'application/pdf', name: '论文.pdf', data: 'JVBERg==' }];
  const id = store.enqueueTask({ messages, meta: { provider: 'gemini' } });
  const events = [];
  store.subscribe(event => events.push(event));
  connect(store);
  assert.deepEqual(await store.poll({ sessionSecret: SECRET }, 0), {});
  assert.match(events.find(event => event.id === id).error, /更新.*脚本/);
  assert.deepEqual(store._tasks.get(id).messages, []);
  assert.throws(() => store.enqueueTask({ messages }), /更新.*脚本/);
  const textID = store.enqueueTask({ messages: [{ text: '普通追问' }] });
  assert.equal((await store.poll({ sessionSecret: SECRET }, 0)).task.id, textID);
});

test('queued or immediately claimed paper retains exact name and bytes only in its delivery payload', async () => {
  const { store } = makeStore();
  store.connect({ sessionSecret: SECRET, ai: 'Gemini', capabilities: ['pdf-upload'] });
  const file = { type: 'file', mediaType: 'application/pdf', name: '论文 (1).pdf', data: 'JVBERg==' };
  for (const waiting of [true, false]) {
    const pendingPoll = waiting && store.poll({ sessionSecret: SECRET });
    const id = store.enqueueTask({ messages: [{ type: 'text', text: '看附件' }, file] });
    const result = await (pendingPoll || store.poll({ sessionSecret: SECRET }, 0));
    assert.deepEqual(result.task.messages[1], file);
    assert.deepEqual(store._tasks.get(id).messages, []);
    store.update({ sessionSecret: SECRET, id, isDone: true });
  }
  for (const override of [{ mediaType: 'text/html' }, { name: 'C:/local/paper.pdf' }, { data: '' }]) {
    assert.throws(() => store.enqueueTask({ messages: [{ ...file, ...override }] }), /PDF/);
  }
  const oversized = 'A'.repeat(4 * Math.ceil((relay.MAX_PDF_BYTES + 1) / 3));
  assert.throws(() => store.enqueueTask({ messages: [{ ...file, data: oversized }] }), /32 MiB/);
});
