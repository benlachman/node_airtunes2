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
