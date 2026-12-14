// Service worker : l'app fonctionne hors ligne après la 1re ouverture.
const VERSION = 'scantax-2026-12-14.4';
const APP_FILES = [
  './', 'index.html', 'styles.css', 'icons.js', 'app.js', 'ocr.js', 'manifest.webmanifest',
  'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png',
];
// version.json n'est jamais mis en cache : il sert à détecter les mises à jour

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(APP_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== VERSION && k !== 'scantax-cdn').map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Bibliothèques (OCR, ZIP) : mises en cache après le 1er téléchargement
  if (url.hostname === 'cdn.jsdelivr.net' || url.hostname.endsWith('unpkg.com')) {
    e.respondWith(
      caches.open('scantax-cdn').then(async c => {
        const hit = await c.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) c.put(req, res.clone());
        return res;
      })
    );
    return;
  }

  // Fichiers de l'app : réseau d'abord (pour recevoir les mises à jour), cache si hors ligne
  if (url.origin === self.location.origin) {
    if (url.pathname.endsWith('/version.json')) return;
    e.respondWith(
      fetch(req, { cache: 'no-cache' }) // toujours vérifier auprès du serveur s'il y a du nouveau
        .then(res => {
          if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); }
          return res;
        })
        .catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match('index.html')))
    );
  }
});
