const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const RTSP = require('../lib/rtsp');
const bplistCreator = require('bplist-creator');
const { deriveEventChannelKeys } = require('../lib/event_channel');
const { Credentials } = require('../lib/homekit/credentials');
const { EncryptedFrameReader } = require('../lib/rtsp_framing');

// A receiver that answers the first request with `reply`.
async function connectTo(reply) {
  const server = net.createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', () => reply(socket));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = new RTSP.Client(50, null, { lastSeq: 0 }, { airplay2: true, transient: true });
  const ended = new Promise(resolve => client.on('end', resolve));
  client.startHandshake({ control: { port: 1 }, timing: { port: 2 } }, '127.0.0.1', server.address().port);
  return { client, ended, close: () => { if (client.status !== 7) client.cleanup('stopped'); server.close(); } };
}

test('an unreadable pairing response ends this receiver without throwing', async () => {
  const session = await connectTo(socket => {
    socket.write('RTSP/1.0 200 OK\r\nCSeq: 1\r\n\r\n');
    socket.once('data', () => socket.write('not an rtsp response\r\n\r\n'));
  });
  assert.ok(['pair_failed', 'protocol_error'].includes(await session.ended));
  session.close();
});

test('an exception while handling a response ends this receiver without throwing', async () => {
  const session = await connectTo(socket => socket.write('RTSP/1.0 200 OK\r\n\r\n'));
  session.client.processData = () => { throw new TypeError("Cannot read properties of undefined (reading 'Content-Length')"); };
  assert.strictEqual(await session.ended, 'protocol_error');
  session.close();
});

test('a response body in a later TCP segment is waited for', async () => {
  const session = await connectTo(socket => {
    socket.write('RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Length: 4\r\n\r\n');
    setTimeout(() => socket.write('body'), 30);
  });
  const message = await new Promise(resolve => { session.client.processData = (header, data) => resolve(data); });
  assert.ok(message.toString().endsWith('\r\n\r\nbody'));
  session.close();
});

// Opens the event channel of a client against a local receiver.
async function openEventChannelAgainst(sharedSecret) {
  const accepted = [];
  const server = net.createServer(socket => { socket.on('error', () => {}); accepted.push(socket); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = new RTSP.Client(50, null, { lastSeq: 0 }, { airplay2: true });
  client.hostip = '127.0.0.1';
  client.eventPort = server.address().port;
  client.sharedSecret = sharedSecret;
  client.openEventChannel();
  while (!accepted.length) await new Promise(resolve => setTimeout(resolve, 5));
  return { client, receiverSocket: accepted[0], accepted, server };
}

// Resolves with what happened first: the socket closing, or a deadline passing.
function closedWithin(socket, milliseconds) {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve('timed out'), milliseconds);
    socket.once('close', () => { clearTimeout(timer); resolve('closed'); });
  });
}

test('a decrypt failure on the event channel destroys only the event socket', async () => {
  const { client, receiverSocket, accepted, server } = await openEventChannelAgainst(Buffer.alloc(32, 1));
  const mainSocket = new net.Socket();
  client.socket = mainSocket;
  const eventSocket = client.eventsocket;
  const originalError = console.error;
  console.error = () => {};
  let outcome;
  try {
    const closed = closedWithin(eventSocket, 1000);
    receiverSocket.write(Buffer.concat([Buffer.from([4, 0]), Buffer.alloc(20, 9)]));
    outcome = await closed;
  } finally {
    console.error = originalError;
    eventSocket.destroy();
    accepted.forEach(socket => socket.destroy());
    server.close();
  }
  assert.strictEqual(outcome, 'closed');
  assert.strictEqual(client.eventsocket, null, 'the closed socket is dropped');
  assert.strictEqual(mainSocket.destroyed, false);
  assert.notStrictEqual(client.status, 7);
});

test('opening the event channel again destroys the previous socket', async () => {
  const { client, accepted, server } = await openEventChannelAgainst(Buffer.alloc(32, 1));
  const first = client.eventsocket;
  client.openEventChannel();
  assert.ok(first.destroyed);
  assert.notStrictEqual(client.eventsocket, first);
  client.eventsocket.destroy();
  accepted.forEach(socket => socket.destroy());
  server.close();
});

test('opening the event channel without a shared secret skips it without a socket', () => {
  const client = new RTSP.Client(50, null, { lastSeq: 0 }, { airplay2: true });
  client.hostip = '127.0.0.1';
  client.eventPort = 1;
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(' '));
  try {
    client.openEventChannel();
  } finally {
    console.error = originalError;
  }
  assert.strictEqual(client.eventsocket, null);
  assert.strictEqual(logged.length, 1);
});

test('the shared secret is cleared on cleanup', () => {
  const client = new RTSP.Client(50, null, { lastSeq: 0 }, { airplay2: true });
  client.sharedSecret = Buffer.alloc(32, 1);
  client.cleanup('stopped');
  assert.strictEqual(client.sharedSecret, null);
});

test('the shared secret is cleared when pairing restarts', () => {
  const client = new RTSP.Client(50, null, { lastSeq: 0 }, { airplay2: true });
  client.sharedSecret = Buffer.alloc(32, 1);
  client.needPin = true;
  client.socket = { write() {} };
  client.status = 14; // PAIR_PIN_START
  client.sendNextRequest();
  assert.strictEqual(client.sharedSecret, null);
  client.socket = null;
  client.cleanup('stopped');
});

test('opening the event channel without an eventPort skips it without a socket', () => {
  const client = new RTSP.Client(50, null, { lastSeq: 0 }, { airplay2: true });
  client.hostip = '127.0.0.1';
  client.sharedSecret = Buffer.alloc(32, 1);
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(' '));
  try {
    assert.doesNotThrow(() => client.openEventChannel());
  } finally {
    console.error = originalError;
  }
  assert.strictEqual(client.eventsocket, null);
  assert.strictEqual(logged.length, 1);
  assert.match(logged[0], /eventPort/);
});

// Drives an AirPlay 2 client through the SETUP_AP2_1 response and the RECORD request
// against a local receiver standing in for the speaker's event port.
async function recordAgainstLocalReceiver(t) {
  const accepted = [];
  const server = net.createServer(socket => { socket.on('error', () => {}); accepted.push(socket); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { accepted.forEach(socket => socket.destroy()); server.close(); });
  t.mock.method(console, 'log', () => {});
  const sharedSecret = Buffer.alloc(32, 7);
  const client = new RTSP.Client(50, null, { lastSeq: 0 }, { airplay2: true });
  client.hostip = '127.0.0.1';
  client.sharedSecret = sharedSecret;
  client.credentials = { encrypt: buffer => buffer };
  client.socket = { write() {}, address: () => ({ address: '127.0.0.1' }), destroy() {} };

  const body = bplistCreator({ eventPort: server.address().port, timingPort: 1 });
  const header = `RTSP/1.0 200 OK\r\nContent-Length: ${body.length}\r\nContent-Type: application/x-apple-binary-plist\r\nCSeq: 1`;
  client.status = 23; // SETUP_AP2_1
  client.sendNextRequest = () => {}; // only the response handling is under test here
  client.processData(header, Buffer.concat([Buffer.from(header + '\r\n\r\n'), body]));
  delete client.sendNextRequest;
  assert.strictEqual(client.eventPort, server.address().port);

  client.status = 3; // RECORD
  await client.sendNextRequest();
  client.clearTimeout();
  for (let waited = 0; !accepted.length && waited < 1000; waited += 5) await new Promise(resolve => setTimeout(resolve, 5));
  assert.strictEqual(accepted.length, 1, 'RECORD connected to the eventPort from the SETUP response');
  return { client, receiverSocket: accepted[0], sharedSecret };
}

test('RECORD opens the event channel to the SETUP eventPort with keys from the shared secret', async t => {
  const { client, receiverSocket, sharedSecret } = await recordAgainstLocalReceiver(t);
  const keys = deriveEventChannelKeys(sharedSecret);
  const receiver = new Credentials();
  receiver.writeKey = keys.readKey;
  receiver.readKey = keys.writeKey;
  const reply = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no reply on the event channel')), 1000);
    const frames = new EncryptedFrameReader();
    receiverSocket.on('data', data => {
      const decrypted = receiver.decrypt(frames.push(data));
      if (decrypted.length) { clearTimeout(timer); resolve(decrypted.toString()); }
    });
  });
  receiverSocket.write(receiver.encrypt(Buffer.from('POST /command RTSP/1.0\r\nContent-Length: 0\r\nCSeq: 11\r\n\r\n')));
  assert.match(await reply, /^RTSP\/1\.0 200 OK\r\n[\s\S]*CSeq: 11\r\n/);
  client.cleanup('stopped');
});

test('cleanup() closes and drops the event socket', async t => {
  const { client } = await recordAgainstLocalReceiver(t);
  const eventSocket = client.eventsocket;
  assert.ok(eventSocket, 'RECORD left an event socket open');
  client.cleanup('stopped');
  assert.ok(eventSocket.destroyed, 'the event socket was destroyed');
  assert.strictEqual(client.eventsocket, null);
});
