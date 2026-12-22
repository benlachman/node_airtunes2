const test = require('node:test');
const assert = require('node:assert');
const dgram = require('dgram');
const { execFileSync } = require('child_process');
const { format } = require('util');
const RTSP = require('../lib/rtsp');
const UDPServers = require('../lib/udp_servers');
const { LogLimiter, packetHandler, resendRequest, timingReply } = require('../lib/udp_packets');
const { fakeReceiver, startSending, until } = require('./fake_receiver');

const HOST = '127.0.0.1';
const SOURCE = { address: HOST, port: 7000 };
const sentTime = Buffer.from('0102030405060708', 'hex');
const timingRequest = (length = 32) => {
  const request = Buffer.alloc(length);
  request.writeUInt16BE(0x80d2);
  sentTime.copy(request, 24);
  return request;
};
const resend = count => Buffer.from([0x80, 0xd5, 0, 1, 0, 9, count >> 8, count & 255]);

test('timing requests of 32 bytes or more are answered, anything else is not', () => {
  const unmarked = timingRequest();
  unmarked[1] = 0x52;
  for (const request of [timingRequest(), timingRequest(33), timingRequest(9000), unmarked]) {
    const reply = timingReply(request, SOURCE);
    assert.strictEqual(reply.length, 32);
    assert.strictEqual(reply.toString('hex', 0, 8), '80d3000700000000');
    assert.deepStrictEqual(reply.subarray(8, 16), sentTime);
    assert.deepStrictEqual(reply.subarray(16, 24), reply.subarray(24, 32));
  }
  for (const length of [0, 1, 2, 31]) assert.strictEqual(timingReply(timingRequest().subarray(0, length), SOURCE), null);
  assert.strictEqual(timingReply(resend(1), SOURCE), null);
  assert.strictEqual(timingReply(Buffer.alloc(32, 0xd5), SOURCE), null);
  assert.strictEqual(timingReply(timingRequest(), { address: HOST, port: 0 }), null);
});

test('a resend request is read with its count capped, and other control packets are left alone', () => {
  assert.deepStrictEqual(resendRequest(resend(2)), { missedSeq: 9, count: 2 });
  assert.deepStrictEqual(resendRequest(Buffer.concat([resend(2), Buffer.alloc(9000)])), { missedSeq: 9, count: 2 });
  assert.deepStrictEqual(resendRequest(resend(65535)), { missedSeq: 9, count: 100 });
  for (const other of [Buffer.from([0x80, 0xd6]), Buffer.from([0x80, 0x55, 0, 1, 0, 9, 0, 2]), Buffer.alloc(9000)]) {
    assert.strictEqual(resendRequest(other), null);
  }
  for (const length of [0, 1, 2, 4, 7]) assert.strictEqual(resendRequest(resend(2).subarray(0, length)), false);
});

test('a flood from forged sources logs a bounded number of lines and keeps a bounded record', t => {
  const lines = [];
  t.mock.method(console, 'log', (...args) => lines.push(format(...args)));
  let now = 0;
  const limiter = new LogLimiter({ now: () => now });
  const handlers = [packetHandler('timing', () => false, limiter), packetHandler('control', () => { throw new Error('MARKER'); }, limiter)];
  const flood = () => {
    for (let index = 0; index < 100000; index++) {
      handlers[index % 2](Buffer.alloc(3), { address: `10.${index >> 16}.${(index >> 8) & 255}.${index & 255}`, port: 1 });
      assert.ok(limiter.sources.size <= 16);
    }
  };
  flood();
  assert.strictEqual(lines.length, 16);
  assert.deepStrictEqual([...new Set(lines)], ['timing', 'control'].map(name => `Dropped a malformed packet on the ${name} socket: 3 bytes`));
  now += 10 * 60 * 1000 - 1;
  flood();
  assert.strictEqual(lines.length, 16);
  now += 1;
  for (let count = 0; count < 1000; count++) handlers[0](Buffer.alloc(3), SOURCE);
  assert.strictEqual(lines.length, 17, 'one source is logged once per period');
});

// The datagrams come from another process on an address in `hosts`, not from the receiver.
test('hostile datagrams from a known address do not disturb a playing receiver or another', async t => {
  const receiver = await fakeReceiver(t), other = await fakeReceiver(t);
  const { add, errors, logged, assertUnaffected } = startSending(t);
  const attacked = add(receiver, true), healthy = add(other, false);
  await until(() => receiver.audioPackets.length > 5 && healthy.statuses().includes('ready'), 'both receivers');
  const resends = [];
  attacked.device.udpServers.on('resendRequested', (seq, count) => resends.push(count));
  const seen = { control: 0, timing: 0 };
  for (const name of ['control', 'timing']) {
    for (const { device } of [attacked, healthy]) device.udpServers[name].socket.on('message', () => { seen[name] += 1; });
  }
  const { control, timing } = attacked.device.udpServers;
  execFileSync(process.execPath, ['-e', `
    const socket = require('dgram').createSocket('udp4');
    const packets = [0, 1, 2, 7, 31, 32, 9000].flatMap(length => [Buffer.alloc(length), Buffer.alloc(length, 0xd5), Buffer.alloc(length, 0xd2)]);
    let index = 0;
    (function next() {
      if (index === 1000) return socket.close();
      const port = index % 2 ? ${control.port} : ${timing.port};
      socket.send(packets[(index++ >> 1) % packets.length], port, '${HOST}', next);
    })();`]);
  await until(() => seen.control > 50 && seen.timing > 50, 'the datagrams');
  await assertUnaffected(receiver);
  await assertUnaffected(other);
  for (const { statuses } of [attacked, healthy]) assert.ok(statuses().includes('ready') && !statuses().includes('stopped'));
  assert.ok(resends.every(count => count <= 100));
  assert.ok(logged.filter(line => line.startsWith('Dropped')).length <= 2);
  assert.deepStrictEqual(errors.filter(line => !/^Skipping the event channel|DeprecationWarning/.test(line)), []);
});

test('a timing request to the real socket is still answered', async t => {
  const servers = new UDPServers(), receiver = dgram.createSocket('udp4');
  t.after(() => { servers.close(); receiver.close(); });
  await new Promise(resolve => { servers.once('ports', resolve); servers.bind(HOST); });
  const replied = new Promise(resolve => receiver.once('message', resolve));
  await new Promise(resolve => receiver.bind(0, HOST, resolve));
  servers.timing.socket.emit('message', timingRequest(), receiver.address());
  assert.deepStrictEqual((await replied).subarray(8, 16), sentTime);
});

test('the sockets of an AirPlay 2 handshake drop bad datagrams and log a flood of good ones once', async t => {
  const lines = [];
  t.mock.method(console, 'log', (...args) => lines.push(format(...args)));
  for (const [socketName, status, packet, line] of [
    ['timingsocket', 23, timingRequest(), /^timing socket pinged/], ['controlsocket', 24, Buffer.alloc(20), /^controlsocket\.data/],
  ]) {
    const client = new RTSP.Client(50, null, { lastSeq: 0 }, { airplay2: true });
    Object.assign(client, { status, hostip: HOST, controlPort: 0, timingPort: 0 });
    client.credentials = { encrypt: buffer => buffer, writeKey: Buffer.alloc(32) };
    client.socket = { write() {}, destroy() {}, address: () => ({ address: HOST }) };
    const ends = [];
    client.on('end', (...reason) => ends.push(reason));
    await client.sendNextRequest();
    const socket = client[socketName];
    t.after(() => { client.cleanup('stopped'); socket.close(); });
    const send = t.mock.method(socket, 'send', () => {});
    for (let count = 0; count < 1000; count++) {
      for (const length of [0, 1, 31, 9000]) socket.emit('message', Buffer.alloc(length), SOURCE);
      socket.emit('message', packet, SOURCE);
    }
    assert.strictEqual(send.mock.callCount(), socketName === 'timingsocket' ? 1000 : 0);
    assert.strictEqual(lines.filter(text => line.test(text)).length, 1);
    assert.deepStrictEqual(ends, []);
  }
  assert.strictEqual(lines.filter(text => text.startsWith('Dropped')).length, 1);
});
