/* Tayek service worker: app shell cache + Android share target. */
const CACHE = 'tayek-v1';
const SHELL = ['./', 'index.html', 'theme.css', 'app.css', 'app.js', 'logo.svg', 'manifest.webmanifest', 'icons/icon-192.png'];

self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('tayek', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('inbox', { keyPath: 'id', autoIncrement: true }); r.result.createObjectStore('thumbs'); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function saveShared(files) {
  const d = await db();
  await new Promise((res, rej) => {
    const tx = d.transaction('inbox', 'readwrite');
    files.forEach((f) => tx.objectStore('inbox').add({ blob: f, ts: Date.now() }));
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      try {
        const form = await e.request.formData();
        const files = form.getAll('photos').filter((f) => f && f.size && String(f.type).startsWith('image/'));
        if (files.length) await saveShared(files);
      } catch (err) { /* fall through to the app; nothing was saved */ }
      return Response.redirect('./?shared=1', 303);
    })());
    return;
  }
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // network first so updates arrive; cache as the offline fallback
  e.respondWith(fetch(e.request).then((r) => { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return r; }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('index.html'))));
});
