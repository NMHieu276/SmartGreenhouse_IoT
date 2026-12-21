// Phân quyền RBAC: 3 vai (viewer, operator, admin), băm mật khẩu scrypt, khóa tạm sau 5 lần sai.
import crypto from 'node:crypto';
import fs from 'node:fs';

export const ROLES = ['viewer', 'operator', 'admin'];

export const PERMISSIONS = {
  view:      ['viewer', 'operator', 'admin'],
  control:   ['operator', 'admin'],
  configure: ['admin'],
  audit:     ['admin'],
};

// duty (công suất bơm) cho phép vận hành chỉnh; lim/cd (giới hạn thời gian, nghỉ bảo vệ) vẫn chỉ quản trị.
const CONTROL_KEYS = new Set(['ledR', 'ledG', 'ledArray', 'fanDuty', 'cmd', 'pump', 'play', 'stop', 'duty']);

export function can(role, action) {
  return !!PERMISSIONS[action]?.includes(role);
}

export function actionFor(cmd) {
  const keys = Object.keys(cmd);
  // Chạy liên tục bỏ qua giới hạn thời gian bảo vệ bơm nên chỉ quản trị được dùng.
  if (cmd.cmd === 'start_hold') return 'configure';
  if (keys.length === 1 && keys[0] === 'lock') return Number(cmd.lock) ? 'control' : 'configure';
  return keys.length && keys.every((k) => CONTROL_KEYS.has(k)) ? 'control' : 'configure';
}

export function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return `scrypt$${salt}$${crypto.scryptSync(password, salt, 32).toString('hex')}`;
}

export function verifyPassword(password, stored) {
  const [kind, salt, hex] = String(stored).split('$');
  if (kind !== 'scrypt' || !salt || !hex) return false;
  const a = Buffer.from(hex, 'hex');
  const b = crypto.scryptSync(String(password), salt, 32);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function createAuth({ usersFile, sessionMs = 8 * 3600e3, maxFails = 5, lockMs = 60e3, now = Date.now }) {
  const sessions = new Map();
  const fails = new Map();
  const users = () => {
    try { return JSON.parse(fs.readFileSync(usersFile, 'utf8')); } catch { return {}; }
  };

  return {
    users,
    hasUsers: () => Object.keys(users()).length > 0,
    login(name, password, ip) {
      const key = `${name}|${ip}`;
      const f = fails.get(key);
      if (f && f.until > now()) return { error: 'tam khoa do sai nhieu lan, thu lai sau', locked: true };
      const u = users()[name];
      if (!u || !verifyPassword(password, u.hash) || !ROLES.includes(u.role)) {
        const n = (f?.n || 0) + 1;
        fails.set(key, { n, until: n >= maxFails ? now() + lockMs : 0 });
        return { error: 'sai tai khoan hoac mat khau' };
      }
      fails.delete(key);
      const token = crypto.randomBytes(24).toString('base64url');
      sessions.set(token, { user: name, role: u.role, exp: now() + sessionMs });
      return { token, user: name, role: u.role };
    },
    session(token) {
      const s = token && sessions.get(token);
      if (!s) return null;
      if (s.exp < now()) { sessions.delete(token); return null; }
      return s;
    },
    logout(token) {
      sessions.delete(token);
    },
  };
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const raw = part.slice(i + 1).trim();
    let value = raw;
    try { value = decodeURIComponent(raw); } catch { /* cookie sai định dạng: giữ nguyên, phiên sẽ không khớp */ }
    out[part.slice(0, i).trim()] = value;
  }
  return out;
}
