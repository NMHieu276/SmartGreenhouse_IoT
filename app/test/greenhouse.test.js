// Kiểm thử toàn diện cho SmartGreenhouse_IoT:
// - Luật tự động 30/28°C & điều kiện an toàn
// - Phân quyền RBAC & khóa tạm đăng nhập
// - Broker MQTT tích hợp + App Server + Command ACK / Dedup / Timeout + SQLite + CSV
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { startBroker } from '../../mqtt_broker/broker.js';
import { connectMqtt } from '../mqtt-client.js';
import { evaluate, commandFor, RULE } from '../rules.js';
import { can, actionFor, hashPassword, verifyPassword, createAuth } from '../auth.js';
import { parseSerialLine, listSerialPorts } from '../usb-bridge.js';
import { normalizeHttpBase, normalizeEspState } from '../http-bridge.js';
import { connectionState } from '../public/ui-state.js';

const APP = fileURLToPath(new URL('..', import.meta.url));
const fresh = (t, extra = {}) => ({ t, h: 65, code: 0, valid: true, ledG: 0, auto: 0, lock: 0, pump: { st: 'DUNG' }, fan: { by: 'manual' }, ...extra });
const ctx = (extra = {}) => ({ mode: 'auto', now: 100000, ...extra });

test('Luật tự động 30/28°C: bật quạt + LED xanh, giữ trễ, tắt và gia hạn lease', () => {
  let on = 0;
  const seq = [];
  for (const t of [27, 30, 29, 28]) {
    const r = evaluate(fresh(t, { ledG: on }), 99000, ctx());
    if (r.decision === 'on') on = 1;
    if (r.decision === 'off') on = 0;
    seq.push([t, r.decision, on]);
  }
  assert.deepEqual(seq, [[27, 'hold', 0], [30, 'on', 1], [29, 'hold', 1], [28, 'off', 0]]);
  assert.deepEqual(commandFor('on'), { ledG: 1, fanDuty: RULE.fanDutyOn, src: 'auto', lease: RULE.leaseS });
  assert.deepEqual(commandFor('off'), { ledG: 0, fanDuty: 0, src: 'auto' });

  const renew = evaluate(fresh(31, { ledG: 1, fan: { by: 'auto' } }), 99000, ctx({ lastOnAt: 60000 }));
  assert.equal(renew.decision, 'renew');
});

test('Luật tự động bỏ qua khi khóa an toàn, lỗi cảm biến, dữ liệu cũ, chế độ thủ công', () => {
  assert.equal(evaluate(fresh(34, { lock: 1 }), 99000, ctx()).decision, 'skip');
  assert.equal(evaluate(fresh(null, { code: 2, valid: false }), 99000, ctx()).decision, 'skip');
  assert.equal(evaluate(fresh(34), 100000 - RULE.staleMs - 1, ctx()).decision, 'skip');
  assert.equal(evaluate(fresh(34), 99000, ctx({ mode: 'manual' })).decision, 'skip');
});

test('RBAC: phân quyền viewer/operator/admin và khóa sau 5 lần sai mật khẩu', () => {
  assert.ok(can('viewer', 'view') && !can('viewer', 'control'));
  assert.ok(can('operator', 'control') && !can('operator', 'configure'));
  assert.ok(can('admin', 'configure') && can('admin', 'audit'));
  assert.equal(actionFor({ ledR: 1, ledArray: 2, fanDuty: 80 }), 'control');
  assert.equal(actionFor({ lock: 1 }), 'control');
  assert.equal(actionFor({ lock: 0 }), 'configure');
  assert.equal(actionFor({ cmd: 'start' }), 'control');
  assert.equal(actionFor({ duty: 40 }), 'control', 'operator chỉnh được công suất bơm');
  assert.equal(actionFor({ duty: 40, lim: 20, cd: 5 }), 'configure', 'giới hạn thời gian vẫn chỉ quản trị');
  assert.equal(actionFor({ cmd: 'start_hold' }), 'configure', 'chạy liên tục chỉ quản trị');
  assert.equal(actionFor({ th: 31 }), 'configure');
  assert.equal(actionFor({ calT: -0.8, calH: -6 }), 'configure', 'hiệu chỉnh cảm biến chỉ quản trị');

  const h = hashPassword('mk-dung');
  assert.ok(verifyPassword('mk-dung', h) && !verifyPassword('mk-sai', h));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-auth-'));
  const uf = path.join(dir, 'users.json');
  fs.writeFileSync(uf, JSON.stringify({ op: { role: 'operator', hash: h } }));
  let now = 0;
  const auth = createAuth({ usersFile: uf, now: () => now });
  for (let i = 0; i < 5; i++) assert.ok(auth.login('op', 'sai', 'ip').error);
  assert.ok(auth.login('op', 'mk-dung', 'ip').locked);
  now = 65000;
  assert.equal(auth.login('op', 'mk-dung', 'ip').role, 'operator');
  fs.rmSync(dir, { recursive: true, force: true });
});

async function waitFor(fn, label, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout waiting for ' + label);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('Tích hợp: Broker thật + App Server + Thiết bị MQTT -> telemetry, cmd/ack, resend, RBAC, SQLite', { timeout: 25000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-int-'));
  const usersFile = path.join(dir, 'users.json');
  fs.writeFileSync(usersFile, JSON.stringify({
    op: { role: 'operator', hash: hashPassword('p1') },
    xem: { role: 'viewer', hash: hashPassword('p2') },
    adm: { role: 'admin', hash: hashPassword('p3') },
  }));

  const broker = await startBroker({ port: 0, host: '127.0.0.1', quiet: true });
  const mqttUrl = `mqtt://127.0.0.1:${broker.port}`;
  const base = 'nhakinh';

  const child = spawn(process.execPath, ['server.js'], {
    cwd: APP,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, MQTT_URL: mqttUrl, MQTT_BASE: base, DATA_DIR: dir, PORT: '0', HTTPS_PORT: '-1', USERS_FILE: usersFile, ACK_TIMEOUT_MS: '600' },
  });
  let output = '';
  child.stdout.on('data', (b) => { output += b; });
  child.stderr.on('data', (b) => { output += b; });

  const seenCmds = new Set();
  let dropAck = false;
  const devClient = connectMqtt(mqttUrl, {
    clientId: 'test-esp32-01',
    will: { topic: `${base}/esp32-01/status`, payload: 'offline', qos: 1, retain: true },
  });
  devClient.on('error', () => {});

  try {
    const port = Number((await waitFor(() => output.match(/localhost:(\d+)/), 'http port: ' + output))[1]);
    await waitFor(() => output.includes('MQTT: da ket noi'), 'server mqtt');
    await waitFor(() => devClient.connected, 'dev mqtt');

    devClient.subscribe(`${base}/esp32-01/cmd`, { qos: 1 });
    devClient.on('message', (_topic, buf) => {
      const c = JSON.parse(buf.toString());
      if (dropAck) return;
      const status = seenCmds.has(c.cmd_id) ? 'duplicate' : 'applied';
      seenCmds.add(c.cmd_id);
      devClient.publish(`${base}/esp32-01/ack`, JSON.stringify({ cmd_id: c.cmd_id, status, reason: '' }), { qos: 1 });
    });

    devClient.publish(`${base}/esp32-01/status`, 'online', { qos: 1, retain: true });
    devClient.publish(`${base}/esp32-01/telemetry`, JSON.stringify({
      dev: 'esp32-01', boot: 1, seq: 1, t: 29.5, h: 66, code: 0, valid: true,
      ledR: 0, ledG: 0, ledArray: 0, fanDuty: 0, auto: 0, th: 30, lock: 0,
      pump: { st: 'DUNG', duty: 60, out: 0, lim: 15, cd: 10 },
    }));

    const API = `http://127.0.0.1:${port}`;
    const login = async (user, pass) => (await fetch(API + '/api/login', {
      method: 'POST', body: JSON.stringify({ user, pass }),
    })).headers.get('set-cookie')?.split(';')[0];

    const op = await login('op', 'p1');
    const xem = await login('xem', 'p2');
    const post = (cookie, p, body) => fetch(API + p, {
      method: 'POST',
      headers: { Cookie: cookie || '', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const getCmd = async (id) => (await (await fetch(`${API}/api/commands/esp32-01`, { headers: { Cookie: op } })).json()).commands.find((c) => c.cmd_id === id);

    // Chờ telemetry được lưu
    await waitFor(async () => {
      const snap = await (await fetch(`${API}/api/devices`, { headers: { Cookie: xem } })).json();
      return snap.devices['esp32-01']?.tele?.t === 29.5;
    }, 'telemetry snapshot');

    // Gửi lệnh điều khiển đèn -> applied
    const r1 = await post(op, '/api/cmd/esp32-01', { ledArray: 2 });
    assert.equal(r1.status, 202);
    const id1 = (await r1.json()).cmd.cmd_id;
    await waitFor(async () => (await getCmd(id1))?.status === 'applied', 'cmd applied');

    // Gửi lại cùng cmd_id -> duplicate
    await post(op, '/api/cmd/esp32-01', { resend: id1 });
    await waitFor(async () => (await getCmd(id1))?.status === 'duplicate', 'cmd duplicate');

    // Mất ack -> timeout
    dropAck = true;
    const r2 = await post(op, '/api/cmd/esp32-01', { fanDuty: 50 });
    const id2 = (await r2.json()).cmd.cmd_id;
    await waitFor(async () => (await getCmd(id2))?.status === 'timeout', 'cmd timeout');

    // Kiểm tra RBAC: viewer không được gửi lệnh, operator không được đổi ngưỡng th
    assert.equal((await post(xem, '/api/cmd/esp32-01', { ledR: 1 })).status, 403);
    assert.equal((await post(op, '/api/cmd/esp32-01', { th: 28 })).status, 403);
    assert.equal((await post(null, '/api/cmd/esp32-01', { ledR: 1 })).status, 401);

    // Kiểm tra SQLite đã lưu bản tin
    const db = new DatabaseSync(path.join(dir, 'mqtt.sqlite'));
    const count = db.prepare('SELECT COUNT(*) AS n FROM mqtt_messages').get().n;
    assert.ok(count >= 3, 'SQLite must store received MQTT messages');
    db.close();
  } finally {
    devClient.end(true);
    const stopped = child.exitCode === null ? once(child, 'close') : Promise.resolve();
    child.kill('SIGTERM');
    await stopped;
    await broker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('USB Serial parser & connectionState: hỗ trợ JSON mới, log cũ và Uno', async () => {
  const tele = parseSerialLine('@TELE {"dev":"esp32-01","t":29.2,"h":68,"ledR":1,"fanDuty":50}', 'esp32-usb');
  assert.equal(tele.kind, 'telemetry');
  assert.equal(tele.dev, 'esp32-01');
  assert.equal(tele.data.t, 29.2);

  const ack = parseSerialLine('@ACK {"cmd_id":"c-1","status":"applied"}', 'esp32-01');
  assert.equal(ack.kind, 'ack');
  assert.equal(ack.data.status, 'applied');

  const legacy = parseSerialLine('boot#3 +4000ms raw_t=275 raw_h=620 t=27.5C h=62.0% valid=1', 'esp32-01');
  assert.equal(legacy.kind, 'telemetry');
  assert.equal(legacy.data.t, 27.5);
  assert.equal(legacy.data.h, 62);

  const uno = parseSerialLine('T:26.4,H:70', 'uno-01');
  assert.equal(uno.kind, 'telemetry');
  assert.equal(uno.data.t, 26.4);

  const evt = parseSerialLine('[W] boot#2 +1.500s Cam bien phuc hoi', 'esp32-01');
  assert.equal(evt.kind, 'event');
  assert.equal(evt.data.lv, 'W');

  const now = 100000;
  const st = connectionState(
    { broker: false, usb: { connected: true, port: 'COM3', dev: 'esp32-01' } },
    { status: 'online', via: 'usb', tele: { t: 28 }, teleAt: 99000 },
    true,
    now
  );
  assert.equal(st.ready, true);
  assert.match(st.label, /COM3/);

  const ports = await listSerialPorts();
  assert.ok(Array.isArray(ports));
});

test('WiFi HTTP bridge: chuẩn hóa URL, state ESP32 và trạng thái kết nối đa phương thức', () => {
  assert.equal(normalizeHttpBase('192.168.4.1'), 'http://192.168.4.1');
  assert.equal(normalizeHttpBase('http://nhakinh.local/'), 'http://nhakinh.local');

  const tele = normalizeEspState({ t: 30.2, h: 65, ledR: 1, ledG: 0, ledArray: 2, fanDuty: 80, fsm: { st: 'CHAY', duty: 60 }, ip: '192.168.4.1' }, 'esp32-http', 5);
  assert.equal(tele.t, 30.2);
  assert.equal(tele.pump.st, 'CHAY');
  assert.equal(tele.fanDuty, 80);

  const stHttp = connectionState(
    { broker: false, usb: { connected: false }, http: { connected: true, url: 'http://192.168.4.1', dev: 'esp32-http' } },
    { status: 'online', via: 'http', tele, teleAt: 99000 },
    true,
    100000
  );
  assert.equal(stHttp.ready, true);
  assert.match(stHttp.label, /WiFi HTTP/);
});
