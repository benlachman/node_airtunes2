const hexString2ArrayBuffer 
    = hexString => new Uint8Array(hexString.match(/[\da-f]{2}/gi).map(h => parseInt(h, 16)));

const buf2hex 
    = buffer => Array.prototype.map.call(new Uint8Array(buffer), x => ('00' + x.toString(16)).slice(-2)).join('');

// A port sent as a string of digits, as a number. Anything else as it is.
const portNumber
    = port => typeof port === 'string' && /^\d+$/.test(port) ? Number(port) : port;

// A port the receiver sent, as a number, or null if it cannot be used.
// dgram.send and net.connect throw on most of those.
const usablePort = port => {
    const number = portNumber(port);
    return Number.isInteger(number) && number >= 1 && number <= 65535 ? number : null;
};

// A port the receiver sent, for the log: a number as it is, otherwise only its type.
const describePort
    = port => typeof port === 'number' ? String(port) : port == null ? 'missing' : typeof port;

module.exports = {
    describePort,
    portNumber,
    usablePort,
    hexString2ArrayBuffer,
    buf2hex
};