const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SENSITIVE = /\b(secret|sharedSecret|password|pin|privateKey|authSecret|computeK|pass|pass2)\b/i;

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

test('no console call in lib/ mentions a secret, password, pin or key derivation', () => {
  const offenders = [];
  for (const file of sourceFiles(path.join(__dirname, '..', 'lib'))) {
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      const code = line.trim();
      if (code.startsWith('//')) return;
      if (/console\.\w+\(/.test(code) && SENSITIVE.test(code)) offenders.push(`${path.relative(process.cwd(), file)}:${index + 1}: ${code}`);
    });
  }
  assert.deepStrictEqual(offenders, []);
});
