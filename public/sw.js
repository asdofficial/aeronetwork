'use strict';

const CACHE_PREFIX = 'aero-network-';
const CACHE_NAME = 'aero-network-v2.0.0';
const APP_SHELL = [
  '/',
  '/index.html',
  '/styles.css',
  '/js/signal.js',
  '/js/api.js',
  '/js/modals.js',
  '/js/charts.js',
  '/js/sensors.js',
  '/js/app.js',
  '/manifest.json',
  '/icon.svg'
];
const SHELL_SET = new Set(APP_SHELL);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
      .catch(() => {})
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // Never cache API responses or user snapshot photos
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/snapshots/')) {
    return;
  }

  // Only cache explicit app shell static assets
  const isShell = SHELL_SET.has(url.pathname) || /^\/icon-\d+\.png$/.test(url.pathname);
  if (!isShell) return;

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response && response.status === 200) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone).catch(() => {})).catch(() => {});
        }
        return response;
      })
      .catch(() =>
        caches.match(event.request).then((cached) => {
          if (cached) return cached;
          if (event.request.mode === 'navigate') {
            return caches.match('/index.html');
          }
          return Response.error();
        })
      )
  );
});
