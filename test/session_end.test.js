const test = require('node:test');
const assert = require('node:assert');
const dgram = require('dgram');
const ed25519 = require('@noble/ed25519');
const RTSP = require('../lib/rtsp');
const config = require('../lib/config');
const { fakeReceiver, startSending, until } = require('./fake_receiver');

const CYCLES = 20;
const CLOSED = 7; // the status of a client whose session ended
const FAKE_ERROR = Object.assign(new Error('MARKER'), { code: 'EFAKE' });
const CHALLENGE = '401 Unauthorized\r\nWWW-Authenticate: Digest realm="r", nonce="n"\r\n';
const errorsOf = errors => errors.filter(line => !/^Skipping the event channel|DeprecationWarning/.test(line));

// Closing takes a moment, also for the sockets of the test before.
async function handlesAfter(milliseconds) {
  await new Promise(resolve => setTimeout(resolve, milliseconds));
  return openHandles();
}

function openHandles() {
  const counts = { UDP: 0, TCP: 0, Timeout: 0 };
  for (const name of process.getActiveResourcesInfo()) {
    if (/^UDP/i.test(name)) counts.UDP += 1;
    if (/^TCPSocket/.test(name)) counts.TCP += 1;
    if (name === 'Timeout') counts.Timeout += 1;
  }
  return counts;
}

// Fails unless each UDP socket created from now on is closed once and not used after.
function watchSockets(t) {
  const created = new Set(), closed = [], misused = [];
  const { createSocket } = dgram, { close, send } = dgram.Socket.prototype;
  t.mock.method(dgram, 'createSocket', (...args) => {
    const socket = createSocket(...args);
    created.add(socket);
    return socket;
  });
  t.mock.method(dgram.Socket.prototype, 'close', function(...args) {
    if (created.has(this)) closed.push(this);
    return close.apply(this, args);
  });
  t.mock.method(dgram.Socket.prototype, 'send', function(...args) {
    if (closed.includes(this)) misused.push(this);
    return send.apply(this, args);
  });
  return () => {
    assert.strictEqual(closed.length, created.size, 'closes per socket');
    assert.strictEqual(new Set(closed).size, created.size);
    assert.strictEqual(misused.length, 0, 'sends on a closed socket');
  };
}

// Each ending: `unanswered` or `refused` name the request that stops the handshake,
// otherwise it reaches ready. Then `end` ends the session, unless it ends by itself.
const ENDINGS = {
  'a stop': { end: ({ device }) => device.stop() },
  'a stop before the UDP ports are chosen': { immediately: true, end: ({ device }) => device.stop() },
  'a refusal': { refused: 'SETUP' },
  'a timeout': { unanswered: 'SETUP', timeout: 100 },
  'a UDP socket error': { end: ({ device }) => device.udpServers.control.socket.emit('error', FAKE_ERROR) },
  'an audio socket error': { end: ({ device }) => device.audioSocket.emit('error', FAKE_ERROR) },
  'the receiver closing the connection': { end: ({ connection }) => connection.end() },
  'the receiver resetting the connection': { end: ({ connection }) => connection.resetAndDestroy() },
  'a stop between the two SETUPs': { airplay2Only: true, unanswered: 'SETPEERS', end: ({ device }) => device.stop() },
  'the receiver closing between the two SETUPs': { airplay2Only: true, unanswered: 'SETPEERS', end: ({ connection }) => connection.end() },
  'the receiver closing during the second SETUP': { airplay2Only: true, unanswered: 'SETUP', skipped: 1, end: ({ connection }) => connection.end() },
};

for (const [name, ending] of Object.entries(ENDINGS)) {
  for (const airplay2 of ending.airplay2Only ? [true] : [false, true]) {
    test(`${CYCLES} sessions ended by ${name} leave no handle open, AirPlay ${airplay2 ? 2 : 1}`, async t => {
      let connection, held, seen;
      const receiver = await fakeReceiver(t, { respond: (request, socket) => {
        connection = socket;
        if (request === ending.refused) return '500 No\r\n';
        if (request !== ending.unanswered || seen++ < (ending.skipped ?? 0)) return;
        held = true;
        return false;
      } });
      const { add, fatal } = startSending(t);
      const { rtsp_timeout } = config;
      config.rtsp_timeout = ending.timeout ?? rtsp_timeout;
      t.after(() => { config.rtsp_timeout = rtsp_timeout; });
      const assertClosed = watchSockets(t);
      const before = await handlesAfter(50);
      let endings = 0;
      for (let cycle = 0; cycle < CYCLES; cycle++) {
        held = false;
        seen = 0;
        const { device } = add(receiver, airplay2);
        let last;
        device.on('status', status => {
          last = status;
          if (status === 'stopped') endings += 1;
        });
        if (ending.end) {
          if (!ending.immediately) await until(() => ending.unanswered ? held : last === 'ready' && device.audioCallback, name);
          ending.end({ device, connection });
        }
        await until(() => last === 'stopped', 'the end');
      }
      const after = await handlesAfter(100);
      t.diagnostic(`handles before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`);
      assert.deepStrictEqual(after, before);
      assertClosed();
      assert.strictEqual(endings, CYCLES);
      assert.deepStrictEqual(fatal, []);
    });
  }
}

test('a device stopped by an earlier listener for the same packet neither sends it nor reopens its socket', async t => {
  const receiver = await fakeReceiver(t);
  const { add, audioOut, fatal } = startSending(t);
  const assertClosed = watchSockets(t);
  let stopping = false;
  audioOut.on('packet', () => { if (stopping) device.stop(); });
  const { device, statuses } = add(receiver, false);
  await until(() => receiver.audioPackets.length > 2, 'audio');
  const { audioCallback } = device;
  stopping = true;
  await until(() => statuses().includes('stopped'), 'the stop');
  audioCallback({ seq: 1, timestamp: 352, pcm: Buffer.alloc(1408), alac: null });
  assert.strictEqual(device.audioSocket, null);
  assertClosed();
  assert.deepStrictEqual(fatal, []);
});

const PASSWORD = { password: 'secret', txt: ['flags=0x80'] }; // 0x80: a password is required

// Whether listeners of these events may end the session from inside them.
for (const [event, airplay2, options] of [['need_password', true, { txt: PASSWORD.txt }], ['need_password', true, { txt: ['flags=0x8'] }],
  ['pair_success', false], ['pair_success', true], ['ready', false], ['ready', true]]) {
  test(`stopping in a '${event}' listener is clean, AirPlay ${airplay2 ? 2 : 1} ${options?.txt ?? ''}`, async t => {
    const receiver = await fakeReceiver(t);
    const { add, audioOut, errors, fatal } = startSending(t);
    const assertClosed = watchSockets(t), before = await handlesAfter(50);
    const { device, statuses } = add(receiver, airplay2, options);
    const { rtsp } = device;
    device.on('status', status => { if (status === event || status === 'stopped') device.stop(); });
    await until(() => statuses().includes('stopped'), 'the stop');
    assert.deepStrictEqual(await handlesAfter(100), before);
    assertClosed();
    assert.strictEqual(audioOut.listenerCount('packet'), 0);
    assert.strictEqual(rtsp.status, CLOSED);
    assert.strictEqual(statuses().filter(status => status === 'stopped').length, 1);
    assert.deepStrictEqual(errorsOf(errors), []);
    assert.deepStrictEqual(fatal, []);
  });
}

// The same endings with a 'stopped' listener that throws: one line each, nothing
// uncaught, nothing left open.
async function assertThrowingListenerContained(t, name, ending, airplay2) {
  let connection, held;
  const receiver = await fakeReceiver(t, { respond: (request, socket) => {
    connection = socket;
    if (request === ending.refused) return '500 No\r\n';
    if (request === ending.unanswered) { held = true; return false; }
  } });
  const { add, audioOut, errors, fatal } = startSending(t);
  const { rtsp_timeout } = config;
  config.rtsp_timeout = ending.timeout ?? rtsp_timeout;
  t.after(() => { config.rtsp_timeout = rtsp_timeout; });
  const assertClosed = watchSockets(t), before = await handlesAfter(50);
  for (let cycle = 0; cycle < 3; cycle++) {
    held = false;
    const { device } = add(receiver, airplay2);
    let stopped = false, ready = false, finished = false;
    device.on('status', status => {
      ready ||= status === 'ready';
      if (status !== 'stopped') return;
      stopped = true;
      throw new Error('MARKER');
    });
    if (ending.end) {
      if (!ending.immediately) await until(() => ending.unanswered ? held : ready && device.audioCallback, name);
      ending.end({ device, connection });
    }
    await until(() => stopped, 'the end');
    assert.strictEqual(device.rtsp, null);
    assert.strictEqual(device.listenerCount('status'), 0);
  }
  assert.deepStrictEqual(await handlesAfter(100), before);
  assertClosed();
  assert.strictEqual(audioOut.listenerCount('packet'), 0);
  assert.deepStrictEqual(errorsOf(errors).filter(line => /cleanup/.test(line)), Array(3).fill('RTSP cleanup error from 127.0.0.1: Error'));
  assert.deepStrictEqual(fatal, []);
}

for (const [name, ending] of Object.entries(ENDINGS).filter(([, { skipped }]) => !skipped)) {
  for (const airplay2 of ending.airplay2Only ? [true] : [false, true]) {
    test(`a listener that throws after ${name} is contained, AirPlay ${airplay2 ? 2 : 1}`, t =>
      assertThrowingListenerContained(t, name, ending, airplay2));
  }
}

for (const failing of ['status', 'error']) {
  test(`a '${failing}' listener that throws after the UDP ports cannot be bound is contained`, async t => {
    const { add, errors, fatal } = startSending(t);
    const { device } = add(await fakeReceiver(t), false);
    const statuses = [];
    device.on('error', () => { if (failing === 'error') throw new Error('MARKER'); });
    device.on('status', status => { statuses.push(status); if (failing === 'status') throw new Error('MARKER'); });
    device.udpServers.bindFailed(FAKE_ERROR);
    await until(() => statuses.includes('stopped'), 'the end');
    await handlesAfter(50);
    assert.deepStrictEqual(statuses, ['stopped']);
    assert.strictEqual(device.rtsp, null);
    assert.strictEqual(errorsOf(errors).filter(line => /^RTSP cleanup error from 127\.0\.0\.1: Error$/.test(line)).length, 1);
    assert.deepStrictEqual(fatal, []);
  });
}

test('pairing with a password still reaches ready', async t => {
  const receiver = await fakeReceiver(t, { password: 'secret' });
  const { add, errors, fatal } = startSending(t);
  add(receiver, true, PASSWORD);
  await until(() => receiver.audioPackets.length > 5, 'audio');
  assert.deepStrictEqual(errorsOf(errors), []);
  assert.deepStrictEqual(fatal, []);
});

// Runs a session next to a healthy one until it stops, and expects these error lines.
async function assertEndsAlone(t, replies, options, expectedErrors, onAdded, expectedStatuses = ['stopped']) {
  const receiver = await fakeReceiver(t, replies), healthy = await fakeReceiver(t);
  const { add, errors, fatal, assertUnaffected } = startSending(t);
  const other = add(healthy, false);
  await until(() => other.statuses().includes('ready'), 'the healthy receiver');
  const { device, statuses } = add(receiver, true, options);
  onAdded?.(device);
  await until(() => statuses().includes('stopped'), 'the end');
  await new Promise(resolve => setTimeout(resolve, 100)); // for anything still pending in the ended session
  await assertUnaffected(healthy);
  assert.deepStrictEqual(statuses(), expectedStatuses);
  assert.deepStrictEqual(errorsOf(errors), expectedErrors);
  assert.deepStrictEqual(fatal, []);
}

test('an OPTIONS challenge followed by a 200, which skips the pairing, ends only that session', t => {
  let asked = 0;
  return assertEndsAlone(t, { respond: request => { if (request === 'OPTIONS' && ++asked === 1) return CHALLENGE; } }, {},
    ['RTSP error from 127.0.0.1: TypeError']);
});

test('a pair-verify reply that cannot be decrypted ends only that session', t =>
  assertEndsAlone(t, { password: 'secret', spoilVerify: true }, PASSWORD, ['RTSP error from 127.0.0.1: TypeError']));

// Signing takes no I/O, so closing the connection comes too late: only a second reply
// in the same segment can end the session while we wait for the signature.
for (const [path, reply] of [['/pair-setup', 2], ['/pair-verify', 1]]) {
  test(`a receiver that refuses right after its ${path} reply ${reply}, while we sign the next request, causes no error line`, async t => {
    let replies = 0;
    const respond = (request, socket) => {
      if (request !== path || ++replies !== reply) return;
      socket.cork();
      process.nextTick(() => {
        socket.write('RTSP/1.0 470 No\r\nContent-Length: 0\r\n\r\n');
        socket.uncork();
      });
    };
    await assertEndsAlone(t, { password: 'secret', respond }, PASSWORD, [], undefined, [['auth_required', 470], 'stopped']);
    assert.strictEqual(replies, reply);
  });
}

for (const [step, method, call] of [['the key of pair-setup', 'getPublicKey', 1], ['the signature of pair-setup', 'sign', 1],
  ['the signature of pair-verify', 'sign', 2]]) {
  test(`a stop while waiting for ${step} causes no error line`, async t => {
    const original = ed25519[method];
    let device, calls = 0;
    t.mock.method(ed25519, method, (...args) => {
      if (++calls === call) queueMicrotask(() => device.stop()); // before the result, which also takes only microtasks
      return original(...args);
    });
    await assertEndsAlone(t, { password: 'secret' }, PASSWORD, [], added => { device = added; });
    assert.strictEqual(calls, call);
  });
}

test('a request that cannot be made ends the session once, and later ones do nothing', async t => {
  const errors = [], ends = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  const client = new RTSP.Client(50, null, { lastSeq: 0 }, {});
  client.on('end', type => ends.push(type));
  client.hostip = '127.0.0.1';
  client.status = RTSP.requestStates.SETUP; // without a socket
  await Promise.all([client.sendNextRequest(), client.sendNextRequest()]);
  await client.sendNextRequest();
  await client.setPasscode('1234');
  assert.strictEqual(client.status, CLOSED);
  client.cleanup('stopped');
  assert.deepStrictEqual(ends, ['protocol_error']);
  assert.strictEqual(client.timeout, null);
  assert.deepStrictEqual(errors, ['RTSP error from 127.0.0.1: TypeError']);
});

for (const [failure, fail] of [
  ['a request that cannot be made', client => client.sendNextRequest()],
  ['a reply that cannot be handled', client => client.endForProtocolError(new TypeError('MARKER'))], // from the socket's 'data' handler
]) {
  test(`an 'end' listener that throws after ${failure} is logged, and nothing is thrown or rejected`, async t => {
    const errors = [];
    t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
    const client = new RTSP.Client(50, null, { lastSeq: 0 }, {});
    client.on('end', () => { throw new RangeError('MARKER'); });
    client.hostip = '127.0.0.1';
    client.status = RTSP.requestStates.SETUP; // without a socket
    await fail(client);
    assert.strictEqual(client.status, CLOSED);
    assert.deepStrictEqual(errors, ['RTSP error from 127.0.0.1: TypeError', 'RTSP cleanup error from 127.0.0.1: RangeError']);
  });
}
