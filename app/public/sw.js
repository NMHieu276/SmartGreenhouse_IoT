// Service worker của trang điều hành trên máy tính (phạm vi "/"): chỉ lưu "vỏ" giao diện để mở nhanh.
// KHÔNG bao giờ lưu /api/*, /stream hay trang đăng nhập: số liệu và lệnh luôn lấy trực tiếp từ máy chủ.
// Trang /m/ có service worker riêng (public/m/sw.js, phạm vi /m/) và được ưu tiên cho các địa chỉ dưới /m/.
const CACHE = 'ghs-d-v6';
const SHELL = [
  '/', '/dashboard.js', '/dashboard.css', '/manifest.webmanifest', '/m/icons/icon.svg', '/m/icons/icon-192.png',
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
  if (url.pathname.startsWith('/m/') && !url.pathname.startsWith('/m/icons/')) return; // phần còn lại của /m/ do service worker /m/ lo

  if (req.mode === 'navigate') {
    if (url.pathname !== '/') return; // chỉ trang điều hành mới có bản dự phòng khi mất mạng
    event.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (res.ok && !res.redirected) (await caches.open(CACHE)).put('/', res.clone());
        return res;
      } catch {
        return (await caches.match('/')) || Response.error();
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
