import { createSignal, onCleanup } from "solid-js";
import type { JSX } from "@solidjs/web";
import { usePlatform } from "../platform";
import { UiButton, type ButtonSize, type ButtonVariant } from "./primitives";

/** Opens `href` through the platform: a Tauri webview ignores `target="_blank"`. */
export function ExternalLink(props: { href: string; class?: string; title?: string; children?: JSX.Element }) {
  const platform = usePlatform();
  return (
    <a
      href={props.href}
      title={props.title}
      class={props.class}
      rel="noopener noreferrer"
      onClick={(e) => {
        e.preventDefault();
        platform.openExternal(props.href);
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
