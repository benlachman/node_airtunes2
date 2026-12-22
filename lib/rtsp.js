var net = require('net'),
    crypto = require('crypto'),
    events = require('events'),
    util = require('util'),
    fs = require('fs'),
    dgram = require('dgram'),
    config = require('./config.js'),
    nu = require('./num_util.js');
const { deriveSenderIdentity } = require('./sender_identity');
const bplistCreator = require('bplist-creator');
const bplistParser   = require('bplist-parser');
const LegacySRP = require('./srp');
const { SrpClient } = require('./hap_srp');
const { EncryptedFrameReader, ResponseReader } = require('./rtsp_framing');
const { isSameAddress, limiter, packetHandler, plainAddress, timingReply } = require('./udp_packets');
const { EventChannel } = require('./event_channel');
const ATVAuthenticator  = require('./atvAuthenticator')
const tlv = require('./homekit/tlv').default;
const enc = require('./homekit/encryption').default;
const Credentials = require('./homekit/credentials').Credentials;
const { method, attempt } = require('lodash');
const { hexString2ArrayBuffer, describePort, portNumber, usablePort } = require('./util.js');
const ed25519_js = require('@noble/ed25519');
const curve25519_js = require('curve25519-js');
const varint = require('varint');
const struct = require('python-struct');
const { default: number } = require('./homekit/number.js');
var INFO = -1,
    OPTIONS = 0,
    ANNOUNCE = 1,
    SETUP = 2,
    RECORD = 3,
    SETVOLUME = 4,
    PLAYING = 5,
    TEARDOWN = 6,
    CLOSED = 7,
    SETDAAP = 8,
    SETART = 9,
    PAIR_VERIFY_1 = 10,
    PAIR_VERIFY_2 = 11,
    OPTIONS2 = 12,
    AUTH_SETUP = 13,
    PAIR_PIN_START = 14,
    PAIR_PIN_SETUP_1 = 15,
    PAIR_PIN_SETUP_2 = 16,
    PAIR_PIN_SETUP_3 = 17,
    PAIR_SETUP_1 = 18,
    PAIR_SETUP_2 = 19,
    PAIR_SETUP_3 = 20,
    PAIR_VERIFY_HAP_1 = 21,
    PAIR_VERIFY_HAP_2 = 22,
    SETUP_AP2_1 = 23,
    SETUP_AP2_2 = 24,
    SETPEERS = 25,
    FLUSH = 26,
    GETVOLUME = 27,
    SETPROGRESS = 28,
    OPTIONS3 = 29;

var rtsp_methods = ["INFO",
  "OPTIONS",
  "ANNOUNCE",
  "SETUP",
  "RECORD",
  "SETVOLUME",
  "PLAYING",
  "TEARDOWN",
  "CLOSED",
  "SETDAAP",
  "SETART",
  "PAIR_VERIFY_1",
  "PAIR_VERIFY_2",
  "OPTIONS2",
  "AUTH_SETUP",
  "PAIR_PIN_START",
  "PAIR_PIN_SETUP_1",
  "PAIR_PIN_SETUP_2",
  "PAIR_PIN_SETUP_3",
  "PAIR_SETUP_1",
  "PAIR_SETUP_2",
  "PAIR_SETUP_3",
  "PAIR_VERIFY_HAP_1",
  "PAIR_VERIFY_HAP_2",
  "SETUP_AP2_1",
  "SETUP_AP2_2",
  "SETPEERS",
  "FLUSH",
  "GETVOLUME",
  "SETPROGRESS",
  "OPTIONS3"
];

function Client(volume, password, audioOut, options) {
  events.EventEmitter.call(this);

  this.audioOut = audioOut;
  this.status = PAIR_VERIFY_1;
  this.socket = null;
  this.cseq = 0;
  this.announceId = null;
  this.activeRemote = nu.randomInt(9).toString().toUpperCase();
  const senderIdentity = deriveSenderIdentity(options?.senderId);
  this.dacpId = senderIdentity.dacpId;
  this.deviceId = senderIdentity.deviceId;
  this.session = null;
  this.timeout = null;
  this.volume = volume;
  this.progress = 0;
  this.duration = 0;
  this.starttime = 0;
  this.password = password;
  this.passwordTried = false;
  this.requireEncryption = false;
  this.trackInfo = null;
  this.artwork = null;
  this.artworkContentType = null;
  this.callback = null;
  this.controlPort = null;
  this.timingPort  = null;
  this.sentFakeProgess = false;
  this.timingDestPort  = null;
  this.eventPort   = null;
  this.heartBeat = null;
  this.pair_verify_1_verifier = null;
  this.pair_verify_1_signature = null;
  this.code_digest = null;
  this.authSecret = null;
  // 0, 1 or 2, always a number here: a caller may pass a string such as '2'
  this.mode = Number(options?.mode ?? 0);
  this.handshakeComplete = false;
  this.unsuccessfulReplyLogged = false; // for the request in flight
  this.protocolErrorLogged = false;
  this.lastReplyCode = null; // clamped, for the log
  this.dnstxt = options?.txt ?? [];
  this.alacEncoding = options?.alacEncoding ?? true;
  this.needPassword = options?.needPassword ?? false;
  this.airplay2 = options?.airplay2 ?? false;
  this.name = options?.name ?? '';
  this.needPin = options?.needPin ?? false;
  this.debug = options?.debug ?? false;
  this.transient = options?.transient ?? false;
  this.borkedshp = options?.borkedshp ?? false;
  this.privateKey = null;
  this.srp = null;
  this.I = '366B4165DD64AD3A';
  this.P = null;
  this.s = null;
  this.B = null;
  this.a = null;
  this.A = null;
  this.M1 = null;
  this.epk = null;
  this.authTag = null;
  this._atv_salt = null;
  this._atv_pub_key = null;
  this._hap_genkey = null;
  this._hap_encrypteddata = null;
  this.pairingId = null;
  this.seed = null;
  this.credentials = null;
  this.sharedSecret = null;
  this.event_credentials = null;
  this.verifier_hap_1 = null;
  this.encryptionKey = null;
  this.encryptedChannel = false;
  this.hostip = null;
  this.homekitver = this.transient ? "4" : "3";
  this.metadataReady = false;
}

util.inherits(Client, events.EventEmitter);

exports.Client = Client;
// Internal, not part of the package's API: request states, for tests that
// classify responses to a given request.
exports.requestStates = { ANNOUNCE: ANNOUNCE, SETUP: SETUP, RECORD: RECORD, SETPEERS: SETPEERS, FLUSH: FLUSH, PAIR_VERIFY_1: PAIR_VERIFY_1 };

Client.prototype.startHandshake = function(udpServers, host, port) {
  var self = this;
  this.startTimeout();
  this.hostip = host;
  this.controlPort = udpServers.control.port;
  this.timingPort  = udpServers.timing.port;


  this.socket = net.connect(port, host, async function() {
    self.clearTimeout();

    if (self.needPassword || self.needPin) {
      self.status = PAIR_PIN_START;
      self.sendNextRequest();
      self.startHeartBeat();
    } else {
      if (self.mode != 2) {
          if (this.debug) console.log("AUTH_SETUP","nah")
        self.status = OPTIONS;
        self.sendNextRequest();
        self.startHeartBeat();
      } 
      else {
        self.status = AUTH_SETUP;
          if (this.debug) console.log("AUTH_SETUP","yah")
        self.sendNextRequest();
        self.startHeartBeat();
      }


    }
  });

  var encryptedFrames = new EncryptedFrameReader();
  var responses = new ResponseReader();
  this.socket.on('data', function(data) {
    // A malformed response must only cost this receiver, not the process
    try {
      if (self.encryptedChannel && self.credentials) {
        data = self.credentials.decrypt(encryptedFrames.push(data));
      }
      self.clearTimeout();
      responses.push(data);

      var response;
      while (self.status !== CLOSED && (response = responses.next())) {
        self.processData(response.header, response.message);
      }
    } catch (error) {
      self.endForProtocolError(error);
    }
  });

  this.socket.on('error', function(err) {
    self.socket = null;
      if (this.debug) console.log(err.code);
    if(err.code === 'ECONNREFUSED'){
        if (this.debug) console.log('block');
      self.cleanup('connection_refused');}
    else
      self.cleanup('rtsp_socket', err.code);
  });

  this.socket.on('end', function() {
    if (self.debug) console.log('block2');
    self.cleanup('disconnected');
  });
};

Client.prototype.startTimeout = function() {
  var self = this;

  this.clearTimeout();

  this.timeout = setTimeout(function() {
    if (self.debug) console.log('timeout');
    self.cleanup('timeout');
  }, config.rtsp_timeout);
};

Client.prototype.clearTimeout = function() {
  if(this.timeout !== null) {
    clearTimeout(this.timeout);
    this.timeout = null;
  }
};

Client.prototype.teardown = function() {
  if(this.status === CLOSED) {
    this.emit('end', 'stopped');
    return;
  }

  this.status = TEARDOWN;
  this.sendNextRequest();
};

Client.prototype.setVolume = function(volume, callback) {
  if(this.status !== PLAYING)
    return;

  this.volume = volume;
  this.callback = callback;
  this.status = SETVOLUME;
  this.sendNextRequest();
};

Client.prototype.setProgress = function(progress, duration, callback) {
  if(this.status !== PLAYING)
    return;
  this.progress = progress;
  this.duration = duration;
  this.callback = callback;
  this.status = SETPROGRESS;
  this.sendNextRequest();
};

Client.prototype.setPasscode = async function(passcode) {
  if (this.status === CLOSED) return;
  this.password = passcode;
  this.status = this.airplay2 ? PAIR_SETUP_1 : PAIR_PIN_SETUP_1;
  this.sendNextRequest();
}

Client.prototype.startHeartBeat = function() {
  var self = this;

  if (config.rtsp_heartbeat > 0 && this.status !== CLOSED){
    this.heartBeat = setInterval(function() {
      self.sendHeartBeat(function(){
        //console.log('HeartBeat sent!');
      });
    }, config.rtsp_heartbeat);
  }
};

Client.prototype.sendHeartBeat = function(callback) {
  if(this.status !== PLAYING)
    return;

  this.status = OPTIONS;
  this.callback = callback;
  this.sendNextRequest();
};

Client.prototype.setTrackInfo = function(name, artist, album, callback) {
  if(this.status !== PLAYING)
    return;
  if (name != this.trackInfo?.name || artist != this.trackInfo?.artist || album != this.trackInfo?.album) {
    this.starttime = this.audioOut.lastSeq *config.frames_per_packet + 2*config.sampling_rate;
  }
  this.trackInfo = {
    name: name,
    artist: artist,
    album: album
  };
  this.status = SETDAAP;
  this.callback = callback;
  this.sendNextRequest();
};

Client.prototype.setArtwork = function(art, contentType, callback) {
  if(this.status !== PLAYING)
    return;

  if (typeof contentType == 'function') {
    callback = contentType;
    contentType = null;
  }

  if (typeof art == 'string') {
    var self = this;
    if (contentType === null) {
      var ext = art.slice(-4);
      if (ext == ".jpg" || ext == "jpeg") {
        contentType = "image/jpeg";
      } else if (ext == ".png") {
        contentType = "image/png";
      } else if (ext == ".gif") {
        contentType = "image/gif";
      } else {
        return self.cleanup('unknown_art_file_ext');
      }
    }
    return fs.readFile(art, function(err, data) {
      if (err !== null) {
        return self.cleanup('invalid_art_file');
      }
      self.setArtwork(data, contentType, callback);
    });
  }

  if (contentType === null)
    return this.cleanup('no_art_content_type');

  this.artworkContentType = contentType;
  this.artwork = art;
  this.status = SETART;
  this.callback = callback;
  this.sendNextRequest();
};

Client.prototype.nextCSeq = function() {
  this.cseq += 1;

  return this.cseq;
};

// Ends the session, once. Everything is released before 'end' is emitted, so a
// listener that throws leaves nothing open. Never throws: this also runs from timers
// and socket events, where an exception would be uncaught.
Client.prototype.cleanup = function(type, msg) {
  if (this.status === CLOSED) return;
  this.status = CLOSED;
  this.trackInfo = null;
  this.artwork = null;
  this.artworkContentType = null;
  this.callback = null;
  this.srp = null;
  this.P = null;
  this.s = null;
  this.B = null;
  this.a = null;
  this.A = null;
  this.M1 = null;
  this.epk = null;
  this.authTag = null;
  this._hap_genkey = null;
  this._hap_encrypteddata = null;
  this.seed = null;
  this.credentials = null;
  this.sharedSecret = null;
  // this.password = null;

  if(this.timeout) {
    clearTimeout(this.timeout);
    this.timeout = null;
  }

  if (this.heartBeat) {
    clearInterval(this.heartBeat);
    this.heartBeat = null;
  }

  if(this.eventsocket) {
    this.eventsocket.destroy();
    this.eventsocket = null;
  }

  this.closeHandshakeSocket('timingsocket');
  this.closeHandshakeSocket('controlsocket');

  if(this.socket) {
    this.socket.destroy();
    this.socket = null;
  }

  try {
    this.emit('end', type, msg);
  } catch (error) {
    this.logCleanupError(error);
  }
  this.removeAllListeners();
};

// The AirPlay 2 handshake has its own 'timingsocket' and 'controlsocket'.
Client.prototype.closeHandshakeSocket = function(name) {
  const socket = this[name];
  this[name] = null;
  try { socket?.close(); } catch (_) {} // already closed
};

function parseResponse(blob) {
  var response = {}, lines = blob.split('\r\n');


  if (lines[0].match(/^Audio-Latency/)) {
      let tmp = lines[0];
      lines[0] = lines[1];
      lines[1] = tmp;
  }

  var codeRes = /(\w+)\/(\S+) (\d+) (.*)/.exec(lines[0]);
  if(!codeRes) {
    response.code = 599;
    response.status = 'UNEXPECTED ' + lines[0];

    return response;
  }

  response.code = parseInt(codeRes[3], 10);
  response.status = codeRes[4];

  var headers = {};
  lines.slice(1).forEach(function(line) {
    var res = /([^:]+):\s*(.*)/.exec(line);

    if(!res)
      return;

    headers[res[1]] = res[2];
  });

  response.headers = headers;
  //console.log(response);
  return response;
}

function parseResponse2(blob,self) {

  var response = {}, lines = blob.split('\r\n');
  // if (self.debug) console.log(lines);


  if (lines[0].match(/^Audio-Latency/)) {
      let tmp = lines[0];
      lines[0] = lines[1];
      lines[1] = tmp;
  }

  var codeRes = /(\w+)\/(\S+) (\d+) (.*)/.exec(lines[0]);
  if(!codeRes) {
    response.code = 599;
    response.status = 'UNEXPECTED ' + lines[0];
    response.headers = {};

    return response;
  }

  response.code = parseInt(codeRes[3], 10);
  response.status = codeRes[4];

  var headers = {};
  lines.slice(1).forEach(function(line) {
    var res = /([^:]+):\s*(.*)/.exec(line);

    if(!res)
      return;

    // Session, realm and nonce go into our own requests. '.' never matches CR or LF.
    headers[res[1]] = res[2].replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  });

  response.headers = headers;

  // if (this.debug) console.log('res: ', response);
  return response;
}

function md5(str) {
  var md5sum = crypto.createHash('md5');
  md5sum.update(str);

  return md5sum.digest('hex').toUpperCase();
}

function md5norm(str) {
  var md5sum = crypto.createHash('md5');
  md5sum.update(str);

  return md5sum.digest('hex');
}

// Error messages known to hold no text from the receiver. Others may: big-integer,
// for one, quotes the value it could not parse.
var LOGGABLE_ERROR_MESSAGES = ['could not decrypt response', 'response too large', 'server is not authentic',
  'invalid server-supplied "B", must be 1..N-1', "Invalid binary plist. Expected 'bplist' at offset 0."];

// The message of a known error, otherwise only its type.
function loggableError(error) {
  if (LOGGABLE_ERROR_MESSAGES.includes(error?.message)) return error.message;
  return error instanceof TypeError ? 'TypeError' : error instanceof RangeError ? 'RangeError' : 'Error';
}

// Headers whose values are credentials: never logged, not even with debug.
var SECRET_HEADERS = /^[ \t]*(Authorization|WWW-Authenticate|Active-Remote)[ \t]*:[^\r\n]*/gim;

function redactHeaders(text) {
  return text.replace(SECRET_HEADERS, '$1: <redacted>');
}

// Logs the method, URI and CSeq of a request, and its redacted head with debug.
Client.prototype.logRequest = function(request) {
  var [method, uri] = request.split(' ', 2);
  console.log('Sending ' + method + ' ' + uri + ' CSeq ' + /^CSeq: (\d+)/m.exec(request)?.[1]);
  if (this.debug) console.log(redactHeaders(request));
};

Client.prototype.makeSetupProperties = function() {
  return {
    deviceID: this.deviceId,
    sessionUUID: crypto.randomUUID().toUpperCase(),
    name: this.name,
    timingPort: this.timingPort,
    timingProtocol: 'NTP'
    // ekey: config.rsa_aeskey_base64,
    // eiv: config.iv_base64
  };
};

Client.prototype.makeHead = function(method, uri, di, clear = false, dimode = null) {
  var head = method + ' ' + uri + ' RTSP/1.0' + '\r\n'
  if (!clear){
    head += 'CSeq: ' + this.nextCSeq() + '\r\n' +
    'User-Agent: ' + (this.airplay2 ? "AirPlay/409.16": config.user_agent) + '\r\n' +
    'DACP-ID: ' + this.dacpId + '\r\n' +
    (this.session ? 'Session: ' + this.session + '\r\n' : '') +
    'Active-Remote: ' + this.activeRemote + '\r\n'
    head += 'Client-Instance: ' + this.dacpId + '\r\n'
    if (this.name) head += 'X-Apple-Client-Name: ' + this.name + '\r\n'
  };

  if(di) {
    if (dimode == 'airplay2') {
      var ha1 = md5norm(di.username + ':' + di.realm + ':' + di.password);
      var ha2 = md5norm(method + ':' + uri);
      var diResponse = md5(ha1 + ':' + di.nonce + ':' + ha2);
    } else {
    var ha1 = md5(di.username + ':' + di.realm + ':' + di.password);
    var ha2 = md5(method + ':' + uri);
    var diResponse = md5(ha1 + ':' + di.nonce + ':' + ha2);}

    head += 'Authorization: Digest ' +
      'username="' + di.username + '", ' +
      'realm="' + di.realm + '", ' +
      'nonce="' + di.nonce + '", ' +
      'uri="' + uri + '", ' +
      'response="' + diResponse + '"\r\n';
  }

  return head;
}

Client.prototype.makeHeadWithURL = function(method, digestInfo, dimode) {
  return this.makeHead(method, 'rtsp://' + this.socket.address().address + '/' + this.announceId, digestInfo, false, dimode);
}

Client.prototype.makeRtpInfo = function() {
  var nextSeq = this.audioOut.lastSeq + 1;
  var rtpSyncTime = nextSeq*config.frames_per_packet + 2*config.sampling_rate;
  return 'RTP-Info: seq=' + nextSeq + ';rtptime=' + rtpSyncTime + '\r\n';
};

// The host we connected to, for log lines: printable ASCII, at most 64 characters.
Client.prototype.loggableHost = function() {
  return String(this.hostip).replace(/[^\x20-\x7e]/g, '').slice(0, 64);
};

// Applies the ports of a SETUP reply. Without an audio port the session cannot
// play, so it is refused (with no code: the reply was a 200) and this returns
// false. Without a control port it plays on, but gets no sync packets.
Client.prototype.applyStreamConfig = function(streamConfig) {
  const { server_port, control_port, timing_port } = streamConfig;
  streamConfig.server_port = usablePort(server_port);
  streamConfig.control_port = usablePort(control_port);
  streamConfig.timing_port = usablePort(timing_port);
  if (!streamConfig.server_port) {
    console.error('Refusing ' + this.loggableHost() + ': the SETUP response had no valid audio port (' + describePort(server_port) + ')');
    this.emit('refused', 'refused');
    this.cleanup('refused');
    return false;
  }
  if (!streamConfig.control_port) {
    console.error('Not sending sync packets to ' + this.loggableHost() + ': the SETUP response had no valid control port (' +
      describePort(control_port) + ')');
  }
  if (!streamConfig.timing_port) this.logIgnoredTimingPort(timing_port);
  this.emit('config', streamConfig);
  return true;
};

// Nothing is ever sent to the timing port, and most receivers send none or 0.
Client.prototype.logIgnoredTimingPort = function(port) {
  if (port == null || portNumber(port) === 0) return;
  console.log('Ignoring the timing port of ' + this.loggableHost() + ': the SETUP response had no valid timing port (' +
    describePort(port) + ')');
};

// A UDP socket of this session failed: end the session, once.
Client.prototype.endForSocketError = function(error) {
  if (this.status === CLOSED) return;
  console.error('Ending the session with ' + this.loggableHost() + ': UDP socket error ' + error.code);
  this.cleanup('udp_socket', error.code);
};

// A reply could not be handled or a request could not be made: end the session.
// One line per session: an error after it ended came from a listener that ended it.
Client.prototype.endForProtocolError = function(error) {
  if (this.protocolErrorLogged) return;
  this.protocolErrorLogged = true;
  if (this.status === CLOSED) return this.logCleanupError(error);
  console.error('RTSP error from ' + this.loggableHost() + ':', loggableError(error));
  if (this.debug) console.error(error);
  this.cleanup('protocol_error', error?.message);
};

// A listener threw while the session ended.
Client.prototype.logCleanupError = function(error) {
  console.error('RTSP cleanup error from ' + this.loggableHost() + ':', loggableError(error));
  if (this.debug) console.error(error);
};

// The receiver sends requests on the event channel and expects a 200 for each.
Client.prototype.openEventChannel = function() {
  if (this.eventsocket) this.eventsocket.destroy();
  this.eventsocket = null;
  if (!this.sharedSecret) {
    console.error('Skipping the event channel for ' + this.loggableHost() + ': no session key');
    return;
  }
  const eventPort = usablePort(this.eventPort);
  if (!eventPort) {
    console.error('Skipping the event channel for ' + this.loggableHost() + ': the SETUP response had no valid eventPort (' +
      describePort(this.eventPort) + ')');
    return;
  }
  const eventsocket = net.connect(eventPort, this.hostip);
  this.eventsocket = eventsocket;
  const channelName = 'Event channel to ' + this.loggableHost() + ':' + eventPort;
  let connected = false;
  let answeredRequests = 0;
  const eventChannel = new EventChannel({
    sharedKey: this.sharedSecret,
    write: (data) => { // called once per answered request
      eventsocket.write(data);
      answeredRequests += 1;
      if (answeredRequests === 1) console.log(channelName + ' answered its first request');
    },
    log: (message) => { if (this.debug) console.log(message); },
  });
  eventsocket.on('connect', () => {
    connected = true;
    console.log(channelName + ' connected');
  });
  eventsocket.on('data', (data) => {
    try {
      eventChannel.push(data);
    } catch (error) {
      console.error('Event channel error from ' + this.loggableHost() + ':', error.message);
      eventsocket.destroy();
    }
  });
  eventsocket.on('error', function(err) {
    console.log('eventsocket.error', err.code)
  });
  // 'close' fires exactly once however the channel ends, including our cleanup()
  eventsocket.on('close', () => {
    console.log(channelName + (connected ? ' closed, requests answered: ' + answeredRequests : ' closed without connecting'));
    if (this.eventsocket === eventsocket) this.eventsocket = null;
  });
};

// Never rejects, as cleanup() never throws: no caller waits for the result, so a
// rejection would be unhandled.
Client.prototype.sendNextRequest = function(di) {
  return this.writeNextRequest(di).catch(error => this.endForProtocolError(error));
};

// Only for sendNextRequest(). The session may end during any await or emit here.
Client.prototype.writeNextRequest = async function(di) {

  this.unsuccessfulReplyLogged = false;
  var request = '', body = '';
  if (this.debug) console.log('Sending request:', rtsp_methods[this.status+1]);
  switch(this.status) {
  case PAIR_PIN_START:
    this.I = '366B4165DD64AD3A';
    this.P = null;
    this.s = null;
    this.B = null;
    this.a = null;
    this.A = null;
    this.M1 = null;
    this.epk = null;
    this.authTag = null;
    this._atv_salt = null;
    this._atv_pub_key = null;
    this._hap_encrypteddata = null;
    this.seed = null;
    this.pairingId = crypto.randomUUID();
    this.credentials = null;
    this.sharedSecret = null;
    this.verifier_hap_1 = null;
    this.encryptionKey = null;

    request = ''
    if (this.transient && (this.needPin != true) && (this.needPassword != true)) {
      (this.status = PAIR_SETUP_1)
      this.sendNextRequest();
    } else 
    if (this.needPin){
    request += this.makeHead("POST","/pair-pin-start", "", true);
    if (this.airplay2){
      request += 'User-Agent: AirPlay/409.16\r\n'
      request += 'Connection: keep-alive\r\n'
      request += 'CSeq: ' + 0 + '\r\n' ;
    }

    request += 'Content-Length:' + 0 + '\r\n\r\n';
    this.socket.write(Buffer.from(request, 'utf-8'))} else {
      if (this.password) {
        this.status = this.airplay2 ? PAIR_SETUP_1 : PAIR_PIN_SETUP_1;
        this.sendNextRequest();
      } else {
        if (!this.needPassword) {
          this.status = this.airplay2 ? INFO : PAIR_PIN_SETUP_1;
          this.sendNextRequest();
        } else {
          this.emit("need_password");
        }
      }
    }
    request = ''
  //}
  break;
  case PAIR_PIN_SETUP_1:
    request = ''
    request += this.makeHead("POST","/pair-setup-pin", "", true);
    request += 'Content-Type: application/x-apple-binary-plist\r\n'
    let u =  bplistCreator({
      user: '366B4165DD64AD3A',
      method: 'pin'
    });
    request += 'Content-Length:' + Buffer.byteLength(u) + '\r\n\r\n';
    this.socket.write(Buffer.concat([Buffer.from(request, 'utf-8'),u]))
    request = ''
  break;
  case PAIR_PIN_SETUP_2:
    request = ''
    request += this.makeHead("POST","/pair-setup-pin", "", true);
    request += 'Content-Type: application/x-apple-binary-plist\r\n'
    let u1 =  bplistCreator({
      pk: Buffer.from(this.A, 'hex'),
      proof: Buffer.from(this.M1, 'hex')
    });
    request += 'Content-Length:' + Buffer.byteLength(u1) + '\r\n\r\n';
    this.socket.write(Buffer.concat([Buffer.from(request, 'utf-8'),u1]))
    request = ''
  break;
  case PAIR_PIN_SETUP_3:
    request = ''
    request += this.makeHead("POST","/pair-setup-pin", "", true);
    request += 'Content-Type: application/x-apple-binary-plist\r\n'
    let u2 =  bplistCreator({
      epk: Buffer.from(this.epk, 'hex'),
      authTag: Buffer.from(this.authTag, 'hex')
    });
    request += 'Content-Length:' + Buffer.byteLength(u2) + '\r\n\r\n';
    this.socket.write(Buffer.concat([Buffer.from(request, 'utf-8'),u2]))
    request = ''
  break;
  case PAIR_VERIFY_1:
    request = ''
    request += this.makeHead("POST","/pair-verify", "", true);
    request += 'Content-Type: application/octet-stream\r\n'
    this.pair_verify_1_verifier = ATVAuthenticator.verifier(this.authSecret);
    request += 'Content-Length:' + Buffer.byteLength(this.pair_verify_1_verifier.verifierBody) + '\r\n\r\n';
    this.socket.write(Buffer.concat([Buffer.from(request, 'utf-8'),this.pair_verify_1_verifier.verifierBody]))
    request = ''
  break;
  case PAIR_VERIFY_2:
    request = ''
    request += this.makeHead("POST","/pair-verify", "", true);
    request += 'Content-Type: application/octet-stream\r\n'
    request += 'Content-Length:' + Buffer.byteLength(this.pair_verify_1_signature) + '\r\n\r\n';
    this.socket.write(Buffer.concat([Buffer.from(request, 'utf-8'),this.pair_verify_1_signature]))
    request = ''
    // const verifier = ATVAuthenticator.verifier('3c0591f41d1236c9ce5078sscd6fcd42f71f374b8b6dff33fea825366f1c34f828');
    // request += 'Content-Length:' + Buffer.byteLength(verifier.verifierBody) + '\r\n\r\n';
    // this.socket.write(Buffer.concat([Buffer.from(request, 'utf-8'),verifier.verifierBody]))
    // request = ''
  break;
  case PAIR_SETUP_1:
    if (this.debug) console.log('loh')
    request = ''
    request += this.makeHead("POST","/pair-setup", "", true);
    request += 'User-Agent: AirPlay/409.16\r\n'
    request += 'CSeq: ' + this.nextCSeq() + '\r\n' ;
    request += 'Connection: keep-alive\r\n'
    request += 'X-Apple-HKP: '+ this.homekitver +'\r\n'

    console.log('rtsp.transient',this.transient)
    if (this.transient == true) {
      console.log('rtsp.transient','uas')
     let ps1 = tlv.encode(
              tlv.Tag.Sequence, 0x01,
              tlv.Tag.PairingMethod, 0x00,
              tlv.Tag.Flags, 0x00000010,
    );

    request += 'Content-Length: ' + Buffer.byteLength(ps1) + '\r\n';
    request += 'Content-Type: application/octet-stream' + '\r\n\r\n'
    this.socket.write(Buffer.concat([Buffer.from(request, 'utf-8'),ps1]))
    } else {

      let ps1 = tlv.encode(
        tlv.Tag.PairingMethod, 0x00,
        tlv.Tag.Sequence, 0x01,
      );
    request += 'Content-Length: ' + 6 + '\r\n';
    request += 'Content-Type: application/octet-stream' + '\r\n\r\n'
    this.socket.write(Buffer.concat([Buffer.from(request, 'utf-8'),ps1]))}

    request = ''
  break;
  case PAIR_SETUP_2:
    if (this.debug) console.log('loh2')
    request = ''
    request += this.makeHead("POST","/pair-setup", "", true);
    request += 'User-Agent: AirPlay/409.16\r\n'
    request += 'CSeq: ' + this.nextCSeq() + '\r\n' ;
    request += 'Connection: keep-alive\r\n'
    request += 'X-Apple-HKP: '+ this.homekitver +'\r\n'
    request += 'Content-Type: application/octet-stream\r\n'
    let ps2 = tlv.encode(
      tlv.Tag.Sequence, 0x03,
      tlv.Tag.PublicKey, this.A,
      tlv.Tag.Proof, this.M1,
    )
    request += 'Content-Length: ' + Buffer.byteLength(ps2) + '\r\n\r\n';
    this.socket.write(Buffer.concat([Buffer.from(request, 'utf-8'),ps2]))
    request = ''
  break;
  case PAIR_SETUP_3:
    if (this.debug) console.log('loh3')
    request = ''
    request += this.makeHead("POST","/pair-setup", "", true);
    request += 'User-Agent: AirPlay/409.16\r\n'
    request += 'CSeq: ' + this.nextCSeq() + '\r\n' ;
    request += 'Connection: keep-alive\r\n'
    request += 'X-Apple-HKP: '+ this.homekitver +'\r\n'
    request += 'Content-Type: application/octet-stream\r\n'
    this.K = this.srp.computeK()
    this.seed = crypto.randomBytes(32);
    // let keyPair = ed25519.MakeKeypair(this.seed);
    this.privateKey = ed25519_js.utils.randomPrivateKey();
    let publicKey = await ed25519_js.getPublicKey(this.privateKey);
    // let keyPair = nacl.sign.keyPair.fromSeed(this.seed)
    // let privateKey = keyPair.secretKey;
    // let publicKey = keyPair.publicKey;
    let deviceHash = enc.HKDF(
        "sha512",
        Buffer.from("Pair-Setup-Controller-Sign-Salt"),
        this.K,
        Buffer.from("Pair-Setup-Controller-Sign-Info"),
        32
    );
    let deviceInfo = Buffer.concat([deviceHash, Buffer.from(this.pairingId), publicKey]);
    let deviceSignature = await ed25519_js.sign(deviceInfo, this.privateKey);
    if (this.status === CLOSED) return;
    // let deviceSignature = nacl.sign(deviceInfo, privateKey)
    this.encryptionKey = enc.HKDF(
        "sha512",
        Buffer.from("Pair-Setup-Encrypt-Salt"),
        this.K,
        Buffer.from("Pair-Setup-Encrypt-Info"),
        32
    );
    let tlvData = tlv.encode(
        tlv.Tag.Username, Buffer.from(this.pairingId),
        tlv.Tag.PublicKey, publicKey,
        tlv.Tag.Signature, deviceSignature
      );
    let encryptedTLV = Buffer.concat(enc.encryptAndSeal(tlvData, null, Buffer.from('PS-Msg05'), this.encryptionKey));
      // console.log("DEBUG: Encrypted Data=" + encryptedTLV.toString('hex'));
    let outerTLV = tlv.encode(
        tlv.Tag.Sequence, 0x05,
        tlv.Tag.EncryptedData, encryptedTLV
    );
    request += 'Content-Length: ' + Buffer.byteLength(outerTLV) + '\r\n\r\n';
    this.socket.write(Buffer.concat([Buffer.from(request, 'utf-8'),outerTLV]))
    request = ''
  break;
  case PAIR_VERIFY_HAP_1:
    request = ''
    request += this.makeHead("POST","/pair-verify", "", true);
    request += 'User-Agent: AirPlay/409.16\r\n'
    request += 'CSeq: ' + this.nextCSeq() + '\r\n' ;
    request += 'Connection: keep-alive\r\n'
    request += 'X-Apple-HKP: '+ this.homekitver +'\r\n'
    request += 'Content-Type: application/octet-stream\r\n'

    let hap1kp = curve25519_js.generateKeyPair(Buffer.alloc(32))
    this.verifyPrivate = Buffer.from(hap1kp.private)
    this.verifyPublic = Buffer.from(hap1kp.public)
    // this.verifyPrivate = Buffer.alloc(32);
    // curve25519.makeSecretKey(this.verifyPrivate);
    // this.verifyPublic = curve25519.derivePublicKey(this.verifyPrivate);
    let encodedData = tlv.encode(
      tlv.Tag.Sequence, 0x01,
      tlv.Tag.PublicKey, this.verifyPublic
    );
    request += 'Content-Length: ' + Buffer.byteLength(encodedData) + '\r\n\r\n';
    this.socket.write(Buffer.concat([Buffer.from(request, 'utf-8'),encodedData]))
    request = ''
  break;
  case PAIR_VERIFY_HAP_2:
    request = ''
    request += this.makeHead("POST","/pair-verify", "", true);
    request += 'User-Agent: AirPlay/409.16\r\n'
    request += 'CSeq: ' + this.nextCSeq() + '\r\n' ;
    request += 'Connection: keep-alive\r\n'
    request += 'X-Apple-HKP: '+ this.homekitver +'\r\n'
    request += 'Content-Type: application/octet-stream\r\n'
    let identifier = tlv.decode(this.verifier_hap_1.pairingData)[tlv.Tag.Username];
    let signature  = tlv.decode(this.verifier_hap_1.pairingData)[tlv.Tag.Signature];
    let material = Buffer.concat([this.verifyPublic, Buffer.from(this.credentials.pairingId), this.verifier_hap_1.sessionPublicKey]);
    // let keyPair1 = ed25519.MakeKeypair(this.credentials.encryptionKey);
    // let signed = ed25519.Sign(material, keyPair1);
    // let keyPair1 = ed25519.MakeKeypair(this.credentials.encryptionKey);
    let signed = await ed25519_js.sign(material, this.privateKey);
    if (this.status === CLOSED) return;
    // let keyPair1 = nacl.sign.keyPair.fromSeed(this.credentials.encryptionKey)
    // let signed = nacl.sign(material, keyPair1.secretKey);
    let plainTLV = tlv.encode(
      tlv.Tag.Username, Buffer.from(this.credentials.pairingId),
      tlv.Tag.Signature, signed
    );
    let encryptedTLV1 = Buffer.concat(enc.encryptAndSeal(plainTLV, null, Buffer.from('PV-Msg03'), this.verifier_hap_1.encryptionKey));
    let pv2 = tlv.encode(
      tlv.Tag.Sequence, 0x03,
      tlv.Tag.EncryptedData, encryptedTLV1
    );
    request += 'Content-Length: ' + Buffer.byteLength(pv2) + '\r\n\r\n';
    this.socket.write(Buffer.concat([Buffer.from(request, 'utf-8'),pv2]))
    request = ''
  break;
  case AUTH_SETUP:
    request = ''
    request += this.makeHead("POST","/auth-setup", di);
    request += 'Content-Length: ' + 33 + '\r\n\r\n';
    let finalbuffer = Buffer.concat([Buffer.from(request, 'utf-8'),
    Buffer.from([0x01, // unencrypted
            0x4e,0xea,0xd0,0x4e,0xa9,0x2e,0x47,0x69,
            0xd2,0xe1,0xfb,0xd0,0x96,0x81,0xd5,0x94,
            0xa8,0xef,0x18,0x45,0x4a,0x24,0xae,0xaf,
            0xb3,0x14,0x97,0x0d,0xa0,0xb5,0xa3,0x49])
          ])
    if (this.airplay2 != true && this.credentials != null){
      try {
        this.socket.write(this.credentials.encrypt(finalbuffer))
      } catch (e){

      }
    } else {
      this.socket.write(finalbuffer)
    }

    request = ''
    // this.status = OPTIONS;
    // this.sendNextRequest()
  break;
  case OPTIONS:
    request += this.makeHead('OPTIONS', '*', di);
    if (this.airplay2){
      request += 'User-Agent: AirPlay/409.16\r\n'
      request += 'Connection: keep-alive\r\n'
    }
    request += 'Apple-Challenge: SdX9kFJVxgKVMFof/Znj4Q\r\n\r\n';
  break;
  case OPTIONS2:

      request = ''
      request += this.makeHead('OPTIONS', '*');
      request += this.code_digest;
      this.logRequest(request)
      this.socket.write(Buffer.from(request, 'utf-8'))
      request = ''
  break;
  case OPTIONS3:
  request = ''
  request += this.makeHead('OPTIONS', '*', di);
  this.logRequest(request)
  this.socket.write(Buffer.from(request, 'utf-8'))
  request = ''
  break;
  case ANNOUNCE:
    if (this.announceId == null) {
    this.announceId = nu.randomInt(10);}

    body =
      'v=0\r\n' +
      'o=iTunes ' + this.announceId +' 0 IN IP4 ' + this.socket.address().address + '\r\n' +
      's=iTunes\r\n' +
      'c=IN IP4 ' + this.socket.address().address + '\r\n' +
      't=0 0\r\n' +
      'm=audio 0 RTP/AVP 96\r\n';
    if (!this.alacEncoding){
      body = body + 'a=rtpmap:96 L16/44100/2\r\n' +
      'a=fmtp:96 352 0 16 40 10 14 2 255 0 0 44100\r\n'} else {
      body = body + 'a=rtpmap:96 AppleLossless\r\n' +
      'a=fmtp:96 352 0 16 40 10 14 2 255 0 0 44100\r\n'
      }
;
    if (this.requireEncryption) {
      body +=
        'a=rsaaeskey:' + config.rsa_aeskey_base64 + '\r\n' +
        'a=aesiv:' + config.iv_base64 + '\r\n';
    }

    request += this.makeHeadWithURL('ANNOUNCE', di);
    request +=
      'Content-Type: application/sdp\r\n' +
      'Content-Length: ' + body.length + '\r\n\r\n';

    request += body;
    //console.log(request);
  break;
  case SETUP:
    request += this.makeHeadWithURL('SETUP', di);
    request +=
      'Transport: RTP/AVP/UDP;unicast;interleaved=0-1;mode=record;' +
      'control_port=' + this.controlPort + ';' +
      'timing_port=' + this.timingPort + '\r\n\r\n';
    //console.log(request);
  break;
  case INFO:
    request += this.makeHead('GET', '/info',  di, true);
    request += 'User-Agent: AirPlay/409.16\r\n'
    request += 'Connection: keep-alive\r\n'
    request += 'CSeq: ' + this.nextCSeq() + '\r\n\r\n' ;
    if (this.credentials){
    let enct1x = this.credentials.encrypt(Buffer.concat([Buffer.from(request, 'utf-8')]));
    this.socket.write(enct1x)
    request = ''}
    //console.log(request);
  break;
  case SETUP_AP2_1:
    if (this.announceId == null) {
      this.announceId = nu.randomInt(10);}
    request += this.makeHeadWithURL('SETUP', di, "airplay2");
    request += 'Content-Type: application/x-apple-binary-plist\r\n'
    // request += 'CSeq: ' + this.nextCSeq() + '\r\n' ;
    // this.timingPort = 32325;
    console.log('starting ports', this.timingPort, this.controlPort)
    let setap1 =  bplistCreator(this.makeSetupProperties());
    this.closeHandshakeSocket('timingsocket');
    try{
    const timingsocket = this.timingsocket = dgram.createSocket({type: 'udp4', reuseAddr: true});
    var self = this;
    this.timingsocket.on('message', packetHandler('handshake timing', function(msg, rinfo) {

      // only the receiver we are connected to
      if (!isSameAddress(rinfo.address, self.socket?.remoteAddress)) return;

      var reply = timingReply(msg, rinfo);
      if (!reply) return false;
      if (self.timingsocket !== timingsocket) return; // closed
      try {
        timingsocket.send(
          reply, 0, reply.length,
          rinfo.port, plainAddress(rinfo.address)
        );
      } catch (error) {
        self.endForSocketError(error);
        return;
      }
      if (limiter.allows('timing socket pinged', rinfo.address)) console.log('timing socket pinged', rinfo.port, rinfo.address)
    }));
    this.timingsocket.on('error', function(error) { self.endForSocketError(error); });
    this.timingsocket.bind(this.timingPort, this.socket.address().address);} catch(e){}
    request += 'Content-Length: ' + Buffer.byteLength(setap1) + '\r\n\r\n';
    this.logRequest(request)
    let s1ct = this.credentials.encrypt(Buffer.concat([Buffer.from(request, 'utf-8'),setap1]));
    this.socket.write(s1ct);
    request = ''
  break;
  case SETPEERS:
    request += this.makeHeadWithURL('SETPEERS', di);
    request += 'Content-Type: /peer-list-changed\r\n'
    let speers =  bplistCreator([
      this.hostip, this.socket.address().address
    ]);
    console.log([
      this.loggableHost(), this.socket.address().address
    ])
    request += 'Content-Length: ' + Buffer.byteLength(speers) + '\r\n\r\n';
    let spct = this.credentials.encrypt(Buffer.concat([Buffer.from(request, 'utf-8'),speers]));
    this.socket.write(spct);
    request = ''
  break;
  case FLUSH:
    request += this.makeHeadWithURL('FLUSH', di);
    request += this.makeRtpInfo()+ '\r\n';
    let fct = this.credentials.encrypt(Buffer.concat([Buffer.from(request, 'utf-8')]));
    this.socket.write(fct);
    request = ''
  break;
  case SETUP_AP2_2:
    if (this.announceId == null) {
      this.announceId = nu.randomInt(10);}
    request += this.makeHeadWithURL('SETUP', di);
    request += 'Content-Type: application/x-apple-binary-plist\r\n'
    let setap2 =  bplistCreator(
      {streams: [{audioFormat: 262144, // PCM/44100/16/2
          audioMode: 'default',
          controlPort: this.controlPort,
          ct: 2,
          isMedia: true,
          latencyMax: 88200,
          latencyMin: 11025,
          shk: Buffer.from(this.credentials.writeKey),
          spf: 352,
          sr: 44100,
          type: 0x60,
          supportsDynamicStreamID: false,
          streamConnectionID: this.announceId
          }]});
    request += 'Content-Length: ' + Buffer.byteLength(setap2) + '\r\n\r\n';
    this.closeHandshakeSocket('controlsocket');
    this.controlsocket = dgram.createSocket({type: 'udp4', reuseAddr: true});
    var self = this;
    this.controlsocket.on('message', packetHandler('handshake control', function(msg, rinfo) {
      if (!isSameAddress(rinfo.address, self.socket?.remoteAddress)) return;
      if (limiter.allows('controlsocket.data', rinfo.address)) console.log('controlsocket.data', msg.length)
    }))
    this.controlsocket.on('error', function(error) { self.endForSocketError(error); });
    this.controlsocket.bind(this.controlPort, this.socket.address().address);
    let s2ct = this.credentials.encrypt(Buffer.concat([Buffer.from(request, 'utf-8'),setap2]));
    this.socket.write(s2ct);
    request = ''
  break;
  case RECORD:
    //console.log(request);
    if (this.airplay2){
    this.openEventChannel();
    }
    if (this.airplay2 != null && this.credentials != null) {
    //  this.controlsocket.close();
      var nextSeq = this.audioOut.lastSeq + 10;
      var rtpSyncTime = nextSeq*config.frames_per_packet + 2*config.sampling_rate;
      request += this.makeHead('RECORD', 'rtsp://' + this.socket.address().address + '/' + this.announceId, di, true);
      request += 'CSeq: '+ ++this.cseq+ '\r\n';
      request += 'User-Agent: AirPlay/409.16' + '\r\n';
      request += 'Client-Instance: ' + this.dacpId + '\r\n'
      request += 'DACP-ID: ' + this.dacpId + '\r\n';
      request += 'Active-Remote: ' + this.activeRemote+ '\r\n';
      request += 'X-Apple-ProtocolVersion: 1\r\n'
      request += 'Range: npt=0-\r\n'
      request += this.makeRtpInfo()+ '\r\n';
      // request += '\r\n';
      this.logRequest(request)
      let rct = this.credentials.encrypt(Buffer.from(request, 'utf-8'));
      this.socket.write(rct);
      request = ""
    } else {
      request += this.makeHeadWithURL('RECORD', di);
      request += 'Range: npt=0-\r\n'
      request += this.makeRtpInfo()+ '\r\n';
    }
  break;
  case GETVOLUME:
    body = "volume\r\n"
    request += this.makeHeadWithURL('GET_PARAMETER', di);
    request +=
    'Content-Type: text/parameters\r\n' +
    'Content-Length: ' + body.length + '\r\n\r\n';
    if (this.airplay2) {
      let rct2 = this.credentials.encrypt(Buffer.concat([Buffer.from(request+body, 'utf-8')]));
      this.socket.write(rct2);
      request = ""

    } else {

    }
  break;
  case SETVOLUME:
    var attenuation =
      this.volume === 0.0 ?
      -144.0 :
      (-30.0)*(100 - this.volume)/100.0;

    body = 'volume: ' + attenuation + '\r\n';

    request += this.makeHeadWithURL('SET_PARAMETER', di);
    request +=
      'Content-Type: text/parameters\r\n' +
      'Content-Length: ' + body.length + '\r\n\r\n';

    request += body;
    //console.log(request);
  break;
  case SETPROGRESS:
    function hms(seconds) {
      return [3600, 60]
        .reduceRight(
          (p, b) => r => [Math.floor(r / b)].concat(p(r % b)),
          r => [r]
        )(seconds)
        .map(a => a.toString().padStart(2, '0'))
        .join(':');
    }
    let position = this.starttime + (this.progress) * Math.floor((2*config.sampling_rate)/(config.frames_per_packet/125)/0.71);
    let duration = this.starttime + (this.duration) *Math.floor((2*config.sampling_rate)/(config.frames_per_packet/125)/0.71);
    if (this.debug) {console.log('start', this.starttime, 'position', position, 'duration', duration , 'position1', hms(this.progress), 'duration1', hms(this.duration))}
    body = "progress: " + this.starttime +"/"+ position +"/"+ duration +'\r\n';
    request += this.makeHeadWithURL('SET_PARAMETER', di);
    request +=
      'Content-Type: text/parameters\r\n' +
      'Content-Length: ' + body.length + '\r\n\r\n';

    request += body;
    //console.log(request);
  break;
  case SETDAAP:
    let daapenc = true;
    //daapenc = true
    var name = this.daapEncode('minm', this.trackInfo.name,daapenc);
    var artist = this.daapEncode('asar', this.trackInfo.artist, daapenc);
    var album = this.daapEncode('asal', this.trackInfo.album, daapenc);
    var daapInfo = this.daapEncodeList('mlit', daapenc, name, artist, album);

    var head = this.makeHeadWithURL('SET_PARAMETER', di);
    head += this.makeRtpInfo();
    head +=
      'Content-Type: application/x-dmap-tagged\r\n' +
      'Content-Length: ' + daapInfo.length + '\r\n\r\n';

    var buf = new Buffer(head.length);
    buf.write(head, 0, head.length, 'utf-8');
    request = Buffer.concat([buf, daapInfo]);
    //console.log(request);
    break;

  case SETART:
    var head = this.makeHeadWithURL('SET_PARAMETER', di);
    head += this.makeRtpInfo();
    head +=
      'Content-Type: ' + this.artworkContentType + '\r\n' +
      'Content-Length: ' + this.artwork.length + '\r\n\r\n';

    var buf = new Buffer(head.length);
    buf.write(head, 0, head.length, 'utf-8');
    request = Buffer.concat([buf, this.artwork]);
    //console.log(request);
   if (this.encryptedChannel && this.credentials) {
    this.socket.write(this.credentials.encrypt(Buffer.concat([request])));
   } else
   {this.socket.write(request);}
    request = ''
    break;

  case TEARDOWN:
    try{
    this.socket.end(this.makeHead('TEARDOWN', '', di) + '\r\n');
    } catch(_){}
      if (this.debug) console.log('teardown');
    this.cleanup('stopped');

    // return here since the socket is closed
    return;

  default:
    return;
  }

  if (this.status === CLOSED) return;
  this.startTimeout();
  if (this.encryptedChannel && this.credentials) {
    this.socket.write(this.credentials.encrypt(Buffer.concat([Buffer.from(request, 'utf-8')])));
  } else
  {this.socket.write(request);}
};

Client.prototype.daapEncodeList = function(field, enc, ...args) {
  var values = Array.prototype.slice.call(args);
  var value = Buffer.concat(values);
  var buf = new Buffer(field.length + 4);
  buf.write(field, 0, field.length, enc ? 'utf-8' : "ascii");
  buf.writeUInt32BE(value.byteLength, field.length);
  return Buffer.concat([buf, value]);
};

Client.prototype.daapEncode = function(field, value, enc) {
  var valuebuf = new Buffer.from(value,"utf-8")
  var buf = new Buffer(field.length + valuebuf.byteLength + 4);

  buf.write(field, 0, field.length, enc ? 'utf-8' : "ascii");
  buf.writeUInt32BE(valuebuf.byteLength, field.length);
  buf.write(value, field.length + 4, valuebuf.byteLength, enc ? 'utf-8' : "ascii");
  return buf;
};

Client.prototype.parsePorts = function(headers) {
  function parsePort(name, transport) {
    var re = new RegExp(name + '=(\\d+)');
    var res = re.exec(transport);

    return res ? parseInt(res[1]) : null;
  }

  var transport = headers['Transport'],
      rtspConfig = {
        audioLatency: parseInt(headers['Audio-Latency']),
        requireEncryption: this.requireEncryption
      },
      names = ['server_port', 'control_port', 'timing_port'];

  for (var name of names) rtspConfig[name] = parsePort(name, transport);

  return this.applyStreamConfig(rtspConfig);
}

function parseAuthenticate(auth, field) {
  var re = new RegExp(field + '="([^"]+)"'),
      res = re.exec(auth);

  return res ? res[1] : null;
}

// Requests whose refusal means the receiver will not stream to us.
var HANDSHAKE_REQUESTS = [SETUP, RECORD, SETUP_AP2_1, SETUP_AP2_2, SETPEERS, FLUSH];
var PAIRING_REQUESTS = [PAIR_VERIFY_1, PAIR_VERIFY_2, PAIR_PIN_START, PAIR_PIN_SETUP_1, PAIR_PIN_SETUP_2,
  PAIR_PIN_SETUP_3, PAIR_SETUP_1, PAIR_SETUP_2, PAIR_SETUP_3, PAIR_VERIFY_HAP_1, PAIR_VERIFY_HAP_2];
// In mode 0 a non-2xx answer to these (other than 401 and 453) has always been
// tolerated and the handshake carries on, so it is not reported as a refusal.
// Mode 0 is not "AirPlay 1": it is the default, and AirPlay 2 sessions use it
// too unless the TXT record or the caller selects another mode.
var MODE_0_TOLERATED_REQUESTS = [SETPEERS, FLUSH];

// Keeps a reported code inside the range of real status codes, so a malformed
// status line cannot report something like 1e+23.
function clampStatusCode(code) {
  return Math.min(599, Math.max(100, code));
}

// Classifies a refusal during the handshake: 'auth_required' for 401, 403 and
// 470 (the receiver wants a code or password, or its access setting excludes
// us), 'refused' for any other non-2xx answer to a handshake request. Returns
// null for anything else, including every response once the device is ready,
// 453 (busy), a 401 challenge that the digest-password retry can still answer,
// and in mode 0 any other non-2xx answer to SETPEERS or FLUSH.
Client.prototype.handshakeRefusal = function(response) {
  var code = response.code;
  if (this.handshakeComplete || this.status === CLOSED || (code >= 200 && code < 300) || code === 453) return null;

  var reportedCode = clampStatusCode(code);
  var inHandshake = HANDSHAKE_REQUESTS.includes(this.status);
  if (code === 401) {
    var digestRetryPossible = this.mode !== 2 && this.password && !this.passwordTried &&
      response.headers && response.headers['WWW-Authenticate'] != null;
    if (digestRetryPossible) return null;
    if (inHandshake || this.status === ANNOUNCE || PAIRING_REQUESTS.includes(this.status)) {
      return { status: 'auth_required', code: reportedCode };
    }
    return null;
  }

  if (this.mode === 0 && MODE_0_TOLERATED_REQUESTS.includes(this.status)) return null;
  if (code === 470) return { status: 'auth_required', code: reportedCode };
  if (!inHandshake) return null;
  if (code === 403) return { status: 'auth_required', code: reportedCode };
  return { status: 'refused', code: reportedCode };
};

// Names what processData does with a non-2xx reply before 'ready', for the log.
// Keep it in step with the branches there. 'ignored' means the status code has
// no effect; 'no_action' means we neither carry on nor end the session.
Client.prototype.unsuccessfulReplyAction = function(response, refusal) {
  if (refusal) return refusal.status;
  var isOptions = this.status === OPTIONS || this.status === OPTIONS2;
  var checksStatusCode = this.mode === 1 || (this.mode === 0 && !isOptions);
  if (!checksStatusCode) {
    var challenged = isOptions && response.code === 401 && response.headers['WWW-Authenticate'] != null;
    return challenged ? 'digest_retry' : 'ignored';
  }
  if (response.code === 453) return 'busy';
  if (response.code !== 401) return 'ignored';
  if (!this.password) return this.mode === 1 || this.status === OPTIONS3 ? 'no_password' : 'no_action';
  return this.passwordTried ? 'bad_password' : 'digest_retry';
};

// One line per request at most, holding only numbers, our own constants and the
// host: never the reason phrase, a header or anything else the receiver sent.
Client.prototype.logUnsuccessfulReply = function(response, refusal) {
  if (this.handshakeComplete || this.unsuccessfulReplyLogged || (response.code >= 200 && response.code < 300)) return;
  this.unsuccessfulReplyLogged = true;
  console.log('Handshake reply from ' + this.loggableHost() + ': ' + rtsp_methods[this.status+1] + ' got ' +
    clampStatusCode(response.code) + ' (mode ' + this.mode + '): ' + this.unsuccessfulReplyAction(response, refusal));
};

Client.prototype.processData = function(blob, rawData) {
  if (this.debug) console.log('Receiving request:',this.hostip , rtsp_methods[this.status+1]);
  var response = parseResponse2(blob,this),
      headers = response.headers;
  if (this.debug != false) {
    if (this.status === AUTH_SETUP || PAIRING_REQUESTS.includes(this.status)) {
          console.log("incoming-res: \r\n", redactHeaders(blob) + '<pairing body>')
    } else if ((rawData.toString()).includes("bplist00")) {
          console.log("incoming-res: \r\n", redactHeaders(blob) + '<bplist body>')
        } else {
         console.log("incoming-res: \r\n", redactHeaders(rawData.toString()))
    }
  }
  this.lastReplyCode = clampStatusCode(response.code);
  var refusal = this.handshakeRefusal(response);
  this.logUnsuccessfulReply(response, refusal);
  if (refusal) {
    this.emit('refused', refusal.status, refusal.code);
    this.cleanup(refusal.status, String(refusal.code));
    return;
  }
    if (this.status != OPTIONS && this.status != OPTIONS2 && this.mode == 0) {
    if(response.code === 401) {
      if(!this.password) {
          if (this.debug) console.log('nopass');
        if (this.status == OPTIONS3){
        this.emit('pair_failed');
        this.cleanup('no_password');}
        return;
    }

    if(response.code === 455) {

        return;
    }


    if(this.passwordTried) {
        if (this.debug) console.log('badpass');
      this.emit('pair_failed');
      this.cleanup('bad_password');

      return;
    } else
      this.passwordTried = true;

    var auth = headers['WWW-Authenticate'];

    var di = {
      realm: parseAuthenticate(auth, 'realm'),
      nonce: parseAuthenticate(auth, 'nonce'),
      username: 'iTunes',
      password: this.password
    };
      if (this.debug) console.log()
    this.sendNextRequest(di);
    return;
  }

  if(response.code === 453) {
      if (this.debug) console.log('busy');
    this.cleanup('busy');
    return;
  }

  if(response.code === 403 && this.status == ANNOUNCE && this.mode == 2) {
    this.status = AUTH_SETUP;
    this.sendNextRequest();
    return;
  }

  if(response.code !== 200) {
    if (this.status != SETVOLUME && (this.status != ANNOUNCE && this.mode == 2) && this.status != SETPEERS && this.status != FLUSH && this.status != RECORD && this.status != GETVOLUME && this.status != SETPROGRESS && this.status != SETDAAP && this.status != SETART) {
      if ([PAIR_VERIFY_1,
        PAIR_VERIFY_2,
        AUTH_SETUP,
        PAIR_PIN_START,
        PAIR_PIN_SETUP_1,
        PAIR_PIN_SETUP_2,
        PAIR_PIN_SETUP_3].includes(this.status)) {
        this.emit('pair_failed');
      }
      this.cleanup(response.status);
    return;
  }}
}
  else if (this.mode == 1){
        if(response.code === 401) {
          if(!this.password) {
              if (this.debug) console.log('nopass');
            this.emit('pair_failed');
            this.cleanup('no_password');
            return;
        }

        if(this.passwordTried) {
            if (this.debug) console.log('badpass');
          this.emit('pair_failed');
          this.cleanup('bad_password');

          return;
        } else
          this.passwordTried = true;

        var auth = headers['WWW-Authenticate'];

        var di = {
          realm: parseAuthenticate(auth, 'realm'),
          nonce: parseAuthenticate(auth, 'nonce'),
          username: 'iTunes',
          password: this.password
        };
        this.sendNextRequest(di);
        return;
      }

      if(response.code === 453) {
          if (this.debug) console.log('busy');
        this.cleanup('busy');
        return;
      }

      if(response.code === 403 && this.status == ANNOUNCE && this.mode == 2) {
        this.status = AUTH_SETUP;
        this.sendNextRequest();
        return;
      }

      if(response.code !== 200) {
        if (this.debug) console.log(response.status);
        if (this.status != SETVOLUME && (this.status != ANNOUNCE && this.mode == 2) && this.status != SETPEERS && this.status != FLUSH && this.status != RECORD && this.status != GETVOLUME && this.status != SETPROGRESS && this.status != SETDAAP && this.status != SETART) {
          if ([PAIR_VERIFY_1,
            PAIR_VERIFY_2,
            AUTH_SETUP,
            PAIR_PIN_START,
            PAIR_PIN_SETUP_1,
            PAIR_PIN_SETUP_2,
            PAIR_PIN_SETUP_3].includes(this.status)) {
            this.emit('pair_failed');
          }
          this.cleanup(response.status);
          return;
      }}
  }


  // password was accepted (or not needed)
  this.passwordTried = false;

  switch(this.status) {
    case PAIR_PIN_START:
      // before the emit, whose listener may end the session
      this.status = this.airplay2 ? PAIR_SETUP_1 : PAIR_PIN_SETUP_1;
      if (!this.transient) {this.emit('need_password');}
      if (!this.transient) {return;}
    break;
    case PAIR_PIN_SETUP_1:
      this.srp = new LegacySRP(2048);
      this.P = this.password
      let bufa = Buffer.from(rawData).slice(rawData.length - parseInt(headers['Content-Length']),rawData.length)
      const { pk, salt } = bplistParser.parseBuffer(bufa)[0];

      this.s = salt.toString('hex');
      this.B = pk.toString('hex');

      // SRP: Generate random auth_secret, 'a'; if pairing is successful, it'll be utilized in
      // subsequent session authentication(s).
      this.a = crypto.randomBytes(32).toString('hex');

      // SRP: Compute A and M1.
      this.A   = this.srp.A(this.a);
      this.M1  = this.srp.M1(this.I, this.P, this.s, this.a, this.B);
      this.status = PAIR_PIN_SETUP_2
    break;
    case PAIR_PIN_SETUP_2:
      const { epk, authTag } = ATVAuthenticator.confirm(this.a, this.srp.K(this.I, this.P, this.s, this.a, this.B));

      this.epk = epk;
      this.authTag = authTag;
      this.status = PAIR_PIN_SETUP_3

    break;
    case PAIR_PIN_SETUP_3:
      this.status = PAIR_VERIFY_1
      this.authSecret = this.a
    break;
    case PAIR_VERIFY_1:
      let buf1 = Buffer.from(rawData).slice(rawData.length - parseInt(headers['Content-Length']),rawData.length)
      console.log('verify2',Buffer.byteLength(buf1))
      if (Buffer.byteLength(buf1) != 0) {
        const atv_pub   = buf1.slice(0, 32).toString('hex');
        const atv_data  = buf1.slice(32).toString('hex');

        const shared    = ATVAuthenticator.shared(this.pair_verify_1_verifier.v_pri, atv_pub);
        const signed    = ATVAuthenticator.signed(this.authSecret, this.pair_verify_1_verifier.v_pub, atv_pub);
        this.pair_verify_1_signature = Buffer.from(
            Buffer.from([0x00, 0x00, 0x00, 0x00]).toString('hex') +
            ATVAuthenticator.signature(shared, atv_data, signed),
            'hex'
        );
          if (this.debug) console.log('verify2', Buffer.byteLength(this.pair_verify_1_signature))
        this.status = PAIR_VERIFY_2
      } else {
        this.emit('pair_failed');
        this.cleanup('pair_failed');
        return;
      }
    break;
    case PAIR_VERIFY_2:

      this.status = OPTIONS
    break;
    case PAIR_SETUP_1:
      let buf2 = Buffer.from(rawData).slice(rawData.length - parseInt(headers['Content-Length']),rawData.length)
      let databuf1 = tlv.decode(buf2);
      if (this.debug) console.log('pair-setup reply tags', Object.keys(databuf1))
      if (databuf1[tlv.Tag.BackOff]) {
        let backOff = databuf1[tlv.Tag.BackOff];
        let seconds = Buffer.from(backOff).readInt16LE(0, backOff.byteLength);

        console.log("You've attempt to pair too recently. Try again in " + (seconds) + " seconds.");

      }
      if (databuf1[tlv.Tag.ErrorCode]) {
        let buffer = databuf1[tlv.Tag.ErrorCode];
        console.log("Device responded with error code " + Buffer.from(buffer).readIntLE(0, buffer.byteLength) + ". Try rebooting your Apple TV.");
      }
      if (databuf1[tlv.Tag.PublicKey]) {
        this._atv_pub_key = databuf1[tlv.Tag.PublicKey]
        this._atv_salt = databuf1[tlv.Tag.Salt]
      this._hap_genkey = crypto.randomBytes(32);
      if (this.password == null){
          this.password = 3939 // transient
      }
      this.srp = new SrpClient(null, Buffer.from(this._atv_salt), Buffer.from("Pair-Setup"), Buffer.from(this.password.toString()), Buffer.from(this._hap_genkey))
      this.srp.setB(this._atv_pub_key)
      this.A = this.srp.computeA()
      this.M1 = this.srp.computeM1()
      this.status = PAIR_SETUP_2}
      else {
        this.emit('pair_failed');
        this.cleanup('pair_failed');
        return;
      }
    break;
    case PAIR_SETUP_2:
      let buf3 = Buffer.from(rawData).slice(rawData.length - parseInt(headers['Content-Length']),rawData.length)
      let databuf2 = tlv.decode(buf3);
      this.deviceProof = databuf2[tlv.Tag.Proof];
      // console.log("DEBUG: Device Proof=" + this.deviceProof.toString('hex'));
      this.srp.checkM2(this.deviceProof);
      if (this.transient == true) {
        this.credentials = new Credentials(
          "sdsds",
          "",
          "",
          "",
          this.seed
        );
        this.credentials.writeKey = enc.HKDF(
          "sha512",
          Buffer.from("Control-Salt"),
          this.srp.computeK(),
          Buffer.from("Control-Write-Encryption-Key"),
          32
        );
        this.credentials.readKey = enc.HKDF(
          "sha512",
          Buffer.from("Control-Salt"),
          this.srp.computeK(),
          Buffer.from("Control-Read-Encryption-Key"),
          32
        );
        this.sharedSecret = this.srp.computeK();
        this.encryptedChannel = true
        this.status = SETUP_AP2_1
      }
      else {
        this.status = PAIR_SETUP_3
      }
    break;
    case PAIR_SETUP_3:
      let buf4 = Buffer.from(rawData).slice(rawData.length - parseInt(headers['Content-Length']),rawData.length)
      let encryptedData = tlv.decode(buf4)[tlv.Tag.EncryptedData];
      let cipherText = encryptedData.slice(0, -16);
      let hmac = encryptedData.slice(-16);
      let decrpytedData = enc.verifyAndDecrypt(cipherText, hmac, null, Buffer.from('PS-Msg06'), this.encryptionKey);
      let tlvData = tlv.decode(decrpytedData);
      this.credentials = new Credentials(
         "sdsds",
         tlvData[tlv.Tag.Username],
         this.pairingId,
         tlvData[tlv.Tag.PublicKey],
        this.seed
       );
       this.status = PAIR_VERIFY_HAP_1;
    break;
    case PAIR_VERIFY_HAP_1:
      let buf5 = Buffer.from(rawData).slice(rawData.length - parseInt(headers['Content-Length']),rawData.length)
      let decodedData = tlv.decode(buf5);
      let sessionPublicKey = decodedData[tlv.Tag.PublicKey];
      let encryptedData1 = decodedData[tlv.Tag.EncryptedData];

      if (sessionPublicKey.length != 32) {
        throw new Error(`sessionPublicKey must be 32 bytes (but was ${sessionPublicKey.length})`);
      }

      let cipherText1 = encryptedData1.slice(0, -16);
      let hmac1 = encryptedData1.slice(-16);
      // let sharedSecret = curve25519.deriveSharedSecret(this.verifyPrivate, sessionPublicKey);
      let sharedSecret = curve25519_js.sharedKey(this.verifyPrivate,sessionPublicKey)
      let encryptionKey = enc.HKDF(
        "sha512",
        Buffer.from("Pair-Verify-Encrypt-Salt"),
        sharedSecret,
        Buffer.from("Pair-Verify-Encrypt-Info"),
        32
      );
      let decryptedData = enc.verifyAndDecrypt(cipherText1, hmac1, null, Buffer.from('PV-Msg02'), encryptionKey);
      this.verifier_hap_1 = {
        sessionPublicKey: sessionPublicKey,
        sharedSecret: sharedSecret,
        encryptionKey: encryptionKey,
        pairingData: decryptedData
      }
      this.status = PAIR_VERIFY_HAP_2;
      this.sharedSecret = sharedSecret;
    break;
    case PAIR_VERIFY_HAP_2:
      let buf6 = Buffer.from(rawData).slice(rawData.length - parseInt(headers['Content-Length']),rawData.length)
      this.credentials.readKey = enc.HKDF(
        "sha512",
        Buffer.from("Control-Salt"),
        this.verifier_hap_1.sharedSecret,
        Buffer.from("Control-Read-Encryption-Key"),
        32
      );
      this.credentials.writeKey = enc.HKDF(
        "sha512",
        Buffer.from("Control-Salt"),
        this.verifier_hap_1.sharedSecret,
        Buffer.from("Control-Write-Encryption-Key"),
        32
      );
      if (this.debug) {console.log('buf6', buf6.length)}
      this.encryptedChannel = true
      this.status = SETUP_AP2_1
    break;
    case SETUP_AP2_1:
      console.log('timing port parsing')
      let buf7 = Buffer.from(rawData).slice(rawData.length - parseInt(headers['Content-Length']),rawData.length)
      let sa1_bplist = bplistParser.parseBuffer(buf7)
      this.eventPort = sa1_bplist[0]['eventPort']
      this.timingDestPort = usablePort(sa1_bplist[0]['timingPort'])
      if (this.timingDestPort) {
          console.log('timing port ok', this.timingDestPort)
      } else this.logIgnoredTimingPort(sa1_bplist[0]['timingPort'])
      // let rtspConfig1 = {
      //   audioLatency: 50,
      //   requireEncryption: false,
      //   server_port : 22223,
      //   control_port : this.controlPort,
      //   timing_port : this.timingPort,
      //   event_port: this.eventPort,
      //   credentials : this.credentials
      // }
      // this.emit('config', rtspConfig1);

      // this.eventsocket.bind(3003, this.socket.address().address);
      this.status = SETPEERS
    break;
    case SETUP_AP2_2:
      this.closeHandshakeSocket('timingsocket');
      this.closeHandshakeSocket('controlsocket');
      let buf8 = Buffer.from(rawData).slice(rawData.length - parseInt(headers['Content-Length']),rawData.length)
      let sa2_bplist = bplistParser.parseBuffer(buf8)
      let stream = sa2_bplist[0]?.streams?.[0]
      let rtspConfig = {
        audioLatency: 50,
        requireEncryption: false,
        server_port : stream?.dataPort,
        control_port : stream?.controlPort,
        timing_port : this.timingDestPort ? this.timingDestPort : this.timingPort,
        credentials : this.credentials
      }
      if (!this.applyStreamConfig(rtspConfig)) return;
      console.log("goto info")
      // this.session = 1;
      this.status = RECORD;
      // this.emit('ready');
    break;
    case SETPEERS:
      this.status = SETUP_AP2_2;
    break;
    case FLUSH:
      this.status = PLAYING
      this.metadataReady = true;
      this.emit('pair_success');
      this.session = "1"
      console.log("flush")
      this.handshakeComplete = true;
      this.emit('ready');
      // console.log(sa2_bplist[0]["streams"][0]["controlPort"], sa2_bplist[0]["streams"][0]["dataPort"] )

    break;
    case INFO:
      let buf9 = Buffer.from(rawData).slice(rawData.length - parseInt(headers['Content-Length']),rawData.length)
      this.status = (this.credentials) ? RECORD : PAIR_SETUP_1
    break;
    case GETVOLUME:
      this.status = RECORD
    break;
    case AUTH_SETUP:
      this.status = OPTIONS
    break;
    case OPTIONS:
      /*
       * Devices like Apple TV and Zeppelin Air do not support encryption.
       * Only way of checking that: they do not reply to Apple-Challenge
       */
      if(headers['Apple-Response'])
        this.requireEncryption = true;
      // console.log("yeah22332",headers['WWW-Authenticate'],response.code)
      if (headers['WWW-Authenticate'] != null & response.code === 401) {
          let auth = headers['WWW-Authenticate'];
          let realm = parseAuthenticate(auth, 'realm');
          let nonce = parseAuthenticate(auth, 'nonce');
          let uri = "*"
          let user = "iTunes"
          let methodx = "OPTIONS"
          let pwd = this.password
          ha1 = md5norm(`${user}:${realm}:${pwd}`)
          ha2 = md5norm(`${methodx}:${uri}`)
          di_response = md5(`${ha1}:${nonce}:${ha2}`)
          this.code_digest = `Authorization: Digest username="${user}", realm="${realm}", nonce="${nonce}", uri="${uri}", response="${di_response}" \r\n\r\n`
          this.status = OPTIONS2;
      } else {
        
        this.status = this.session ? PLAYING: (this.airplay2 ? PAIR_PIN_START : ANNOUNCE);
        // if (this.status == ANNOUNCE && response.code === 200){this.emit('pair_success')};
      }

    break;
    case OPTIONS2:
        /*
         * Devices like Apple TV and Zeppelin Air do not support encryption.
         * Only way of checking that: they do not reply to Apple-Challenge
         */
        // if(headers['Apple-Response'])
        //   this.requireEncryption = true;
        if (headers['WWW-Authenticate'] != null & response.code === 401) {
          let auth = headers['WWW-Authenticate'];
          let realm = parseAuthenticate(auth, 'realm');
          let nonce = parseAuthenticate(auth, 'nonce');
          let uri = "*"
          let user = "iTunes"
          let methodx = "OPTIONS"
          let pwd = this.password
          ha1 = md5(`${user}:${realm}:${pwd}`)
          ha2 = md5(`${methodx}:${uri}`)
          di_response = md5(`${ha1}:${nonce}:${ha2}`)
          this.code_digest = `Authorization: Digest username="${user}", realm="${realm}", nonce="${nonce}", uri="${uri}", response="${di_response}" \r\n\r\n`
          this.status = OPTIONS3;
      } else {
        this.status = this.session? PLAYING: (this.airplay2 ? SETUP_AP2_1 :ANNOUNCE);
        // if (this.status == ANNOUNCE && response.code === 200){this.emit('pair_success')}
      }  ;


    break;
    case OPTIONS3:
      this.status = this.session? PLAYING: (this.airplay2 ? SETUP_AP2_1 :ANNOUNCE);
        // if (this.status == ANNOUNCE && response.code === 200){this.emit('pair_success')}
    break;     
    case ANNOUNCE:
      this.status = (this.airplay2 == true && this.mode == 2) ? PAIR_PIN_START : SETUP;
    break;

    case SETUP:
      this.status = RECORD;
      this.session = headers['Session'];
      if (!this.parsePorts(headers)) return;
      break;

    case RECORD:
        this.metadataReady = true;
        this.status = SETVOLUME; // before the emits, whose listeners may end the session
        this.emit('pair_success')
        if (!this.airplay2) {
        this.session = this.session ?? "1"
        this.handshakeComplete = true;
        this.emit('ready')};
    break;

    case SETVOLUME:
      if (!this.sentFakeProgess) {
        this.progress = 10;
        this.duration = 2000000;
        this.sentFakeProgess = true;
        this.status = SETPROGRESS;
      }
      else {
        this.status = PLAYING;
      };
    break;
    case SETPROGRESS:
      this.status = this.airplay2 ? FLUSH: PLAYING;
    break;
    case SETDAAP:
      this.status = PLAYING;
      break;

    case SETART:
      this.status = PLAYING;
      break;
  }
  try{
  if (this.callback != null) {
    this.callback();
  }} catch(e){}

  this.sendNextRequest();
}

Client.prototype.parseObject = function(plist){
    if (this.debug) console.log('plist', plist)
}
