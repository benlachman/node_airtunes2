const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const events = require('events');
const RTSP = require('../lib/rtsp');
const AirTunesDevice = require('../lib/device_airtunes');

const DIGEST_CHALLENGE = '401 Unauthorized\r\nWWW-Authenticate: Digest realm="raop", nonce="abc123"';

// A receiver that answers each RTSP method with the status line in `answers`
// (default 200 OK). An array gives one answer per request of that method, the
// last one repeating. Statuses may carry extra headers after a \r\n.
async function receiverAnswering(answers) {
  const requestCounts = {};
  const server = net.createServer(socket => {
    socket.on('error', () => {});
    socket.on('data', data => {
      const request = data.toString();
      const method = request.split(' ')[0];
      const cseq = /CSeq: (\d+)/.exec(request)?.[1] ?? '1';
      const entry = answers[method];
      const count = requestCounts[method] = (requestCounts[method] ?? -1) + 1;
      const statusLine = (Array.isArray(entry) ? entry[Math.min(count, entry.length - 1)] : entry) ?? '200 OK';
      const extra = method === 'SETUP'
        ? 'Session: 1\r\nTransport: RTP/AVP/UDP;unicast;server_port=6000;control_port=6001;timing_port=6002\r\n'
        : '';
      socket.write(`RTSP/1.0 ${statusLine}\r\nCSeq: ${cseq}\r\n${extra}\r\n`);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server;
}

function quietly(work) {
  const originalLog = console.log;
  console.log = () => {};
  try { return work(); } finally { console.log = originalLog; }
}

// Runs a handshake against the receiver and collects what the client reports.
async function handshakeAgainst(options, answers, password = null) {
  const server = await receiverAnswering(answers);
  const client = new RTSP.Client(50, password, { lastSeq: 0 }, { debug: false, ...options });
  const reports = [];
  client.on('ready', () => reports.push(['ready']));
  client.on('refused', (status, code) => reports.push([status, code]));
  const ended = new Promise(resolve => client.on('end', type => resolve(type)));
  quietly(() => client.startHandshake({ control: { port: 1 }, timing: { port: 2 } }, '127.0.0.1', server.address().port));
  const endType = await Promise.race([ended, new Promise(resolve => setTimeout(() => resolve('still_open'), 500))]);
  return {
    reports, endType,
    close: () => { if (client.status !== 7) client.cleanup('stopped'); client.socket?.destroy(); server.close(); },
  };
}

test('a receiver that accepts every request becomes ready and is not refused', async () => {
  const result = await handshakeAgainst({}, {});
  assert.deepStrictEqual(result.reports, [['ready']]);
  assert.strictEqual(result.endType, 'still_open');
  result.close();
});

test('403 on RECORD reports auth_required instead of ready', async () => {
  const result = await handshakeAgainst({}, { RECORD: '403 Forbidden' });
  assert.deepStrictEqual(result.reports, [['auth_required', 403]]);
  assert.strictEqual(result.endType, 'auth_required');
  result.close();
});

test('another non-2xx on SETUP reports refused with the code', async () => {
  const result = await handshakeAgainst({}, { SETUP: '500 Internal Server Error' });
  assert.deepStrictEqual(result.reports, [['refused', 500]]);
  assert.strictEqual(result.endType, 'refused');
  result.close();
});

test('470 during pairing reports auth_required', async () => {
  const result = await handshakeAgainst({ airplay2: true, transient: true }, { POST: '470 Connection Authorization Required' });
  assert.deepStrictEqual(result.reports, [['auth_required', 470]]);
  assert.strictEqual(result.endType, 'auth_required');
  result.close();
});

test('a refusal after the device is ready does not end the stream', async () => {
  const result = await handshakeAgainst({}, { SETPEERS: '403 Forbidden', SET_PARAMETER: '403 Forbidden' });
  assert.deepStrictEqual(result.reports, [['ready']]);
  assert.strictEqual(result.endType, 'still_open');
  result.close();
});

test('453 on SETUP stays busy and is not reported as refused', async () => {
  const result = await handshakeAgainst({}, { SETUP: '453 Not Enough Bandwidth' });
  assert.deepStrictEqual(result.reports, []);
  assert.strictEqual(result.endType, 'busy');
  result.close();
});

test('a 401 challenge with a configured password is retried with the digest, then ready', async () => {
  const result = await handshakeAgainst({}, { ANNOUNCE: [DIGEST_CHALLENGE, '200 OK'] }, 'secret');
  assert.deepStrictEqual(result.reports, [['ready']]);
  result.close();
});

test('a 401 that persists after the digest retry reports auth_required', async () => {
  const result = await handshakeAgainst({}, { ANNOUNCE: DIGEST_CHALLENGE }, 'wrong');
  assert.deepStrictEqual(result.reports, [['auth_required', 401]]);
  result.close();
});

test('a 401 at ANNOUNCE without a password reports auth_required instead of hanging', async () => {
  const result = await handshakeAgainst({}, { ANNOUNCE: DIGEST_CHALLENGE });
  assert.deepStrictEqual(result.reports, [['auth_required', 401]]);
  assert.strictEqual(result.endType, 'auth_required');
  result.close();
});

test('a 401 during pairing reports auth_required', async () => {
  const result = await handshakeAgainst({ airplay2: true, transient: true }, { POST: '401 Unauthorized' });
  assert.deepStrictEqual(result.reports, [['auth_required', 401]]);
  result.close();
});

// The same refusals through AirTunesDevice, which is what callers see.
async function deviceAgainst(answers) {
  const server = await receiverAnswering(answers);
  const audioOut = Object.assign(new events.EventEmitter(), { lastSeq: 0, hasAirTunes: false });
  const device = new AirTunesDevice('127.0.0.1', audioOut, { port: server.address().port, debug: false }, 0, []);
  const statuses = [];
  device.on('status', (status, detail) => statuses.push(detail === undefined ? [status] : [status, detail]));
  const uncaught = [];
  const onUncaught = error => uncaught.push(error);
  process.on('uncaughtException', onUncaught);
  quietly(() => device.start());
  await new Promise(resolve => setTimeout(resolve, 500));
  process.off('uncaughtException', onUncaught);
  return { statuses, uncaught, close: () => { device.rtsp?.cleanup('stopped'); server.close(); } };
}

test('a device whose receiver answers RECORD with 403 emits auth_required then stopped, never ready or an error event', async () => {
  const result = await deviceAgainst({ RECORD: '403 Forbidden' });
  assert.deepStrictEqual(result.statuses, [['auth_required', 403], ['stopped']]);
  assert.deepStrictEqual(result.uncaught, []);
  result.close();
});

test('a device whose receiver answers SETUP with 500 emits refused then stopped', async () => {
  const result = await deviceAgainst({ SETUP: '500 Internal Server Error' });
  assert.deepStrictEqual(result.statuses, [['refused', 500], ['stopped']]);
  assert.deepStrictEqual(result.uncaught, []);
  result.close();
});

test('a device whose receiver accepts everything emits ready', async () => {
  const result = await deviceAgainst({});
  assert.deepStrictEqual(result.statuses, [['pair_success'], ['ready']]);
  result.close();
});
