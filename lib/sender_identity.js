const crypto = require('crypto');

let processFallbackSeed = null;

// Hex of sha256(`${purpose}:${senderId}`), so one senderId yields independent but stable values.
function hashedHex(purpose, senderId) {
  return crypto.createHash('sha256').update(`${purpose}:${senderId}`).digest('hex');
}

// Without a senderId every copy of this library would look like the same sender to a receiver,
// so use a random identity that lives as long as the process, and say so once.
function fallbackSenderId() {
  if (processFallbackSeed === null) {
    processFallbackSeed = crypto.randomBytes(16).toString('hex');
    console.log('[airtunes] no senderId option given; using a random sender identity for this process');
  }
  return processFallbackSeed;
}

// Formats the first six bytes of the hash as a MAC address: locally administered, unicast.
function macAddressFrom(hex) {
  const bytes = Buffer.from(hex.slice(0, 12), 'hex');
  bytes[0] = (bytes[0] | 0x02) & 0xfe;
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join(':').toUpperCase();
}

// undefined or null means "use the random per-process identity"; anything else must be a usable id.
function assertValidSenderId(senderId) {
  if (senderId != null && (typeof senderId !== 'string' || senderId === '')) {
    throw new TypeError('senderId must be a non-empty string');
  }
}

// dacpId: 16 uppercase hex characters (a 64-bit id, as sent in DACP-ID and Client-Instance).
// deviceId: MAC-style "XX:XX:XX:XX:XX:XX" for the AirPlay 2 SETUP plist.
function deriveSenderIdentity(senderId) {
  assertValidSenderId(senderId);
  const seed = senderId ?? fallbackSenderId();
  return {
    dacpId: hashedHex('dacp', seed).slice(0, 16).toUpperCase(),
    deviceId: macAddressFrom(hashedHex('device', seed)),
  };
}

module.exports = { deriveSenderIdentity, assertValidSenderId };
