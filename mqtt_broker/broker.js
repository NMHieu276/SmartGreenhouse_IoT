// Pure-Node.js MQTT v3.1.1 Broker for SmartGreenhouse_IoT
// Hỗ trợ TCP (:1883), Retained messages, QoS 0/1, Last Will & Testament, Wildcards (+, #), và ACL tùy chọn.
import net from 'node:net';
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

export function startBroker({ port = Number(process.env.MQTT_PORT ?? 1883), host = process.env.MQTT_HOST || '0.0.0.0', users = null, quiet = false } = {}) {
  const clients = new Set();
  const retained = new Map(); // topic -> { topic, payload, qos }
  let nextMsgId = 1;

  function log(...args) {
    if (!quiet) console.log('[BROKER]', ...args);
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

  const server = net.createServer((socket) => {
    const client = {
      socket,
      id: `anon-${Math.random().toString(16).slice(2, 8)}`,
      user: null,
      subs: [],
      will: null,
      cleanDisconnect: false,
    };

    const parse = createPacketParser((pkt) => {
      if (pkt.cmd === 'connect') {
        if (users && (!pkt.username || users[pkt.username] !== pkt.password)) {
          socket.write(encodeConnack(5)); // Not authorized
          socket.end();
          return;
        }
        for (const old of [...clients]) {
          if (old.id === pkt.clientId && old !== client) {
            old.cleanDisconnect = true;
            old.socket.destroy();
          }
        }
        client.id = pkt.clientId || client.id;
        client.user = pkt.username || null;
        client.will = pkt.will || null;
        clients.add(client);
        socket.write(encodeConnack(0));
        log(`Client connected: ${client.id}${client.user ? ` (${client.user})` : ''}`);
      } else if (pkt.cmd === 'subscribe') {
        const granted = [];
        for (const s of pkt.subscriptions) {
          const existing = client.subs.find((x) => x.topic === s.topic);
          if (existing) existing.qos = Math.min(1, s.qos);
          else client.subs.push({ topic: s.topic, qos: Math.min(1, s.qos) });
          granted.push(Math.min(1, s.qos));
        }
        socket.write(encodeSuback(pkt.messageId, granted));
        for (const [, ret] of retained) {
          for (const s of pkt.subscriptions) {
            if (topicMatch(s.topic, ret.topic)) {
              deliver(client, { ...ret, qos: Math.min(ret.qos, s.qos), retain: true });
              break;
            }
          }
        }
      } else if (pkt.cmd === 'publish') {
        if (pkt.qos === 1 && pkt.messageId != null) socket.write(encodePuback(pkt.messageId));
        broadcastPublish(client, pkt);
      } else if (pkt.cmd === 'pingreq') {
        socket.write(encodePingresp());
      } else if (pkt.cmd === 'disconnect') {
        client.cleanDisconnect = true;
        socket.end();
      }
    }, () => socket.destroy());

    socket.on('data', parse);
    socket.on('error', () => {});
    socket.on('close', () => {
      clients.delete(client);
      if (!client.cleanDisconnect && client.will) {
        log(`LWT triggered for ${client.id} -> ${client.will.topic}`);
        broadcastPublish(client, {
          topic: client.will.topic,
          payload: client.will.payload,
          qos: client.will.qos,
          retain: client.will.retain,
        });
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      log(`MQTT Broker listening on mqtt://${host}:${addr.port}`);
      resolve({
        server,
        port: addr.port,
        close: () => new Promise((res) => {
          for (const c of clients) c.socket.destroy();
          server.close(res);
        }),
      });
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  startBroker();
}
