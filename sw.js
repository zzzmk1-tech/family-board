// 가족 보드 - 서비스 워커
// 1) 앱 화면 파일을 기억해 두었다가 빨리 열어요 (서버 요청은 기억하지 않아요)
// 2) Firebase 알림을 받아서 알림창에 보여주고, 누르면 그 메뉴를 열어요
//
// 화면 파일을 고치면 아래 VERSION 숫자를 올려 주세요. 그래야 새 파일로 바뀌어요.
// (깃허브 페이지 배포가 실패하면 파일을 한 번 더 올리면 다시 배포돼요)
const VERSION = 'fb-1.4.6';
const FILES = [
  './', 'index.html', 'manifest.json', 'css/app.css', 'icons/icon.svg', 'icons/icon-192.png', 'icons/badge-96.png',
  'js/api.js', 'js/app.js', 'js/config.js', 'js/events.js', 'js/icons.js', 'js/import.js', 'js/lunar.js', 'js/menu.js', 'js/photo.js', 'js/push.js',
  'js/state.js', 'js/theme.js', 'js/ui.js',
  'js/views/approve.js', 'js/views/budget.js', 'js/views/calendar.js', 'js/views/chat.js', 'js/views/home.js',
  'js/views/missions.js', 'js/views/settings-notify.js', 'js/views/settings.js', 'js/views/wiki.js', 'js/views/stamps.js', 'js/views/grade.js',
];

self.addEventListener('install', (e) => {
  // cache: 'reload' = 브라우저가 잠깐 기억해 둔 예전 파일 말고 깃허브에서 새로 받아요
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// 같은 주소의 화면 파일만: 기억해 둔 파일로 바로 열어요.
// 새 파일은 VERSION을 올리면 새 서비스 워커가 한꺼번에 받아요 (그래서 열 때마다 파일 29개를 다시 받지 않아요)
// 첫 화면(index)만은 뒤에서 새로 받아 둬요. 기억해 둔 게 없으면 인터넷에서 받고, 그것도 안 되면 첫 화면
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (e.request.mode !== 'navigate') {
    e.respondWith(caches.match(e.request, { ignoreSearch: true, cacheName: VERSION }).then((hit) => hit || fetch(e.request).then((res) => {
      if (res.ok) { const copy = res.clone(); e.waitUntil(caches.open(VERSION).then((c) => c.put(e.request, copy))); }
      return res;
    })));
    return;
  }
  let saved = Promise.resolve();
  const net = fetch(e.request).then((res) => {
    if (res.ok) { const copy = res.clone(); saved = caches.open(VERSION).then((c) => c.put(e.request, copy)); }
    return res;
  });
  e.waitUntil(net.then(() => saved, () => {}).catch(() => {}));
  e.respondWith(caches.match(e.request, { ignoreSearch: true, cacheName: VERSION })
    .then((hit) => hit || net.catch(() => caches.match('index.html', { cacheName: VERSION }))));
});

/* ---------- 알림 ---------- */
// 서버(Notify.gs)는 data 메시지 { title, body, url, tag } 로 보내요.
self.addEventListener('push', (e) => {
  let d = {};
  try { const j = e.data ? e.data.json() : {}; d = j.data || j.notification || j; } catch (err) { d = { title: '가족 보드', body: e.data ? e.data.text() : '' }; }
  const title = d.title || '가족 보드';
  const opts = {
    body: d.body || '', tag: d.tag || undefined, renotify: !!d.tag,
    // 안드로이드는 SVG를 못 써서 PNG예요. badge = 상태 표시줄의 작은 흰 아이콘
    icon: 'icons/icon-192.png', badge: 'icons/badge-96.png', data: { url: d.url || '#home' },
  };
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    const visible = list.some((c) => c.visibilityState === 'visible');
    list.forEach((c) => c.postMessage({ type: 'push', data: d }));
    // 앱을 보고 있으면 소리 없이
    return self.registration.showNotification(title, visible ? { ...opts, silent: true } : opts);
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const hash = (e.notification.data && e.notification.data.url) || '#home';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    const c = list.find((x) => x.url.startsWith(self.registration.scope));
    if (c) { c.postMessage({ type: 'go', url: hash }); return c.focus(); }
    return self.clients.openWindow(self.registration.scope + hash);
  }));
});
