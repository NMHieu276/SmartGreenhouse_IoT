// CLI quản lý tài khoản người dùng dashboard (users.json + data/accounts-app.local).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { hashPassword, ROLES } from '../auth.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILE = process.env.USERS_FILE || path.join(DIR, 'users.json');
const NOTE = path.join(DIR, 'data', 'accounts-app.local');

const load = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; } };
const save = (u) => { fs.writeFileSync(FILE, JSON.stringify(u, null, 2) + '\n'); };
const randomPass = () => crypto.randomBytes(8).toString('base64url');

function note(name, role, pass) {
  fs.mkdirSync(path.dirname(NOTE), { recursive: true });
  const lines = fs.existsSync(NOTE) ? fs.readFileSync(NOTE, 'utf8').split('\n').filter((l) => l && !l.startsWith(name + ' ')) : [];
  lines.push(`${name} ${role} ${pass}`);
  fs.writeFileSync(NOTE, lines.join('\n') + '\n');
}

export function ensureDefaultAccounts() {
  if (Object.keys(load()).length > 0) return false;
  add('xem', 'viewer', 'xem123');
  add('van-hanh', 'operator', 'vanhanh123');
  add('quan-tri', 'admin', 'quantri123');
  return true;
}

export function add(name, role, pass = randomPass()) {
  if (!/^[a-z0-9_-]{2,32}$/.test(name)) throw new Error('ten chi gom a-z 0-9 _ -');
  if (!ROLES.includes(role)) throw new Error(`vai phai la ${ROLES.join(' | ')}`);
  const u = load();
  u[name] = { role, hash: hashPassword(pass), changed: new Date().toISOString() };
  save(u);
  note(name, role, pass);
  return { name, role, pass };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, a, b, c] = process.argv.slice(2);
  if (cmd === 'init') {
    console.log('Da tao 3 tai khoan mau (ghi vao data/accounts-app.local):');
    for (const [n, r] of [['xem', 'viewer'], ['van-hanh', 'operator'], ['quan-tri', 'admin']]) {
      const res = add(n, r);
      console.log(`${res.name.padEnd(10)} ${res.role.padEnd(9)} ${res.pass}`);
    }
  } else if (cmd === 'add' && a && b) {
    const res = add(a, b, c);
    console.log(`${res.name.padEnd(10)} ${res.role.padEnd(9)} ${res.pass}`);
  } else if (cmd === 'del' && a) {
    const u = load();
    delete u[a];
    save(u);
    console.log('Da xoa', a);
  } else if (cmd === 'list') {
    for (const [n, v] of Object.entries(load())) console.log(n.padEnd(10), v.role.padEnd(9), v.changed);
  } else {
    console.log('Dung: node tools/user.js init | add <ten> <viewer|operator|admin> [mat-khau] | del <ten> | list');
  }
}
