// Pure-Node.js MQTT v3.1.1 packet codec and stream parser (zero external dependencies).

export const PacketType = {
  CONNECT: 1,
  CONNACK: 2,
  PUBLISH: 3,
  PUBACK: 4,
  SUBSCRIBE: 8,
  SUBACK: 9,
  UNSUBSCRIBE: 10,
  UNSUBACK: 11,
  PINGREQ: 12,
  PINGRESP: 13,
  DISCONNECT: 14,
};

function encodeLength(len) {
  const bytes = [];
  do {
    let d = len & 0x7f;
    len >>= 7;
    if (len > 0) d |= 0x80;
    bytes.push(d);
  } while (len > 0);
  return Buffer.from(bytes);
}

function encodeString(str) {
  const buf = Buffer.from(String(str ?? ''), 'utf8');
  const out = Buffer.allocUnsafe(2 + buf.length);
  out.writeUInt16BE(buf.length, 0);
  buf.copy(out, 2);
  return out;
}

function encodePacket(type, flags, body = Buffer.alloc(0)) {
  const rem = encodeLength(body.length);
  return Buffer.concat([Buffer.from([((type & 0x0f) << 4) | (flags & 0x0f)]), rem, body]);
}

function readString(buf, offset) {
  if (offset + 2 > buf.length) throw new Error('truncated utf8 length');
  const len = buf.readUInt16BE(offset);
  if (offset + 2 + len > buf.length) throw new Error('truncated utf8 body');
  return [buf.toString('utf8', offset + 2, offset + 2 + len), offset + 2 + len];
}

function readBytes(buf, offset) {
  if (offset + 2 > buf.length) throw new Error('truncated binary length');
  const len = buf.readUInt16BE(offset);
  if (offset + 2 + len > buf.length) throw new Error('truncated binary body');
  return [buf.subarray(offset + 2, offset + 2 + len), offset + 2 + len];
}

export function encodeConnect({ clientId, keepalive = 30, cleanSession = true, username, password, will }) {
  let flags = cleanSession ? 0x02 : 0x00;
  const parts = [encodeString(clientId || `nk-${Math.random().toString(16).slice(2, 8)}`)];
  if (will && will.topic) {
    flags |= 0x04;
    flags |= ((will.qos || 0) & 0x03) << 3;
    if (will.retain) flags |= 0x20;
    parts.push(encodeString(will.topic));
    const wp = Buffer.isBuffer(will.payload) ? will.payload : Buffer.from(String(will.payload ?? ''), 'utf8');
    const wlen = Buffer.allocUnsafe(2);
    wlen.writeUInt16BE(wp.length, 0);
    parts.push(wlen, wp);
  }
  if (username !== undefined && username !== null && username !== '') {
    flags |= 0x80;
    parts.push(encodeString(username));
    if (password !== undefined && password !== null && password !== '') {
      flags |= 0x40;
      parts.push(encodeString(password));
    }
  }
  const vh = Buffer.allocUnsafe(10);
  vh.writeUInt16BE(4, 0);
  vh.write('MQTT', 2, 'ascii');
  vh[6] = 4; // MQTT 3.1.1
  vh[7] = flags;
  vh.writeUInt16BE(keepalive, 8);
  return encodePacket(PacketType.CONNECT, 0, Buffer.concat([vh, ...parts]));
}

export function encodeConnack(returnCode = 0, sessionPresent = false) {
  return encodePacket(PacketType.CONNACK, 0, Buffer.from([sessionPresent ? 1 : 0, returnCode]));
}

export function encodePublish({ topic, payload, qos = 0, retain = false, dup = false, messageId = 1 }) {
  const payloadBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
  const topicBuf = encodeString(topic);
  const parts = [topicBuf];
  if (qos > 0) {
    const idBuf = Buffer.allocUnsafe(2);
    idBuf.writeUInt16BE(messageId & 0xffff, 0);
    parts.push(idBuf);
  }
  parts.push(payloadBuf);
  const flags = (dup ? 0x08 : 0) | ((qos & 0x03) << 1) | (retain ? 0x01 : 0);
  return encodePacket(PacketType.PUBLISH, flags, Buffer.concat(parts));
}

export function encodePuback(messageId) {
  const buf = Buffer.allocUnsafe(2);
  buf.writeUInt16BE(messageId & 0xffff, 0);
  return encodePacket(PacketType.PUBACK, 0, buf);
}

export function encodeSubscribe(messageId, subscriptions) {
  const idBuf = Buffer.allocUnsafe(2);
  idBuf.writeUInt16BE(messageId & 0xffff, 0);
  const parts = [idBuf];
  for (const s of subscriptions) {
    parts.push(encodeString(s.topic), Buffer.from([s.qos ?? 0]));
  }
  return encodePacket(PacketType.SUBSCRIBE, 0x02, Buffer.concat(parts));
}

export function encodeSuback(messageId, granted) {
  const buf = Buffer.allocUnsafe(2 + granted.length);
  buf.writeUInt16BE(messageId & 0xffff, 0);
  for (let i = 0; i < granted.length; i++) buf[2 + i] = granted[i];
  return encodePacket(PacketType.SUBACK, 0, buf);
}

export const encodePingreq = () => encodePacket(PacketType.PINGREQ, 0);
export const encodePingresp = () => encodePacket(PacketType.PINGRESP, 0);
export const encodeDisconnect = () => encodePacket(PacketType.DISCONNECT, 0);

function decodePacket(type, flags, body) {
  switch (type) {
    case PacketType.CONNECT: {
      const [proto, p1] = readString(body, 0);
      const level = body[p1];
      const cflags = body[p1 + 1];
      const keepalive = body.readUInt16BE(p1 + 2);
      let off = p1 + 4;
      let clientId;
      [clientId, off] = readString(body, off);
      let will = null;
      if (cflags & 0x04) {
        let topic, payload;
        [topic, off] = readString(body, off);
        [payload, off] = readBytes(body, off);
        will = { topic, payload, qos: (cflags >> 3) & 0x03, retain: !!(cflags & 0x20) };
      }
      let username = null, password = null;
      if (cflags & 0x80) [username, off] = readString(body, off);
      if (cflags & 0x40) [password, off] = readString(body, off);
      return { cmd: 'connect', proto, level, cleanSession: !!(cflags & 0x02), keepalive, clientId, will, username, password };
    }
    case PacketType.CONNACK:
      return { cmd: 'connack', sessionPresent: !!(body[0] & 1), returnCode: body[1] };
    case PacketType.PUBLISH: {
      const dup = !!(flags & 0x08);
      const qos = (flags >> 1) & 0x03;
      const retain = !!(flags & 0x01);
      let [topic, off] = readString(body, 0);
      let messageId = null;
      if (qos > 0) {
        messageId = body.readUInt16BE(off);
        off += 2;
      }
      return { cmd: 'publish', topic, payload: body.subarray(off), qos, retain, dup, messageId };
    }
    case PacketType.PUBACK:
      return { cmd: 'puback', messageId: body.readUInt16BE(0) };
    case PacketType.SUBSCRIBE: {
      const messageId = body.readUInt16BE(0);
      let off = 2;
      const subscriptions = [];
      while (off < body.length) {
        let topic;
        [topic, off] = readString(body, off);
        const qos = body[off++];
        subscriptions.push({ topic, qos });
      }
      return { cmd: 'subscribe', messageId, subscriptions };
    }
    case PacketType.SUBACK: {
      const messageId = body.readUInt16BE(0);
      return { cmd: 'suback', messageId, granted: [...body.subarray(2)] };
    }
    case PacketType.UNSUBSCRIBE: {
      const messageId = body.readUInt16BE(0);
      let off = 2;
      const unsubscriptions = [];
      while (off < body.length) {
        let topic;
        [topic, off] = readString(body, off);
        unsubscriptions.push(topic);
      }
      return { cmd: 'unsubscribe', messageId, unsubscriptions };
    }
    case PacketType.UNSUBACK:
      return { cmd: 'unsuback', messageId: body.readUInt16BE(0) };
    case PacketType.PINGREQ:
      return { cmd: 'pingreq' };
    case PacketType.PINGRESP:
      return { cmd: 'pingresp' };
    case PacketType.DISCONNECT:
      return { cmd: 'disconnect' };
    default:
      return { cmd: 'unknown', type, flags, body };
  }
}

export function createPacketParser(onPacket, onError) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 2) {
      const byte0 = buf[0];
      let mult = 1, rem = 0, idx = 1, complete = false;
      while (idx < buf.length && idx <= 4) {
        const b = buf[idx++];
        rem += (b & 0x7f) * mult;
        if ((b & 0x80) === 0) { complete = true; break; }
        mult *= 128;
      }
      if (!complete) {
        if (idx > 4) {
          onError?.(new Error('malformed remaining length'));
          buf = Buffer.alloc(0);
        }
        return;
      }
      if (buf.length < idx + rem) return;
      const body = buf.subarray(idx, idx + rem);
      buf = buf.subarray(idx + rem);
      try {
        onPacket(decodePacket(byte0 >> 4, byte0 & 0x0f, body));
      } catch (err) {
        onError?.(err);
      }
    }
  };
}

export function topicMatch(filter, topic) {
  if (filter === '#' || filter === topic) return true;
  const f = filter.split('/');
  const t = topic.split('/');
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}
