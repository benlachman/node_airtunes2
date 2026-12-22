const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { builtinModules } = require('node:module');
const { spawnSync } = require('node:child_process');

const packageRoot = path.join(__dirname, '..');
const target = `${process.platform}-${process.arch}-node-${process.versions.modules}`;
const compiledAddon = path.join(packageRoot, 'build', 'Release', 'airtunes.node');

function runUsePrebuilt(t, prebuiltContents) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'airtunes2-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  fs.mkdirSync(path.join(directory, 'scripts'));
  fs.copyFileSync(path.join(packageRoot, 'scripts', 'use-prebuilt.js'), path.join(directory, 'scripts', 'use-prebuilt.js'));
  if (prebuiltContents) {
    fs.mkdirSync(path.join(directory, 'prebuilds', target), { recursive: true });
    fs.writeFileSync(path.join(directory, 'prebuilds', target, 'airtunes.node'), prebuiltContents);
  }
  const { status } = spawnSync(process.execPath, [path.join(directory, 'scripts', 'use-prebuilt.js')]);
  return { status, installed: path.join(directory, 'build', 'Release', 'airtunes.node') };
}

test('asks for a compile when no prebuilt addon matches this machine', (t) => {
  const { status, installed } = runUsePrebuilt(t, null);
  assert.strictEqual(status, 1);
  assert.strictEqual(fs.existsSync(installed), false);
});

test('asks for a compile when the prebuilt addon does not load', (t) => {
  const { status, installed } = runUsePrebuilt(t, 'not an addon');
  assert.strictEqual(status, 1);
  assert.strictEqual(fs.existsSync(installed), false);
});

// Loading the addon crashes on macOS, so lib/ never loads it there either
const skipReason = process.platform === 'darwin' ? 'addon does not load on macOS' : !fs.existsSync(compiledAddon) && 'addon not compiled';

test('installs a prebuilt addon that loads', { skip: skipReason }, (t) => {
  const addon = fs.readFileSync(compiledAddon);
  const { status, installed } = runUsePrebuilt(t, addon);
  assert.strictEqual(status, 0);
  assert.deepStrictEqual(fs.readFileSync(installed), addon);
});

test('every package lib/ requires is a dependency, and every dependency is required', () => {
  const required = new Set();
  for (const file of fs.readdirSync(path.join(packageRoot, 'lib'), { recursive: true })) {
    if (!file.endsWith('.js')) continue;
    const source = fs.readFileSync(path.join(packageRoot, 'lib', file), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    for (const [, specifier] of source.matchAll(/\brequire\(['"]([^'"]+)['"]\)/g)) {
      if (specifier.startsWith('.') || specifier.startsWith('node:')) continue;
      const name = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
      if (!builtinModules.includes(name)) required.add(name);
    }
  }
  assert.deepStrictEqual([...required].sort(), Object.keys(require('../package.json').dependencies).sort());
});

// Runs install.js as if on `platform`, by preloading a script that overrides process.platform
function runInstall(t, rebuildCommand, platform = 'linux') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'airtunes2-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  fs.mkdirSync(path.join(directory, 'scripts'));
  for (const script of ['install.js', 'use-prebuilt.js']) {
    fs.copyFileSync(path.join(packageRoot, 'scripts', script), path.join(directory, 'scripts', script));
  }
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ scripts: { rebuild: rebuildCommand } }));
  const setPlatform = path.join(directory, 'set-platform.js');
  fs.writeFileSync(setPlatform, `Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });`);
  return spawnSync(process.execPath, ['--require', setPlatform, path.join(directory, 'scripts', 'install.js')], { encoding: 'utf8' });
}

test('install compiles when no prebuilt addon matches', (t) => {
  assert.strictEqual(runInstall(t, 'exit 0').status, 0);
});

test('install fails with one clear line when there is no prebuilt addon and compiling fails', (t) => {
  const { status, stderr } = runInstall(t, 'exit 1');
  assert.strictEqual(status, 1);
  assert.match(stderr, new RegExp(`no prebuilt addon matched linux-${process.arch} on Node ABI ${process.versions.modules}, and compiling it failed`));
});

test('install skips the addon on macOS without compiling', (t) => {
  const { status, stdout, stderr } = runInstall(t, 'echo rebuild ran && exit 1', 'darwin');
  assert.strictEqual(status, 0);
  assert.strictEqual(stdout, 'airtunes2: the native addon is not used on macOS; skipping\n');
  assert.strictEqual(stderr, '');
});
