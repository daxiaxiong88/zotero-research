const { test, expect } = require('@playwright/test');
const path = require('node:path');

const userscript = path.join(__dirname, '..', 'userscripts', 'zotero-research-webai.user.js');
const pdfBytes = Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\nsynthetic fixture\n%%EOF', 'latin1');
const tokenName = /^z[0-9a-f]{6}\.pdf$/;
const cases = [
  ['chatgpt.com', '<div contenteditable="true" id="prompt-textarea"></div>', 'id="composer-submit-button"', 'input'],
  ['gemini.google.com', '<rich-textarea><div contenteditable="true" class="textarea"></div></rich-textarea>', 'class="send-button"', 'paste'],
  ['chat.deepseek.com', '<textarea></textarea>', 'class="_52c986b"', 'drop'],
  ['www.kimi.com', '<div contenteditable="true"></div>', 'class="send-button-container"', 'paste'],
  ['claude.ai', '<div contenteditable="true"></div>', 'aria-label="Send message"', 'input'],
  ['aistudio.google.com', '<div class="text-wrapper"><textarea></textarea></div>', '', 'input'],
  ['aistudio.google.com', '<div class="text-wrapper"><textarea></textarea></div>', '', 'drop'],
];

function installPdfRelay({ name, data, mixed }) {
  const prompt = '阅读这份合成测试附件';
  const messages = [{ type: 'text', text: prompt }, { type: 'file', name, mediaType: 'application/pdf', data }];
  if (mixed) messages.push({ type: 'image', mediaType: 'image/png', data: btoa('fixture image') });
  const result = window.result = { files: [], sends: [], notices: [], errors: [] };
  const values = new Map();
  let task = { id: 'local-pdf-fixture', messages };
  window.retryPdf = id => { task = { id, messages }; };
  window.retryWithoutPdf = id => { task = { id, messages: [{ type: 'text', text: '本轮只发文字' }] }; };
  window.unsafeWindow = window;
  window.GM_getValue = (key, fallback) => values.get(key) ?? fallback;
  window.GM_setValue = (key, value) => values.set(key, value);
  window.GM_addValueChangeListener = window.GM_registerMenuCommand = window.GM_notification = () => {};
  window.GM_info = { script: { version: 'fixture' } };
  window.GM_xmlhttpRequest = options => {
    const payload = JSON.parse(options.data);
    let body = {};
    if (payload.action === 'connect') body = { status: 'connected' };
    if (payload.action === 'poll') { body = { task }; task = null; }
    if (payload.notice) result.notices.push(payload.notice);
    if (payload.failed) result.errors.push(payload.failed);
    // Empty long polls must yield so the browser can observe a terminal failure.
    const delay = payload.action === 'poll' && !body.task ? 100 : 0;
    const timer = setTimeout(() => options.onload({ status: 200, responseText: JSON.stringify(body) }), delay);
    return { abort() { clearTimeout(timer); } };
  };
}

for (const [host, editor, button, channel, retry] of [...cases, [...cases[0], true]]) {
  const title = retry ? 'a deselected PDF cannot leak from a failed upload into the retry'
    : host + ' receives the PDF through ' + channel + ' before sending';
  test(title, async ({ page, context }) => {
    const mixed = host === 'gemini.google.com';
    const upload = channel === 'input' ? '<input type="file" accept=".pdf,application/pdf">' : '';
    const html = '<!doctype html><meta charset="utf-8"><main></main><form>'
      + '<input type="file" accept="image/*">' + upload + '<div id="cards"></div>' + editor
      + '<ms-run-button><button type="button" ' + button + '>Send</button></ms-run-button></form>';
    await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: html }));
    await page.goto('https://' + host + '/');
    await page.evaluate(installPdfRelay, { name: '示例 (1).pdf', data: pdfBytes.toString('base64'), mixed });
    await page.evaluate(({ channel, retry }) => {
      const result = window.result;
      const cards = document.querySelector('#cards');
      const editor = document.querySelector('textarea,[contenteditable]');
      const receive = async (file, via) => {
        if (file.type === 'image/png') {
          const preview = new Image();
          preview.src = 'data:image/png;base64,iVBORw0KGgo=';
          cards.append(preview);
          return;
        }
        result.files.push({ via, name: file.name, type: file.type, bytes: Array.from(new Uint8Array(await file.arrayBuffer())) });
        const host = location.hostname;
        const card = document.createElement(host === 'gemini.google.com' ? 'uploader-file-preview'
          : host === 'aistudio.google.com' ? 'ms-file-chip' : 'div');
        if (host === 'claude.ai') card.dataset.testid = 'file-thumbnail';
        if (host === 'chatgpt.com') card.className = 'group/attachment';
        if (host === 'www.kimi.com') card.dataset.filename = file.name;
        if (host === 'chat.deepseek.com') card.className = 'file-info';
        const label = document.createElement('span');
        label.title = file.name; label.textContent = '示例…';
        const progress = document.createElement('progress');
        card.append(label, progress);
        cards.append(card);
        if (retry) { progress.replaceWith('Upload failed'); }
        else { setTimeout(() => progress.remove(), 950); }
      };
      for (const input of document.querySelectorAll('input[type=file]')) {
        input.addEventListener('change', () => { if (input.files.length) void receive(input.files[0], 'input'); });
      }
      editor.addEventListener('paste', event => {
        const file = event.clipboardData.files[0];
        if (file) {
          if (channel === 'paste') { event.preventDefault(); void receive(file, 'paste'); }
        } else {
          event.preventDefault();
          editor.textContent = event.clipboardData.getData('text/plain');
        }
      });
      editor.addEventListener('dragover', event => event.preventDefault());
      editor.addEventListener('drop', event => {
        event.preventDefault();
        void receive(event.dataTransfer.files[0], 'drop');
      });
      document.querySelector('button').addEventListener('click', () => {
        result.sends.push({ prompt: editor.value ?? editor.textContent, pending: !!cards.querySelector('progress'),
          images: cards.querySelectorAll('img').length, pdfs: cards.querySelectorAll('span[title]').length });
        editor.value = editor.textContent = '';
        document.querySelector('main').innerHTML = '<user-query><user-query-content>阅读附件</user-query-content></user-query>';
      });
    }, { channel, retry });
    await page.addScriptTag({ path: userscript });
    await expect.poll(() => page.evaluate(() => result.sends.length + result.errors.length), { timeout: 24000 }).toBe(1);
    if (retry) {
      await expect.poll(() => page.evaluate(() => result.errors[0])).toMatch(/上传失败/);
      await page.evaluate(() => retryWithoutPdf('retry-with-card'));
      await expect.poll(() => page.evaluate(() => result.errors[1])).toMatch(/手动移除.*重新加载/);
      // Move the card out of the draft. The native picker still holds its FileList.
      await page.evaluate(() => document.querySelector('main').append(document.querySelector('#cards').firstChild));
      await page.evaluate(() => retryWithoutPdf('retry-with-file'));
      await expect.poll(() => page.evaluate(() => result.errors[2])).toMatch(/手动移除/);
      expect(await page.evaluate(() => document.querySelector('input[accept^=".pdf"]').files.length)).toBe(1);
      expect(await page.evaluate(() => result.sends)).toEqual([]);
      expect(await page.locator('#prompt-textarea').textContent()).toBe('');
      await page.locator('input[accept^=".pdf"]').setInputFiles([]);
      await page.evaluate(() => retryWithoutPdf('retry-after-removal'));
      await expect.poll(() => page.evaluate(() => result.sends)).toEqual([
        { prompt: '本轮只发文字', pending: false, images: 0, pdfs: 0 },
      ]);
      expect(await page.evaluate(() => result.files.length)).toBe(1);
      return;
    }
    const result = await page.evaluate(() => window.result);
    expect(result.errors).toEqual([]);
    const name = ['gemini.google.com', 'chat.deepseek.com'].includes(host) ? expect.stringMatching(tokenName) : '示例 (1).pdf';
    expect(result.files).toEqual([{ via: channel, name, type: 'application/pdf', bytes: [...pdfBytes] }]);
    expect(result.sends).toEqual([{ prompt: '阅读这份合成测试附件', pending: false, images: mixed ? 1 : 0, pdfs: 1 }]);
    expect(result.notices).toEqual(['正在上传 PDF…', '已确认本轮 PDF 文件卡。', 'PDF 已就绪。']);
  });
}

const geminiPdfName = 'An all-in-one seismic phase picking, location, and association network for multi-task multi-station earthquake monitoring.pdf';
for (const conflictingDescription of [false, true]) {
  const title = conflictingDescription ? 'rejects a conflicting full filename without uploading again'
    : 'sends once after a width-limited sibling card finishes uploading without hover';
  test('Gemini PDF card ' + title, async ({ page, context }) => {
    // Old clients try paste and then drop, spending up to 15 seconds on each.
    test.setTimeout(50000);
    const html = '<!doctype html><meta charset="utf-8"><main></main><input-area-v2>'
      + '<div class="input-area"><rich-textarea><div contenteditable="true" class="textarea"></div></rich-textarea>'
      + '<button type="button" class="send-button">发送</button></div></input-area-v2>';
    await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: html }));
    await page.goto('https://gemini.google.com/app');
    await page.evaluate(installPdfRelay, { name: geminiPdfName, data: pdfBytes.toString('base64') });
    await page.evaluate(({ conflictingDescription }) => {
      window.__ZRA_TEST__ = {};
      const result = window.result;
      result.hovers = 0;
      const editor = document.querySelector('[contenteditable]');
      const inputArea = document.querySelector('.input-area');
      const receive = (file, via) => {
        result.files.push({ via, name: file.name, type: file.type });
        const card = document.createElement('div');
        card.innerHTML = '<div></div>'
          + '<span>PDF</span><button type="button" aria-label="移除文件">×</button><progress></progress>';
        // The long source title overflows this tile. The new seven-character stem fits.
        const stem = file.name.replace(/\.pdf$/i, '');
        for (const part of stem.length > 22 ? [stem.slice(0, 10), '...', stem.slice(-10)] : [stem]) {
          const span = document.createElement('span');
          span.textContent = part;
          card.firstChild.append(span);
        }
        const fullName = conflictingDescription ? stem + ' (1).pdf' : file.name;
        if (conflictingDescription) {
          const description = document.createElement('div');
          description.hidden = true;
          description.id = 'description-' + result.files.length;
          description.textContent = fullName;
          document.body.append(description);
          card.setAttribute('aria-describedby', description.id);
        }
        const reveal = () => {
          result.hovers++;
          if (document.querySelector('[role="tooltip"]')) return;
          const tooltip = document.createElement('div');
          tooltip.setAttribute('role', 'tooltip');
          tooltip.textContent = fullName;
          document.body.append(tooltip);
        };
        for (const event of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter']) {
          card.addEventListener(event, reveal, true);
        }
        inputArea.before(card);
        const progress = card.querySelector('progress');
        setTimeout(() => progress.remove(), 3000);
      };
      editor.addEventListener('paste', event => {
        event.preventDefault();
        const files = event.clipboardData.files;
        if (files.length) {
          for (const file of files) receive(file, 'paste');
        } else {
          editor.textContent = event.clipboardData.getData('text/plain');
        }
      });
      document.addEventListener('drop', event => {
        event.preventDefault();
        for (const file of event.dataTransfer.files) receive(file, 'drop');
      });
      document.querySelector('.send-button').addEventListener('click', () => {
        result.sends.push({ prompt: editor.textContent, pending: !!document.querySelector('input-area-v2 progress') });
        editor.textContent = '';
        document.querySelector('main').innerHTML = '<user-query><user-query-content>阅读附件</user-query-content></user-query>';
      });
    }, { conflictingDescription });
    await page.addScriptTag({ path: userscript });
    await expect.poll(() => page.evaluate(() => result.files.length)).toBe(1);
    const receipt = await page.evaluate(() => result.files[0]);
    expect(await page.evaluate(() => result.sends)).toEqual([]);
    await expect.poll(() => page.evaluate(() =>
      result.errors[0] || window.__ZRA_TEST__.connector?.lastTask?.sendAcknowledged
    ), { timeout: 42000 }).toBeTruthy();
    const result = await page.evaluate(() => window.result);
    if (conflictingDescription) {
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toMatch(/附件|PDF/);
      expect(result.sends).toEqual([]);
    } else {
      expect(result.errors).toEqual([]);
      expect(result.sends).toEqual([{ prompt: '阅读这份合成测试附件', pending: false }]);
    }
    expect(result.files).toEqual([receipt]);
    expect(result.hovers).toBe(0);
    expect(receipt).toEqual({ via: 'paste', name: expect.stringMatching(tokenName), type: 'application/pdf' });
  });
}

// The tray is a sibling of the entire editor row, including its send control.
// The rendered card exposes no hidden filename or accessibility label.
async function openDraft(page, context, provider, scenario) {
  const gemini = provider === 'Gemini';
  const editor = gemini
    ? '<rich-textarea><div contenteditable="true" class="textarea"></div></rich-textarea>'
    : '<textarea></textarea>';
  const root = gemini ? 'input-area-v2' : 'div';
  const html = '<!doctype html><meta charset="utf-8"><main></main><' + root + '>'
    + '<div id="tray"></div><div class="' + (gemini ? 'input-area' : '_77ab') + '">'
    + '<input type="file" accept=".pdf" hidden>' + editor
    + '<button type="button" class="' + (gemini ? 'send-button' : '_52c986b') + '">'
    + '<svg width="16" height="16"><path d="M2 14L8 2l6 12"/></svg></button></div></' + root + '>';
  await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: html }));
  await page.goto(gemini ? 'https://gemini.google.com/app' : 'https://chat.deepseek.com/');
  await page.evaluate(installPdfRelay, { name: geminiPdfName, data: pdfBytes.toString('base64') });
  await page.evaluate(({ gemini, scenario }) => {
    const tray = document.querySelector('#tray');
    const picker = document.querySelector('input[type=file]');
    const editor = document.querySelector('textarea,[contenteditable]');
    const send = document.querySelector('button');
    let unknown = scenario === 'unknown';
    function appendCard(name, pending) {
      const card = document.createElement('div');
      const label = document.createElement('div');
      const status = document.createElement('div');
      // DeepSeek shows only the beginning of the filename. All six token digits fit.
      const stem = name.replace(/\.pdf$/i, '');
      label.textContent = gemini ? (stem.length > 16 ? stem.slice(0, 15) + '…' : stem) : name.slice(0, 7);
      status.textContent = gemini ? 'PDF' : pending ? '上传中...' : 'PDF 5.8MB';
      const action = document.createElement('div');
      action.innerHTML = '<svg width="16" height="16"><path stroke="currentColor" d="M3 3l10 10M13 3L3 13"/></svg>';
      action.addEventListener('click', () => card.remove());
      if (gemini) {
        const header = document.createElement('div');
        header.append(status, action);
        card.append(header, label);
      } else {
        card.append(label, status, action);
      }
      tray.append(card);
      if (!gemini && pending) setTimeout(() => { status.textContent = 'PDF 5.8MB'; }, 3500);
    }
    if (scenario === 'stale') {
      // Identical leftovers from repeated deliveries of the old long filename.
      appendCard('An all-in-one seismic phase picking.pdf', false);
      appendCard('An all-in-one seismic phase picking.pdf', false);
      retryWithoutPdf('text-only-with-stale-cards');
    }
    function receive(files, via) {
      for (const file of files) {
        const receipt = { via, name: file.name, type: file.type };
        result.files.push(receipt);
        file.arrayBuffer().then(bytes => { receipt.bytes = Array.from(new Uint8Array(bytes)); });
        if (scenario.startsWith('native-')) {
          const tile = document.createElement('uploader-file-preview');
          tile.className = 'file-preview-chip';
          tile.style.cssText = 'display:inline-block;width:120px;height:90px';
          tile.innerHTML = '<button aria-label="移除附件">×</button><div class="upload-spinner" aria-hidden="true"></div>';
          tray.append(tile);
          const hint = document.createElement('div');
          hint.id = 'file-hint';
          hint.setAttribute('role', 'tooltip');
          hint.textContent = scenario.endsWith('wrong') ? 'another-paper.pdf' : file.name;
          if (scenario.includes('hover')) {
            tile.addEventListener('mouseenter', () => setTimeout(() => {
              const box = tile.getBoundingClientRect();
              hint.style.cssText = 'position:fixed;left:' + box.left + 'px;top:' + (box.bottom + 5) + 'px';
              document.body.append(hint);
            }, 180), { once: true });
          } else {
            document.body.append(hint);
            if (scenario !== 'native-unlinked') tile.firstChild.setAttribute('aria-describedby', hint.id);
          }
          setTimeout(() => {
            tile.lastChild.remove();
            if (!scenario.includes('hover')) tile.insertAdjacentHTML('beforeend', '<span>PDF</span>');
          }, scenario === 'native-slow' ? 17500 : 2500);
        } else if (unknown) {
          const card = document.createElement('div');
          card.textContent = '文档';
          tray.append(card);
        } else {
          appendCard(file.name, true);
        }
      }
    }
    // Chromium shares this FileList with the DataTransfer used by later channels.
    // Keep it intact so each fallback can really deliver the same File.
    picker.addEventListener('change', () => receive(picker.files, 'picker'));
    editor.addEventListener('paste', event => {
      event.preventDefault();
      if (event.clipboardData.files.length) receive(event.clipboardData.files, 'paste');
      else if (gemini) editor.textContent = event.clipboardData.getData('text/plain');
    });
    document.addEventListener('dragover', event => event.preventDefault());
    document.addEventListener('drop', event => {
      event.preventDefault();
      receive(event.dataTransfer.files, 'drop');
    });
    send.addEventListener('click', () => {
      const prompt = editor.value ?? editor.textContent;
      result.sends.push({ prompt, cards: tray.childElementCount,
        pending: tray.textContent.includes('上传中') || !!tray.querySelector('.upload-spinner') });
      const turn = document.createElement(gemini ? 'user-query' : 'div');
      if (gemini) turn.append(document.createElement('user-query-content'));
      else turn.className = '_4f9bf79';
      (turn.firstChild || turn).textContent = prompt;
      document.querySelector('main').append(turn);
      editor.value = editor.textContent = '';
    });
    editor.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send.click(); }
    });
    window.retryAfterRemoval = () => {
      tray.replaceChildren();
      picker.value = '';
      unknown = false;
      retryPdf('same-document-second-task');
    };
  }, { gemini, scenario });
  await page.addScriptTag({ path: userscript });
}

for (const scenario of ['native-slow', 'native-unlinked', 'native-wrong', 'native-hover', 'native-hover-wrong']) {
  test('Gemini icon-only PDF preview ' + scenario, async ({ page, context }) => {
    test.setTimeout(50000);
    await openDraft(page, context, 'Gemini', scenario);
    await expect.poll(() => page.evaluate(() => result.sends.length + result.errors.length), { timeout: 40000 }).toBe(1);
    const result = await page.evaluate(() => window.result);
    expect(result.files).toHaveLength(1);
    if (scenario.endsWith('wrong')) {
      expect(result.sends).toEqual([]);
      expect(result.errors[0]).toMatch(/PDF|附件/);
    } else {
      expect(result.errors).toEqual([]);
      expect(result.sends).toEqual([{ prompt: '阅读这份合成测试附件', cards: 1, pending: false }]);
    }
  });
}

for (const provider of ['Gemini', 'DeepSeek']) {
  for (const [scenario, behavior] of [
    ['ready', 'sends once with the matching sibling card ready'],
    ['unknown', 'stops after one unconfirmed delivery and uses a fresh name on retry'],
    ['stale', 'blocks two existing draft cards before transferring or sending'],
  ]) {
    test(provider + ' PDF ' + behavior, async ({ page, context }) => {
      test.setTimeout(85000);
      await openDraft(page, context, provider, scenario);
      const terminalCount = () => page.evaluate(() => result.sends.length + result.errors.length);
      // Allow the old implementation to exhaust all three 15-second channel waits.
      await expect.poll(terminalCount, { timeout: 60000 }).toBe(1);
      const first = await page.evaluate(() => result);
      if (scenario === 'stale') {
        const staleError = expect.stringMatching(/草稿|移除|遗留/);
        expect(first).toMatchObject({ files: [], sends: [], errors: [staleError] });
        await page.evaluate(() => retryPdf('new-pdf-with-stale-cards'));
        await expect.poll(terminalCount, { timeout: 20000 }).toBe(2);
        expect(await page.evaluate(() => result)).toMatchObject({ files: [], sends: [], errors: [staleError, staleError] });
        await expect(page.locator('#tray > div')).toHaveCount(2);
        return;
      }
      const receipt = { via: expect.stringMatching(/^(picker|paste|drop)$/), name: expect.stringMatching(tokenName),
        type: 'application/pdf', bytes: [...pdfBytes] };
      const sent = { prompt: '阅读这份合成测试附件', cards: 1, pending: false };
      if (scenario === 'ready') {
        expect(first.errors).toEqual([]);
        expect(first.sends).toEqual([sent]);
        expect(first.files).toEqual([receipt]);
        return;
      }
      expect(first.sends).toEqual([]);
      expect(first.errors).toEqual([expect.stringMatching(/PDF|附件/)]);
      expect(first.files.map(file => file.via), 'transports that delivered the unconfirmed PDF').toHaveLength(1);
      expect(first.files).toEqual([receipt]);
      await page.evaluate(() => retryAfterRemoval());
      await expect.poll(terminalCount, { timeout: 20000 }).toBe(2);
      const second = await page.evaluate(() => result);
      expect(second.errors).toEqual(first.errors);
      expect(second.sends).toEqual([sent]);
      expect(second.files).toEqual([first.files[0], receipt]);
      expect(second.files[1].name).not.toBe(first.files[0].name);
    });
  }
}
