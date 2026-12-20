const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const md = require(path.join(__dirname, '..', 'addon', 'content', 'markdown.js'));

test('latexToUnicode converts common chat math', () => {
  const cases = [
    ['30^\\circ', '30°'],
    ['\\alpha_i + \\beta^2', 'αᵢ + β²'],
    ['\\frac{a}{b}', 'a/b'],
    ['\\frac{a+b}{c+d}', '(a+b)/(c+d)'],
    ['E = mc^2', 'E = mc²'],
    ['x \\leq 10', 'x ≤ 10'],
    ['\\sqrt{x^2+y^2}', '√(x²+y²)'],
    ['\\mathbb{R}^{n \\times m}', 'ℝ^(n × m)'],
    ['\\left\\{x_i, {y}^2\\right\\}', '{xᵢ, y²}'],
    ['\\$10', '$10'],
    ['x_{a\\}b}', 'x_(a}b)'],
    ['x_{\\{}^2', 'x_({)²'],
    ['x^{\\{a\\}}_1', 'x^({a})₁'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(md.latexToUnicode(input), expected, input);
  }
});

test('latexToUnicode returns null for out-of-scope structures', () => {
  assert.equal(md.latexToUnicode('\\begin{pmatrix}a&b\\\\c&d\\end{pmatrix}'), null);
  assert.equal(md.latexToUnicode(''), null);
});

test('renderMarkdown typesets inline and display math while keeping currency intact', () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<!doctype html><body></body>');
  const doc = dom.window.document;

  const container = doc.createElement('div');
  container.appendChild(md.renderMarkdown(doc,
    '夹角为 $30^\\circ$，系数 $\\alpha_i$ 生效；预算在 $5 和 $10 之间。'));
  assert.equal(container.querySelectorAll('.zrp-math-rendered math').length, 2);
  assert.match(container.textContent, /\$5 和 \$10/);
  assert.ok(container.querySelector('.zrp-math-inline'));

  const display = doc.createElement('div');
  display.appendChild(md.renderMarkdown(doc, '推导：\n$$E = mc^2$$\n完毕'));
  const block = display.querySelector('.zrp-math-block');
  assert.ok(block, 'display math rendered as block');
  assert.ok(block.querySelector('math'));
});

test('dollar amounts stay literal and do not steal the next formula delimiter', (t) => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<body></body>');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  for (const line of ['The cost is $5 and $10 per item.', '$1,200.50 to $2,000 or $3/month.', '$5/$10']) {
    const result = md.renderMarkdown(doc, line);
    assert.equal(result.textContent, line);
    assert.equal(result.querySelector('.zrp-math-inline'), null);
  }
  const range = md.renderMarkdown(doc, '$10k-$20k, $1.5M–$2M. Scale $2k$10 and $2k-x$3.');
  assert.match(range.textContent, /^\$10k-\$20k, \$1\.5M–\$2M/);
  assert.deepEqual(Array.from(range.querySelectorAll('annotation'), el => el.textContent), ['2k', '2k-x']);
  const mixed = md.renderMarkdown(doc, 'Pay $5 for $x$ and $10 for $2x + 1$; angle $30^\\circ$.');
  assert.deepEqual(Array.from(mixed.querySelectorAll('annotation'), node => node.textContent),
    ['x', '2x + 1', '30^\\circ']);
  assert.match(mixed.textContent, /Pay \$5 for .* and \$10 for /);
  const formatted = md.renderMarkdown(doc, '**$5** for **$x$**, $10 for `$y$`. Also $ x^2 $.');
  assert.equal(formatted.querySelector('strong').textContent, '$5');
  assert.equal(formatted.querySelector('strong annotation')?.textContent, 'x');
  assert.equal(formatted.querySelector('code')?.textContent, '$y$');
  assert.deepEqual(Array.from(formatted.querySelectorAll('annotation'), node => node.textContent), ['x', 'x^2']);
});

test('full-width price parentheses and digits after a variable do not steal math delimiters', () => {
  const { JSDOM } = require('jsdom');
  const doc = new JSDOM().window.document;
  const result = md.renderMarkdown(doc, '（$5） and （$x$），令$y$10倍、$2x$10倍。');
  assert.match(result.textContent, /^（\$5） and （/);
  assert.deepEqual(Array.from(result.querySelectorAll('annotation'), node => node.textContent), ['x', 'y', '2x']);
});

test('inline display math ignores single dollars and keeps adjacent inline formulas separate', () => {
  const { JSDOM } = require('jsdom');
  const doc = new JSDOM().window.document;
  for (const prefix of ['', '公式：']) {
    const result = md.renderMarkdown(doc, prefix + '$$a$b$$ 后文 $x$$y$');
    assert.equal(result.querySelector('.zrp-math-block')?.textContent, 'a$b');
    assert.deepEqual(Array.from(result.querySelectorAll('.zrp-math-inline annotation'), el => el.textContent), ['x', 'y']);
  }
});

test('an escaped backslash before a bracket does not end a display formula', () => {
  const { JSDOM } = require('jsdom');
  const doc = new JSDOM().window.document;
  const latex = '\\begin{matrix}a\\\\]b\\end{matrix}';
  const result = md.renderMarkdown(doc, '\\[' + latex + '\\]后文');
  assert.equal(result.querySelector('annotation')?.textContent, latex);
  assert.equal(result.lastElementChild.textContent, '后文');
});

test('malformed math falls back to safe literal text', () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<!doctype html><body></body>');
  const doc = dom.window.document;
  const container = doc.createElement('div');
  container.appendChild(md.renderMarkdown(doc,
    '错误公式 $\\frac{1}{$ 不可转换 <img src=x onerror=alert(1)>'));
  const raw = container.querySelector('.zrp-math-raw');
  assert.ok(raw, 'raw fallback span rendered');
  assert.match(raw.textContent, /\\frac\{1\}\{/);
  assert.equal(container.querySelector('img'), null);
});

test('renders the long research formulas emitted by web AI as structured math', () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<!doctype html><body></body>');
  const doc = dom.window.document;
  const container = doc.createElement('div');
  container.appendChild(md.renderMarkdown(doc,
    '- 负样本：$\\mathcal{N}_t := \\{n_t^1, \\dots, n_t^K\\} \\subset \\{q_1, \\dots, q_L\\}$\n'
    + '- 对比损失：$\\mathcal{L}(a_t,q_t,\\mathcal{N}_t) = -\\log \\frac{\\exp[\\operatorname{sim}(a_t,q_t)/\\kappa]}{\\exp[\\operatorname{sim}(a_t,q_t)/\\kappa] + \\sum_{n \\in \\mathcal{N}_t} \\exp[\\operatorname{sim}(a_t,n)/\\kappa]}$'));

  assert.equal(container.querySelectorAll('.zrp-math-rendered math').length, 2);
  assert.ok(container.querySelector('mfrac'), 'the InfoNCE fraction is typeset');
  assert.ok(container.querySelector('msub'), 'subscripts are represented structurally');
  assert.equal(container.querySelector('.zrp-math-raw'), null);
});

test('renders Gemini-style parenthesis and bracket math delimiters', () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<!doctype html><body></body>');
  const doc = dom.window.document;
  const container = doc.createElement('div');
  container.appendChild(md.renderMarkdown(doc,
    '行内 \\(K=100\\) 与含括号的 \\(f(x)=K\\) 保持在句中。\n'
    + '网页偶尔把块公式放在行中：$$\\frac{a}{b}$$ 后面继续说明。\n'
    + '\\[\n\\mathcal{L}=-\\log p(y \\mid x)\n\\]'));

  assert.equal(container.querySelectorAll('.zrp-math-rendered math').length, 4);
  assert.ok(container.querySelector('.zrp-math-inline math'));
  assert.equal(container.querySelectorAll('.zrp-math-block math').length, 2);
  assert.equal(container.textContent.includes('$$'), false);
});

test('ChatGPT math fences render as MathML and retain the text after the formula', () => {
  const { JSDOM } = require('jsdom');
  const doc = new JSDOM('<!doctype html><body></body>').window.document;
  const container = doc.createElement('div');
  container.appendChild(md.renderMarkdown(doc,
    '推导如下：\n```latex\n\\begin{aligned}\ny &= \\frac{x}{2} \\\\\nz &= y^2\n\\end{aligned}\n```\n最后的结论。'));
  assert.ok(container.querySelector('math mfrac'), 'a mathematical latex fence is not a raw code block');
  assert.match(container.textContent, /最后的结论/);
});

test('display math keeps content on opening and closing delimiter lines', () => {
  const { JSDOM } = require('jsdom');
  const doc = new JSDOM('<!doctype html><body></body>').window.document;
  const container = doc.createElement('div');
  container.appendChild(md.renderMarkdown(doc, '$$x = \\frac{a}{b}\n+ c$$\n结论\n\\[\nq = \\frac{d}{e}\\]'));
  assert.equal(container.querySelectorAll('mfrac').length, 2, 'neither delimiter line may be dropped');
  assert.match(container.querySelector('annotation').textContent, /x = \\frac\{a\}\{b\}\n\+ c/);
  assert.match(container.textContent, /结论/);
});

test('incomplete math, real code and full LaTeX documents remain readable without losing tails', () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<body></body>');
  try {
    for (const source of ['```js\nconst x = "$a$";\n```\n末尾',
      '```latex\n\\documentclass{article}\n\\begin{document}正文\\end{document}\n```\n末尾',
      '```latex\n\\frac{a}{b}\n末尾', '$$x = \\frac{a}{b}\n末尾', '| 单独的竖线\n末尾']) {
      const host = dom.window.document.createElement('div');
      host.append(md.renderMarkdown(dom.window.document, source));
      assert.match(host.textContent, /末尾/);
      assert.equal(host.querySelectorAll('math').length, 0);
    }
  } finally { dom.window.close(); }
});
