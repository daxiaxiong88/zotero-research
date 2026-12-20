const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const launcher = path.join(__dirname, '..', 'scripts', 'start_chrome_relay.ps1');
// Exercise the real script with only OS/process boundaries mocked. No test
// launches, closes, or modifies the user's Chrome.
function runLauncher(running, extra = '') {
  return spawnSync('powershell.exe', ['-NoProfile', '-Command', `
    function Test-Path { param($LiteralPath, $PathType) return $true }
    function Get-CimInstance { param($ClassName, $Filter) ${running ? '[pscustomobject]@{ Name = "chrome.exe" }' : ''} }
    function Start-Process { param($FilePath, $ArgumentList, $WindowStyle)
      [pscustomobject]@{ launch = $true; path = $FilePath; args = $ArgumentList; window = $WindowStyle } | ConvertTo-Json -Compress
    }
    & '${launcher.replace(/'/g, "''")}' ${extra}
    exit $LASTEXITCODE
  `], { encoding: 'utf8', timeout: 10000 });
}

test('Chrome relay launcher refuses to launch into an existing process', { skip: process.platform !== 'win32' }, () => {
  const result = runLauncher(true);
  assert.equal(result.status, 2, result.stderr);
  assert.doesNotMatch(result.stdout, /"launch"/);
});

test('Chrome relay launcher uses only the reversible occlusion switch and the normal profile', { skip: process.platform !== 'win32' }, () => {
  const result = runLauncher(false);
  assert.equal(result.status, 0, result.stderr);
  const launch = JSON.parse(result.stdout.split(/\r?\n/).find(line => line.startsWith('{')));
  assert.deepEqual(launch.args, ['--disable-backgrounding-occluded-windows', 'https://gemini.google.com/app']);
  assert.equal(launch.window, 'Normal');
  assert.match(launch.path, /Google\\Chrome\\Application\\chrome\.exe$/);
});

test('Chrome relay launcher check mode never starts the browser', { skip: process.platform !== 'win32' }, () => {
  const result = runLauncher(false, '-CheckOnly | ConvertTo-Json -Compress');
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /"launch"/);
  assert.match(result.stdout, /CanStart/);
});

const cmd = 'start_chrome_relay.cmd';
function mockRelayScript(t, script) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'relay launcher-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.copyFileSync(path.join(path.dirname(launcher), cmd), path.join(cwd, cmd));
  fs.writeFileSync(path.join(cwd, 'start_chrome_relay.ps1'), script);
  return cwd;
}

test('CMD passes CheckOnly to the local script under a restricted default policy', {
  skip: process.platform !== 'win32',
}, t => {
  // A missing switch must never launch the real browser, even on a broken wrapper.
  const cwd = mockRelayScript(t, [
    'param([switch]$CheckOnly)',
    'if (-not $CheckOnly) { exit 3 }',
    'Write-Output "checked"',
    'exit 7',
  ].join('\n'));
  const env = { ...process.env, PSExecutionPolicyPreference: 'Restricted' };
  const result = spawnSync('cmd.exe', ['/d', '/c', cmd, '-CheckOnly'], {
    cwd, env, encoding: 'utf8', timeout: 10000,
  });
  assert.match(result.stdout, /checked/, result.stderr);
  assert.equal(result.status, 7);
});

test('CMD returns the failure code without waiting on an open stdin pipe', {
  skip: process.platform !== 'win32',
}, async t => {
  const cwd = mockRelayScript(t, 'exit 7');
  const child = spawn('cmd.exe', ['/d', '/c', cmd], { cwd, windowsHide: true, timeout: 6000 });
  const [code] = await once(child, 'close');
  assert.equal(code, 7);
});
