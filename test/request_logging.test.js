const test = require('node:test');
const assert = require('node:assert');
const events = require('events');
const net = require('net');
const { format } = require('util');
const bplistCreator = require('bplist-creator');
const bplistParser = require('bplist-parser');
const RTSP = require('../lib/rtsp');
const AirTunesDevice = require('../lib/device_airtunes');
const tlv = require('../lib/homekit/tlv').default;

const OPTIONS = 0, RECORD = 3, AUTH_SETUP = 13, PAIR_PIN_SETUP_1 = 15, PAIR_SETUP_1 = 18, PAIR_VERIFY_HAP_2 = 22,
  SETUP_AP2_1 = 23, SETUP_AP2_2 = 24, OPTIONS3 = 29;
const PASSWORD = 'PASSWORD-MARKER';
const ACTIVE_REMOTE = '123456789';
const CHALLENGE = 'RTSP/1.0 401 Unauthorized\r\nWWW-Authenticate: Digest realm="REALM-MARKER", nonce="NONCE-MARKER"\r\n\r\n';
const SKIPPED = 'Skipping the event channel for 127.0.0.1: the SETUP response had no valid eventPort';

function captureConsole(t) {
  const lines = { all: [], errors: [] };
  for (const method of ['log', 'error', 'warn', 'info']) {
    t.mock.method(console, method, (...args) => {
      lines.all.push(format(...args));
      if (method === 'error') lines.errors.push(format(...args));
    });
  }
  return lines;
}

// A client in the middle of a handshake whose requests are collected instead of sent.
function clientAt(t, status, options) {
  const sent = [];
  const client = new RTSP.Client(50, PASSWORD, { lastSeq: 0 }, { airplay2: true, senderId: 'x', ...options });
  Object.assign(client, { status, hostip: '127.0.0.1', announceId: '42', activeRemote: ACTIVE_REMOTE, controlPort: 0, timingPort: 0 });
  client.credentials = { encrypt: buffer => buffer, writeKey: Buffer.alloc(32) };
  client.socket = { write: data => { if (data.length) sent.push(Buffer.from(data)); }, destroy() {}, address: () => ({ address: '127.0.0.1' }) };
  t.after(() => {
    client.cleanup('stopped');
    for (const socket of [client.timingsocket, client.controlsocket]) { try { socket.close(); } catch (_) {} }
  });
  return { client, sent };
}

function reply(client, body) {
  const header = `RTSP/1.0 200 OK\r\nContent-Length: ${body.length}\r\n\r\n`;
  client.processData(header, Buffer.concat([Buffer.from(header), body]));
}

for (const debug of [false, true]) {
  for (const [name, status, summary, mode = 0] of [
    ['OPTIONS2', OPTIONS, 'Sending OPTIONS * CSeq 1'],
    ['OPTIONS3', OPTIONS3, 'Sending OPTIONS * CSeq 1'],
    ['SETUP_AP2_1', SETUP_AP2_1, 'Sending SETUP rtsp://127.0.0.1/42 CSeq 1'],
    ['RECORD', RECORD, 'Sending RECORD rtsp://127.0.0.1/42 CSeq 1'],
    ['RECORD in mode 1', RECORD, 'Sending RECORD rtsp://127.0.0.1/42 CSeq 1', 1],
  ]) {
    test(`the ${name} digest request is logged without its credentials, debug ${debug}`, t => {
      const lines = captureConsole(t);
      const { client, sent } = clientAt(t, status, { debug, mode });
      client.processData(CHALLENGE, Buffer.from(CHALLENGE));
      const output = lines.all.join('\n');
      const digest = /nonce="NONCE-MARKER".*response="(\w{32})"/.exec(Buffer.concat(sent).toString());
      assert.ok(digest, 'the request sent carries a digest');
      for (const secret of [digest[1], 'NONCE-MARKER', 'REALM-MARKER', PASSWORD, ACTIVE_REMOTE, 'Digest']) {
        assert.ok(!output.includes(secret), `logged ${secret}`);
      }
      assert.ok(lines.all.includes(summary), output);
      for (const header of ['Authorization', 'Active-Remote', 'WWW-Authenticate']) {
        assert.strictEqual(output.includes(`${header}: <redacted>`), debug, header);
      }
      assert.strictEqual(output.includes('DACP-ID: '), debug, 'headers are logged only with debug');
    });
  }
}

test('a digest request is sent with exactly the bytes it always had', t => {
  captureConsole(t);
  const { client, sent } = clientAt(t, RECORD, {});
  client.processData(CHALLENGE.replace('REALM-MARKER', 'r').replace('NONCE-MARKER', 'n'), Buffer.alloc(0));
  assert.strictEqual(Buffer.concat(sent).toString(), [
    'RECORD rtsp://127.0.0.1/42 RTSP/1.0',
    'Authorization: Digest username="iTunes", realm="r", nonce="n", uri="rtsp://127.0.0.1/42", response="B99C7DEDF5E5F06E6168513FE17FA423"',
    'CSeq: 1',
    'User-Agent: AirPlay/409.16',
    'Client-Instance: 710303CA6F8FE87B',
    'DACP-ID: 710303CA6F8FE87B',
    `Active-Remote: ${ACTIVE_REMOTE}`,
    'X-Apple-ProtocolVersion: 1',
    'Range: npt=0-',
    'RTP-Info: seq=1;rtptime=88552',
    '', '',
  ].join('\r\n'));
});

const SALT = Buffer.from('SALT-MARKER-0123');
const PUBLIC_KEY = Buffer.from('PUBLIC-KEY-MARKER'.padEnd(384, 'x'));
for (const [name, status, body] of [
  ['PAIR_SETUP_1', PAIR_SETUP_1, tlv.encode(tlv.Tag.Salt, SALT, tlv.Tag.PublicKey, PUBLIC_KEY)],
  ['PAIR_PIN_SETUP_1', PAIR_PIN_SETUP_1, bplistCreator({ pk: PUBLIC_KEY, salt: SALT })],
  ['PAIR_VERIFY_HAP_2', PAIR_VERIFY_HAP_2, SALT],
  ['AUTH_SETUP', AUTH_SETUP, SALT],
]) {
  test(`the ${name} reply body is not logged with debug on`, t => {
    const lines = captureConsole(t);
    const { client } = clientAt(t, status, { debug: true });
    client.verifier_hap_1 = { sharedSecret: Buffer.alloc(32) };
    client.sendNextRequest = () => {}; // the reply is under test
    reply(client, body);
    const output = lines.all.join('\n');
    assert.match(output, /incoming-res: [\s\S]*200 OK[\s\S]*<pairing body>/);
    assert.notStrictEqual(client.status, status, 'the reply was handled');
    for (const marker of [SALT, PUBLIC_KEY.subarray(0, 17)]) {
      for (const shown of [marker.toString(), marker.toString('hex'), marker.toString('hex').match(/../g).join(' '), [...marker].join(',')]) {
        assert.ok(!output.includes(shown), `logged ${shown}`);
      }
    }
  });
}

test('always-on lines show receiver data only as numbers', async t => {
  const lines = captureConsole(t);
  const { client } = clientAt(t, SETUP_AP2_2, {});
  await client.sendNextRequest();
  client.controlsocket.emit('message', Buffer.from('MARKER'), {});
  client.sendNextRequest = () => {};
  client.status = SETUP_AP2_1;
  reply(client, bplistCreator({ eventPort: 7000, timingPort: { toString: 'MARKER', valueOf: 'MARKER' } }));
  client.status = PAIR_SETUP_1;
  reply(client, tlv.encode(tlv.Tag.BackOff, Buffer.from([30, 0]), tlv.Tag.Salt, SALT, tlv.Tag.PublicKey, PUBLIC_KEY));
  assert.ok(lines.all.includes('controlsocket.data 6'));
  assert.ok(lines.all.includes('timing port ok not a number'));
  assert.ok(lines.all.some(line => line.includes('Try again in 30 seconds')));
  assert.doesNotMatch(lines.all.join('\n'), /MARKER|<Buffer/);
});

test('a device that has to recreate its client does not turn debug on by itself', t => {
  captureConsole(t);
  t.mock.method(RTSP.Client.prototype, 'startHandshake', () => {});
  const device = new AirTunesDevice('127.0.0.1', new events.EventEmitter(), { port: 7000 }, 0, []);
  device.rtsp = null;
  device.doHandshake();
  assert.strictEqual(device.rtsp.debug, false);
});

// Runs an AirPlay 2 session from the SETUP reply to 'ready' with this eventPort,
// without connecting anywhere. Every request sent is answered with a 200.
async function sessionWithEventPort(t, eventPort) {
  const lines = captureConsole(t);
  const eventSocket = Object.assign(new events.EventEmitter(), { destroy() {}, write() {} });
  const connect = t.mock.method(net, 'connect', () => eventSocket);
  const { client, sent } = clientAt(t, SETUP_AP2_1, {});
  client.sharedSecret = Buffer.alloc(32, 1);
  let ready = false;
  client.on('ready', () => { ready = true; });
  await client.sendNextRequest();
  for (let answered = 0; !ready; answered++) {
    assert.strictEqual(sent.length, answered + 1, `the handshake stalled after ${sent.at(-1).toString().split(' ')[0]}`);
    if (client.status === SETUP_AP2_2) client.eventPort = eventPort;
    reply(client, bplistCreator({ timingPort: 1, streams: [{ dataPort: 1, controlPort: 1 }] }));
    await new Promise(resolve => setImmediate(resolve)); // lets an unhandled rejection surface
  }
  assert.ok(sent.some(request => request.toString().startsWith('RECORD ')));
  return { lines, connect, eventSocket };
}

// What the plist parser makes of a 16-byte integer: an object holding a BigInt.
function parsedSixteenByteInteger(value) {
  const integer = Buffer.alloc(17);
  integer[0] = 0x14;
  integer.writeUInt32BE(value, 13);
  const trailer = Buffer.alloc(32);
  trailer[6] = 1; // offset size
  trailer[7] = 1; // reference size
  trailer[15] = 1; // object count
  trailer[31] = 8 + integer.length; // offset table position
  return bplistParser.parseBuffer(Buffer.concat([Buffer.from('bplist00'), integer, Buffer.from([8]), trailer]))[0];
}

for (const eventPort of ['/tmp/PATH-MARKER', '7000', 0, -1, 70000, 1.5, NaN, Infinity, 7000n, parsedSixteenByteInteger(7000),
  { port: 'OBJECT-MARKER' }, undefined]) {
  test(`eventPort ${format(eventPort)} (${typeof eventPort}) is skipped with one line and the session becomes ready`, async t => {
    const { lines, connect } = await sessionWithEventPort(t, eventPort);
    assert.strictEqual(connect.mock.callCount(), 0);
    assert.deepStrictEqual(lines.errors, [SKIPPED]);
    assert.strictEqual(lines.all.filter(line => /event channel|eventPort/i.test(line)).length, 1);
    assert.doesNotMatch(lines.all.join('\n'), /MARKER|7000/);
  });
}

for (const eventPort of [1, 65535]) {
  test(`eventPort ${eventPort} is connected to, and an error is logged by its code only`, async t => {
    const { lines, connect, eventSocket } = await sessionWithEventPort(t, eventPort);
    assert.deepStrictEqual(connect.mock.calls.map(call => call.arguments), [[eventPort, '127.0.0.1']]);
    eventSocket.emit('error', Object.assign(new Error('MARKER'), { code: 'ECONNREFUSED' }));
    assert.deepStrictEqual(lines.errors, []);
    assert.ok(lines.all.includes('eventsocket.error ECONNREFUSED'));
    assert.doesNotMatch(lines.all.join('\n'), /MARKER/);
  });
}
