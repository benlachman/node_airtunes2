// A local AirPlay receiver for tests: it accepts the whole handshake (AirPlay 1,
// or AirPlay 2 with transient pairing) and records the UDP packets it is sent.
const crypto = require('crypto');
const dgram = require('dgram');
const net = require('net');
const bplistCreator = require('bplist-creator');
const tlv = require('../lib/homekit/tlv').default;
const enc = require('../lib/homekit/encryption').default;
const { Credentials } = require('../lib/homekit/credentials');
const { EncryptedFrameReader, ResponseReader } = require('../lib/rtsp_framing');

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
const v = modPow(5n, toBigInt(hash(salt, hash(Buffer.from('Pair-Setup:3939')))));
const B = padded((toBigInt(hash(padded(N), padded(5n))) * v + modPow(5n, b)) % N);

function finishPairing(body) {
  const request = tlv.decode(body);
  const A = Buffer.from(request[tlv.Tag.PublicKey]);
  const secret = padded(modPow(toBigInt(A) * modPow(v, toBigInt(hash(A, B))), b));
  const K = hash(secret.subarray(secret.findIndex(byte => byte !== 0)));
  const credentials = new Credentials();
  const key = info => enc.HKDF('sha512', Buffer.from('Control-Salt'), K, Buffer.from(info), 32);
  credentials.readKey = key('Control-Write-Encryption-Key');
  credentials.writeKey = key('Control-Read-Encryption-Key');
  return { credentials, reply: tlv.encode(tlv.Tag.Sequence, 4, tlv.Tag.Proof, hash(A, Buffer.from(request[tlv.Tag.Proof]), K)) };
}

async function udpSocket(t) {
  const socket = dgram.createSocket('udp4');
  const packets = [];
  socket.on('message', packet => packets.push(packet));
  await new Promise(resolve => socket.bind(0, '127.0.0.1', resolve));
  t.after(() => socket.close());
  return { port: socket.address().port, packets };
}

// `transport(ports)` gives the AirPlay 1 Transport header; `setup1(ports)` and
// `setup2(ports)` the AirPlay 2 SETUP reply bodies. All default to valid ports.
async function fakeReceiver(t, { transport, setup1, setup2 } = {}) {
  transport ??= ports => `server_port=${ports.audio};control_port=${ports.control};timing_port=${ports.timing}`;
  setup1 ??= () => ({ eventPort: 0 });
  setup2 ??= ports => ({ streams: [{ dataPort: ports.audio, controlPort: ports.control }] });
  const audio = await udpSocket(t), control = await udpSocket(t);
  const ports = { audio: audio.port, control: control.port, timing: control.port };
  const methods = [], sockets = [];

  const server = net.createServer(socket => {
    sockets.push(socket);
    socket.on('error', () => {});
    let credentials = null, pairingStep = 0, setups = 0;
    const frames = new EncryptedFrameReader(), requests = new ResponseReader();

    function answer(header, body) {
      const method = header.split(' ')[0];
      methods.push(method);
      let headers = '', reply = Buffer.alloc(0), pairedCredentials = null;
      if (header.startsWith('POST /pair-setup')) {
        if (++pairingStep === 1) reply = tlv.encode(tlv.Tag.Sequence, 2, tlv.Tag.Salt, salt, tlv.Tag.PublicKey, B);
        else ({ credentials: pairedCredentials, reply } = finishPairing(body));
      } else if (method === 'SETUP' && credentials) {
        const plist = (++setups === 1 ? setup1 : setup2)(ports);
        reply = Buffer.isBuffer(plist) ? plist : bplistCreator(plist);
      } else if (method === 'SETUP') {
        headers = `Session: 1\r\nTransport: RTP/AVP/UDP;unicast;${transport(ports)}\r\n`;
      }
      const response = Buffer.concat([Buffer.from(`RTSP/1.0 200 OK\r\n${headers}Content-Length: ${reply.length}\r\n\r\n`), reply]);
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

module.exports = { fakeReceiver };
