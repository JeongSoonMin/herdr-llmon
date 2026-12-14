import * as fs from "fs/promises";
import { appHome, checking, readTextFile, setShared, writeTextFile } from "herdr";

export const PROVIDER_KINDS = ["ollama", "lmstudio", "llamacpp", "openai"];

export const PROVIDER_META = {
  ollama: {
    label: "Ollama",
    badge: "OL",
    defaultPort: 11434,
    defaultUrl: "http://127.0.0.1:11434",
  },
  lmstudio: {
    label: "LM Studio",
    badge: "LM",
    defaultPort: 1234,
    defaultUrl: "http://127.0.0.1:1234",
  },
  llamacpp: {
    label: "llama.cpp",
    badge: "LC",
    defaultPort: 8080,
    defaultUrl: "http://127.0.0.1:8080",
  },
  openai: {
    label: "OpenAI / MLX / vLLM",
    badge: "OA",
    defaultPort: 8000,
    defaultUrl: "http://127.0.0.1:8000",
  },
};

export function defaultEndpoints() {
  return [
    {
      id: "ollama",
      name: "Ollama",
      kind: "ollama",
      url: "http://127.0.0.1:11434",
      token: "",
      enabled: true,
      builtin: true,
    },
    {
      id: "lmstudio",
      name: "LM Studio",
      kind: "lmstudio",
      url: "http://127.0.0.1:1234",
      token: "",
      enabled: true,
      builtin: true,
    },
    {
      id: "lmstudio-bionic",
      name: "LM Studio Bionic",
      kind: "lmstudio",
      badge: "LMB",
      url: "http://127.0.0.1:1235",
      token: "",
      enabled: true,
      builtin: true,
    },
    {
      id: "llamacpp",
      name: "llama.cpp",
      kind: "llamacpp",
      url: "http://127.0.0.1:8080",
      token: "",
      enabled: true,
      builtin: true,
    },
    {
      id: "openai-local",
      name: "MLX / vLLM",
      kind: "openai",
      url: "http://127.0.0.1:8000",
      token: "",
      enabled: true,
      builtin: true,
    },
  ];
}

function joinPath(...parts) {
  return parts
    .filter((p) => p !== undefined && p !== null && p !== "")
    .map((p, idx) => {
      const s = String(p).replace(/\\/g, "/");
      return idx === 0 ? s.replace(/\/+$/, "") : s.replace(/^\/+|\/+$/g, "");
    })
    .filter(Boolean)
    .join("/");
}

export function configDir() {
  return joinPath(appHome(), "data", "llmon");
}

export function configPath() {
  return joinPath(configDir(), "config.json");
}

export function normalizeEndpointUrl(raw) {
  let s = String(raw ?? "").trim();
  if (!s) throw new Error("Endpoint URL cannot be empty.");
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
    s = `http://${s}`;
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error(`Invalid URL: "${raw}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL scheme "${parsed.protocol}" (use http:// or https://).`);
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.protocol}//${parsed.host}${cleanPath === "/" ? "" : cleanPath}`;
}

function normalizeKind(kind) {
  const k = String(kind ?? "").trim().toLowerCase();
  return PROVIDER_KINDS.includes(k) ? k : "openai";
}

function sanitizeId(raw, fallback) {
  const cleaned = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || fallback;
}

function sanitizeBadge(raw) {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 4);
  return cleaned || null;
}

export function normalizeEndpointEntry(entry, fallbackId = "custom") {
  if (!entry || typeof entry !== "object") return null;
  const kind = normalizeKind(entry.kind);
  const meta = PROVIDER_META[kind];
  let url;
  try {
    url = normalizeEndpointUrl(entry.url || meta.defaultUrl);
  } catch {
    return null;
  }
  const id = sanitizeId(entry.id, fallbackId);
  const name = String(entry.name ?? "").trim() || meta.label;
  const token = typeof entry.token === "string" ? entry.token.trim() : "";
  const enabled = typeof entry.enabled === "boolean" ? entry.enabled : true;
  const builtin = Boolean(entry.builtin);
  const badge = sanitizeBadge(entry.badge);
  const allowApiUnload = Boolean(entry.allowApiUnload);
  const out = { id, name, kind, url, token, enabled, builtin };
  if (badge) out.badge = badge;
  if (allowApiUnload) out.allowApiUnload = true;
  return out;
}

export function normalizeConfig(raw) {
  const defaults = defaultEndpoints();
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.endpoints)) {
    return { version: 1, endpoints: defaults };
  }

  const seenIds = new Set();
  const endpoints = [];
  const defaultById = new Map(defaults.map((d) => [d.id, d]));

  for (let i = 0; i < raw.endpoints.length; i++) {
    const item = raw.endpoints[i];
    const normalized = normalizeEndpointEntry(item, `endpoint-${i + 1}`);
    if (!normalized) continue;
    let id = normalized.id;
    let suffix = 2;
    while (seenIds.has(id)) {
      id = `${normalized.id}-${suffix++}`;
    }
    seenIds.add(id);
    const def = defaultById.get(id);
    const builtin = Boolean(def) || normalized.builtin;
    const merged = { ...normalized, id, builtin };
    if (def?.badge && !merged.badge) {
      merged.badge = def.badge;
    }
    endpoints.push(merged);
  }

  for (const def of defaults) {
    if (!seenIds.has(def.id)) {
      endpoints.push({ ...def });
      seenIds.add(def.id);
    }
  }

  return { version: 1, endpoints };
}

export function makeCustomEndpointId(name, existingEndpoints) {
  const base = sanitizeId(name, "custom");
  const used = new Set((existingEndpoints ?? []).map((e) => e.id));
  if (!used.has(base)) return base;
  let i = 2;
  while (used.has(`${base}-${i}`)) i++;
  return `${base}-${i}`;
}

export function bumpRevision() {
  if (checking()) return;
  try {
    setShared("llmon.revision", Date.now());
  } catch {
    // Ignore when shared store is unavailable.
  }
}

// Corrupt or unreadable config falls back to defaults so the panel still renders;
// the raw file stays untouched until an explicit save repairs it via CAS.
export async function loadConfig() {
  if (checking()) return { version: 1, endpoints: defaultEndpoints() };
  try {
    const text = await readTextFile(configPath());
    if (text === null) return { version: 1, endpoints: defaultEndpoints() };
    const parsed = JSON.parse(text);
    return normalizeConfig(parsed);
  } catch {
    return { version: 1, endpoints: defaultEndpoints() };
  }
}

export async function saveConfig(config) {
  const normalized = normalizeConfig(config);
  if (checking()) return normalized;
  const path = configPath();
  const dir = configDir();
  const json = `${JSON.stringify(normalized, null, 2)}\n`;
  await fs.mkdir(dir, { recursive: true });
  // CAS commit against the on-disk snapshot: if the file changed underneath us
  // (manual edit or another llmon surface), refuse instead of clobbering —
  // callers surface the error through their own feedback path.
  const prev = await readTextFile(path).catch(() => null);
  await writeTextFile(path, json, prev);
  bumpRevision();
  return normalized;
}
