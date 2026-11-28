// Agent Sentinel Scoped PWA Service Worker
// Registered with { scope: APP_BASE } so it works at `/` or any subpath.

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      try {
        payload = { body: event.data.text() };
      } catch {
        payload = {};
      }
    }
  }

  const title =
    typeof payload.title === "string" && payload.title.trim().length > 0
      ? payload.title
      : "Agent Sentinel";
  const body =
    typeof payload.body === "string" && payload.body.trim().length > 0
      ? payload.body
      : "New activity from your coding agents.";
  const tag =
    typeof payload.tag === "string" && payload.tag.trim().length > 0
      ? payload.tag
      : "sentinel:event";
  const url = typeof payload.url === "string" ? payload.url : "";
  const session_id = typeof payload.session_id === "string" ? payload.session_id : null;

  // iOS 16.4+ Safari Web Push requires ALWAYS calling showNotification inside push waitUntil.
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      icon: "./icons/icon-192.png",
      badge: "./icons/icon-192.png",
      data: { url, session_id },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const url = typeof data.url === "string" ? data.url : "";
  const session_id = typeof data.session_id === "string" ? data.session_id : null;
  const scope = self.registration.scope;

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url && client.url.startsWith(scope)) {
          client.postMessage({
            type: "sentinel:navigate",
            url,
            session_id,
          });
          if ("focus" in client) {
            return client.focus();
          }
          return;
        }
      }
      const normalizedUrl = url.startsWith("/") ? url.slice(1) : url;
      const targetUrl = normalizedUrl ? `${scope}${normalizedUrl}` : scope;
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    }),
  );
});
