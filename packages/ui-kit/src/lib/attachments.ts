import type { PromptFile } from "../daemon/generated/protocol";

export const MAX_PENDING_IMAGES = 8;
export const MAX_PENDING_FILES = 8;
export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_TOTAL_FILE_BYTES = 1024 * 1024;

/** A picker hint; the browser still lets the user pick anything and the checks below reject it. */
export const ATTACH_ACCEPT =
  "image/*,text/*,.md,.markdown,.log,.json,.jsonl,.yaml,.yml,.toml,.csv,.tsv,.xml,.html,.css,.js,.jsx,.ts,.tsx,.rs,.py,.go,.java,.c,.h,.cpp,.hpp,.cs,.rb,.php,.swift,.sh,.bash,.zsh,.sql,.ini,.conf,.env,.gitignore,.dockerfile,.lock";

const TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "markdown",
  "mdx",
  "log",
  "json",
  "jsonl",
  "ndjson",
  "yaml",
  "yml",
  "toml",
  "csv",
  "tsv",
  "xml",
  "html",
  "htm",
  "css",
  "scss",
  "less",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "mts",
  "cts",
  "rs",
  "py",
  "pyi",
  "go",
  "java",
  "kt",
  "kts",
  "c",
  "h",
  "cc",
  "cpp",
  "cxx",
  "hpp",
  "hh",
  "cs",
  "rb",
  "php",
  "swift",
  "scala",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "bat",
  "cmd",
  "sql",
  "graphql",
  "gql",
  "ini",
  "cfg",
  "conf",
  "env",
  "properties",
  "lock",
  "dockerfile",
  "makefile",
  "justfile",
  "procfile",
  "gemfile",
  "rakefile",
  "readme",
  "license",
  "changelog",
  "authors",
  "notice",
  "gitignore",
  "gitattributes",
  "editorconfig",
  "lua",
  "r",
  "pl",
  "pm",
  "ex",
  "exs",
  "erl",
  "hrl",
  "clj",
  "cljs",
  "cljc",
  "edn",
  "hs",
  "lhs",
  "ml",
  "mli",
  "fs",
  "fsx",
  "vb",
  "asm",
  "s",
  "v",
  "sv",
  "vhd",
  "vhdl",
  "tex",
  "bib",
  "rst",
  "adoc",
  "org",
  "diff",
  "patch",
]);

const TEXT_MIMES = new Set([
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/xhtml+xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/javascript",
  "application/typescript",
  "application/x-sh",
  "application/x-shellscript",
  "application/sql",
  "application/graphql",
]);

export interface PreparedPromptFile extends PromptFile {
  id: string;
  data_b64: string;
  size: number;
}

export function fileExtension(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf(".");
  if (dot < 0) return base.toLowerCase();
  if (dot === 0) return base.slice(1).toLowerCase();
  return base.slice(dot + 1).toLowerCase();
}

export function looksLikeImage(file: File): boolean {
  return file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|svg|avif)$/i.test(file.name);
}

export function isTextFile(file: File): boolean {
  const mime = file.type.toLowerCase();
  if (mime.startsWith("text/") || TEXT_MIMES.has(mime)) return true;
  return TEXT_EXTENSIONS.has(fileExtension(file.name));
}

export function fileSizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Reads a text file and validates that it is UTF-8 before it goes to the daemon. */
export async function preparePromptFile(file: File): Promise<PreparedPromptFile> {
  const name = file.name || "file.txt";
  if (!isTextFile(file)) {
    throw new Error(`Only text files can be attached: ${name}`);
  }
  if (file.size > MAX_FILE_BYTES) {
    throw new Error(`${name} is larger than ${fileSizeLabel(MAX_FILE_BYTES)}`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${name} is not valid UTF-8 text`);
  }
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return {
    id,
    data_b64: toBase64(bytes),
    mime_type: file.type || "text/plain",
    name,
    size: bytes.byteLength,
  };
}
