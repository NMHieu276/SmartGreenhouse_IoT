// Phân quyền RBAC: 3 vai (viewer, operator, admin), băm mật khẩu scrypt, khóa tạm sau 5 lần sai.
import crypto from 'node:crypto';
import fs from 'node:fs';

export const ROLES = ['viewer', 'operator', 'admin'];

export const PERMISSIONS = {
  view:      ['viewer', 'operator', 'admin'],
  control:   ['operator', 'admin'],
  configure: ['admin'],
  audit:     ['admin'],
  users:     ['admin'],   // tạo, đổi vai, đặt lại mật khẩu, xóa tài khoản
};

export const NAME_RE = /^[a-z0-9_-]{2,32}$/;
export const MIN_PASSWORD = 8;
export const validPassword = (p) => typeof p === 'string' && p.length >= MIN_PASSWORD && p.length <= 128;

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

  // Ghi qua tệp tạm rồi đổi tên để không bao giờ để users.json nửa chừng.
  const write = (u) => {
    const tmp = `${usersFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(u, null, 2) + '\n');
    fs.renameSync(tmp, usersFile);
  };
  const dropSessions = (name) => { for (const [t, s] of sessions) if (s.user === name) sessions.delete(t); };
  const admins = (u) => Object.values(u).filter((x) => x.role === 'admin').length;

  return {
    users,
    hasUsers: () => Object.keys(users()).length > 0,
    // Danh sách để hiển thị: không bao giờ chứa mã băm mật khẩu.
    listUsers: () => Object.entries(users())
      .map(([user, u]) => ({ user, role: u.role, changed: u.changed || null, createdBy: u.createdBy || null }))
      .sort((a, b) => a.user.localeCompare(b.user)),
    // Chỉ quản trị gọi (kiểm ở máy chủ). Không có đường tự đăng ký.
    createUser(name, role, pass, by) {
      if (!NAME_RE.test(String(name))) return { error: 'ten chi gom a-z 0-9 _ - (2 den 32 ky tu)', code: 'invalid' };
      if (!ROLES.includes(role)) return { error: `vai phai la ${ROLES.join(' | ')}`, code: 'invalid' };
      if (!validPassword(pass)) return { error: `mat khau toi thieu ${MIN_PASSWORD} ky tu`, code: 'invalid' };
      const u = users();
      if (u[name]) return { error: 'ten da ton tai', code: 'exists' };
      u[name] = { role, hash: hashPassword(pass), changed: new Date(now()).toISOString(), createdBy: by || null };
      write(u);
      return { ok: true, user: name, role };
    },
    updateUser(name, { role, pass } = {}, by) {
      const u = users();
      if (!u[name]) return { error: 'khong co tai khoan nay', code: 'not_found' };
      if (role === undefined && pass === undefined) return { error: 'khong co gi de doi', code: 'invalid' };
      if (role !== undefined) {
        if (!ROLES.includes(role)) return { error: `vai phai la ${ROLES.join(' | ')}`, code: 'invalid' };
        if (name === by && role !== u[name].role) return { error: 'khong tu doi vai cua chinh minh', code: 'self' };
        if (u[name].role === 'admin' && role !== 'admin' && admins(u) <= 1) return { error: 'phai con it nhat mot quan tri', code: 'last_admin' };
      }
      if (pass !== undefined && !validPassword(pass)) return { error: `mat khau toi thieu ${MIN_PASSWORD} ky tu`, code: 'invalid' };
      if (role !== undefined) u[name].role = role;
      if (pass !== undefined) u[name].hash = hashPassword(pass);
      u[name].changed = new Date(now()).toISOString();
      write(u);
      dropSessions(name);   // đổi vai hoặc mật khẩu thì phiên cũ hết hiệu lực
      return { ok: true, user: name, role: u[name].role };
    },
    deleteUser(name, by) {
      const u = users();
      if (!u[name]) return { error: 'khong co tai khoan nay', code: 'not_found' };
      if (name === by) return { error: 'khong tu xoa chinh minh', code: 'self' };
      if (u[name].role === 'admin' && admins(u) <= 1) return { error: 'phai con it nhat mot quan tri', code: 'last_admin' };
      delete u[name];
      write(u);
      dropSessions(name);
      return { ok: true, user: name };
    },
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
