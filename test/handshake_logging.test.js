const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const { format } = require('util');
const RTSP = require('../lib/rtsp');
const { deriveEventChannelKeys } = require('../lib/event_channel');
const { Credentials } = require('../lib/homekit/credentials');

const SHARED_SECRET = Buffer.from('SHARED-SECRET-MARKER-0123456789A');
const PASSWORD = 'PASSWORD-MARKER';
const HOSTILE_HEADERS = 'X-Text: HEADER-MARKER\r\nWWW-Authenticate: Digest realm="REALM-MARKER", nonce="NONCE-MARKER"';
const { writeKey, readKey } = deriveEventChannelKeys(SHARED_SECRET);
const FORBIDDEN = [
  'REASON-MARKER', 'HEADER-MARKER', 'REALM-MARKER', 'NONCE-MARKER', 'EVENT-PATH-MARKER', PASSWORD, 'Authorization',
  ...[SHARED_SECRET, writeKey, readKey].flatMap(key =>
    [key.toString('latin1'), key.toString('hex'), key.toString('base64'), key.toString('hex', 0, 16).match(/../g).join(' ')]),
];

const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function until(condition, what) {
  const deadline = Date.now() + 1000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await pause(5);
  }
}

// A test given everything written to the console. Whatever else it checks,
// nothing secret or sent by the receiver may have been written.
function loggingTest(name, body) {
  test(name, async t => {
    const lines = [];
    for (const method of ['log', 'error', 'warn', 'info']) {
      t.mock.method(console, method, (...args) => lines.push(format(...args)));
    }
    await body(t, { lines, matching: prefix => lines.filter(line => line.startsWith(prefix)) });
    for (const text of FORBIDDEN) assert.ok(!lines.join('\n').includes(text), `logged ${JSON.stringify(text)}`);
  });
}

async function listen(t, onConnection) {
  const sockets = [];
  const server = net.createServer(socket => { socket.on('error', () => {}); sockets.push(socket); onConnection?.(socket); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { sockets.forEach(socket => socket.destroy()); server.close(); });
  return { sockets, port: server.address().port };
}

function newClient(t, password, options) {
  const client = new RTSP.Client(50, password, { lastSeq: 0 }, options);
  client.hostip = '127.0.0.1';
  t.after(() => { client.cleanup('stopped'); });
  return client;
}

async function openChannel(t, log) {
  const { sockets, port } = await listen(t);
  const client = newClient(t, PASSWORD, { airplay2: true });
  client.eventPort = port;
  client.sharedSecret = SHARED_SECRET;
  client.openEventChannel();
  const name = `Event channel to 127.0.0.1:${port}`;
  await until(() => sockets.length && log.matching(name).length, 'the event channel');
  const receiver = new Credentials();
  receiver.writeKey = readKey;
  receiver.readKey = writeKey;
  const request = Buffer.from('POST /EVENT-PATH-MARKER RTSP/1.0\r\nX-Text: HEADER-MARKER\r\nCSeq: 1\r\n\r\n');
  let answers = 0;
  sockets[0].on('data', data => { answers += receiver.decrypt(data).toString().split('200 OK').length - 1; });
  const ask = async count => {
    for (let index = 0; index < count; index++) sockets[0].write(receiver.encrypt(request));
    await until(() => answers === count, `${count} answers`);
  };
  return { client, name, ask, receiverSocket: sockets[0] };
}

const ENDINGS = {
  'our cleanup': ({ client }) => client.cleanup('stopped'),
  'the receiver closing': ({ receiverSocket }) => receiverSocket.end(),
  'the receiver resetting': ({ receiverSocket }) => receiverSocket.resetAndDestroy(),
  'a decrypt error': ({ receiverSocket }) => receiverSocket.write(Buffer.concat([Buffer.from([4, 0]), Buffer.alloc(20, 9)])),
  'the channel being reopened': ({ client }) => { client.sharedSecret = null; client.openEventChannel(); },
};

for (const [ending, end] of Object.entries(ENDINGS)) {
  for (const count of [0, 3]) {
    loggingTest(`event channel lines for ${count} requests, ended by ${ending}`, async (t, log) => {
      const channel = await openChannel(t, log);
      await channel.ask(count);
      end(channel);
      const closed = `${channel.name} closed, requests answered: ${count}`;
      await until(() => log.lines.includes(closed), 'the count line');
      channel.client.cleanup('stopped');
      await pause(20);
      assert.deepStrictEqual(log.matching('Event channel to'), [
        `${channel.name} connected`,
        ...(count ? [`${channel.name} answered its first request`] : []),
        closed,
      ]);
      assert.deepStrictEqual(log.matching('Event channel error'),
        ending === 'a decrypt error' ? ['Event channel error from 127.0.0.1: could not decrypt response'] : []);
    });
  }
}

loggingTest('an event channel that never connects says so instead of reporting a count', async (t, log) => {
  const client = newClient(t, null, { airplay2: true });
  client.eventPort = 1;
  client.sharedSecret = SHARED_SECRET;
  client.openEventChannel();
  client.cleanup('stopped');
  await pause(20);
  assert.deepStrictEqual(log.matching('Event channel to'), ['Event channel to 127.0.0.1:1 closed without connecting']);
});

// Runs a real handshake in which `answers` gives the status codes for a method, the last one repeating.
async function handshake(t, log, { mode = 0, password = null, answers }) {
  const { port } = await listen(t, socket => socket.on('data', data => {
    const codes = answers[data.toString().split(' ')[0]] ?? [200];
    const code = codes.length > 1 ? codes.shift() : codes[0];
    socket.write(`RTSP/1.0 ${code} REASON-MARKER\r\n${HOSTILE_HEADERS}\r\nSession: 1\r\nTransport: server_port=1;control_port=1\r\n\r\n`);
  }));
  const client = newClient(t, password, { mode });
  let outcome;
  client.on('ready', () => { outcome = 'ready'; });
  client.on('end', type => { outcome = type; });
  client.startHandshake({ control: { port: 1 }, timing: { port: 2 } }, '127.0.0.1', port);
  await until(() => outcome, 'the handshake to finish');
  return { client, outcome, replies: log.matching('Handshake reply') };
}

const HANDSHAKES = [
  ['a refusal', { answers: { SETUP: [500] } }, 'refused', ['SETUP got 500 (mode 0): refused']],
  ['an auth_required', { answers: { RECORD: [403] } }, 'auth_required', ['RECORD got 403 (mode 0): auth_required']],
  ['a code out of range', { answers: { SETUP: ['99999999999999999999999'] } }, 'refused', ['SETUP got 599 (mode 0): refused']],
  ['a busy receiver', { answers: { SETUP: [453] } }, 'busy', ['SETUP got 453 (mode 0): busy']],
  ['an ignored code', { answers: { OPTIONS: [500, 200] } }, 'ready', ['OPTIONS got 500 (mode 0): ignored']],
  ['a digest retry that works', { password: PASSWORD, answers: { ANNOUNCE: [401, 200] } }, 'ready',
    ['ANNOUNCE got 401 (mode 0): digest_retry']],
  ['a digest retry that fails', { mode: 1, password: PASSWORD, answers: { OPTIONS: [401] } }, 'bad_password',
    ['OPTIONS got 401 (mode 1): digest_retry', 'OPTIONS got 401 (mode 1): bad_password']],
  ['a challenge without a password', { mode: 1, answers: { OPTIONS: [401] } }, 'no_password',
    ['OPTIONS got 401 (mode 1): no_password']],
  ['an OPTIONS challenge in mode 0', { answers: { OPTIONS: [401, 200] } }, 'ready', ['OPTIONS got 401 (mode 0): digest_retry']],
  ['an OPTIONS challenge in mode 2', { mode: 2, answers: { OPTIONS: [401, 200] } }, 'ready', ['OPTIONS got 401 (mode 2): digest_retry']],
  ['repeated OPTIONS challenges without a password', { answers: { OPTIONS: [401] } }, 'no_password',
    ['OPTIONS got 401 (mode 0): digest_retry', 'OPTIONS2 got 401 (mode 0): digest_retry', 'OPTIONS3 got 401 (mode 0): no_password']],
  ['a mode given as a string', { mode: '2', password: PASSWORD, answers: { SETUP: [401] } }, 'auth_required',
    ['SETUP got 401 (mode 2): auth_required']],
  ['a handshake that is accepted', { answers: {} }, 'ready', []],
];

for (const [name, options, outcome, lines] of HANDSHAKES) {
  loggingTest(`non-2xx lines for ${name}`, async (t, log) => {
    const result = await handshake(t, log, options);
    assert.strictEqual(result.outcome, outcome);
    assert.deepStrictEqual(result.replies, lines.map(line => `Handshake reply from 127.0.0.1: ${line}`));
  });
}

loggingTest('a non-2xx heartbeat reply after ready logs nothing', async (t, log) => {
  const { client } = await handshake(t, log, { answers: { OPTIONS: [200, 500] } });
  await until(() => client.status === 5, 'PLAYING');
  const linesBefore = [...log.lines];
  let answered = false;
  client.sendHeartBeat(() => { answered = true; });
  await until(() => answered, 'the heartbeat reply');
  assert.deepStrictEqual(log.lines, linesBefore);
});

for (const request of ['SETPEERS', 'FLUSH']) {
  loggingTest(`an ignored non-2xx ${request} is logged once per request sent`, async (t, log) => {
    const client = newClient(t, null, { airplay2: true });
    client.socket = { write() {}, destroy() {}, address: () => ({ address: '127.0.0.1' }) };
    client.credentials = { encrypt: buffer => buffer };
    client.status = RTSP.requestStates[request];
    await client.sendNextRequest();
    client.sendNextRequest = () => {}; // the reply is under test, not the request after it
    const header = `RTSP/1.0 500 REASON-MARKER\r\n${HOSTILE_HEADERS}`;
    client.processData(header, Buffer.from(header));
    client.handshakeComplete = false;
    client.processData(header, Buffer.from(header)); // a second reply to the same request
    assert.deepStrictEqual(log.matching('Handshake reply'), [`Handshake reply from 127.0.0.1: ${request} got 500 (mode 0): ignored`]);
  });
}

loggingTest('a 401 we neither answer nor end the session for is logged as no_action', (t, log) => {
  const client = newClient(t, null, { airplay2: true });
  const happened = [];
  client.on('end', type => happened.push(type));
  client.sendNextRequest = () => happened.push('request sent');
  client.status = 4; // SETVOLUME, which an AirPlay 2 session sends before it is ready
  const header = `RTSP/1.0 401 REASON-MARKER\r\n${HOSTILE_HEADERS}`;
  client.processData(header, Buffer.from(header));
  assert.deepStrictEqual(happened, []);
  assert.deepStrictEqual(log.matching('Handshake reply'), ['Handshake reply from 127.0.0.1: SETVOLUME got 401 (mode 0): no_action']);
});

loggingTest('the host in a log line is printable ASCII and at most 64 characters', (t, log) => {
  const client = newClient(t, null, {});
  client.hostip = `speaker\r\n\x1b[31m\u202e\x7f${'x'.repeat(100)}`;
  client.status = RTSP.requestStates.SETUP;
  const header = 'RTSP/1.0 500 REASON-MARKER\r\n\r\n';
  client.processData(header, Buffer.from(header));
  const host = `speaker[31m${'x'.repeat(53)}`;
  assert.strictEqual(host.length, 64);
  assert.deepStrictEqual(log.matching('Handshake reply'), [`Handshake reply from ${host}: SETUP got 500 (mode 0): refused`]);
});
