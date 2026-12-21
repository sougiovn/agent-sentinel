import { describe, expect, test } from "vitest";
import { artifactUrls } from "../src/daemon/endpoints";
import { createDaemonStore } from "../src/daemon/store";
import { initialDaemonState, removeArtifact } from "../src/daemon/state";
import { isReplayable, reduceDaemonEvent } from "../src/daemon/reducer";
import {
  artifactListQuery,
  filterArtifacts,
  isArtifactFilterActive,
} from "../src/features/artifacts/filters";
import {
  ARTIFACT_KINDS,
  artifactHash,
  artifactKindIcon,
  artifactKindLabel,
  artifactKindVariant,
  artifactShareUrl,
  artifactTitle,
  formatArtifactSize,
} from "../src/features/artifacts/meta";
import { CONFIG_FIELDS } from "../src/features/settings/fields";
import { fakeConnection, fakePlatform } from "./fake-daemon";
import { artifact } from "./fixtures";

const HEX = "0123456789abcdef0123456789abcdef";

/** What `artifactShareUrl` should resolve a relative fallback to in this environment. */
function resolved(path: string): string {
  if (typeof window === "undefined" || !window.location?.origin || window.location.origin === "null") {
    return path;
  }
  return new URL(path, window.location.origin).href;
}

describe("artifactUrls", () => {
  test("builds direct, embed and download capability URLs from an active base URL", () => {
    expect(artifactUrls("http://127.0.0.1:47832", "", HEX)).toEqual({
      direct: `http://127.0.0.1:47832/artifacts/${HEX}`,
      embed: `http://127.0.0.1:47832/artifacts/${HEX}/embed`,
      download: `http://127.0.0.1:47832/artifacts/${HEX}/download`,
    });
    // A remote host targets baseUrl and ignores the local PWA basePath.
    expect(artifactUrls("https://remote.example/", "/apps/leash/", HEX).direct).toBe(
      `https://remote.example/artifacts/${HEX}`,
    );
  });

  test("uses the PWA base path when the active target has no baseUrl", () => {
    expect(artifactUrls("", "/apps/leash/", HEX)).toEqual({
      direct: `/apps/leash/artifacts/${HEX}`,
      embed: `/apps/leash/artifacts/${HEX}/embed`,
      download: `/apps/leash/artifacts/${HEX}/download`,
    });
    expect(artifactUrls("", "/", HEX).embed).toBe(`/artifacts/${HEX}/embed`);
    expect(artifactUrls("", "", HEX).download).toBe(`/artifacts/${HEX}/download`);
  });

  test("percent-encodes the id and tolerates surrounding whitespace", () => {
    expect(artifactUrls("  http://d/  ", "", "a b/c").direct).toBe("http://d/artifacts/a%20b%2Fc");
  });
});

describe("artifactShareUrl", () => {
  test("prefers an absolute daemon URL, else resolves against the active capability URL", () => {
    const active = `http://127.0.0.1:4000/artifacts/${HEX}`;
    expect(artifactShareUrl({ url: "https://public.example/artifacts/x" }, active)).toBe(
      "https://public.example/artifacts/x",
    );
    // List responses return a relative capability path; use the active connection's URL instead.
    expect(artifactShareUrl({ url: `/artifacts/${HEX}` }, active)).toBe(active);
    expect(artifactShareUrl({ url: "" }, active)).toBe(active);
    // Relative fallbacks resolve against the page origin in browsers, and stay relative without one.
    expect(artifactShareUrl({ url: `/artifacts/${HEX}` }, `/apps/leash/artifacts/${HEX}`)).toBe(
      resolved(`/apps/leash/artifacts/${HEX}`),
    );
  });

  test("resolves relative capability URLs against the page origin in a browser", () => {
    expect(artifactShareUrl({ url: `/artifacts/${HEX}` }, `/artifacts/${HEX}`)).toBe(
      resolved(`/artifacts/${HEX}`),
    );
    expect(artifactShareUrl({ url: `/artifacts/${HEX}` }, `/apps/leash/artifacts/${HEX}`)).toBe(
      resolved(`/apps/leash/artifacts/${HEX}`),
    );
    // Absolute daemon URLs and absolute fallbacks are untouched.
    expect(artifactShareUrl({ url: `/artifacts/${HEX}` }, `http://127.0.0.1:4000/artifacts/${HEX}`)).toBe(
      `http://127.0.0.1:4000/artifacts/${HEX}`,
    );
    expect(artifactShareUrl({ url: "https://public.example/artifacts/x" }, `/artifacts/${HEX}`)).toBe(
      "https://public.example/artifacts/x",
    );
  });
});

describe("artifact metadata helpers", () => {
  test("shares kind labels, icons, badge variants and titles", () => {
    expect(ARTIFACT_KINDS).toEqual(["html", "markdown", "image", "video", "file"]);
    expect(artifactKindLabel("html")).toBe("HTML");
    expect(artifactKindLabel("file")).toBe("File");
    expect(artifactKindIcon("video")).toBe("play");
    expect(artifactKindVariant("image")).toBe("success");
    expect(artifactKindVariant("unknown")).toBe("secondary");
    expect(artifactTitle({ title: "Report", original_filename: "r.html", id: "a1" })).toBe("Report");
    expect(artifactTitle({ title: "", original_filename: "r.html", id: "a1" })).toBe("r.html");
    expect(artifactTitle({ title: "", original_filename: null, id: "a1" })).toBe("a1");
  });

  test("formats artifact sizes consistently", () => {
    expect(formatArtifactSize(null)).toBe("—");
    expect(formatArtifactSize(512)).toBe("512 B");
    expect(formatArtifactSize(1024)).toBe("1.0 KB");
    expect(formatArtifactSize(2048)).toBe("2.0 KB");
    expect(formatArtifactSize(15_360)).toBe("15.0 KB");
    expect(formatArtifactSize(15_872)).toBe("15.5 KB");
    expect(formatArtifactSize(100 * 1024)).toBe("100 KB");
    expect(formatArtifactSize(5 * 1024 * 1024)).toBe("5.0 MB");
  });
});

describe("artifact server filter mapping", () => {
  test("builds the daemon list query and detects active filters", () => {
    expect(isArtifactFilterActive()).toBe(false);
    expect(isArtifactFilterActive({ query: "  " })).toBe(false);
    expect(artifactListQuery()).toEqual({ limit: 500 });
    expect(artifactListQuery({ query: " report ", kind: "image", context: "project:p1" })).toEqual({
      limit: 500,
      q: "report",
      kind: "image",
      project_id: "p1",
    });
    expect(artifactListQuery({ context: "session:s1" })).toEqual({ limit: 500, session_id: "s1" });
    expect(artifactListQuery({ context: "room:r1" })).toEqual({ limit: 500, room_id: "r1" });
    expect(isArtifactFilterActive({ context: "project:p1" })).toBe(true);
    expect(isArtifactFilterActive({ kind: "image" })).toBe(true);
  });
});

describe("artifacts_changed reducer event", () => {
  test("asks the store to refetch artifacts and is replayable", () => {
    const s = initialDaemonState();
    const event = { type: "artifacts_changed" } as const;
    expect(reduceDaemonEvent(s, event)).toEqual([{ type: "refresh", target: "artifacts" }]);
    expect(s).toEqual(initialDaemonState());
    expect(isReplayable(event)).toBe(true);
  });
});

describe("artifact state", () => {
  test("removeArtifact drops the row and subtracts its size from total bytes", () => {
    const s = initialDaemonState();
    s.artifacts = [artifact("a", { size_bytes: 100 }), artifact("b", { size_bytes: 250 })];
    s.artifactsTotalBytes = 350;
    removeArtifact(s, "a");
    expect(s.artifacts.map((a) => a.id)).toEqual(["b"]);
    expect(s.artifactsTotalBytes).toBe(250);
    removeArtifact(s, "missing");
    expect(s.artifactsTotalBytes).toBe(250);
  });

  test("refreshArtifacts loads the list and total bytes from the daemon", async () => {
    const artifacts = [
      artifact("a", { size_bytes: 100, title: "Report" }),
      artifact("b", { size_bytes: 250, title: "Chart", kind: "image" }),
    ];
    const store = createDaemonStore(fakeConnection(fakePlatform(), { artifacts }));
    await store.refreshArtifacts();
    expect(store.state.artifacts.map((a) => a.id)).toEqual(["a", "b"]);
    expect(store.state.artifactsTotalBytes).toBe(350);
  });
});

describe("filterArtifacts", () => {
  const list = [
    artifact("a1", { title: "Quarterly report", kind: "html", agent: "claude", session_id: "s1", session_title: "Alpha", size_bytes: 10 }),
    artifact("a2", { title: "Chart", kind: "image", agent: "codex", room_id: "r1", room_title: "Design", size_bytes: 20 }),
    artifact("a3", { title: "Archive", kind: "file", agent: "claude", project_id: "p1", original_filename: "bundle.zip", size_bytes: 30 }),
  ];

  test("searches title, agent, filename, context and id", () => {
    expect(filterArtifacts(list, { query: "quarterly" }).map((a) => a.id)).toEqual(["a1"]);
    expect(filterArtifacts(list, { query: "codex" }).map((a) => a.id)).toEqual(["a2"]);
    expect(filterArtifacts(list, { query: "bundle.zip" }).map((a) => a.id)).toEqual(["a3"]);
    expect(filterArtifacts(list, { query: "design" }).map((a) => a.id)).toEqual(["a2"]);
    expect(filterArtifacts(list, { query: "a3" }).map((a) => a.id)).toEqual(["a3"]);
  });

  test("filters by kind and context, including project union via session/room links", () => {
    expect(filterArtifacts(list, { kind: "image" }).map((a) => a.id)).toEqual(["a2"]);
    expect(filterArtifacts(list, { kind: "all" }).map((a) => a.id)).toEqual(["a1", "a2", "a3"]);
    expect(filterArtifacts(list, { context: "session:s1" }).map((a) => a.id)).toEqual(["a1"]);
    expect(filterArtifacts(list, { context: "room:r1" }).map((a) => a.id)).toEqual(["a2"]);
    expect(filterArtifacts(list, { context: "project:p1" }).map((a) => a.id)).toEqual(["a3"]);
    const lookups = {
      sessionProject: new Map([["s1", "p1"]]),
      roomProject: new Map([["r1", "p1"]]),
      memberSessionProject: new Map([["s2", "p1"]]),
    };
    expect(filterArtifacts(list, { context: "project:p1", lookups }).map((a) => a.id)).toEqual(["a1", "a2", "a3"]);
    expect(
      filterArtifacts([...list, artifact("a4", { session_id: "s2" })], { context: "project:p1", lookups }).map((a) => a.id),
    ).toEqual(["a1", "a2", "a3", "a4"]);
  });

  test("combines kind, context and search filters", () => {
    expect(filterArtifacts(list, { query: "claude", kind: "html" }).map((a) => a.id)).toEqual(["a1"]);
    expect(filterArtifacts(list, { query: "claude", kind: "image" })).toEqual([]);
  });
});

describe("artifact settings fields and hashes", () => {
  test("exposes publicUrl and the four artifact size limits in the settings fields", () => {
    const byPath = new Map(CONFIG_FIELDS.map((f) => [f.path, f]));
    expect(byPath.get("publicUrl")).toMatchObject({
      kind: "text",
      placeholder: "https://host.tailnet.ts.net:8449",
    });
    for (const path of [
      "artifacts.maxTextBytes",
      "artifacts.maxImageBytes",
      "artifacts.maxVideoBytes",
      "artifacts.maxFileBytes",
    ]) {
      expect(byPath.get(path)).toMatchObject({ kind: "number", min: 1, max: 2147483648, integer: true });
    }
    expect(CONFIG_FIELDS.some((f) => f.path.includes("requireAuth"))).toBe(false);
  });

  test("artifactHash deep-links into the artifacts view", () => {
    expect(artifactHash("a b")).toBe("#/artifacts/a%20b");
  });
});
