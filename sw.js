/* 스캔재고 서비스 워커 — 앱 화면만 핸드폰에 저장한다. 재고·CSV(API)는 절대 캐시하지 않는다.
   앱을 고치면 VERSION 을 올려야 핸드폰이 새 화면을 받는다. */
const VERSION = 'scanstock-v5';
const SHELL = ['스캔재고.html', 'gh_backend.js', 'stock_logic.js', 'xlsx_lite.js', 'itm_scan_decode.js', 'manifest.webmanifest', 'icon-180.png', 'icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.includes('/api/') || /\.(csv|xlsx)$/i.test(url.pathname)) return;
  /* 네트워크 우선 → 끊겼을 때만 저장본 (PC에서 고친 화면이 바로 반영되게) */
  e.respondWith(
    fetch(e.request).then(r => {
      if (r.ok) { const copy = r.clone(); caches.open(VERSION).then(c => c.put(e.request, copy)); }
      return r;
    }).catch(() => caches.match(e.request).then(m => m || caches.match('스캔재고.html')))
  );
});
