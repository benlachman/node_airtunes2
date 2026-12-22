const test = require('node:test');
const assert = require('node:assert');
const dgram = require('dgram');
const net = require('net');
const path = require('path');
const { execFileSync } = require('child_process');
const { format } = require('util');
const RTSP = require('../lib/rtsp');
const UDPServers = require('../lib/udp_servers');
const { LogLimiter, isSameAddress, limiter, packetHandler, resendRequest, timingReply } = require('../lib/udp_packets');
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
  assert.strictEqual(lines.length, 18, 'one source is logged once per period');
  assert.strictEqual(lines[16], '199984 more malformed packets dropped');
  now += 10 * 60 * 1000;
  assert.ok(limiter.allows('timing', HOST));
  assert.deepStrictEqual(lines.slice(18), ['999 more malformed packets dropped']);
  now += 10 * 60 * 1000;
  assert.ok(limiter.allows('timing', HOST));
  assert.strictEqual(lines.length, 19, 'no line when none were dropped');
});

test('the count of dropped packets is written when the period ends, without another packet', async t => {
  const lines = [];
  t.mock.method(console, 'log', (...args) => lines.push(format(...args)));
  const handler = packetHandler('timing', message => message.length > 1, new LogLimiter({ period: 50 }));
  for (const length of [1, 1, 1, 2]) handler(Buffer.alloc(length), SOURCE);
  assert.strictEqual(lines.length, 1);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepStrictEqual(lines.slice(1), ['2 more malformed packets dropped']);
});

test('a pending count of dropped packets does not keep the process alive', () => {
  const output = execFileSync(process.execPath, ['-e', `
    const { packetHandler } = require('./lib/udp_packets');
    const handler = packetHandler('timing', () => false);
    for (let count = 0; count < 3; count++) handler(Buffer.alloc(1), { address: '${HOST}' });`],
  { cwd: path.join(__dirname, '..'), timeout: 20000 }).toString();
  assert.strictEqual(output, 'Dropped a malformed packet on the timing socket: 1 bytes\n');
});

// The datagrams come from another process on an address in `hosts`, not from the receiver.
test('hostile datagrams from a known address do not disturb a playing receiver or another', async t => {
  const receiver = await fakeReceiver(t), other = await fakeReceiver(t);
  const { add, errors, logged, assertUnaffected } = startSending(t);
  const attacked = add(receiver, true), healthy = add(other, false);
  await until(() => receiver.audioPackets.length > 5 && healthy.statuses().includes('ready'), 'both receivers');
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
  const { resendRequests, resendPackets } = attacked.device.udpServers;
  assert.ok(resendPackets <= 100 * resendRequests);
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

// Each of these datagrams comes from the receiver's own address.
for (const [name, counts, packets, requests] of [['none', [], 0, 0], ['some', [3, 0, 65535], 103, 3]]) {
  test(`a session that was ready ends with the count of packets asked to be resent: ${name}`, async t => {
    const receiver = await fakeReceiver(t), refusing = await fakeReceiver(t, { respond: request => request === 'SETUP' ? '500 No\r\n' : undefined });
    const { add, logged } = startSending(t);
    const refused = add(refusing, false);
    await until(() => refused.statuses().includes('stopped'), 'the refusal');
    const { device, statuses } = add(receiver, false);
    await until(() => statuses().includes('ready'), 'ready');
    const { control } = device.udpServers, socket = dgram.createSocket('udp4');
    t.after(() => socket.close());
    let seen = 0;
    control.socket.on('message', () => { seen += 1; });
    const datagrams = [...counts.map(resend), resend(9).subarray(0, 7), Buffer.from([0x80, 0xd6, 0, 1, 0, 9, 0, 2])];
    for (const datagram of datagrams) socket.send(datagram, control.port, HOST);
    await until(() => seen === datagrams.length, 'the datagrams');
    assert.deepStrictEqual(logged.filter(line => line.startsWith('Receiver')), []);
    device.stop();
    device.stop();
    assert.deepStrictEqual(logged.filter(line => line.startsWith('Receiver')),
      [`Receiver ${HOST} asked for ${packets} packets to be resent, in ${requests} requests`]);
  });
}

test('the sockets of an AirPlay 2 handshake drop bad datagrams and log a flood of good ones once', async t => {
  const lines = [];
  t.mock.method(console, 'log', (...args) => lines.push(format(...args)));
  for (const [socketName, status, packet, line] of [
    ['timingsocket', 23, timingRequest(), /^timing socket pinged/], ['controlsocket', 24, Buffer.alloc(20), /^controlsocket\.data/],
  ]) {
    const client = new RTSP.Client(50, null, { lastSeq: 0 }, { airplay2: true });
    Object.assign(client, { status, hostip: HOST, controlPort: 0, timingPort: 0 });
    client.credentials = { encrypt: buffer => buffer, writeKey: Buffer.alloc(32) };
    client.socket = { write() {}, destroy() {}, address: () => ({ address: HOST }), remoteAddress: '::FFFF:127.0.0.1' };
    const ends = [];
    client.on('end', (...reason) => ends.push(reason));
    await client.sendNextRequest();
    const socket = client[socketName];
    t.after(() => { client.cleanup('stopped'); });
    const send = t.mock.method(socket, 'send', () => {});
    const sources = limiter.sources.size;
    for (const message of [Buffer.alloc(1), packet]) {
      for (const address of ['127.0.0.2', '::1', undefined]) socket.emit('message', message, { address, port: 7000 });
    }
    assert.strictEqual(send.mock.callCount(), 0, 'a stranger gets no reply');
    assert.strictEqual(limiter.sources.size, sources, 'and no log line');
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

test('addresses are compared without an IPv4-mapped prefix, a zone or letter case', () => {
  for (const [first, second] of [['10.0.0.1', '::ffff:10.0.0.1'], ['::FFFF:10.0.0.1', '10.0.0.1'], ['fe80::1%en0', 'fe80::1'],
    ['fe80::1%en0', 'FE80::1%wlan0'], ['10.0.0.1', '10.0.0.1']]) {
    assert.ok(isSameAddress(first, second) && isSameAddress(second, first), `${first} ${second}`);
  }
  for (const [first, second] of [['10.0.0.1', '10.0.0.11'], ['fe80::1', 'fe80::2'], ['::ffff:10.0.0.1', '::ffff:10.0.0.2'],
    [undefined, undefined], ['', ''], ['10.0.0.1', undefined]]) {
    assert.ok(!isSameAddress(first, second) && !isSameAddress(second, first), `${first} ${second}`);
  }
});

// Linux accepts all of 127.0.0.0/8, macOS only 127.0.0.1, and only Linux gives each device its own port.
const linuxOnly = { skip: process.platform !== 'linux' && 'needs Linux' };

// A client over a real connection to `address`, whose handshake timing socket is open.
async function handshakingWith(t, address, servers) {
  const server = net.createServer(socket => { socket.on('error', () => {}); socket.resume(); });
  await new Promise(resolve => server.listen(0, address, resolve));
  const client = new RTSP.Client(50, null, { lastSeq: 0 }, { airplay2: true });
  Object.assign(client, { status: 23, hostip: address, controlPort: servers.control.port, timingPort: servers.timing.port });
  client.credentials = { encrypt: buffer => buffer };
  client.socket = net.connect(server.address().port, address);
  await new Promise(resolve => client.socket.once('connect', resolve));
  client.sendNextRequest();
  await new Promise(resolve => client.timingsocket.once('listening', resolve));
  t.after(() => { client.cleanup('stopped'); server.close(); });
  return client;
}

async function openServers(t) {
  const servers = new UDPServers();
  t.after(() => servers.close());
  await new Promise(resolve => { servers.once('ports', resolve); servers.bind(HOST); });
  return servers;
}

// Sends timing requests from `address` to a client and counts the replies.
async function requestTiming(t, address, client, count) {
  const socket = dgram.createSocket('udp4');
  t.after(() => socket.close());
  const answered = { replies: 0 };
  socket.on('message', () => { answered.replies += 1; });
  await new Promise(resolve => socket.bind(0, address, resolve));
  const { address: host, port } = client.timingsocket.address();
  for (let index = 0; index < count; index++) await new Promise(resolve => socket.send(timingRequest(), port, host, resolve));
  return answered;
}

test('a handshake answers its receiver at its plain address, however the source is written', async t => {
  t.mock.method(console, 'log', () => {});
  const client = await handshakingWith(t, HOST, await openServers(t)), receiver = dgram.createSocket('udp4');
  t.after(() => receiver.close());
  const ends = [];
  client.on('end', (...reason) => ends.push(reason));
  let replies = 0;
  receiver.on('message', () => { replies += 1; });
  await new Promise(resolve => receiver.bind(0, HOST, resolve));
  const { port } = receiver.address();
  for (const address of [HOST, `${HOST}%lo0`, `::ffff:${HOST}`]) client.timingsocket.emit('message', timingRequest(), { address, port });
  await until(() => replies === 3 || ends.length, 'the replies');
  assert.deepStrictEqual(ends, []);
});

test('a handshake answers its receiver but not 127.0.0.2', linuxOnly, async t => {
  t.mock.method(console, 'log', () => {});
  const client = await handshakingWith(t, HOST, await openServers(t));
  let seen = 0;
  client.timingsocket.on('message', () => { seen += 1; });
  const stranger = await requestTiming(t, '127.0.0.2', client, 5);
  const receiver = await requestTiming(t, HOST, client, 5);
  await until(() => seen === 10 && receiver.replies === 5, 'the replies');
  assert.strictEqual(stranger.replies, 0);
  t.diagnostic(`${process.platform}: replies to the receiver ${receiver.replies}, to 127.0.0.2 ${stranger.replies}`);
});

test('two devices being set up at once have their own ports and lose no timing requests', linuxOnly, async t => {
  t.mock.method(console, 'log', () => {});
  const servers = await Promise.all([openServers(t), openServers(t)]);
  const ports = servers.flatMap(({ control, timing }) => [control.port, timing.port]);
  assert.strictEqual(new Set(ports).size, 4, `ports ${ports}`);
  const addresses = [HOST, '127.0.0.2'];
  const clients = await Promise.all(addresses.map((address, index) => handshakingWith(t, address, servers[index])));
  const answers = await Promise.all(addresses.map((address, index) => requestTiming(t, address, clients[index], 20)));
  await until(() => answers.every(({ replies }) => replies === 20), 'every reply');
  t.diagnostic(`${process.platform}: timing ports ${servers.map(({ timing }) => timing.port)}, replies ${answers.map(({ replies }) => replies)}`);
});
