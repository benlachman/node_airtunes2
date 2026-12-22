const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { EventChannel, deriveEventChannelKeys } = require('../lib/event_channel');
const { Credentials } = require('../lib/homekit/credentials');
const { EncryptedFrameReader } = require('../lib/rtsp_framing');

const sharedKey = crypto.randomBytes(64);

// The receiver's side: it encrypts with our read key and decrypts with our write key.
function receiverSide() {
  const { writeKey, readKey } = deriveEventChannelKeys(sharedKey);
  const credentials = new Credentials();
  credentials.writeKey = readKey;
  credentials.readKey = writeKey;
  return credentials;
}

function request(cseq, uri = '/command', body = '') {
  return Buffer.from(`POST ${uri} RTSP/1.0\r\nContent-Length: ${body.length}\r\nContent-Type: application/x-apple-binary-plist\r\nCSeq: ${cseq}\r\n\r\n${body}`);
}

function setup() {
  const written = [];
  const logged = [];
  const channel = new EventChannel({ sharedKey, write: (data) => written.push(data), log: (line) => logged.push(line) });
  const receiver = receiverSide();
  const replies = () => {
    const decrypted = receiver.decrypt(new EncryptedFrameReader().push(Buffer.concat(written.splice(0))));
    return decrypted.toString().split('\r\n\r\n').filter(Boolean);
  };
  return { channel, receiver, replies, logged };
}

test('answers a request with an encrypted 200 echoing the CSeq', () => {
  const { channel, receiver, replies, logged } = setup();
  channel.push(receiver.encrypt(request(7, '/command', 'abc')));
  const [reply] = replies();
  assert.match(reply, /^RTSP\/1\.0 200 OK\r\n/);
  assert.match(reply, /\r\nCSeq: 7(\r\n|$)/);
  assert.match(reply, /\r\nContent-Length: 0(\r\n|$)/);
  assert.deepStrictEqual(logged, ['event channel request: POST /command RTSP/1.0']);
});

test('a request split at any byte is answered once', () => {
  const length = receiverSide().encrypt(request(3, '/command', 'x'.repeat(40))).length;
  for (let split = 1; split < length; split++) {
    const fresh = setup();
    const sealed = fresh.receiver.encrypt(request(3, '/command', 'x'.repeat(40)));
    fresh.channel.push(sealed.subarray(0, split));
    assert.strictEqual(fresh.replies().length, 0, `answered early at ${split}`);
    fresh.channel.push(sealed.subarray(split));
    const answers = fresh.replies();
    assert.strictEqual(answers.length, 1);
    assert.match(answers[0], /CSeq: 3/);
  }
});

test('two requests in one chunk get two replies in order', () => {
  const { channel, receiver, replies } = setup();
  channel.push(Buffer.concat([receiver.encrypt(request(1)), receiver.encrypt(request(2, '/feedback'))]));
  const answers = replies();
  assert.strictEqual(answers.length, 2);
  assert.match(answers[0], /CSeq: 1/);
  assert.match(answers[1], /CSeq: 2/);
});

test('two requests inside one encrypted frame get two replies', () => {
  const { channel, receiver, replies } = setup();
  channel.push(receiver.encrypt(Buffer.concat([request(4), request(5)])));
  const answers = replies();
  assert.strictEqual(answers.length, 2);
  assert.match(answers[1], /CSeq: 5/);
});

test('the reply counter advances so consecutive replies decrypt', () => {
  const { channel, receiver, replies } = setup();
  for (let cseq = 1; cseq <= 3; cseq++) {
    channel.push(receiver.encrypt(request(cseq)));
    assert.match(replies()[0], new RegExp(`CSeq: ${cseq}`));
  }
});

test('keys are derived with swapped read/write info strings', () => {
  const salt = Buffer.from('Events-Salt');
  const expand = (info) => Buffer.from(crypto.hkdfSync('sha512', sharedKey, salt, info, 32));
  const { writeKey, readKey } = deriveEventChannelKeys(sharedKey);
  assert.deepStrictEqual(writeKey, expand('Events-Read-Encryption-Key'));
  assert.deepStrictEqual(readKey, expand('Events-Write-Encryption-Key'));
});

test('a frame with a bad tag is refused', () => {
  const { channel, receiver } = setup();
  const sealed = receiver.encrypt(request(1));
  sealed[sealed.length - 1] ^= 1;
  assert.throws(() => channel.push(sealed), /could not decrypt/);
});

test('known-answer: a frame sealed with raw crypto is decoded', () => {
  const channelKeys = deriveEventChannelKeys(sharedKey);
  const seal = (plain, counter) => {
    const length = Buffer.alloc(2);
    length.writeUInt16LE(plain.length);
    const nonce = Buffer.alloc(12);
    nonce.writeBigUInt64LE(BigInt(counter), 4);
    const cipher = crypto.createCipheriv('chacha20-poly1305', channelKeys.readKey, nonce, { authTagLength: 16 });
    cipher.setAAD(length, { plaintextLength: plain.length });
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([length, body, cipher.getAuthTag()]);
  };
  const sent = [];
  const raw = new EventChannel({ sharedKey, write: (data) => sent.push(data) });
  raw.push(Buffer.concat([seal(request(1), 0), seal(request(2), 1)]));
  // the writer's output decoded with raw crypto, counters 0 and 1
  const output = Buffer.concat(sent);
  let offset = 0;
  const texts = [];
  for (let counter = 0; offset < output.length; counter++) {
    const length = output.subarray(offset, offset + 2);
    const size = length.readUInt16LE(0);
    const nonce = Buffer.alloc(12);
    nonce.writeBigUInt64LE(BigInt(counter), 4);
    const decipher = crypto.createDecipheriv('chacha20-poly1305', channelKeys.writeKey, nonce, { authTagLength: 16 });
    decipher.setAAD(length, { plaintextLength: size });
    decipher.setAuthTag(output.subarray(offset + 2 + size, offset + 18 + size));
    texts.push(Buffer.concat([decipher.update(output.subarray(offset + 2, offset + 2 + size)), decipher.final()]).toString());
    offset += size + 18;
  }
  assert.strictEqual(texts.length, 2);
  assert.match(texts[0], /^RTSP\/1\.0 200 OK\r\n[\s\S]*CSeq: 1\r\n/);
  assert.match(texts[1], /CSeq: 2/);
});

test('a declared frame length over 1024 is refused', () => {
  const { channel } = setup();
  const header = Buffer.alloc(2);
  header.writeUInt16LE(1025);
  assert.throws(() => channel.push(header), /too large/);
});

test('input that is not RTSP is not answered with a crash', () => {
  const { channel, receiver, replies } = setup();
  channel.push(receiver.encrypt(Buffer.from('hello there\r\n\r\n')));
  const [reply] = replies();
  assert.match(reply, /^RTSP\/1\.0 200 OK/);
});

test('a body split across frames is waited for', () => {
  const { channel, receiver, replies } = setup();
  const whole = request(9, '/command', 'y'.repeat(100));
  channel.push(receiver.encrypt(whole.subarray(0, whole.length - 60)));
  assert.strictEqual(replies().length, 0);
  channel.push(receiver.encrypt(whole.subarray(whole.length - 60)));
  assert.match(replies()[0], /CSeq: 9/);
});

test('pair-verify (curve25519) secrets work the same as transient ones', () => {
  const secret = crypto.randomBytes(32);
  const written = [];
  const channel = new EventChannel({ sharedKey: secret, write: (data) => written.push(data) });
  const keys = deriveEventChannelKeys(secret);
  const receiver = new Credentials();
  receiver.writeKey = keys.readKey;
  receiver.readKey = keys.writeKey;
  channel.push(receiver.encrypt(request(5)));
  assert.match(receiver.decrypt(Buffer.concat(written)).toString(), /CSeq: 5/);
});
