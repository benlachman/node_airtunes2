const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const RTSP = require('../lib/rtsp');
const { deriveSenderIdentity } = require('../lib/sender_identity');

const newClient = senderId => new RTSP.Client(50, null, { lastSeq: 0 }, { airplay2: true, senderId });

test('different senderIds give different DACP-ID and deviceID', () => {
  const first = newClient('unit-one');
  const second = newClient('unit-two');
  assert.notStrictEqual(first.dacpId, second.dacpId);
  assert.notStrictEqual(first.deviceId, second.deviceId);
});

test('the same senderId gives the same identity every time', () => {
  assert.deepStrictEqual(deriveSenderIdentity('unit-one'), deriveSenderIdentity('unit-one'));
  assert.strictEqual(newClient('unit-one').dacpId, newClient('unit-one').dacpId);
});

test('DACP-ID is 16 uppercase hex characters', () => {
  assert.match(deriveSenderIdentity('unit-one').dacpId, /^[0-9A-F]{16}$/);
});

test('deviceID is a MAC address, locally administered and unicast', () => {
  for (const senderId of ['a', 'b', 'unit-one', 'unit-two', 'c', 'd', 'e', 'f']) {
    const { deviceId } = deriveSenderIdentity(senderId);
    assert.match(deviceId, /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/);
    const firstOctet = parseInt(deviceId.slice(0, 2), 16);
    assert.strictEqual(firstOctet & 0x02, 0x02, 'locally administered bit set');
    assert.strictEqual(firstOctet & 0x01, 0x00, 'multicast bit clear');
  }
});

test('without a senderId the identity is random per process but stable within it', () => {
  const original = console.log;
  const lines = [];
  console.log = (...parts) => lines.push(parts.join(' '));
  let first, second;
  try {
    first = deriveSenderIdentity();
    second = deriveSenderIdentity(undefined);
  } finally {
    console.log = original;
  }
  assert.deepStrictEqual(first, second);
  assert.notStrictEqual(first.dacpId, '04F8191D99BEC6E9');
  assert.notStrictEqual(first.deviceId, '2C:61:F3:B6:64:C1');
  assert.ok(lines.length <= 1, 'logs at most once');
});

test('the AirPlay 2 SETUP properties carry the derived deviceID and a fresh, valid sessionUUID each time', () => {
  const client = newClient('unit-one');
  const first = client.makeSetupProperties();
  const second = client.makeSetupProperties();
  assert.strictEqual(first.deviceID, deriveSenderIdentity('unit-one').deviceId);
  assert.match(first.sessionUUID, /^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/);
  assert.notStrictEqual(first.sessionUUID, second.sessionUUID);
  assert.notStrictEqual(newClient('unit-two').makeSetupProperties().deviceID, first.deviceID);
});

test('an empty or non-string senderId throws a TypeError naming the option', () => {
  const AirTunes = require('../lib/index.js');
  for (const invalid of ['', 42, null, {}, false]) {
    assert.throws(() => deriveSenderIdentity(invalid), { name: 'TypeError', message: /senderId/ });
    assert.throws(() => newClient(invalid), { name: 'TypeError', message: /senderId/ });
    assert.throws(() => new AirTunes({ senderId: invalid }), { name: 'TypeError', message: /senderId/ });
    // Not a real instance: constructing one opens timers that keep the test process alive.
    const airtunes = Object.create(AirTunes.prototype);
    assert.throws(() => airtunes.add('127.0.0.1', { senderId: invalid }), { name: 'TypeError', message: /senderId/ });
  }
  assert.doesNotThrow(() => deriveSenderIdentity(undefined));
  const airtunes = Object.create(AirTunes.prototype);
  airtunes.devices = { add: (type, host, options) => options };
  assert.strictEqual(airtunes.add('127.0.0.1', {}).senderId, undefined);
});

test('the old hardcoded identifiers appear nowhere in lib/', () => {
  const oldValues = [/04F8191D99BEC6E9/i, /2C:61:F3/i, /8EB266BA-B741-40C5-8213-4B7A38DF8773/i];
  const walk = directory => fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const fullPath = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(fullPath) : [fullPath];
  });
  for (const file of walk(path.join(__dirname, '..', 'lib')).filter(name => name.endsWith('.js'))) {
    const source = fs.readFileSync(file, 'utf8');
    for (const pattern of oldValues) {
      const withoutComments = source.split('\n').filter(line => !line.trim().startsWith('//')).join('\n');
      assert.ok(!pattern.test(withoutComments), `${file} still contains ${pattern}`);
    }
  }
});
