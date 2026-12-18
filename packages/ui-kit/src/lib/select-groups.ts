export interface GroupedOption {
  value: string;
  name: string;
  description?: string | null;
  group?: string | null;
}

export interface OptionGroup<T extends GroupedOption> {
  label: string | null;
  options: T[];
}

function slashProviderPrefix(value: string): string | null {
  const idx = value.indexOf("/");
  if (idx <= 0 || idx === value.length - 1) return null;
  const prefix = value.slice(0, idx).trim();
  return prefix.length > 0 ? prefix : null;
}

/**
 * Groups select options when the agent provides explicit ACP groups (`option.group`), preserving
 * the agent's group and item order. When `inferProviderFromSlash` is set and no explicit groups
 * are present, falls back to grouping `provider/model` values once at least two providers appear.
 */
export function groupSelectOptions<T extends GroupedOption>(
  options: T[],
  opts?: { inferProviderFromSlash?: boolean },
): { grouped: boolean; groups: OptionGroup<T>[] } {
  const hasExplicit = options.some((o) => Boolean(o.group?.trim()));
  let resolveGroup: ((o: T) => string | null) | null = null;

  if (hasExplicit) {
    resolveGroup = (o) => o.group?.trim() || null;
  } else if (opts?.inferProviderFromSlash) {
    const prefixes = new Set<string>();
    for (const o of options) {
      const prefix = slashProviderPrefix(o.value);
      if (prefix) prefixes.add(prefix);
    }
    if (prefixes.size >= 2) {
      resolveGroup = (o) => slashProviderPrefix(o.value);
    }
  }

  if (!resolveGroup) {
    return { grouped: false, groups: [{ label: null, options }] };
  }

  const order: string[] = [];
  const buckets = new Map<string, T[]>();
  const ungrouped: T[] = [];

  for (const option of options) {
    const label = resolveGroup(option);
    if (!label) {
      ungrouped.push(option);
      continue;
    }
    let list = buckets.get(label);
    if (!list) {
      list = [];
      buckets.set(label, list);
      order.push(label);
    }
    list.push(option);
  }

  const groups: OptionGroup<T>[] = order.map((label) => ({ label, options: buckets.get(label)! }));
  if (ungrouped.length > 0) {
    groups.push({ label: "Other", options: ungrouped });
  }
  return { grouped: true, groups };
}
