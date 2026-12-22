const test = require('node:test');
const assert = require('node:assert');
const dgram = require('dgram');
const { format } = require('util');
const RTSP = require('../lib/rtsp');
const UDPServers = require('../lib/udp_servers');
const { describePort, isValidPort } = require('../lib/util');
const { fakeReceiver, startSending, until } = require('./fake_receiver');

const HOST = '127.0.0.1';
const refusedLine = (name, shown) => `Refusing ${HOST}: the SETUP response had no valid ${name} port (${shown})`;
const timingLine = shown => `Ignoring the timing port of ${HOST}: the SETUP response had no valid timing port (${shown})`;
const INVALID_PORTS = ['7000', 'PORT-MARKER', 0, -1, 65536, 70000, 1.5, NaN, { port: 'PORT-MARKER' }, undefined];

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

async function assertRefused(t, replies, airplay2, name, shown) {
  const { statuses, errors, receiver, healthy, assertUnaffected } = await besideHealthyReceiver(t, replies, airplay2);
  await until(() => statuses().includes('stopped'), 'the refusal');
  await assertUnaffected(healthy);
  assert.deepStrictEqual(portErrors(errors), [refusedLine(name, shown)]); // says why, so check it first
  assert.deepStrictEqual(statuses(), ['refused', 'stopped']);
  assert.ok(!receiver.methods.includes('RECORD'));
  assert.strictEqual(receiver.audioPackets.length, 0);
}

async function assertPlays(t, replies, airplay2, timingShown) {
  const { statuses, errors, logged, receiver, healthy, assertUnaffected } = await besideHealthyReceiver(t, replies, airplay2);
  await until(() => receiver.audioPackets.length > 5 && receiver.controlPackets.length > 5, 'audio and syncs');
  await assertUnaffected(healthy);
  assert.ok(statuses().includes('ready'));
  assert.ok(receiver.audioPackets.every(packet => packet.length > 20 && packet[0] === 0x80));
  assert.ok(receiver.controlPackets.every(packet => packet.length === 20 && packet.readUInt16BE(0) === 0x80d4));
  assert.deepStrictEqual(portErrors(errors), []);
  if (timingShown) assert.strictEqual(logged.filter(line => line === timingLine(timingShown)).length, 1);
}

test('isValidPort accepts only integers from 1 to 65535', () => {
  for (const port of [1, 7000, 65535]) assert.strictEqual(isValidPort(port), true);
  for (const port of [...INVALID_PORTS, null, true, Infinity, 7000n, [7000]]) assert.strictEqual(isValidPort(port), false, format(port));
});

test('describePort shows only numbers', () => {
  const cases = [[70000, '70000'], [-1, '-1'], [1.5, '1.5'], [NaN, 'NaN'], [Infinity, 'Infinity'], [undefined, 'missing'], [null, 'missing'],
    ['7000', 'string'], [{ port: 1 }, 'object'], [[7000], 'object'], [true, 'boolean'], [7000n, 'bigint']];
  for (const [port, shown] of cases) assert.strictEqual(describePort(port), shown);
});

for (const port of INVALID_PORTS) {
  const shown = typeof port === 'number' ? String(port) : port === undefined ? 'missing' : typeof port;
  test(`AirPlay 2 dataPort ${format(port)} (${typeof port}) refuses only that receiver`, t =>
    assertRefused(t, { setup2: ports => ({ streams: [{ ...entry('dataPort', port), controlPort: ports.control }] }) }, true, 'audio', shown));

  test(`AirPlay 2 controlPort ${format(port)} (${typeof port}) refuses only that receiver`, t =>
    assertRefused(t, { setup2: ports => ({ streams: [{ dataPort: ports.audio, ...entry('controlPort', port) }] }) }, true, 'control', shown));

  test(`AirPlay 2 timingPort ${format(port)} (${typeof port}) is ignored`, t =>
    assertPlays(t, { setup1: () => ({ eventPort: 0, ...entry('timingPort', port) }) }, true, shown));
}

for (const [name, reply] of [['no streams', {}], ['empty streams', { streams: [] }]]) {
  test(`an AirPlay 2 SETUP reply with ${name} refuses only that receiver`, t => assertRefused(t, { setup2: () => reply }, true, 'audio', 'missing'));
}

for (const port of ['0', '65536', '70000', '9'.repeat(400)]) {
  const shown = String(Number(port));
  test(`AirPlay 1 server_port=${shown} refuses only that receiver`, t =>
    assertRefused(t, { transport: ports => `server_port=${port};control_port=${ports.control}` }, false, 'audio', shown));

  test(`AirPlay 1 control_port=${shown} refuses only that receiver`, t =>
    assertRefused(t, { transport: ports => `server_port=${ports.audio};control_port=${port}` }, false, 'control', shown));

  test(`AirPlay 1 timing_port=${shown} is ignored`, t =>
    assertPlays(t, { transport: ports => `server_port=${ports.audio};control_port=${ports.control};timing_port=${port}` }, false, shown));
}

test('an AirPlay 1 port followed by other text is still read up to the text', t =>
  assertPlays(t, { transport: ports => `server_port=${ports.audio}abc;control_port=${ports.control}.5` }, false));

// Nothing to read as a number, so the same as a missing port.
for (const value of ['', '-1', 'NaN', 'PORT-MARKER', undefined]) {
  const field = name => value === undefined ? '' : `${name}=${value};`;
  test(`AirPlay 1 server_port=${value} refuses only that receiver`, t =>
    assertRefused(t, { transport: ports => `${field('server_port')}control_port=${ports.control}` }, false, 'audio', 'missing'));

  test(`AirPlay 1 control_port=${value} refuses only that receiver`, t =>
    assertRefused(t, { transport: ports => `${field('control_port')}server_port=${ports.audio}` }, false, 'control', 'missing'));

  test(`AirPlay 1 timing_port=${value} is ignored`, t =>
    assertPlays(t, { transport: ports => `${field('timing_port')}server_port=${ports.audio};control_port=${ports.control}` }, false, 'missing'));
}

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

test('a sync is not sent, and nothing fails, without a control port', async t => {
  const servers = new UDPServers();
  t.after(() => servers.close());
  await new Promise(resolve => { servers.once('ports', resolve); servers.bind(HOST); });
  const failures = [];
  servers.on('socket_error', error => failures.push(error));
  const send = t.mock.method(servers.control.socket, 'send', () => {});
  for (const controlPort of [null, undefined, 0]) servers.sendControlSync(1, { controlPort, host: HOST });
  assert.strictEqual(send.mock.callCount(), 0);
  servers.sendControlSync(1, { controlPort: 7000, host: HOST });
  assert.strictEqual(send.mock.callCount(), 1);
  assert.deepStrictEqual(failures, []);
});

test('each UDP socket has an error listener as soon as it is bound', async t => {
  const servers = new UDPServers();
  t.after(() => servers.close());
  const failures = [], listenerCounts = [];
  servers.on('socket_error', error => failures.push(error.code));
  const bound = new Promise(resolve => servers.once('ports', resolve));
  servers.bind(HOST);
  for (const { socket } of [servers.control, servers.timing]) {
    socket.once('listening', () => { listenerCounts.push(socket.listenerCount('error')); });
  }
  await bound;
  assert.deepStrictEqual(listenerCounts, [1, 1]);
  for (const { socket } of [servers.control, servers.timing]) socket.emit('error', { code: 'EFAKE' });
  assert.deepStrictEqual(failures, ['EFAKE', 'EFAKE']);
});

// The AirPlay 2 handshake has its own timing and control sockets.
test('a failing socket of an AirPlay 2 handshake ends only that session, once', async t => {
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
      t.mock.method(socket, 'send', () => { throw Object.assign(new Error('MARKER'), { code: 'EFAKE' }); });
      socket.emit('message', Buffer.concat([Buffer.from([0x80, 0xd2]), Buffer.alloc(30)]), { address: HOST, port: 7000 });
      assert.strictEqual(ends.length, 1, 'a send that throws ends the session');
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
