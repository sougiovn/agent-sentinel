import { createSignal, onCleanup, useContext } from "solid-js";
import type { JSX } from "@solidjs/web";
import { ToastContext } from "../app/toasts";
import { usePlatform } from "../platform";
import { UiButton, type ButtonSize, type ButtonVariant } from "./primitives";

/**
 * Opens a URL through the platform and shows a toast when it refuses (e.g. a Tauri capability
 * missing the URL scope), instead of a click that silently does nothing.
 */
export function useOpenExternal(): (url: string) => void {
  const platform = usePlatform();
  let toastError: ((message: string) => void) | undefined;
  try {
    const toasts = useContext(ToastContext);
    toastError = (m) => void toasts.error(m);
  } catch {
    // Rendered outside the shell (some tests): no toast area.
  }
  return (url) => {
    platform.openExternal(url).catch((err: unknown) => {
      const message = `Couldn't open ${url}: ${err instanceof Error ? err.message : String(err)}`;
      if (toastError) toastError(message);
      else console.error(message);
    });
  };
}

/** Opens `href` through the platform: a Tauri webview ignores `target="_blank"`. */
export function ExternalLink(props: { href: string; class?: string; title?: string; children?: JSX.Element }) {
  const open = useOpenExternal();
  return (
    <a
      href={props.href}
      title={props.title}
      class={props.class}
      rel="noopener noreferrer"
      onClick={(e) => {
        e.preventDefault();
        open(props.href);
      }}
    >
      {props.children}
    </a>
  );
}

export function CopyButton(props: {
  text: string;
  label?: string;
  copiedLabel?: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  class?: string;
  title?: string;
  onError?: (message: string) => void;
}) {
  const platform = usePlatform();
  const [copied, setCopied] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | null = null;
  onCleanup(() => {
    if (timer !== null) clearTimeout(timer);
  });

  return (
    <UiButton
      variant={props.variant ?? "ghost"}
      size={props.size ?? "sm"}
      class={props.class}
      title={props.title ?? "Copy to clipboard"}
      onClick={async () => {
        try {
          await platform.copyText(props.text);
          setCopied(true);
          if (timer !== null) clearTimeout(timer);
          timer = setTimeout(() => setCopied(false), 1500);
        } catch (err) {
          props.onError?.(err instanceof Error ? err.message : String(err));
        }
      }}
    >
      {copied() ? (props.copiedLabel ?? "Copied") : (props.label ?? "Copy")}
    </UiButton>
  );
}
