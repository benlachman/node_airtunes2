const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', 'scripts', 'check-libc-versions.sh');
const skipReason = process.platform === 'win32' && 'needs a POSIX shell';

// Runs the script with a stub objdump that prints `output` and exits with `exitCode`
function runCheck(t, { output = '', exitCode = 0, objdump } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'airtunes2-libc-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const stub = path.join(directory, 'objdump');
  fs.writeFileSync(stub, `#!/bin/sh\ncat <<'SYMBOLS'\n${output}\nSYMBOLS\nexit ${exitCode}\n`, { mode: 0o755 });
  const result = spawnSync('sh', [script, 'airtunes.node'], {
    encoding: 'utf8',
    env: { ...process.env, OBJDUMP: objdump || stub },
  });
  return result;
}

const symbol = (name) => `0000000000000000      DF *UND*  0000000000000000  ${name}  memcpy`;

test('passes when every symbol version is within trixie', { skip: skipReason }, (t) => {
  const { status } = runCheck(t, { output: [symbol('GLIBC_2.17'), symbol('GLIBCXX_3.4.30')].join('\n') });
  assert.strictEqual(status, 0);
});

test('fails when a symbol version is newer than trixie', { skip: skipReason }, (t) => {
  const { status, stderr } = runCheck(t, { output: symbol('GLIBC_2.42') });
  assert.strictEqual(status, 1);
  assert.match(stderr, /newer than Debian trixie provides/);
});

test('fails when objdump is not installed', { skip: skipReason }, (t) => {
  const { status, stderr } = runCheck(t, { objdump: 'objdump-that-does-not-exist' });
  assert.strictEqual(status, 1);
  assert.match(stderr, /is not installed or not on PATH/);
});

test('fails when objdump exits non-zero', { skip: skipReason }, (t) => {
  const { status, stderr } = runCheck(t, { output: symbol('GLIBC_2.17'), exitCode: 1 });
  assert.strictEqual(status, 1);
  assert.match(stderr, /objdump -T airtunes.node failed|failed:/);
});

test('fails when objdump finds no GLIBC_ symbols', { skip: skipReason }, (t) => {
  const { status, stderr } = runCheck(t, { output: '' });
  assert.strictEqual(status, 1);
  assert.match(stderr, /no GLIBC_ symbols found/);
});
