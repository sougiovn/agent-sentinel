import { For } from "solid-js";
import { THEME_LABELS, useTheme, type ThemePreference } from "../../app/theme";
import { PhosphorIcon, type PhosphorIconName } from "../../components/PhosphorIcon";
import { SentinelIcon } from "../../components/SentinelIcon";

interface ThemeOption {
  value: ThemePreference;
  label: string;
  subtitle: string;
  icon: PhosphorIconName;
  previewTheme?: "sable" | "black-and-tan";
}

const THEME_OPTIONS: ThemeOption[] = [
  {
    value: "system",
    label: "System",
    subtitle: "Follow OS",
    icon: "desktop",
  },
  {
    value: "light",
    label: "Light",
    subtitle: "Sable",
    icon: "sun",
    previewTheme: "sable",
  },
  {
    value: "dark",
    label: "Dark",
    subtitle: "Black-and-Tan",
    icon: "moon",
    previewTheme: "black-and-tan",
  },
];

/**
 * Device-local theme switcher in Settings → General. Persists to localStorage so each device
 * can pick System, Light (Sable) or Dark (Black-and-Tan) independently.
 */
export function ThemeSettingsSection() {
  const theme = useTheme();

  return (
    <section data-settings-section="appearance" class="space-y-4 py-6 first:pt-0 last:pb-0">
      <div>
        <h3 class="text-sm font-semibold tracking-tight text-foreground">Appearance</h3>
        <p class="mt-0.5 text-xs text-muted-foreground">
          Theme for this device. Active: <span class="font-medium text-foreground">{THEME_LABELS[theme.resolved()]}</span>.
        </p>
      </div>

      <div role="radiogroup" aria-label="Theme" class="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <For each={THEME_OPTIONS}>
          {(opt) => {
            const active = () => theme.preference() === opt.value;
            return (
              <button
                type="button"
                role="radio"
                data-theme-option={opt.value}
                aria-checked={active() ? "true" : "false"}
                onClick={() => theme.setPreference(opt.value)}
                class={[
                  "flex min-h-12 cursor-pointer touch-manipulation items-center gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors",
                  active()
                    ? "border-action bg-accent text-foreground ring-1 ring-accent-gold/40"
                    : "border-border bg-background/70 text-muted-foreground hover:bg-muted hover:text-foreground",
                ].join(" ")}
              >
                {opt.previewTheme ? (
                  <SentinelIcon theme={opt.previewTheme} size={48} class="h-7 w-7 border border-border/50" />
                ) : (
                  <span class="flex h-7 w-7 shrink-0 items-center justify-center rounded-[22.5%] border border-border bg-card text-foreground">
                    <PhosphorIcon name={opt.icon} class="h-4 w-4" />
                  </span>
                )}
                <span class="min-w-0 flex-1">
                  <span class="block truncate text-xs font-semibold text-foreground">{opt.label}</span>
                  <span class="block truncate text-[11px] text-muted-foreground">{opt.subtitle}</span>
                </span>
              </button>
            );
          }}
        </For>
      </div>
    </section>
  );
}
