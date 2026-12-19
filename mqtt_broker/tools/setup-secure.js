// Thiết lập bảo mật cho broker: CA riêng, chứng chỉ máy chủ, tài khoản MQTT ngẫu nhiên.
//   node mqtt_broker/tools/setup-secure.js                       lần đầu: tạo CA + chứng chỉ + tài khoản
//   node mqtt_broker/tools/setup-secure.js --host 192.168.1.20   cấp lại chứng chỉ khi đổi IP/tên máy (CA giữ nguyên)
//   node mqtt_broker/tools/setup-secure.js --rotate              sinh lại mật khẩu của mọi tài khoản
//   node mqtt_broker/tools/setup-secure.js add <tên> [mật-khẩu]  thêm tài khoản (rồi sửa mqtt_broker/acl)
//
// Tạo ra:
//   mqtt_broker/tls/ca.crt       chứng chỉ CA (CÔNG KHAI, nhúng vào firmware)
//   mqtt_broker/tls/ca.key       khóa bí mật CA            -> KHÔNG đưa lên Git
//   mqtt_broker/tls/server.crt/.key                         -> .key KHÔNG đưa lên Git
//   mqtt_broker/passwd           băm scrypt của mật khẩu (không có mật khẩu thô)
//   mqtt_broker/accounts.local   mật khẩu thô để cấu hình app/firmware -> KHÔNG đưa lên Git
//   firmware/src/ca_cert.h       CA dạng C++ cho ESP32
// Cần lệnh `openssl` (Git for Windows có sẵn; đặt OPENSSL_BIN nếu không nằm trong PATH).
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatPasswd, hashPassword, parsePasswd } from '../security.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TLS = path.join(DIR, 'tls');
const FW_CA = path.join(DIR, '..', 'firmware', 'src', 'ca_cert.h');
const f = (...p) => path.join(DIR, ...p);
const ACCOUNTS = ['app', 'viewer', 'esp32-01', 'sim-01'];

function findOpenssl() {
  const candidates = [
    process.env.OPENSSL_BIN,
    'openssl',
    'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    try { execFileSync(c, ['version'], { stdio: 'ignore' }); return c; } catch { /* thử tiếp */ }
  }
  throw new Error('Không tìm thấy openssl. Cài openssl hoặc đặt OPENSSL_BIN=<đường dẫn>.');
}

const randomPassword = () => crypto.randomBytes(18).toString('base64url');
const isIp = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h);

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

function writeSecret(file, text) {
  fs.writeFileSync(file, text, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
}

const ossl = (openssl, args) => {
  try {
    execFileSync(openssl, args, { cwd: TLS, stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (e) {
    throw new Error(`openssl ${args[0]} lỗi: ${String(e.stderr || e.message).trim()}`);
  }
};

function ensureCa(openssl) {
  fs.mkdirSync(TLS, { recursive: true });
  if (fs.existsSync(path.join(TLS, 'ca.key')) && fs.existsSync(path.join(TLS, 'ca.crt'))) return false;
  ossl(openssl, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '3650',
    '-subj', '/O=VJU BCSE/CN=SmartGreenhouse IoT Lab CA',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
  ]);
  try { fs.chmodSync(path.join(TLS, 'ca.key'), 0o600); } catch { /* Windows */ }
  return true;
}

function issueServerCert(openssl, hosts) {
  // ESP32 (mbedTLS) chỉ so khớp dNSName/CN, Node/OpenSSL so khớp iPAddress khi nối bằng IP -> ghi cả hai.
  const san = new Set(['DNS:localhost', 'IP:127.0.0.1']);
  for (const h of hosts) { san.add(`DNS:${h}`); if (isIp(h)) san.add(`IP:${h}`); }
  const ext = path.join(TLS, 'server.ext');
  fs.writeFileSync(ext, [
    'basicConstraints=CA:FALSE',
    'keyUsage=critical,digitalSignature,keyEncipherment',
    'extendedKeyUsage=serverAuth',
    `subjectAltName=${[...san].join(',')}`,
  ].join('\n'));
  const csr = path.join(TLS, 'server.csr');
  const cn = hosts[0] ?? 'localhost';
  ossl(openssl, ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', `/O=VJU BCSE/CN=${cn}`]);
  ossl(openssl, ['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.crt', '-days', '825', '-sha256', '-extfile', 'server.ext']);
  fs.rmSync(csr, { force: true });
  fs.rmSync(ext, { force: true });
  try { fs.chmodSync(path.join(TLS, 'server.key'), 0o600); } catch { /* Windows */ }
  return [...san];
}

function writeCaHeader() {
  const pem = fs.readFileSync(path.join(TLS, 'ca.crt'), 'utf8').trim();
  fs.writeFileSync(FW_CA, [
    '#pragma once',
    '// CA của broker nhà kính (chứng chỉ CÔNG KHAI), sinh bởi mqtt_broker/tools/setup-secure.js.',
    '// ESP32 dùng để xác minh máy chủ MQTT qua TLS. Đổi CA thì phải nạp lại firmware.',
    'static const char CA_CERT[] = R"PEM(',
    pem,
    ')PEM";',
    '',
  ].join('\n'));
}

function readAccounts() {
  try { return JSON.parse(fs.readFileSync(f('accounts.local'), 'utf8')); } catch { return {}; }
}

function main() {
  const args = process.argv.slice(2);
  const hosts = [];
  let rotate = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--host') hosts.push(args[++i]);
    else if (args[i] === '--rotate') rotate = true;
  }

  if (args[0] === 'add') {
    const [, name, pw] = args;
    if (!name || !/^[\w.-]+$/.test(name)) throw new Error('Dùng: setup-secure.js add <tên> [mật-khẩu]');
    const accounts = readAccounts();
    const passwd = fs.existsSync(f('passwd')) ? parsePasswd(fs.readFileSync(f('passwd'), 'utf8')) : {};
    accounts[name] = pw || randomPassword();
    passwd[name] = hashPassword(accounts[name]);
    writeSecret(f('accounts.local'), JSON.stringify(accounts, null, 2) + '\n');
    fs.writeFileSync(f('passwd'), formatPasswd(passwd));
    console.log(`Đã thêm tài khoản "${name}". Mật khẩu nằm trong mqtt_broker/accounts.local. Nhớ thêm quy tắc cho "${name}" vào mqtt_broker/acl.`);
    return;
  }

  const openssl = findOpenssl();
  const newCa = ensureCa(openssl);
  const certExists = fs.existsSync(path.join(TLS, 'server.crt')) && fs.existsSync(path.join(TLS, 'server.key'));
  let san = null;
  if (!certExists || hosts.length) {
    const list = [...new Set([...hosts, ...lanAddresses()])]; // --host là THÊM vào, địa chỉ LAN hiện có vẫn được giữ
    san = issueServerCert(openssl, list);
  }
  writeCaHeader();

  let accounts = readAccounts();
  const haveAll = ACCOUNTS.every((a) => accounts[a]) && fs.existsSync(f('passwd'));
  if (!haveAll || rotate) {
    accounts = {};
    for (const a of ACCOUNTS) accounts[a] = randomPassword();
    writeSecret(f('accounts.local'), JSON.stringify(accounts, null, 2) + '\n');
    fs.writeFileSync(f('passwd'), formatPasswd(Object.fromEntries(Object.entries(accounts).map(([u, p]) => [u, hashPassword(p)]))));
  }

  console.log(newCa ? 'Đã tạo CA mới (mqtt_broker/tls/ca.crt). Nạp lại firmware vì CA đã đổi.' : 'Giữ nguyên CA cũ.');
  if (san) console.log(`Chứng chỉ máy chủ: ${san.join(', ')}`);
  console.log(!haveAll || rotate ? 'Đã sinh mật khẩu mới: xem mqtt_broker/accounts.local (không đưa lên Git).' : 'Giữ nguyên mật khẩu cũ.');
  console.log('Đã ghi firmware/src/ca_cert.h. Trong firmware/src/secrets.h đặt MQTT_PORT 8883, MQTT_USER "esp32-01" và MQTT_PASS lấy từ accounts.local.');
  console.log('Chạy broker: node mqtt_broker/broker.js  (TLS cổng 8883; cổng 1883 tắt trừ khi MQTT_PLAIN=1, khi đó chỉ nghe 127.0.0.1).');
}

try { main(); } catch (e) { console.error(e.message); process.exit(1); }
