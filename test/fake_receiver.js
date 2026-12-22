// A local AirPlay receiver for tests: it accepts the whole handshake (AirPlay 1,
// or AirPlay 2 with transient pairing) and records the UDP packets it is sent.
const assert = require('node:assert');
const crypto = require('crypto');
const dgram = require('dgram');
const events = require('events');
const net = require('net');
const { format } = require('util');
const curve25519 = require('curve25519-js');
const bplistCreator = require('bplist-creator');
const Devices = require('../lib/devices');
const config = require('../lib/config');
const tlv = require('../lib/homekit/tlv').default;
const enc = require('../lib/homekit/encryption').default;
const { Credentials } = require('../lib/homekit/credentials');
const { EncryptedFrameReader, ResponseReader } = require('../lib/rtsp_framing');

// On macOS the library binds the ports from here up and shares them, so test files
// that run at the same time each need their own.
const udp_default_port = config.udp_default_port = 20000 + process.pid % 1000 * 10;

const toBigInt = buffer => BigInt('0x' + buffer.toString('hex'));
const padded = value => Buffer.from(value.toString(16).padStart(768, '0'), 'hex');
const hash = (...parts) => crypto.createHash('sha512').update(Buffer.concat(parts)).digest();
const N = toBigInt(crypto.getDiffieHellman('modp15').getPrime());

function modPow(base, exponent) {
  let result = 1n;
  for (base %= N; exponent > 0n; exponent >>= 1n, base = base * base % N) {
    if (exponent & 1n) result = result * base % N;
  }
  return result;
}

// The receiver's half of transient pair-setup, whose password is always 3939.
const salt = Buffer.alloc(16, 7);
const b = toBigInt(Buffer.alloc(32, 9));
const verifierOf = password => modPow(5n, toBigInt(hash(salt, hash(Buffer.from('Pair-Setup:' + password)))));
const publicKeyOf = v => padded((toBigInt(hash(padded(N), padded(5n))) * v + modPow(5n, b)) % N);

function controlCredentials(secret) {
  const credentials = new Credentials();
  const key = info => enc.HKDF('sha512', Buffer.from('Control-Salt'), secret, Buffer.from(info), 32);
  credentials.readKey = key('Control-Write-Encryption-Key');
  credentials.writeKey = key('Control-Read-Encryption-Key');
  return credentials;
}

function finishPairing(body, v, B) {
  const request = tlv.decode(body);
  const A = Buffer.from(request[tlv.Tag.PublicKey]);
  const secret = padded(modPow(toBigInt(A) * modPow(v, toBigInt(hash(A, B))), b));
  const K = hash(secret.subarray(secret.findIndex(byte => byte !== 0)));
  return { K, reply: tlv.encode(tlv.Tag.Sequence, 4, tlv.Tag.Proof, hash(A, Buffer.from(request[tlv.Tag.Proof]), K)) };
}

// An encrypted reply of pair-setup (its third) or pair-verify (its first).
function sealed(name, nonce, secret, ...tags) {
  const key = enc.HKDF('sha512', Buffer.from(name + '-Encrypt-Salt'), secret, Buffer.from(name + '-Encrypt-Info'), 32);
  return [tlv.Tag.EncryptedData, Buffer.concat(enc.encryptAndSeal(tlv.encode(...tags), null, Buffer.from(nonce), key))];
}

async function udpSocket(t) {
  const socket = dgram.createSocket('udp4');
  await new Promise(resolve => socket.bind(0, '127.0.0.1', resolve));
  // On macOS the library binds the ports from udp_default_port up, so leave them free
  const { port } = socket.address();
  if (port >= udp_default_port && port < udp_default_port + 10) {
    socket.close();
    return udpSocket(t);
  }
  const packets = [];
  socket.on('message', packet => packets.push(packet));
  t.after(() => socket.close());
  return { port, packets };
}

// `transport(ports)` gives the AirPlay 1 Transport header; `setup1(ports)` and
// `setup2(ports)` the AirPlay 2 SETUP reply bodies. All default to valid ports.
// `respond(name, socket)` may return a status code and headers to send instead of
// 200, or false to send nothing; the name is the method, or the path of a POST.
// With a `password` the pairing is not transient. `spoilVerify` makes the first
// pair-verify reply one that cannot be decrypted.
async function fakeReceiver(t, { transport, setup1, setup2, respond, password, spoilVerify } = {}) {
  const v = verifierOf(password ?? '3939'), B = publicKeyOf(v);
  transport ??= ports => `server_port=${ports.audio};control_port=${ports.control};timing_port=${ports.timing}`;
  setup1 ??= () => ({ eventPort: 0 });
  setup2 ??= ports => ({ streams: [{ dataPort: ports.audio, controlPort: ports.control }] });
  const audio = await udpSocket(t), control = await udpSocket(t);
  const ports = { audio: audio.port, control: control.port, timing: control.port };
  const methods = [], sockets = [];

  const server = net.createServer(socket => {
    sockets.push(socket);
    socket.on('error', () => {});
    let credentials = null, pairingStep = 0, verifyStep = 0, setups = 0, K, shared;
    const frames = new EncryptedFrameReader(), requests = new ResponseReader();

    function answer(header, body) {
      const method = header.split(' ')[0];
      methods.push(method);
      let headers = '', reply = Buffer.alloc(0), pairedCredentials = null;
      if (header.startsWith('POST /pair-setup')) {
        if (++pairingStep === 1) reply = tlv.encode(tlv.Tag.Sequence, 2, tlv.Tag.Salt, salt, tlv.Tag.PublicKey, B);
        else if (pairingStep === 2) {
          ({ K, reply } = finishPairing(body, v, B));
          if (!password) pairedCredentials = controlCredentials(K);
        } else {
          reply = tlv.encode(tlv.Tag.Sequence, 6, ...sealed('Pair-Setup', 'PS-Msg06', K,
            tlv.Tag.Username, Buffer.from('receiver'), tlv.Tag.PublicKey, Buffer.alloc(32, 1)));
        }
      } else if (header.startsWith('POST /pair-verify')) {
        if (++verifyStep === 1) {
          const pair = curve25519.generateKeyPair(Buffer.alloc(32, 5));
          shared = Buffer.from(curve25519.sharedKey(pair.private, tlv.decode(body)[tlv.Tag.PublicKey]));
          reply = tlv.encode(tlv.Tag.Sequence, 2, tlv.Tag.PublicKey, Buffer.from(pair.public),
            ...sealed('Pair-Verify', spoilVerify ? 'PV-Msg99' : 'PV-Msg02', shared,
              tlv.Tag.Username, Buffer.from('receiver'), tlv.Tag.Signature, Buffer.alloc(64)));
        } else pairedCredentials = controlCredentials(shared);
      } else if (method === 'SETUP' && credentials) {
        const plist = (++setups === 1 ? setup1 : setup2)(ports);
        reply = Buffer.isBuffer(plist) ? plist : bplistCreator(plist);
      } else if (method === 'SETUP') {
        headers = `Session: 1\r\nTransport: RTP/AVP/UDP;unicast;${transport(ports)}\r\n`;
      }
      const status = respond?.(method === 'POST' ? header.split(' ')[1] : method, socket) ?? '200 OK\r\n';
      if (status === false) return;
      const response = Buffer.concat([Buffer.from(`RTSP/1.0 ${status}${headers}Content-Length: ${reply.length}\r\n\r\n`), reply]);
      socket.write(credentials ? credentials.encrypt(response) : response);
      credentials ??= pairedCredentials;
    }

    socket.on('data', data => {
      requests.push(credentials ? credentials.decrypt(frames.push(data)) : data);
      let request;
      while ((request = requests.next())) answer(request.header, request.message.subarray(Buffer.byteLength(request.header)));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { sockets.forEach(socket => socket.destroy()); server.close(); });
  return { port: server.address().port, ports, methods, audioPackets: audio.packets, controlPackets: control.packets };
}

async function until(condition, what) {
  const deadline = Date.now() + 10000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

// The device pool with a sender that emits a packet and a sync every few
// milliseconds. Fails the test on any uncaught exception or unhandled rejection.
function startSending(t) {
  const errors = [], logged = [], fatal = [], statuses = {};
  t.mock.method(console, 'log', (...args) => logged.push(format(...args)));
  t.mock.method(console, 'error', (...args) => errors.push(format(...args)));
  const onFatal = error => fatal.push(error);
  process.on('uncaughtException', onFatal);
  process.on('unhandledRejection', onFatal);

  const audioOut = Object.assign(new events.EventEmitter(), { lastSeq: 0 });
  const devices = new Devices(audioOut);
  devices.init();
  devices.on('status', (key, status, detail) => (statuses[key] ??= []).push(detail === '' ? status : [status, detail]));
  let seq = 0;
  const timer = setInterval(() => {
    seq += 1;
    audioOut.emit('need_sync', seq);
    audioOut.emit('packet', { seq, timestamp: seq * 352, pcm: Buffer.alloc(1408), alac: null });
  }, 5);
  const added = [];
  t.after(() => {
    clearInterval(timer);
    for (const device of added) device.rtsp?.cleanup('stopped');
    process.off('uncaughtException', onFatal);
    process.off('unhandledRejection', onFatal);
  });
  const add = (receiver, airplay2, options) => {
    const device = devices.add('airtunes', '127.0.0.1', { port: receiver.port, airplay2, txt: [], ...options });
    added.push(device);
    return { device, statuses: () => statuses[device.key] ?? [] };
  };
  // Another receiver still gets audio and syncs from now on, and nothing was fatal.
  const assertUnaffected = async other => {
    const audio = other.audioPackets.length, control = other.controlPackets.length;
    await until(() => other.audioPackets.length > audio + 5 && other.controlPackets.length > control + 5, 'the other receiver');
    assert.deepStrictEqual(fatal, []);
    assert.doesNotMatch([...errors, ...logged].join('\n'), /MARKER/);
  };
  return { add, audioOut, devices, errors, fatal, logged, assertUnaffected };
}

module.exports = { fakeReceiver, startSending, until };
