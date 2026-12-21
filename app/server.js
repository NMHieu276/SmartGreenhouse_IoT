// App điều hành nhà kính IoT: MQTT client, lưu SQLite + CSV, luật tự động, RBAC, SSE & Web API.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { connectMqtt } from './mqtt-client.js';
import { openMessageStore } from './mqtt-store.js';
import { openAppDb } from './app-db.js';
import { createAuth, can, actionFor, parseCookies, PERMISSIONS } from './auth.js';
import { RULE, evaluate, commandFor } from './rules.js';
import { ensureDefaultAccounts } from './tools/user.js';
import { createUsbBridge, listSerialPorts } from './usb-bridge.js';
import { createHttpBridge } from './http-bridge.js';
import { startBrokerFromConfig } from '../mqtt_broker/broker.js';
import { resolveMqtt } from './mqtt-config.js';
import { openExporter, buildExport } from './export.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));

// Lời hứa bị từ chối mà không ai bắt (ví dụ gửi lệnh lúc broker vừa rớt) chỉ được ghi log, không làm sập máy chủ đang điều khiển bơm.
process.on('unhandledRejection', (err) => console.error('Loi khong duoc xu ly:', err?.message || err));
const MQTT = resolveMqtt('app');
const MQTT_URL = MQTT.url;
const BASE = (process.env.MQTT_BASE || 'vju/nhakinh').replace(/\/+$/, '');
const TOPIC_KINDS = ['status', 'telemetry', 'event', 'cmd', 'ack'];
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(DIR, 'data'));
const DB_FILE = path.join(DATA_DIR, 'mqtt.sqlite');
const USERS_FILE = process.env.USERS_FILE || path.join(DIR, 'users.json');

if (!process.env.USERS_FILE && !fs.existsSync(USERS_FILE)) {
  ensureDefaultAccounts();
  console.log('Da khoi tao 3 tai khoan mac dinh (xem / van-hanh / quan-tri) trong app/data/accounts-app.local');
}

const messageStore = openMessageStore(DB_FILE);
const appDb = openAppDb(DB_FILE);
process.once('exit', () => {
  try { messageStore.close(); } catch {}
  try { appDb.close(); } catch {}
});
console.log(`SQLite: ${DB_FILE}`);

const PORT = Number(process.env.PORT ?? 3000);
const HTTP_HOST = process.env.HTTP_HOST || '127.0.0.1';
const HTTPS_PORT = Number(process.env.HTTPS_PORT ?? -1);
const TLS_CERT = process.env.TLS_CERT || path.join(DIR, '..', 'mqtt_broker', 'tls', 'server.crt');
const TLS_KEY = process.env.TLS_KEY || path.join(DIR, '..', 'mqtt_broker', 'tls', 'server.key');
const ACK_TIMEOUT_MS = Number(process.env.ACK_TIMEOUT_MS || 5000);
const HIST_MAX = 1440;
const EVT_MAX = 200;

const auth = createAuth({ usersFile: USERS_FILE });

// ===== Trạng thái từng thiết bị =====
const devices = new Map();
function dev(name) {
  if (!devices.has(name)) {
    devices.set(name, { status: 'unknown', via: 'mqtt', tele: null, teleAt: 0, seen: 0, hist: loadHistory(name), events: [] });
  }
  return devices.get(name);
}
const modeOf = (name) => appDb.getSetting(`mode:${name}`, 'manual');

const usbLogs = [];
const usbBridge = createUsbBridge({
  onMessage(m) {
    handleDeviceMessage(m.dev, m.kind, m.data, 'usb');
  },
  onStatus(st) {
    broadcast({ kind: 'usb', data: st });
  },
  onRaw(entry) {
    usbLogs.push(entry);
    if (usbLogs.length > 150) usbLogs.shift();
    broadcast({ kind: 'usb_raw', data: entry });
  },
});

const httpBridge = createHttpBridge({
  onMessage(m) {
    handleDeviceMessage(m.dev, m.kind, m.data, 'http');
  },
  onStatus(st) {
    broadcast({ kind: 'http', data: st });
  },
});

let embeddedBroker = null;
if (!process.env.MQTT_URL && process.env.AUTO_BROKER !== '0') {
  startBrokerFromConfig({ quiet: false })
    .then((b) => { embeddedBroker = b; })
    .catch((e) => console.log('MQTT Broker:', e.code === 'EADDRINUSE' ? 'da co broker khac dang chay' : e.message));
}

process.once('exit', () => {
  try { usbBridge.disconnect(); } catch {}
  try { httpBridge.disconnect(); } catch {}
  try { embeddedBroker?.close(); } catch {}
  try { messageStore.close(); } catch {}
  try { appDb.close(); } catch {}
});

// ===== Ghi CSV =====
const TELE_HEAD = 'time,t,h,code,ledR,ledG,ledArray,fanDuty,auto,th,pump_st,duty,out,rssi\n';
const EVT_HEAD = 'time,level,boot,ms,msg\n';
const today = (ts = Date.now()) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const csvFile = (name, kind, date = today()) => path.join(DATA_DIR, name, `${kind}-${date}.csv`);
const csvCell = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v);

function appendCsv(name, kind, head, cells) {
  const f = csvFile(name, kind);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  if (!fs.existsSync(f)) fs.writeFileSync(f, head);
  fs.appendFileSync(f, cells.map(csvCell).join(',') + '\n');
}

function loadHistory(name) {
  const f = csvFile(name, 'telemetry');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').trim().split('\n').slice(1).slice(-HIST_MAX).map((line) => {
    const [time, t, h] = line.split(',');
    return [Date.parse(time), t === '' ? null : +t, h === '' ? null : +h];
  });
}

// ===== MQTT =====
let brokerOk = false;
if (!MQTT.secure) console.log('CANH BAO: app noi broker KHONG ma hoa (mqtt://). Chay `node mqtt_broker/tools/setup-secure.js` de dung TLS + ACL.');
const client = connectMqtt(MQTT_URL, {
  username: MQTT.username,
  password: MQTT.password,
  clientId: `nhakinh-app-${process.pid}`,
  reconnectPeriod: 3000,
  ...MQTT.tls,
});

client.on('connect', () => {
  brokerOk = true;
  console.log(`MQTT: da ket noi ${MQTT_URL}`);
  client.subscribe(TOPIC_KINDS.map((kind) => `${BASE}/+/${kind}`), { qos: 1 });
  broadcast({ kind: 'broker', ok: true });
});
client.on('close', () => {
  if (brokerOk) console.log('MQTT: mat ket noi broker, dang thu lai...');
  brokerOk = false;
  broadcast({ kind: 'broker', ok: false });
});
client.on('error', (e) => console.log('MQTT loi:', e.message));

function handleDeviceMessage(name, kind, rawOrObj, via = 'mqtt', packet = {}) {
  if (!validDev(name) || !TOPIC_KINDS.includes(kind)) return;
  const ts = Date.now();
  const topic = `${BASE}/${name}/${kind}`;
  const rawBuf = Buffer.isBuffer(rawOrObj)
    ? rawOrObj
    : Buffer.from(typeof rawOrObj === 'string' ? rawOrObj : JSON.stringify(rawOrObj), 'utf8');
  try {
    messageStore.append(topic, rawBuf, packet, ts);
  } catch (err) {
    console.error(`SQLite: khong luu duoc ban tin ${topic}: ${err.message}`);
  }
  if (kind === 'cmd') return;
  const d = dev(name);
  d.seen = ts;
  d.via = via;

  let data = rawOrObj;
  if (kind === 'status') {
    data = Buffer.isBuffer(rawOrObj) ? rawOrObj.toString('utf8') : String(rawOrObj);
    d.status = data;
    console.log(`[${name}:${via}] ${data}`);
  } else if (Buffer.isBuffer(rawOrObj) || typeof rawOrObj === 'string') {
    const text = Buffer.isBuffer(rawOrObj) ? rawOrObj.toString('utf8') : rawOrObj;
    try { data = JSON.parse(text); } catch { console.log(`[${name}] ${kind} khong phai JSON: ${text}`); return; }
  }
  if (kind !== 'status' && (data === null || typeof data !== 'object' || Array.isArray(data))) {
    console.log(`[${name}] ${kind} phai la JSON object, bo qua`);
    return;
  }

  if (kind === 'ack') return onAck(name, data, ts);
  if (kind === 'telemetry') {
    if (data.replay) {
      broadcast({ kind: 'replay', dev: name, ts, data });
      return;
    }
    d.tele = data;
    d.teleAt = ts;
    d.hist.push([ts, data.t, data.h]);
    if (d.hist.length > HIST_MAX) d.hist.shift();
    const p = data.pump || {};
    appendCsv(name, 'telemetry', TELE_HEAD, [
      new Date(ts).toISOString(), data.t, data.h, data.code,
      data.ledR, data.ledG, data.ledArray, data.fanDuty ?? 0, data.auto, data.th, p.st, p.duty, p.out, data.rssi,
    ]);
  } else if (kind === 'event') {
    data.ts = ts;
    d.events.push(data);
    if (d.events.length > EVT_MAX) d.events.shift();
    appendCsv(name, 'events', EVT_HEAD, [new Date(ts).toISOString(), data.lv, data.boot, data.ms, data.msg]);
    console.log(`[${name}:${via}] ${data.lv} ${data.msg}`);
  }
  broadcast({ kind, dev: name, via, ts, data });
  if (kind === 'telemetry') runRule(name, d, ts);
}

client.on('message', (topic, buf, packet) => {
  if (!topic.startsWith(`${BASE}/`)) return;
  const [name, kind, extra] = topic.slice(BASE.length + 1).split('/');
  if (!name || name === '.' || name === '..' || extra !== undefined || !TOPIC_KINDS.includes(kind)) return;
  try {
    handleDeviceMessage(name, kind, buf, 'mqtt', packet);
  } catch (err) {
    console.error(`Loi xu ly ban tin ${topic}: ${err.message}`);
  }
});

// ===== Vòng lệnh có xác nhận (cmd_id + ack) =====
const ackTimers = new Map();
let cmdSeq = 0;
const newCmdId = (name) => `${name}-${Date.now().toString(36)}-${(++cmdSeq).toString(36)}`;
const canReachDevice = (name) => usbBridge.isDeviceConnected(name) || httpBridge.isDeviceConnected(name) || brokerOk;

function scheduleAckTimeout(row) {
  appDb.markSent(row.cmd_id, Date.now());
  clearTimeout(ackTimers.get(row.cmd_id));
  ackTimers.set(row.cmd_id, setTimeout(() => {
    ackTimers.delete(row.cmd_id);
    const c = appDb.getCommand(row.cmd_id);
    if (c?.status !== 'pending') return;
    appDb.setCommandStatus({
      cmd_id: row.cmd_id,
      status: 'timeout',
      reason: `khong nhan ack sau ${ACK_TIMEOUT_MS / 1000} s`,
    });
    console.log(`[${row.dev}] ${row.cmd_id} QUA HAN: chua xac nhan`);
    broadcast({ kind: 'cmd', dev: row.dev, data: appDb.getCommand(row.cmd_id) });
  }, ACK_TIMEOUT_MS));
}

// Gửi không được (broker rớt, cổng USB đóng...) thì không có ack nào đến để đóng lệnh: đánh dấu quá hạn ngay để giao diện cho gửi lại.
async function publishOrFail(row) {
  try {
    await publishCmd(row);
  } catch (err) {
    appDb.setCommandStatus({ cmd_id: row.cmd_id, status: 'timeout', reason: `khong gui duoc: ${err.message}` });
    broadcast({ kind: 'cmd', dev: row.dev, data: appDb.getCommand(row.cmd_id) });
    throw err;
  }
}

function publishCmd(row) {
  if (usbBridge.isDeviceConnected(row.dev)) {
    const sent = usbBridge.send(row.payload);
    if (!sent) return Promise.reject(new Error('cong USB chua san sang'));
    scheduleAckTimeout(row);
    return Promise.resolve();
  }
  if (httpBridge.isDeviceConnected(row.dev)) {
    scheduleAckTimeout(row);
    return httpBridge.sendCommand(row.payload);
  }
  return new Promise((resolve, reject) => {
    client.publish(`${BASE}/${row.dev}/cmd`, row.payload, { qos: 1 }, (err) => {
      if (err) return reject(err);
      scheduleAckTimeout(row);
      resolve();
    });
  });
}

async function issueCommand(name, cmd, who, src = 'manual') {
  const cmd_id = newCmdId(name);
  const payload = JSON.stringify({ ...cmd, cmd_id, src });
  const row = { cmd_id, dev: name, user: who.user, role: who.role, src, payload, created_at: Date.now() };
  appDb.insertCommand(row);
  broadcast({ kind: 'cmd', dev: name, data: appDb.getCommand(cmd_id) });
  await publishOrFail(row);
  console.log(`[${name}] <- ${payload} (${who.user})`);
  return appDb.getCommand(cmd_id);
}

async function resendCommand(id) {
  const row = appDb.getCommand(id);
  if (!row) return null;
  appDb.setCommandStatus({ cmd_id: id, status: 'pending', reason: `gui lai lan ${row.sends + 1}` });
  await publishOrFail(row);
  broadcast({ kind: 'cmd', dev: row.dev, data: appDb.getCommand(id) });
  return appDb.getCommand(id);
}

function onAck(name, ack, ts) {
  const id = typeof ack?.cmd_id === 'string' ? ack.cmd_id : '';
  const row = id && appDb.getCommand(id);
  if (!row || row.dev !== name) {
    console.log(`[${name}] ack khong khop lenh nao: ${JSON.stringify(ack)}`);
    appDb.audit({ user: name, role: 'device', action: 'ack', dev: name, cmd_id: id || null, detail: JSON.stringify(ack), result: 'unknown_cmd' });
    return;
  }
  const status = ['applied', 'rejected', 'duplicate'].includes(ack.status) ? ack.status : 'rejected';
  const late = row.status === 'timeout';
  const reason = [ack.reason, ack.status === 'duplicate' && 'lenh trung, khong thuc hien lai', late && 'ack den muon (sau khi da bao qua han)']
    .filter(Boolean).join('; ') || null;
  clearTimeout(ackTimers.get(id));
  ackTimers.delete(id);
  appDb.setCommandStatus({
    cmd_id: id,
    status,
    reason,
    ack_at: new Date(ts).toISOString(),
    ack_payload: JSON.stringify(ack),
    latency_ms: row.sent_at ? ts - Date.parse(row.sent_at) : null,
  });
  console.log(`[${name}] ack ${id} ${status}${reason ? ' (' + reason + ')' : ''}`);
  broadcast({ kind: 'cmd', dev: name, data: appDb.getCommand(id) });
}

// ===== Luật tự động =====
const ruleCtx = new Map();
function runRule(name, d, now) {
  const mode = modeOf(name);
  if (mode !== 'auto') return;
  const ctx = ruleCtx.get(name) || {};
  ruleCtx.set(name, ctx);
  const r = evaluate(d.tele, d.teleAt, { mode, now, ...ctx });
  const cmd = commandFor(r.decision);
  const log = {
    dev: name, rule: RULE.name, mode, t: d.tele?.t ?? null, data_age_ms: now - d.teleAt,
    fan: d.tele?.ledG ?? null, decision: r.decision, reason: r.reason, test: d.tele?.src === 'test' ? 1 : 0,
  };
  if (!cmd || !canReachDevice(name)) {
    appDb.ruleLog({ ...log, reason: cmd ? `${r.reason}; mat ket noi (USB/MQTT), khong gui` : r.reason });
    return;
  }
  ctx.lastCmdAt = now;
  if (cmd.ledG) ctx.lastOnAt = now;
  issueCommand(name, cmd, { user: 'rule', role: 'service' }, 'auto')
    .then((c) => {
      appDb.ruleLog({ ...log, cmd_id: c.cmd_id });
      broadcast({ kind: 'rule', dev: name, data: { ...log, cmd_id: c.cmd_id, at: new Date().toISOString() } });
    })
    .catch((e) => appDb.ruleLog({ ...log, reason: `${r.reason}; loi gui: ${e.message}` }));
}

setInterval(() => {
  const now = Date.now();
  for (const [name, d] of devices) {
    if (modeOf(name) !== 'auto' || !d.teleAt || now - d.teleAt <= RULE.staleMs) continue;
    const ctx = ruleCtx.get(name) || {};
    ruleCtx.set(name, ctx);
    if (ctx.lastStaleLog && now - ctx.lastStaleLog < 30000) continue;
    ctx.lastStaleLog = now;
    const r = evaluate(d.tele, d.teleAt, { mode: 'auto', now, ...ctx });
    appDb.ruleLog({
      dev: name, rule: RULE.name, mode: 'auto', t: d.tele?.t ?? null, data_age_ms: now - d.teleAt,
      fan: d.tele?.ledG ?? null, decision: r.decision, reason: `${r.reason}; node tu tat khi het lease`,
    });
  }
}, 5000).unref();

// ===== Web: giao diện + SSE + API =====
const sseClients = new Set();
function broadcast(msg) {
  const line = `data: ${JSON.stringify(msg)}\n\n`;
  for (const res of sseClients) res.write(line);
}

function snapshot() {
  const out = {};
  for (const [name, d] of devices) out[name] = { ...d, mode: modeOf(name) };
  return {
    broker: brokerOk,
    usb: usbBridge.getState(),
    http: httpBridge.getState(),
    usbLogs: usbLogs.slice(-40),
    url: MQTT_URL,
    base: BASE,
    devices: out,
    rule: RULE,
  };
}

function readBody(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 4096) req.destroy(); });
    req.on('end', () => resolve(s));
    req.on('close', () => resolve(s));
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.crt': 'application/x-x509-ca-cert',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

const json = (res, code, obj, headers = {}) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
};
const ipOf = (req) => req.socket.remoteAddress;
const validDev = (n) => typeof n === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(n);

function guard(req, res, action, detail = {}) {
  const s = auth.session(parseCookies(req.headers.cookie).sid);
  if (s && can(s.role, action)) return s;
  appDb.audit({
    user: s?.user || null, role: s?.role || null, ip: ipOf(req), action,
    result: s ? 'forbidden' : 'unauthenticated', dev: detail.dev || null,
    detail: JSON.stringify({ path: req.url, ...detail }),
  });
  json(res, s ? 403 : 401, { ok: false, err: s ? `vai ${s.role} khong duoc phep: ${action}` : 'chua dang nhap' });
  return null;
}

async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);
  const secure = !!req.socket.encrypted;

  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(path.join(DIR, 'public', 'index.html')).pipe(res);
  }

  // App di động (trang /m/ trong APK) nằm ở /m/ - dùng chung API, phiên đăng nhập và quyền với trang điều hành.
  if (url.pathname === '/m') { res.writeHead(302, { Location: '/m/' }); return res.end(); }
  if (url.pathname === '/m/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(path.join(DIR, 'public', 'm', 'index.html')).pipe(res);
  }

  // CA công khai của nhóm (không chứa khóa bí mật): điện thoại tải về để tin chứng chỉ HTTPS, xem docs/android.md.
  if (url.pathname === '/ca.crt') {
    const ca = path.join(DIR, '..', 'mqtt_broker', 'tls', 'ca.crt');
    if (!fs.existsSync(ca)) return json(res, 404, { ok: false });
    res.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert', 'Content-Disposition': 'attachment; filename="nha-kinh-ca.crt"' });
    return fs.createReadStream(ca).pipe(res);
  }

  if (url.pathname === '/api/login' && req.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { ok: false, err: 'body khong phai JSON' }); }
    const r = auth.login(String(body.user || ''), String(body.pass || ''), ipOf(req));
    appDb.audit({
      user: String(body.user || '').slice(0, 40), role: r.role || null, ip: ipOf(req),
      action: 'login', result: r.error ? (r.locked ? 'locked' : 'denied') : 'ok',
    });
    if (r.error) return json(res, r.locked ? 429 : 401, { ok: false, err: r.error });
    return json(res, 200, { ok: true, user: r.user, role: r.role }, {
      'Set-Cookie': `sid=${r.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${secure ? '; Secure' : ''}`,
    });
  }
  if (url.pathname === '/api/logout' && req.method === 'POST') {
    auth.logout(parseCookies(req.headers.cookie).sid);
    return json(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
  }
  if (url.pathname === '/api/accounts') {
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ipOf(req));
    const show = local && (process.env.SHOW_TEST_PASSWORDS ?? '1') === '1';
    let plain = {};
    if (show) {
      try {
        plain = Object.fromEntries(
          fs.readFileSync(path.join(DATA_DIR, 'accounts-app.local'), 'utf8').trim().split('\n')
            .map((l) => l.split(' ')).map(([u, , p]) => [u, p])
        );
      } catch { plain = {}; }
    }
    // Qua mạng không liệt kê tên tài khoản (tài khoản do quản trị tạo không được lộ ra trang đăng nhập).
    const accounts = !show ? [] : Object.entries(auth.users()).map(([user, u]) => ({
      user, role: u.role, can: Object.keys(PERMISSIONS).filter((a) => can(u.role, a)),
      ...(plain[user] ? { pass: plain[user] } : {}),
    }));
    return json(res, 200, { ok: true, accounts, permissions: PERMISSIONS, passwordsShown: show });
  }
  if (url.pathname === '/api/me') {
    const s = auth.session(parseCookies(req.headers.cookie).sid);
    if (!s) return json(res, 401, { ok: false });
    return json(res, 200, {
      ok: true, user: s.user, role: s.role,
      can: Object.fromEntries(['view', 'control', 'configure', 'audit', 'users'].map((a) => [a, can(s.role, a)])),
    });
  }

  // Quản lý tài khoản: chỉ vai admin (quyền "users"). Không có đăng ký công khai.
  if (parts[0] === 'api' && parts[1] === 'users' && parts.length <= 3) {
    const s = guard(req, res, 'users');
    if (!s) return;
    let name = null;
    try { name = parts[2] ? decodeURIComponent(parts[2]) : null; } catch { return json(res, 400, { ok: false, err: 'ten khong hop le' }); }
    const note = (action, target, result, detail) => appDb.audit({
      user: s.user, role: s.role, ip: ipOf(req), action, result, detail: JSON.stringify({ target, ...detail }),
    });
    const reply = (action, target, r, okStatus, detail) => {
      note(action, target, r.error ? r.code : 'ok', detail);
      if (r.error) return json(res, { invalid: 400, not_found: 404 }[r.code] || 409, { ok: false, err: r.error, code: r.code });
      return json(res, okStatus, { ok: true, user: r.user, role: r.role });
    };
    if (!name && req.method === 'GET') return json(res, 200, { ok: true, users: auth.listUsers(), me: s.user });
    let body = {};
    if (req.method !== 'DELETE') {
      try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { ok: false, err: 'body khong phai JSON' }); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { ok: false, err: 'body phai la doi tuong JSON' });
    }
    // Mật khẩu không bao giờ được ghi vào nhật ký truy vết, chỉ ghi vai.
    if (!name && req.method === 'POST') {
      return reply('user_create', String(body.name), auth.createUser(String(body.name || ''), body.role, body.pass, s.user), 201, { role: body.role });
    }
    if (name && req.method === 'POST') {
      return reply('user_update', name, auth.updateUser(name, { role: body.role, pass: body.pass }, s.user), 200, { role: body.role, passChanged: body.pass !== undefined });
    }
    if (name && req.method === 'DELETE') return reply('user_delete', name, auth.deleteUser(name, s.user), 200, {});
    return json(res, 405, { ok: false, err: 'phuong thuc khong ho tro' });
  }

  if (url.pathname === '/stream') {
    if (!guard(req, res, 'view')) return;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify({ kind: 'snapshot', ...snapshot() })}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    res.on('error', () => sseClients.delete(res));
    return;
  }
  if (url.pathname === '/api/devices') {
    if (!guard(req, res, 'view')) return;
    return json(res, 200, snapshot());
  }

  if (url.pathname === '/api/usb/ports') {
    if (!guard(req, res, 'view')) return;
    return json(res, 200, { ok: true, ports: await listSerialPorts(), usb: usbBridge.getState() });
  }
  if (url.pathname === '/api/usb/connect' && req.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { ok: false, err: 'JSON khong hop le' }); }
    const s = guard(req, res, 'control', { usb: body });
    if (!s) return;
    try {
      const port = String(body.port || '').trim();
      const baud = Number(body.baud || 115200);
      const devName = validDev(body.dev) ? body.dev : 'esp32-01';
      const st = usbBridge.connect({ port, baud, dev: devName });
      appDb.audit({ user: s.user, role: s.role, ip: ipOf(req), action: 'usb_connect', dev: devName, detail: `${port}@${baud}`, result: 'ok' });
      return json(res, 200, { ok: true, usb: st });
    } catch (e) {
      return json(res, 400, { ok: false, err: e.message });
    }
  }
  if (url.pathname === '/api/usb/disconnect' && req.method === 'POST') {
    const s = guard(req, res, 'control', { usb: 'disconnect' });
    if (!s) return;
    usbBridge.disconnect();
    appDb.audit({ user: s.user, role: s.role, ip: ipOf(req), action: 'usb_disconnect', result: 'ok' });
    return json(res, 200, { ok: true, usb: usbBridge.getState() });
  }
  if (url.pathname === '/api/usb/raw' && req.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { ok: false, err: 'JSON khong hop le' }); }
    const s = guard(req, res, 'configure', { usbRaw: body });
    if (!s) return;
    if (!usbBridge.send(String(body.line || ''))) return json(res, 409, { ok: false, err: 'Chua ket noi cong USB' });
    return json(res, 200, { ok: true });
  }

  if (url.pathname === '/api/http/connect' && req.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { ok: false, err: 'JSON khong hop le' }); }
    const s = guard(req, res, 'control', { http: body });
    if (!s) return;
    try {
      const devName = validDev(body.dev) ? body.dev : 'esp32-http';
      const st = httpBridge.connect({ url: body.url, dev: devName });
      appDb.audit({ user: s.user, role: s.role, ip: ipOf(req), action: 'http_connect', dev: devName, detail: st.url, result: 'ok' });
      return json(res, 200, { ok: true, http: st });
    } catch (e) {
      return json(res, 400, { ok: false, err: e.message });
    }
  }
  if (url.pathname === '/api/http/disconnect' && req.method === 'POST') {
    const s = guard(req, res, 'control', { http: 'disconnect' });
    if (!s) return;
    httpBridge.disconnect();
    appDb.audit({ user: s.user, role: s.role, ip: ipOf(req), action: 'http_disconnect', result: 'ok' });
    return json(res, 200, { ok: true, http: httpBridge.getState() });
  }

  if (parts[0] === 'api' && parts[1] === 'cmd' && parts[2] && req.method === 'POST') {
    const name = parts[2];
    let cmd;
    try { cmd = JSON.parse(await readBody(req)); } catch { return json(res, 400, { ok: false, err: 'body khong phai JSON' }); }
    if (!validDev(name) || !cmd || typeof cmd !== 'object' || Array.isArray(cmd)) {
      return json(res, 400, { ok: false, err: 'lenh phai la JSON object' });
    }
    if (typeof cmd.resend === 'string') {
      const old = appDb.getCommand(cmd.resend);
      if (!old || old.dev !== name) return json(res, 404, { ok: false, err: 'khong co lenh nay' });
      const s = guard(req, res, actionFor(JSON.parse(old.payload, (k, v) => (['cmd_id', 'src', 'lease'].includes(k) ? undefined : v))), { dev: name, resend: old.cmd_id });
      if (!s) return;
      if (!canReachDevice(name)) return json(res, 503, { ok: false, err: 'chua ket noi USB hoac MQTT broker' });
      appDb.audit({ user: s.user, role: s.role, ip: ipOf(req), action: 'resend', dev: name, cmd_id: old.cmd_id, detail: old.payload, result: 'sent' });
      return json(res, 202, { ok: true, cmd: await resendCommand(old.cmd_id) });
    }
    delete cmd.cmd_id; delete cmd.src; delete cmd.lease;
    if (!Object.keys(cmd).length) return json(res, 400, { ok: false, err: 'lenh rong' });
    const action = actionFor(cmd);
    const s = guard(req, res, action, { dev: name, cmd });
    if (!s) return;
    for (const [key, lim] of [['calT', 10], ['calH', 30]]) {
      if (key in cmd && !(typeof cmd[key] === 'number' && Number.isFinite(cmd[key]) && Math.abs(cmd[key]) <= lim)) {
        return json(res, 400, { ok: false, err: `${key} phai la so tu -${lim} den ${lim}` });
      }
    }
    if (('ledG' in cmd || 'fanDuty' in cmd) && modeOf(name) === 'auto') {
      appDb.audit({ user: s.user, role: s.role, ip: ipOf(req), action, dev: name, detail: JSON.stringify(cmd), result: 'conflict_auto_mode' });
      return json(res, 409, { ok: false, err: 'Quat / LED xanh dang do luat tu dong quan ly. Chuyen sang thu cong truoc.' });
    }
    if (!canReachDevice(name)) return json(res, 503, { ok: false, err: 'chua ket noi USB hoac MQTT broker' });
    try {
      const row = await issueCommand(name, cmd, s);
      appDb.audit({ user: s.user, role: s.role, ip: ipOf(req), action, dev: name, cmd_id: row.cmd_id, detail: JSON.stringify(cmd), result: 'sent' });
      return json(res, 202, { ok: true, cmd: row });
    } catch (e) {
      return json(res, 500, { ok: false, err: e.message });
    }
  }

  if (parts[0] === 'api' && parts[1] === 'commands' && parts[2]) {
    if (!guard(req, res, 'view')) return;
    return json(res, 200, { ok: true, commands: appDb.listCommands(parts[2], 30) });
  }

  if (parts[0] === 'api' && parts[1] === 'mode' && parts[2] && req.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { ok: false }); }
    if (!validDev(parts[2]) || !['auto', 'manual'].includes(body.mode)) {
      return json(res, 400, { ok: false, err: 'mode phai la auto hoac manual' });
    }
    const s = guard(req, res, 'control', { dev: parts[2], mode: body.mode });
    if (!s) return;
    const prev = modeOf(parts[2]);
    appDb.setSetting(`mode:${parts[2]}`, body.mode);
    ruleCtx.delete(parts[2]);
    appDb.audit({ user: s.user, role: s.role, ip: ipOf(req), action: 'mode', dev: parts[2], detail: `${prev} -> ${body.mode}`, result: 'ok' });
    appDb.ruleLog({ dev: parts[2], rule: RULE.name, mode: body.mode, decision: 'mode', reason: `${s.user} chuyen ${prev} -> ${body.mode}; khong phat lai lenh cu` });
    broadcast({ kind: 'mode', dev: parts[2], data: { mode: body.mode, by: s.user } });
    return json(res, 200, { ok: true, mode: body.mode });
  }

  if (parts[0] === 'api' && parts[1] === 'rules' && parts[2]) {
    if (!guard(req, res, 'view')) return;
    return json(res, 200, { ok: true, rule: RULE, mode: modeOf(parts[2]), log: appDb.listRuleLog(parts[2], 50) });
  }

  if (url.pathname === '/api/audit') {
    if (!guard(req, res, 'audit')) return;
    return json(res, 200, { ok: true, audit: appDb.listAudit(Number(url.searchParams.get('n')) || 100) });
  }

  if (parts[0] === 'api' && parts[1] === 'csv' && parts[2] && ['telemetry', 'events'].includes(parts[3])) {
    if (!guard(req, res, 'view')) return;
    const date = url.searchParams.get('date') || today();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !validDev(parts[2])) return json(res, 400, { ok: false });
    const f = csvFile(parts[2], parts[3], date);
    if (!fs.existsSync(f)) return json(res, 404, { ok: false, err: 'chua co du lieu' });
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${parts[2]}-${path.basename(f)}"`,
    });
    return fs.createReadStream(f).pipe(res);
  }

  // Xuất dữ liệu đo theo khoảng ngày: /api/export/<thiết bị>/<telemetry|events|status|commands|summary>?from=&to=&format=csv|json
  if (parts[0] === 'api' && parts[1] === 'export' && parts[2] && parts[3] && req.method === 'GET') {
    const s = guard(req, res, 'view', { dev: parts[2] });
    if (!s) return;
    const from = url.searchParams.get('from') || today();
    const to = url.searchParams.get('to') || from;
    const format = url.searchParams.get('format') || 'csv';
    let exporter;
    try {
      exporter = openExporter(DB_FILE);
      const out = buildExport(exporter, { dev: parts[2], kind: parts[3], from, to, format });
      appDb.audit({ user: s.user, role: s.role, ip: ipOf(req), action: 'export', dev: parts[2], result: 'ok', detail: JSON.stringify({ kind: parts[3], from, to, format }) });
      res.writeHead(200, { 'Content-Type': out.type, 'Content-Disposition': `attachment; filename="${out.filename}"`, 'Cache-Control': 'no-store' });
      return res.end(out.body);
    } catch (e) {
      if (e instanceof RangeError) return json(res, 400, { ok: false, err: e.message });
      console.error('Xuat du lieu loi:', e.message);
      return json(res, 500, { ok: false, err: 'khong xuat duoc du lieu' });
    } finally {
      try { exporter?.close(); } catch {}
    }
  }

  const base = path.join(DIR, 'public');
  const file = path.join(base, ...parts);
  if (file.startsWith(base + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
    const headers = { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' };
    if (path.basename(file) === 'sw.js') headers['Cache-Control'] = 'no-cache';
    res.writeHead(200, headers);
    return fs.createReadStream(file).pipe(res);
  }

  json(res, 404, { ok: false });
}

if (fs.existsSync(DATA_DIR)) {
  for (const entry of fs.readdirSync(DATA_DIR, { withFileTypes: true })) {
    if (entry.isDirectory() && !entry.name.startsWith('.') && validDev(entry.name)) dev(entry.name);
  }
}

// Một lỗi bất ngờ trong một yêu cầu chỉ được làm hỏng yêu cầu đó, không làm sập cả máy chủ.
const safeHandler = (req, res) => {
  handler(req, res).catch((err) => {
    console.error(`Loi xu ly ${req.method} ${req.url}: ${err.message}`);
    try {
      if (!res.headersSent) json(res, 500, { ok: false, err: 'loi may chu' });
      else res.end();
    } catch {}
  });
};

const server = http.createServer(safeHandler);
server.listen(PORT, HTTP_HOST, async () => {
  console.log(`Giao dien: http://localhost:${server.address().port}`);
  if (process.env.USB_PORT) {
    const ports = await listSerialPorts();
    const target = process.env.USB_PORT === 'auto' ? ports[0] : process.env.USB_PORT;
    if (target) {
      console.log(`USB: tu dong ket noi ${target}`);
      usbBridge.connect({ port: target, baud: Number(process.env.USB_BAUD || 115200), dev: process.env.USB_DEVICE || 'esp32-01' });
    }
  }
});

if (HTTPS_PORT >= 0 && fs.existsSync(TLS_CERT) && fs.existsSync(TLS_KEY)) {
  const secureServer = https.createServer({ cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) }, safeHandler);
  secureServer.listen(HTTPS_PORT, '0.0.0.0', () => {
    // In mọi địa chỉ IP có trong chứng chỉ (trừ vòng lặp) để biết mở bằng địa chỉ nào trên điện thoại.
    const san = new crypto.X509Certificate(fs.readFileSync(TLS_CERT)).subjectAltName || '';
    const ips = [...san.matchAll(/IP Address:([\d.]+)/g)].map((m) => m[1]).filter((ip) => !ip.startsWith('127.'));
    const port = secureServer.address().port;
    console.log(`Giao dien qua mang (HTTPS): ${ips.map((ip) => `https://${ip}:${port}/m/`).join('  ') || `cổng ${port}`}`);
  });
}
