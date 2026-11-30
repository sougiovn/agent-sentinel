import { createContext, createSignal, onCleanup, useContext } from "solid-js";
import type { DeepLink } from "./deep-link";

export type ToastTone = "info" | "success" | "error";

export interface Toast {
  id: string;
  tone: ToastTone;
  title: string;
  body?: string;
  /** Small label before the title, e.g. the notification's event name. */
  tag?: string;
  /** Opens a place in the app ("Open"). */
  link?: DeepLink | null;
}

export type ToastInput = Omit<Toast, "id" | "tone"> & { tone?: ToastTone; durationMs?: number };

export interface Toasts {
  items: () => Toast[];
  push(toast: ToastInput): string;
  error(message: string): string;
  dismiss(id: string): void;
}

export function createToasts(options: { max?: number; durationMs?: number } = {}): Toasts {
  const max = options.max ?? 5;
  const [items, setItems] = createSignal<Toast[]>([]);
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let seq = 0;

  const dismiss = (id: string) => {
    const timer = timers.get(id);
    if (timer !== undefined) clearTimeout(timer);
    timers.delete(id);
    setItems((prev) => prev.filter((t) => t.id !== id));
  };

  const push = (input: ToastInput) => {
    const id = `toast-${++seq}`;
    const { durationMs, tone, ...rest } = input;
    setItems((prev) => [...prev.slice(-(max - 1)), { id, tone: tone ?? "info", ...rest }]);
    timers.set(id, setTimeout(() => dismiss(id), durationMs ?? options.durationMs ?? 6500));
    return id;
  };

  onCleanup(() => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  });

  return {
    items,
    push,
    error: (message) => push({ tone: "error", title: message }),
    dismiss,
  };
}

export const ToastContext = createContext<Toasts>();

export function useToasts(): Toasts {
  return useContext(ToastContext);
}
