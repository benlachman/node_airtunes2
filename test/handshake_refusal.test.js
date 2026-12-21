const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const RTSP = require('../lib/rtsp');

// A receiver that answers each RTSP method with the status line in `answers`
// (default 200) and reports the methods it saw.
async function receiverAnswering(answers) {
  const methodsSeen = [];
  const server = net.createServer(socket => {
    socket.on('error', () => {});
    socket.on('data', data => {
      const request = data.toString();
      const method = request.split(' ')[0];
      const cseq = /CSeq: (\d+)/.exec(request)?.[1] ?? '1';
      methodsSeen.push(method);
      const statusLine = answers[method] ?? '200 OK';
      const extra = method === 'SETUP'
        ? 'Session: 1\r\nTransport: RTP/AVP/UDP;unicast;server_port=6000;control_port=6001;timing_port=6002\r\n'
        : '';
      socket.write(`RTSP/1.0 ${statusLine}\r\nCSeq: ${cseq}\r\n${extra}\r\n`);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, methodsSeen };
}

// Runs a legacy handshake against the receiver and collects what the client reports.
async function handshakeAgainst(options, answers) {
  const { server, methodsSeen } = await receiverAnswering(answers);
  const client = new RTSP.Client(50, null, { lastSeq: 0 }, { debug: false, ...options });
  const reports = [];
  client.on('ready', () => reports.push(['ready']));
  client.on('refused', (status, code) => reports.push([status, code]));
  const ended = new Promise(resolve => client.on('end', (type) => resolve(type)));
  const originalLog = console.log;
  console.log = () => {};
  try {
    client.startHandshake({ control: { port: 1 }, timing: { port: 2 } }, '127.0.0.1', server.address().port);
    const endType = await Promise.race([
      ended,
      new Promise(resolve => setTimeout(() => resolve('still_open'), 500)),
    ]);
    return { reports, endType, methodsSeen, client, close: () => { if (client.status !== 7) client.cleanup('stopped'); client.socket?.destroy(); server.close(); } };
  } finally {
    console.log = originalLog;
  }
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

test('another non-2xx on SETUP reports error with the code', async () => {
  const result = await handshakeAgainst({}, { SETUP: '500 Internal Server Error' });
  assert.deepStrictEqual(result.reports, [['error', 500]]);
  assert.strictEqual(result.endType, 'error');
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
