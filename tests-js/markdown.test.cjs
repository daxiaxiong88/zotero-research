const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const markdown = require('../addon/content/markdown.js');
const dom = new JSDOM('<!doctype html><body></body>');
const doc = dom.window.document;

function render(text) {
  const fragment = markdown.renderMarkdown(doc, text);
  const container = doc.createElement('div');
  container.appendChild(fragment);
  return container;
}

test('splitThinking separates closed and unclosed think blocks', () => {
  assert.deepEqual(markdown.splitThinking('<think>推理</think>\n答案'), {
    think: '推理',
    answer: '答案',
  });
  assert.deepEqual(markdown.splitThinking('前文 <think>还在想'), {
    think: '还在想',
    answer: '前文',
  });
  assert.deepEqual(markdown.splitThinking('没有思考标签'), {
    think: '',
    answer: '没有思考标签',
  });
});

test('splitThinking preserves literal tags in code, including unfinished fences', () => {
  for (const source of [
    '示例 `<think>` 之后仍是正文',
    '示例 ``a`<think>`` 后文',
    '````md\r\n```\r\n<think>示例</think>\r\n````\r\n正文',
    '~~~xml\n<think>\n仍在输出代码',
  ]) {
    assert.deepEqual(markdown.splitThinking(source), { think: '', answer: source });
  }
});

test('splitThinking collects multiple blocks and ignores code closers while streaming', () => {
  const source = '前<think>一 `</think>` 继续</think>中<think>二</think>后<think>三';
  assert.deepEqual(markdown.splitThinking(source), { think: '一 `</think>` 继续\n\n二\n\n三', answer: '前中后' });
  const fenced = '~~~xml\n</think>\n~~~';
  assert.deepEqual(markdown.splitThinking('<think>\n' + fenced + '\n</think>正文'),
    { think: fenced, answer: '正文' });
});

test('legacy wrappers may touch the first or last fence of a thought', () => {
  const fenced = '```xml\n</think>\n```';
  for (const think of [fenced, '说明\n' + fenced]) {
    assert.deepEqual(markdown.splitThinking('<think>' + think + '</think>\n正文'), { think, answer: '正文' });
  }
});

test('renders headings, lists, bold and inline code', () => {
  const container = render('# 标题\n\n- 项目 **重点**\n- `code`\n\n普通段落');
  assert.equal(container.querySelector('h2').textContent, '标题');
  const items = container.querySelectorAll('.zrp-md-list li');
  assert.equal(items.length, 2);
  assert.equal(items[0].querySelector('strong').textContent, '重点');
  assert.equal(items[1].querySelector('code').textContent, 'code');
  assert.ok(container.querySelector('.zrp-md-p'));
});

test('renders fenced code blocks literally', () => {
  const container = render('说明\n\n```python\nx = "<img src=x>"\n```\n\n结束');
  const code = container.querySelector('.zrp-md-codeblock');
  assert.equal(code.textContent, 'x = "<img src=x>"');
  assert.equal(container.querySelectorAll('.zrp-md-p').length, 2);
});

test('a code fence needs a matching marker of sufficient length on its own line', () => {
  const code = '```js\nx\n```\n````suffix\n~~~';
  const result = render('````md\n' + code + '\n`````\n后文');
  assert.equal(result.querySelector('pre code').textContent, code);
  assert.equal(result.querySelector('p')?.textContent, '后文');
});

test('escaped backticks cannot start a code span or consume real code', () => {
  const result = render('文字 \\` 和 `x` 还有 $y$');
  assert.equal(result.querySelector('code')?.textContent, 'x');
  assert.match(result.textContent, /` 和 x/);
  assert.equal(result.querySelector('annotation')?.textContent, 'y');
});

test('a trailing backslash in code does not escape the closing run or mask adjacent text', () => {
  const paths = '`C:\\` | ``D:\\``';
  const table = render('C | D\n--- | ---\n' + paths);
  assert.deepEqual(Array.from(table.querySelectorAll('td code'), el => el.textContent), ['C:\\', 'D:\\']);
  assert.deepEqual(markdown.splitThinking('`C:\\`<think>real</think>`D:\\`'),
    { think: 'real', answer: '`C:\\``D:\\`' });
  const literal = '``a\\`<think>code</think>``';
  assert.deepEqual(markdown.splitThinking(literal), { think: '', answer: literal });
});

test('renders markdown tables', () => {
  const container = render('| 方法 | Acc |\n| --- | --- |\n| A | 0.9 |\n| B | 0.8 |');
  const table = container.querySelector('.zrp-md-table');
  assert.equal(table.querySelectorAll('th').length, 2);
  assert.equal(table.querySelectorAll('td').length, 4);
  assert.equal(table.querySelectorAll('td')[0].textContent, 'A');
});

test('tables keep escaped and code pipes in their cells, including at row boundaries', () => {
  const table = render('| a\\|b | sample |\n| --- | --- |\n'
    + '| a\\|b | `x|y` |\n'
    + '``a`|b`` | ends\\|\n'
    + '```a|b``` | d\n'
    + '| `unfinished | still here |').querySelector('table');
  assert.deepEqual(Array.from(table.querySelectorAll('th'), th => th.textContent), ['a|b', 'sample']);
  assert.deepEqual(Array.from(table.querySelectorAll('td'), td => td.textContent),
    ['a|b', 'x|y', 'a`|b', 'ends|', 'a|b', 'd', '`unfinished', 'still here']);
  assert.deepEqual(Array.from(table.querySelectorAll('code'), code => code.textContent), ['x|y', 'a`|b', 'a|b']);
});

test('tables require actual column breaks and a complete matching divider', () => {
  for (const source of ['a | b\n--- | --- | ---', 'a | b\n--- | :', '`a|b`\n|---|', 'a\\|b\n|---|']) {
    assert.equal(render(source).querySelector('table'), null, source);
  }
});

test('a borderless table can follow prose and stops at new blocks or literal pipes', () => {
  for (const [tail, tag] of [['# C | D', 'h2'], ['- C | D', 'ul'], ['> C | D', 'blockquote'],
    ['正文 `C|D`', 'p'], ['正文 $P(A|B)$', 'p'], ['正文 C\\|D', 'p']]) {
    const result = render('导语\nA | B\n:--- | ---:\n甲 | 乙\n' + tail);
    assert.equal(result.firstElementChild.textContent, '导语');
    assert.equal(result.querySelectorAll('tbody tr').length, 1, tail);
    assert.equal(result.lastElementChild.localName, tag, tail);
  }
});

test('wide table rows keep extra cells and short rows still align with the header', () => {
  const table = render('A | B\n--- | ---\n1 | 2 | **three** | four\n| only |').querySelector('table');
  const rows = table.querySelectorAll('tbody tr');
  assert.deepEqual(Array.from(rows[0].cells, td => td.textContent), ['1', '2', 'three', 'four']);
  assert.equal(rows[0].querySelector('strong').textContent, 'three');
  assert.deepEqual(Array.from(rows[1].cells, td => td.textContent), ['only', '']);
});

test('even backslashes leave the table delimiter active and formula pipes stay literal', () => {
  const table = render('| A | B |\n| --- | --- |\n| path\\\\| $P(A|B)$ |').querySelector('table');
  assert.equal(table.querySelectorAll('td').length, 2);
  assert.equal(table.querySelector('td').textContent, 'path\\\\');
  assert.equal(table.querySelector('td + td annotation')?.textContent, 'P(A|B)');
});

test('code and math stay intact inside emphasis, strikethrough and link labels', () => {
  const result = render('**use `a**b` and $x*y$** *try `a*b` with \\(x\\)* '
    + '~~omit `a~~b` and $y$~~ [see `a]b` and $f[x]$](https://example.org/paper)');
  for (const [tag, code, formula] of [
    ['strong', 'a**b', 'x*y'], ['em', 'a*b', 'x'], ['del', 'a~~b', 'y'], ['a', 'a]b', 'f[x]'],
  ]) {
    assert.equal(result.querySelector(tag + ' code')?.textContent, code);
    assert.equal(result.querySelector(tag + ' math annotation')?.textContent, formula);
  }
  assert.equal(result.querySelector('a.zrp-md-link').getAttribute('href'), 'https://example.org/paper');
});

test('bold and italic can nest in either direction around code or math', () => {
  const result = render('**外层 *内层 `x`* 结尾** 和 *外层 **内层 $y$** 结尾* 与 ***双重***');
  assert.equal(result.querySelector('strong em code')?.textContent, 'x');
  assert.equal(result.querySelector('em strong annotation')?.textContent, 'y');
  assert.ok(Array.from(result.querySelectorAll('strong em, em strong')).some(el => el.textContent === '双重'));
  assert.doesNotMatch(result.textContent, /\*/);
});

test('combined formatting keeps the link clickable and the code and math inside it', () => {
  const result = render('**[~~`old`~~ $x$](https://example.org)** and [](https://example.net)');
  const link = result.querySelector('strong a');
  assert.equal(link?.getAttribute('href'), 'https://example.org');
  assert.equal(link.querySelector('del code').textContent, 'old');
  assert.equal(link.querySelector('math annotation').textContent, 'x');
  assert.equal(result.querySelector('p > a').textContent, 'https://example.net');
});

test('inline code stays literal and unsafe link destinations never become anchors', () => {
  const result = render('**`$x$ [link](https://example.org) <img src=x>`** '
    + '[`label` $z$](javascript:alert(1)) [`<script>`](https://example.org)');
  assert.equal(result.querySelector('strong code')?.textContent, '$x$ [link](https://example.org) <img src=x>');
  assert.equal(result.querySelector('strong math, img, script'), null);
  assert.deepEqual(Array.from(result.querySelectorAll('a'), a => a.getAttribute('href')), ['https://example.org']);
  assert.equal(result.querySelector('a code').textContent, '<script>');
});

test('unfinished inline delimiters keep the streamed text and the next complete link', () => {
  const prefix = '[x](https://'.repeat(4000) + '\\('.repeat(4000);
  const result = render(prefix + '[paper](https://example.org/a(b))');
  assert.equal(result.querySelector('a')?.getAttribute('href'), 'https://example.org/a(b)');
  assert.equal(result.textContent, prefix + 'paper');
});

test('links render only for http(s) with plain labels', () => {
  const container = render('见 [论文](https://example.com/a?b=1) 和 [危险](javascript:alert(1))');
  const links = container.querySelectorAll('a.zrp-md-link');
  assert.equal(links.length, 1);
  assert.equal(links[0].getAttribute('href'), 'https://example.com/a?b=1');
  assert.equal(links[0].textContent, '论文');
  assert.match(container.textContent, /\[危险\]/);
});

test('hostile markup stays literal text', () => {
  const container = render('<img src=x onerror=window.__xss=1> <script>alert(1)<\/script> [x](https://e.com)');
  assert.equal(container.querySelector('img'), null);
  assert.equal(container.querySelector('script'), null);
  // The single http link renders as a text-only anchor; the payloads do not.
  const links = container.querySelectorAll('a');
  assert.equal(links.length, 1);
  assert.equal(links[0].getAttribute('href'), 'https://e.com');
  assert.equal(links[0].querySelector('img'), null);
  assert.match(container.textContent, /onerror=window.__xss=1/);
});

test('paragraph prose with numbers never becomes a link', () => {
  const container = render('实验共 3 组，样本 40 个。');
  assert.equal(container.querySelectorAll('a').length, 0);
  assert.match(container.textContent, /共 3 组/);
});

test('lists respect indentation, ordered starts and changes of type', () => {
  const result = render('3. 第三\n   续行\n   - 子项\n     5) 孙项\n   - 子项二\n4. 第四\n- 无序');
  assert.equal(result.querySelector('ol').start, 3);
  assert.equal(result.querySelector('li').firstChild.textContent, '第三 续行');
  assert.equal(result.querySelector('ol > li > ul > li > ol')?.start, 5);
  assert.equal(result.querySelectorAll(':scope > ol > li > ul > li').length, 2);
  assert.equal(result.querySelectorAll(':scope > ol > li').length, 2);
  assert.equal(result.querySelector(':scope > ul > li')?.textContent, '无序');
});

test('tab continuations stay in the list but indented fences keep code and line breaks', () => {
  const result = render('- first\n\tmore **text**\n  ```js\n  x = "$a$";\n    y();\n  ```\n- next');
  assert.equal(result.querySelector('li strong')?.textContent, 'text');
  assert.equal(result.querySelector('li pre code')?.textContent, 'x = "$a$";\n  y();');
  assert.equal(result.querySelector('math'), null);
  assert.equal(result.querySelector('li + li')?.textContent, 'next');
  const unfinished = render('- first\n  ```md\n  - **literal**\n- next');
  assert.equal(unfinished.querySelector('li pre code')?.textContent, '- **literal**');
  assert.equal(unfinished.querySelector('li + li')?.textContent, 'next');
});

test('indented list code starts after a blank line, ordinary continuations still format', () => {
  const result = render('- first\n    **more**\n\n      x = "$a$";\n        y();\n- next');
  assert.equal(result.querySelector('li strong')?.textContent, 'more');
  assert.equal(result.querySelector('li pre code')?.textContent, 'x = "$a$";\n  y();');
  assert.equal(result.querySelector('li + li')?.textContent, 'next');
});

test('ordered lists, quotes and rules', () => {
  const container = render('1. 第一\n2. 第二\n\n> 引用文字\n\n---\n');
  assert.equal(container.querySelectorAll('ol li').length, 2);
  assert.equal(container.querySelector('blockquote').textContent, '引用文字');
  assert.ok(container.querySelector('hr'));
});
