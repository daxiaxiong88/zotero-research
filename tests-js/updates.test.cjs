const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load() {
  const context = vm.createContext({});
  const file = path.join(__dirname, '../addon/content/updates.js');
  if (fs.existsSync(file)) vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  assert.ok(context.ZoteroResearchUpdates, 'the release checker must be available');
  return context.ZoteroResearchUpdates;
}
const repo = 'https://github.com/daxiaxiong88/zotero-research';
function catalog() {
  return {
    addons: { 'zotero-research@local.invalid': { updates: [{
      version: '0.9.2', update_link: repo + '/releases/download/v0.9.2/zotero-research-0.9.2.xpi',
      applications: { zotero: { strict_min_version: '10.0', strict_max_version: '10.0.*' } },
    }] } },
    userscript: { version: '1.1.2', release: '0.9.2' },
  };
}
function harness(options = {}) {
  const api = load();
  let saved = {}, requests = 0, now = 500000000;
  const checker = api.createChecker({
    kind: 'addon', currentVersion: '0.9.1',
    readState: () => saved, writeState: value => { saved = value; }, now: () => now,
    fetchCatalog: async () => { requests++; return catalog(); }, ...options,
  });
  return { api, checker, requests: () => requests, advance: ms => { now += ms; } };
}
test('release check is daily, coalesces requests, and notifies only once per version', async () => {
  const h = harness();
  const [a, b] = await Promise.all([h.checker.check(), h.checker.check()]);
  assert.equal(a.status, 'available'); assert.equal(b.version, '0.9.2');
  assert.equal(a.notify, true); assert.equal(h.requests(), 1);
  h.checker.markNotified(a.version);
  assert.equal((await h.checker.check()).notify, false);
  assert.equal(h.requests(), 1);
  assert.equal((await h.checker.check(true)).notify, true);
  assert.equal(h.requests(), 2);
  h.advance(25 * 3600000); await h.checker.check(); assert.equal(h.requests(), 3);
});
test('web updates link to a published userscript rather than a development file', async () => {
  const h = harness({ kind: 'userscript', currentVersion: '1.1.1' });
  const result = await h.checker.check();
  assert.equal(result.url, repo + '/releases/download/v0.9.2/zotero-research-webai.user.js');
  assert.equal(result.notesUrl, repo + '/releases/tag/v0.9.2');
});
test('notices open only release links for this repository, including a script with a separate tag', async t => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<div></div>');
  t.after(() => dom.window.close());
  const host = dom.window.document.querySelector('div'), opened = [];
  const h = harness({ kind: 'userscript', currentVersion: '1.1.1' });
  const script = await h.checker.check();
  const options = { kind: 'userscript', open: href => opened.push(href) };
  h.api.showNotice(host, script, options);
  for (const link of host.shadowRoot.querySelectorAll('a')) link.click();
  assert.deepEqual(opened, [script.url, script.notesUrl]);
  for (const bad of [{ url: 'javascript:void(0)' }, { notesUrl: repo + '-fork/releases/tag/v0.9.2' }]) {
    h.api.showNotice(host, { ...script, ...bad }, options);
    assert.equal(host.shadowRoot.querySelectorAll('a').length, 0);
  }
});
test('numeric version comparison never downgrades or treats 1.1.10 as older than 1.1.9', async () => {
  const h = harness({ kind: 'userscript', currentVersion: '1.1.9', fetchCatalog: async () => ({ userscript: { version: '1.1.10', release: '0.9.2' } }) });
  assert.equal((await h.checker.check()).status, 'available');
  const newer = harness({ currentVersion: '0.10.0' });
  assert.equal((await newer.checker.check()).status, 'current');
});
test('offline or malformed metadata is unavailable, never falsely current; manual retry works', async () => {
  let response;
  const h = harness({ fetchCatalog: async () => { if (!response) throw new Error('offline'); return response; } });
  assert.equal((await h.checker.check()).status, 'unavailable');
  response = {}; assert.equal((await h.checker.check(true)).status, 'unavailable');
  response = catalog(); response.addons['zotero-research@local.invalid'].updates[0].update_link = 'https://example.com/evil.xpi';
  assert.equal((await h.checker.check(true)).status, 'unavailable');
  response = catalog(); assert.equal((await h.checker.check(true)).status, 'available');
});
test('an offline refresh keeps a known upgrade, but cannot confirm that a version is current', async () => {
  let offline = false;
  const fetchCatalog = async () => { if (offline) throw new Error('offline'); return catalog(); };
  const older = harness({ fetchCatalog }), current = harness({ fetchCatalog, currentVersion: '0.9.2' });
  await older.checker.check();
  older.checker.markNotified('0.9.2');
  await current.checker.check();
  offline = true;
  assert.equal((await older.checker.check(true)).version, '0.9.2');
  const cached = await older.checker.check();
  assert.equal(cached.status, 'available');
  assert.equal(cached.notify, false);
  assert.equal((await current.checker.check(true)).status, 'unavailable');
});

test('failed writes keep in-memory backoff and notices despite stale readable storage', async () => {
  const locked = { readState: () => '{}', writeState: () => { throw new Error('locked'); } };
  const h = harness(locked);
  assert.equal((await h.checker.check()).status, 'available');
  h.checker.markNotified('0.9.2');
  assert.equal((await h.checker.check()).notify, false);
  assert.equal(h.requests(), 1);
  let attempts = 0;
  const offline = harness({ ...locked, fetchCatalog: async () => { attempts++; throw new Error('offline'); } });
  await offline.checker.check();
  await offline.checker.check();
  assert.equal(attempts, 1);
  offline.advance(3600000);
  await offline.checker.check();
  assert.equal(attempts, 2);
});

test('offline retries back off from the failure time, cap at a day and reset on manual success', async () => {
  const hour = 3600000;
  let calls = 0, offline = true;
  const h = harness({ fetchCatalog: async () => {
    calls++;
    h.advance(7000);
    if (offline) throw new Error('offline');
    return catalog();
  } });
  await h.checker.check();
  for (const delay of [1, 2, 4, 8, 16, 24, 24]) {
    const previous = calls;
    h.advance(delay * hour - 1);
    await h.checker.check();
    assert.equal(calls, previous);
    h.advance(1);
    await h.checker.check();
    assert.equal(calls, previous + 1);
  }
  offline = false;
  assert.equal((await h.checker.check(true)).status, 'available');
  offline = true;
  await h.checker.check(true);
  const previous = calls;
  h.advance(hour);
  await h.checker.check();
  assert.equal(calls, previous + 1);
});

test('corrupt future timestamps cannot disable automatic checking', async () => {
  let state = { nextCheckAt: Number.MAX_SAFE_INTEGER };
  const h = harness({ readState: () => state, writeState: value => { state = value; } });
  await h.checker.check();
  h.advance(86400000);
  assert.equal((await h.checker.check()).status, 'available');
  assert.ok(h.requests() > 0);
});

test('bad entries cannot hide valid downloads or become candidates', async () => {
  const response = catalog();
  response.addons['zotero-research@local.invalid'].updates.unshift(null, { version: 'bad' },
    { version: '9.9.9', update_link: 'https://example.com/evil.xpi' });
  const h = harness({ fetchCatalog: async () => response });
  const release = await h.checker.check();
  assert.equal(release.version, '0.9.2');
  assert.equal(release.url, repo + '/releases/download/v0.9.2/zotero-research-0.9.2.xpi');
});

test('a compatibility check failure only excludes the affected version', async () => {
  const response = catalog();
  response.addons['zotero-research@local.invalid'].updates.unshift({
    version: '0.9.3', update_link: repo + '/releases/download/v0.9.3/zotero-research-0.9.3.xpi',
  });
  const h = harness({ fetchCatalog: async () => response, compatible: item => {
    if (!item.applications) throw new Error('invalid compatibility data');
    return true;
  } });
  assert.equal((await h.checker.check()).version, '0.9.2');
});

test('storage failure cannot break checking and incompatible native versions are not advertised', async () => {
  const h = harness({ readState: () => { throw new Error('locked'); }, writeState: () => { throw new Error('locked'); }, compatible: () => false });
  assert.equal((await h.checker.check()).status, 'current');
});

test('upgrading clears a cached old update notice, while unchanged dismissed releases stay quiet', async () => {
  const api = load();
  let saved = { nextCheckAt: Date.now() + 86400000, catalog: catalog(), notified: '0.9.1' };
  const checker = api.createChecker({ kind: 'addon', currentVersion: '0.9.2', readState: () => saved,
    writeState: value => { saved = value; }, fetchCatalog: () => assert.fail('still cached') });
  assert.equal((await checker.check()).status, 'current');
});
