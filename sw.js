// Service Worker
//
// このアプリは外部リソースをひとつも読まないので、一式をキャッシュすれば
// そのままオフラインで動く。バージョンごとにキャッシュを分け、取得は
// キャッシュ優先にしてある（同じ版のファイルだけを組み合わせて確実に動かすため。
// 新旧のファイルが混ざった状態で起動するのを避けたい）。
//
// 更新は Service Worker の更新フローに任せる。新しい版が待機状態になったら
// ページ側へ知らせ、利用者が「更新」を押したときに skipWaiting して差し替える。
//
// バージョンはデプロイ時に GitHub Actions がコミット SHA へ置き換える
// （.github/workflows/pages.yml を参照）。sw.js のバイト列が変わらないと
// ブラウザは更新を検出しないので、ここを毎回変えるのが要点。
// 置き換えられていなければローカル開発とみなす。

const BUILD = '__BUILD_ID__';
const VERSION = BUILD.startsWith('__') ? 'dev' : BUILD;
const CACHE = `fireworks-${VERSION}`;

const ASSETS = [
  './',
  './index.html',
  './style.css',
  './manifest.webmanifest',
  './src/main.js',
  './src/particles.js',
  './src/shells.js',
  './src/atmosphere.js',
  './src/color.js',
  './src/renderer.js',
  './src/audio.js',
  './src/ui.js',
  './src/math.js',
  './src/pwa.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // cache: 'reload' で HTTP キャッシュを迂回し、必ず新しい実体を取りに行く
    await Promise.all(ASSETS.map(async (url) => {
      try {
        const res = await fetch(new Request(url, { cache: 'reload' }));
        if (res.ok) await cache.put(url, res);
      } catch (e) {
        // 1 つ取れなくてもインストール自体は続ける（次回の fetch で拾う）
      }
    }));
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys.filter((k) => k.startsWith('fireworks-') && k !== CACHE)
        .map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;

    try {
      const res = await fetch(req);
      if (res && res.ok && res.type === 'basic') cache.put(req, res.clone());
      return res;
    } catch (err) {
      // オフラインで未キャッシュのページを開こうとした場合はアプリの入口を返す
      if (req.mode === 'navigate') {
        const shell = await cache.match('./index.html');
        if (shell) return shell;
      }
      throw err;
    }
  })());
});

self.addEventListener('message', (event) => {
  if (event.data === 'skip-waiting') self.skipWaiting();
});
