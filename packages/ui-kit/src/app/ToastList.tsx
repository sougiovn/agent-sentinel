import { For, Show } from "solid-js";
import { Badge, UiButton } from "../components/primitives";
import { PhosphorIcon } from "../components/PhosphorIcon";
import { ExternalLink } from "../components/links";
import { useNavigation } from "./navigation";
import { useToasts, type Toast } from "./toasts";

function ToastCard(props: { toast: Toast }) {
  const toasts = useToasts();
  const nav = useNavigation();
  const t = () => props.toast;
  const error = () => t().tone === "error";
  return (
    <div
      role={error() ? "alert" : "status"}
      data-toast={t().tone}
      class={[
        "pointer-events-auto rounded-xl border p-3 shadow-xl backdrop-blur-sm",
        error() ? "border-status-error/45 bg-popover/95 text-status-error" : "border-border bg-popover/95 text-foreground",
      ].join(" ")}
    >
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1.5">
            <Show when={t().tag}>{(tag) => <Badge variant="info">{tag()}</Badge>}</Show>
            <span class="break-words text-xs font-semibold">{t().title}</span>
          </div>
          <Show when={t().body}>
            <p class="mt-1 text-xs leading-snug text-muted-foreground">{t().body}</p>
          </Show>
        </div>
        <button
          type="button"
          aria-label="Dismiss"
          onClick={() => toasts.dismiss(t().id)}
          class="shrink-0 rounded px-1 text-xs opacity-70 hover:bg-accent hover:opacity-100 cursor-pointer"
        >
          <PhosphorIcon name="x" class="h-3.5 w-3.5" />
        </button>
      </div>
      <Show when={t().link}>
        {(link) => (
          <div class="mt-2 flex items-center gap-2">
            <Show
              when={link().kind === "external" ? (link() as { url: string }).url : null}
              fallback={
                <UiButton
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    nav.open(link());
                    toasts.dismiss(t().id);
                  }}
                >
                  {link().kind === "session" ? "Open Session" : "Open"}
                </UiButton>
              }
            >
              {(url) => (
                <ExternalLink href={url()} class="text-[11px] font-medium text-action underline hover:text-action-hover">
                  Open Link
                </ExternalLink>
              )}
            </Show>
          </div>
        )}
      </Show>
    </div>
  );
}

export function ToastList() {
  const toasts = useToasts();
  return (
    <For each={toasts.items()} keyed={(t) => t.id}>
      {(toast) => <ToastCard toast={toast()} />}
    </For>
  );
}
