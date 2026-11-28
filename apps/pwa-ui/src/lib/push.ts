import { APP_BASE, api } from "./api";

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

export function isIosDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return (
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

export function isStandalonePwa(): boolean {
  if (typeof window === "undefined") return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return (
    nav.standalone === true ||
    window.matchMedia?.("(display-mode: standalone)").matches === true
  );
}

export function isWebPushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return null;
  }
  try {
    const reg = await navigator.serviceWorker.register(`${APP_BASE}sw.js`, {
      scope: APP_BASE,
    });
    return reg;
  } catch {
    return null;
  }
}

export async function getActiveRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return null;
  }
  const existing = await navigator.serviceWorker.getRegistration(APP_BASE);
  if (existing) return existing;
  return registerServiceWorker();
}

export async function getExistingPushSubscription(): Promise<PushSubscription | null> {
  if (!isWebPushSupported()) return null;
  try {
    const reg = await getActiveRegistration();
    if (!reg) return null;
    return await reg.pushManager.getSubscription();
  } catch {
    return null;
  }
}

export async function subscribeToWebPush(
  vapidPublicKey: string,
  label?: string,
): Promise<{ subscription: PushSubscription; subscriptionCount: number }> {
  if (!isWebPushSupported()) {
    throw new Error(
      isIosDevice() && !isStandalonePwa()
        ? "On iOS, tap Share -> Add to Home Screen first to enable Web Push."
        : "Web Push is not supported in this browser context.",
    );
  }

  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    throw new Error(`Notification permission was ${permission}.`);
  }

  const reg = await getActiveRegistration();
  if (!reg) {
    throw new Error("Service Worker failed to register.");
  }

  await navigator.serviceWorker.ready;

  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    });
  }

  const json = sub.toJSON();
  const p256dh = json.keys?.p256dh || arrayBufferToBase64Url(sub.getKey("p256dh"));
  const auth = json.keys?.auth || arrayBufferToBase64Url(sub.getKey("auth"));
  if (!p256dh || !auth) {
    throw new Error("Push subscription missing encryption keys.");
  }

  const deviceLabel =
    label ||
    (isIosDevice() ? "iOS PWA" : /Android/i.test(navigator.userAgent) ? "Android PWA" : "Mobile Web");

  const res = await api.pushSubscribe({
    endpoint: sub.endpoint,
    p256dh,
    auth,
    label: deviceLabel,
  });

  return { subscription: sub, subscriptionCount: res.subscription_count };
}

export async function unsubscribeFromWebPush(): Promise<boolean> {
  const sub = await getExistingPushSubscription();
  if (!sub) return false;
  const endpoint = sub.endpoint;
  try {
    await api.pushUnsubscribe(endpoint);
  } catch {
    // Still unsubscribe locally even if daemon already pruned it
  }
  await sub.unsubscribe();
  return true;
}
