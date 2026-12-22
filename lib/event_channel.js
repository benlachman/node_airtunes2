/*
  The AirPlay 2 "event" channel is a TCP connection we open to the receiver's
  eventPort, but the receiver is the one sending requests on it (RTSP-style,
  e.g. POST /command). It expects every request to be answered with a 200 that
  echoes its CSeq; a receiver that never gets an answer may end the session.

  Mirrors pyatv's EventChannel (pyatv/protocols/airplay/channels.py): traffic is
  HAP-framed ChaCha20-Poly1305 with keys derived from the session shared secret:
  the SRP key for transient pairing, the curve25519 pair-verify secret otherwise
  (the same secret the control channel uses).
  Because the receiver originates the requests, the "read" and "write" info
  strings are swapped relative to the control channel.
*/
const enc = require('./homekit/encryption').default;
const { Credentials } = require('./homekit/credentials');
const { EncryptedFrameReader, ResponseReader } = require('./rtsp_framing');

// HAP frames carry at most 1024 bytes of data; the reader adds the tag
const MAXIMUM_FRAME_BYTES = 1024;

function deriveEventChannelKeys(sharedKey) {
  const salt = Buffer.from('Events-Salt');
  return {
    // what we send is what the receiver reads
    writeKey: enc.HKDF('sha512', salt, sharedKey, Buffer.from('Events-Read-Encryption-Key'), 32),
    readKey: enc.HKDF('sha512', salt, sharedKey, Buffer.from('Events-Write-Encryption-Key'), 32),
  };
}

function headerValue(header, name) {
  const match = new RegExp(`^${name}:[ \\t]*(.*?)\\r?$`, 'im').exec(header);
  return match ? match[1] : null;
}

class EventChannel {
  // sharedKey: session shared secret (see above); write: function(Buffer) sending bytes to the socket
  constructor({ sharedKey, write, log = () => {} }) {
    this.credentials = new Credentials();
    Object.assign(this.credentials, deriveEventChannelKeys(sharedKey));
    this.write = write;
    this.log = log;
    this.frames = new EncryptedFrameReader(MAXIMUM_FRAME_BYTES);
    this.requests = new ResponseReader(); // splits any CRLF header + Content-Length message
  }

  push(chunk) {
    const decrypted = this.credentials.decrypt(this.frames.push(chunk));
    this.requests.push(decrypted);
    let request;
    while ((request = this.requests.next())) this.answer(request.header);
  }

  answer(header) {
    const requestLine = header.split('\r\n', 1)[0];
    this.log(`event channel request: ${requestLine}`);
    const protocol = (/(\S+\/\d\.\d)$/.exec(requestLine) || [null, 'RTSP/1.0'])[1];
    const cseq = headerValue(header, 'CSeq');
    const server = headerValue(header, 'Server');
    let reply = `${protocol} 200 OK\r\nContent-Length: 0\r\nAudio-Latency: 0\r\n`;
    if (server !== null) reply += `Server: ${server}\r\n`;
    if (cseq !== null) reply += `CSeq: ${cseq}\r\n`;
    reply += '\r\n';
    this.write(this.credentials.encrypt(Buffer.from(reply, 'utf8')));
  }
}

module.exports = { EventChannel, deriveEventChannelKeys };
