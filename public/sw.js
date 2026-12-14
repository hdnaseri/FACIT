
const CACHE_NAME = 'facit-cache-v15.0.16';
const PERSISTENT_CACHE_PREFIXES = ['facit-pronunciation-audio-'];
const DEBUG = false;
const URLS_TO_CACHE = [
  '/',
  'index.html',
  'manifest.json',
  'tailwind.css',
  'api-utils-v2.js',
  'vendor/fontawesome/css/all.min.css',
  // 🚀 MEMORY FIX (مرحله ۶): قبلاً هر سه فرمت woff2/woff/ttf برای هر فونت کش می‌شد
  // (۹ فایل). امروز همه‌ی مرورگرها (از جمله سافاری آیفون) از woff2 پشتیبانی می‌کنن
  // و مرورگر هیچ‌وقت سراغ فرمت‌های پایین‌تر (woff/ttf) نمی‌ره، پس نگه‌داشتنشون در
  // Cache Storage فقط فضای اضافه (~۲ برابر) روی دستگاه اشغال می‌کرد بدون این‌که
  // هیچ‌وقت استفاده بشه. اگر یک مرورگر خیلی قدیمی این فایل‌ها رو خواست، همچنان از
  // شبکه fetch و کش می‌شن (طبق منطق موجود در بخش «font-awesome» پایین‌تر).
  'vendor/fontawesome/webfonts/fa-brands-400.woff2',
  'vendor/fontawesome/webfonts/fa-regular-400.woff2',
  'vendor/fontawesome/webfonts/fa-solid-900.woff2',
  'vendor/chartjs/chart.umd.min.js',
  'vendor/firebase-bundle.js',
  'icons/FACIT.png',
  'icons/icon-192x192.png',
  'icons/icon-512x512.png'
];

// Install a service worker
self.addEventListener('install', event => {
  if (DEBUG) console.log('🔧 Service Worker installing, cache:', CACHE_NAME);
  
  // Perform install steps
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => {
        if (DEBUG) console.log('📦 Opened cache:', CACHE_NAME);
        return Promise.all(URLS_TO_CACHE.map(u => cache.add(u).catch(() => {})));
      })
  );
  // NOTE: intentionally NOT calling self.skipWaiting() here anymore. Forcing
  // immediate activation meant any spuriously "new" sw.js (e.g. a CDN edge
  // node returning byte-different-but-functionally-identical content) would
  // take over every open tab mid-session via clients.claim() below, firing
  // controllerchange and forcing an immediate reload — which, since the app
  // also force-checks for updates on every load, could loop until the CDN
  // settled. Leaving this out means an update just waits (standard SW
  // lifecycle) and only takes control on the next natural full page load,
  // instead of yanking the rug out from under an in-progress session.
  // The page can still request an immediate update via the existing
  // 'SKIP_WAITING' postMessage handler below if that's ever genuinely needed.
});

// Cache and return requests
self.addEventListener('fetch', event => {
  const req = event.request;
  const url = req.url;
  if (req.method !== 'GET') {
    event.respondWith(fetch(req));
    return;
  }
  const pathName = (() => {
    try {
      return new URL(url).pathname;
    } catch {
      return '';
    }
  })();
  const isSameOrigin = (() => {
    try {
      return new URL(url).origin === self.location.origin;
    } catch {
      return false;
    }
  })();

  if (!isSameOrigin) return;

  // Never cache version.json or sw.js; they control update logic.
  if (isSameOrigin && (pathName === '/version.json' || pathName === '/sw.js')) {
    event.respondWith(fetch(req));
    return;
  }

  // Never cache Firebase/Google API calls (auth tokens, firestore, etc.)
  if (
    url.includes('firestore.googleapis.com') ||
    url.includes('identitytoolkit.googleapis.com') ||
    url.includes('securetoken.googleapis.com') ||
    url.includes('firebaseinstallations.googleapis.com') ||
    url.includes('/__/')
  ) {
    event.respondWith(fetch(req));
    return;
  }

  // Cache-first with background refresh for FontAwesome assets
  if (url.includes('fontawesome') || url.includes('font-awesome')) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(req);

      const fetchPromise = fetch(req).then(res => {
        if (res && (res.ok || res.type === 'opaque') && req.method === 'GET') {
          cache.put(req, res.clone());
        }
        return res;
      });

      if (cached) {
        event.waitUntil(fetchPromise.catch(() => {}));
        return cached;
      }

      return fetchPromise;
    })());
    return;
  }

  // Network-first for navigations/HTML to ensure UI updates
  const accept = req.headers.get('accept') || '';
  if (req.mode === 'navigate' || accept.includes('text/html')) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        const res = await fetch(req);
        if (res && res.ok) {
          cache.put('index.html', res.clone());
        }
        return res;
      } catch (e) {
        const cached = (await cache.match('index.html')) || (await cache.match('/'));
        if (cached) return cached;
        throw e;
      }
    })());
    return;
  }

  // Cache-first for other requests (static assets, APIs fallback)
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const hasSearch = (() => {
      try { return Boolean(new URL(url).search); } catch { return false; }
    })();
    const cached = isSameOrigin
      ? (await cache.match(req)) || (await cache.match(req, { ignoreSearch: true }))
      : await cache.match(req);

    const fetchPromise = fetch(req).then(res => {
      if (res && (res.ok || res.type === 'opaque') && req.method === 'GET') {
        let cacheKey = req;
        if (isSameOrigin && !hasSearch) {
          try {
            const u = new URL(req.url);
            cacheKey = new Request(u.origin + u.pathname, { method: 'GET' });
          } catch {
          }
        }
        cache.put(cacheKey, res.clone());
      }
      return res;
    });

    if (cached) {
      event.waitUntil(fetchPromise.catch(() => {}));
      return cached;
    }

    return fetchPromise;
  })());
});

// Update a service worker - حذف تمام کش‌های قدیمی
self.addEventListener('activate', event => {
  if (DEBUG) console.log('🚀 Service Worker activating, current cache:', CACHE_NAME);
  
  event.waitUntil(
    caches.keys().then(cacheNames => {
      if (DEBUG) console.log('📋 Found caches:', cacheNames);
      
      return Promise.all(
        cacheNames.map(cacheName => {
          // حذف کش‌های قدیمی اپ، ولی حفظ کش دائمی فایل‌های صوتی تلفظ
          if (
            cacheName !== CACHE_NAME &&
            !PERSISTENT_CACHE_PREFIXES.some(prefix => cacheName.startsWith(prefix))
          ) {
            if (DEBUG) console.log('🗑️ Deleting old cache:', cacheName);
            return caches.delete(cacheName);
          }
          if (DEBUG) console.log('✅ Keeping cache:', cacheName);
        })
      );
    }).then(() => {
      if (DEBUG) console.log('✅ All old caches deleted, claiming clients');
      // Take control of all pages immediately
      return self.clients.claim();
    })
  );
});

// Listen for skip waiting message from the page
self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    if (DEBUG) console.log('⏭️ Skip waiting message received');
    self.skipWaiting();
  }
});

