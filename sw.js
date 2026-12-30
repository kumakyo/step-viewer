// オフラインでも起動できるように、アプリのファイルを手元に保存しておく。
// ・vendor/ (CAD を読む仕組みと 3D 表示。約 9 MB、版が変わらない限り同じ中身) は、保存済みのものをそのまま使う
// ・それ以外は、まずネットワークから取り、3 秒で取れなければ保存済みのものを使う
//   (新しい版を出したとき、古い画面と新しい部品が混ざらないようにするため)
const SHELL = "shell-v1";
const VENDOR = "vendor-occt-0.0.23-three-0.188.0";

const SHELL_FILES = [
  "./",
  "styles.css",
  "manifest.webmanifest",
  "js/main.js",
  "js/colors.js",
  "js/config.js",
  "js/engine.js",
  "js/exporters.js",
  "js/store.js",
  "js/viewer3d.js",
  "worker.js",
  "samples/gear-pump.step",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "privacy.html",
  "licenses.html",
];

const VENDOR_FILES = [
  "vendor/occt/occt-import-js.js",
  "vendor/occt/occt-import-js.wasm",
  "vendor/occt/license.occt-import-js.txt",
  "vendor/occt/license.occt.txt",
  "vendor/occt/license.occt-exception.txt",
  "vendor/three/three.module.js",
  "vendor/three/three.core.js",
  "vendor/three/OrbitControls.js",
  "vendor/three/LICENSE.txt",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const [shell, vendor] = await Promise.all([caches.open(SHELL), caches.open(VENDOR)]);
      await Promise.all([shell.addAll(SHELL_FILES), vendor.addAll(VENDOR_FILES)]);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name !== SHELL && name !== VENDOR) await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  );
});

async function vendorFirst(request) {
  const cached = await caches.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) (await caches.open(VENDOR)).put(request, response.clone());
  return response;
}

async function networkFirst(request) {
  const cache = await caches.open(SHELL);
  // 画面そのものは、?open= などが付いていても同じファイル
  const key = request.mode === "navigate" ? new URL("./", self.registration.scope).href : request;
  try {
    const response = await Promise.race([
      // ブラウザの一時保存 (配信元の指定で 10 分) を使わず、毎回サーバーに新しい版がないか確かめる
      // (画面そのものの要求は作り直せないので、URL から作る)
      fetch(request.mode === "navigate" ? request.url : request, { cache: "no-cache" }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 3000)),
    ]);
    if (response.ok) cache.put(key, response.clone());
    return response;
  } catch (error) {
    const cached = await cache.match(key);
    if (cached) return cached;
    throw error;
  }
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  if (!url.href.startsWith(self.registration.scope)) return;
  event.respondWith(url.pathname.includes("/vendor/") ? vendorFirst(request) : networkFirst(request));
});
