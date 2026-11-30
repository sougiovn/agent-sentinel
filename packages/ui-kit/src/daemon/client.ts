import type { DaemonRoute } from "./generated/routes";

export type HttpMethod = DaemonRoute[0];

/** Paths the daemon serves for `M`, as written in its router (`/api/sessions/{id}`). */
export type RoutePath<M extends HttpMethod> = Extract<DaemonRoute, readonly [M, string]>[1];

/** `{id}`-style placeholders of a route path, as a params object. */
export type PathParams<P extends string> = P extends `${string}{${infer K}}${infer Rest}`
  ? { [key in K | keyof PathParams<Rest>]: string }
  : Record<never, never>;

/** Where a daemon lives. `baseUrl` "" means the page's own origin (and base path). */
export interface DaemonTarget {
  baseUrl: string;
  token: string | null;
}

export class DaemonError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "DaemonError";
    this.status = status;
  }
}

/** The request never got an HTTP answer (nothing listens at the address, or the network is down). */
export class DaemonUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DaemonUnreachableError";
  }
}

export function isUnauthorized(err: unknown): boolean {
  return err instanceof DaemonError && err.status === 401;
}

export function isNotFound(err: unknown): boolean {
  return err instanceof DaemonError && err.status === 404;
}

export function isUnreachable(err: unknown): boolean {
  return err instanceof DaemonUnreachableError;
}

export interface RequestOptions {
  params?: Record<string, string>;
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  signal?: AbortSignal;
}

export interface DaemonClientOptions {
  /** Prefix for relative requests when `baseUrl` is "" (the PWA's VITE_BASE_PATH). */
  basePath?: string;
  onUnauthorized?: () => void;
  onUnreachable?: () => void;
  fetch?: typeof fetch;
}

export function fillPath(template: string, params: Record<string, string> = {}): string {
  return template.replace(/\{([^}]+)\}/g, (_, key: string) => {
    const value = params[key];
    if (value === undefined) throw new Error(`missing path parameter "${key}" for ${template}`);
    return encodeURIComponent(value);
  });
}

function joinUrl(target: DaemonTarget, basePath: string, path: string): string {
  if (target.baseUrl) return `${target.baseUrl.replace(/\/+$/, "")}${path}`;
  return `${basePath.replace(/\/+$/, "")}${path}`;
}

function withQuery(url: string, query: RequestOptions["query"], token: string | null): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined && v !== null) qs.set(k, String(v));
  }
  // WebSockets can't send headers, so the daemon also accepts the token as ?token=.
  if (token) qs.set("token", token);
  const s = qs.toString();
  return s ? `${url}${url.includes("?") ? "&" : "?"}${s}` : url;
}

export interface DaemonClient {
  request<T, M extends HttpMethod, P extends RoutePath<M>>(
    method: M,
    path: P,
    opts?: RequestOptions,
  ): Promise<T>;
  wsUrl<P extends RoutePath<"GET">>(path: P, opts?: Pick<RequestOptions, "params" | "query">): string;
  target(): DaemonTarget;
}

export function createDaemonClient(
  target: () => DaemonTarget,
  options: DaemonClientOptions = {},
): DaemonClient {
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const basePath = options.basePath ?? "";

  return {
    target,

    async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
      const t = target();
      const url = withQuery(joinUrl(t, basePath, fillPath(path, opts.params)), opts.query, t.token);
      const headers: Record<string, string> = {};
      if (opts.body !== undefined) headers["Content-Type"] = "application/json";
      if (t.token) headers.Authorization = `Bearer ${t.token}`;

      let res: Response;
      try {
        res = await doFetch(url, {
          method,
          headers,
          body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
          signal: opts.signal,
        });
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        options.onUnreachable?.();
        throw new DaemonUnreachableError(`Could not reach the daemon: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!res.ok) {
        if (res.status === 401) options.onUnauthorized?.();
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new DaemonError(res.status, body.error ?? `HTTP ${res.status}`);
      }
      const text = await res.text();
      return (text ? JSON.parse(text) : undefined) as T;
    },

    wsUrl(path: string, opts: Pick<RequestOptions, "params" | "query"> = {}): string {
      const t = target();
      let url = withQuery(joinUrl(t, basePath, fillPath(path, opts.params)), opts.query, t.token);
      if (/^https?:\/\//i.test(url)) return url.replace(/^http/i, "ws");
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      url = `${proto}//${window.location.host}${url.startsWith("/") ? "" : "/"}${url}`;
      return url;
    },
  } as DaemonClient;
}
