// Service worker do Comprovante de Entrega — modo offline do celular
// do caminhão.
//
// Regras:
// - A casca do app (HTML/JS/CSS/logo/ícones) fica em cache versionado:
//   o site abre sem internet depois da primeira abertura online.
// - Navegação: rede primeiro (atualização chega ao sincronizar na
//   empresa), cache como reserva quando está sem sinal.
// - /api/* e /oauth/* NUNCA são cacheados: comprovante e PIN sempre
//   falam com o servidor de verdade. A fila de comprovantes pendentes
//   vive no IndexedDB (client/offline.js) — atualizar o service
//   worker não toca nela.
// - Para publicar uma versão nova da casca, suba o número da versão.
const VERSION = "v1";
const CACHE = `comprovante-entrega-${VERSION}`;
const FONT_CACHE = "comprovante-entrega-fontes-v1";
const SHELL = [
  "/",
  "/index.html",
  "/app.js",
  "/offline.js",
  "/styles.css",
  "/logo.png",
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
  "/maskable-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE && key !== FONT_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);

  // API e OAuth: sempre rede, nunca cache.
  if (url.origin === self.location.origin &&
      (url.pathname.startsWith("/api/") || url.pathname.startsWith("/oauth/"))) {
    return;
  }

  // Fonte (Sora): cache primeiro, para a tela abrir igual offline.
  if (url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com") {
    event.respondWith(
      caches.open(FONT_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        const response = await fetch(request);
        if (response.ok) cache.put(request, response.clone());
        return response;
      }),
    );
    return;
  }

  if (url.origin !== self.location.origin) return;

  // Navegação: rede primeiro, casca em cache sem sinal.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put("/index.html", copy));
          }
          return response;
        })
        .catch(async () => {
          const cache = await caches.open(CACHE);
          return (await cache.match("/index.html")) || (await cache.match("/"));
        }),
    );
    return;
  }

  // Estáticos da casca: cache na hora, atualização em segundo plano.
  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(request, { ignoreSearch: true });
      const network = fetch(request)
        .then((response) => {
          if (response.ok) cache.put(request, response.clone());
          return response;
        })
        .catch(() => cached);
      return cached || network;
    }),
  );
});
