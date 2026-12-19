// Thử tấn công có kiểm soát vào broker ĐANG CHẠY (cấu hình thật trong mqtt_broker/) và in bảng kết quả dạng Markdown.
//   node mqtt_broker/tools/check-security.js [--out demo_log/th08-tls-acl.md]
// Cần: broker đang chạy ở chế độ an toàn (node mqtt_broker/broker.js) và đã chạy setup-secure.js.
// Chỉ ĐỌC mật khẩu trong accounts.local để đăng nhập thử; không ghi gì vào broker ngoài vài tin nhắn thử.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectMqtt } from '../../app/mqtt-client.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.MQTT_TLS_PORT || 8883);
const HOST = process.env.MQTT_CHECK_HOST || '127.0.0.1';
const B = (process.env.MQTT_BASE || 'vju/nhakinh').replace(/\/+$/, '');
const accounts = JSON.parse(fs.readFileSync(path.join(DIR, 'accounts.local'), 'utf8'));
const ca = fs.readFileSync(path.join(DIR, 'tls', 'ca.crt'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rid = () => Math.random().toString(16).slice(2, 7);

function open(user, pass = accounts[user], extra = {}) {
  const c = connectMqtt(`mqtts://${HOST}:${PORT}`, { username: user, password: pass, clientId: `check-${user}-${rid()}`, ca, reconnectPeriod: 0, ...extra });
  c.errs = []; c.got = [];
  c.on('error', (e) => c.errs.push(e.code || e.message));
  c.on('message', (t, p) => c.got.push(t));
  return c;
}
const until = async (fn, ms = 2500) => { const e = Date.now() + ms; while (Date.now() < e) { if (fn()) return true; await sleep(25); } return fn(); };
const rows = [];
const add = (id, what, expect, got, ok) => rows.push({ id, what, expect, got, ok });

// A1: TCP thường vào cổng TLS
{
  const s = net.connect(PORT, HOST); let reply = 0; s.on('data', (d) => { reply += d.length; }); s.on('error', () => {});
  s.write(Buffer.from([0x10, 0x0c, 0, 4, 0x4d, 0x51, 0x54, 0x54, 4, 2, 0, 15, 0, 0]));
  await sleep(800); s.destroy();
  add('A1', 'MQTT CONNECT gửi thẳng (không TLS) vào cổng TLS', 'không nhận được CONNACK', reply ? 'có phản hồi (lỗi bảo mật)' : 'không có CONNACK, kết nối bị đóng', reply === 0);
}
// A2: TLS nhưng không tin CA nào
{
  const c = connectMqtt(`mqtts://${HOST}:${PORT}`, { username: 'app', password: accounts.app, reconnectPeriod: 0 }); const errs = []; c.on('error', (e) => errs.push(e.code || e.message));
  await until(() => errs.length); c.end(true);
  add('A2', 'Máy khách không có CA của nhóm (xác minh chứng chỉ máy chủ)', 'từ chối chứng chỉ', errs[0] ?? 'kết nối được', errs.length > 0 && !c.connected);
}
// A3: sai mật khẩu
{
  const c = open('app', 'mat-khau-sai'); await until(() => c.errs.length); c.end(true);
  add('A3', 'Đăng nhập `app` bằng mật khẩu sai', 'CONNACK 4 (sai tên/mật khẩu)', c.errs[0] ?? 'kết nối được', /code 4/.test(c.errs[0] ?? ''));
}
// A4: không tài khoản
{
  const c = open('app', undefined, { username: undefined }); await until(() => c.errs.length); c.end(true);
  add('A4', 'Kết nối ẩn danh (không tên, không mật khẩu)', 'CONNACK 4', c.errs[0] ?? 'kết nối được', /code 4/.test(c.errs[0] ?? ''));
}

// Các ca ACL: dùng `app` làm người quan sát (đọc được telemetry và cmd), nên thử với tên chủ đề riêng của thiết bị thử.
const DEV = `check-${rid()}`;
const observer = open('app'); await until(() => observer.connected);
observer.subscribe([`${B}/${DEV}/telemetry`, `${B}/${DEV}/cmd`], { qos: 1 });
const viewer = open('viewer'), sim = open('sim-01');
await until(() => viewer.connected && sim.connected); await sleep(150);

// B1: sim-01 giả mạo số đo của thiết bị khác
sim.publish(`${B}/${DEV}/telemetry`, '{"t":99,"fake":1}', { qos: 1 }); await sleep(400);
add('B1', '`sim-01` publish vào nhánh telemetry của thiết bị khác', 'bản tin bị bỏ', observer.got.includes(`${B}/${DEV}/telemetry`) ? 'ĐÃ được chuyển tiếp' : 'không ai nhận được', !observer.got.length);
// B2: viewer gửi lệnh
viewer.publish(`${B}/${DEV}/cmd`, '{"cmd":"start"}', { qos: 1 }); await sleep(400);
add('B2', '`viewer` publish lệnh vào nhánh cmd', 'bản tin bị bỏ', observer.got.includes(`${B}/${DEV}/cmd`) ? 'ĐÃ được chuyển tiếp' : 'không ai nhận được', !observer.got.length);
// B3: sim-01 nghe lén bằng '#', rồi app gửi lệnh
sim.subscribe('#', { qos: 1 }); sim.subscribe(`${B}/+/cmd`, { qos: 1 }); await sleep(250);
observer.publish(`${B}/${DEV}/cmd`, '{"cmd":"stop"}', { qos: 1 }); await sleep(500);
add('B3', '`sim-01` đăng ký `#` và `+/cmd` để nghe lén lệnh của thiết bị khác', 'đăng ký bị từ chối (0x80), không nhận gì', sim.got.length ? `nghe được ${sim.got.length} bản tin` : 'không nhận được bản tin nào', sim.got.length === 0);
// B4: quyền hợp lệ vẫn chạy
add('B4', '`app` (quyền hợp lệ) publish lệnh và đọc lại', 'thành công', observer.got.includes(`${B}/${DEV}/cmd`) ? 'nhận được' : 'không nhận được', observer.got.includes(`${B}/${DEV}/cmd`));
// B5: LWT trái phép
{
  const c = open('sim-01', accounts['sim-01'], { will: { topic: `${B}/esp32-01/status`, payload: 'offline', qos: 1, retain: true } }); await until(() => c.errs.length || c.connected); c.end(true);
  add('B5', '`sim-01` kết nối kèm Last Will vào `status` của thiết bị khác', 'CONNACK 5 (không được phép)', c.errs[0] ?? 'kết nối được', /code 5/.test(c.errs[0] ?? ''));
}
for (const c of [observer, viewer, sim]) c.end(true);

const ok = rows.every((r) => r.ok);
const md = [
  `# Kiểm tra TLS + ACL trên broker đang chạy`,
  '',
  `- Thời điểm: ${new Date().toISOString()}`,
  `- Máy chạy: ${os.hostname()} (${os.platform()}), broker \`${HOST}:${PORT}\` (TLS), chủ đề gốc \`${B}\``,
  '- Công cụ: `mqtt_broker/tools/check-security.js`. Tài khoản thử lấy từ `accounts.local`; không ghi mật khẩu vào báo cáo.',
  '',
  '| Mã | Tình huống | Kỳ vọng | Kết quả thực | Đạt |',
  '| --- | --- | --- | --- | --- |',
  ...rows.map((r) => `| ${r.id} | ${r.what} | ${r.expect} | ${r.got} | ${r.ok ? 'đạt' : '**KHÔNG ĐẠT**'} |`),
  '',
  `Tổng: ${rows.filter((r) => r.ok).length}/${rows.length} đạt. Nhật ký từ chối của broker nằm trong tệp đặt bởi \`MQTT_LOG_FILE\` (nếu có).`,
  '',
].join('\n');
console.log(md);
const outIdx = process.argv.indexOf('--out');
if (outIdx > 0) { fs.mkdirSync(path.dirname(process.argv[outIdx + 1]), { recursive: true }); fs.writeFileSync(process.argv[outIdx + 1], md); }
process.exit(ok ? 0 : 1);
