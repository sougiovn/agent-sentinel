import { createContext, useContext } from "solid-js";
import type { ResolvedTheme, ThemePreference } from "./app/theme";
import type { DaemonTarget } from "./daemon/client";
import type { PushSubscribeRequest } from "./daemon/generated/protocol";

/**
 * What differs between the desktop app (Tauri) and the PWA. Shared code asks the platform
 * instead of checking which app it runs in; everything else is the same in both.
 */
export interface Platform {
  kind: "desktop" | "pwa";

  /**
   * The daemon on this machine (desktop: the one running for SENTINEL_HOME; PWA: the daemon
   * that serves the page). It also manages remote hosts. Called again after every connection
   * loss, since a restarted daemon has a new address and token; it throws while none runs.
   */
  localDaemon(): Promise<DaemonTarget>;
  /** Starts the local daemon (desktop); the UI offers it while none is running. */
  startDaemon?(): Promise<void>;
  /** Prefix for relative daemon URLs (the PWA's base path); "" when targets carry full URLs. */
  basePath: string;
  /**
   * Store a token the user entered; `localDaemon()` returns it from then on. Without it the
   * auth screen can't offer a token form (the desktop gets its token from the shell).
   */
  setToken?(token: string | null): void;
  /**
   * Navigation requests from outside the page: a tapped push notification while the PWA is open,
   * a `sentinel://` link (clicked OS notification) opening the desktop app. `url` uses the
   * deep-link format of `#/session/{id}`, `#/{view}`.
   */
  onNavigate?(handler: (url: string, sessionId: string | null) => void): () => void;

  /**
   * The window runs on the local daemon's machine (the desktop app). Only such windows report
   * focus, so the daemon holds back OS notifications while one is in front; a focused PWA on a
   * phone must not silence the Mac's notifications.
   */
  sameMachineAsDaemon?: boolean;

  /** Opens `url` in the system browser; rejects when the platform refuses (shown as a toast). */
  openExternal(url: string): Promise<void>;
  copyText(text: string): Promise<void>;

  /**
   * Notifies the native shell when the resolved theme changes (e.g. desktop updates the native
   * window appearance and Dock/app icon to match Sable or Black-and-Tan).
   */
  setTheme?(resolved: ResolvedTheme, preference: ThemePreference): void | Promise<void>;

  /**
   * Present when the platform can receive pushes with the window closed (PWA Web Push). It only
   * talks to the browser; ui-kit registers the subscription with the local daemon.
   */
  push?: {
    supported(): boolean;
    subscribed(): Promise<boolean>;
    /** Asks for permission and subscribes this browser with the daemon's VAPID key. */
    subscribe(vapidPublicKey: string): Promise<PushSubscribeRequest>;
    /** Drops this browser's subscription; the endpoint it had, or null when there was none. */
    unsubscribe(): Promise<string | null>;
  };
}

/** Solid 2 contexts are their own provider: `<PlatformProvider value={platform}>…`. */
export const PlatformProvider = createContext<Platform>();

export function usePlatform(): Platform {
  return useContext(PlatformProvider);
}
