// Kiểm thử bảo mật broker MQTT: TLS, xác thực, ACL theo chủ đề, chặn dò mật khẩu.
// Chứng chỉ được sinh tạm bằng openssl cho riêng bài thử (không dùng khóa thật trong mqtt_broker/tls).
// Không có openssl trong PATH thì các ca cần TLS tự bỏ qua (ghi rõ lý do), ca thuần ACL vẫn chạy.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startBroker } from '../../mqtt_broker/broker.js';
import {
  canPublish, canSubscribe, filterCovers, hashPassword, parseAcl, parsePasswd, formatPasswd, verifyHash, checkLogin,
} from '../../mqtt_broker/security.js';
import { connectMqtt } from '../mqtt-client.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ACL_TEXT = fs.readFileSync(path.join(ROOT, 'mqtt_broker', 'acl'), 'utf8');
const acl = parseAcl(ACL_TEXT);
const B = 'vju/nhakinh';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(20); }
  return fn();
};

test('ACL: bộ lọc đăng ký phải nằm trọn trong quyền được cấp', () => {
  assert.ok(filterCovers('a/+/c', 'a/+/c'));
  assert.ok(filterCovers('a/+/c', 'a/x/c'));
  assert.ok(!filterCovers('a/x/c', 'a/+/c'), 'đăng ký + rộng hơn quyền cụ thể');
  assert.ok(!filterCovers('a/+/c', '#'));
  assert.ok(!filterCovers('a/+/c', 'a/#'));
  assert.ok(filterCovers('a/#', 'a/b/c'));
  assert.ok(!filterCovers('a/+/c', 'a/x/c/d'));
});

test('ACL: quyền theo vai trong tệp mqtt_broker/acl', () => {
  // thiết bị chỉ ghi nhánh của mình, chỉ đọc lệnh của mình
  assert.ok(canPublish(acl, 'esp32-01', `${B}/esp32-01/telemetry`));
  assert.ok(!canPublish(acl, 'esp32-01', `${B}/sim-01/telemetry`), 'không được mạo danh thiết bị khác');
  assert.ok(!canPublish(acl, 'esp32-01', `${B}/esp32-01/cmd`), 'thiết bị không tự gửi lệnh cho mình');
  assert.ok(canSubscribe(acl, 'esp32-01', `${B}/esp32-01/cmd`));
  assert.ok(!canSubscribe(acl, 'esp32-01', `${B}/+/cmd`));
  assert.ok(!canSubscribe(acl, 'esp32-01', '#'));
  // dịch vụ app: đọc dữ liệu, ghi lệnh
  assert.ok(canPublish(acl, 'app', `${B}/esp32-01/cmd`));
  assert.ok(!canPublish(acl, 'app', `${B}/esp32-01/telemetry`), 'app không được làm giả số đo');
  assert.ok(canSubscribe(acl, 'app', `${B}/+/telemetry`));
  // viewer chỉ đọc
  assert.ok(canSubscribe(acl, 'viewer', `${B}/+/telemetry`));
  assert.ok(!canPublish(acl, 'viewer', `${B}/esp32-01/cmd`));
  assert.ok(!canSubscribe(acl, 'viewer', `${B}/+/cmd`));
  // tên lạ hoặc không tên = không có quyền nào
  assert.ok(!canPublish(acl, 'ke-la', `${B}/esp32-01/telemetry`));
  assert.ok(!canSubscribe(acl, null, `${B}/+/telemetry`));
  // không publish vào chủ đề có ký tự đại diện
  assert.ok(!canPublish(acl, 'app', `${B}/+/cmd`));
});

test('Mật khẩu broker: băm scrypt, tệp passwd, so sánh hằng thời gian', () => {
  const h = hashPassword('mk-dung');
  assert.ok(h.startsWith('scrypt$') && !h.includes('mk-dung'));
  assert.ok(verifyHash('mk-dung', h) && !verifyHash('mk-sai', h));
  const users = parsePasswd(formatPasswd({ app: h, viewer: hashPassword('x') }));
  assert.ok(checkLogin(users, 'app', 'mk-dung'));
  assert.ok(!checkLogin(users, 'app', 'mk-sai'));
  assert.ok(!checkLogin(users, 'khong-co', 'mk-dung'));
  assert.ok(!checkLogin(users, 'app', null));
  assert.ok(checkLogin(null, undefined, undefined), 'không cấu hình tài khoản = chế độ cũ');
  assert.throws(() => parsePasswd('dong-hong'));
});

// ---------- tích hợp qua TLS ----------
function openssl() {
  for (const c of [process.env.OPENSSL_BIN, 'openssl', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe'].filter(Boolean)) {
    try { execFileSync(c, ['version'], { stdio: 'ignore' }); return c; } catch { /* thử tiếp */ }
  }
  return null;
}

function makePki(dir, bin) {
  const run = (...args) => execFileSync(bin, args, { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2', '-subj', '/CN=Test CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
  fs.writeFileSync(path.join(dir, 'server.ext'), 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n');
  run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=localhost');
  run('x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.crt', '-days', '2', '-sha256', '-extfile', 'server.ext');
  // CA thứ hai, không liên quan, để thử máy khách tin nhầm CA
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'other.key', '-out', 'other.crt', '-days', '2', '-subj', '/CN=Other CA');
  return {
    ca: fs.readFileSync(path.join(dir, 'ca.crt')),
    otherCa: fs.readFileSync(path.join(dir, 'other.crt')),
    tls: { cert: fs.readFileSync(path.join(dir, 'server.crt')), key: fs.readFileSync(path.join(dir, 'server.key')) },
  };
}

const PASS = { app: 'pw-app', viewer: 'pw-viewer', 'esp32-01': 'pw-esp', 'sim-01': 'pw-sim' };
const USERS = Object.fromEntries(Object.entries(PASS).map(([u, p]) => [u, hashPassword(p)]));

const bin = openssl();
const skipTls = bin ? false : 'không có openssl trong PATH (đặt OPENSSL_BIN) nên không sinh được chứng chỉ thử';
let pki = null;
let tmp = null;
if (bin) {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-tls-'));
  pki = makePki(tmp, bin);
}
test.after(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

async function secureBroker(extra = {}) {
  const logFile = path.join(tmp, `deny-${Math.random().toString(16).slice(2)}.log`);
  const b = await startBroker({ port: null, plain: false, host: '127.0.0.1', tlsPort: 0, tlsOptions: pki.tls, users: USERS, acl, logFile, quiet: true, ...extra });
  b.logFile = logFile;
  return b;
}

function client(b, user, opts = {}) {
  const c = connectMqtt(`mqtts://127.0.0.1:${b.tlsPort}`, {
    username: user, password: PASS[user], clientId: `t-${user}-${Math.random().toString(16).slice(2, 6)}`,
    ca: pki.ca, reconnectPeriod: 0, ...opts,
  });
  c.errors = [];
  c.on('error', (e) => c.errors.push(e.message));
  c.got = [];
  c.on('message', (topic, payload) => c.got.push([topic, payload.toString()]));
  return c;
}

const ready = (c) => until(() => c.connected);

test('TLS: máy khách có CA đúng + tài khoản đúng kết nối được và trao đổi tin nhắn', { skip: skipTls }, async () => {
  const b = await secureBroker();
  const app = client(b, 'app');
  const dev = client(b, 'esp32-01');
  try {
    assert.ok(await ready(app) && await ready(dev), 'kết nối TLS thành công');
    assert.equal(app.stream.encrypted, true, 'đường truyền đã mã hóa');
    assert.match(app.stream.getProtocol(), /TLSv1\.[23]/);
    app.subscribe(`${B}/+/telemetry`, { qos: 1 });
    await sleep(100);
    dev.publish(`${B}/esp32-01/telemetry`, '{"t":25}', { qos: 1 });
    assert.ok(await until(() => app.got.length === 1));
    assert.deepEqual(app.got[0], [`${B}/esp32-01/telemetry`, '{"t":25}']);
    assert.equal(b.stats.pubDenied + b.stats.subDenied + b.stats.authFailed, 0);
  } finally { app.end(true); dev.end(true); await b.close(); }
});

test('TLS: không tin CA lạ, không có CA, và cổng TLS không nói chuyện TCP thường', { skip: skipTls }, async () => {
  const b = await secureBroker();
  const noCa = connectMqtt(`mqtts://127.0.0.1:${b.tlsPort}`, { username: 'app', password: PASS.app, reconnectPeriod: 0 });
  const wrongCa = connectMqtt(`mqtts://127.0.0.1:${b.tlsPort}`, { username: 'app', password: PASS.app, ca: pki.otherCa, reconnectPeriod: 0 });
  const errs = [];
  noCa.on('error', (e) => errs.push(e.code || e.message));
  wrongCa.on('error', (e) => errs.push(e.code || e.message));
  const plain = net.connect(b.tlsPort, '127.0.0.1');
  plain.on('error', () => {});
  plain.write(Buffer.from([0x10, 0x0c, 0, 4, 0x4d, 0x51, 0x54, 0x54, 4, 2, 0, 15, 0, 0])); // MQTT CONNECT không qua TLS
  try {
    assert.ok(await until(() => errs.length === 2), `phải có 2 lỗi chứng chỉ, nhận ${JSON.stringify(errs)}`);
    assert.ok(errs.every((e) => /UNABLE_TO_VERIFY|SELF_SIGNED|CERT|certificate/i.test(e)), JSON.stringify(errs));
    assert.ok(!noCa.connected && !wrongCa.connected);
    assert.ok(await until(() => b.stats.tlsErrors >= 1), 'cổng TLS ghi nhận bắt tay hỏng từ TCP thường');
    assert.equal(b.stats.connected, 0, 'không máy khách nào lọt vào');
  } finally { noCa.end(true); wrongCa.end(true); plain.destroy(); await b.close(); }
});

test('Xác thực: sai mật khẩu, thiếu tài khoản và tài khoản lạ đều bị từ chối', { skip: skipTls }, async () => {
  const b = await secureBroker();
  const bad = client(b, 'app', { password: 'sai-mat-khau' });
  const none = client(b, 'app', { username: undefined, password: undefined });
  const stranger = client(b, 'app', { username: 'ke-la', password: 'x' });
  try {
    assert.ok(await until(() => bad.errors.length && none.errors.length && stranger.errors.length));
    for (const c of [bad, none, stranger]) assert.match(c.errors[0], /CONNACK code 4/);
    assert.ok(!bad.connected && !none.connected && !stranger.connected);
    assert.equal(b.stats.authFailed, 3);
    assert.equal(b.stats.connected, 0);
    const log = fs.readFileSync(b.logFile, 'utf8');
    assert.equal(log.split('\n').filter((l) => l.includes('CONNECT_DENIED')).length, 3);
    assert.ok(!log.includes('sai-mat-khau') && !log.includes(PASS.app), 'nhật ký không chứa mật khẩu');
  } finally { bad.end(true); none.end(true); stranger.end(true); await b.close(); }
});

test('ACL: thiết bị không mạo danh được, viewer không gửi được lệnh, từ chối được ghi nhật ký', { skip: skipTls }, async () => {
  const b = await secureBroker();
  const app = client(b, 'app');
  const sim = client(b, 'sim-01');
  const esp = client(b, 'esp32-01');
  const viewer = client(b, 'viewer');
  try {
    assert.ok((await Promise.all([app, sim, esp, viewer].map(ready))).every(Boolean));
    app.subscribe(`${B}/+/telemetry`, { qos: 1 });
    sim.subscribe(`${B}/sim-01/cmd`, { qos: 1 });
    esp.subscribe(`${B}/esp32-01/cmd`, { qos: 1 });
    viewer.subscribe(`${B}/+/telemetry`, { qos: 1 });
    viewer.subscribe(`${B}/+/cmd`, { qos: 1 });      // vượt quyền
    sim.subscribe(`${B}/esp32-01/cmd`, { qos: 1 });  // đọc lệnh của thiết bị khác
    sim.subscribe('#', { qos: 1 });                  // nghe lén tất cả
    await sleep(150);
    assert.equal(b.stats.subDenied, 3, 'ba lần đăng ký vượt quyền bị từ chối');

    // 1) sim-01 giả danh esp32-01
    sim.publish(`${B}/esp32-01/telemetry`, '{"t":99,"fake":1}', { qos: 1 });
    // 2) sim-01 gửi số đo của chính nó: hợp lệ
    sim.publish(`${B}/sim-01/telemetry`, '{"t":26}', { qos: 1 });
    // 3) viewer gửi lệnh bơm
    viewer.publish(`${B}/esp32-01/cmd`, '{"cmd":"start"}', { qos: 1 });
    // 4) app gửi lệnh: hợp lệ
    app.publish(`${B}/esp32-01/cmd`, '{"cmd":"stop"}', { qos: 1 });
    // 5) app làm giả số đo
    app.publish(`${B}/esp32-01/telemetry`, '{"t":-50}', { qos: 1 });

    assert.ok(await until(() => esp.got.length >= 1));
    await sleep(200);
    assert.deepEqual(esp.got, [[`${B}/esp32-01/cmd`, '{"cmd":"stop"}']], 'thiết bị chỉ nhận lệnh của app');
    assert.deepEqual(app.got, [[`${B}/sim-01/telemetry`, '{"t":26}']], 'app không thấy số đo giả mạo');
    assert.deepEqual(viewer.got, [[`${B}/sim-01/telemetry`, '{"t":26}']]);
    assert.deepEqual(sim.got, [], 'sim-01 không nghe lén được gì');
    assert.equal(b.stats.pubDenied, 3);

    const log = fs.readFileSync(b.logFile, 'utf8').trim().split('\n');
    assert.equal(log.filter((l) => l.includes('PUBLISH_DENIED')).length, 3);
    assert.equal(log.filter((l) => l.includes('SUBSCRIBE_DENIED')).length, 3);
    assert.ok(log.some((l) => /PUBLISH_DENIED\t.*\tviewer\t.*\t/.test(l) && l.endsWith(`${B}/esp32-01/cmd`)));
  } finally { for (const c of [app, sim, esp, viewer]) c.end(true); await b.close(); }
});

test('ACL: Last Will vào chủ đề của thiết bị khác bị từ chối ngay lúc kết nối', { skip: skipTls }, async () => {
  const b = await secureBroker();
  const evil = client(b, 'sim-01', { will: { topic: `${B}/esp32-01/status`, payload: 'offline', qos: 1, retain: true } });
  const good = client(b, 'sim-01', { will: { topic: `${B}/sim-01/status`, payload: 'offline', qos: 1, retain: true } });
  try {
    assert.ok(await ready(good));
    assert.ok(await until(() => evil.errors.length));
    assert.match(evil.errors[0], /CONNACK code 5/);
    assert.ok(!evil.connected);
  } finally { evil.end(true); good.end(true); await b.close(); }
});

test('Chặn dò mật khẩu: 5 lần sai liên tiếp thì khóa địa chỉ, kể cả khi sau đó nhập đúng', { skip: skipTls }, async () => {
  const b = await secureBroker();
  try {
    for (let i = 0; i < 5; i++) {
      const c = client(b, 'app', { password: `doan-${i}` });
      assert.ok(await until(() => c.errors.length), `lần ${i + 1} bị từ chối`);
      c.end(true);
    }
    assert.equal(b.stats.authFailed, 5);
    const ok = client(b, 'app');
    await sleep(500);
    assert.ok(!ok.connected, 'địa chỉ đã bị khóa 60 giây');
    assert.ok(b.stats.blocked >= 1);
    ok.end(true);
  } finally { await b.close(); }
});

test('Chế độ cũ (không cấu hình bảo mật) vẫn chạy như trước để các bài thử khác không vỡ', async () => {
  const b = await startBroker({ port: 0, host: '127.0.0.1', quiet: true });
  const c = connectMqtt(`mqtt://127.0.0.1:${b.port}`, { reconnectPeriod: 0 });
  c.on('error', () => {});
  try {
    assert.ok(await until(() => c.connected));
    assert.equal(b.tlsPort, null);
  } finally { c.end(true); await b.close(); }
});
