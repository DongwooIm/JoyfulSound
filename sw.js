// 설치형 웹앱(PWA)용 서비스 워커.
// 앱 껍데기(HTML/CSS/JS/아이콘)만 캐시하고, Supabase API·악보 파일은
// 네트워크로만 가져온다. 코드는 네트워크 우선이라 새 배포가 바로 반영되고,
// 오프라인일 때만 캐시된 껍데기로 앱이 열린다.

const CACHE = 'joyfulsound-shell-v2';
const SHELL = [
  './',
  'index.html',
  'css/styles.css',
  'js/config.js',
  'js/store.js',
  'js/supabase-store.js',
  'js/app.js',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // 같은 출처의 GET만 다룬다. Supabase 등 외부 요청은 그대로 통과.
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  event.respondWith(
    fetch(event.request, { cache: 'no-cache' })
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true }))
  );
});
