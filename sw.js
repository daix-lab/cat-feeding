// オフラインでも開けるようにする(ネットがあれば最新を取り、なければ保存済みを使う)
const CACHE = "cat-feeding-v11";
const FILES = ["./", "index.html", "style.css", "app.js", "store.js", "firebase-config.js", "manifest.json", "icons/icon-192.png", "icons/icon-512.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  // 保存するのは、このアプリのファイルと Firebase の部品(gstatic)だけ。記録のやりとり・ログインは触らない
  const host = new URL(e.request.url).host;
  if (host !== location.host && host !== "www.gstatic.com") return;
  e.respondWith(
    fetch(e.request, { cache: "no-cache" }).then(res => { // ブラウザの古い控えを使わず、毎回最新か確かめる(版が混ざらないように)
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy));
      return res;
    }).catch(() => caches.match(e.request).then(r => r || caches.match("index.html")))
  );
});
