node-airtunes2 - a node.js implementation of AirTunes v2 (AirPlay 1) / AirPlay 2
=======================================================

**AirPlay Audio client for Windows, Mac and Linux**

Port with modern devices pairing
Tested on Apple TV HD 5th gen / HomePod mini (with/without passcode, tvOS 15.4.1) , Shairport clones (without passcode)

--------------

Installation

<pre>
  npm install airtunes2
</pre>

The example folder contains several test scripts:

* `cat sample.pcm | node play_stdin.js --host yourhost` will stream PCM data passed by stdin.
* `play_ffmpeg.js` harnesses ffmpeg to stream from local audio files or remote URLs.
* `play_lame.js` use JavaScript lame decoder to converd mp3 stream to PCM
* `scan_airtunes.js` will list nearby AirTunes devices (OS X only).

What is AirTunes ?
------------------

[AirTunes](http://en.wikipedia.org/wiki/AirTunes$) is a proprietary audio streaming protocol developed by Apple Inc. It allows wireless streaming of audio between devices. It is used today as the audio-streaming portion of AirPlay.

AirTunes, AirPlay, RAOP ?
-------------------------

When AirTunes was introduced in 2004, its underlying protocol was called [RAOP](http://en.wikipedia.org/wiki/RAOP). It was based on RTSP/RTP and used a TCP transport. It was reverse-engineered in 2004 by Jon Lech Johansen, which opened the way to projects like [Shairport](https://github.com/albertz/shairport).

RAOP didn't support synchronisation between separate streams so AirTunes underwent a major revision in 2011 to include advanced timing features. Its name was also changed to AirPlay. AirTunes v2 still uses RTSP/RTP but now uses a UDP transport.

Most of the available open projects implement AirTunes v1. This is a problem because newer devices tend to drop support for this protocol.

OK, now what is node-airtunes ?
-------------------------------

Node-airtunes is a node.js implementation of AirTunes v2. It supports synchronized audio output to any number of
AirTunes receivers (like Apple's AirPort Express or AirFoil Speakers).

What about Core Audio ?
-----------------------

Core Audio is the name Apple gives to iOS/OS X low-level sound API. node-airtunes has bindings to Core Audio to allow synchronized local and remote playback (local sync is not perfect yet). Obviously, this will only work on OS X.

Credits
-------
- https://github.com/SteeBono/airplayreceiver/wiki/AirPlay2-Protocol
- https://emanuelecozzi.net/docs/airplay2
- Evan Coleman for [node-appletv](https://github.com/evandcoleman/node-appletv)
- Pierre Ståhl for [pyatv](https://github.com/postlund/pyatv)
- [The Airtunes 2 Team](http://git.zx2c4.com/Airtunes2/about/)
- Cl&eacute;ment Vasseur for [Air Speaker](https://github.com/nto/AirSpeaker)
- [Rogue Amoeba Software, LLC](http://www.rogueamoeba.com/) for AirFoil
- Julien Blache for this [blog post](http://blog.technologeek.org/airtunes-v2)
- Apple Inc and [Apple Lossless Audio Codec](http://alac.macosforge.org/)
- postlin

Usage
-----

### Build

`npm install` uses the addon under `prebuilds/` when one matches the platform and Node ABI, and compiles it otherwise. The native addon is Linux-only: on macOS the library never loads it, so the install step skips it.

### Release

The fork is installed from a tarball attached to the GitHub release, because installing it as a git dependency makes npm build it twice. The tarball carries the addon prebuilt for linux-arm64 (the Raspberry Pi) under `prebuilds/linux-arm64-node-<ABI>/`, where `<ABI>` is `process.versions.modules`: 115 for Node 20 and 137 for Node 24. On any other platform or Node version `npm install` finds no match and compiles the addon with `node-gyp` instead, which needs a C++20 compiler.

To cut a release:

1. Bump `version` in `package.json` to `2.4.9-babelpod.N` and merge.
2. Push the tag: `git tag v2.4.9-babelpod.N && git push origin v2.4.9-babelpod.N`. The "Prebuilt addon" workflow builds natively on a linux-arm64 runner with Node 20 and Node 24, runs the tests on each, packs `airtunes2-<version>.tgz` and attaches it to the release for the tag (creating it if needed). Run the workflow by hand to get the tarball as an artifact without releasing.

The prebuilts target Debian 13 trixie on arm64 (glibc 2.41, libstdc++ from GCC 14), which is what PattyPi and the AirSpin firmware image run. They are built on Ubuntu 24.04 (glibc 2.39, GCC 13), which is older, and CI checks that each addon needs no newer `GLIBC_`, `GLIBCXX_` or `CXXABI_` symbol version than trixie provides (`scripts/check-libc-versions.sh`) and installs the packed tarball inside a `debian:trixie` container on Node 20 and 24.

`npm install` uses the prebuilt when one matches, compiles with `node-gyp` otherwise, and fails with a one-line error naming the platform, architecture and Node ABI if the compile fails too.

A release job attaches the tarball and `airtunes2-<version>.tgz.sha256` to the release. It only runs for `v*` tags whose commit is on `babelpod`, and it refuses to replace an asset that is already published.

To build the tarball locally instead, run `npm run pack-release` (needs Docker); it builds in `node:20-trixie` and `node:24-trixie` and runs `scripts/pack-prebuilt.sh`.

### Playback

`airtunes` is a writable stream which accepts 16 bits, little-endian, stereo PCM data.

```javascript
var airtunes = require('airtunes');
myPCMStream.pipe(airtunes);
```

There is an internal circular buffer which allows to stream from a network source. The stream will ouput audio at the correct pace and  will pause/resume accordingly. `airtunes` emits 'buffer' events to help you monitor the buffer:

* `'buffering'`: Silence is being played while the buffer fills with data.
* `'playing'`: Real sound is being streamed to devices.
* `'end'`: The buffer was closed by the input stream. Attempting to write more data will raise an exception.

After an `end` event, you should close all devices with `airtunes.stopAll()` 2s later (AirTunes devices usually have a 2s delay). If you want to pipe several successive streams to airtunes, just pass `{end: false}` to `stream.pipe`.

### AirTunes Devices

You can add devices at any time: sound will be synchronized between all devices. The second parameter is optional:

```javascript
var device = airtunes.add(host, {
  port: 5000,
  volume: 100,
  password: 'mypassword'
});
```

* `host` and `port` are the location of the AirTunes device as reported by Zeroconf. The default port is 5000.
* `volume` is the initial volume, which must be between 0 and 100. The default volume is 50.
* AirTunes makes it possible to protect devices with a `password`, which is of course optional. Bonjour indicates if the device demands a password.
* `senderId` (also accepted by `new AirTunes({ senderId })`) is a stable id for this installation. The `DACP-ID` and AirPlay 2 `deviceID` presented to receivers are derived from it, so two installations are distinguishable. Without it (or with `null`) a random identity is used for the life of the process, the same for every device; a device given no `senderId` (or `null`) in `add()` uses the constructor's. An empty string or any other type throws a `TypeError`.

AirTunes devices emit `'status'` events:

* `'ready'`: The device connected and ready to stream.
* `'stopped'`: The device was stopped and has been removed from the pool.
* `'need_password'`: The device demands a password or code and none was passed.
* `'pair_success'` / `'pair_failed'`: AirPlay pairing succeeded or was rejected. `'pair_failed'` is no longer emitted for a missing or wrong password, or for a 401 at ANNOUNCE, on a handshake request or during pairing: those are `'auth_required'`. It is still emitted when a pairing reply fails verification, and for a 401 in the OPTIONS digest exchange.
* `'auth_required'`: Before `'ready'`, the receiver answered with 470 to any request (except SETPEERS and FLUSH in mode 0), with 403 to a handshake request, or with 401 at ANNOUNCE, on a handshake request or during pairing (it wants a code or password, or its access setting excludes us). 403 at ANNOUNCE or during pairing is not `'auth_required'`. A 401 digest challenge is still retried first when a password is configured and has not been tried. Emitted with the response code, the device is cleaned up (`'stopped'` follows), and `'ready'` is never emitted.
* `'refused'`: Before `'ready'`, the receiver answered a handshake request with any other non-2xx code (453 stays `'busy'`). Emitted with the response code; same cleanup, no `'ready'`. Also emitted, without a code, when the SETUP response has no valid audio port.

The handshake requests are SETUP, SETUP_AP2_1, SETUP_AP2_2 and RECORD in every mode, plus SETPEERS and FLUSH outside mode 0. In mode 0 any non-2xx answer to SETPEERS or FLUSH other than 401 and 453 is ignored and the handshake carries on, as before. Reported codes are clamped to 100-599. Responses after `'ready'`, such as the heartbeat OPTIONS, are never reported as `'auth_required'` or `'refused'`.

On the `AirTunes` instance these arrive as `device` events: `(deviceKey, status, detail)`, where `detail` is the response code for `'auth_required'` and `'refused'`, or `''` when there is none.

#### Handshake log lines

These are always written to the console, without the `debug` option. They hold only numbers, the names below and the host you passed to `add()`, cut to 64 characters of printable ASCII:

* `Event channel to <host>:<port> connected`: the AirPlay 2 event channel is open.
* `Event channel to <host>:<port> answered its first request`: once per channel, at the first request from the receiver that we answered.
* `Event channel to <host>:<port> closed, requests answered: <count>`: once per connected channel, however it ends. 0 means the receiver never asked. It is not written if the process exits without stopping the device.
* `Event channel to <host>:<port> closed without connecting`: replaces the line above when the connection was never made.
* `Event channel error from <host>: <reason>`: a request could not be decrypted or read, so the channel is closed. The reason is one of our own fixed messages.
* `Skipping the event channel for <host>: the SETUP response had no valid eventPort (<port>)`: the receiver's event port was missing or not a number from 1 to 65535. The session carries on without the channel. In this line and the next three, `<port>` is the value if it was a number, otherwise only its type or `missing`.
* `Refusing <host>: the SETUP response had no valid audio port (<port>)`: there is nowhere to send audio, so the session ends with the status `refused`, without a code.
* `Not sending sync packets to <host>: the SETUP response had no valid control port (<port>)`: once per session, which carries on without them.
* `Ignoring the timing port of <host>: the SETUP response had no valid timing port (<port>)`: nothing is sent to that port anyway. Not written if the port was missing or 0, which is common.
* `Ending the session with <host>: UDP socket error <code>`: a UDP socket of this session failed. Other sessions carry on.
* `Dropped a malformed packet on the <socket> socket: <count> bytes`: at most once in 10 minutes for each source address and socket, and for at most 16 of those in the whole process. `<socket>` is `timing`, `control`, `handshake timing` or `handshake control`.
* `<count> more malformed packets dropped`: at the end of each 10 minutes in which malformed packets were dropped without a line of their own. Not written if the process exits first.
* `Receiver <host> asked for <count> packets to be resent, in <requests> requests`: once, at the end of every session that reached `'ready'`, also when both are 0. Lost packets are never resent, so this only tells how many the receiver missed. A request counts for at most 100 packets. Requests are recognised by the receiver's address, so the counts stay 0 if `<host>` is a name. On macOS, where devices share ports, a request may be counted for another device or not at all.

The timing and control sockets ignore packets from any address but the receiver's, without a log line. On macOS all devices use the same timing port, so when two receivers connect at the same moment, one's timing requests can be ignored until the other's handshake ends. On Linux each device has its own port.
* `Sending <method> <uri> CSeq <number>`: for the OPTIONS digest, AirPlay 2 SETUP and AirPlay 2 RECORD requests. The URI is `*` or our own address and session number. With `debug` the request's headers follow. The values of `Authorization`, `WWW-Authenticate` and `Active-Remote`, and pairing bodies, are never logged.
* `RTSP error from <host>: <reason>`: a reply could not be handled or the next request could not be made, so the session ends. The reason is one of our own fixed messages or just the error's type; `debug` adds the whole error.
* `RTSP cleanup error from <host>: <reason>`: a listener of ours or of the application threw while the session ended. The session is closed all the same.
* `Handshake reply from <host>: <request> got <code> (mode <mode>): <action>`: a non-2xx reply before `'ready'`, at most once per request sent. `<request>` is our name for it (such as `SETUP_AP2_1`), `<code>` is clamped to 100-599, and `<action>` is one of:
  * `refused`, `auth_required`: the session ends with that status.
  * `busy`, `no_password`, `bad_password`: the session ends with that error.
  * `digest_retry`: we answer the digest challenge.
  * `ignored`: the status code has no effect and the reply is handled like a 200, as for SETPEERS and FLUSH in mode 0. A pairing reply without usable data still ends the session.
  * `no_action`: a 401 with no password set, in mode 0, on a request where it is not `auth_required`. We neither carry on nor end the session.

They also emit `'error'` events. After an error, a device will no longer emit any events.

* `'timeout'`: The device did not reply within `'config.rtsp_timeout'`.
* `'connection_refused'`: The device refused the connection on the given port.
* `'busy'`: Another application is already streaming to this device.
* `'disconnected'`: The device closed the connection. This usually happens at the user's request.
* `'need_password'`: The device demands a password, but none was passed.
* `'bad_password'`: The device refused the given password.
* `'udp_ports'`: Could not bind UDP ports (these are required by AirPort v2). Only emitted if there is an `'error'` listener; `'stopped'` follows either way.
* `'rtsp_socket'`: Another unhandled RTSP error.

You can stop a device with:

```javascript
device.stop(function() {
  // device was stopped
});
```

You can stop everything with:

```javascript
airtunes.stopAll(function() {
  // everything stopped
});
```

### Volume

Volume must be between 0 and 100.

```
device.setVolume(volume);
```

Support
-------

Node-airtunes was tested on the following devices:

* AirPort Express
* AirFoil Speakers
* Air Speaker
* Freebox Server
* Apple TV
* Zeppelin Air
* Raspberry PI
* Bose SoundTouch
* HomePod / HomePod mini
* Roku, Samsung, LG TVs

Ping me to add more devices to this list.

Known Issues
------------

While synchronization works nicely with AirTunes devices, there are sometimes problems with Core Audio.

License
-------

node-airtunes is available under the BSD license.

How does it work ?
------------------

If you want detailed information about AirTunes v2, you should read the excellent documentation written by the [Airtunes 2 Team](http://git.zx2c4.com/Airtunes2/about/). I'm including theses short explanations for those not familiar with audio streaming in general.

While being promoted as a proprietary protocol, AirTunes is really built on several existing protocols (RTSP, RTP and NTP) with several quirks. Not reinventing the wheel is a good thing.

### RTSP Handshake

AirTunes starts with an RTSP negociation. it is an HTTP-like protocol. The major difference being that it uses different verbs. Several successive requests are made to exchange parameters tneeded later. The `'status' = 'ready'` event is emitted when this handshake successfully completes.

We follow this sequence:

* `OPTIONS`: Apple added a proprietary `'Apple-Challenge'` header so that iTunes can check if the receiving device is legit. We do send the header, but we don't check the challenge response.
* `ANNOUNCE`: Among other things, we send an AES key and an IV (injection vector). The AES key is encrypted with a public RSA key shared by all AirTunes device. It is used to encrypt the audio packets. For simplicity's sake, we always use the same key/IV.
* `SETUP`: We send UDP ports for control and timing. These ports are chosen before the handshake starts. The device replies with ports of its own.
* `RECORD`: During record, we send the initial sequence and RTP time. These values allow devices to synchronize themselves.
* `SET_PARAMETER`: Used to change the volume.
* `TEARDOWN`: Used to terminate the connection. The stop callback is called when the device replies to this query.

The RTSP socket stays open during the whole audio session. Since everything else is tranferred with UDP, closing this socket is the easiest way of letting the other peer know that the session is finished.

### UDP Ports

AirTunes v2 uses [RTP](http://en.wikipedia.org/wiki/Real-time_Transport_Protocol), which needs several UDP ports to transmit information. The ports are exchanged during the `SETUP` query.

On the client (us):

* Control: Used to send synchronization events and to receive requests for lost packets, which are counted but not answered.
* Timing: Devices send queries to this port to synchronize their clocks with the client. The format follows [NTP](http://en.wikipedia.org/wiki/Network_Time_Protocol).

On the device:

* Control: every second, the client sends a synchronization message to all devices. This message contains the current time and says: "you should be playing the packet with this timestamp right now".
* Timing: the port where we send timing replies.
* Audio: Where we send the audio stream.

Each port has a preferred value (starting from UDP/6002). Since ports can be used by other applications, we test increasing port numbers until we can bind both the control and the timing sockets. The sockets are bound only when there are active AirTunes devices.

### Audio Streaming

The stream is first split in chunks by the circular buffer, each chunk containing exactly 352 frames. A PCM frame is just a single sample. We have 16 bits and 2 channels, so this translates into 4 bytes (chunks are 1408 bytes long).

It is then compressed with [Apple Lossless](http://fr.wikipedia.org/wiki/Apple_Lossless), which was made public by Apple. The ALAC packet is then encrypted with AES. The key is chosen by the client and sent to devices during the `ANNOUNCE` query. We use native code to compress and encrypt packets. A gotcha: AES works by encrypting 16-byte chunks and the remaining bytes are not encrypted.

Since we have no congestion control (UDP, remember), packets must be sent at the right time. There are 44,100 frames per second, so we need to send around 125 packets per second. Ideally, we should send a packet every 7-8 ms, but node.js's timing is not reliable at this precision. To make it work, we trigger a timeout every `config.stream_latency` ms. At each iteration, we compute the sequence number of the packet that we should be sending right now and we catch-up by sending in a burst all the packets that should have been sent since the last iteration. A higher latency reduces the CPU usage, but results in larger UDP bursts.

