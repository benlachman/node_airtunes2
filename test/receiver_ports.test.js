const test = require('node:test');
const assert = require('node:assert');
const dgram = require('dgram');
const events = require('events');
const { format } = require('util');
const Devices = require('../lib/devices');
const RTSP = require('../lib/rtsp');
const UDPServers = require('../lib/udp_servers');
const { isValidPort } = require('../lib/util');
const { fakeReceiver } = require('./fake_receiver');

const HOST = '127.0.0.1';
const REFUSED = `Refusing ${HOST}: the SETUP response had no valid audio port`;
const NO_SYNC = `Not sending sync packets to ${HOST}: the SETUP response had no valid control port`;
const INVALID_PORTS = ['7000', 'PORT-MARKER', 0, -1, 65536, 70000, 1.5, NaN, { port: 'PORT-MARKER' }, undefined];

async function until(condition, what) {
  const deadline = Date.now() + 10000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

// The device pool with a sender that emits a packet and a sync every few
// milliseconds. Fails the test on any uncaught exception or unhandled rejection.
function startSending(t) {
  const errors = [], fatal = [], statuses = {};
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', (...args) => errors.push(format(...args)));
  const onFatal = error => fatal.push(error);
  process.on('uncaughtException', onFatal);
  process.on('unhandledRejection', onFatal);

  const audioOut = Object.assign(new events.EventEmitter(), { lastSeq: 0 });
  const devices = new Devices(audioOut);
  devices.init();
  devices.on('status', (key, status, detail) => (statuses[key] ??= []).push(detail === '' ? status : [status, detail]));
  let seq = 0;
  const timer = setInterval(() => {
    seq += 1;
    audioOut.emit('need_sync', seq);
    audioOut.emit('packet', { seq, timestamp: seq * 352, pcm: Buffer.alloc(1408), alac: null });
  }, 5);
  const added = [], audioSockets = [];
  t.after(() => {
    clearInterval(timer);
    for (const device of added) device.rtsp?.cleanup('stopped');
    for (const socket of audioSockets) socket.close(); // cleanup() leaves it open
    process.off('uncaughtException', onFatal);
    process.off('unhandledRejection', onFatal);
  });
  const add = (receiver, airplay2) => {
    const device = devices.add('airtunes', HOST, { port: receiver.port, airplay2, txt: [] });
    added.push(device);
    audioSockets.push(device.audioSocket);
    return { device, statuses: () => statuses[device.key] ?? [] };
  };
  // Another receiver still gets audio and syncs from now on, and nothing was fatal.
  const assertUnaffected = async other => {
    const audio = other.audioPackets.length, control = other.controlPackets.length;
    await until(() => other.audioPackets.length > audio + 5 && other.controlPackets.length > control + 5, 'the other receiver');
    assert.deepStrictEqual(fatal, []);
  };
  return { add, errors, assertUnaffected };
}

const portErrors = errors => errors.filter(line => !/^Skipping the event channel|DeprecationWarning/.test(line));
// A plist entry, or nothing for undefined, which a plist cannot hold.
const entry = (name, value) => value === undefined ? {} : { [name]: value };

// Runs a receiver with these SETUP replies next to a healthy one.
async function besideHealthyReceiver(t, replies, airplay2) {
  const receiver = await fakeReceiver(t, replies), healthy = await fakeReceiver(t);
  const sending = startSending(t);
  const healthyDevice = sending.add(healthy, false);
  await until(() => healthyDevice.statuses().includes('ready'), 'the healthy receiver');
  return { ...sending, ...sending.add(receiver, airplay2), receiver, healthy };
}

async function assertRefused(t, replies, airplay2) {
  const { statuses, errors, receiver, healthy, assertUnaffected } = await besideHealthyReceiver(t, replies, airplay2);
  await until(() => statuses().includes('stopped'), 'the refusal');
  await assertUnaffected(healthy);
  assert.deepStrictEqual(statuses(), ['refused', 'stopped']);
  assert.deepStrictEqual(portErrors(errors), [REFUSED]);
  assert.ok(!receiver.methods.includes('RECORD'));
  assert.strictEqual(receiver.audioPackets.length, 0);
}

async function assertPlaysWithoutSync(t, replies, airplay2) {
  const { statuses, errors, receiver, healthy, assertUnaffected } = await besideHealthyReceiver(t, replies, airplay2);
  await until(() => receiver.audioPackets.length > 5, 'audio');
  await assertUnaffected(healthy);
  assert.ok(statuses().includes('ready'));
  assert.ok(!statuses().includes('stopped'));
  assert.strictEqual(receiver.controlPackets.length, 0);
  assert.deepStrictEqual(portErrors(errors), [NO_SYNC]);
}

async function assertPlays(t, replies, airplay2) {
  const { statuses, errors, receiver, healthy, assertUnaffected } = await besideHealthyReceiver(t, replies, airplay2);
  await until(() => receiver.audioPackets.length > 5 && receiver.controlPackets.length > 5, 'audio and syncs');
  await assertUnaffected(healthy);
  assert.ok(statuses().includes('ready'));
  assert.ok(receiver.audioPackets.every(packet => packet.length > 20 && packet[0] === 0x80));
  assert.ok(receiver.controlPackets.every(packet => packet.length === 20 && packet.readUInt16BE(0) === 0x80d4));
  assert.deepStrictEqual(portErrors(errors), []);
}

test('isValidPort accepts only integers from 1 to 65535', () => {
  for (const port of [1, 7000, 65535]) assert.strictEqual(isValidPort(port), true);
  for (const port of [...INVALID_PORTS, null, true, Infinity, 7000n, [7000]]) assert.strictEqual(isValidPort(port), false, format(port));
});

for (const port of INVALID_PORTS) {
  test(`AirPlay 2 dataPort ${format(port)} (${typeof port}) refuses only that receiver`, t =>
    assertRefused(t, { setup2: ports => ({ streams: [{ ...entry('dataPort', port), controlPort: ports.control }] }) }, true));

  test(`AirPlay 2 controlPort ${format(port)} (${typeof port}) plays without sync packets`, t =>
    assertPlaysWithoutSync(t, { setup2: ports => ({ streams: [{ dataPort: ports.audio, ...entry('controlPort', port) }] }) }, true));

  test(`AirPlay 2 timingPort ${format(port)} (${typeof port}) is ignored`, t =>
    assertPlays(t, { setup1: () => ({ eventPort: 0, ...entry('timingPort', port) }) }, true));
}

for (const [name, reply] of [['no streams', {}], ['empty streams', { streams: [] }]]) {
  test(`an AirPlay 2 SETUP reply with ${name} refuses only that receiver`, t => assertRefused(t, { setup2: () => reply }, true));
}

for (const port of ['0', '65536', '70000', '9'.repeat(400)]) {
  const shown = port.slice(0, 5);
  test(`AirPlay 1 server_port=${shown} refuses only that receiver`, t =>
    assertRefused(t, { transport: ports => `server_port=${port};control_port=${ports.control}` }, false));

  test(`AirPlay 1 control_port=${shown} plays without sync packets`, t =>
    assertPlaysWithoutSync(t, { transport: ports => `server_port=${ports.audio};control_port=${port}` }, false));

  test(`AirPlay 1 timing_port=${shown} is ignored`, t =>
    assertPlays(t, { transport: ports => `server_port=${ports.audio};control_port=${ports.control};timing_port=${port}` }, false));
}

test('an AirPlay 1 port followed by other text is still read up to the text', t =>
  assertPlays(t, { transport: ports => `server_port=${ports.audio}abc;control_port=${ports.control}.5` }, false));

test('an AirPlay 1 port that is missing or has no leading digits still falls back to 4533', t => {
  t.mock.method(console, 'error', () => {});
  for (const value of [undefined, '', '-1', 'NaN', 'abc', '{}']) {
    const client = new RTSP.Client(50, null, { lastSeq: 0 }, {});
    const names = ['server_port', 'control_port', 'timing_port'];
    const configs = [];
    client.on('config', config => configs.push(config));
    assert.strictEqual(client.parsePorts(value === undefined ? {} : { Transport: names.map(name => `${name}=${value}`).join(';') }), true);
    assert.deepStrictEqual(names.map(name => configs[0][name]), [4533, 4533, 4533]);
  }
});

for (const airplay2 of [false, true]) {
  test(`valid ports get the audio and sync packets, AirPlay ${airplay2 ? 2 : 1}`, t => assertPlays(t, {}, airplay2));
}

// Failures of the sockets themselves, with valid ports.
for (const [name, fail] of Object.entries({
  'an audio send that throws': (t, device) => t.mock.method(device.audioSocket, 'send', () => { throw Object.assign(new Error('MARKER'), { code: 'EFAKE' }); }),
  'a control send that throws': (t, device) => t.mock.method(device.udpServers.control.socket, 'send', () => { throw Object.assign(new Error('MARKER'), { code: 'EFAKE' }); }),
  'an audio socket error': (t, device) => repeatError(device.audioSocket),
  'a control socket error': (t, device) => repeatError(device.udpServers.control.socket),
  'a timing socket error': (t, device) => repeatError(device.udpServers.timing.socket),
})) {
  test(`${name} ends only that device, once`, async t => {
    const { device, statuses, errors, healthy, assertUnaffected } = await besideHealthyReceiver(t, {}, false);
    await until(() => statuses().includes('ready'), 'ready');
    fail(t, device);
    await until(() => statuses().includes('stopped'), 'the end');
    await assertUnaffected(healthy);
    assert.deepStrictEqual(statuses(), ['pair_success', 'ready', 'stopped']);
    assert.deepStrictEqual(errors, [`Ending the session with ${HOST}: UDP socket error EFAKE`]);
  });
}

function repeatError(socket) {
  for (let count = 0; count < 3; count++) socket.emit('error', Object.assign(new Error('MARKER'), { code: 'EFAKE' }));
}

function timingRequest() {
  const request = Buffer.alloc(32);
  request.writeUInt32BE(1234, 24);
  return request;
}

test('short datagrams and a source port of 0 are ignored, and timing requests are still answered', async t => {
  const servers = new UDPServers();
  t.after(() => servers.close());
  const failures = [], resends = [];
  servers.on('socket_error', error => failures.push(error));
  servers.on('resendRequested', (seq, count) => resends.push([seq, count]));
  await new Promise(resolve => { servers.once('ports', resolve); servers.bind(HOST); });
  const { control, timing } = servers;
  for (const { socket } of [control, timing]) {
    for (const length of [0, 1, 4, 7, 31]) socket.emit('message', Buffer.alloc(length, 0xd5), { address: HOST, port: 7000 });
  }
  timing.socket.emit('message', timingRequest(), { address: HOST, port: 0 });
  assert.deepStrictEqual(failures, []);

  control.socket.emit('message', Buffer.from([0x80, 0xd5, 0, 1, 0, 9, 0, 2]), { address: HOST, port: 7000 });
  assert.deepStrictEqual(resends.at(-1), [9, 2]);

  const receiver = dgram.createSocket('udp4');
  t.after(() => receiver.close());
  const replied = new Promise(resolve => receiver.once('message', resolve));
  await new Promise(resolve => receiver.bind(0, HOST, resolve));
  timing.socket.emit('message', timingRequest(), receiver.address());
  assert.strictEqual((await replied).readUInt32BE(8), 1234);
});

// The AirPlay 2 handshake has its own timing and control sockets.
test('the sockets of an AirPlay 2 handshake survive bad datagrams and end only the session on an error', async t => {
  const errors = [];
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', (...args) => errors.push(format(...args)));
  for (const [socketName, status] of [['timingsocket', 23], ['controlsocket', 24]]) {
    const client = new RTSP.Client(50, null, { lastSeq: 0 }, { airplay2: true });
    Object.assign(client, { status, hostip: HOST, controlPort: 0, timingPort: 0 });
    client.credentials = { encrypt: buffer => buffer, writeKey: Buffer.alloc(32) };
    client.socket = { write() {}, destroy() {}, address: () => ({ address: HOST }) };
    const ends = [];
    client.on('end', (...reason) => ends.push(reason));
    t.after(() => { client.clearTimeout(); client[socketName].close(); });
    await client.sendNextRequest();
    const socket = client[socketName];
    if (socketName === 'timingsocket') {
      for (const length of [0, 1, 31]) socket.emit('message', Buffer.alloc(length), { address: HOST, port: 7000 });
      socket.emit('message', timingRequest(), { address: HOST, port: 0 });
    }
    assert.deepStrictEqual(ends, []);
    if (socketName === 'timingsocket') {
      t.mock.method(socket, 'send', () => { throw Object.assign(new Error('MARKER'), { code: 'EFAKE' }); });
      socket.emit('message', timingRequest(), { address: HOST, port: 7000 });
    }
    repeatError(socket);
    assert.deepStrictEqual(ends, [['udp_socket', 'EFAKE']]);
  }
  assert.deepStrictEqual(errors, Array(2).fill(`Ending the session with ${HOST}: UDP socket error EFAKE`));
});

test('dgram.send throws on the ports that are refused, except a numeric string', async t => {
  const { port } = await fakeReceiver(t);
  const socket = dgram.createSocket('udp4');
  t.after(() => socket.close());
  const send = value => socket.send(Buffer.alloc(1), 0, 1, value, HOST);
  for (const value of [0, 70000, -1, 'abc', NaN, 7000.5, null, undefined, Infinity]) {
    assert.throws(() => send(value), { code: 'ERR_SOCKET_BAD_PORT' }, format(value));
  }
  assert.doesNotThrow(() => send(String(port)));
});

test('a Session header cannot add lines or control characters to our requests', t => {
  t.mock.method(console, 'log', () => {});
  for (const [session, sent] of [
    ['a\r\nX-Evil: 1', 'a'], ['a\nX-Evil: 1', 'a'], ['\nX-Evil: 1', 'X-Evil: 1'], ['a\rX-Evil: 1', 'a'],
    ['a\0\x0b\x1b[31m\x7fb', 'a[31mb'], ['1;timeout=60', '1;timeout=60'],
  ]) {
    const client = new RTSP.Client(50, null, { lastSeq: 0 }, {});
    t.after(() => client.cleanup('stopped'));
    const written = [];
    client.socket = { write: data => written.push(data), destroy() {}, address: () => ({ address: HOST }) };
    client.status = RTSP.requestStates.SETUP;
    const reply = `RTSP/1.0 200 OK\r\nSession: ${session}\r\nTransport: server_port=1;control_port=1\r\n\r\n`;
    client.processData(reply, Buffer.from(reply));
    const lines = written.join('').split(/\r\n|\r|\n/);
    assert.match(lines[0], /^RECORD /);
    assert.deepStrictEqual(lines.filter(line => /Session|^X-Evil/.test(line)), [`Session: ${sent}`]);
  }
});
