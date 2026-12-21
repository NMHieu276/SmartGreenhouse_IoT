// Quản lý tài khoản do admin thực hiện: không có đăng ký công khai, mật khẩu không lộ, ràng buộc an toàn.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startBroker } from '../../mqtt_broker/broker.js';
import { createAuth, hashPassword, can, verifyPassword } from '../auth.js';

const APP = fileURLToPath(new URL('..', import.meta.url));

test('createAuth: tạo, đổi vai, đặt mật khẩu, xóa và các ràng buộc', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-users-'));
  const usersFile = path.join(dir, 'users.json');
  fs.writeFileSync(usersFile, JSON.stringify({ boss: { role: 'admin', hash: hashPassword('boss-pass-1') } }));
  const a = createAuth({ usersFile });
  try {
    assert.equal(a.createUser('Bad Name', 'viewer', 'matkhau-dai', 'boss').code, 'invalid', 'tên sai định dạng');
    assert.equal(a.createUser('an', 'root', 'matkhau-dai', 'boss').code, 'invalid', 'vai không có');
    assert.equal(a.createUser('an', 'viewer', 'ngan', 'boss').code, 'invalid', 'mật khẩu < 8 ký tự');
    assert.equal(a.createUser('an', 'viewer', 'matkhau-dai', 'boss').ok, true);
    assert.equal(a.createUser('an', 'operator', 'matkhau-dai', 'boss').code, 'exists');
    const row = JSON.parse(fs.readFileSync(usersFile, 'utf8')).an;
    assert.ok(row.hash.startsWith('scrypt$') && !row.hash.includes('matkhau-dai'), 'chỉ lưu mã băm');
    assert.equal(row.createdBy, 'boss');
    assert.ok(a.listUsers().every((u) => !('hash' in u)), 'danh sách không chứa mã băm');

    // phiên cũ hết hiệu lực khi đổi mật khẩu
    const t1 = a.login('an', 'matkhau-dai', '1.1.1.1').token;
    assert.ok(a.session(t1));
    assert.equal(a.updateUser('an', { pass: 'mat-khau-moi-2' }, 'boss').ok, true);
    assert.equal(a.session(t1), null, 'phiên cũ bị đóng');
    assert.ok(a.login('an', 'mat-khau-moi-2', '1.1.1.1').token);
    assert.ok(a.login('an', 'matkhau-dai', '1.1.1.1').error, 'mật khẩu cũ không còn dùng được');

    assert.equal(a.updateUser('an', { role: 'operator' }, 'boss').ok, true);
    assert.ok(can(a.users().an.role, 'control'));
    assert.equal(a.updateUser('khong-co', { role: 'viewer' }, 'boss').code, 'not_found');
    assert.equal(a.updateUser('an', {}, 'boss').code, 'invalid');

    // ràng buộc an toàn cho quản trị
    assert.equal(a.updateUser('boss', { role: 'viewer' }, 'boss').code, 'self', 'không tự hạ vai');
    assert.equal(a.deleteUser('boss', 'boss').code, 'self', 'không tự xóa');
    assert.equal(a.updateUser('boss', { role: 'viewer' }, 'khac').code, 'last_admin', 'phải còn một admin');
    assert.equal(a.deleteUser('boss', 'khac').code, 'last_admin');
    assert.equal(a.createUser('hai', 'admin', 'matkhau-dai', 'boss').ok, true);
    assert.equal(a.updateUser('boss', { role: 'viewer' }, 'hai').ok, true, 'có admin khác thì hạ được');

    assert.equal(a.deleteUser('an', 'hai').ok, true);
    assert.equal(a.users().an, undefined);
    assert.ok(!verifyPassword('x', 'khong-hop-le'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('API /api/users: chỉ admin, không đăng ký công khai, không lộ mật khẩu, có audit', { timeout: 25000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-users-api-'));
  const usersFile = path.join(dir, 'users.json');
  fs.writeFileSync(usersFile, JSON.stringify({
    xem: { role: 'viewer', hash: hashPassword('xem-pass-12') },
    vh: { role: 'operator', hash: hashPassword('vh-pass-123') },
    qt: { role: 'admin', hash: hashPassword('qt-pass-123') },
  }));
  const broker = await startBroker({ port: 0, host: '127.0.0.1', quiet: true });
  const child = spawn(process.execPath, ['server.js'], {
    cwd: APP, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, MQTT_URL: `mqtt://127.0.0.1:${broker.port}`, MQTT_BASE: 'nhakinh', DATA_DIR: dir, PORT: '0', HTTPS_PORT: '-1', USERS_FILE: usersFile, SHOW_TEST_PASSWORDS: '0' },
  });
  let output = '';
  child.stdout.on('data', (b) => { output += b; });
  child.stderr.on('data', (b) => { output += b; });
  const waitFor = async (fn, label) => {
    const end = Date.now() + 10000;
    for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timeout ${label}: ${output}`); await new Promise((r) => setTimeout(r, 50)); }
  };
  try {
    const port = Number((await waitFor(() => output.match(/localhost:(\d+)/), 'port'))[1]);
    const B = `http://127.0.0.1:${port}`;
    const login = async (user, pass) => {
      const r = await fetch(`${B}/api/login`, { method: 'POST', body: JSON.stringify({ user, pass }) });
      return r.headers.get('set-cookie')?.split(';')[0];
    };
    const call = async (ck, p, method = 'GET', body) => {
      const r = await fetch(B + p, { method, headers: { ...(ck ? { Cookie: ck } : {}), 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    };
    const [xem, vh, qt] = [await login('xem', 'xem-pass-12'), await login('vh', 'vh-pass-123'), await login('qt', 'qt-pass-123')];

    // không đăng nhập, viewer, operator: bị chặn; không có đường tự đăng ký
    assert.equal((await call(null, '/api/users')).status, 401);
    assert.equal((await call(null, '/api/users', 'POST', { name: 'ke-la', role: 'viewer', pass: 'matkhau-dai' })).status, 401);
    for (const ck of [xem, vh]) {
      assert.equal((await call(ck, '/api/users')).status, 403);
      assert.equal((await call(ck, '/api/users', 'POST', { name: 'ke-la', role: 'admin', pass: 'matkhau-dai' })).status, 403);
      assert.equal((await call(ck, '/api/users/xem', 'DELETE')).status, 403);
    }
    assert.equal((await call(null, '/api/register', 'POST', { name: 'x', pass: 'y' })).status, 404);
    assert.equal(JSON.parse(fs.readFileSync(usersFile, 'utf8'))['ke-la'], undefined);

    // /api/me báo quyền users; trang đăng nhập không liệt kê tài khoản qua mạng
    assert.equal((await call(qt, '/api/me')).body.can.users, true);
    assert.equal((await call(vh, '/api/me')).body.can.users, false);
    assert.deepEqual((await call(null, '/api/accounts')).body.accounts, []);

    // admin tạo, tài khoản mới đăng nhập được và đúng quyền
    const made = await call(qt, '/api/users', 'POST', { name: 'sv01', role: 'viewer', pass: 'sv01-matkhau' });
    assert.equal(made.status, 201);
    assert.equal((await call(qt, '/api/users', 'POST', { name: 'sv01', role: 'viewer', pass: 'sv01-matkhau' })).status, 409);
    assert.equal((await call(qt, '/api/users', 'POST', { name: 'sv02', role: 'viewer', pass: 'ngan' })).status, 400);
    assert.equal((await call(qt, '/api/users', 'POST', { name: 'sv02', role: 'chu-tich', pass: 'matkhau-dai' })).status, 400);
    const sv = await login('sv01', 'sv01-matkhau');
    assert.ok(sv);
    assert.equal((await call(sv, '/api/devices')).status, 200);
    assert.equal((await call(sv, '/api/cmd/esp32-01', 'POST', { ledR: 1 })).status, 403);

    // danh sách không lộ mã băm hay mật khẩu
    const list = await call(qt, '/api/users');
    assert.ok(list.body.users.some((u) => u.user === 'sv01' && u.role === 'viewer' && u.createdBy === 'qt'));
    assert.ok(!JSON.stringify(list.body).includes('scrypt$') && !JSON.stringify(list.body).includes('sv01-matkhau'));

    // nâng vai, đặt lại mật khẩu: phiên cũ bị đóng
    assert.equal((await call(qt, '/api/users/sv01', 'POST', { role: 'operator' })).status, 200);
    assert.equal((await call(sv, '/api/devices')).status, 401, 'đổi vai thì phiên cũ hết hiệu lực');
    assert.equal((await call(qt, '/api/users/sv01', 'POST', { pass: 'doi-lai-123' })).status, 200);
    assert.equal(await login('sv01', 'sv01-matkhau'), undefined);
    assert.ok(await login('sv01', 'doi-lai-123'));

    // ràng buộc: không tự xóa, không tự hạ vai, không xóa admin cuối
    assert.equal((await call(qt, '/api/users/qt', 'DELETE')).status, 409);
    assert.equal((await call(qt, '/api/users/qt', 'POST', { role: 'viewer' })).status, 409);
    assert.equal((await call(qt, '/api/users/khong-co', 'DELETE')).status, 404);
    assert.equal((await call(qt, '/api/users/sv01', 'DELETE')).status, 200);
    assert.equal(await login('sv01', 'doi-lai-123'), undefined);

    // nhật ký truy vết có ghi, không chứa mật khẩu
    const audit = JSON.stringify((await call(qt, '/api/audit?n=200')).body.audit);
    for (const a of ['user_create', 'user_update', 'user_delete']) assert.ok(audit.includes(a), a);
    assert.ok(audit.includes('forbidden'));
    for (const secret of ['sv01-matkhau', 'doi-lai-123', 'matkhau-dai']) assert.ok(!audit.includes(secret), `audit lộ ${secret}`);
    assert.equal(child.exitCode, null, output);
  } finally {
    const stopped = child.exitCode === null ? once(child, 'close') : Promise.resolve();
    child.kill('SIGTERM');
    await stopped;
    await broker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
