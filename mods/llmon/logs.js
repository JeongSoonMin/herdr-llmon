// Log-source discovery + tail fetching for the detail window's Logs tab.
// Servers that write their own log files on disk (LM Studio, LM Studio Bionic,
// Ollama, Splash) can be tailed live; llama.cpp / MLX / vLLM print to stdout
// and have no file to follow. All IO goes through injectable deps (execFn/
// homeFn/platform) so the module stays unit-testable under plain Node with stubs.
import { exec, home } from "herdr";

/**
 * @typedef {Object} ExecResult
 * @property {number} code
 * @property {string} [stdout]
 * @property {string} [stderr]
 */
/**
 * @typedef {Object} LogDeps
 * @property {(cmd: string, args?: string[], opts?: { timeout?: number }) => Promise<ExecResult>} [execFn]
 * @property {() => string} [homeFn]
 * @property {string} [platform]
 * @property {number} [maxLines]
 */
/** @typedef {{ key: string, label: string, path: string }} LogSource */

export const LOG_MAX_LINES = 400; // lines kept and shown per tail
export const LOG_REFRESH_MS = 1500; // live-tail cadence while the Logs tab is open
export const LOG_SCAN_MS = 15000; // sources are re-discovered at most every N ms

// ANSI escape cleaning for tailed logs: LLM servers write colour codes (SGR),
// cursor moves and OSC title/hyperlink sequences into their log files, and the
// plain-text Lines pane would render them as mojibake. Three-way pattern:
// OSC (terminated by BEL or ST — spaces allowed in the payload), CSI
// (parameters + intermediates + final byte), and other 2-char Fe escapes.
// Carriage returns are content, not escapes, and stay.
const ANSI_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

/** Removes every ANSI escape sequence from log text. */
export function stripAnsi(text) {
  return String(text ?? "").replace(ANSI_RE, "");
}

/** @param {...string} parts */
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

// "…/2026-12/2026-12-05.3.log" -> [2026, 12, 2026, 12, 5, 3] for ordering;
// null when the name does not follow LM Studio's dated log convention.
/** @param {string} path @returns {number[] | null} */
export function logFileSortKey(path) {
  const m = /(\d{4})-(\d{2})\/(\d{4})-(\d{2})-(\d{2})\.(\d+)\.log$/i.exec(String(path ?? ""));
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])];
}

/** @param {string} text @returns {string[]} */
export function splitLogLines(text) {
  // Stripped at the data layer so every consumer (the Lines pane, future copy
  // actions) sees plain text — the pane renders raw strings, and a server's
  // colour codes would show up as escape mojibake.
  const s = stripAnsi(text);
  if (!s) return [];
  // One trailing newline only (CRLF on Windows, LF on POSIX): stripAnsi leaves
  // \r as content, but a line-ending \r is terminator, not content.
  const body = s.endsWith("\r\n")
    ? s.slice(0, -2)
    : s.endsWith("\n") || s.endsWith("\r")
      ? s.slice(0, -1)
      : s;
  return body.split(/\r?\n/);
}

/** @param {ExecResult | null} res @returns {string[]} */
function stdoutLines(res) {
  return String(res?.stdout ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** PowerShell output and home() on Windows use backslashes; store forward slashes. */
function normalizeSlashes(path) {
  return String(path ?? "").replace(/\\/g, "/");
}

// Windows has no find/ls/tail/test toolchain, so discovery and tailing go
// through PowerShell (ships with Windows 10+). Paths are passed as
// single-quoted -LiteralPath literals, so a quote in a path is doubled
// instead of shell-escaped, and no user data ever reaches a shell parser.
function psQuote(value) {
  return `'${String(value ?? "").replace(/'/g, "''")}'`;
}

async function runPowerShell(deps, script, timeout = 3000) {
  const execFn = deps.execFn ?? exec;
  return execFn("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { timeout });
}

// Newest *.log within depth 2 of root, by LastWriteTime — the Windows
// counterpart of `find -maxdepth 2` + `ls -t`.
async function windowsFindNewestLog(rootDir, deps) {
  const script = [
    `$root = ${psQuote(rootDir)}`,
    `Get-ChildItem -LiteralPath $root -Recurse -Filter '*.log' -File -ErrorAction SilentlyContinue |`,
    `  Where-Object { ($_.FullName.Substring($root.Length) -replace '^[/\\\\]+', '' -split '[/\\\\]').Count -le 2 } |`,
    `  Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName`,
  ].join("\n");
  try {
    const res = await runPowerShell(deps, script);
    if (!res || res.code !== 0) return null;
    const first = stdoutLines(res)[0];
    return first ? normalizeSlashes(first) : null;
  } catch {
    return null;
  }
}

async function windowsTestFile(path, deps) {
  try {
    const res = await runPowerShell(
      deps,
      `if (Test-Path -LiteralPath ${psQuote(path)} -PathType Leaf) { exit 0 } else { exit 1 }`,
      2000,
    );
    return Boolean(res && res.code === 0);
  } catch {
    return false;
  }
}

// Newest of the given existing files by LastWriteTime (the Windows
// counterpart of `ls -t` on the candidate list).
async function windowsNewestPath(paths, deps) {
  if (!paths.length) return null;
  const script = [
    `$paths = @(${paths.map((p) => psQuote(p)).join(", ")})`,
    `$paths | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |`,
    `  Sort-Object { (Get-Item -LiteralPath $_).LastWriteTime } -Descending | Select-Object -First 1`,
  ].join("\n");
  try {
    const res = await runPowerShell(deps, script);
    if (!res || res.code !== 0) return null;
    const first = stdoutLines(res)[0];
    return first ? normalizeSlashes(first) : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} rootDir
 * @param {LogDeps} deps
 * @returns {Promise<string[]>}
 */
async function findLogFiles(rootDir, deps) {
  const execFn = deps.execFn ?? exec;
  try {
    const res = await execFn(
      "find",
      [rootDir, "-maxdepth", "2", "-name", "*.log", "-type", "f"],
      { timeout: 3000 }
    );
    if (!res || res.code !== 0) return [];
    return stdoutLines(res);
  } catch {
    return [];
  }
}

// Newest file by mtime (`ls -t`), falling back to the dated-name key order when
// ls is unavailable. The active server is whichever file was written last, so
// mtime wins over filename order.
/**
 * @param {string[]} paths
 * @param {LogDeps} deps
 * @returns {Promise<string | null>}
 */
async function newestLogFile(paths, deps) {
  if (!paths.length) return null;
  const execFn = deps.execFn ?? exec;
  try {
    const res = await execFn("ls", ["-t", "--", ...paths], { timeout: 3000 });
    const sorted = stdoutLines(res?.code === 0 ? res : null);
    if (sorted.length) return sorted[0];
  } catch {
    // fall through to the name-order fallback
  }
  let best = paths[0];
  let bestKey = logFileSortKey(best);
  for (const candidate of paths.slice(1)) {
    const candKey = logFileSortKey(candidate);
    if (!candKey) continue;
    if (!bestKey || compareKeys(candKey, bestKey) > 0) {
      best = candidate;
      bestKey = candKey;
    }
  }
  return best;
}

/** @param {number[]} a @param {number[]} b @returns {number} */
function compareKeys(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? -1) - (b[i] ?? -1);
    if (diff !== 0) return diff;
  }
  return 0;
}

// Returns [{ key, label, path }] — one entry per distinct log file location
// with content: LM Studio / Bionic server-log dirs (newest file each), the
// Ollama server.log, and the Splash launchd log. `key` is stable across
// re-scans so a user's source choice survives rotation into a newer dated file.
/**
 * @param {any[]} endpoints
 * @param {LogDeps} [deps]
 * @returns {Promise<LogSource[]>}
 */
export async function discoverLogSources(endpoints, deps = {}) {
  const platform = String(deps.platform ?? "macos");
  const isWindows = platform === "windows";
  const homeDir = String((deps.homeFn ?? home)() ?? "").replace(/\/+$/, "");
  if (!homeDir) return [];

  const enabled = (endpoints ?? []).filter((e) => e && e.enabled !== false);
  /** @type {Map<string, LogSource>} */
  const sources = new Map();
  const pathsSeen = new Set();

  /**
   * @param {string} sourceKey
   * @param {string} label
   * @param {string | null} path
   */
  const addSource = (sourceKey, label, path) => {
    if (!path || pathsSeen.has(path)) return;
    pathsSeen.add(path);
    sources.set(sourceKey, { key: sourceKey, label, path });
  };

  if (enabled.some((e) => e.kind === "lmstudio")) {
    const roots = [
      { dir: joinPath(homeDir, ".lmstudio", "server-logs"), label: "LM Studio" },
      {
        dir: joinPath(homeDir, ".lmstudio", "apps", "bionic", "server-logs"),
        label: "LM Studio Bionic",
      },
    ];
    for (const root of roots) {
      if (isWindows) {
        addSource(`lmstudio::${root.dir}`, root.label, await windowsFindNewestLog(root.dir, deps));
        continue;
      }
      const files = await findLogFiles(root.dir, deps);
      if (!files.length) continue;
      addSource(`lmstudio::${root.dir}`, root.label, await newestLogFile(files, deps));
    }
  }

  for (const ep of enabled.filter((e) => e.kind === "ollama")) {
    const serverLog = joinPath(homeDir, ".ollama", "logs", "server.log");
    if (pathsSeen.has(serverLog)) continue;
    if (isWindows) {
      if (await windowsTestFile(serverLog, deps)) addSource(`ollama::${ep.id}`, ep.name || "Ollama", serverLog);
      continue;
    }
    const execFn = deps.execFn ?? exec;
    try {
      const res = await execFn("test", ["-f", serverLog], { timeout: 2000 });
      if (res && res.code === 0) addSource(`ollama::${ep.id}`, ep.name || "Ollama", serverLog);
    } catch {
      // probe failed — treat as no log file
    }
  }

  // Splash (launchd-managed resident server) redirects stdout/stderr to
  // ~/.cache/splash/splash-m1.log. Splash speaks the OpenAI API, so attribute
  // the log to enabled OpenAI-kind endpoints; the file only exists once a
  // splash server has run here, so the probe itself is the gate. Keyed by
  // endpoint id so pickActiveLogSourceKey auto-selects it while splash serves.
  const splashLog = joinPath(homeDir, ".cache", "splash", "splash-m1.log");
  for (const ep of enabled.filter((e) => e.kind === "openai")) {
    if (pathsSeen.has(splashLog)) break;
    if (isWindows && (await windowsTestFile(splashLog, deps))) {
      addSource(`openai::${ep.id}`, ep.name || "Splash", splashLog);
      continue;
    }
    const execFn = deps.execFn ?? exec;
    try {
      const res = await execFn("test", ["-f", splashLog], { timeout: 2000 });
      if (res && res.code === 0) addSource(`openai::${ep.id}`, ep.name || "Splash", splashLog);
    } catch {
      // probe failed — treat as no log file
    }
  }

  return [...sources.values()];
}

// Picks the source of an LLM server that is active right now: online with at
// least one loaded model in the latest poll. Exact endpoint-id keys win
// (Ollama embeds the id); LM Studio's main and Bionic roots share a kind, so
// when several roots of one active kind exist, the file written last belongs to
// the server actually serving — newest mtime wins. Returns null when no active
// server matches a discovered source; callers then fall back to their own
// default. Never throws.
/**
 * @param {LogSource[]} sources
 * @param {{ endpointId?: string, kind?: string, online?: boolean, models?: unknown[] }[]} [statuses]
 * @param {LogDeps} [deps]
 * @returns {Promise<string | null>}
 */
export async function pickActiveLogSourceKey(sources, statuses, deps = {}) {
  const list = Array.isArray(sources) ? sources : [];
  if (!list.length) return null;
  const active = (Array.isArray(statuses) ? statuses : []).filter(
    (st) => st && st.online !== false && Array.isArray(st.models) && st.models.length > 0
  );
  if (!active.length) return null;

  // Exact endpoint-id keys win first (Ollama keys embed the id).
  for (const st of active) {
    const hit = list.find((src) => src.key === `${st.kind}::${st.endpointId}`);
    if (hit) return hit.key;
  }

  // Kind-level candidates: LM Studio roots don't carry endpoint ids, so match
  // by the `kind::` prefix instead.
  const prefixes = [...new Set(active.map((st) => `${st.kind}::`))];
  const candidates = list.filter((src) => prefixes.some((p) => src.key.startsWith(p)));
  if (!candidates.length) return null;
  if (candidates.length === 1) return candidates[0].key;

  // Several roots for one active kind: a single `ls -t` (PowerShell
  // LastWriteTime on Windows) ranks them newest-first, i.e. the root whose
  // log is being written right now is the active server.
  if (String(deps.platform ?? "") === "windows") {
    const newest = await windowsNewestPath(candidates.map((c) => c.path), deps);
    const hit = candidates.find((c) => c.path === newest);
    if (hit) return hit.key;
    return candidates[0].key;
  }
  const execFn = deps.execFn ?? exec;
  try {
    const res = await execFn("ls", ["-t", "--", ...candidates.map((c) => c.path)], { timeout: 3000 });
    if (res && res.code === 0) {
      const byPath = new Map(candidates.map((c) => [c.path, c.key]));
      for (const line of stdoutLines(res)) {
        const hit = byPath.get(line);
        if (hit) return hit;
      }
    }
  } catch {
    // fall through to discovery order
  }
  return candidates[0].key;
}

// Last N lines of a log file via `tail` (PowerShell Get-Content -Tail on
// Windows), avoiding readTextFile's size cap on large, fast-growing logs.
// Never throws; failures come back as { ok:false }.
/**
 * @param {string | null} path
 * @param {LogDeps} [deps]
 * @returns {Promise<{ ok: boolean, path?: string, lines?: string[], error?: string }>}
 */
export async function fetchLogTail(path, deps = {}) {
  const execFn = deps.execFn ?? exec;
  if (!path) return { ok: false, error: "No log file selected" };
  const maxLines =
    Number.isFinite(deps.maxLines) && deps.maxLines > 0 ? Math.floor(deps.maxLines) : LOG_MAX_LINES;
  if (String(deps.platform ?? "") === "windows") {
    try {
      const res = await runPowerShell(
        deps,
        `Get-Content -LiteralPath ${psQuote(path)} -Tail ${maxLines} -Encoding UTF8 -ErrorAction Stop`,
        4000,
      );
      if (!res) return { ok: false, error: "powershell failed to run" };
      if (res.code !== 0) {
        return {
          ok: false,
          error: String(res.stderr ?? "").trim() || `powershell exited with ${res.code}`,
        };
      }
      return { ok: true, path, lines: splitLogLines(res.stdout) };
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) };
    }
  }
  try {
    const res = await execFn("tail", ["-n", String(maxLines), path], { timeout: 4000 });
    if (!res) return { ok: false, error: "tail failed to run" };
    if (res.code !== 0) {
      return {
        ok: false,
        error: String(res.stderr ?? "").trim() || `tail exited with ${res.code}`,
      };
    }
    return { ok: true, path, lines: splitLogLines(res.stdout) };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }
}