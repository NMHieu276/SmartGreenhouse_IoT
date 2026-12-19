// Bảo mật cho broker MQTT tự viết: băm mật khẩu, tệp tài khoản (passwd), ACL theo chủ đề.
// Mọi hàm ở đây là hàm thuần (không đụng socket) để kiểm thử riêng.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { topicMatch } from '../app/mqtt-codec.js';

// ---------- Mật khẩu ----------
export function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return `scrypt$${salt}$${crypto.scryptSync(String(password), salt, 32).toString('hex')}`;
}

export function verifyHash(password, stored) {
  const [kind, salt, hex] = String(stored).split('$');
  if (kind !== 'scrypt' || !salt || !hex) return false;
  const want = Buffer.from(hex, 'hex');
  const got = crypto.scryptSync(String(password), salt, want.length);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

// users: { tên: 'scrypt$...' } (băm) hoặc { tên: 'mật-khẩu-thô' } (chỉ để tương thích bản cũ/kiểm thử)
export function checkLogin(users, username, password) {
  if (!users) return true;
  if (!username || password == null || !Object.hasOwn(users, username)) {
    // vẫn tốn một lần băm để thời gian trả lời không lộ tên có tồn tại hay không
    verifyHash('x', 'scrypt$00$00');
    return false;
  }
  const stored = users[username];
  if (typeof stored === 'string' && stored.startsWith('scrypt$')) return verifyHash(password, stored);
  const a = Buffer.from(String(stored)), b = Buffer.from(String(password));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Tệp passwd: mỗi dòng "tên:scrypt$salt$hex"
export function parsePasswd(text) {
  const users = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf(':');
    if (i <= 0) throw new Error(`passwd: dòng sai định dạng: "${line.slice(0, 20)}"`);
    users[line.slice(0, i)] = line.slice(i + 1);
  }
  return users;
}

export function formatPasswd(users) {
  return Object.entries(users).map(([u, h]) => `${u}:${h}`).join('\n') + '\n';
}

// ---------- ACL ----------
// Cú pháp giống Mosquitto:
//   user <tên>
//   topic [read|write|readwrite] <bộ-lọc>
// Dòng "topic" đặt trước mọi "user" áp dụng cho mọi tài khoản. Không có quy tắc nào khớp = TỪ CHỐI.
export function parseAcl(text) {
  const acl = { common: [], users: {} };
  let cur = acl.common;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const p = line.split(/\s+/);
    if (p[0] === 'user' && p.length === 2) {
      cur = acl.users[p[1]] ??= [];
    } else if (p[0] === 'topic') {
      const hasMode = ['read', 'write', 'readwrite'].includes(p[1]);
      const mode = hasMode ? p[1] : 'readwrite';
      const filter = hasMode ? p[2] : p[1];
      if (!filter || p.length > (hasMode ? 3 : 2)) throw new Error(`acl: dòng sai định dạng: "${line}"`);
      cur.push({ mode, filter });
    } else {
      throw new Error(`acl: không hiểu dòng: "${line}"`);
    }
  }
  return acl;
}

// Mọi chủ đề khớp `sub` đều khớp `rule`? (dùng cho SUBSCRIBE có ký tự đại diện)
export function filterCovers(rule, sub) {
  const r = rule.split('/'), s = sub.split('/');
  for (let i = 0; i < r.length; i++) {
    if (r[i] === '#') return true;
    if (i >= s.length) return false;
    if (s[i] === '#') return false;
    if (r[i] === '+') continue;
    if (r[i] !== s[i]) return false; // gồm cả trường hợp s[i] === '+'
  }
  return r.length === s.length;
}

function rulesFor(acl, user) {
  return [...acl.common, ...(user && acl.users[user] ? acl.users[user] : [])];
}

export function canPublish(acl, user, topic) {
  if (!acl) return true;
  if (topic.includes('+') || topic.includes('#')) return false;
  return rulesFor(acl, user).some((r) => r.mode !== 'read' && topicMatch(r.filter, topic));
}

export function canSubscribe(acl, user, filter) {
  if (!acl) return true;
  return rulesFor(acl, user).some((r) => r.mode !== 'write' && filterCovers(r.filter, filter));
}

// ---------- Nạp cấu hình từ thư mục mqtt_broker ----------
export const BROKER_DIR = path.dirname(fileURLToPath(import.meta.url));

// Có đủ chứng chỉ + passwd + acl thì chạy chế độ AN TOÀN; thiếu thì trả null (broker chạy chế độ cũ, không bảo mật).
export function loadSecurityConfig(dir = BROKER_DIR) {
  const f = (n) => path.join(dir, n);
  const need = [f('tls/server.crt'), f('tls/server.key'), f('passwd'), f('acl')];
  if (!need.every((p) => fs.existsSync(p))) return null;
  return {
    tls: { cert: fs.readFileSync(f('tls/server.crt')), key: fs.readFileSync(f('tls/server.key')) },
    users: parsePasswd(fs.readFileSync(f('passwd'), 'utf8')),
    acl: parseAcl(fs.readFileSync(f('acl'), 'utf8')),
  };
}
