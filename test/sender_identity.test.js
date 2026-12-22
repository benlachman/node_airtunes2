const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const RTSP = require('../lib/rtsp');
const bplistParser = require('bplist-parser');
const AirTunes = require('../lib/index.js');
const AudioOut = require('../lib/audio_out');
const AirTunesDevice = require('../lib/device_airtunes');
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

test('without a senderId each process gets a different identity', () => {
  const fallbackIdentityOfNewProcess = () => {
    const output = execFileSync(process.execPath, ['-e', `
      const { deriveSenderIdentity } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'sender_identity'))});
      console.log(JSON.stringify(deriveSenderIdentity()));
    `], { encoding: 'utf8' });
    return JSON.parse(output.trim().split('\n').pop());
  };
  const first = fallbackIdentityOfNewProcess();
  const second = fallbackIdentityOfNewProcess();
  assert.notStrictEqual(first.dacpId, second.dacpId);
  assert.notStrictEqual(first.deviceId, second.deviceId);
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
  for (const invalid of ['', 42, {}, false]) {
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

test('a null senderId is treated as omitted', () => {
  const original = console.log;
  console.log = () => {};
  try {
    assert.deepStrictEqual(deriveSenderIdentity(null), deriveSenderIdentity(undefined));
    assert.strictEqual(newClient(null).dacpId, newClient(undefined).dacpId);
  } finally {
    console.log = original;
  }
  const airtunes = Object.create(AirTunes.prototype);
  airtunes.devices = { add: (type, host, options) => options };
  assert.strictEqual(airtunes.add('127.0.0.1', { senderId: null }).senderId, undefined);
});

// A real AirTunes whose audio clock and device networking are switched off, so no timer or socket outlives the test.
function offlineAirTunes(t, options) {
  t.mock.method(AudioOut.prototype, 'init', () => {});
  t.mock.method(AirTunesDevice.prototype, 'start', () => {});
  t.mock.method(RTSP.Client.prototype, 'startHandshake', () => {});
  t.mock.method(console, 'log', () => {});
  return new AirTunes(options);
}

const airplay2Device = { port: 7000, airplay2: true, txt: [] };

// Sends the AirPlay 2 SETUP request (state SETUP_AP2_1) to a fake socket and returns its headers and plist body.
async function captureSetupRequest(client) {
  const written = [];
  client.socket = { write: buffer => written.push(buffer), address: () => ({ address: '127.0.0.1' }) };
  client.credentials = { encrypt: buffer => buffer };
  client.timingPort = 0;
  client.status = 23; // SETUP_AP2_1
  try {
    await client.sendNextRequest();
  } finally {
    client.clearTimeout();
    try { client.timingsocket.close(); } catch (error) {}
  }
  // The SETUP itself, then an empty write from the shared tail of sendNextRequest.
  assert.ok(written.length >= 1);
  assert.ok(written.slice(1).every(extra => extra.length === 0));
  const request = written[0];
  const headerEnd = request.indexOf('\r\n\r\n');
  const headers = request.subarray(0, headerEnd).toString();
  assert.match(headers, /^SETUP /);
  return { headers, body: bplistParser.parseBuffer(request.subarray(headerEnd + 4))[0] };
}

async function assertSenderIdentity(client, senderId) {
  const expected = deriveSenderIdentity(senderId);
  assert.strictEqual(client.dacpId, expected.dacpId);
  const { headers, body } = await captureSetupRequest(client);
  assert.match(headers, new RegExp(`^DACP-ID: ${expected.dacpId}\r$`, 'm'));
  assert.match(headers, new RegExp(`^Client-Instance: ${expected.dacpId}\r$`, 'm'));
  assert.strictEqual(body.deviceID, expected.deviceId);
}

test('new AirTunes({ senderId }) reaches the RTSP client built with the device', async t => {
  const airtunes = offlineAirTunes(t, { senderId: 'unit-one' });
  const device = airtunes.add('192.0.2.1', airplay2Device);
  await assertSenderIdentity(device.rtsp, 'unit-one');
});

test('new AirTunes({ senderId }) reaches the RTSP client rebuilt in doHandshake', async t => {
  const airtunes = offlineAirTunes(t, { senderId: 'unit-one' });
  const device = airtunes.add('192.0.2.2', airplay2Device);
  device.rtsp = null;
  device.doHandshake();
  assert.ok(device.rtsp, 'doHandshake built a new RTSP client');
  await assertSenderIdentity(device.rtsp, 'unit-one');
});

test('a senderId passed to add() overrides the constructor\'s', async t => {
  const airtunes = offlineAirTunes(t, { senderId: 'unit-one' });
  const device = airtunes.add('192.0.2.3', { ...airplay2Device, senderId: 'unit-two' });
  await assertSenderIdentity(device.rtsp, 'unit-two');
  const inheriting = airtunes.add('192.0.2.4', { ...airplay2Device, senderId: null });
  await assertSenderIdentity(inheriting.rtsp, 'unit-one');
});

test('without any senderId every device in the process shares one random identity', async t => {
  const first = offlineAirTunes(t).add('192.0.2.5', airplay2Device);
  const second = offlineAirTunes(t, { senderId: null }).add('192.0.2.6', airplay2Device);
  const fallback = deriveSenderIdentity(undefined);
  assert.notStrictEqual(fallback.dacpId, deriveSenderIdentity('unit-one').dacpId);
  await assertSenderIdentity(first.rtsp, undefined);
  await assertSenderIdentity(second.rtsp, undefined);
});
