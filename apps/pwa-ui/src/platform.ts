import type { Platform } from "@sentinel/ui-kit/platform";
import { APP_BASE, api, handleUnauthorized, localTarget, setLocalToken } from "./lib/api";
import {
  getExistingPushSubscription,
  isWebPushSupported,
  subscribeToWebPush,
  unsubscribeFromWebPush,
} from "./lib/push";

export const platform: Platform = {
  kind: "pwa",
  localDaemon: async () => localTarget(),
  basePath: APP_BASE,
  onUnauthorized: handleUnauthorized,
  setToken: setLocalToken,
  openExternal(url) {
    window.open(url, "_blank", "noopener");
  },
  copyText: (text) => navigator.clipboard.writeText(text),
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
