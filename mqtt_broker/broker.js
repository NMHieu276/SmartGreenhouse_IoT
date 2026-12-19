// Broker MQTT v3.1.1 viết bằng Node.js cho SmartGreenhouse_IoT.
// Hỗ trợ: Retained, QoS 0/1, Last Will, ký tự đại diện (+, #).
// Bảo mật (bật khi có chứng chỉ + passwd + acl, xem tools/setup-secure.js):
//   - TLS 1.2+ ở cổng 8883 (chứng chỉ do CA riêng cấp)
//   - Bắt buộc tên + mật khẩu (băm scrypt), chặn dò mật khẩu theo địa chỉ IP
//   - ACL theo chủ đề: mỗi tài khoản chỉ được publish/subscribe đúng nhánh của mình
//   - Từ chối được ghi ra stdout và (tùy chọn) tệp nhật ký `logFile`
// Không có cấu hình bảo mật thì chạy chế độ cũ (TCP 1883, không xác thực) và in cảnh báo.
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createPacketParser,
  encodeConnack,
  encodePingresp,
  encodePuback,
  encodePublish,
  encodeSuback,
  topicMatch,
} from '../app/mqtt-codec.js';
import { canPublish, canSubscribe, checkLogin, loadSecurityConfig } from './security.js';

const FAIL_LIMIT = 5;
const FAIL_WINDOW_MS = 60_000;

export function startBroker({
  port = Number(process.env.MQTT_PORT ?? 1883),
  host = process.env.MQTT_HOST || '0.0.0.0',
  tlsPort = null,          // số cổng TLS (0 = tự chọn); null = không mở TLS
  tlsOptions = null,       // { cert, key }
  users = null,            // { tên: băm-scrypt | mật-khẩu-thô }; null = không xác thực
  acl = null,              // kết quả parseAcl(); null = không phân quyền theo chủ đề
  plain = true,            // false = không mở cổng TCP không mã hóa
  plainHost = null,        // địa chỉ nghe của cổng TCP không mã hóa (mặc định = host)
  logFile = null,
  quiet = false,
} = {}) {
  const clients = new Set();
  const retained = new Map(); // topic -> { topic, payload, qos }
  const failures = new Map(); // ip -> { n, since }
  const stats = { connected: 0, authFailed: 0, pubDenied: 0, subDenied: 0, tlsErrors: 0, blocked: 0 };
  let nextMsgId = 1;

  function log(...args) {
    if (!quiet) console.log('[BROKER]', ...args);
  }

  function audit(event, client, detail = '') {
    const line = `${new Date().toISOString()}\t${event}\t${client.ip ?? '-'}\t${client.user ?? '-'}\t${client.id}\t${detail}`;
    log(line.replaceAll('\t', ' '));
    if (logFile) {
      try { fs.appendFileSync(logFile, line + '\n'); } catch { /* không làm sập broker vì lỗi ghi log */ }
    }
  }

  function deliver(client, pkt) {
    if (client.socket.destroyed) return;
    const msgId = pkt.qos > 0 ? (nextMsgId = nextMsgId >= 65535 ? 1 : nextMsgId + 1) : 0;
    client.socket.write(encodePublish({
      topic: pkt.topic,
      payload: pkt.payload,
      qos: pkt.qos,
      retain: !!pkt.retain,
      messageId: msgId,
    }));
  }

  function broadcastPublish(sender, pkt) {
    if (pkt.retain) {
      if (pkt.payload.length === 0) retained.delete(pkt.topic);
      else retained.set(pkt.topic, { topic: pkt.topic, payload: Buffer.from(pkt.payload), qos: pkt.qos });
    }
    for (const c of clients) {
      let maxQos = -1;
      for (const sub of c.subs) {
        if (topicMatch(sub.topic, pkt.topic)) maxQos = Math.max(maxQos, sub.qos);
      }
      if (maxQos >= 0) {
        deliver(c, { topic: pkt.topic, payload: pkt.payload, qos: Math.min(pkt.qos, maxQos), retain: false });
      }
    }
  }

  function isBlocked(ip) {
    const f = failures.get(ip);
    return !!f && f.n >= FAIL_LIMIT && Date.now() - f.since < FAIL_WINDOW_MS;
  }

  function noteFailure(ip) {
    const f = failures.get(ip);
    if (!f || Date.now() - f.since >= FAIL_WINDOW_MS) failures.set(ip, { n: 1, since: Date.now() });
    else f.n += 1;
  }

  function onSocket(socket, secure) {
    const client = {
      socket,
      ip: socket.remoteAddress,
      id: `anon-${Math.random().toString(16).slice(2, 8)}`,
      user: null,
      subs: [],
      will: null,
      cleanDisconnect: false,
      connected: false,
      secure,
    };

    if (isBlocked(client.ip)) {
      stats.blocked += 1;
      audit('BLOCKED', client, 'qua nhieu lan dang nhap sai');
      socket.destroy();
      return;
    }

    const reject = (code, why) => {
      socket.write(encodeConnack(code));
      audit('CONNECT_DENIED', client, why);
      socket.end();
    };

    const parse = createPacketParser((pkt) => {
      if (!client.connected && pkt.cmd !== 'connect') { socket.destroy(); return; }

      if (pkt.cmd === 'connect') {
        client.id = pkt.clientId || client.id;
        client.user = pkt.username || null;
        if (users && !checkLogin(users, pkt.username, pkt.password)) {
          stats.authFailed += 1;
          noteFailure(client.ip);
          reject(4, 'sai ten hoac mat khau');
          return;
        }
        if (acl && pkt.will && !canPublish(acl, client.user, pkt.will.topic)) {
          stats.pubDenied += 1;
          reject(5, `Last Will vao chu de khong duoc phep: ${pkt.will.topic}`);
          return;
        }
        failures.delete(client.ip);
        for (const old of [...clients]) {
          if (old.id === client.id && old !== client) {
            old.cleanDisconnect = true;
            old.socket.destroy();
          }
        }
        client.will = pkt.will || null;
        client.connected = true;
        clients.add(client);
        stats.connected += 1;
        socket.write(encodeConnack(0));
        log(`Client connected: ${client.id}${client.user ? ` (${client.user})` : ''}${secure ? ' [TLS]' : ''}`);
      } else if (pkt.cmd === 'subscribe') {
        const granted = [];
        const accepted = [];
        for (const s of pkt.subscriptions) {
          if (!canSubscribe(acl, client.user, s.topic)) {
            stats.subDenied += 1;
            audit('SUBSCRIBE_DENIED', client, s.topic);
            granted.push(0x80);
            continue;
          }
          const q = Math.min(1, s.qos);
          const existing = client.subs.find((x) => x.topic === s.topic);
          if (existing) existing.qos = q;
          else client.subs.push({ topic: s.topic, qos: q });
          granted.push(q);
          accepted.push(s);
        }
        socket.write(encodeSuback(pkt.messageId, granted));
        for (const [, ret] of retained) {
          for (const s of accepted) {
            if (topicMatch(s.topic, ret.topic)) {
              deliver(client, { ...ret, qos: Math.min(ret.qos, s.qos), retain: true });
              break;
            }
          }
        }
      } else if (pkt.cmd === 'publish') {
        if (pkt.qos === 1 && pkt.messageId != null) socket.write(encodePuback(pkt.messageId));
        if (!canPublish(acl, client.user, pkt.topic)) {
          // Giống Mosquitto: vẫn trả PUBACK (để thiết bị không gửi lại mãi) nhưng bỏ bản tin và ghi log.
          stats.pubDenied += 1;
          audit('PUBLISH_DENIED', client, pkt.topic);
          return;
        }
        broadcastPublish(client, pkt);
      } else if (pkt.cmd === 'pingreq') {
        socket.write(encodePingresp());
      } else if (pkt.cmd === 'disconnect') {
        client.cleanDisconnect = true;
        client.will = null;
        socket.end();
      }
    }, () => socket.destroy());

    socket.on('data', parse);
    socket.on('error', () => {});
    socket.on('close', () => {
      const was = clients.delete(client);
      if (was && !client.cleanDisconnect && client.will) {
        log(`LWT triggered for ${client.id} -> ${client.will.topic}`);
        broadcastPublish(client, {
          topic: client.will.topic,
          payload: client.will.payload,
          qos: client.will.qos,
          retain: client.will.retain,
        });
      }
    });
  }

  const listeners = [];
  const info = { port: null, tlsPort: null };

  const listen = (server, p, h, label) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(p, h, () => {
      server.off('error', reject);
      resolve(server.address().port);
      log(`${label} listening on ${h}:${server.address().port}`);
    });
  });

  return (async () => {
    if (plain && port != null && port >= 0) {
      const s = net.createServer((sock) => onSocket(sock, false));
      info.port = await listen(s, port, plainHost ?? host, 'MQTT (TCP, khong ma hoa)');
      listeners.push(s);
    }
    if (tlsPort != null && tlsOptions) {
      const s = tls.createServer({ ...tlsOptions, minVersion: 'TLSv1.2' }, (sock) => onSocket(sock, true));
      s.on('tlsClientError', (err, sock) => {
        stats.tlsErrors += 1;
        audit('TLS_ERROR', { ip: sock?.remoteAddress, user: null, id: '-' }, err.code || err.message);
      });
      info.tlsPort = await listen(s, tlsPort, host, 'MQTTS (TLS)');
      listeners.push(s);
    }
    if (!users && !acl) log('CANH BAO: broker chay che do KHONG bao mat (khong xac thuc, khong ACL). Chay `node mqtt_broker/tools/setup-secure.js` de bat TLS + ACL.');
    return {
      server: listeners[0],
      servers: listeners,
      port: info.port,
      tlsPort: info.tlsPort,
      stats,
      close: () => new Promise((res) => {
        for (const c of clients) c.socket.destroy();
        let left = listeners.length;
        if (!left) res();
        for (const s of listeners) s.close(() => { if (--left === 0) res(); });
      }),
    };
  })();
}

// Chạy theo thư mục mqtt_broker: có đủ chứng chỉ + passwd + acl thì bật TLS + xác thực + ACL.
// Cổng TCP không mã hóa chỉ mở khi đặt MQTT_PLAIN=1, và khi đó chỉ nghe ở 127.0.0.1.
export function startBrokerFromConfig(overrides = {}) {
  const sec = loadSecurityConfig();
  if (!sec) return startBroker({ ...overrides });
  const plain = process.env.MQTT_PLAIN === '1';
  return startBroker({
    port: Number(process.env.MQTT_PORT ?? 1883),
    host: process.env.MQTT_HOST || '0.0.0.0',
    plain,
    tlsPort: Number(process.env.MQTT_TLS_PORT ?? 8883),
    tlsOptions: sec.tls,
    users: sec.users,
    acl: sec.acl,
    logFile: process.env.MQTT_LOG_FILE || null,
    ...overrides,
    ...(plain ? { plainHost: '127.0.0.1' } : {}),
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  startBrokerFromConfig();
}
