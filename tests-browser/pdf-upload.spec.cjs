const { test, expect } = require('@playwright/test');
const path = require('node:path');

const userscript = path.join(__dirname, '..', 'userscripts', 'zotero-research-webai.user.js');
const cases = [
  ['chatgpt.com', '<div contenteditable="true" id="prompt-textarea"></div>', 'id="composer-submit-button"', 'input'],
  ['gemini.google.com', '<rich-textarea><div contenteditable="true" class="textarea"></div></rich-textarea>', 'class="send-button"', 'paste'],
  ['chat.deepseek.com', '<textarea></textarea>', 'class="_52c986b"', 'drop'],
  ['www.kimi.com', '<div contenteditable="true"></div>', 'class="send-button-container"', 'paste'],
  ['claude.ai', '<div contenteditable="true"></div>', 'aria-label="Send message"', 'input'],
  ['aistudio.google.com', '<div class="text-wrapper"><textarea></textarea></div>', '', 'input'],
];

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
    await page.evaluate(({ channel, mixed, retry }) => {
      const name = '示例 (1).pdf', bytes = '%PDF-1.4\nsynthetic fixture\n%%EOF';
      const prompt = '阅读这份合成测试附件';
      const messages = [{ type: 'text', text: prompt }, { type: 'file', name, mediaType: 'application/pdf', data: btoa(bytes) }];
      if (mixed) messages.push({ type: 'image', mediaType: 'image/png', data: btoa('fixture image') });
      const result = window.result = { files: [], sends: [], notices: [], errors: [] };
      const values = new Map();
      let task = { id: 'local-pdf-fixture', messages };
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
        queueMicrotask(() => options.onload({ status: 200, responseText: JSON.stringify(body) }));
        return { abort() {} };
      };

      const cards = document.querySelector('#cards');
      const editor = document.querySelector('textarea,[contenteditable]');
      const receive = async (file, via) => {
        if (file.type === 'image/png') {
          const preview = new Image();
          preview.src = 'data:image/png;base64,iVBORw0KGgo=';
          cards.append(preview);
          return;
        }
        result.files.push({ via, name: file.name, type: file.type, bytes: await file.text() });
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
    }, { channel, mixed, retry });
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
    expect(result.files).toEqual([{ via: channel, name: '示例 (1).pdf', type: 'application/pdf', bytes: '%PDF-1.4\nsynthetic fixture\n%%EOF' }]);
    expect(result.sends).toEqual([{ prompt: '阅读这份合成测试附件', pending: false, images: mixed ? 1 : 0, pdfs: 1 }]);
    expect(result.notices).toEqual(['正在上传 PDF…', '已确认本轮 PDF 文件卡。', 'PDF 已就绪。']);
  });
}
