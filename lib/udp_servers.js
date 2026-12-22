var dgram = require('dgram'),
    events = require('events'),
    util = require('util'),
    config = require('./config.js'),
    nu = require('./num_util.js'),
    ntp = require('./ntp.js'),
    { packetHandler, resendRequest, timingReply } = require('./udp_packets.js');

var UNBOUND = 0,
    BINDING = 1,
    BOUND = 2;

function UDPServers() {
  events.EventEmitter.call(this);

  this.status = UNBOUND;

  this.control = {
    socket: null,
    port: null,
    name: 'control'
  };

  this.timing = {
    socket: null,
    port: null,
    name: 'timing'
  };

  this.hosts = [];
  this.resendRequests = 0;
  this.resendPackets = 0; // asked for; nothing is resent
}

util.inherits(UDPServers, events.EventEmitter);

UDPServers.prototype.bind = function(host) {
  var self = this;

  this.hosts.push(host);

  switch(this.status) {
  case BOUND:
    process.nextTick(function() {
      self.emit('ports', null, this.control, this.timing);
    });
    return;

  case BINDING:
    return;
  }

  var self = this;
  this.status = BINDING;

  // Timing socket
  this.timing.socket = dgram.createSocket({type: 'udp4', reuseAddr: true});

  this.timing.socket.on('message', packetHandler('timing', function(msg, rinfo) {
	// only listen and respond on own hosts
	if (self.hosts.indexOf(rinfo.address) < 0) return;

    var reply = timingReply(msg, rinfo);
    if (!reply) return false;
    self.send(self.timing.socket, reply, rinfo.port, rinfo.address);
  }));

  // Control socket
  this.control.socket = dgram.createSocket({type: 'udp4', reuseAddr: true});

  this.control.socket.on('message', packetHandler('control', function(msg, rinfo) {

	// only listen for own hosts
	if (self.hosts.indexOf(rinfo.address) < 0) return;

    var request = resendRequest(msg);
    if (request === false) return false;
    if (!request) return;
    self.resendRequests += 1;
    self.resendPackets += request.count;
  }));

  // On macOS both take the first free port from the default one up, one after the
  // other. Elsewhere the system chooses the ports.
  if (process.platform == 'darwin') {
    this.bindSocket(this.control, config.udp_default_port, function(port) {
      self.bindSocket(self.timing, port + 1, function() { self.bound(); });
    });
  } else {
    var portChosen = function() {
      if (self.control.port !== null && self.timing.port !== null) self.bound();
    };
    this.bindSocket(this.control, 0, portChosen);
    this.bindSocket(this.timing, 0, portChosen);
  }
};

// Binds to `port`, or to the first free one after it unless it is 0. The one error
// listener is there before the bind and outlives close(): without a listener, an
// 'error' event is an uncaught exception.
UDPServers.prototype.bindSocket = function(server, port, onBound) {
  var self = this, socket = server.socket;
  server.port = null;

  function bind() {
    try {
      socket.bind(port);
    } catch (error) { // no port left to try; reported later, like any other failure
      process.nextTick(function() { self.bindFailed(error); });
    }
  }

  socket.on('error', function(error) {
    if (self.status !== BINDING) return self.emit('socket_error', error);
    if (port !== 0 && server.port === null && error.code === 'EADDRINUSE') {
      port++;
      return bind();
    }
    self.bindFailed(error);
  });
  socket.once('listening', function() {
    server.port = socket.address().port;
    onBound(server.port);
  });
  bind();
};

UDPServers.prototype.bound = function() {
  this.status = BOUND;
  this.emit('ports', null, this.control, this.timing);
};

UDPServers.prototype.bindFailed = function(error) {
  if (this.status !== BINDING) return;
  this.close();
  this.emit('ports', error);
};

UDPServers.prototype.send = function(socket, packet, port, host) {
  try {
    socket.send(packet, 0, packet.length, port, host);
  } catch (error) {
    this.emit('socket_error', error);
  }
};

UDPServers.prototype.close = function() {
  this.status = UNBOUND;

  for (const server of [this.timing, this.control]) {
    const socket = server.socket;
    server.socket = null;
    try { socket?.close(); } catch (_) {} // already closed
  }
}

UDPServers.prototype.sendControlSync = function(seq, dev) {
  if(this.status !== BOUND || !dev.controlPort)
    return;

  var packet = new Buffer(20);

  packet.writeUInt16BE(0x80d4, 0);
  packet.writeUInt16BE(0x0007, 2);
  packet.writeUInt32BE(nu.low32(seq*config.frames_per_packet), 4);

  var ntpTime = ntp.timestamp();
  ntpTime.copy(packet, 8);

  packet.writeUInt32BE(
    nu.low32(seq*config.frames_per_packet +
    config.sampling_rate*2), 16
  );
  this.send(this.control.socket, packet, dev.controlPort, dev.host);
}

module.exports = UDPServers;
