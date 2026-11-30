import type { Platform } from "@sentinel/ui-kit/platform";

export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function arrayBufferToBase64Url(buf: ArrayBuffer | null): string {
  if (!buf) return "";
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function isIosDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function isStandalonePwa(): boolean {
  if (typeof window === "undefined") return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return nav.standalone === true || window.matchMedia?.("(display-mode: standalone)").matches === true;
}

function isWebPushSupported(): boolean {
  return typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

/** The service worker is scoped to the app's base path, so the PWA works at `/` or a subpath. */
export async function registerServiceWorker(base: string): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  try {
    return await navigator.serviceWorker.register(`${base}sw.js`, { scope: base });
  } catch {
    return null;
  }
}

async function activeRegistration(base: string): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  return (await navigator.serviceWorker.getRegistration(base)) ?? registerServiceWorker(base);
}

async function existingSubscription(base: string): Promise<PushSubscription | null> {
  if (!isWebPushSupported()) return null;
  try {
    const reg = await activeRegistration(base);
    return reg ? await reg.pushManager.getSubscription() : null;
  } catch {
    return null;
  }
}

/** The platform's Web Push: the browser side only; ui-kit registers it with the daemon. */
export function webPush(base: string): NonNullable<Platform["push"]> {
  return {
    supported: isWebPushSupported,
    subscribed: async () => (await existingSubscription(base)) !== null,
    async subscribe(vapidPublicKey) {
      if (!isWebPushSupported()) {
        throw new Error(
          isIosDevice() && !isStandalonePwa()
            ? "On iOS, tap Share -> Add to Home Screen first to enable Web Push."
            : "Web Push is not supported in this browser context.",
        );
      }
      const permission = await Notification.requestPermission();
      if (permission !== "granted") throw new Error(`Notification permission was ${permission}.`);
      const reg = await activeRegistration(base);
      if (!reg) throw new Error("Service Worker failed to register.");
      await navigator.serviceWorker.ready;

      const sub =
        (await reg.pushManager.getSubscription()) ??
        (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(vapidPublicKey) }));
      const json = sub.toJSON();
      const p256dh = json.keys?.p256dh || arrayBufferToBase64Url(sub.getKey("p256dh"));
      const auth = json.keys?.auth || arrayBufferToBase64Url(sub.getKey("auth"));
      if (!p256dh || !auth) throw new Error("Push subscription missing encryption keys.");
      const label = isIosDevice() ? "iOS PWA" : /Android/i.test(navigator.userAgent) ? "Android PWA" : "Mobile Web";
      return { endpoint: sub.endpoint, p256dh, auth, label };
    },
    async unsubscribe() {
      const sub = await existingSubscription(base);
      if (!sub) return null;
      await sub.unsubscribe();
      return sub.endpoint;
    },
  };
}
