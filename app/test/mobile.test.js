// Kiểm thử trang di động /m/ (trong APK) và mô hình 3D: tệp tồn tại, biểu tượng hợp lệ, bộ nhớ đệm không đụng vào API.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const PUB = path.join(fileURLToPath(new URL('..', import.meta.url)), 'public');
const file = (u) => path.join(PUB, ...u.split('/').filter(Boolean));
const read = (u) => fs.readFileSync(file(u), 'utf8');

test('Trang /m/ của APK: biểu tượng và trang khởi động đều tồn tại', () => {
  const m = JSON.parse(read('/m/manifest.webmanifest'));
  assert.equal(m.start_url, '/m/');
  assert.equal(m.scope, '/m/');
  assert.equal(m.display, 'standalone');
  assert.ok(m.icons.some((i) => i.sizes === '192x192' && i.type === 'image/png'));
  assert.ok(m.icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable'));
  for (const i of m.icons) assert.ok(fs.existsSync(file(i.src)), `thiếu ${i.src}`);
  for (const u of ['/m/index.html', '/m/app.js', '/m/app.css', '/m/sw.js']) assert.ok(fs.existsSync(file(u)), `thiếu ${u}`);
  // PNG hợp lệ: đúng chữ ký và đúng kích thước khai báo
  const png = fs.readFileSync(file('/m/icons/icon-512.png'));
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.equal(png.readUInt32BE(16), 512);
});

test('3D: import map trỏ tới Three.js có thật, kèm giấy phép', () => {
  for (const page of ['/m/index.html', '/index.html']) {
    const html = read(page);
    const map = JSON.parse(html.match(/<script type="importmap">(.*?)<\/script>/s)[1]);
    assert.ok(fs.existsSync(file(map.imports.three)), `${page}: thiếu ${map.imports.three}`);
  }
  for (const f of ['three.module.js', 'three.core.js', 'OrbitControls.js', 'LICENSE']) assert.ok(fs.existsSync(file('/vendor/three/' + f)), f);
  assert.match(read('/vendor/three/LICENSE'), /MIT License/);
});

test('Trang /m/: bộ nhớ đệm chỉ lưu vỏ giao diện, không bao giờ lưu /api, /stream, đăng nhập', async () => {
  const src = read('/m/sw.js');
  const listeners = {};
  const store = new Map();
  const fetched = [];
  const cacheApi = {
    open: async () => ({
      add: async (req) => { store.set(typeof req === 'string' ? req : req.url, 1); },
      put: async (req) => { store.set(typeof req === 'string' ? req : req.url, 1); },
      match: async (req) => (store.has(req.url || req) ? { cached: true } : undefined),
    }),
    keys: async () => [], delete: async () => true, match: async () => undefined,
  };
  const sandbox = {
    self: { addEventListener: (n, f) => { listeners[n] = f; }, skipWaiting: async () => {}, clients: { claim: async () => {}, matchAll: async () => [] } },
    caches: cacheApi,
    location: { origin: 'http://x' },
    Request: class { constructor(u) { this.url = new URL(u, 'http://x').href; } },
    Response: { error: () => ({ error: true }) },
    fetch: async (r) => { fetched.push(r.url); return { ok: true, clone() { return this; } }; },
    URL, Promise, Map,
  };
  vm.runInNewContext(src, sandbox);
  assert.ok(listeners.install && listeners.activate && listeners.fetch);

  let waited;
  listeners.install({ waitUntil: (p) => { waited = p; } });
  await waited;
  assert.ok([...store.keys()].some((u) => u.endsWith('/m/app.js')));
  assert.ok(![...store.keys()].some((u) => /\/api\/|\/stream|login/.test(u)), 'vỏ giao diện không được chứa API');

  // yêu cầu API / SSE / đăng nhập / POST: service worker không can thiệp (không gọi respondWith)
  for (const [url, method] of [['http://x/api/cmd/sim-01', 'GET'], ['http://x/stream', 'GET'], ['http://x/login.html', 'GET'], ['http://x/m/app.js', 'POST']]) {
    let handled = false;
    listeners.fetch({ request: { url, method, mode: 'cors' }, respondWith: () => { handled = true; } });
    assert.equal(handled, false, `${method} ${url} không được cache`);
  }
  let handled = false;
  listeners.fetch({ request: { url: 'http://x/m/app.js', method: 'GET', mode: 'no-cors' }, respondWith: () => { handled = true; } });
  assert.equal(handled, true);
});

test('3D: tệp twin3d có đủ bộ phận và không còn số GPIO cứng', () => {
  const src = read('/twin3d.js');
  for (const k of ['sensor', 'ledR', 'ledG', 'strip', 'pump', 'fan', 'board', 'lcd', 'rain', 'buzzer', 'plant']) assert.match(src, new RegExp(`\\b${k}:`), k);
  assert.doesNotMatch(src, /GPIO\s*\d/);
});
