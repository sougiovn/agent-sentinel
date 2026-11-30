import type { Platform } from "@sentinel/ui-kit/platform";
import { APP_BASE, api, localDaemonTarget, setLocalToken } from "./lib/api";
import {
  getExistingPushSubscription,
  isWebPushSupported,
  subscribeToWebPush,
  unsubscribeFromWebPush,
} from "./lib/push";

export const platform: Platform = {
  kind: "pwa",
  localDaemon: localDaemonTarget,
  basePath: APP_BASE,
  setToken: setLocalToken,
  openExternal(url) {
    window.open(url, "_blank", "noopener");
  },
  copyText: (text) => navigator.clipboard.writeText(text),
  // sw.js posts this when a push notification is tapped while the app is open.
  onNavigate(handler) {
    const sw = navigator.serviceWorker;
    if (!sw) return () => {};
    const onMessage = (ev: MessageEvent) => {
      const data = ev.data as { type?: string; url?: string; session_id?: string | null } | null;
      if (data?.type === "sentinel:navigate") handler(data.url ?? "", data.session_id ?? null);
    };
    sw.addEventListener("message", onMessage);
    return () => sw.removeEventListener("message", onMessage);
  },
  push: {
    supported: isWebPushSupported,
    subscribed: async () => (await getExistingPushSubscription()) !== null,
    async subscribe() {
      const { public_key } = await api.pushVapidKey();
      if (!public_key) throw new Error("Web Push is not enabled on the daemon (no VAPID key).");
      await subscribeToWebPush(public_key);
    },
    async unsubscribe() {
      await unsubscribeFromWebPush();
    },
  },
};
