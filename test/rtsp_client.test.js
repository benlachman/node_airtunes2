const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const RTSP = require('../lib/rtsp');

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

test('a decrypt failure on the event channel destroys only the event socket', async () => {
  const { client, receiverSocket, server } = await openEventChannelAgainst(Buffer.alloc(32, 1));
  const mainSocket = new net.Socket();
  client.socket = mainSocket;
  const closed = new Promise(resolve => client.eventsocket.once('close', resolve));
  const originalError = console.error;
  console.error = () => {};
  receiverSocket.write(Buffer.concat([Buffer.from([4, 0]), Buffer.alloc(20, 9)]));
  await closed;
  console.error = originalError;
  assert.ok(client.eventsocket.destroyed);
  assert.strictEqual(mainSocket.destroyed, false);
  assert.notStrictEqual(client.status, 7);
  server.close();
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
