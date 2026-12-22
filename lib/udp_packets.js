/*
  The datagrams receivers send us. Anyone on the network can send one, and can
  forge its source address, so nothing in it may throw or fill the log.
*/
const clock = require('./monotonic_clock.js');
const ntp = require('./ntp.js');
const { usablePort } = require('./util.js');

const TIMING_REQUEST = 0x52, RESEND_REQUEST = 0x55; // without the marker bit
const MAXIMUM_RESENT_PACKETS = 100; // as many as the packet history of a device holds

// At most one line per socket and source in each period, and never more sources
// than the maximum: past that, new ones go unlogged until the next period.
class LogLimiter {
  constructor({ period = 10 * 60 * 1000, maximumSources = 16, now = clock.now } = {}) {
    Object.assign(this, { period, maximumSources, now, sources: new Set(), periodStart: now() });
  }

  allows(socketName, address) {
    if (this.now() - this.periodStart >= this.period) {
      this.sources.clear();
      this.periodStart = this.now();
    }
    const source = socketName + ' ' + address;
    if (this.sources.has(source) || this.sources.size >= this.maximumSources) return false;
    this.sources.add(source);
    return true;
  }
}

const limiter = new LogLimiter(); // one for the process, so more sessions do not mean more lines

// Wraps a socket's 'message' handler. The handler returns false for a packet it
// cannot use; that, or anything it throws, drops the packet.
function packetHandler(socketName, handle, logLimiter = limiter) {
  return function(message, source) {
    let usable = false;
    try {
      usable = handle(message, source) !== false;
    } catch (_) {}
    if (!usable && logLimiter.allows(socketName, source.address)) {
      console.log('Dropped a malformed packet on the ' + socketName + ' socket: ' + message.length + ' bytes');
    }
  };
}

// The same address may be written as IPv4-mapped IPv6 or with an IPv6 zone.
function isSameAddress(first, second) {
  const [plainFirst, plainSecond] = [first, second].map(address =>
    String(address ?? '').toLowerCase().replace(/^::ffff:(?=\d+\.)/, '').replace(/%.*$/, ''));
  return plainFirst !== '' && plainFirst === plainSecond;
}

function packetType(message) {
  return message.readUInt8(1) & 0x7f;
}

// The reply to a timing request, or null if this is not one we can answer.
function timingReply(message, source) {
  if (message.length < 32 || packetType(message) !== TIMING_REQUEST || !usablePort(source.port)) return null;
  const reply = Buffer.alloc(32);
  reply.writeUInt16BE(0x80d3, 0);
  reply.writeUInt16BE(0x0007, 2);
  message.copy(reply, 8, 24, 32); // when the receiver sent its request
  const ntpTime = ntp.timestamp();
  ntpTime.copy(reply, 16);
  ntpTime.copy(reply, 24);
  return reply;
}

// The packets a resend request asks for. Null for any other control packet, which
// we have no use for, and false for a resend request that is cut short.
function resendRequest(message) {
  if (message.length < 2) return false;
  if (message.readUInt8(1) !== (0x80 | RESEND_REQUEST)) return null;
  if (message.length < 8) return false;
  return { missedSeq: message.readUInt16BE(4), count: Math.min(message.readUInt16BE(6), MAXIMUM_RESENT_PACKETS) };
}

module.exports = { LogLimiter, isSameAddress, limiter, packetHandler, resendRequest, timingReply };
