import { Match, Show, Switch, createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useDaemon } from "../daemon/context";
import { usePlatform } from "../platform";
import { LeashIcon } from "../components/LeashIcon";
import { LeashLoader } from "../components/LeashLoader";
import { INPUT_CLS, UiButton } from "../components/primitives";
import { StartDaemonButton } from "./indicators";

function CenteredCard(props: { children: JSX.Element }) {
  return (
    <div class="safe-top safe-bottom flex flex-1 flex-col items-center justify-center p-5">
      <div class="w-full max-w-sm space-y-4 rounded-2xl border border-border bg-card p-5 shadow-xl">{props.children}</div>
    </div>
  );
}

function Brand(props: { subtitle: string }) {
  return (
    <div class="space-y-1">
      <div class="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-background">
        <LeashIcon class="h-7 w-7" />
      </div>
      <h1 class="pt-1 text-lg font-bold text-foreground">Leash</h1>
      <p class="text-xs text-muted-foreground">{props.subtitle}</p>
    </div>
  );
}

/** Holds the app back until the local daemon first answers; it keeps looking in the background. */
export function DaemonGate(props: { children?: JSX.Element }) {
  const daemon = useDaemon();
  return (
    <Switch>
      <Match when={daemon.readiness() === "ready"}>{props.children}</Match>
      <Match when={daemon.readiness() === "error"}>
        <div data-screen="daemon-error" class="flex h-full flex-col bg-background text-foreground">
          <CenteredCard>
            <Brand subtitle="Leash could not connect to its daemon." />
            <pre class="whitespace-pre-wrap break-words rounded-md border border-border bg-background p-3 font-mono text-xs text-status-error">
              {daemon.readinessError()}
            </pre>
            <StartDaemonButton size="lg" class="w-full" />
            <UiButton size="lg" variant="secondary" class="w-full" onClick={() => daemon.retry()}>
              Retry
            </UiButton>
          </CenteredCard>
        </div>
      </Match>
      <Match when={daemon.readiness() === "pending"}>
        <div
          data-screen="daemon-connecting"
          role="status"
          class="flex h-full flex-col items-center justify-center gap-3 bg-background text-xs text-muted-foreground"
        >
          <LeashLoader class="h-16 w-16" />
          <span>Connecting to the daemon…</span>
        </div>
      </Match>
    </Switch>
  );
}

/** Shown while the daemon answers 401. */
export function AuthScreen() {
  const daemon = useDaemon();
  const platform = usePlatform();
  const [draft, setDraft] = createSignal("");
  const [submitting, setSubmitting] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const submit = async (e: Event) => {
    e.preventDefault();
    const token = draft().trim();
    if (!token) return;
    setSubmitting(true);
    setError(null);
    try {
      await daemon.submitToken(token);
      setDraft("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div data-screen="auth" class="flex flex-1 flex-col">
      <Show
        when={platform.setToken}
        fallback={
          <CenteredCard>
            <Brand subtitle="The daemon rejected this app's token. Run `leash restart`, then retry." />
            <UiButton size="lg" class="w-full" onClick={() => daemon.setAuthRequired(false)}>
              Retry
            </UiButton>
          </CenteredCard>
        }
      >
        <form onSubmit={submit} class="contents">
          <CenteredCard>
            <Brand subtitle="This daemon requires a Bearer token. Enter your access token to connect." />
            <input
              type="password"
              value={draft()}
              onInput={(e) => setDraft(e.currentTarget.value)}
              placeholder="Enter bearer token"
              autocomplete="current-password"
              class={`${INPUT_CLS} font-mono`}
            />
            <Show when={error()}>{(msg) => <p class="text-xs text-status-error">{msg()}</p>}</Show>
            <UiButton type="submit" size="lg" class="w-full" disabled={submitting() || draft().trim().length === 0}>
              <Show when={submitting()} fallback="Connect">
                <LeashLoader class="h-5 w-5" />
                Connecting…
              </Show>
            </UiButton>
          </CenteredCard>
        </form>
      </Show>
    </div>
  );
}
