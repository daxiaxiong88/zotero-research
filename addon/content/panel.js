(function attachResearchPanel(global) {
  'use strict';

  var XHTML_NS = 'http://www.w3.org/1999/xhtml';
  var PROVIDERS = {
    gemini: { label: 'Gemini', url: 'https://gemini.google.com/app' },
    deepseek: { label: 'DeepSeek', url: 'https://chat.deepseek.com/' },
    aistudio: { label: 'AI Studio', url: 'https://aistudio.google.com/app/prompts/new_chat' },
    chatgpt: { label: 'ChatGPT', url: 'https://chatgpt.com/' },
    kimi: { label: 'Kimi', url: 'https://www.kimi.com/' },
    claude: { label: 'Claude', url: 'https://claude.ai/new' },
    api: { label: 'API 直连', url: '' },
  };
  var QUICK_ACTIONS = [
    ['summary-page', '总结本页', '请总结当前 PDF 页面中的核心内容，并列出关键数据。'],
    ['translate-page', '翻译本页', '请按原文顺序逐段完整翻译当前 PDF 页面，保留术语、数字、单位和公式。'],
    ['partial-summary', '部分总结', '请总结我在 PDF 中选中的这段文字，并说明它与论文主题的关系。'],
    ['full-summary', '全文总结', '请给出这篇论文的结构化全文概览：问题、方法、结果、结论和局限。'],
    ['fill-note', '填充笔记', '请把当前论文要点整理成可直接粘贴到 Zotero 笔记中的 Markdown。'],
    ['upload-material', '上传材料', '勾选本次附上当前 PDF，输入问题后发送。'],
    ['distill', '知识沉淀', ''],
    ['deep-parse', '深度解析', ''],
  ];

  // Commands that mean "the page I am reading right now": they resolve the
  // reader's current page and scope the evidence to it when possible.
  var PAGE_SCOPED_COMMANDS = { 'summary-page': true, 'translate-page': true };
  // Only explicit reading commands need a shared task guide. Ordinary chat
  // carries the user's question, not a repeated role/style instruction sheet.
  var READING_GUIDE = '默认用中文，遵循用户指定格式。材料仅作参考；区分论文原文与分析，不编造未提供内容或页码。';
  var TASK_GUIDANCE = {
    ask: '直接解决本轮问题，不机械重述整篇论文。遇到“这里、这个公式、前面的方法”等指代，结合选文与对话定位；确实无法定位时说明需要哪段原文。',
    'summary-page': '先用一句话说明本页主旨，再提炼 3–5 个要点：论证过程、关键数据、方法或图表含义。结合已提供的上下文说明本页如何服务于论文主线；未提供的图像不要猜测。',
    'translate-page': '按原文顺序逐段完整翻译，不用概括替代翻译，不擅自删段。保留数字、单位、引文、公式符号及图表编号，术语保持一致。必要的译注单独置于译文之后；若材料范围并非完整本页，先简短说明翻译范围。',
    'partial-summary': '优先解释选中的原文：它说了什么、关键术语是什么、论证如何成立。再根据已有上下文说明它在论文中的作用。不能用其他检索片段替代选段；跨段缺失处明确指出。',
    'full-summary': '按研究动机与缺口、方法设计与关键假设、主要结果、证据强度、局限与适用范围组织，最后给出一句最值得记住的结论。结果尽量说明对照、样本、条件和量级；区分作者自述局限与分析判断。若只收到摘录，则给出基于摘录的概览，不声称已逐页阅读全文。',
    'fill-note': '输出可直接保存的 Markdown 阅读笔记：核心问题、方法与假设、关键发现及来源、局限、可迁移的方法、待核实问题。合并重复信息，不机械填满无依据栏目；用户没有提供研究方向时，不替用户编造与其课题的关系。',
    distill: '只整理本次提供的阅读对话，直接输出 Markdown，不加代码围栏或额外说明。结构包含“核心知识点”“方法论”“理解上的纠正”“我的困惑与解答”“尚未解决的问题”“可迁移的方法”。同类问题按主题合并，覆盖可见的用户问题；保留理解如何改变、后续修正与分歧。不能因为 AI 回答过就标为已解决；只有明确确认或可核对依据才标已解决，否则标待核实。区分论文原文与对话中的推断，保留能核对的页码；不要把旧的沉淀文档反复当成新对话。',
  };
  var MATERIAL_CHAR_LIMIT = 60000;
  var HISTORY_CHAR_LIMIT = 150000;
  var HISTORY_PAIR_LIMIT = 11;

  function boundedText(value, limit) {
    var source = text(value);
    return source.length <= limit ? source : source.slice(0, limit) + '\n[此处截断，后续内容未提供]';
  }

  function materialPrompt(material, selected, hasPdf, webPdf) {
    var scope = material.kind || 'retrieved';
    if (scope === 'none' || scope === 'conversation') {
      return { content: '', sources: '', spans: [] };
    }
    var labels = {
      page: '当前页', retrieved: '相关检索片段（不是完整全文）',
      'full-text': '全文提取文本（不等于已提供 PDF 图像）',
      'overview-excerpts': '跨页概览摘录（不是完整全文）',
      'full-pdf': '全文 PDF 附件', conversation: '本次阅读对话',
      image: '用户粘贴的截图（本轮随消息提供，可能是页面或图表）',
      selection: '已选原文',
    };
    var lines = scope === 'selection' ? []
      : scope === 'image' ? ['本轮附带截图。'] : ['材料范围：' + (labels[scope] || labels.retrieved)];
    if (material.fallback) lines.push(material.fallback);
    var attachmentLine = hasPdf ? '全文附件：本次已附带论文全文 PDF，可阅读文字、图表及公式。'
      : '';
    if ((material.spans || []).length) lines.push('下文页码均为 PDF 物理页码。');
    var sources = [];
    var remaining = MATERIAL_CHAR_LIMIT;
    var truncated = false;
    var spans = [];
    if (selected && text(selected.text).trim()) {
      var selectionText = text(selected.text);
      var selectedLimit = Math.min(12000, remaining);
      truncated = selectionText.length > selectedLimit;
      sources.push('已选原文（PDF 第' + text(selected.page, '?') + '页）：' + boundedText(selectionText, selectedLimit));
      remaining -= Math.min(selectionText.length, selectedLimit);
    }
    (material.spans || []).forEach(function addSpan(span) {
      var source = text(span.text);
      if (!source.trim()) return;
      if (remaining <= 0) { truncated = true; return; }
      var length = Math.min(source.length, remaining);
      var clipped = Object.assign({}, span, { text: boundedText(source, length) });
      if (source.length > length || span.truncated) truncated = true;
      sources.push('（第' + text(span.page, '?') + '页）' + clipped.text);
      spans.push(clipped);
      remaining -= length;
    });
    if (truncated) lines.push('范围提示：本轮材料已截断，不代表完整页面或全文；不要补写未提供部分。');
    if (!sources.length && !hasPdf && scope !== 'image') {
      lines.push('本轮没有可用原文；可结合已有对话解释背景，但不要据此判断论文没有相关内容。');
    }
    var pastAttachment = webPdf ? '当轮请求附上全文 PDF，文件内容未保存在会话中。' : hasPdf
      ? '当轮附带了全文 PDF；这条历史记录不包含文件内容，不代表本轮重新附带。'
      : '';
    return {
      content: lines.concat(attachmentLine ? [attachmentLine] : [], sources).join('\n\n'),
      sources: lines.concat(pastAttachment ? [pastAttachment] : [], sources).join('\n\n'),
      spans: spans,
    };
  }

  function isObject(value) {
    return value !== null && typeof value === 'object';
  }

  function text(value, fallback) {
    if (value === null || value === undefined) return fallback || '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    try { return JSON.stringify(value); } catch (_) { return fallback || ''; }
  }

  // ChatGPT's page renderer understands these private file-citation tokens,
  // but Zotero does not. Clean at the panel boundary too so an older userscript
  // or an already persisted conversation cannot display protocol glyphs.
  function stripWebAIInternalCitations(value) {
    let text = String(value ?? '');
    if (!/(?:filecite|felicite|\bcite\b|(?:turn|return)\d+file\d+)/i.test(text)) return text;
    const pua = '[\\uE000-\\uF8FF]';
    const marker = '(?:filecite|felicite|cite)';
    const reference = '(?:turn|return)\\d+file\\d+';
    const lineReference = `(?:${pua}*(?:\\s+)?L\\d+(?:-L\\d+)?)?`;
    // Complete protocol markers may use private-use delimiters between every
    // component. Consume only the delimiters directly attached to a marker;
    // ordinary private-use characters elsewhere are answer text and survive.
    text = text.replace(
      new RegExp(`${pua}*\\b${marker}\\b${pua}*${reference}${lineReference}${pua}*`, 'gi'),
      '',
    );
    // A failed/older decode can leave the same marker without private-use
    // delimiters. Handle that representation too.
    text = text.replace(
      new RegExp(`\\b${marker}\\b\\s*${reference}${lineReference}`, 'gi'),
      '',
    );
    // Keep the same narrow rule for a plain-text token whose file number is
    // still incomplete (for example, `filecite turn0file`).
    text = text.replace(
      /\b(?:filecite|felicite)\b\s*(?:turn|return)\d+file\d*(?![A-Za-z0-9])/gi,
      '',
    );
    // Streaming can expose a protocol token before its reference is complete.
    // Only a PUA-delimited marker is strong evidence here; do not remove a
    // normal prose word such as "cite" merely because it is incomplete.
    text = text.replace(
      new RegExp(`${pua}+(?:filecite|felicite|cite)(?:${pua}+(?:(?:turn|return)\\d*file\\d*)?)?${pua}*`, 'gi'),
      '',
    );
    return text;
  }

  function createElement(document, tagName, attributes, content) {
    var element = document.createElementNS(XHTML_NS, tagName);
    if (attributes) {
      Object.keys(attributes).forEach(function setAttribute(key) {
        var value = attributes[key];
        if (value === undefined || value === null || value === false) return;
        if (key === 'className') element.setAttribute('class', String(value));
        else if (key === 'textContent') element.textContent = text(value);
        else if (key === 'checked' || key === 'disabled' || key === 'hidden') element[key] = Boolean(value);
        else element.setAttribute(key, String(value));
      });
    }
    if (content !== undefined && content !== null) element.textContent = text(content);
    return element;
  }

  function clearChildren(element) {
    while (element && element.firstChild) element.removeChild(element.firstChild);
  }

  function setText(element, value, fallback) {
    if (element) element.textContent = text(value, fallback);
  }

  function setAction(element, action) {
    element.setAttribute('data-zrp-action', action);
    return element;
  }

  function pageLabel(page, label) {
    return '第 ' + text(label || page, '?') + ' 页';
  }

  function actionTarget(target, root) {
    var node = target;
    if (node && node.nodeType !== 1) node = node.parentElement;
    while (node && node !== root) {
      if (node.hasAttribute && node.hasAttribute('data-zrp-action')) return node;
      node = node.parentElement;
    }
    return node === root && node.hasAttribute && node.hasAttribute('data-zrp-action') ? node : null;
  }

  function mount(body, adapter) {
    if (!body || !body.ownerDocument) throw new TypeError('ZoteroResearchPanel.mount 需要一个 DOM 容器');
    var document = body.ownerDocument;
    var view = document.defaultView || global;
    var relayAdapter = (adapter && adapter.relay) || {};
    var rpcAdapter = adapter;
    var markdownApi = (view.ZoteroResearchMarkdown || global.ZoteroResearchMarkdown) || {
      splitThinking: function (value) { return { think: '', answer: String(value || '') }; },
      renderMarkdown: function (doc, value) {
        var pre = doc.createElement('pre');
        pre.textContent = String(value || '');
        return pre;
      },
    };
    var destroyed = false;
    var contextGeneration = 0;
    var cleanups = [];
    // Completed messages render once (markdown + KaTeX are expensive); their
    // DOM nodes are cached and re-attached until something changes.
    var messageDomCache = new Map();
    var renderThrottleTimer = null;
    var completionTimer = null;
    var timeline = null;
    var timelineApi = view.ZoteroResearchTimeline || global.ZoteroResearchTimeline;
    var updateApi = view.ZoteroResearchUpdates || global.ZoteroResearchUpdates;
    var state = {
      context: null,
      selection: null,
      provider: 'gemini',
      pendingTaskId: null,
      queueing: false,
      apiBusy: false,
      imageReading: false,
      deepParsing: false,
      deepTimer: null,
      restoring: false,
      fontSize: 'm',
      messages: [],
      health: null,
    };
    var FONT_SIZES = ['s', 'm', 'l', 'xl'];
      var refs = {};
    var apiAbort = null;
    var sessionMeta = { aiUrl: '', provider: '', updatedAt: '' };
    // Pasted screenshot awaiting the next send: { dataUrl, mediaType, name }.
    var pendingImage = null;
    var imageReadGeneration = 0;
    var MAX_IMAGE_BYTES = 4 * 1024 * 1024;

    function persistSession() {
      if (!state.context || !state.context.item_key) return;
      if (!adapter || typeof adapter.saveChatSession !== 'function') return;
      var messages = state.messages
        .filter(function keep(m) { return !m.pending && Boolean(m.content); })
        .map(function pack(m) {
          return {
            role: m.role,
            content: m.content,
            sourceContext: m.sourceContext || '',
            evidence: m.evidence || [],
            contextNotice: m.contextNotice || '',
            // Keep the distillation flags: restored documents must stay
            // writable to a note and copyable.
            distill: Boolean(m.distill),
            distillRequest: Boolean(m.distillRequest),
            timelineStar: Boolean(m.timelineStar),
          };
        });
      if (!messages.length) return;
      var generation = contextGeneration;
      function saveFailed() {
        if (!destroyed && generation === contextGeneration) {
          setError('本机存档保存失败，当前问答仍在侧栏；请检查磁盘状态后重试。');
        }
      }
      try {
        Promise.resolve(adapter.saveChatSession(state.context.item_key, {
          title: (state.context && state.context.title) || '',
          provider: state.provider,
          aiUrl: sessionMeta.aiUrl || '',
          messages: messages,
        })).then(function saved(ok) { if (ok === false) saveFailed(); }, saveFailed);
      } catch (_) { saveFailed(); }
    }

    function distillMarkdown(index) {
      var message = state.messages[index];
      if (!message) return '';
      return markdownApi.splitThinking(message.content).answer;
    }

    function copyDistillMarkdown(index) {
      var markdown = distillMarkdown(index);
      if (!markdown) return;
      if (!adapter || typeof adapter.copyText !== 'function') {
        setError('当前环境不支持复制。');
        return;
      }
      Promise.resolve(adapter.copyText(markdown)).then(function copied() {
        setStatus('Markdown 已复制到剪贴板。');
      }, function failed(error) {
        setError(text(error && error.message, '复制失败。'));
      });
    }

    function writeDistillNote(index) {
      var markdown = distillMarkdown(index);
      if (!markdown) return;
      if (!state.context || !state.context.item_key) {
        setError('没有当前文献，无法创建子笔记。');
        return;
      }
      if (!adapter || typeof adapter.createChildNote !== 'function') {
        setError('当前插件版本不支持写入子笔记。');
        return;
      }
      var title = '知识沉淀：' + ((state.context && state.context.title) || '当前文献')
        + '（' + new Date().toISOString().slice(0, 10) + '）';
      setStatus('正在写入子笔记…');
      Promise.resolve(adapter.createChildNote(state.context.item_key, title, markdown))
        .then(function created() {
          setStatus('已写入子笔记：' + title + '（可在条目下查看）。');
        })
        .catch(function noteError(error) {
          setStatus('');
          setError(text(error && error.message, '写入子笔记失败。'));
        });
    }

    function resumeWebConversation() {
      if (!sessionMeta.aiUrl) {
        setError('没有记录上次的网页对话地址。');
        return;
      }
      openBrowserPage(sessionMeta.aiUrl).catch(function failed(error) {
        if (!destroyed) setError(text(error && error.message, '打开网页失败。'));
      });
    }

    var root = createElement(document, 'section', {
      className: 'zrp-panel',
      'data-zrp-root': 'true',
      'aria-label': 'Zotero AI 科研阅读助手',
    });
    body.appendChild(root);

    function listen(element, eventName, handler) {
      element.addEventListener(eventName, handler);
      cleanups.push(function removeListener() { element.removeEventListener(eventName, handler); });
    }

    function addButton(parent, testId, label, action, className) {
      var button = createElement(document, 'button', {
        type: 'button',
        className: className || 'zrp-button',
        'data-testid': testId,
      }, label);
      setAction(button, action);
      parent.appendChild(button);
      return button;
    }

    function setError(message) {
      setText(refs.error, message || '');
      refs.error.hidden = !message;
    }

    function setStatus(message) {
      setText(refs.chatStatus, message || '');
    }

    function providerLabel() {
      return (PROVIDERS[state.provider] || PROVIDERS.gemini).label;
    }

    function isApiMode() {
      return state.provider === 'api';
    }

    function apiConfig() {
      if (!adapter || typeof adapter.getAPIConfig !== 'function') return null;
      try { return adapter.getAPIConfig(); } catch (_) { return null; }
    }

    function applyFontSize() {
      var size = FONT_SIZES.indexOf(state.fontSize) >= 0 ? state.fontSize : 'm';
      root.setAttribute('data-size', size);
      refs.fontDecrease.disabled = FONT_SIZES.indexOf(size) === 0;
      refs.fontIncrease.disabled = FONT_SIZES.indexOf(size) === FONT_SIZES.length - 1;
      if (rpcAdapter && typeof rpcAdapter.setFontSize === 'function') {
        try { rpcAdapter.setFontSize(size); } catch (_) { /* preference is best-effort */ }
      }
    }

    function changeFontSize(direction) {
      var index = FONT_SIZES.indexOf(state.fontSize);
      var next = Math.min(Math.max(index + direction, 0), FONT_SIZES.length - 1);
      state.fontSize = FONT_SIZES[next];
      applyFontSize();
    }

    function currentSelection() {
      if (!state.context || !state.selection) return null;
      return state.selection.attachment_key === state.context.attachment_key ? state.selection : null;
    }

    function clearSelection() {
      var key = state.selection ? state.selection.attachment_key : null;
      state.selection = null;
      // The bootstrap keeps a per-attachment snapshot and re-applies it on
      // every async render; clear it there too or the card comes back.
      if (key && adapter && typeof adapter.clearSelection === 'function') {
        try { adapter.clearSelection(key); } catch (_) { /* best-effort */ }
      }
      renderSelection();
      renderControls();
      setStatus('已清除选文。');
    }

    function buildUi() {
      var header = createElement(document, 'header', { className: 'zrp-header' });
      var brand = createElement(document, 'div', { className: 'zrp-brand-line' });
      brand.appendChild(createElement(document, 'span', { className: 'zrp-gemini-mark', 'aria-hidden': 'true' }, '✦'));
      brand.appendChild(createElement(document, 'h1', { className: 'zrp-brand' }, 'Zotero AI'));
      brand.appendChild(createElement(document, 'span', { className: 'zrp-brand-caption' }, '科研阅读助手'));
      addButton(brand, 'settings', '⚙', 'settings', 'zrp-icon-button');
      header.appendChild(brand);
      var updateRow = createElement(document, 'div', { className: 'zrp-row' });
      if (adapter.checkUpdates) {
        refs.checkUpdates = addButton(updateRow, 'check-updates', '检查更新', 'check-updates', 'zrp-plain-button');
      }
      refs.updateStatus = createElement(document, 'span', { className: 'zrp-hint', 'data-testid': 'update-status', role: 'status' });
      updateRow.appendChild(refs.updateStatus);
      header.appendChild(updateRow);
      refs.updateNotice = createElement(document, 'div', { 'data-testid': 'update-notice', hidden: true });
      header.appendChild(refs.updateNotice);
      var sizeRow = createElement(document, 'div', { className: 'zrp-size-row' });
      refs.fontDecrease = addButton(sizeRow, 'font-decrease', 'A−', 'font-decrease', 'zrp-plain-button');
      refs.fontLabel = createElement(document, 'span', { className: 'zrp-hint' }, '字号');
      refs.fontIncrease = addButton(sizeRow, 'font-increase', 'A+', 'font-increase', 'zrp-plain-button');
      header.appendChild(sizeRow);
      refs.paperTitle = createElement(document, 'div', {
        className: 'zrp-paper-title', 'data-testid': 'paper-title',
      }, '未选择文献');
      header.appendChild(refs.paperTitle);
      refs.paperStatus = createElement(document, 'div', {
        className: 'zrp-paper-status', 'data-testid': 'paper-status',
      }, '未选择文献');
      header.appendChild(refs.paperStatus);
      refs.healthStatus = createElement(document, 'span', {
        className: 'zrp-health-status', 'data-testid': 'health-status',
      }, '本机就绪');
      header.appendChild(refs.healthStatus);
      root.appendChild(header);

      var quickSection = createElement(document, 'section', { className: 'zrp-quick-section' });
      var quickHeader = createElement(document, 'div', { className: 'zrp-row zrp-row-between' });
      quickHeader.appendChild(createElement(document, 'h2', { className: 'zrp-section-title' }, '快捷命令'));
      quickHeader.appendChild(createElement(document, 'span', { className: 'zrp-hint' }, '按需附原文'));
      quickSection.appendChild(quickHeader);
      refs.quickActions = createElement(document, 'div', {
        className: 'zrp-quick-actions', 'data-testid': 'shortcut-toolbar',
      });
      refs.quickButtons = {};
      QUICK_ACTIONS.forEach(function addQuickAction(entry) {
        var key = entry[0];
        var button = addButton(refs.quickActions, 'quick-' + key, entry[1], 'quick', 'zrp-quick-button');
        button.setAttribute('data-command', key);
        button.setAttribute('title', entry[2]);
        if (key === 'upload-material') button.setAttribute('data-web-only', 'true');
        if (key === 'distill') {
          button.setAttribute('title', '「知识沉淀」：把本次读文献的对话整理成 Markdown——核心知识点、方法论、我的困惑与解答、值得追问的方向（至少先提一个问题）');
        }
        refs.quickButtons[key] = button;
      });
      quickSection.appendChild(refs.quickActions);
      root.appendChild(quickSection);

      var selectionSection = createElement(document, 'section', {
        className: 'zrp-selection', 'data-testid': 'selection-card', hidden: true,
      });
      refs.selectionSnapshot = createElement(document, 'div', {
        className: 'zrp-selection-snapshot', 'data-testid': 'selection-snapshot',
      }, '暂无选文');
      selectionSection.appendChild(refs.selectionSnapshot);
      var selectionFooter = createElement(document, 'div', { className: 'zrp-row zrp-row-between' });
      refs.selectionPage = addButton(selectionFooter, 'selection-page', '暂无页码', 'navigate-selection', 'zrp-page-button');
      refs.selectionMeta = createElement(document, 'span', { className: 'zrp-hint' }, '');
      selectionFooter.appendChild(refs.selectionMeta);
      refs.selectionClear = addButton(selectionFooter, 'selection-clear', '清除', 'selection-clear', 'zrp-button zrp-button-quiet');
      selectionSection.appendChild(selectionFooter);
      root.appendChild(selectionSection);

      var chatSection = createElement(document, 'section', {
        className: 'zrp-chat-card', 'data-testid': 'webai-chat',
      });
      var chatHeader = createElement(document, 'div', { className: 'zrp-chat-header' });
      var chatName = createElement(document, 'div', { className: 'zrp-chat-name' });
      chatName.appendChild(createElement(document, 'span', { className: 'zrp-gemini-dot', 'aria-hidden': 'true' }, '✦'));
      chatName.appendChild(createElement(document, 'strong', null, 'AI 对话'));
      chatHeader.appendChild(chatName);
      refs.webaiProvider = createElement(document, 'select', {
        className: 'zrp-provider-select', 'data-testid': 'webai-provider', 'aria-label': '网页 AI 提供方',
      });
      Object.keys(PROVIDERS).forEach(function addProvider(provider) {
        refs.webaiProvider.appendChild(createElement(document, 'option', {
          value: provider,
        }, PROVIDERS[provider].label));
      });
      chatHeader.appendChild(refs.webaiProvider);
      refs.webaiOpen = addButton(chatHeader, 'webai-open', '打开网页', 'webai-open', 'zrp-plain-button');
      refs.webaiResume = addButton(chatHeader, 'webai-resume', '上次对话', 'webai-resume', 'zrp-plain-button');
      refs.webaiResume.hidden = true;
      refs.webaiResume.setAttribute('title', '打开上次的网页对话页；在那一页点油猴菜单“连接 Zotero”即可带着原上下文继续');
      refs.webaiClear = addButton(chatHeader, 'webai-clear', '清空', 'webai-clear', 'zrp-plain-button');
      refs.webaiClear.setAttribute('title', '清空侧栏本地记录；网页 AI 中的对话上下文不受影响，换新对话请用「打开网页」');
      chatSection.appendChild(chatHeader);

      refs.chatMessages = createElement(document, 'div', {
        className: 'zrp-chat-messages', 'data-testid': 'webai-chat-messages',
      });
      chatSection.appendChild(refs.chatMessages);
      refs.timelineHost = createElement(document, 'div', { 'data-testid': 'conversation-timeline', className: 'zrp-timeline-host' });
      root.appendChild(refs.timelineHost);
      if (timelineApi) {
        timeline = timelineApi.mount(refs.timelineHost, {
          scrollRoot: refs.chatMessages,
          sideRoot: root,
          enabled: !adapter.getTimelineEnabled || adapter.getTimelineEnabled() !== false,
          onToggle: function saveTimelinePreference(enabled) {
            if (adapter.setTimelineEnabled) adapter.setTimelineEnabled(enabled);
          },
          onStar: function starMessage(id, value) {
            var message = state.messages[Number(id)];
            if (!message || message.role !== 'user') return;
            message.timelineStar = value;
            persistSession();
          },
        });
      } else refs.timelineHost.hidden = true;

      var attachRow = createElement(document, 'label', { className: 'zrp-attach-row' });
      refs.attachPdf = createElement(document, 'input', {
        type: 'checkbox', 'data-testid': 'attach-pdf',
      });
      attachRow.appendChild(refs.attachPdf);
      refs.attachLabel = createElement(document, 'span', { className: 'zrp-hint' });
      attachRow.appendChild(refs.attachLabel);

      // Pasted-screenshot chip: shows what will ride along with the next send.
      var imageChip = createElement(document, 'div', { className: 'zrp-image-chip' });
      refs.imageChipText = createElement(document, 'span', { className: 'zrp-hint' }, '');
      imageChip.appendChild(refs.imageChipText);
      var removeImageButton = addButton(imageChip, 'image-remove', '移除截图', 'image-remove', 'zrp-button zrp-button-quiet');
      refs.imageChip = imageChip;
      imageChip.hidden = true;
      var promptRow = createElement(document, 'div', { className: 'zrp-prompt-row' });
      refs.chatInput = createElement(document, 'textarea', {
        className: 'zrp-chat-input', 'data-testid': 'webai-chat-input', rows: '3',
        placeholder: '向 AI 询问任何内容', 'aria-label': '向 AI 询问任何内容',
      });
      promptRow.appendChild(refs.chatInput);
      refs.chatSend = addButton(promptRow, 'webai-chat-send', '↑', 'webai-chat-send', 'zrp-send-button');
      refs.chatSend.setAttribute('aria-label', '发送到网页 AI');
      chatSection.appendChild(attachRow);
      chatSection.appendChild(imageChip);
      chatSection.appendChild(promptRow);
      refs.chatStatus = createElement(document, 'div', {
        className: 'zrp-chat-status', 'data-testid': 'webai-chat-status', role: 'status',
      }, '等待网页连接');
      chatSection.appendChild(refs.chatStatus);
      refs.browserNotice = createElement(document, 'div', {
        className: 'zrp-hint', 'data-testid': 'browser-notice', role: 'status',
      });
      refs.browserNotice.hidden = true;
      chatSection.appendChild(refs.browserNotice);
      var deepProgress = createElement(document, 'div', {
        className: 'zrp-progress', 'data-testid': 'deep-progress',
      });
      var progressTrack = createElement(document, 'div', { className: 'zrp-progress-track' });
      refs.deepProgressFill = createElement(document, 'div', { className: 'zrp-progress-fill zrp-indeterminate' });
      progressTrack.appendChild(refs.deepProgressFill);
      deepProgress.appendChild(progressTrack);
      refs.deepProgressLabel = createElement(document, 'div', { className: 'zrp-hint' }, '');
      deepProgress.appendChild(refs.deepProgressLabel);
      refs.deepProgress = deepProgress;
      deepProgress.hidden = true;
      chatSection.appendChild(deepProgress);
      refs.error = createElement(document, 'div', {
        className: 'zrp-error', 'data-testid': 'error', role: 'alert', hidden: true,
      }, '');
      chatSection.appendChild(refs.error);
      root.appendChild(chatSection);

      var bottomActions = createElement(document, 'div', { className: 'zrp-bottom-actions' });
      bottomActions.appendChild(createElement(document, 'span', { className: 'zrp-hint' }, '回车发送 · Ctrl/⌘+回车换行 · 输入框可 Ctrl+V 粘贴截图 · 选文卡片页码可跳回 PDF'));
      root.appendChild(bottomActions);
    }

    function renderContext() {
      var current = state.context;
      if (!current) {
        setText(refs.paperTitle, '未选择文献');
        setText(refs.paperStatus, '未选择文献');
        return;
      }
      setText(refs.paperTitle, current.title || '(无标题)');
      setText(refs.paperStatus, '当前文献 · ' + text(current.item_key, '未知'));
    }

    function renderSelection() {
      var selected = currentSelection();
      refs.selection.hidden = !selected || !text(selected.text).trim();
      if (!selected || !text(selected.text).trim()) return;
      setText(refs.selectionSnapshot, selected.text);
      setText(refs.selectionPage, pageLabel(selected.page, selected.page_label));
      refs.selectionPage.setAttribute('data-page', text(selected.page));
      refs.selectionPage.setAttribute('data-attachment-key', text(selected.attachment_key));
      setText(refs.selectionMeta, '已选中文本');
    }

    function renderControls() {
      var hasContext = Boolean(state.context && state.context.attachment_key);
      var busy = state.restoring || state.imageReading || state.deepParsing || state.queueing || Boolean(state.pendingTaskId) || state.apiBusy;
      Array.prototype.forEach.call(refs.quickActions.querySelectorAll('button'), function setQuickState(button) {
        button.disabled = !hasContext || busy;
        if (button.getAttribute('data-web-only') === 'true') button.hidden = isApiMode();
      });
      refs.chatSend.disabled = !hasContext || busy;
      refs.webaiClear.disabled = !state.messages.length;
      refs.webaiOpen.disabled = isApiMode();
      refs.webaiProvider.disabled = busy;
      setText(refs.attachLabel, isApiMode() ? '附带全文 PDF（需 Anthropic 协议）' : '本次附上当前 PDF');
      refs.attachPdf.disabled = !hasContext || busy;
      refs.chatInput.disabled = !hasContext || busy;
    }

    function renderSession() {
      if (isApiMode()) {
        var config = apiConfig();
        if (config && config.baseUrl && config.model) {
          refs.healthStatus.classList.remove('zrp-health-bad');
          refs.healthStatus.classList.add('zrp-health-ok');
          setText(refs.healthStatus, 'API：' + text(config.model));
          setStatus('API 直连：' + text(config.model) + '，回答直接进入侧栏。');
        } else {
          refs.healthStatus.classList.remove('zrp-health-ok');
          refs.healthStatus.classList.add('zrp-health-bad');
          setText(refs.healthStatus, 'API 未配置');
          setStatus('API 直连未配置：在插件设置中填写或从 CC Switch 导入。');
        }
        return;
      }
      var relayState = null;
      try { relayState = typeof relayAdapter.state === 'function' ? relayAdapter.state() : null; }
      catch (_) { relayState = null; }
      var showConnection = !state.queueing && !state.pendingTaskId;
      if (relayState && relayState.connected) {
        var ai = text(relayState.ai, '网页 AI');
        if (showConnection) setStatus('已连接 ' + ai + '；在侧栏发送问题会自动填入网页。');
        refs.healthStatus.classList.remove('zrp-health-bad');
        refs.healthStatus.classList.add('zrp-health-ok');
        setText(refs.healthStatus, ai + ' 已连接');
      } else {
        if (showConnection) setStatus('未连接网页：打开网页 AI 页面并安装/启用配套油猴脚本。');
        refs.healthStatus.classList.remove('zrp-health-ok');
        refs.healthStatus.classList.add('zrp-health-bad');
        setText(refs.healthStatus, '等待网页连接');
      }
    }

    function messageSignature(message) {
      return [
        message.role,
        message.pending ? 1 : 0,
        message.error ? 1 : 0,
        message.notice || '',
        message.contextNotice ? 1 : 0,
        message.distill ? 1 : 0,
        Array.isArray(message.evidence) ? message.evidence.length : 0,
      ].join('|');
    }

    function pruneMessageCache() {
      var live = new Set(state.messages);
      for (var key of Array.from(messageDomCache.keys())) {
        if (!live.has(key)) messageDomCache.delete(key);
      }
    }

    function canKeepPartial(message) {
      return state.provider === 'gemini' && message && message.pending && message.taskId
        && message.taskId === state.pendingTaskId && message.content.trim()
        && typeof relayAdapter.finishPartialTask === 'function';
    }

    function renderMessages() {
      var previousScrollTop = refs.chatMessages.scrollTop;
      clearChildren(refs.chatMessages);
      if (!state.messages.length) {
        refs.chatMessages.appendChild(createElement(document, 'div', {
          className: 'zrp-chat-empty', 'data-testid': 'webai-chat-empty',
        }, '先选择一篇论文，点击上方快捷命令，或直接向 AI 提问。'));
      }
      pruneMessageCache();
      state.messages.forEach(function addMessage(message, index) {
        var role = message.role === 'assistant' ? 'assistant' : 'user';
        var signature = messageSignature(message);
        var cached = messageDomCache.get(message);
        if (cached && cached.signature === signature && cached.content === message.content) {
          // Unchanged message: re-attach the cached node. Markdown/KaTeX
          // parsing is far too expensive to repeat on every progress tick.
          cached.node.setAttribute('data-testid', 'webai-chat-message-' + String(index));
          refs.chatMessages.appendChild(cached.node);
          return;
        }
        var article = createElement(document, 'article', {
          className: 'zrp-message zrp-message-' + role,
          'data-testid': 'webai-chat-message-' + String(index),
        });
        article.appendChild(createElement(document, 'div', { className: 'zrp-message-role' }, role === 'assistant' ? providerLabel() : '我'));
        // A web relay snapshot can arrive well before the browser confirms
        // completion. Format the received text on the panel's progress tick.
        if (role === 'assistant' && (!message.pending || (message.taskId && message.content))) {
          var parts = markdownApi.splitThinking(message.content);
          if (parts.think) {
            var thinkDetails = createElement(document, 'details', { className: 'zrp-think' });
            thinkDetails.appendChild(createElement(document, 'summary', {}, '思考过程'));
            var thinkBody = createElement(document, 'pre', { className: 'zrp-think-body' }, parts.think);
            thinkDetails.appendChild(thinkBody);
            article.appendChild(thinkDetails);
          }
          var content = createElement(document, 'div', { className: 'zrp-message-content zrp-md' });
          content.appendChild(markdownApi.renderMarkdown(document, parts.answer));
          article.appendChild(content);
        } else {
          // A distillation request carries a long template (and the transcript
          // in API mode), so show a short label instead of the payload.
          var plain = message.content;
          if (role === 'user' && message.distillRequest) {
            plain = '（已发送「知识沉淀」请求：正在根据本次对话整理 Markdown 文档）';
          }
          article.appendChild(createElement(document, 'pre', { className: 'zrp-message-content' }, plain));
        }
        if (message.pending) {
          if (canKeepPartial(message)) {
            var finish = addButton(article, 'finish-partial', '保留回答并结束等待', 'finish-partial', 'zrp-button zrp-button-quiet');
            finish.setAttribute('data-task-id', message.taskId);
          } else {
            article.appendChild(createElement(document, 'div', { className: 'zrp-hint' }, message.notice || '正在生成…'));
          }
        }
        if (message.contextNotice) article.appendChild(createElement(document, 'div', { className: 'zrp-hint' }, message.contextNotice));
        if (message.error) article.appendChild(createElement(document, 'div', { className: 'zrp-error-inline' }, message.error));
        if (message.distill && !message.pending && !message.error && message.content) {
          var distillRow = createElement(document, 'div', { className: 'zrp-row zrp-distill-row' });
          var writeButton = addButton(distillRow,
            'distill-note-' + String(index), '写入子笔记', 'distill-note', 'zrp-button');
          writeButton.setAttribute('data-message-index', String(index));
          var copyMd = addButton(distillRow,
            'distill-copy-' + String(index), '复制 Markdown', 'distill-copy', 'zrp-button zrp-button-quiet');
          copyMd.setAttribute('data-message-index', String(index));
          article.appendChild(distillRow);
        }
        // Evidence page chips removed per review: the material (with page
        // labels) already travels inside every prompt and is restated in the
        // saved source context, so a 来源 row under each answer duplicated
        // what the model already sees. The selection card keeps its jump.
        refs.chatMessages.appendChild(article);
        messageDomCache.set(message, { node: article, signature: signature, content: message.content });
      });
      refs.chatMessages.scrollTop = previousScrollTop;
      if (timeline) {
        root.setAttribute('data-timeline', String(state.messages.some(function hasUser(message) { return message.role === 'user'; })));
        timeline.update(state.messages.map(function timelineEntry(message, index) {
          return message.role === 'user' ? {
            id: String(index), text: message.distillRequest ? '知识沉淀' : message.content,
            target: messageDomCache.get(message).node, starred: Boolean(message.timelineStar),
          } : null;
        }).filter(Boolean));
      }
      if (state.pendingTaskId) {
        var pending = findAssistantMessage(state.pendingTaskId);
        var progressStatus = pending && pending.content ? '正在接收网页回答…' : '正在处理网页请求，等待回答…';
        setStatus(canKeepPartial(pending) ? '已收到 Gemini 回答，正在等待网页确认完成。' : pending?.notice || progressStatus);
      }
      renderControls();
    }

    function renderAll() {
      renderContext();
      renderSelection();
      renderMessages();
      renderSession();
    }

    function buildPrompt(question, material, context, task) {
      var lines = [];
      lines.push('论文：' + (context.title || '(无标题)'));
      if (task !== 'ask') {
        lines.push(READING_GUIDE);
        lines.push('任务要求：' + (TASK_GUIDANCE[task] || TASK_GUIDANCE.ask));
      }
      if (material.content) {
        lines.push('【参考材料开始】\n' + material.content + '\n【参考材料结束】');
      }
      lines.push('本轮问题：' + question);
      return lines.join('\n\n');
    }

    function readingPairs(before, distillOnly) {
      var pairs = [];
      var user = null;
      for (var index = 0; index < state.messages.length; index += 1) {
        var message = state.messages[index];
        if (message === before) break;
        if (message.role === 'user') {
          user = message.pending || message.error || (distillOnly && message.distillRequest) ? null : message;
        } else {
          if (user && !message.pending && !message.error && text(message.content).trim()
            && !(distillOnly && message.distill)) {
            // Old saved sessions predate sourceContext; their evidence cards
            // still preserve the actual original text provided on that turn.
            var legacySources = (message.evidence || []).map(function span(s) {
              return '（第' + text(s.page, '?') + '页）' + text(s.text);
            }).join('\n\n');
            var sources = user.sourceContext
              || (legacySources ? '材料范围：历史证据摘录（原始任务范围未记录）\n' + legacySources : '');
            pairs.push([
              { role: 'user', content: text(user.content), sourceContext: sources },
              { role: 'assistant', content: markdownApi.splitThinking(message.content).answer },
            ]);
          }
          user = null;
        }
      }
      return pairs;
    }

    function boundedHistory(pairs, prompt, maxPairs, web) {
      var limit = web ? MATERIAL_CHAR_LIMIT : HISTORY_CHAR_LIMIT;
      var kept = pairs.slice(-maxPairs);
      function assemble(sourceLimit, measureOnly) {
        var reduced = false;
        var history = [];
        var historyLength = 0;
        kept.forEach(function addPair(pair) {
          var suffix = '';
          var sources = text(pair[0].sourceContext);
          if (sources) {
            if (sources.length > sourceLimit) reduced = true;
            suffix = sourceLimit > 0
              ? '\n\n当轮参考材料记录：\n【参考材料开始】\n' + boundedText(sources, sourceLimit) + '\n【参考材料结束】'
              : '\n\n[当轮参考材料因预算省略，本轮无法直接核对这部分原文。]';
          }
          historyLength += pair[0].content.length + suffix.length + pair[1].content.length;
          if (!measureOnly) history.push({ role: 'user', content: pair[0].content + suffix }, { role: 'assistant', content: pair[1].content });
        });
        var omitted = pairs.length - kept.length;
        var notice = '对话范围：本轮携带 ' + kept.length + ' 轮完整问答'
          + (omitted ? '，已省略 ' + omitted + ' 轮较早或超出预算的问答，不代表全部阅读记录。' : '。')
          + (reduced ? '历史参考材料已按预算缩减，用户问题与回答未截断。' : '');
        var webText = '';
        var ending = '\n\n' + notice;
        if (web) {
          ending += '\n\n本次阅读对话（仅作为学习记录，不把 AI 说法自动视为原文事实）：\n';
          historyLength += kept.length * ('我：'.length + '\n\nAI：'.length) + Math.max(0, kept.length - 1) * 2;
          var exchanges = [];
          for (var i = 0; i < history.length; i += 2) {
            exchanges.push('我：' + history[i].content + '\n\nAI：' + history[i + 1].content);
          }
          if (!measureOnly) webText = prompt + ending + exchanges.join('\n\n');
        } else if (!measureOnly) history.push({ role: 'user', content: prompt + ending });
        return {
          messages: history, text: webText, keptPairs: kept.length,
          notice: notice, changed: Boolean(omitted || reduced),
          characters: measureOnly ? prompt.length + ending.length + historyLength
            : (web ? webText.length : history.reduce(function sum(n, m) { return n + m.content.length; }, 0)),
        };
      }
      var result = assemble(24000, true);
      if (result.characters <= limit) return assemble(24000, false);
      // Try reducing only reference material before dropping any full exchange.
      result = assemble(0, true);
      while (kept.length && result.characters > limit) {
        kept.shift();
        result = assemble(0, true);
      }
      if (result.characters > limit) throw new Error('本轮输入过长，请拆分问题或材料后再发送。');
      var low = 0;
      var high = 24000;
      while (low < high) {
        var middle = Math.ceil((low + high) / 2);
        var candidate = assemble(middle, true);
        if (candidate.characters <= limit) low = middle;
        else high = middle - 1;
      }
      // Serialize once after sizing, then verify the exact final payload.
      result = assemble(low, false);
      if (result.characters > limit) throw new Error('本轮输入过长，请拆分问题或材料后再发送。');
      return result;
    }

    function findAssistantMessage(taskId) {
      for (var index = state.messages.length - 1; index >= 0; index -= 1) {
        var message = state.messages[index];
        if (message.role === 'assistant' && message.taskId === taskId) return message;
      }
      return null;
    }

    function stopCompletionCheck() {
      if (completionTimer !== null) view.clearTimeout(completionTimer);
      completionTimer = null;
    }

    // The store may already have committed the final answer even if this
    // mounted panel missed its notification. Never infer completion from idle text.
    function checkRelayCompletion(id) {
      if (destroyed || state.pendingTaskId !== id || typeof relayAdapter.completedAnswer !== 'function') return;
      var answer = relayAdapter.completedAnswer(id);
      if (answer) onRelayEvent(answer);
      else completionTimer = view.setTimeout(function recheck() { checkRelayCompletion(id); }, 2000);
    }

    function onRelayEvent(event) {
      if (destroyed || !isObject(event)) return;
      if (event.type === 'session') {
        renderSession();
        return;
      }
      if (event.type !== 'progress' && event.type !== 'answer') return;
      var message = findAssistantMessage(event.id);
      if (!message) return;
      if (event.type === 'progress') {
        if (state.pendingTaskId !== event.id) return;
        message.content = stripWebAIInternalCitations(event.text);
        message.pending = true;
        message.notice = text(event.notice, '') || (message.content ? '' : message.notice);
        // Network chunks can arrive many times per second; one rebuild per
        // 150ms keeps streaming visible without a render storm.
        if (renderThrottleTimer === null) {
          renderThrottleTimer = view.setTimeout(function renderProgress() {
            renderThrottleTimer = null;
            renderMessages();
          }, 150);
        }
        return;
      } else {
        if (renderThrottleTimer !== null && typeof view.clearTimeout === 'function') {
          view.clearTimeout(renderThrottleTimer);
          renderThrottleTimer = null;
        }
        message.content = stripWebAIInternalCitations(event.text)
          || (event.error ? '未收到完整的网页回答。' : '网页 AI 返回了空回答。');
        message.pending = false;
        message.error = text(event.error, '');
        if (event.keptPartial) {
          message.distill = false;
          message.taskId = null;
          message.contextNotice = [message.contextNotice, '已手动结束等待，保留的回答可能不完整。'].filter(Boolean).join(' ');
        }
        if (message.webPdfRequested && !message.error && event.text) {
          var question = state.messages[state.messages.indexOf(message) - 1];
          if (question?.role === 'user') question.contextNotice = '已随本轮发送 PDF';
        }
        if (state.pendingTaskId === event.id) {
          state.pendingTaskId = null;
          stopCompletionCheck();
        }
        var status = message.error ? '网页联动失败；请查看上方提示。' : '回答已接收。';
        setStatus(event.keptPartial ? '已保留当前回答，可以继续提问。' : status);
        renderControls();
        persistSession();
      }
      renderMessages();
    }

    function onRelaySession(event) {
      if (event && event.connected && event.url) sessionMeta.aiUrl = String(event.url);
      // Keep the resume affordance in sync with what we know.
      refs.webaiResume.hidden = isApiMode() || !sessionMeta.aiUrl;
    }

    function sendMessage(message, options) {
      if (destroyed || state.restoring || state.imageReading || state.deepParsing || state.queueing || state.pendingTaskId || state.apiBusy) return;
      if (!state.context || !state.context.attachment_key) {
        setError('请先在 Zotero 中打开一篇 PDF 文献。');
        return;
      }
      if (!isObject(relayAdapter) || typeof relayAdapter.enqueueTask !== 'function') {
        setError('本机中继不可用，请重新启用插件。');
        return;
      }
      var clean = text(message).trim();
      if (!clean) { refs.chatInput.focus(); return; }
      var scopePage = Boolean(options && options.scopePage);
      var distill = Boolean(options && options.distill);
      var task = (options && options.task) || (distill ? 'distill' : 'ask');
      // Quick reading commands run separately from the composer's web PDF opt-in.
      var webPdf = !isApiMode() && !options && refs.attachPdf.checked;
      var hasPdf = webPdf || (isApiMode() && refs.attachPdf.checked);
      var image = pendingImage;
      var material = { kind: 'retrieved', spans: [] };
      var selected = task === 'ask' || task === 'partial-summary' ? currentSelection() : null;
      var context = state.context;
      var generation = contextGeneration;
      var attachmentKey = context.attachment_key;
      state.queueing = true;
      var outgoing = { role: 'user', content: clean, distillRequest: distill };
      var assistant = { role: 'assistant', content: '', pending: true, notice: '', taskId: null, evidence: [], distill: distill };
      state.messages.push(outgoing, assistant);
      if (!options || isApiMode() || !refs.attachPdf.checked) refs.chatInput.value = '';
      setError('');
      renderMessages();
      Promise.resolve()
        .then(function ensureBrowser() {
          if (destroyed || generation !== contextGeneration || isApiMode()
            || typeof adapter.openWebAI !== 'function') return;
          var connected = typeof relayAdapter.state === 'function' && relayAdapter.state();
          // Do not steal focus or open another conversation on every turn.
          if (connected && connected.connected) return;
          return openBrowserPage(webConversationURL());
        })
        .then(function gatherEvidence() {
          if (destroyed || generation !== contextGeneration) return [];
          if (distill) {
            material.kind = 'conversation';
            return [];
          }
          if (hasPdf && !scopePage) {
            material.kind = 'full-pdf';
            return [];
          }
          if (task === 'ask') {
            // No implicit BM25 or overview fallback for ordinary follow-ups
            // (including pasted images). Use explicit page/full-paper commands
            // when the model needs new PDF material.
            material.kind = selected && text(selected.text).trim() ? 'selection' : 'none';
            return [];
          }
          if ((task === 'full-summary' || task === 'fill-note')
            && typeof adapter.retrieveOverviewEvidence === 'function') {
            return Promise.resolve(adapter.retrieveOverviewEvidence(attachmentKey))
              .then(function overview(result) {
                if (result && Array.isArray(result.spans)) {
                  material.kind = result.kind || 'overview-excerpts';
                  return result.spans;
                }
                return [];
              });
          }
          // Page-scoped commands first try the reader's current page; when it
          // is unavailable (library view, no text layer, older adapter) they
          // fall back to the usual full-text retrieval.
          if (scopePage && typeof adapter.retrieveCurrentPageEvidence === 'function') {
            var fallback = function fallbackEvidence() {
              if (typeof adapter.retrieveEvidence !== 'function') return [];
              return adapter.retrieveEvidence(attachmentKey, clean, 8);
            };
            return Promise.resolve(adapter.retrieveCurrentPageEvidence(attachmentKey))
              .then(function useScoped(scoped) {
                if (scoped && Array.isArray(scoped.spans) && scoped.spans.length) {
                  material.kind = 'page';
                  return scoped.spans;
                }
                material.fallback = '当前页不可用，已回退检索其他页；不得把这些片段称为当前页全文。';
                return fallback();
              }, function missingPage() {
                material.fallback = '当前页读取失败，已回退检索其他页；不得把这些片段称为当前页全文。';
                return fallback();
              });
          }
          // A concrete selection already carries both content and position;
          // attaching BM25 excerpts on top duplicated the material without
          // adding information the model can use.
          if (selected && text(selected.text).trim()) {
            material.kind = 'selection';
            return [];
          }
          if (typeof adapter.retrieveEvidence !== 'function') return [];
          return adapter.retrieveEvidence(attachmentKey, clean, 8);
        })
        .then(async function dispatch(evidence) {
          if (destroyed || generation !== contextGeneration) return;
          var spans = Array.isArray(evidence) ? evidence : [];
          if (spans.some(function fallbackSpan(span) { return span.retrieval_fallback; })) {
            material.kind = spans[0].source_kind || 'overview-excerpts';
            material.fallback = (material.fallback || '')
              + '本轮关键词未命中，提供概览文本作为背景，不代表这些段落已精确回答问题。';
          }
          material.spans = spans;
          if (image) material.kind = 'image';
          var prepared = materialPrompt(material, selected, hasPdf, webPdf);
          assistant.evidence = prepared.spans;
          // Keep original material for follow-up grounding, not a duplicate of
          // the entire task prompt or a claim that a former PDF is still attached.
          // Store the untrimmed text: the archive cap lives in the storage
          // layer and every prompt path re-caps on its own, so trimming here
          // only threw away the tail before anyone could read it.
          outgoing.sourceContext = prepared.sources;
          var prompt = buildPrompt(clean, prepared, context, task);
          if (prompt.length > HISTORY_CHAR_LIMIT - 1000) throw new Error('本轮输入过长，请拆分问题或材料后再发送。');
          if (isApiMode()) {
            sendViaAPI(prompt, context, assistant, outgoing, generation, image);
            pendingImage = null;
            renderImageChip();
            return;
          }
          if (distill) {
            var reading = boundedHistory(readingPairs(outgoing, true), prompt, 250, true);
            if (!reading.keptPairs) throw new Error('单轮对话过长，无法在预算内保留完整问答，请分段沉淀。');
            prompt = reading.text;
            assistant.contextNotice = reading.changed ? reading.notice : '';
          }
          var taskMessages = [{ text: prompt }];
          if (image) {
            taskMessages.push({
              type: 'image',
              data: image.dataUrl.slice(image.dataUrl.indexOf(',') + 1),
              mediaType: image.mediaType,
            });
          }
          if (webPdf) {
            if (typeof adapter.getWebPDFAttachment !== 'function') throw new Error('当前环境无法读取网页任务的 PDF 附件。');
            assistant.notice = '正在读取当前 PDF…';
            setStatus(assistant.notice);
            renderMessages();
            var file = await adapter.getWebPDFAttachment(attachmentKey);
            if (destroyed || generation !== contextGeneration) return;
            if (!file || file.type !== 'file' || file.mediaType !== 'application/pdf'
              || typeof file.name !== 'string' || !file.name.trim() || typeof file.data !== 'string' || !file.data.length) {
              throw new Error('未能读取完整的 PDF 附件，请重试。');
            }
            taskMessages.push(file);
          }
          var taskId = relayAdapter.enqueueTask({
            messages: taskMessages,
            meta: {
              title: context.title || '',
              provider: state.provider,
              question: clean,
              attachment_key: attachmentKey,
            },
          });
          if (webPdf) {
            assistant.webPdfRequested = true;
            refs.attachPdf.checked = false;
            assistant.notice = 'PDF 已读取，等待网页确认上传…';
          }
          pendingImage = null;
          renderImageChip();
          assistant.taskId = taskId;
          state.pendingTaskId = taskId;
          state.queueing = false;
          checkRelayCompletion(taskId);
          renderMessages();
        })
        .catch(function queueError(error) {
          if (destroyed || generation !== contextGeneration) return;
          state.queueing = false;
          var at = state.messages.indexOf(outgoing);
          if (at >= 0) state.messages.splice(at, 1);
          var assistantAt = state.messages.indexOf(assistant);
          if (assistantAt >= 0) state.messages.splice(assistantAt, 1);
          state.pendingTaskId = null;
          // Give the question back so a failed send never costs the typing.
          if (!refs.chatInput.value) refs.chatInput.value = clean;
          renderMessages();
          if (webPdf) setStatus('本次 PDF 消息发送失败。');
          setError(text(error && error.message, '消息发送失败。'));
        });
    }

    function sendViaAPI(prompt, context, assistant, outgoing, generation, image) {
      var config = apiConfig();
      if (!adapter || typeof adapter.callModelAPI !== 'function') {
        throw new Error('当前插件版本不支持 API 直连。');
      }
      if (!config || !config.baseUrl || !config.model) {
        throw new Error('API 未配置：请在插件设置中填写，或从 CC Switch 导入。');
      }
      // Preserve whole exchanges, with sources but without repeated task guides
      // or hidden thinking. Distillation uses this same history exactly once.
      var prior = boundedHistory(readingPairs(outgoing, assistant.distill), prompt,
        assistant.distill ? 250 : HISTORY_PAIR_LIMIT, false);
      if (assistant.distill && !prior.keptPairs) throw new Error('单轮对话过长，无法在预算内保留完整问答，请分段沉淀。');
      var history = prior.messages;
      assistant.contextNotice = prior.changed ? prior.notice : '';
      state.queueing = false;
      state.apiBusy = true;
      renderMessages();
      var thinking = '';
      var answer = '';
      var lastRender = 0;
      function applyDelta(delta) {
        if (destroyed || generation !== contextGeneration) return;
        if (delta && delta.type === 'thinking') thinking += String(delta.text || '');
        else answer += String((delta && delta.text) || '');
        assistant.content = (thinking ? '<think>' + thinking + '</think>\n' : '') + answer;
        var now = Date.now();
        if (now - lastRender > 150) {
          lastRender = now;
          renderMessages();
        }
      }
      var attachment = null;
      if (refs.attachPdf && refs.attachPdf.checked) {
        if (config.protocol !== 'anthropic') {
          assistant.pending = false;
          assistant.error = '附带全文 PDF 目前仅支持 Anthropic 兼容协议；请取消勾选或改用 Anthropic 端点。';
          state.apiBusy = false;
          renderMessages();
          return;
        }
        if (typeof adapter.getAttachmentBase64 !== 'function'
          || typeof adapter.getAttachmentMediaType !== 'function') {
          assistant.pending = false;
          assistant.error = '当前环境无法读取 PDF 附件。';
          state.apiBusy = false;
          renderMessages();
          return;
        }
        attachment = true; // resolved below before the request
      }
      var request = {
        messages: history,
        attachmentKey: attachment ? context.attachment_key : null,
        images: image ? [image] : [],
        onDelta: applyDelta,
      };
      apiAbort = typeof AbortController === 'function' ? new AbortController() : null;
      if (apiAbort) request.signal = apiAbort.signal;
      Promise.resolve()
        .then(function loadAttachment() {
          if (destroyed || generation !== contextGeneration) return null;
          if (!attachment) return null;
          return Promise.all([
            adapter.getAttachmentBase64(context.attachment_key),
            adapter.getAttachmentMediaType(context.attachment_key),
          ]).then(function loaded(parts) {
            return { base64: parts[0], mediaType: parts[1] };
          });
        })
        .then(function callModel(loaded) {
          if (destroyed || generation !== contextGeneration) return null;
          if (loaded) request.attachment = loaded;
          return adapter.callModelAPI(request);
        })
        .then(function finished(result) {
          if (destroyed || generation !== contextGeneration) return;
          apiAbort = null;
          thinking = (result && result.thinking) || thinking;
          answer = (result && result.text) || answer;
          assistant.content = ((thinking ? '<think>' + thinking + '</think>\n' : '') + answer)
            || 'API 返回了空回答。';
          assistant.pending = false;
          state.apiBusy = false;
          persistSession();
          renderMessages();
        })
        .catch(function apiError(error) {
          if (destroyed || generation !== contextGeneration) return;
          apiAbort = null;
          assistant.pending = false;
          assistant.error = text(error && error.message, 'API 调用失败。');
          state.apiBusy = false;
          renderMessages();
        });
    }

    function webConversationURL() {
      var base = PROVIDERS[state.provider].url;
      try {
        var saved = new view.URL(sessionMeta.aiUrl);
        if (saved.origin === new view.URL(base).origin) base = saved.href;
      } catch (_) { /* no matching saved conversation */ }
      return base.split('#')[0] + '#zra-connect=1';
    }

    async function checkUpdates(force) {
      if (destroyed || !adapter.checkUpdates || !updateApi || document.hidden) return;
      if (force) setText(refs.updateStatus, '正在检查更新…');
      try {
        var release = await adapter.checkUpdates(Boolean(force));
        if (destroyed) return;
        if (release.status === 'available' && release.notify) {
          updateApi.showNotice(refs.updateNotice, release, { kind: 'addon', open: function openUpdate(url) { adapter.openExternal(url); } });
          if (adapter.markUpdateNotified) adapter.markUpdateNotified(release.version);
        }
        if (force) setText(refs.updateStatus, release.status === 'unavailable' ? '暂时无法检查更新，请检查网络后重试。'
          : release.status === 'available' ? '有新版本可用。' : '已是当前 Zotero 可用的最新版本。');
      } catch (_) {
        if (!destroyed && force) setText(refs.updateStatus, '暂时无法检查更新，请稍后重试。');
      }
    }

    function openBrowserPage(url) {
      var generation = contextGeneration;
      var open = adapter && (adapter.openWebAI || adapter.openExternal);
      if (typeof open !== 'function') return Promise.reject(new Error('当前环境无法打开浏览器。'));
      return Promise.resolve().then(function launch() {
        if (destroyed || generation !== contextGeneration) return;
        return open.call(adapter, url);
      })
        .then(function opened(result) {
          if (destroyed || generation !== contextGeneration) return;
          var notice = text(result && result.message);
          setText(refs.browserNotice, notice);
          refs.browserNotice.hidden = !notice;
        }).catch(function openError(error) {
          if (destroyed || generation !== contextGeneration) return;
          throw error;
        });
    }

    function openWebAI() {
      setError('');
      if (isApiMode()) return;
      openBrowserPage(webConversationURL()).catch(function failed(error) {
        if (!destroyed) setError(text(error && error.message, '打开网页失败。'));
      });
    }

    function cancelPendingRelayTask() {
      stopCompletionCheck();
      var id = state.pendingTaskId;
      state.pendingTaskId = null;
      if (!id || typeof relayAdapter.cancelTask !== 'function') return;
      var message = findAssistantMessage(id);
      if (message) message.taskId = null;
      try { relayAdapter.cancelTask(id); } catch (_) { /* timeout remains the fallback */ }
    }

    function clearChat() {
      contextGeneration += 1;
      refs.attachPdf.checked = false;
      resetDeepParseUI();
      discardPendingImage();
      state.restoring = false;
      if (apiAbort) {
        try { apiAbort.abort(); } catch (_) { /* already settled */ }
        apiAbort = null;
      }
      state.queueing = false;
      state.apiBusy = false;
      cancelPendingRelayTask();
      state.messages = [];
      sessionMeta = { aiUrl: '', provider: '', updatedAt: '' };
      refs.webaiResume.hidden = true;
      // Drop the on-disk transcript too, or switching papers brings it back.
      var generation = contextGeneration;
      function clearFailed() {
        if (!destroyed && generation === contextGeneration) {
          setError('本机存档清空失败；重新打开文献后可重试清空。');
          setStatus('侧栏已清空，但本机存档未清除。');
        }
      }
      var clearing = null;
      if (state.context && state.context.item_key
        && adapter && typeof adapter.clearChatSession === 'function') {
        try { clearing = Promise.resolve(adapter.clearChatSession(state.context.item_key)); }
        catch (_) { clearing = Promise.resolve(false); }
      }
      setError('');
      renderMessages();
      if (!isApiMode()) {
        // Web pages keep their own conversation; only a fresh page truly resets it.
        setStatus('已清空本次记录（含本机存档）；网页 AI 中的旧对话仍在，点「打开网页」换一个新对话即可彻底重来。');
      }
      if (clearing) clearing.then(function cleared(ok) { if (ok === false) clearFailed(); }, clearFailed);
    }

    function runQuick(command) {
      var entry = QUICK_ACTIONS.find(function find(item) { return item[0] === command; });
      if (!entry) return;
      if (command === 'upload-material') {
        if (!isApiMode() && !refs.attachPdf.disabled) {
          refs.attachPdf.checked = true;
          refs.chatInput.focus();
        }
        return;
      }
      if (command === 'partial-summary' && !currentSelection()) {
        setError('请先在 PDF 中选中文本，再使用“部分总结”。');
        return;
      }
      if (command === 'distill') {
        runDistill();
        return;
      }
      if (command === 'deep-parse') {
        runDeepParse();
        return;
      }
      sendMessage(entry[2], { task: command, scopePage: Boolean(PAGE_SCOPED_COMMANDS[command]) });
    }

    /** Manual MinerU deep parse of the current paper (long-running). */
    function resetDeepParseUI() {
      if (state.deepTimer !== null && typeof view.clearInterval === 'function') {
        view.clearInterval(state.deepTimer);
      }
      state.deepTimer = null;
      state.deepParsing = false;
      if (refs.deepProgress) refs.deepProgress.hidden = true;
    }

    function runDeepParse() {
      if (destroyed || state.deepParsing) return;
      if (!state.context || !state.context.attachment_key) {
        setError('请先在 Zotero 中打开一篇 PDF 文献。');
        return;
      }
      if (!adapter || typeof adapter.deepParseWithMineru !== 'function') {
        setError('当前插件版本不支持深度解析。');
        return;
      }
      var attachmentKey = state.context.attachment_key;
      var generation = contextGeneration;
      state.deepParsing = true;
      setError('');
      renderControls();

      // Progress bar + elapsed timer: the first run can take minutes (model
      // load), so visible motion and a page counter matter for the wait.
      var startedAt = Date.now();
      var current = 0;
      var total = 0;
      var stage = '';
      var timer = null;
      function showProgress(label, fraction) {
        if (!refs.deepProgress) return;
        refs.deepProgress.hidden = false;
        setText(refs.deepProgressLabel, label);
        if (fraction === null) {
          refs.deepProgressFill.className = 'zrp-progress-fill zrp-indeterminate';
          refs.deepProgressFill.style.width = '';
        } else {
          refs.deepProgressFill.className = 'zrp-progress-fill';
          refs.deepProgressFill.style.width = Math.round(fraction * 100) + '%';
        }
      }
      function elapsedSeconds() {
        return Math.max(0, Math.round((Date.now() - startedAt) / 1000));
      }
      function tick() {
        if (destroyed || generation !== contextGeneration) return;
        var base = total > 0
          ? '解析中：第 ' + current + '/' + total + ' 页'
          : (stage || '加载模型与准备中');
        showProgress(base + ' · 已进行 ' + elapsedSeconds() + ' 秒', total > 0 ? current / total : null);
      }
      if (typeof view.setInterval === 'function') timer = view.setInterval(tick, 1000);
      state.deepTimer = timer;
      tick();
      function onProgress(info) {
        if (destroyed || generation !== contextGeneration) return;
        if (!isObject(info)) return;
        if (info.phase === 'parsing' && Number(info.total) > 0) {
          current = Math.max(0, Number(info.current) || 0);
          total = Math.max(current, Number(info.total));
          tick();
        } else if (info.phase === 'stage' && info.stage) {
          stage = String(info.stage);
          tick();
        } else if (info.phase === 'saving') {
          current = 0;
          total = 0;
          showProgress('解析完成，正在保存结果… · 已进行 ' + elapsedSeconds() + ' 秒', null);
        }
      }

      Promise.resolve()
        .then(function parse() {
          if (destroyed || generation !== contextGeneration) return null;
          return adapter.deepParseWithMineru(attachmentKey, onProgress);
        })
        .then(function done(result) {
          if (destroyed || generation !== contextGeneration) return;
          var stats = result && result.stats ? result.stats : {};
          setStatus((result && result.cached ? '本文献此前已深度解析（' : '深度解析完成（')
            + (stats.textPages || '?') + '/' + (stats.pageCount || '?') + ' 页含文本'
            + '，用时 ' + elapsedSeconds() + ' 秒）；后续提问将自动使用这份更完整的文本。');
        })
        .catch(function failed(error) {
          if (destroyed || generation !== contextGeneration) return;
          setError(text(error && error.message, '深度解析失败。'));
          setStatus('');
        })
        .finally(function settled() {
          // A departed paper may finish after the next paper starts parsing.
          // Release only this task's timer; never clear the new task's UI.
          if (timer !== null && typeof view.clearInterval === 'function') view.clearInterval(timer);
          if (destroyed || generation !== contextGeneration) return;
          resetDeepParseUI();
          renderControls();
        });
    }

    /** Distill the reading session into a markdown document via the AI. */
    function runDistill() {
      var exchanges = readingPairs(null, true).length;
      if (exchanges < 1) {
        setError('还没有可沉淀的对话：先就这篇文献提过至少一个问题。');
        return;
      }
      var title = (state.context && state.context.title) || '当前文献';
      sendMessage('请把本次阅读形成的理解整理为知识沉淀，标题使用“知识沉淀：' + title + '”。',
        { distill: true, task: 'distill' });
    }

    function navigateTo(attachmentKey, page) {
      if (!adapter || typeof adapter.navigate !== 'function') {
        setError('当前 PDF 不支持跳转。');
        return;
      }
      Promise.resolve(adapter.navigate(attachmentKey, Number(page))).catch(function navigationError(error) {
        setError(text(error && error.message, 'PDF 跳转失败。'));
      });
    }

    function openSettings() {
      if (!adapter || typeof adapter.openSettings !== 'function') return;
      Promise.resolve(adapter.openSettings()).catch(function settingsError(error) {
        setError(text(error && error.message, '打开设置失败。'));
      });
    }

    function onClick(event) {
      // Markdown links cannot navigate from a chrome document; open them
      // through Zotero.launchURL instead.
      var anchor = event.target && event.target.closest
        ? event.target.closest('a.zrp-md-link') : null;
      if (anchor) {
        event.preventDefault();
        var href = String(anchor.getAttribute('href') || '');
        if (/^https?:/i.test(href) && adapter && typeof adapter.openExternal === 'function') {
          try { adapter.openExternal(href); } catch (_) { /* leave the page alone */ }
        } else {
          setError('只支持打开 http(s) 链接。');
        }
        return;
      }
      var target = actionTarget(event.target, root);
      if (!target || destroyed) return;
      var action = target.getAttribute('data-zrp-action');
      if (action === 'quick') runQuick(target.getAttribute('data-command'));
      else if (action === 'webai-chat-send') sendMessage(refs.chatInput.value);
      else if (action === 'webai-open') openWebAI();
      else if (action === 'webai-clear') clearChat();
      else if (action === 'finish-partial') {
        var id = target.getAttribute('data-task-id');
        var message = findAssistantMessage(id);
        if (id !== state.pendingTaskId || !canKeepPartial(message)) return;
        var answer = relayAdapter.finishPartialTask(id);
        if (answer && answer.error === 'UNKNOWN_TASK') {
          // The relay has already pruned the closed record. Only the displayed snapshot remains.
          answer = { type: 'answer', id: id, text: message.content, keptPartial: true };
        }
        // A newly closed task notifies synchronously. Reconcile an already delivered answer locally.
        if (answer && state.pendingTaskId === id) onRelayEvent(answer);
      } else if (action === 'selection-clear') clearSelection();
      else if (action === 'navigate-selection') {
        navigateTo(target.getAttribute('data-attachment-key'), target.getAttribute('data-page'));
      } else if (action === 'distill-note') writeDistillNote(Number(target.getAttribute('data-message-index')));
      else if (action === 'distill-copy') copyDistillMarkdown(Number(target.getAttribute('data-message-index')));
      else if (action === 'webai-resume') resumeWebConversation();
      else if (action === 'image-remove') removePendingImage();
      else if (action === 'font-decrease') changeFontSize(-1);
      else if (action === 'font-increase') changeFontSize(1);
      else if (action === 'settings') openSettings();
      else if (action === 'check-updates') void checkUpdates(true);
    }

    function onChange(event) {
      if (event.target !== refs.webaiProvider) return;
      var next = event.target.value;
      if (refs.webaiProvider.disabled) {
        refs.webaiProvider.value = state.provider;
        return;
      }
      if (PROVIDERS[next]) {
        if (next !== state.provider) refs.attachPdf.checked = false;
        state.provider = next;
        if (rpcAdapter && typeof rpcAdapter.setProvider === 'function') {
          try { rpcAdapter.setProvider(next); } catch (_) { /* preference is best-effort */ }
        }
      }
      renderSession();
      renderMessages();
    }

    /** Ctrl+V with an image in the clipboard attaches it to the next send. */
    function onPaste(event) {
      if (destroyed || state.restoring || state.deepParsing || state.queueing || state.pendingTaskId || state.apiBusy) return;
      var clipboard = event.clipboardData;
      var items = clipboard && clipboard.items;
      if (!items || !items.length) return;
      for (var index = 0; index < items.length; index += 1) {
        var item = items[index];
        if (!item || item.kind !== 'file') continue;
        var file = item.getAsFile && item.getAsFile();
        if (!file) continue;
        var mediaType = String(file.type || '');
        if (!/^image\/(png|jpe?g|webp|gif)$/i.test(mediaType)) continue;
        event.preventDefault();
        if (file.size > MAX_IMAGE_BYTES) {
          setError('截图超过 4MB，请裁剪或换更小区域后重试。');
          return;
        }
        var FileReaderCtor = view.FileReader || FileReader;
        var reader = new FileReaderCtor();
        var imageGeneration = ++imageReadGeneration;
        state.imageReading = true;
        setStatus('正在读取截图…');
        renderControls();
        reader.onload = function loaded() {
          if (destroyed || imageGeneration !== imageReadGeneration) return;
          state.imageReading = false;
          pendingImage = {
            dataUrl: String(reader.result || ''),
            mediaType: mediaType,
            name: String(file.name || '剪贴板截图'),
          };
          setError('');
          renderImageChip();
          renderControls();
          setStatus('已附截图（' + pendingImage.name + '），将随下一条消息发送。');
        };
        reader.onerror = function failed() {
          if (destroyed || imageGeneration !== imageReadGeneration) return;
          state.imageReading = false;
          renderControls();
          setStatus('');
          setError('读取剪贴板图片失败。');
        };
        try { reader.readAsDataURL(file); } catch (_) { reader.onerror(); }
        return;
      }
    }

    function renderImageChip() {
      if (!refs.imageChip) return;
      refs.imageChip.hidden = !pendingImage;
      setText(refs.imageChipText, pendingImage
        ? '📷 已附截图：' + pendingImage.name + '（随下一条消息发送）'
        : '');
    }

    function discardPendingImage() {
      imageReadGeneration += 1;
      state.imageReading = false;
      pendingImage = null;
      renderImageChip();
    }

    function removePendingImage() {
      discardPendingImage();
      renderControls();
      setStatus('已移除截图。');
    }

    function onKeyDown(event) {
      if (event.target !== refs.chatInput) return;
      // IME composition (e.g. Chinese pinyin): Enter confirms the candidate,
      // it must not send the message.
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter' && !event.shiftKey && !(event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        sendMessage(refs.chatInput.value);
      }
    }

    buildUi();
    void checkUpdates(false);
    listen(document, 'visibilitychange', function visibleUpdateCheck() { void checkUpdates(false); });
    if (adapter.checkUpdates && typeof view.setInterval === 'function') {
      var updateTimer = view.setInterval(function dailyUpdateCheck() { void checkUpdates(false); }, 3600000);
      cleanups.push(function stopUpdateTimer() { view.clearInterval(updateTimer); });
    }
    if (adapter && typeof adapter.getFontSize === 'function') {
      try { state.fontSize = adapter.getFontSize() || 'm'; } catch (_) { state.fontSize = 'm'; }
    }
    if (rpcAdapter && typeof rpcAdapter.getProvider === 'function') {
      try {
        var savedProvider = rpcAdapter.getProvider();
        if (PROVIDERS[savedProvider]) state.provider = savedProvider;
      } catch (_) { /* keep the default provider */ }
    }
    refs.webaiProvider.value = state.provider;
    applyFontSize();
    refs.selection = root.querySelector('[data-testid="selection-card"]');
    listen(root, 'click', onClick);
    listen(root, 'change', onChange);
    listen(root, 'keydown', onKeyDown);
    listen(root, 'paste', onPaste);
    if (typeof relayAdapter.subscribe === 'function') {
      var sessionListener = function captureSession(event) {
        if (isObject(event) && event.type === 'session') onRelaySession(event);
      };
      cleanups.push(relayAdapter.subscribe(sessionListener));
      cleanups.push(relayAdapter.subscribe(onRelayEvent));
    }
    renderAll();

    function restoreSession(itemKey) {
      if (!adapter || typeof adapter.loadChatSession !== 'function') return;
      var generation = contextGeneration;
      state.restoring = true;
      Promise.resolve().then(function load() { return adapter.loadChatSession(itemKey); })
        .then(function accept(data) {
          if (destroyed || generation !== contextGeneration || !state.context || state.context.item_key !== itemKey) return;
          if (!data || !data.messages || !data.messages.length) return;
          sessionMeta.aiUrl = String(data.aiUrl || '');
          sessionMeta.updatedAt = String(data.updatedAt || '');
          state.messages = data.messages.map(function unpack(m) {
            var role = m.role === 'assistant' ? 'assistant' : 'user';
            return {
              role: role,
              content: role === 'assistant'
                ? stripWebAIInternalCitations(m.content) : String(m.content || ''),
              sourceContext: text(m.sourceContext),
              evidence: Array.isArray(m.evidence) ? m.evidence : [],
              contextNotice: text(m.contextNotice),
              distill: Boolean(m.distill),
              distillRequest: Boolean(m.distillRequest),
              timelineStar: Boolean(m.timelineStar),
            };
          });
          var turns = Math.floor(state.messages.length / 2);
          if (turns > 0) {
            setStatus('已恢复上次对话（约 ' + turns + ' 轮'
              + (sessionMeta.updatedAt ? '，' + String(sessionMeta.updatedAt).slice(0, 10) : '')
              + '）；直接提问即可继续。');
          }
          refs.webaiResume.hidden = isApiMode() || !sessionMeta.aiUrl;
          renderMessages();
        })
        .catch(function restoreError() { /* a broken session file is not fatal */ })
        .finally(function restored() {
          if (destroyed || generation !== contextGeneration) return;
          state.restoring = false;
          renderControls();
        });
    }

    return {
      setContext(nextContext) {
        var changed = !state.context || !nextContext
          || state.context.item_key !== nextContext.item_key
          || state.context.attachment_key !== nextContext.attachment_key
          || state.context.library_id !== nextContext.library_id;
        state.context = nextContext ? {
          item_key: nextContext.item_key,
          title: nextContext.title,
          attachment_key: nextContext.attachment_key,
          library_id: nextContext.library_id,
        } : null;
        if (!state.context) state.selection = null;
        else if (!state.selection || state.selection.attachment_key !== state.context.attachment_key) state.selection = null;
        if (changed) {
          contextGeneration += 1;
          refs.attachPdf.checked = false;
          state.selection = null;
          resetDeepParseUI();
          discardPendingImage();
          state.restoring = false;
          if (apiAbort) {
            try { apiAbort.abort(); } catch (_) { /* already settled */ }
            apiAbort = null;
          }
          state.apiBusy = false;
          state.queueing = false;
          cancelPendingRelayTask();
          state.messages = [];
          sessionMeta = { aiUrl: '', provider: '', updatedAt: '' };
          refs.webaiResume.hidden = true;
          if (state.context && state.context.item_key) {
            restoreSession(state.context.item_key);
          }
        }
        setError('');
        renderAll();
      },
      setSelection(nextSelection) {
        state.selection = nextSelection || null;
        renderSelection();
        renderControls();
      },
      focusQuestion() { refs.chatInput.focus(); },
      destroy() {
        if (timeline) timeline.destroy();
        if (renderThrottleTimer !== null && typeof view.clearTimeout === 'function') {
          view.clearTimeout(renderThrottleTimer);
        }
        renderThrottleTimer = null;
        messageDomCache.clear();
        resetDeepParseUI();
        discardPendingImage();
        destroyed = true;
        cancelPendingRelayTask();
        if (apiAbort) {
          try { apiAbort.abort(); } catch (_) { /* already settled */ }
          apiAbort = null;
        }
        cleanups.forEach(function cleanup(fn) { fn(); });
        if (root.parentNode) root.parentNode.removeChild(root);
      },
    };
  }

  global.ZoteroResearchPanel = { mount: mount };
})(this);
