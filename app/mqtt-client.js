// Lightweight pure-Node.js MQTT v3.1.1 client (TCP + TLS, QoS 0/1, LWT, auto-reconnect).
import net from 'node:net';
import tls from 'node:tls';
import { EventEmitter } from 'node:events';
import {
  createPacketParser,
  encodeConnect,
  encodeDisconnect,
  encodePingreq,
  encodePuback,
  encodePublish,
  encodeSubscribe,
} from './mqtt-codec.js';

export function connectMqtt(urlStr, opts = {}) {
  const emitter = new EventEmitter();
  const parsed = new URL(urlStr);
  const isTls = parsed.protocol === 'mqtts:';
  const host = parsed.hostname || '127.0.0.1';
  const port = Number(parsed.port || (isTls ? 8883 : 1883));
  const keepalive = opts.keepalive ?? 20;
  const reconnectPeriod = opts.reconnectPeriod ?? 3000;

  let socket = null;
  let closed = false;
  let nextId = 1;
  let pingTimer = null;
  let reconnectTimer = null;
  const pubCallbacks = new Map();

  emitter.connected = false;
  emitter.options = { reconnectPeriod };

  const allocId = () => {
    const id = nextId;
    nextId = nextId >= 65535 ? 1 : nextId + 1;
    return id;
  };

  function cleanupSocket(emitClose) {
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    const wasConnected = emitter.connected;
    emitter.connected = false;
    for (const [, cb] of pubCallbacks) cb?.(new Error('disconnected'));
    pubCallbacks.clear();
    if (socket) {
      socket.removeAllListeners();
      socket.destroy();
      socket = null;
    }
    if (emitClose && wasConnected) emitter.emit('close');
  }

  function scheduleReconnect() {
    if (closed || emitter.options.reconnectPeriod <= 0 || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      open();
    }, emitter.options.reconnectPeriod);
    reconnectTimer.unref?.();
  }

  function open() {
    if (closed) return;
    cleanupSocket(false);
    const connOpts = { host, port };
    if (isTls) {
      if (opts.ca) connOpts.ca = opts.ca;
      connOpts.rejectUnauthorized = opts.rejectUnauthorized ?? true;
    }
    const sock = isTls ? tls.connect(connOpts) : net.connect(connOpts);
    socket = sock;
    emitter.stream = sock;

    const onReady = () => {
      sock.write(encodeConnect({
        clientId: opts.clientId,
        keepalive,
        cleanSession: opts.clean ?? true,
        username: opts.username,
        password: opts.password,
        will: opts.will,
      }));
    };
    sock.once(isTls ? 'secureConnect' : 'connect', onReady);

    const parse = createPacketParser((pkt) => {
      if (pkt.cmd === 'connack') {
        if (pkt.returnCode !== 0) {
          emitter.emit('error', new Error(`MQTT CONNACK code ${pkt.returnCode}`));
          cleanupSocket(true);
          scheduleReconnect();
          return;
        }
        emitter.connected = true;
        if (keepalive > 0) {
          pingTimer = setInterval(() => {
            if (emitter.connected && socket) socket.write(encodePingreq());
          }, Math.max(1000, Math.floor(keepalive * 500)));
          pingTimer.unref?.();
        }
        emitter.emit('connect');
      } else if (pkt.cmd === 'publish') {
        if (pkt.qos === 1 && pkt.messageId != null) {
          sock.write(encodePuback(pkt.messageId));
        }
        emitter.emit('message', pkt.topic, pkt.payload, pkt);
      } else if (pkt.cmd === 'puback') {
        const cb = pubCallbacks.get(pkt.messageId);
        if (cb) {
          pubCallbacks.delete(pkt.messageId);
          cb(null);
        }
      }
    }, (err) => emitter.emit('error', err));

    sock.on('data', parse);
    sock.on('error', (err) => emitter.emit('error', err));
    sock.on('close', () => {
      cleanupSocket(true);
      scheduleReconnect();
    });
  }

  emitter.subscribe = (topics, subOpts = {}, cb) => {
    if (typeof subOpts === 'function') { cb = subOpts; subOpts = {}; }
    const list = (Array.isArray(topics) ? topics : [topics]).map((t) => ({ topic: t, qos: subOpts.qos ?? 0 }));
    if (!emitter.connected || !socket) {
      cb?.(new Error('not connected'));
      return emitter;
    }
    socket.write(encodeSubscribe(allocId(), list));
    cb?.(null);
    return emitter;
  };

  emitter.publish = (topic, payload, pubOpts = {}, cb) => {
    if (typeof pubOpts === 'function') { cb = pubOpts; pubOpts = {}; }
    if (!emitter.connected || !socket) {
      cb?.(new Error('not connected'));
      return emitter;
    }
    const qos = pubOpts.qos ?? 0;
    const messageId = qos > 0 ? allocId() : 0;
    if (qos > 0 && cb) pubCallbacks.set(messageId, cb);
    socket.write(encodePublish({
      topic,
      payload,
      qos,
      retain: !!pubOpts.retain,
      dup: !!pubOpts.dup,
      messageId,
    }));
    if (qos === 0) cb?.(null);
    return emitter;
  };

  emitter.end = (force = false, cb) => {
    if (typeof force === 'function') { cb = force; force = false; }
    closed = true;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (!force && emitter.connected && socket) {
      try { socket.write(encodeDisconnect()); } catch {}
    }
    cleanupSocket(true);
    cb?.();
  };

  emitter.reconnect = () => {
    closed = false;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    open();
  };

  open();
  return emitter;
}

export default { connect: connectMqtt };
