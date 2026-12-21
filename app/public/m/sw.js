// Service worker của app Nhà kính IoT: chỉ lưu "vỏ" giao diện để mở nhanh và mở được khi mất mạng.
// KHÔNG bao giờ lưu /api/*, /stream hay trang đăng nhập: số liệu và lệnh luôn lấy trực tiếp từ máy chủ.
const CACHE = 'ghs-m-v6';
const SHELL = [
  '/m/', '/m/app.js', '/m/app.css', '/m/manifest.webmanifest', '/m/icons/icon.svg', '/m/icons/icon-192.png',
  '/ui-state.js', '/twin3d.js', '/export-ui.js',
  '/vendor/three/three.module.js', '/vendor/three/three.core.js', '/vendor/three/OrbitControls.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.allSettled(SHELL.map((u) => cache.add(new Request(u, { cache: 'reload' }))));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/stream' || url.pathname.startsWith('/login')) return;

  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (res.ok) (await caches.open(CACHE)).put('/m/', res.clone());
        return res;
      } catch {
        return (await caches.match('/m/')) || Response.error();
      }
    })());
    return;
  }

  // Tệp tĩnh: trả bản đã lưu ngay, đồng thời cập nhật bản mới ở nền.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req);
    const refresh = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()); return res; }).catch(() => null);
    return hit || (await refresh) || Response.error();
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = all.find((c) => c.url.includes('/m/'));
    if (open) return open.focus();
    return self.clients.openWindow('/m/');
  })());
});
