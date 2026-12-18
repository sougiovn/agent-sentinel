import { createSignal, onCleanup, useContext } from "solid-js";
import type { JSX } from "@solidjs/web";
import { ToastContext } from "../app/toasts";
import { usePlatform } from "../platform";
import { PhosphorIcon } from "./PhosphorIcon";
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

/** An icon-only copy button for content where a text button would crowd the layout, like a chat bubble. */
export function CopyIconButton(props: {
  text: string;
  /** Accessible name and tooltip. */
  label?: string;
  copiedLabel?: string;
  class?: string;
  onError?: (message: string) => void;
}) {
  const platform = usePlatform();
  const [copied, setCopied] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | null = null;
  onCleanup(() => {
    if (timer !== null) clearTimeout(timer);
  });
  const label = () => (copied() ? (props.copiedLabel ?? "Copied") : (props.label ?? "Copy to clipboard"));

  return (
    <button
      type="button"
      data-copy-button=""
      title={label()}
      aria-label={label()}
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
      class={[
        "flex h-6 w-6 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:bg-accent hover:text-foreground active:bg-accent active:text-foreground pointer-coarse:h-9 pointer-coarse:w-9",
        "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        props.class ?? "",
      ].join(" ")}
    >
      <PhosphorIcon
        name={copied() ? "check" : "copy"}
        class={copied() ? "h-3.5 w-3.5 text-status-running" : "h-3.5 w-3.5"}
      />
    </button>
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
