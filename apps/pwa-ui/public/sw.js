// Leash Scoped PWA Service Worker
// Registered with { scope: APP_BASE } so it works at `/` or any subpath.

// Keep these in sync with apps/pwa-ui/src/lib/pwa-theme.ts.
const THEME_DB_NAME = "leash-pwa";
const THEME_STORE_NAME = "theme";
const THEME_RECORD_KEY = "resolved";

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function readTheme() {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === "undefined") {
        resolve("sable");
        return;
      }
      const open = indexedDB.open(THEME_DB_NAME, 1);
      open.onupgradeneeded = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains(THEME_STORE_NAME)) db.createObjectStore(THEME_STORE_NAME);
      };
      open.onerror = () => resolve("sable");
      open.onblocked = () => resolve("sable");
      open.onsuccess = () => {
        const db = open.result;
        const finish = (theme) => {
          try {
            db.close();
          } catch {
            // closing a connection can fail if it was already closed
          }
          resolve(theme);
        };
        try {
          const req = db.transaction(THEME_STORE_NAME, "readonly").objectStore(THEME_STORE_NAME).get(THEME_RECORD_KEY);
          req.onsuccess = () => finish(req.result === "black-and-tan" ? "black-and-tan" : "sable");
          req.onerror = () => finish("sable");
        } catch {
          finish("sable");
        }
      };
    } catch {
      resolve("sable");
    }
  });
}

function notificationIcon(theme) {
  return `./icons/${theme === "black-and-tan" ? "black-and-tan" : "sable"}/icon-192x192.png`;
}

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
      : "Leash";
  const body =
    typeof payload.body === "string" && payload.body.trim().length > 0
      ? payload.body
      : "New activity from your coding agents.";
  const tag =
    typeof payload.tag === "string" && payload.tag.trim().length > 0
      ? payload.tag
      : "leash:event";
  const url = typeof payload.url === "string" ? payload.url : "";
  const session_id = typeof payload.session_id === "string" ? payload.session_id : null;

  // iOS 16.4+ Safari Web Push requires ALWAYS calling showNotification inside push waitUntil.
  event.waitUntil(
    readTheme().then((theme) => {
      const icon = notificationIcon(theme);
      return self.registration.showNotification(title, {
        body,
        tag,
        icon,
        badge: icon,
        data: { url, session_id },
      });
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
            type: "leash:navigate",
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
