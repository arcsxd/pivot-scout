// Service worker: deixa o app abrir sem internet.
// Ao publicar mudanças, aumente VERSION para os celulares pegarem a versão nova
// (e APP_VERSION em js/config.js, com uma entrada nova em js/changelog.js).
const VERSION = 'ps-v24';
const TILES = 'ps-tiles'; // mapa offline (js/tiles.js); fica entre versões // nunca reutilize um número já publicado
const SHELL = [
  './',
  'index.html',
  'painel.html',
  'admin.html',
  'styles.css',
  'manifest.webmanifest',
  'icons/icon.svg',
  'icons/sprite.svg',
  'images/hero-campo.webp',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'vendor/leaflet/leaflet.js',
  'vendor/leaflet/leaflet.css',
  'js/activity.js',
  'js/admin.js',
  'js/adminlib.js',
  'js/auth.js',
  'js/capture.js',
  'js/cloud.js',
  'js/cloudui.js',
  'js/config.js',
  'js/crypto.js',
  'js/export.js',
  'js/expiry.js',
  'js/changelog.js',
  'js/farms.js',
  'js/geo.js',
  'js/history.js',
  'js/github.js',
  'js/i18n.js',
  'js/kml.js',
  'js/mappick.js',
  'js/opmap.js',
  'js/tiles.js',
  'js/notify.js',
  'js/painel.js',
  'js/presence.js',
  'js/report.js',
  'js/settings.js',
  'js/store.js',
  'js/sync.js',
  'js/ui.js',
];

self.addEventListener('install', (e) => {
  // cache: 'reload' busca tudo de novo no servidor (ignora o cache HTTP do navegador).
  e.waitUntil(
    caches
      .open(VERSION)
      .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k !== TILES).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Satélite: usa o mapa offline baixado; o que não foi baixado vem da rede.
  if (url.hostname === 'server.arcgisonline.com' && url.pathname.includes('/World_Imagery/MapServer/tile/')) {
    e.respondWith(
      caches
        .open(TILES)
        .then((c) => c.match(req.url))
        .then((hit) => hit || fetch(req))
        .catch(() => Response.error()),
    );
    return;
  }
  // API do GitHub e mapas: sempre direto na rede.
  if (url.origin !== self.location.origin) return;

  // teams.json / admin.json: rede primeiro, cache se estiver sem internet.
  if (url.pathname.endsWith('.json')) {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(VERSION).then((c) => c.put(url.pathname, copy));
          }
          return res;
        })
        .catch(() => caches.match(url.pathname)),
    );
    return;
  }

  // Demais arquivos: responde do cache e atualiza em segundo plano.
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cached) => {
      const net = fetch(req, { cache: 'no-cache' })
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(VERSION).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => cached);
      return cached || net;
    }),
  );
});

// Clique na notificação: volta para o painel aberto ou abre um novo.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = e.notification.data?.url || new URL('painel.html', self.registration.scope).href;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const open = list.find((c) => c.url.includes('painel.html'));
      return open ? open.focus() : self.clients.openWindow(url);
    }),
  );
});
