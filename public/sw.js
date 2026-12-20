// Agent HQ service worker: shows phone alerts. It doesn't cache or touch page loads.
// Each push carries {title, body, url, tag}, encrypted for this browser by the Worker (src/index.js).
// If a push arrives empty, it asks the HQ for the newest alert instead.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    let msg = null;
    try {
      msg = event.data ? event.data.json() : null;
    } catch {
      msg = null;
    }
    if (!msg) {
      try {
        const res = await fetch("/api/push/latest", { credentials: "same-origin", cache: "no-store" });
        if (res.ok) msg = await res.json();
      } catch {
        // offline or logged out: fall through to the plain alert
      }
    }
    msg = msg || {};
    const url = typeof msg.url === "string" && msg.url.startsWith("/") && !msg.url.startsWith("//") ? msg.url : "/";
    await self.registration.showNotification(String(msg.title || "Agent HQ"), {
      body: String(msg.body || "An agent needs you. Open the HQ."),
      tag: String(msg.tag || "hq"),
      renotify: true,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      data: { url },
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || "/", self.location.origin);
  if (url.origin !== self.location.origin) return;
  event.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const page = url.pathname === "/approve.html"; // the phone's approval page: load it rather than open a card
    for (const c of open) {
      if (new URL(c.url).origin !== url.origin || !("focus" in c)) continue;
      if (page && "navigate" in c) {
        try {
          const moved = await c.navigate(url.href);
          return (moved || c).focus();
        } catch {
          // not controlled by this worker yet: tell the page instead
        }
      }
      c.postMessage({ type: "open-agent", url: url.pathname + url.search });
      return c.focus();
    }
    return self.clients.openWindow(url.href);
  })());
});
