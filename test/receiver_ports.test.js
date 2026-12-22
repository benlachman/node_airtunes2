const test = require('node:test');
const assert = require('node:assert');
const dgram = require('dgram');
const { format, inspect } = require('util');
const RTSP = require('../lib/rtsp');
const UDPServers = require('../lib/udp_servers');
const config = require('../lib/config');
const { describePort, usablePort } = require('../lib/util');
const { fakeReceiver, startSending, until } = require('./fake_receiver');

const HOST = '127.0.0.1';
const refusedLine = shown => `Refusing ${HOST}: the SETUP response had no valid audio port (${shown})`;
const noSyncLine = shown => `Not sending sync packets to ${HOST}: the SETUP response had no valid control port (${shown})`;
const timingLine = shown => `Ignoring the timing port of ${HOST}: the SETUP response had no valid timing port (${shown})`;
const INVALID_PORTS = ['70000', '0', '', '-1', '1.5', ' 7000', '7000\n', '0x1b58', 'PORT-MARKER', 0, -1, 65536, 70000, 1.5, NaN, { port: 'PORT-MARKER' }, undefined];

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

async function assertRefused(t, replies, airplay2, shown) {
  const { statuses, errors, receiver, healthy, assertUnaffected } = await besideHealthyReceiver(t, replies, airplay2);
  await until(() => statuses().includes('stopped'), 'the refusal');
  await assertUnaffected(healthy);
  assert.deepStrictEqual(portErrors(errors), [refusedLine(shown)]); // says why, so check it first
  assert.deepStrictEqual(statuses(), ['refused', 'stopped']);
  assert.ok(!receiver.methods.includes('RECORD'));
  assert.strictEqual(receiver.audioPackets.length, 0);
}

async function assertPlaysWithoutSync(t, replies, airplay2, shown) {
  const { device, statuses, errors, receiver, healthy, assertUnaffected } = await besideHealthyReceiver(t, replies, airplay2);
  const send = t.mock.method(device.udpServers.control.socket, 'send');
  await until(() => receiver.audioPackets.length > 5, 'audio');
  device.onSyncNeeded(1); // the pool never calls this without a control port, but others may
  await assertUnaffected(healthy);
  assert.ok(statuses().includes('ready'));
  assert.ok(!statuses().includes('stopped'));
  assert.strictEqual(device.controlPort, null);
  assert.strictEqual(send.mock.callCount(), 0);
  assert.deepStrictEqual(portErrors(errors), [noSyncLine(shown)]);
}

async function assertPlays(t, replies, airplay2, timingShown) {
  const { statuses, errors, logged, receiver, healthy, assertUnaffected } = await besideHealthyReceiver(t, replies, airplay2);
  await until(() => receiver.audioPackets.length > 5 && receiver.controlPackets.length > 5, 'audio and syncs');
  await assertUnaffected(healthy);
  assert.ok(statuses().includes('ready'));
  assert.ok(receiver.audioPackets.every(packet => packet.length > 20 && packet[0] === 0x80));
  assert.ok(receiver.controlPackets.every(packet => packet.length === 20 && packet.readUInt16BE(0) === 0x80d4));
  assert.deepStrictEqual(portErrors(errors), []);
  const ignored = logged.filter(line => line.startsWith('Ignoring the timing port'));
  assert.deepStrictEqual(ignored, timingShown ? [timingLine(timingShown)] : []);
}

test('usablePort gives a number from 1 to 65535, also for a string of digits, or null', () => {
  for (const port of [1, 7000, 65535]) {
    assert.strictEqual(usablePort(port), port);
    assert.strictEqual(usablePort(String(port)), port);
  }
  assert.strictEqual(usablePort('007000'), 7000);
  for (const port of [...INVALID_PORTS, '65536', '9'.repeat(400), null, true, Infinity, 7000n, [7000], ['7000'], new String('7000')]) {
    assert.strictEqual(usablePort(port), null, format(port));
  }
});

test('AirPlay 2 ports sent as strings of digits are used as numbers', async t => {
  const { device, receiver, statuses, errors, logged, healthy, assertUnaffected } = await besideHealthyReceiver(t, {
    setup1: ports => ({ eventPort: 0, timingPort: String(ports.timing) }),
    setup2: ports => ({ streams: [{ dataPort: String(ports.audio), controlPort: String(ports.control) }] }),
  }, true);
  await until(() => receiver.audioPackets.length > 5 && receiver.controlPackets.length > 5, 'audio and syncs');
  await assertUnaffected(healthy);
  assert.ok(statuses().includes('ready'));
  assert.deepStrictEqual([device.serverPort, device.controlPort, device.timingPort],
    [receiver.ports.audio, receiver.ports.control, receiver.ports.timing]);
  assert.deepStrictEqual(portErrors(errors), []);
  assert.ok(logged.includes(`timing port ok ${receiver.ports.timing}`));
});

test('describePort shows only numbers', () => {
  const cases = [[70000, '70000'], [-1, '-1'], [1.5, '1.5'], [NaN, 'NaN'], [Infinity, 'Infinity'], [undefined, 'missing'], [null, 'missing'],
    ['7000', 'string'], [{ port: 1 }, 'object'], [[7000], 'object'], [true, 'boolean'], [7000n, 'bigint']];
  for (const [port, shown] of cases) assert.strictEqual(describePort(port), shown);
});

for (const port of INVALID_PORTS) {
  const shown = typeof port === 'number' ? String(port) : port === undefined ? 'missing' : typeof port;
  const timingShown = [undefined, 0, '0'].includes(port) ? undefined : shown;
  test(`AirPlay 2 dataPort ${inspect(port)} (${typeof port}) refuses only that receiver`, t =>
    assertRefused(t, { setup2: ports => ({ streams: [{ ...entry('dataPort', port), controlPort: ports.control }] }) }, true, shown));

  test(`AirPlay 2 controlPort ${inspect(port)} (${typeof port}) plays without sync packets`, t =>
    assertPlaysWithoutSync(t, { setup2: ports => ({ streams: [{ dataPort: ports.audio, ...entry('controlPort', port) }] }) }, true, shown));

  test(`AirPlay 2 timingPort ${inspect(port)} (${typeof port}) is ignored`, t =>
    assertPlays(t, { setup1: () => ({ eventPort: 0, ...entry('timingPort', port) }) }, true, timingShown));
}

for (const [name, reply] of [['no streams', {}], ['empty streams', { streams: [] }]]) {
  test(`an AirPlay 2 SETUP reply with ${name} refuses only that receiver`, t => assertRefused(t, { setup2: () => reply }, true, 'missing'));
}

for (const port of ['0', '65536', '70000', '9'.repeat(400)]) {
  const shown = String(Number(port));
  test(`AirPlay 1 server_port=${shown} refuses only that receiver`, t =>
    assertRefused(t, { transport: ports => `server_port=${port};control_port=${ports.control}` }, false, shown));

  test(`AirPlay 1 control_port=${shown} plays without sync packets`, t =>
    assertPlaysWithoutSync(t, { transport: ports => `server_port=${ports.audio};control_port=${port}` }, false, shown));

  test(`AirPlay 1 timing_port=${shown} is ignored`, t =>
    assertPlays(t, { transport: ports => `server_port=${ports.audio};control_port=${ports.control};timing_port=${port}` }, false, port === '0' ? undefined : shown));
}

test('an AirPlay 1 port followed by other text is still read up to the text', t =>
  assertPlays(t, { transport: ports => `server_port=${ports.audio}abc;control_port=${ports.control}.5` }, false));

// Nothing to read as a number, so the same as a missing port.
for (const value of ['', '-1', 'NaN', 'PORT-MARKER', undefined]) {
  const field = name => value === undefined ? '' : `${name}=${value};`;
  test(`AirPlay 1 server_port=${value} refuses only that receiver`, t =>
    assertRefused(t, { transport: ports => `${field('server_port')}control_port=${ports.control}` }, false, 'missing'));

  test(`AirPlay 1 control_port=${value} plays without sync packets`, t =>
    assertPlaysWithoutSync(t, { transport: ports => `${field('control_port')}server_port=${ports.audio}` }, false, 'missing'));

  test(`AirPlay 1 timing_port=${value} is ignored`, t =>
    assertPlays(t, { transport: ports => `${field('timing_port')}server_port=${ports.audio};control_port=${ports.control}` }, false));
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

function usePlatform(t, platform) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...original, value: platform });
  t.after(() => Object.defineProperty(process, 'platform', original));
}

// Collects every 'ports' event of a new pair of sockets.
async function bindResults(t) {
  const servers = new UDPServers(), results = [];
  t.after(() => servers.close());
  servers.on('ports', error => results.push(error));
  servers.on('socket_error', error => results.push(error));
  servers.bind(HOST);
  const sockets = [servers.control.socket, servers.timing.socket];
  await until(() => results.length, 'the ports');
  await new Promise(resolve => setTimeout(resolve, 50));
  return { servers, sockets, results };
}

test('on macOS the ports in use are skipped, one listener per event', async t => {
  usePlatform(t, 'darwin');
  const { udp_default_port } = config;
  const occupants = [];
  t.after(() => occupants.forEach(socket => socket.close()));
  for (const offset of [0, 1, 3]) {
    const occupant = dgram.createSocket('udp4');
    occupants.push(occupant);
    await new Promise((resolve, reject) => occupant.once('error', reject).bind(udp_default_port + offset, resolve));
  }
  const { servers, sockets, results } = await bindResults(t);
  assert.deepStrictEqual(results, [null]);
  assert.deepStrictEqual([servers.control.port, servers.timing.port], [udp_default_port + 2, udp_default_port + 4]);
  sockets.forEach((socket, index) => {
    assert.strictEqual(socket.address().port, [servers.control, servers.timing][index].port);
    assert.strictEqual(socket.listenerCount('error'), 1);
    assert.strictEqual(socket.listenerCount('listening'), 0);
  });
});

const failure = () => Object.assign(new Error('MARKER'), { code: 'EACCES' });
const FAILING_BINDS = {
  'an error event': function() { process.nextTick(() => this.emit('error', failure())); },
  'an exception': () => { throw failure(); },
};

for (const [how, bind] of Object.entries(FAILING_BINDS)) {
  for (const platform of ['darwin', 'linux']) {
    test(`a bind that fails with ${how} is reported once and closes both sockets, ${platform}`, async t => {
      usePlatform(t, platform);
      const close = t.mock.method(dgram.Socket.prototype, 'close');
      t.mock.method(dgram.Socket.prototype, 'bind', bind);
      const servers = new UDPServers(), errors = [];
      servers.on('ports', error => errors.push(error.code));
      servers.bind(HOST);
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.deepStrictEqual(errors, ['EACCES']);
      assert.strictEqual(close.mock.callCount(), 2);
      assert.deepStrictEqual([servers.control.socket, servers.timing.socket], [null, null]);
    });
  }
}

for (const listening of [false, true]) {
  test(`a bind failure ends only that device, ${listening ? 'with' : 'without'} an 'error' listener`, async t => {
    const healthy = await fakeReceiver(t), receiver = await fakeReceiver(t);
    const { add, assertUnaffected } = startSending(t);
    const other = add(healthy, false);
    await until(() => other.statuses().includes('ready'), 'the healthy receiver');
    const mocked = t.mock.method(dgram.Socket.prototype, 'bind', FAILING_BINDS['an error event']);
    const { device, statuses } = add(receiver, false), errors = [];
    if (listening) device.on('error', (...args) => errors.push(args));
    await until(() => statuses().includes('stopped'), 'the end');
    mocked.mock.restore();
    await assertUnaffected(healthy);
    assert.deepStrictEqual(statuses(), ['stopped']);
    assert.deepStrictEqual(errors, listening ? [['udp_ports', 'EACCES']] : []);
    assert.strictEqual(device.audioSocket, null);
    assert.deepStrictEqual(receiver.methods, []);
  });
}

// The AirPlay 2 handshake has its own timing and control sockets.
test('a failing socket of an AirPlay 2 handshake ends only that session, once', async t => {
  const errors = [];
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', (...args) => errors.push(format(...args)));
  for (const [socketName, status] of [['timingsocket', 23], ['controlsocket', 24]]) {
    const client = new RTSP.Client(50, null, { lastSeq: 0 }, { airplay2: true });
    Object.assign(client, { status, hostip: HOST, controlPort: 0, timingPort: 0 });
    client.credentials = { encrypt: buffer => buffer, writeKey: Buffer.alloc(32) };
    client.socket = { write() {}, destroy() {}, address: () => ({ address: HOST }), remoteAddress: HOST };
    const ends = [];
    client.on('end', (...reason) => ends.push(reason));
    t.after(() => { client.cleanup('stopped'); });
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
