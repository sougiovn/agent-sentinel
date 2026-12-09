// Embedded Bun runner for Agent Sentinel scripted routines.
// Communicates with sentinel-daemon / sentinel CLI via newline-delimited JSON over stdin/stdout.
import { pathToFileURL } from "node:url";

const origStdoutWrite = process.stdout.write.bind(process.stdout);

function send(msg: unknown): void {
  origStdoutWrite(JSON.stringify(msg) + "\n");
}

function formatArg(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg instanceof Error) return arg.stack || arg.message || String(arg);
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

function emitLog(level: "log" | "warn" | "error", args: unknown[]): void {
  const text = args.map(formatArg).join(" ");
  if (text.length > 0) {
    send({ type: "log", level, message: text });
  }
}

console.log = (...args: unknown[]) => emitLog("log", args);
console.info = (...args: unknown[]) => emitLog("log", args);
console.debug = (...args: unknown[]) => emitLog("log", args);
console.warn = (...args: unknown[]) => emitLog("warn", args);
console.error = (...args: unknown[]) => emitLog("error", args);

// Keep user/library direct stdout writes from corrupting the JSON-RPC stream.
(process.stdout as unknown as { write: (chunk: unknown, ...rest: unknown[]) => boolean }).write = (
  chunk: unknown,
  ...rest: unknown[]
): boolean => {
  const text = typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
  const trimmed = text.replace(/\r?\n$/, "");
  if (trimmed.length > 0) {
    send({ type: "log", level: "log", message: trimmed });
  }
  const cb = rest.find((a) => typeof a === "function") as (() => void) | undefined;
  if (cb) cb();
  return true;
};

interface InitMessage {
  type: "init";
  mode: "run" | "event" | "check-routine";
  entry: string;
  timeout_sec?: number;
  routine?: {
    id: string;
    name: string;
    dir: string;
    cwd: string;
    slot?: number;
    manual?: boolean;
    trigger?: string;
    eventSource?: string;
  };
  config?: Record<string, unknown>;
  event?: {
    type: string;
    source: string;
    payload: unknown;
  };
}

interface RpcResultMessage {
  type: "rpc_result";
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

const pendingRpc = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let nextRpcId = 1;
let initResolver: ((msg: InitMessage) => void) | null = null;
const initPromise = new Promise<InitMessage>((resolve) => {
  initResolver = resolve;
});

function callRpc(method: string, params?: unknown): Promise<unknown> {
  const id = nextRpcId++;
  return new Promise((resolve, reject) => {
    pendingRpc.set(id, { resolve, reject });
    send({ type: "rpc", id, method, params: params ?? {} });
  });
}

async function pumpStdin(): Promise<void> {
  const reader = Bun.stdin.stream().getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line.length > 0) {
          const msg = JSON.parse(line) as InitMessage | RpcResultMessage;
          if (msg.type === "init" && initResolver) {
            const r = initResolver;
            initResolver = null;
            r(msg);
          } else if (msg.type === "rpc_result") {
            const p = pendingRpc.get(msg.id);
            if (p) {
              pendingRpc.delete(msg.id);
              if (msg.ok) {
                p.resolve(msg.result);
              } else {
                p.reject(new Error(msg.error || "RPC call failed"));
              }
            }
          }
        }
        idx = buf.indexOf("\n");
      }
    }
  } finally {
    for (const [, p] of pendingRpc) {
      p.reject(new Error("Sentinel host connection closed"));
    }
    pendingRpc.clear();
  }
}

function buildGlobals(init: InitMessage) {
  const ctx = {
    routine: init.routine || {},
    config: init.config || {},
    kv: {
      get: (key: string) => callRpc("ctx.kv.get", { key }),
      set: (key: string, value: unknown) => callRpc("ctx.kv.set", { key, value }),
      delete: (key: string) => callRpc("ctx.kv.delete", { key }),
    },
    items: {
      get: (key: string) => callRpc("ctx.items.get", { key }),
      list: (opts?: { includeDismissed?: boolean }) =>
        callRpc("ctx.items.list", { includeDismissed: Boolean(opts?.includeDismissed) }),
      upsert: (input: Record<string, unknown>) => callRpc("ctx.items.upsert", input),
      setStatus: (key: string, status: string, reason?: string | null) =>
        callRpc("ctx.items.setStatus", { key, status, reason: reason ?? null }),
      linkPr: (key: string, prId: string) => callRpc("ctx.items.linkPr", { key, pr_id: prId }),
      findBySession: (sessionId: string) =>
        callRpc("ctx.items.findBySession", { session_id: sessionId }),
      dismiss: (key: string) => callRpc("ctx.items.dismiss", { key }),
    },
  };

  const sentinel = {
    sessions: {
      create: (opts: Record<string, unknown>) => callRpc("sentinel.sessions.create", opts),
      sendPrompt: (sessionId: string, text: string) =>
        callRpc("sentinel.sessions.sendPrompt", { session_id: sessionId, text }),
      get: (sessionId: string) => callRpc("sentinel.sessions.get", { session_id: sessionId }),
      list: () => callRpc("sentinel.sessions.list", {}),
    },
    prs: {
      watch: (opts: Record<string, unknown>) => callRpc("sentinel.prs.watch", opts),
      unwatch: (prId: string) => callRpc("sentinel.prs.unwatch", { pr_id: prId }),
      list: () => callRpc("sentinel.prs.list", {}),
    },
    notify: (opts: Record<string, unknown>) => callRpc("sentinel.notify", opts),
    emit: (name: string, payload?: unknown) =>
      callRpc("sentinel.emit", { name, payload: payload ?? null }),
  };

  return { ctx, sentinel };
}

async function main(): Promise<void> {
  void pumpStdin();
  const init = await initPromise;
  const { ctx, sentinel } = buildGlobals(init);
  (globalThis as Record<string, unknown>).ctx = ctx;
  (globalThis as Record<string, unknown>).sentinel = sentinel;

  const mod = (await import(pathToFileURL(init.entry).href)) as Record<string, unknown>;
  const defObj =
    mod.default && typeof mod.default === "object"
      ? (mod.default as Record<string, unknown>)
      : null;

  if (init.mode === "check-routine") {
    const hooks: string[] = [];
    if (
      typeof mod.onRun === "function" ||
      typeof defObj?.onRun === "function" ||
      typeof mod.default === "function"
    ) {
      hooks.push("onRun");
    }
    if (typeof mod.onEvent === "function" || typeof defObj?.onEvent === "function") {
      hooks.push("onEvent");
    }
    send({ type: "done", ok: true, hooks });
    process.exit(0);
  }

  let result: unknown = null;
  if (init.mode === "run") {
    const onRun =
      typeof mod.onRun === "function"
        ? (mod.onRun as (c: typeof ctx) => unknown)
        : typeof defObj?.onRun === "function"
          ? (defObj.onRun as (c: typeof ctx) => unknown)
          : typeof mod.default === "function"
            ? (mod.default as (c: typeof ctx) => unknown)
            : null;
    if (onRun) {
      result = await onRun(ctx);
    }
  } else if (init.mode === "event") {
    const onEvent =
      typeof mod.onEvent === "function"
        ? (mod.onEvent as (e: unknown, c: typeof ctx) => unknown)
        : typeof defObj?.onEvent === "function"
          ? (defObj.onEvent as (e: unknown, c: typeof ctx) => unknown)
          : null;
    if (onEvent) {
      result = await onEvent(init.event, ctx);
    }
  }

  send({ type: "done", ok: true, result: result ?? null });
  process.exit(0);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.stack || err.message : String(err);
  send({ type: "done", ok: false, error: message });
  process.exit(1);
});
