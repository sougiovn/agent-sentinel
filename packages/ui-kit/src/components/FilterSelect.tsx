import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxItemIndicator,
  ComboboxItemText,
  ComboboxList,
  ComboboxTrigger,
} from "@ui-sdk/solid";
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useBreakpoint } from "../hooks/useBreakpoint";
import { BottomSheet } from "./BottomSheet";
import { PhosphorIcon } from "./PhosphorIcon";

export interface FilterSelectOption {
  value: string;
  name: string;
  description?: string | null;
}

/**
 * A chip-sized select with a real filter: click it, type to narrow the choices, then use the
 * arrows and Enter (or tap). Wide screens get a popover above the chip; phones get a bottom
 * sheet with its own search field.
 */
export function FilterSelect(props: {
  label: string;
  value: string;
  options: FilterSelectOption[];
  onChange: (value: string) => void;
  fallback?: string | null;
  disabled?: boolean;
  busy?: boolean;
  icon?: JSX.Element;
  kind?: string;
  class?: string;
  /** On phones, take the remaining row width and truncate instead of overflowing the next chip. */
  fill?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const bp = useBreakpoint();
  const [open, setOpen] = createSignal(false);
  const fill = () => Boolean(props.fill && !bp.isWide());

  const choices = createMemo(() => {
    const list = props.options.slice();
    const value = props.value;
    if (value && !list.some((option) => option.value === value)) {
      list.push({ value, name: props.fallback || value });
    }
    return list;
  });
  const selected = createMemo(() => choices().find((option) => option.value === props.value) ?? null);
  const currentLabel = createMemo(() => (props.busy ? "Switching…" : (selected()?.name ?? props.fallback ?? props.value)));
  const staticChip = () => props.disabled || props.busy || choices().length <= 1;

  const changeOpen = (value: boolean) => {
    setOpen(value);
    props.onOpenChange?.(value);
  };

  return (
    <Show
      when={!staticChip()}
      fallback={
        <span
          data-composer-control={props.kind}
          data-composer-control-value={props.value}
          class={[
            "inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 text-xs text-muted-foreground pointer-coarse:h-9",
            fill() ? "min-w-0 flex-1 max-w-none" : "max-w-60 shrink-0",
            props.class ?? "",
          ].join(" ")}
          title={currentLabel()}
        >
          <Show when={props.icon}>{props.icon}</Show>
          <span class="truncate">{currentLabel()}</span>
        </span>
      }
    >
      <Show
        when={bp.isWide()}
        fallback={
          <MobileSelect
            label={props.label}
            value={props.value}
            choices={choices()}
            currentLabel={currentLabel()}
            open={open()}
            onOpenChange={changeOpen}
            onChange={props.onChange}
            icon={props.icon}
            kind={props.kind}
            class={props.class}
            fill={fill()}
          />
        }
      >
        <div
          data-composer-control={props.kind}
          data-composer-control-value={props.value}
          class={[
            "group relative flex h-8 items-center rounded-full text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-within:bg-accent focus-within:text-foreground pointer-coarse:h-9",
            fill() ? "min-w-0 flex-1 max-w-none" : "max-w-60 shrink-0",
            props.class ?? "",
          ].join(" ")}
        >
          <Combobox
            items={choices().map((option) => ({
              value: option,
              label: option.name,
              keywords: option.description ? [option.description] : [],
            }))}
            itemToValue={(option) => option.value}
            itemToLabel={(option) => option.name}
            value={selected()}
            onValueChange={(option) => {
              if (option && option.value !== props.value) props.onChange(option.value);
            }}
            open={open()}
            onOpenChange={changeOpen}
            autoHighlight="always"
          >
            <Show when={props.icon}>
              <span class="pointer-events-none ml-2.5 flex shrink-0 items-center">{props.icon}</span>
            </Show>
            <ComboboxInput
              data-composer-select-input={props.kind}
              aria-label={`Choose ${props.label}`}
              title={`Choose ${props.label}`}
              disabled={props.disabled}
              onFocus={(event) => event.currentTarget.select()}
              onClick={() => changeOpen(true)}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") changeOpen(true);
              }}
              class="h-8 min-w-0 w-[var(--filter-select-width)] flex-1 rounded-full bg-transparent py-0 pl-2.5 pr-6 text-xs text-current outline-none placeholder:text-muted-foreground pointer-coarse:h-9"
              style={{ "--filter-select-width": `${Math.max(9, Math.min(34, currentLabel().length + 6))}ch` }}
            />
            <ComboboxTrigger
              aria-label={`Open ${props.label} choices`}
              class="absolute right-1 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:text-foreground"
            >
              <PhosphorIcon name="caret-down" class="h-3 w-3" />
            </ComboboxTrigger>
            <ComboboxContent
              side="top"
              align="start"
              sideOffset={8}
              class="z-50 w-80 max-w-[calc(100vw-2rem)] overflow-hidden rounded-2xl border border-border bg-popover p-1 text-xs text-foreground shadow-2xl outline-none"
            >
              <ComboboxList class="max-h-72 overflow-y-auto">
                <For each={choices()}>
                  {(option) => (
                    <ComboboxItem
                      value={option}
                      label={option.name}
                      keywords={option.description ? [option.description] : []}
                      data-composer-option={option.value}
                      class="flex cursor-pointer items-center gap-2 rounded-xl px-2.5 py-2 text-left outline-none data-[highlighted]:bg-accent"
                    >
                      <div class="min-w-0 flex-1">
                        <div class="truncate font-medium">
                          <ComboboxItemText>{option.name}</ComboboxItemText>
                        </div>
                        <Show when={option.description}>
                          {(description) => (
                            <div class="truncate text-[10px] text-muted-foreground">{description()}</div>
                          )}
                        </Show>
                      </div>
                      <ComboboxItemIndicator>
                        <PhosphorIcon name="check" class="h-4 w-4 text-status-running" />
                      </ComboboxItemIndicator>
                    </ComboboxItem>
                  )}
                </For>
              </ComboboxList>
              <ComboboxEmpty class="px-2.5 py-3 text-center text-muted-foreground">No matches</ComboboxEmpty>
            </ComboboxContent>
          </Combobox>
        </div>
      </Show>
    </Show>
  );
}

function MobileSelect(props: {
  label: string;
  value: string;
  choices: FilterSelectOption[];
  currentLabel: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (value: string) => void;
  icon?: JSX.Element;
  kind?: string;
  class?: string;
  fill?: boolean;
}) {
  const [query, setQuery] = createSignal("");
  let searchEl: HTMLInputElement | undefined;
  const filtered = createMemo(() => {
    const q = query().trim().toLowerCase();
    if (!q) return props.choices;
    return props.choices.filter(
      (option) =>
        option.name.toLowerCase().includes(q) || (option.description ?? "").toLowerCase().includes(q),
    );
  });

  createEffect(
    () => props.open,
    (open) => {
      if (!open) return;
      setQuery("");
      queueMicrotask(() => searchEl?.focus());
    },
  );

  return (
    <>
      <button
        type="button"
        data-composer-control={props.kind}
        data-composer-control-value={props.value}
        data-composer-select-trigger={props.kind}
        aria-label={`Choose ${props.label}`}
        aria-haspopup="dialog"
        aria-expanded={props.open ? "true" : "false"}
        onClick={() => props.onOpenChange(true)}
        class={[
          "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground active:bg-accent pointer-coarse:h-9",
          props.fill ? "min-w-0 flex-1 max-w-none" : "max-w-60 shrink-0",
          props.class ?? "",
        ].join(" ")}
      >
        <Show when={props.icon}>{props.icon}</Show>
        <span class="truncate">{props.currentLabel}</span>
        <PhosphorIcon name="caret-down" class="h-3 w-3 shrink-0" />
      </button>

      <Show when={props.open}>
        <BottomSheet
          open={props.open}
          onOpenChange={props.onOpenChange}
          title={`Choose ${props.label}`}
          description="Type to filter the choices."
        >
        <div class="space-y-2">
          <div class="relative">
            <PhosphorIcon
              name="magnifying-glass"
              class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
            />
            <input
              ref={(el) => (searchEl = el)}
              data-composer-select-search={props.kind}
              value={query()}
              onInput={(e) => setQuery(e.currentTarget.value)}
              placeholder={`Filter ${props.label}…`}
              aria-label={`Filter ${props.label}`}
              class="w-full rounded-xl border border-input bg-background py-2 pl-9 pr-3 text-[16px] leading-snug text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            />
          </div>
          <div role="listbox" aria-label={props.label} class="space-y-0.5">
            <For each={filtered()}>
              {(option) => (
                <button
                  type="button"
                  role="option"
                  aria-selected={option.value === props.value ? "true" : "false"}
                  data-composer-option={option.value}
                  onClick={() => {
                    if (option.value !== props.value) props.onChange(option.value);
                    props.onOpenChange(false);
                  }}
                  class="flex w-full cursor-pointer items-center gap-2 rounded-xl px-3 py-2.5 text-left text-sm text-foreground hover:bg-accent active:bg-accent"
                >
                  <div class="min-w-0 flex-1">
                    <div class="truncate font-medium">{option.name}</div>
                    <Show when={option.description}>
                      {(description) => (
                        <div class="truncate text-[11px] text-muted-foreground">{description()}</div>
                      )}
                    </Show>
                  </div>
                  <Show when={option.value === props.value}>
                    <PhosphorIcon name="check" class="h-4 w-4 shrink-0 text-status-running" />
                  </Show>
                </button>
              )}
            </For>
            <Show when={filtered().length === 0}>
              <p class="px-3 py-4 text-center text-sm text-muted-foreground">No matches</p>
            </Show>
          </div>
        </div>
      </BottomSheet>
      </Show>
    </>
  );
}
