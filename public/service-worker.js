/*
 * Aviator Simulation Console — service worker
 *
 * Scope and safety rules, in order of importance:
 *
 * 1. NEVER cache API responses. Every /api/* request is authenticated and
 *    user-scoped. Caching one would serve user A's balance, transactions or
 *    session state to whoever loads the app next on that device profile. The
 *    worker therefore refuses to touch /api/* entirely and lets it hit the
 *    network, so a stale cached response can never masquerade as live state.
 *
 * 2. Never cache cross-origin requests. Supabase auth tokens and any token
 *    exchange travel on these; they are deliberately left alone.
 *
 * 3. Only static, versioned app-shell assets are precached: HTML, CSS, JS and
 *    icons. Those contain no user data.
 *
 * 4. Navigation falls back to the cached shell ONLY when offline. When the
 *    network is reachable, HTML is always fetched fresh so a deploy is picked up
 *    immediately rather than after a cache expiry.
 *
 * 5. The cache name carries the build version. Activating a new worker deletes
 *    every previous cache, so there is no unbounded growth and no stale mix of
 *    old and new assets.
 */

const VERSION = "v1";
const STATIC_CACHE = `aviator-static-${VERSION}`;
const SHELL_URL = "/";
const OFFLINE_URL = "/offline.html";

// The app shell. Deliberately small: everything here is public and user-agnostic.
const PRECACHE = [
  SHELL_URL,
  OFFLINE_URL,
  "/styles.css",
  "/app.js",
  "/auth.js",
  "/supabase-state.js",
  "/startup.js",
  "/pwa.js",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/maskable-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(STATIC_CACHE);
      // addAll rejects the whole install if any single asset 404s, which would
      // leave the app permanently uninstallable. Add individually so one bad
      // entry cannot take the service worker down with it.
      await Promise.all(
        PRECACHE.map((url) =>
          cache.add(new Request(url, { cache: "reload" })).catch(() => {
            /* a missing optional asset must not block installation */
          })
        )
      );
      // Take over as soon as installation completes; the page shows an update
      // notice rather than reloading underneath the user.
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      // Drop every cache from a previous version.
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith("aviator-static-") && name !== STATIC_CACHE)
          .map((name) => caches.delete(name))
      );
      await self.clients.claim();
    })()
  );
});

/** True for anything that must never be served from cache. */
function isUncacheable(url) {
  if (url.origin !== self.location.origin) return true;           // cross-origin (Supabase, fonts)
  if (url.pathname.startsWith("/api/")) return true;             // authenticated, user-scoped
  if (url.pathname.startsWith("/.well-known/")) return true;
  return false;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;

  // Only GET is cacheable at all. Commands are POSTs; never intercept them.
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (isUncacheable(url)) return; // straight to network, untouched

  // Navigations: network-first so a new deploy is picked up immediately, with
  // the cached shell as an offline-only fallback.
  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(request);
          const cache = await caches.open(STATIC_CACHE);
          cache.put(SHELL_URL, fresh.clone()).catch(() => {});
          return fresh;
        } catch {
          const cache = await caches.open(STATIC_CACHE);
          return (
            (await cache.match(SHELL_URL)) ||
            (await cache.match(OFFLINE_URL)) ||
            new Response("Offline", { status: 503, headers: { "content-type": "text/plain" } })
          );
        }
      })()
    );
    return;
  }

  // Static assets: cache-first, then network, refreshing the cached copy.
  event.respondWith(
    (async () => {
      const cache = await caches.open(STATIC_CACHE);
      const cached = await cache.match(request);
      if (cached) return cached;
      try {
        const fresh = await fetch(request);
        if (fresh.ok && fresh.type === "basic") cache.put(request, fresh.clone()).catch(() => {});
        return fresh;
      } catch {
        return new Response("", { status: 504, statusText: "Offline" });
      }
    })()
  );
});

// The page asks the worker to activate an update once the user accepts it.
self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});
