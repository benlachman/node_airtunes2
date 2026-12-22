const hexString2ArrayBuffer 
    = hexString => new Uint8Array(hexString.match(/[\da-f]{2}/gi).map(h => parseInt(h, 16)));

const buf2hex 
    = buffer => Array.prototype.map.call(new Uint8Array(buffer), x => ('00' + x.toString(16)).slice(-2)).join('');

// Whether a port the receiver sent can be used. dgram.send and net.connect throw
// on most values this rejects.
const isValidPort
    = port => Number.isInteger(port) && port >= 1 && port <= 65535;

module.exports = {
    isValidPort,
    hexString2ArrayBuffer,
    buf2hex
};