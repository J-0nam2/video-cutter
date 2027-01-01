// 오프라인 사용
// - 앱 파일(index.html, app.js 등): 인터넷이 되면 항상 새로 받고, 안 되면 저장해 둔 것 사용 → 고쳐 올리면 바로 반영
// - 처리 엔진(vendor/, 약 32MB): 바뀌지 않으므로 저장해 둔 것을 먼저 사용 → 두 번째부터는 바로 열림
const CACHE = 'video-cutter-v2';
const APP = ['./', 'index.html', 'app.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'THIRD_PARTY.md'];
const VENDOR = ['vendor/ffmpeg/index.js', 'vendor/ffmpeg/classes.js', 'vendor/ffmpeg/const.js', 'vendor/ffmpeg/errors.js', 'vendor/ffmpeg/types.js', 'vendor/ffmpeg/utils.js', 'vendor/ffmpeg/worker.js',
  'vendor/util/index.js', 'vendor/util/const.js', 'vendor/util/errors.js', 'vendor/util/types.js',
  'vendor/core/ffmpeg-core.js', 'vendor/core/ffmpeg-core.wasm'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll([...APP, ...VENDOR])).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.includes('/vendor/')) {
    e.respondWith(caches.match(e.request).then(r => r || fetch(e.request).then(res => { const c = res.clone(); caches.open(CACHE).then(x => x.put(e.request, c)); return res; })));
    return;
  }
  e.respondWith(fetch(e.request).then(res => { const c = res.clone(); caches.open(CACHE).then(x => x.put(e.request, c)); return res; })
    .catch(() => caches.match(e.request, { ignoreSearch: true })));
});
