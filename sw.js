// 설치형 웹앱(PWA)용 서비스 워커.
// - 앱 껍데기(HTML/CSS/JS/아이콘)는 네트워크 우선으로 캐시한다.
//   새 배포가 바로 반영되고, 오프라인일 때만 캐시된 껍데기로 열린다.
// - 악보 이미지(Supabase Storage 서명 URL)는 캐시 우선으로 따로 보관한다.
//   서명 토큰이 매번 바뀌므로 쿼리를 뺀 경로를 캐시 키로 쓴다.
//   프로젝트를 열면 앱이 악보를 미리 받아두므로, 네트워크가 끊겨도
//   곡을 넘기며 볼 수 있다.

const CACHE = 'joyfulsound-shell-v3';
const SHEET_CACHE = 'joyfulsound-sheets-v1';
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
      .then((keys) => Promise.all(
        keys.filter((k) => k !== CACHE && k !== SHEET_CACHE).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

function isSheetImage(url) {
  return url.pathname.includes('/storage/v1/object/sign/sheets/') ||
    url.pathname.includes('/storage/v1/object/public/sheets/');
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);

  // 악보 이미지: 캐시 우선. 토큰이 바뀌어도 같은 악보면 캐시에서 나온다.
  if (isSheetImage(url)) {
    const key = url.origin + url.pathname;
    event.respondWith(
      caches.open(SHEET_CACHE).then((cache) =>
        cache.match(key).then((cached) => {
          if (cached) return cached;
          return fetch(event.request).then((response) => {
            if (response.ok || response.type === 'opaque') {
              cache.put(key, response.clone());
            }
            return response;
          });
        })
      )
    );
    return;
  }

  // 같은 출처의 GET만 다룬다. Supabase API 등 그 외 외부 요청은 그대로 통과.
  if (url.origin !== self.location.origin) return;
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
