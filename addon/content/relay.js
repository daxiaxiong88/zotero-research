/* In-plugin relay store: browser pages poll this store through the local
 * Zotero endpoint. No secrets, no PDF text at rest beyond the active task. */
(function (root) {
  'use strict';

  const TOKEN_PATTERN = /[a-z0-9]+|[㐀-䶿一-鿿]/gi;
  const MAX_TEXT_LENGTH = 200000;
  const MAX_QUEUE = 8;
  const MAX_PDF_BYTES = 32 * 1024 * 1024;
  const PDF_SCRIPT_UPDATE = '当前网页脚本不支持上传 PDF。请更新篡改猴中的网页连接脚本并刷新网页，再发送本题。';
  // A claimed task whose page stops sending updates (crash, refresh, silent
  // failure) must not wedge the sidebar's pending state forever.
  const STALE_CLAIM_MS = 90000;
  const LATE_RECOVERY_MS = 20 * 60 * 1000;
  const PAIRING_WINDOW_MS = 120000;

  // Store only allowlisted HTTPS conversation paths, never tokens or query strings.
  // The bootstrap scope on older hosts doesn't necessarily expose window.URL.
  const routes = {
    gemini: ['gemini.google.com', /^\/(?:u\/\d+\/)?app\/[\w-]+$/, /^\/(?:(?:u\/\d+\/)?app)?$/],
    chatgpt: ['chatgpt.com', /^\/(?:g\/[\w-]+\/)?c\/[\w-]+$/, /^\/$/],
    deepseek: ['chat.deepseek.com', /^\/a\/chat\/s\/[\w-]+$/, /^\/$/],
    claude: ['claude.ai', /^\/chat\/[\w-]+$/, /^\/(?:new)?$/],
    kimi: ['www.kimi.com', /^\/chat\/[\w-]+$/, /^\/$/],
    aistudio: ['aistudio.google.com', /^\/(?:app\/)?(?:u\/\d+\/)?prompts\/[\w-]+$/, /^\/(?:app\/)?(?:u\/\d+\/)?prompts\/new_chat$/],
  };
  function conversationRoute(provider, url) {
    provider = String(provider || '').toLowerCase();
    const spec = routes[provider];
    const match = /^https:\/\/([a-z0-9.-]+)(\/[^?#]*)?(?:[?#].*)?$/.exec(String(url || ''));
    if (!Array.isArray(spec) || !match || (match[1] !== spec[0]
      && !(provider === 'kimi' && match[1] === 'kimi.moonshot.cn'))) return null;
    const path = (match[2] || '/').replace(/\/+$/, '') || '/';
    const fresh = spec[2].test(path);
    if (!fresh && !spec[1].test(path)) return null;
    return { fresh, url: 'https://' + match[1] + path };
  }

  function tokenize(text) {
    const tokens = [];
    const pattern = new RegExp(TOKEN_PATTERN.source, 'gi');
    let match;
    const source = String(text || '');
    while ((match = pattern.exec(source)) !== null) tokens.push(match[0].toLowerCase());
    return tokens;
  }

  function splitText(text, maxChunk, overlap) {
    const normalized = String(text || '').replace(/[ \t]+/g, ' ').trim();
    if (!normalized) return [];
    const chunks = [];
    let start = 0;
    while (start < normalized.length) {
      const hardEnd = Math.min(start + maxChunk, normalized.length);
      let end = hardEnd;
      if (hardEnd < normalized.length) {
        const boundary = Math.max(
          normalized.lastIndexOf('\n', hardEnd),
          normalized.lastIndexOf('. ', hardEnd),
          normalized.lastIndexOf('。', hardEnd),
        );
        if (boundary > start + Math.floor(maxChunk / 2)) end = boundary + 1;
      }
      const chunk = normalized.slice(start, end).trim();
      if (chunk) chunks.push(chunk);
      if (end >= normalized.length) break;
      start = Math.max(end - overlap, start + 1);
    }
    return chunks;
  }

  /** Deterministic BM25 over page-addressable text; mirrors the retired Python retriever. */
  function rankEvidence(pages, query, topK) {
    const queryTokens = tokenize(query);
    if (!queryTokens.length || !Array.isArray(pages) || !pages.length) return [];
    const chunks = [];
    for (const page of pages) {
      const parts = splitText(page.text, 1200, 160);
      parts.forEach((text, partIndex) => {
        const tokens = tokenize(text);
        if (tokens.length) chunks.push({ page: page.number, index: partIndex + 1, text, tokens });
      });
    }
    if (!chunks.length) return [];
    const docFreq = new Map();
    for (const chunk of chunks) {
      for (const token of new Set(chunk.tokens)) docFreq.set(token, (docFreq.get(token) || 0) + 1);
    }
    const avgLength = chunks.reduce((sum, chunk) => sum + chunk.tokens.length, 0) / chunks.length;
    const queryFreq = new Map();
    for (const token of queryTokens) queryFreq.set(token, (queryFreq.get(token) || 0) + 1);
    const ranked = [];
    for (const chunk of chunks) {
      const freq = new Map();
      for (const token of chunk.tokens) freq.set(token, (freq.get(token) || 0) + 1);
      let score = 0;
      for (const [token, queryCount] of queryFreq) {
        const tf = freq.get(token) || 0;
        if (!tf) continue;
        const df = docFreq.get(token) || 0;
        const idf = Math.log(1 + (chunks.length - df + 0.5) / (df + 0.5));
        const norm = tf + 1.5 * (0.25 + 0.75 * chunk.tokens.length / Math.max(avgLength, 1));
        score += idf * tf * 2.5 / norm * queryCount;
      }
      if (query.trim() && chunk.text.toLowerCase().includes(query.trim().toLowerCase())) score += 1.5;
      if (score > 0) ranked.push({ score, chunk });
    }
    ranked.sort((a, b) => b.score - a.score || a.chunk.page - b.chunk.page || a.chunk.index - b.chunk.index);
    return ranked.slice(0, topK).map(({ score, chunk }) => ({
      evidence_id: `p${chunk.page}:c${chunk.index}`,
      page: chunk.page,
      chunk_index: chunk.index,
      text: chunk.text,
      score: Number(score.toFixed(6)),
    }));
  }

  /** Query-independent material for overviews; never label excerpts as full text. */
  function overviewMaterial(pages, maxChars = 60000) {
    const limit = Math.min(60000, Math.max(1, Math.floor(Number(maxChars) || 60000)));
    const readable = (pages || []).filter(page => String(page.text || '').trim());
    const total = readable.reduce((sum, page) => sum + String(page.text).length, 0);
    const complete = readable.length > 0 && total <= limit;
    const count = complete ? readable.length : Math.min(16, readable.length, limit);
    const spans = [];
    for (let index = 0; index < count; index += 1) {
      const at = complete || count === 1 ? index : Math.round(index * (readable.length - 1) / (count - 1));
      const page = readable[at];
      const source = String(page.text);
      const budget = complete ? source.length : Math.floor(limit / count);
      const clipped = source.length > budget;
      const parts = clipped
        ? [source.slice(0, Math.ceil(budget / 2)), source.slice(source.length - Math.floor(budget / 2))]
        : [source];
      parts.filter(Boolean).forEach((part, partIndex) => spans.push({
        evidence_id: `p${page.number}:overview${partIndex + 1}`,
        page: page.number, chunk_index: partIndex + 1, text: part,
        score: 0, truncated: clipped,
      }));
    }
    return { kind: complete ? 'full-text' : 'overview-excerpts', spans };
  }

  function createRelayStore(options) {
    const schedule = options && options.setTimeout ? options.setTimeout : setTimeout.bind(globalThis);
    const cancel = options && options.clearTimeout ? options.clearTimeout : clearTimeout.bind(globalThis);
    const now = (options && options.now) || (() => Date.now());

    let session = null;
    let connectionId = 0;
    let sequence = 0;
    const tasks = new Map(); // id -> task record
    const queue = []; // task ids awaiting claim
    const pollWaiters = []; // {resolve, timer}
    const listeners = new Set();
    let watchdog = null;
    let destroyed = false;
    const pairing = options?.pairing;
    let pendingPairing = null;
    const rejectedPairings = new Map();
    let ignoreSavedPairings = false;

    // Only the local panel can confirm a challenge. The public comparison
    // code is unrelated to the credential retained by the userscript.
    function trustedBrowsers() {
      if (ignoreSavedPairings) return [];
      try {
        const list = JSON.parse(pairing.read() || '[]');
        return Array.isArray(list) ? list.filter(value => typeof value === 'string').slice(-8) : [];
      } catch (_) { return []; }
    }

    function saveTrustedBrowsers(digests) {
      const value = JSON.stringify(digests.slice(-8));
      try {
        // An unreadable preference must not count as a verified empty list.
        if (pairing.write(value) === false || pairing.read() !== value) return false;
        ignoreSavedPairings = false;
        return true;
      } catch (_) { return false; }
    }

    function clearPairing() {
      if (!pendingPairing) return;
      cancel(pendingPairing.timer);
      pendingPairing = null;
      notify({ type: 'pairing' });
    }

    function pairingCheck(token) {
      if (!pairing) return null;
      if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) {
        return { error: '请更新篡改猴中的网页 AI 中继脚本并刷新网页，首次连接需要配对。' };
      }
      const digest = pairing.hash(token);
      if (rejectedPairings.get(digest) > now()) return { error: 'PAIRING_REJECTED' };
      if (trustedBrowsers().includes(digest)) return null;
      if (pendingPairing && pendingPairing.expiresAt <= now()) clearPairing();
      if (!pendingPairing) {
        pendingPairing = { digest, code: pairing.code(), expiresAt: now() + PAIRING_WINDOW_MS,
          timer: schedule(clearPairing, PAIRING_WINDOW_MS) };
        notify({ type: 'pairing' });
      }
      if (pendingPairing.digest !== digest) return { error: 'PAIRING_BUSY' };
      return { error: 'PAIRING_REQUIRED', code: pendingPairing.code };
    }

    function matchesPairing(code) {
      return !destroyed && pendingPairing && pendingPairing.code === code && pendingPairing.expiresAt > now();
    }

    function approvePairing(code) {
      if (!matchesPairing(code) || !saveTrustedBrowsers([...trustedBrowsers(), pendingPairing.digest])) return false;
      clearPairing();
      return true;
    }

    function rejectPairing(code) {
      if (!matchesPairing(code)) return false;
      // Only a local refusal enters this short-lived list. A retry must not
      // take the slot back before another browser gets to display its code.
      const time = now();
      for (const [digest, until] of rejectedPairings) {
        if (until <= time) rejectedPairings.delete(digest);
      }
      rejectedPairings.set(pendingPairing.digest, time + PAIRING_WINDOW_MS);
      clearPairing();
      return true;
    }

    function forgetPairings() {
      if (!pairing || destroyed) return false;
      // Revoke locally even if the profile is read-only. A subsequent approval
      // must not copy the old list back into the preference.
      ignoreSavedPairings = true;
      const saved = saveTrustedBrowsers([]);
      clearPairing();
      if (session) disconnect({ sessionSecret: session.secret });
      for (const id of [...queue]) cancelTask(id);
      return saved;
    }

    function armWatchdog() {
      if (watchdog !== null) cancel(watchdog);
      watchdog = null;
      let deadline = Infinity;
      for (const task of tasks.values()) {
        if (!task.complete) deadline = Math.min(deadline,
          (task.claimedAt === null ? task.queuedAt : task.claimedAt) + STALE_CLAIM_MS);
      }
      if (!Number.isFinite(deadline)) return;
      watchdog = schedule(() => {
        watchdog = null;
        reclaimStaleClaims();
        armWatchdog();
      }, Math.max(1, deadline - now()));
    }

    function removeQueued(id) {
      const index = queue.indexOf(id);
      if (index >= 0) queue.splice(index, 1);
    }

    function notify(event) {
      for (const listener of Array.from(listeners)) {
        try { listener(event); } catch (_) { /* a broken panel must not kill the relay */ }
      }
    }

    function releaseWaiters(result) {
      for (const waiter of pollWaiters.splice(0)) {
        cancel(waiter.timer);
        waiter.resolve(result);
      }
    }

    function sessionError(secret) {
      if (!session || session.secret !== secret) return { error: 'SESSION_EXPIRED' };
      return null;
    }

    function state() {
      const snapshot = session
        ? { connected: true, ai: session.ai, url: session.url, connectedAt: session.connectedAt, connectionId, queue: queue.length }
        : { connected: false, queue: queue.length };
      if (pendingPairing && pendingPairing.expiresAt > now()) snapshot.pairingCode = pendingPairing.code;
      return snapshot;
    }

    function checkConversation(meta) {
      const target = meta?.conversation;
      if (!target || !session) return '';
      if (String(meta.provider || '').toLowerCase() !== session.ai.toLowerCase().replace(/[^a-z]/g, '')) {
        return '当前连接的是 ' + session.ai + '，请打开所选平台的网页，或切换侧栏中的平台。';
      }
      if (!session.supportsBinding) return '请更新篡改猴中继脚本并刷新 AI 网页，以便核对本文会话。';
      const route = conversationRoute(meta.provider, session.url);
      if (!route) return '当前网页不在可识别的对话页，请先打开一个对话。';
      if (target.follow) {
        // A remembered URL is a shortcut. The live page can be newer than
        // the open long poll. Bind this turn at claim, not to the last turn.
        const moved = target.observedUrl !== route.url;
        const selectedBeforeSend = session.routeSince > 0 && session.routeSince <= target.startedAt;
        if (target.connectionId !== connectionId || (moved && (target.useCurrent || !selectedBeforeSend))) {
          return '发送期间网页已切换对话或无法确认切换时间，本轮未投递。请确认当前对话后重试。';
        }
        if (session.owner && target.owner !== session.owner && !target.useCurrent) {
          return '当前对话刚用于另一篇文献。可以选择「用当前对话」或「切到本文」。';
        }
      } else if ((target.url ? target.url !== route.url : !route.fresh)
        || (session.owner && target.owner !== session.owner) || (target.launch && target.launch !== session.launch)) {
        // An explicit open/new conversation is still waiting for its tab.
        return '当前网页与要打开的会话不匹配，请等待连接或点击「切到本文」。';
      }
      return '';
    }

    function changeRoute(url, owner, routeSince) {
      if (url === session.url && session.owner === owner) return;
      if (url !== session.url) session.routeSince = Number.isSafeInteger(routeSince) ? routeSince : 0;
      session.url = url;
      session.owner = owner;
      notify({ type: 'session', connected: true, ai: session.ai, url });
    }

    function boundedUrl(value) {
      const url = String(value || '').split(/[?#]/, 1)[0];
      return url.length <= 500 ? url : '';
    }

    function sessionUrl(ai, value) {
      const url = boundedUrl(value);
      return conversationRoute(ai.toLowerCase().replace(/[^a-z]/g, ''), url)?.url || url;
    }

    function connect(payload) {
      if (destroyed) return { error: 'SESSION_EXPIRED' };
      const secret = payload?.sessionSecret;
      if (typeof secret !== 'string' || secret.length < 8 || secret.length > 128) return { error: 'INVALID_SESSION' };
      const pairingError = pairingCheck(payload.pairingToken);
      if (pairingError) return pairingError;
      const switching = !!session && session.secret !== secret;
      const ai = String(payload.ai || 'web-ai').slice(0, 100);
      const url = sessionUrl(ai, payload.url);
      releaseWaiters(switching ? { error: 'SESSION_EXPIRED' } : {});
      // A fresh connect supersedes an old page; the old page sees SESSION_EXPIRED.
      if (session?.secret !== secret) connectionId += 1;
      session = {
        secret,
        routeSince: Number.isSafeInteger(payload.routeSince) ? payload.routeSince : 0,
        supportsBinding: Array.isArray(payload.capabilities) && payload.capabilities.includes('paper-session-v1'),
        launch: String(payload.launch || '').slice(0, 80),
        owner: session?.secret === secret && session.url === url ? session.owner : '',
        supportsPDF: Array.isArray(payload.capabilities) && payload.capabilities.includes('pdf-upload'),
        ai, url,
        connectedAt: now(),
      };
      if (switching) failClaimedTasks('已切换网页，请在当前网页重新发送问题。');
      notify({ type: 'session', connected: true, ai: session.ai, url: session.url });
      return { status: 'connected', capabilities: ['task-heartbeat', 'dom-wake', 'ordered-updates', 'paper-session-v1'] };
    }

    function disconnect(payload) {
      const error = sessionError(String((payload && payload.sessionSecret) || ''));
      if (error) return error;
      session = null;
      releaseWaiters({ error: 'SESSION_EXPIRED' });
      failClaimedTasks('网页连接已断开，请重新连接后重试。');
      notify({ type: 'session', connected: false });
      return { status: 'disconnected' };
    }

    function nextQueuedTask() {
      while (queue.length) {
        const id = queue.shift();
        const task = tasks.get(id);
        if (task && !task.complete) {
          const mismatch = deliveryError(task.meta, task.messages);
          if (mismatch) failTask(id, mismatch);
          else return task;
        }
      }
      return null;
    }

    function deliveryError(meta, messages) {
      if (session && !session.supportsPDF && messages.some(message => message?.type === 'file')) {
        return PDF_SCRIPT_UPDATE;
      }
      const provider = String(meta?.provider || '').toLowerCase();
      if (!session || !provider) return '';
      const active = session.ai.toLowerCase().replace(/[^a-z]/g, '');
      return provider === active ? checkConversation(meta)
        : '当前连接的是 ' + session.ai + '，所选提供方为 ' + provider + '。请点击“打开网页”连接所选站点，或切换提供方后重试。';
    }

    function reclaimStaleClaims() {
      for (const task of tasks.values()) {
        if (task.complete) continue;
        if (now() - (task.claimedAt === null ? task.queuedAt : task.claimedAt) < STALE_CLAIM_MS) continue;
        failTask(task.id, task.claimedAt === null
          ? '网页长时间未领取消息，请连接网页后在侧栏重新发送。'
          : '网页长时间未回传回答，已保留收到的内容；网页恢复响应后可补回，也可重新发送。', 'timeout');
      }
    }

    // A long poll can be minutes older than the visible SPA route. Offer just
    // the ID and require a fresh round trip before releasing any user data.
    function offer(task) {
      if (!task.meta.conversation) return claim(task);
      queue.unshift(task.id);
      return { offer: task.id };
    }

    function claim(task) {
      task.claimedAt = now();
      task.claimedSession = session.secret;
      const messages = task.messages;
      task.messages = [];
      if (task.meta.conversation) {
        const route = conversationRoute(task.meta.provider, session.url);
        task.route = route;
        changeRoute(route.url, task.meta.conversation.owner);
        return { task: { id: task.id, messages, route: route.url, fresh: route.fresh } };
      }
      return { task: { id: task.id, messages } };
    }

    function poll(payload, waitMs) {
      const error = sessionError(String((payload && payload.sessionSecret) || ''));
      if (error) return Promise.resolve(error);
      // One page/session has one current poll. A retry supersedes any request
      // whose browser callback was lost, rather than leaving it first in line.
      releaseWaiters({});
      reclaimStaleClaims();
      const url = sessionUrl(session.ai, payload.url);
      if (session.supportsBinding && payload.url && url !== session.url) {
        changeRoute(url, '', payload.routeSince);
      }
      if (payload.claimId) {
        if (!payload.url || queue[0] !== payload.claimId) return Promise.resolve({});
        const pending = tasks.get(payload.claimId);
        if (!pending || !pending.meta.conversation || pending.complete) return Promise.resolve({});
        const mismatch = deliveryError(pending.meta, pending.messages);
        if (mismatch) {
          failTask(pending.id, mismatch);
          return Promise.resolve({});
        }
        queue.shift();
        const result = claim(pending);
        armWatchdog();
        return Promise.resolve(result);
      }
      const task = nextQueuedTask();
      if (task) {
        const result = offer(task);
        armWatchdog();
        return Promise.resolve(result);
      }
      if (waitMs === 0) return Promise.resolve({});
      return new Promise((resolve) => {
        const timer = schedule(() => {
          const index = pollWaiters.findIndex((entry) => entry.resolve === resolve);
          if (index >= 0) pollWaiters.splice(index, 1);
          resolve({});
        }, waitMs === undefined ? 30000 : waitMs);
        pollWaiters.push({ resolve, timer });
      });
    }

    function canRecover(task) {
      return task.completionReason === 'timeout' && task.claimedAt !== null
        && task.claimedSession === session?.secret && task.sequence === sequence
        && now() - task.completedAt < LATE_RECOVERY_MS;
    }

    function update(payload) {
      const error = sessionError(String((payload && payload.sessionSecret) || ''));
      if (error) return error;
      const task = tasks.get(String((payload && payload.id) || ''));
      if (!task) return { error: 'UNKNOWN_TASK' };
      if (task.claimedSession !== session.secret) return { error: 'UNKNOWN_TASK' };
      if (payload.heartbeat === true) {
        if (!task.complete && task.claimedAt !== null) {
          task.claimedAt = now();
          armWatchdog();
        }
        return { ok: true, complete: task.complete, ...(canRecover(task) ? { recoverable: true } : {}) };
      }
      // Even a retry of the last acknowledged sequence should release the old browser task.
      if (task.completionReason === 'kept-partial') return { error: 'TASK_CLOSED', complete: true };
      const text = String((payload && payload.text) || '');
      if (text.length > MAX_TEXT_LENGTH) return { error: 'TEXT_TOO_LONG' };
      const sequenceNumber = payload.updateSequence;
      // Status notices are unsequenced and may arrive after the acknowledged answer snapshot.
      const noticeAfterProgress = payload.notice && !payload.isDone && sequenceNumber === undefined && task.lastUpdateSequence && task.text;
      const snapshot = noticeAfterProgress ? task.text : text;
      if (sequenceNumber !== undefined) {
        if (!Number.isSafeInteger(sequenceNumber) || sequenceNumber < 1) return { error: 'INVALID_SEQUENCE' };
        if (sequenceNumber <= (task.lastUpdateSequence || 0)) return { ok: true, duplicate: true };
      }
      if (task.route && (!task.complete || canRecover(task)) && !payload.failed && payload.url) {
        const next = conversationRoute(task.meta.provider, boundedUrl(payload.url));
        if (!next || (task.route.url !== next.url && !(task.route.fresh && !next.fresh && payload.sent))) {
          failTask(task.id, '网页已切换对话，已停止接收。请切回本文后重试。');
          return { error: 'TASK_CLOSED', complete: true };
        }
        if (!next.fresh) {
          task.route = next;
          task.meta.answerUrl = next.url;
          changeRoute(next.url, task.meta.conversation.owner);
        }
      }
      if (task.complete) {
        if (task.completionReason === 'delivered' && payload.isDone && task.text === text
          && task.error === String(payload.failed || '').slice(0, 300)) return { ok: true };
        if (!canRecover(task)) return { error: 'TASK_CLOSED', complete: true };
        if (sequenceNumber !== undefined) task.lastUpdateSequence = sequenceNumber;
        task.text = snapshot;
        if (payload.isDone) {
          task.done = true;
          closeTask(task, 'delivered', String(payload.failed || '').slice(0, 300));
        } else {
          // Partial recovery replaces the bubble but retains its incomplete notice.
          notify(terminalAnswer(task));
        }
        return { ok: true, recovered: true };
      }
      if (sequenceNumber !== undefined) task.lastUpdateSequence = sequenceNumber;
      task.text = snapshot;
      if (task.claimedAt !== null) task.claimedAt = now();
      task.notice = String((payload && payload.notice) || '').slice(0, 300);
      task.done = Boolean(payload && payload.isDone);
      if (task.done) {
        closeTask(task, 'delivered', String(payload.failed || '').slice(0, 300));
      } else {
        notify({
          type: 'progress', id: task.id, text: task.text,
          notice: task.notice, meta: task.meta,
        });
        armWatchdog();
      }
      return { ok: true };
    }

    // The browser's extension request receives a callback even when hidden
    // page timers are throttled. Share one bounded wait per claimed task.
    async function domWake(payload) {
      const error = sessionError(payload.sessionSecret);
      if (error) return error;
      const task = tasks.get(payload.id);
      if (!task || task.claimedSession !== payload.sessionSecret) return { error: 'UNKNOWN_TASK' };
      if (task.complete && !canRecover(task)) return { ok: true, complete: true };
      if (!task.domWakeWait) {
        task.domWakeWait = new Promise(resolve => {
          const timer = schedule(resolve, 2000);
          task.stopWake = () => { cancel(timer); resolve(); };
        }).finally(() => { task.domWakeWait = null; task.stopWake = null; });
      }
      await task.domWakeWait;
      return update({ id: task.id, sessionSecret: payload.sessionSecret, heartbeat: true });
    }

    function enqueueTask({ messages, meta }) {
      if (destroyed) throw new Error('中继已关闭，请重新连接。');
      if (!Array.isArray(messages) || !messages.length) throw new Error('任务内容不能为空。');
      const mismatch = deliveryError(meta, messages);
      if (mismatch) throw new Error(mismatch);
      reclaimStaleClaims();
      if (Array.from(tasks.values()).filter(task => !task.complete).length >= MAX_QUEUE) {
        throw new Error('待处理任务过多，请等待当前任务完成。');
      }
      // Completed records are delivered already; drop the stale ones so a long
      // Zotero session does not accumulate every answer it ever produced.
      prune();
      sequence += 1;
      const id = 'task-' + String(sequence) + '-' + Math.random().toString(36).slice(2, 10);
      const task = {
        id, sequence, claimedSession: null, completionReason: '',
        messages: messages.map((message) => {
          if (message?.type === 'file') {
            const { mediaType, data, name } = message;
            if (mediaType !== 'application/pdf' || typeof name !== 'string' || !name.trim()
              || name.length > 255 || /[\\/\x00-\x1f]/.test(name)) {
              throw new Error('论文附件缺少有效的 PDF 文件名或类型。');
            }
            if (typeof data !== 'string' || !data.length || data.length % 4 !== 0) {
              throw new Error('PDF 数据不完整，请重新读取附件。');
            }
            const padding = data.endsWith('==') ? 2 : Number(data.endsWith('='));
            if (data.length / 4 * 3 - padding > MAX_PDF_BYTES) {
              throw new Error('PDF 为空或超过 32 MiB 的网页传输上限。');
            }
            return { type: 'file', mediaType, name, data };
          }
          if (message && message.type === 'image') {
            const data = String(message.data || '');
            if (!data || data.length > 6_000_000) {
              throw new Error('截图缺失或超过大小限制，请重新粘贴。');
            }
            return {
              type: 'image',
              data,
              mediaType: String(message.mediaType || 'image/png'),
            };
          }
          const text = String(message.text || '');
          if (text.length > MAX_TEXT_LENGTH) {
            throw new Error('任务文本超过大小限制，请拆分后发送。');
          }
          return { type: 'text', text };
        }),
        meta: meta || {},
        text: '', notice: '', done: false, complete: false, error: '', queuedAt: now(), claimedAt: null, completedAt: 0,
      };
      tasks.set(id, task);
      queue.push(id);
      if (pollWaiters.length) {
        // A page is already waiting inside poll(); hand the task over now.
        const waiting = nextQueuedTask();
        if (waiting) {
          const waiter = pollWaiters.shift();
          cancel(waiter.timer);
          waiter.resolve(offer(waiting));
        }
      }
      armWatchdog();
      return id;
    }

    function terminalAnswer(task) {
      return { type: 'answer', id: task.id, text: task.text, done: true, error: task.error, meta: task.meta,
        ...(task.completionReason === 'kept-partial' ? { keptPartial: true } : {}) };
    }

    function completedAnswer(id) {
      const task = tasks.get(id);
      return task?.complete ? terminalAnswer(task) : null;
    }

    function closeTask(task, reason, error) {
      task.stopWake?.();
      task.complete = true;
      task.completionReason = reason;
      task.messages = [];
      removeQueued(task.id);
      task.completedAt = now();
      task.error = error;
      const answer = terminalAnswer(task);
      notify(answer);
      armWatchdog();
      return answer;
    }

    function finishPartialTask(id) {
      const task = tasks.get(id);
      if (!task) return { error: 'UNKNOWN_TASK' };
      // A final update may already have reached the relay while the panel still shows progress.
      if (task.complete && !canRecover(task)) return terminalAnswer(task);
      if (task.meta.provider !== 'gemini' || task.claimedAt === null || !task.text.trim()) return null;
      return closeTask(task, 'kept-partial', '');
    }

    function failTask(id, message, reason = 'failed') {
      const task = tasks.get(id);
      if (!task) return;
      if (task.complete) {
        task.stopWake?.();
        if (task.completionReason === 'timeout' && reason !== 'timeout') task.completionReason = reason;
        return;
      }
      closeTask(task, reason, String(message || '网页 AI 页面未能完成本次请求。').slice(0, 300));
    }

    function cancelTask(id) {
      failTask(id, '已取消本机等待；尚未领取的消息不会再发送，网页已发出的回答可能仍在生成。');
    }

    function failClaimedTasks(message) {
      for (const task of tasks.values()) {
        if (task.claimedAt !== null) failTask(task.id, message);
      }
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      clearPairing();
      rejectedPairings.clear();
      session = null;
      releaseWaiters({ error: 'SESSION_EXPIRED' });
      for (const task of tasks.values()) {
        failTask(task.id, '中继已关闭，请重新连接。');
      }
      queue.length = 0;
      tasks.clear();
      listeners.clear();
      if (watchdog !== null) cancel(watchdog);
      watchdog = null;
    }

    function subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }

    function prune() {
      const cutoff = now() - 30 * 60 * 1000;
      for (const [id, task] of tasks) {
        if (task.complete && Number.isFinite(task.completedAt) && task.completedAt < cutoff) tasks.delete(id);
      }
    }

    return {
      connect, disconnect, poll, update, domWake, approvePairing, rejectPairing, forgetPairings,
      enqueueTask, failTask, cancelTask, completedAnswer, finishPartialTask, subscribe, state, checkConversation, prune, destroy,
      _tasks: tasks, _queue: queue, _pollWaiters: pollWaiters,
    };
  }

  const api = { MAX_PDF_BYTES, createRelayStore, conversationRoute, rankEvidence, overviewMaterial, tokenize, splitText };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ZoteroResearchRelay = api;
})(globalThis);
