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
      const index = requestCounts[method] ?? 0;
      requestCounts[method] = index + 1;
      const statusLine = (Array.isArray(entry) ? entry[Math.min(index, entry.length - 1)] : entry) ?? '200 OK';
      const extra = method === 'SETUP'
        ? 'Session: 1\r\nTransport: RTP/AVP/UDP;unicast;server_port=6000;control_port=6001;timing_port=6002\r\n'
        : '';
      socket.write(`RTSP/1.0 ${statusLine}\r\nCSeq: ${cseq}\r\n${extra}\r\n`);
    });
  });
  server.requestCounts = requestCounts;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server;
}

function quietly(work) {
  const originalLog = console.log;
  console.log = () => {};
  try { return work(); } finally { console.log = originalLog; }
}

// Runs a handshake against the receiver and collects what the client reports.
// The receiver and client are closed when the test ends, pass or fail.
async function handshakeAgainst(t, options, answers, password = null) {
  const server = await receiverAnswering(answers);
  const client = new RTSP.Client(50, password, { lastSeq: 0 }, { debug: false, ...options });
  t.after(() => { if (client.status !== 7) client.cleanup('stopped'); client.socket?.destroy(); server.close(); });
  const reports = [];
  client.on('ready', () => reports.push(['ready']));
  client.on('refused', (status, code) => reports.push([status, code]));
  const ended = new Promise(resolve => client.on('end', type => resolve(type)));
  quietly(() => client.startHandshake({ control: { port: 1 }, timing: { port: 2 } }, '127.0.0.1', server.address().port));
  const endType = await Promise.race([ended, new Promise(resolve => setTimeout(() => resolve('still_open'), 500))]);
  return { reports, endType, client, server };
}

test('a receiver that accepts every request becomes ready and is not refused', async t => {
  const result = await handshakeAgainst(t, {}, {});
  assert.deepStrictEqual(result.reports, [['ready']]);
  assert.strictEqual(result.endType, 'still_open');
});

test('403 on RECORD reports auth_required instead of ready', async t => {
  const result = await handshakeAgainst(t, {}, { RECORD: '403 Forbidden' });
  assert.deepStrictEqual(result.reports, [['auth_required', 403]]);
  assert.strictEqual(result.endType, 'auth_required');
});

test('another non-2xx on SETUP reports refused with the code', async t => {
  const result = await handshakeAgainst(t, {}, { SETUP: '500 Internal Server Error' });
  assert.deepStrictEqual(result.reports, [['refused', 500]]);
  assert.strictEqual(result.endType, 'refused');
});

test('470 during pairing reports auth_required', async t => {
  const result = await handshakeAgainst(t, { airplay2: true, transient: true }, { POST: '470 Connection Authorization Required' });
  assert.deepStrictEqual(result.reports, [['auth_required', 470]]);
  assert.strictEqual(result.endType, 'auth_required');
});

test('a refusal after the device is ready does not end the stream', async t => {
  const result = await handshakeAgainst(t, {}, { SETPEERS: '403 Forbidden', SET_PARAMETER: '403 Forbidden' });
  assert.deepStrictEqual(result.reports, [['ready']]);
  assert.strictEqual(result.endType, 'still_open');
});

test('a 470 to the heartbeat OPTIONS after ready is not reported as a handshake refusal', async t => {
  const result = await handshakeAgainst(t, {}, { OPTIONS: ['200 OK', '470 Connection Authorization Required'] });
  assert.deepStrictEqual(result.reports, [['ready']]);
  const { client, server } = result;
  assert.strictEqual(client.status, 5, 'the client should be PLAYING, which a heartbeat needs');
  const classifiedCodes = [];
  const classify = client.handshakeRefusal;
  client.handshakeRefusal = function(response) {
    classifiedCodes.push(response.code);
    return classify.call(this, response);
  };
  quietly(() => client.sendHeartBeat(() => {}));
  for (let waited = 0; !classifiedCodes.includes(470) && waited < 1000; waited += 10) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.strictEqual(server.requestCounts.OPTIONS, 2, 'the heartbeat OPTIONS should have reached the receiver');
  assert.deepStrictEqual(classifiedCodes, [470], 'the heartbeat 470 should have been processed');
  assert.deepStrictEqual(result.reports, [['ready']]);
  assert.strictEqual(client.status, 5);
});

test('a status code outside 100-599 is reported clamped into that range', async t => {
  const huge = await handshakeAgainst(t, {}, { SETUP: '9999999999999999999999 Huge' });
  assert.deepStrictEqual(huge.reports, [['refused', 599]]);
  assert.strictEqual(huge.endType, 'refused');
  const tiny = await handshakeAgainst(t, {}, { SETUP: '42 Tiny' });
  assert.deepStrictEqual(tiny.reports, [['refused', 100]]);
});

// Mode 0 has always carried on past a non-2xx answer to SETPEERS and FLUSH;
// other modes, and SETUP and RECORD in mode 0, are refusals.
function classify(mode, request, statusLine, password = null) {
  const client = new RTSP.Client(50, password, { lastSeq: 0 }, { debug: false, mode });
  client.status = RTSP.requestStates[request];
  const [, code] = /^(\d+)/.exec(statusLine);
  return client.handshakeRefusal({ code: Number(code), status: statusLine, headers: {} });
}

test('in mode 0 a non-2xx answer to SETPEERS or FLUSH is tolerated', () => {
  assert.strictEqual(classify(0, 'SETPEERS', '500 Internal Server Error'), null);
  assert.strictEqual(classify(0, 'SETPEERS', '403 Forbidden'), null);
  assert.strictEqual(classify(0, 'FLUSH', '500 Internal Server Error'), null);
  assert.strictEqual(classify(0, 'FLUSH', '470 Connection Authorization Required'), null);
});

test('in mode 0 a non-2xx answer to SETUP or RECORD is still a refusal', () => {
  assert.deepStrictEqual(classify(0, 'SETUP', '500 Internal Server Error'), { status: 'refused', code: 500 });
  assert.deepStrictEqual(classify(0, 'RECORD', '500 Internal Server Error'), { status: 'refused', code: 500 });
});

test('outside mode 0 a non-2xx answer to SETPEERS or FLUSH is a refusal', () => {
  assert.deepStrictEqual(classify(2, 'SETPEERS', '500 Internal Server Error'), { status: 'refused', code: 500 });
  assert.deepStrictEqual(classify(2, 'FLUSH', '403 Forbidden'), { status: 'auth_required', code: 403 });
  assert.deepStrictEqual(classify(1, 'FLUSH', '500 Internal Server Error'), { status: 'refused', code: 500 });
});

test('a 401 with no password on SETPEERS or FLUSH is auth_required in mode 0 too', () => {
  assert.deepStrictEqual(classify(0, 'SETPEERS', '401 Unauthorized'), { status: 'auth_required', code: 401 });
  assert.deepStrictEqual(classify(0, 'FLUSH', '401 Unauthorized'), { status: 'auth_required', code: 401 });
});

test('403 is auth_required only on handshake requests, not at ANNOUNCE or during pairing', () => {
  assert.strictEqual(classify(0, 'ANNOUNCE', '403 Forbidden'), null);
  assert.strictEqual(classify(1, 'ANNOUNCE', '403 Forbidden'), null);
  assert.strictEqual(classify(0, 'PAIR_VERIFY_1', '403 Forbidden'), null);
  assert.deepStrictEqual(classify(0, 'SETUP', '403 Forbidden'), { status: 'auth_required', code: 403 });
});

test('453 on SETUP stays busy and is not reported as refused', async t => {
  const result = await handshakeAgainst(t, {}, { SETUP: '453 Not Enough Bandwidth' });
  assert.deepStrictEqual(result.reports, []);
  assert.strictEqual(result.endType, 'busy');
});

test('a 401 challenge with a configured password is retried with the digest, then ready', async t => {
  const result = await handshakeAgainst(t, {}, { ANNOUNCE: [DIGEST_CHALLENGE, '200 OK'] }, 'secret');
  assert.deepStrictEqual(result.reports, [['ready']]);
});

test('a 401 that persists after the digest retry reports auth_required', async t => {
  const result = await handshakeAgainst(t, {}, { ANNOUNCE: DIGEST_CHALLENGE }, 'wrong');
  assert.deepStrictEqual(result.reports, [['auth_required', 401]]);
});

test('a 401 at ANNOUNCE without a password reports auth_required instead of hanging', async t => {
  const result = await handshakeAgainst(t, {}, { ANNOUNCE: DIGEST_CHALLENGE });
  assert.deepStrictEqual(result.reports, [['auth_required', 401]]);
  assert.strictEqual(result.endType, 'auth_required');
});

test('a 401 during pairing reports auth_required', async t => {
  const result = await handshakeAgainst(t, { airplay2: true, transient: true }, { POST: '401 Unauthorized' });
  assert.deepStrictEqual(result.reports, [['auth_required', 401]]);
});

// The same refusals through AirTunesDevice, which is what callers see.
async function deviceAgainst(t, answers) {
  const server = await receiverAnswering(answers);
  const audioOut = Object.assign(new events.EventEmitter(), { lastSeq: 0, hasAirTunes: false });
  const device = new AirTunesDevice('127.0.0.1', audioOut, { port: server.address().port, debug: false }, 0, []);
  t.after(() => { device.rtsp?.cleanup('stopped'); server.close(); });
  const statuses = [];
  device.on('status', (status, detail) => statuses.push(detail === undefined ? [status] : [status, detail]));
  const uncaught = [];
  const onUncaught = error => uncaught.push(error);
  process.on('uncaughtException', onUncaught);
  quietly(() => device.start());
  await new Promise(resolve => setTimeout(resolve, 500));
  process.off('uncaughtException', onUncaught);
  return { statuses, uncaught };
}

test('a device whose receiver answers RECORD with 403 emits auth_required then stopped, never ready or an error event', async t => {
  const result = await deviceAgainst(t, { RECORD: '403 Forbidden' });
  assert.deepStrictEqual(result.statuses, [['auth_required', 403], ['stopped']]);
  assert.deepStrictEqual(result.uncaught, []);
});

test('a device whose receiver answers SETUP with 500 emits refused then stopped', async t => {
  const result = await deviceAgainst(t, { SETUP: '500 Internal Server Error' });
  assert.deepStrictEqual(result.statuses, [['refused', 500], ['stopped']]);
  assert.deepStrictEqual(result.uncaught, []);
});

test('a device whose receiver accepts everything emits ready', async t => {
  const result = await deviceAgainst(t, {});
  assert.deepStrictEqual(result.statuses, [['pair_success'], ['ready']]);
});
