// npm "install" script: use the prebuilt addon for this platform and Node ABI,
// otherwise compile it, and fail the install if neither works. The addon is
// Linux-only: lib/ never loads it on macOS, so the install skips it there.
const { spawnSync } = require('child_process');
const path = require('path');

if (process.platform === 'darwin') {
  console.log('airtunes2: the native addon is not used on macOS; skipping');
  process.exit(0);
}

const packageRoot = path.join(__dirname, '..');
const run = (command, args) => spawnSync(command, args, { cwd: packageRoot, stdio: 'inherit', shell: process.platform === 'win32' });

if (run(process.execPath, [path.join(__dirname, 'use-prebuilt.js')]).status === 0) process.exit(0);

console.log('airtunes2: compiling the addon with node-gyp');
if (run('npm', ['run', 'rebuild']).status === 0) process.exit(0);

console.error(`airtunes2: no prebuilt addon matched ${process.platform}-${process.arch} on Node ABI ${process.versions.modules}, and compiling it failed`);
process.exit(1);
