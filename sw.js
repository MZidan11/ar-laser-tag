// AR Laser Tag – offline support. Keeps the game and its libraries on the phone after the first visit.
// The game files are fetched fresh when online (so updates arrive) and served from the phone when offline.
// Libraries from the CDNs have fixed version numbers, so they are kept and served from the phone.
// The AI model itself is stored by vision.js; multiplayer still needs the internet.
const SHELL = 'arlt-shell-v11', LIBS = 'arlt-libs-v1', KEEP = [SHELL, LIBS, 'arlt-models-v1'];
const FILES = ['./', 'index.html', 'vision.js', 'game.js', 'app.js', 'manifest.webmanifest', 'icon.svg', 'icon-maskable.svg'];
const LIB_HOSTS = ['cdn.jsdelivr.net', 'unpkg.com', 'fonts.googleapis.com', 'fonts.gstatic.com', 'storage.googleapis.com'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => !KEEP.includes(k)).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === location.origin) { e.respondWith(fresh(req)); return; }
  if (LIB_HOSTS.includes(url.hostname)) e.respondWith(kept(req));
});
async function fresh(req) {
  const c = await caches.open(SHELL);
  try {
    const r = await fetch(req);
    if (r.ok) c.put(req, r.clone()).catch(() => {});
    return r;
  } catch (err) {
    return (await c.match(req, { ignoreSearch: true })) || (req.mode === 'navigate' ? c.match('index.html') : Response.error());
  }
}
async function kept(req) {
  const c = await caches.open(LIBS), hit = await c.match(req);
  if (hit) return hit;
  const r = await fetch(req);
  if (r.ok || r.type === 'opaque') c.put(req, r.clone()).catch(() => {});
  return r;
}
