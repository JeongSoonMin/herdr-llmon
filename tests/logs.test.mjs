// Tests for the detail window's live log tail (mods/llmon/logs.js):
//   - splitLogLines / logFileSortKey (pure)
//   - discoverLogSources (find/ls/test against a fixture home, real binaries
//     via the runtime stub's exec)
//   - pickActiveLogSourceKey (active-server default selection)
//   - fetchLogTail (tail against fixture files, including >cap truncation)
// Run from the repo root: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import fs from "node:fs/promises";
import { mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

register("./runtime-hook.mjs", import.meta.url);

const { exec: stubExec } = await import("./runtime-stub.mjs");
const {
  LOG_MAX_LINES,
  splitLogLines,
  stripAnsi,
  logFileSortKey,
  discoverLogSources,
  fetchLogTail,
  pickActiveLogSourceKey,
} = await import("../mods/llmon/logs.js");

// --- fixtures -----------------------------------------------------------------

async function makeFixtureHome() {
  const dir = mkdtempSync(join(tmpdir(), "llmon-logs-"));
  // LM Studio main server logs: name order and mtime order deliberately differ
  // (02 is the later date but the older write) so newest-by-mtime is provable.
  const lmsDir = join(dir, ".lmstudio", "server-logs", "2026-12");
  await fs.mkdir(lmsDir, { recursive: true });
  writeFileSync(join(lmsDir, "2026-12-01.1.log"), "[INFO] main server a\n");
  writeFileSync(join(lmsDir, "2026-12-02.1.log"), "[INFO] main server b\n");
  writeFileSync(join(dir, ".lmstudio", "server-logs", "2026-12", "notes.txt"), "ignore me\n");
  await fs.mkdir(join(dir, ".lmstudio", "server-logs", "deep", "x", "y"), { recursive: true });
  writeFileSync(join(dir, ".lmstudio", "server-logs", "deep", "x", "y", "z.log"), "too deep\n");
  const older = new Date(Date.now() - 3600_000);
  utimesSync(join(lmsDir, "2026-12-02.1.log"), older, older);

  // Bionic server logs (separate app dir, same convention).
  const bionicDir = join(dir, ".lmstudio", "apps", "bionic", "server-logs", "2026-12");
  await fs.mkdir(bionicDir, { recursive: true });
  writeFileSync(join(bionicDir, "2026-12-05.1.log"), "[INFO] bionic server\n");

  // Ollama server log.
  const ollamaDir = join(dir, ".ollama", "logs");
  await fs.mkdir(ollamaDir, { recursive: true });
  writeFileSync(join(ollamaDir, "server.log"), "[INFO] ollama up\n");

  // Splash server log (launchd stdout/stderr redirect).
  const splashDir = join(dir, ".cache", "splash");
  await fs.mkdir(splashDir, { recursive: true });
  writeFileSync(join(splashDir, "splash-m1.log"), "[INFO] splash up\n");
  return dir;
}

const homeDeps = (dir) => ({ homeFn: () => dir, platform: "macos" });

// --- Windows (PowerShell) simulation ----------------------------------------
// Real PowerShell does not exist on the test host, so this stub emulates the
// scripts logs.js issues against the fixture home: Get-ChildItem depth-2
// newest by mtime, Test-Path, Get-Content -Tail, and the $paths
// LastWriteTime ranking. It asserts every call goes through `powershell`
// and parses the single-quoted -LiteralPath literals back out.
function psLiteral(script, occurrence = 0) {
  const matches = [...script.matchAll(/'((?:[^']|'')*)'/g)];
  return matches[occurrence] ? matches[occurrence][1].replace(/''/g, "'") : "";
}

function windowsStubExec(cmd, args = []) {
  if (cmd !== "powershell") {
    return Promise.resolve({ code: 127, stdout: "", stderr: `unexpected ${cmd}` });
  }
  const script = args[args.length - 1] ?? "";
  if (script.includes("Get-ChildItem")) {
    const root = psLiteral(script);
    const found = [];
    const walk = (dir, depth) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isFile() && e.name.toLowerCase().endsWith(".log") && depth <= 2) found.push(p);
        else if (e.isDirectory() && depth < 2) walk(p, depth + 1);
      }
    };
    walk(root, 1);
    found.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    return Promise.resolve({ code: 0, stdout: found[0] ? `${found[0]}\r\n` : "", stderr: "" });
  }
  if (script.includes("Test-Path") && script.includes("exit 0")) {
    let ok = false;
    try {
      ok = statSync(psLiteral(script)).isFile();
    } catch {}
    return Promise.resolve({ code: ok ? 0 : 1, stdout: "", stderr: "" });
  }
  if (script.includes("Get-Content")) {
    const tail = Number(/-Tail\s+(\d+)/.exec(script)?.[1] ?? 400);
    try {
      const lines = readFileSync(psLiteral(script), "utf8").split(/\r?\n/);
      if (lines.length && lines[lines.length - 1] === "") lines.pop();
      return Promise.resolve({ code: 0, stdout: lines.slice(-tail).join("\r\n") + "\r\n", stderr: "" });
    } catch (err) {
      return Promise.resolve({ code: 1, stdout: "", stderr: String(err.message) });
    }
  }
  if (script.includes("$paths")) {
    const paths = [...script.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, "'"));
    const existing = paths.filter((p) => {
      try {
        return statSync(p).isFile();
      } catch {
        return false;
      }
    });
    existing.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    return Promise.resolve({ code: 0, stdout: existing[0] ? `${existing[0]}\r\n` : "", stderr: "" });
  }
  return Promise.resolve({ code: 1, stdout: "", stderr: "unrecognized powershell script" });
}

const windowsDeps = (dir) => ({ homeFn: () => dir, platform: "windows", execFn: windowsStubExec });

const ENDPOINTS = [
  { id: "lmstudio", kind: "lmstudio", enabled: true },
  { id: "lmstudio-bionic", kind: "lmstudio", enabled: true },
  { id: "ollama", kind: "ollama", enabled: true },
];

// --- pure helpers ---------------------------------------------------------------

test("splitLogLines trims one trailing newline and splits CRLF", () => {
  assert.deepEqual(splitLogLines(""), []);
  assert.deepEqual(splitLogLines("\n"), [""]);
  assert.deepEqual(splitLogLines("a\n"), ["a"]);
  assert.deepEqual(splitLogLines("a\r\nb"), ["a", "b"]);
  assert.deepEqual(splitLogLines("a\n\n"), ["a", ""]);
});

test("stripAnsi removes SGR colours, cursor/erase CSI and OSC sequences", () => {
  assert.equal(stripAnsi("\x1b[32mINFO\x1b[0m server started"), "INFO server started");
  assert.equal(stripAnsi("\x1b[1;33mWARN\x1b[0m \x1b[4mcareful\x1b[24m"), "WARN careful");
  // \r is log content, not an escape — it stays.
  assert.equal(stripAnsi("\x1b[2K\x1b[1G\rline reset"), "\rline reset");
  assert.equal(stripAnsi("\x1b]0;LM Studio\x07title gone"), "title gone");
  assert.equal(stripAnsi("\x1b[?25lhidden cursor\x1b[?25h"), "hidden cursor");
  assert.equal(stripAnsi("plain \x1b[38;5;208morange\x1b[m text"), "plain orange text");
  assert.equal(stripAnsi("no escapes here"), "no escapes here");
  assert.equal(stripAnsi(null), "");
  assert.equal(stripAnsi(undefined), "");
});

test("splitLogLines strips ANSI before splitting (data-layer cleaning)", () => {
  assert.deepEqual(
    splitLogLines("\x1b[32m[INFO]\x1b[0m loaded model\n\x1b[31m[ERR]\x1b[0m failed\r\nnext line"),
    ["[INFO] loaded model", "[ERR] failed", "next line"],
  );
  // A line that was purely escape sequences becomes empty but keeps its slot.
  assert.deepEqual(splitLogLines("\x1b[32m\x1b[0m\nreal"), ["", "real"]);
});

test("logFileSortKey parses LM Studio dated names only", () => {
  assert.deepEqual(logFileSortKey("/h/.lmstudio/server-logs/2026-12/2026-12-05.3.log"), [
    2026, 12, 2026, 12, 5, 3,
  ]);
  assert.equal(logFileSortKey("/h/server.log"), null);
});

// --- discovery --------------------------------------------------------------------

test("discoverLogSources finds newest file per app dir plus ollama", async () => {
  const dir = await makeFixtureHome();
  const sources = await discoverLogSources(ENDPOINTS, homeDeps(dir));
  assert.equal(sources.length, 3);

  const byLabel = Object.fromEntries(sources.map((s) => [s.label, s]));
  // mtime wins over filename order: 01.1 was written after 02.1.
  assert.ok(byLabel["LM Studio"].path.endsWith("2026-12-01.1.log"));
  assert.ok(byLabel["LM Studio Bionic"].path.endsWith("2026-12-05.1.log"));
  assert.ok(byLabel.Ollama.path.endsWith(join(".ollama", "logs", "server.log")));
  // keys are stable identifiers, distinct per root
  assert.notEqual(byLabel["LM Studio"].key, byLabel["LM Studio Bionic"].key);
});

test("discoverLogSources skips disabled kinds and missing dirs", async () => {
  const dir = await makeFixtureHome();
  // ollama endpoint disabled + no lmstudio endpoints -> nothing
  assert.deepEqual(
    await discoverLogSources([{ id: "ollama", kind: "ollama", enabled: false }], homeDeps(dir)),
    []
  );
  // lmstudio only, ollama dir removed from the fixture
  const { rm } = await import("node:fs/promises");
  await rm(join(dir, ".ollama"), { recursive: true, force: true });
  const sources = await discoverLogSources(
    [{ id: "lmstudio", kind: "lmstudio", enabled: true }],
    homeDeps(dir)
  );
  assert.equal(sources.length, 2); // main + bionic roots still have files
});

test("discoverLogSources finds newest file per app dir plus ollama on windows", async () => {
  const dir = await makeFixtureHome();
  const sources = await discoverLogSources(ENDPOINTS, windowsDeps(dir));
  assert.equal(sources.length, 3);

  const byLabel = Object.fromEntries(sources.map((s) => [s.label, s]));
  // mtime wins over filename order: 01.1 was written after 02.1.
  assert.ok(byLabel["LM Studio"].path.endsWith("2026-12-01.1.log"));
  assert.ok(byLabel["LM Studio Bionic"].path.endsWith("2026-12-05.1.log"));
  assert.ok(byLabel.Ollama.path.endsWith(join(".ollama", "logs", "server.log")));
});

test("discoverLogSources returns nothing on empty home", async () => {
  assert.deepEqual(await discoverLogSources(ENDPOINTS, { homeFn: () => "", platform: "windows" }), []);
  assert.deepEqual(await discoverLogSources(ENDPOINTS, { homeFn: () => "", platform: "macos" }), []);
});

test("newestLogFile falls back to dated-name order when ls fails", async () => {
  const dir = await makeFixtureHome();
  // passthrough exec that only breaks `ls`
  const execFn = async (cmd, args, opts) =>
    cmd === "ls" ? { code: 127, stdout: "", stderr: "ls missing" } : stubExec(cmd, args, opts);
  const sources = await discoverLogSources([{ id: "lmstudio", kind: "lmstudio", enabled: true }], {
    ...homeDeps(dir),
    execFn,
  });
  const main = sources.find((s) => s.label === "LM Studio");
  assert.ok(main.path.endsWith("2026-12-02.1.log")); // later date wins by name key
});

test("discoverLogSources finds the splash log for an enabled openai endpoint", async () => {
  const dir = await makeFixtureHome();
  const sources = await discoverLogSources(
    [{ id: "openai-local", name: "MLX / vLLM", kind: "openai", enabled: true }],
    homeDeps(dir)
  );
  assert.equal(sources.length, 1);
  assert.equal(sources[0].key, "openai::openai-local");
  assert.equal(sources[0].label, "MLX / vLLM");
  assert.ok(sources[0].path.endsWith(join(".cache", "splash", "splash-m1.log")));
});

test("splash log is skipped without an openai endpoint or the log file", async () => {
  const dir = await makeFixtureHome();
  // a stdout-only kind (llama.cpp) never attributes the splash log
  assert.deepEqual(
    await discoverLogSources([{ id: "lc", kind: "llamacpp", enabled: true }], homeDeps(dir)),
    []
  );
  // openai endpoint but no splash log file on disk
  const { rm } = await import("node:fs/promises");
  await rm(join(dir, ".cache"), { recursive: true, force: true });
  assert.deepEqual(
    await discoverLogSources(
      [{ id: "openai-local", kind: "openai", enabled: true }],
      homeDeps(dir)
    ),
    []
  );
});

// --- active-server default pick ---------------------------------------------------

test("pickActiveLogSourceKey matches an ollama endpoint by id", async () => {
  const dir = await makeFixtureHome();
  const sources = await discoverLogSources(ENDPOINTS, homeDeps(dir));
  // lmstudio is online but idle; only the ollama server has a loaded model.
  const picked = await pickActiveLogSourceKey(sources, [
    { endpointId: "lmstudio", kind: "lmstudio", online: true, models: [] },
    { endpointId: "ollama", kind: "ollama", online: true, models: [{ modelId: "llama3" }] },
  ]);
  assert.equal(picked, `ollama::ollama`); // key embedded with the endpoint id (ENDPOINTS[2])
});

test("pickActiveLogSourceKey picks the splash log while the openai endpoint serves", async () => {
  const dir = await makeFixtureHome();
  const sources = await discoverLogSources(
    [{ id: "openai-local", name: "MLX / vLLM", kind: "openai", enabled: true }],
    homeDeps(dir)
  );
  const picked = await pickActiveLogSourceKey(sources, [
    {
      endpointId: "openai-local",
      kind: "openai",
      online: true,
      models: [{ modelId: "qwen4-35b-a3b" }],
    },
  ]);
  assert.equal(picked, "openai::openai-local");
});

test("pickActiveLogSourceKey prefers the root whose log was written last", async () => {
  const dir = await makeFixtureHome();
  // Make write order unambiguous: both main-server files are stale, Bionic is fresh.
  const stale = new Date(Date.now() - 7200_000);
  utimesSync(join(dir, ".lmstudio", "server-logs", "2026-12", "2026-12-01.1.log"), stale, stale);
  utimesSync(join(dir, ".lmstudio", "server-logs", "2026-12", "2026-12-02.1.log"), stale, stale);

  const sources = await discoverLogSources(
    [{ id: "lmstudio", kind: "lmstudio", enabled: true }],
    homeDeps(dir)
  );
  // One serving lmstudio endpoint (no id in the source keys) with both roots present.
  const picked = await pickActiveLogSourceKey(sources, [
    { endpointId: "lmstudio", kind: "lmstudio", online: true, models: [{ modelId: "qwen" }] },
  ]);
  const bionic = sources.find((s) => s.label === "LM Studio Bionic");
  assert.equal(picked, bionic.key); // newest-written file belongs to the active server

  // If ls cannot rank them, fall back to discovery order without throwing.
  const execFn = async (cmd, args, opts) =>
    cmd === "ls" ? { code: 127, stdout: "", stderr: "ls missing" } : stubExec(cmd, args, opts);
  const fallback = await pickActiveLogSourceKey(
    sources,
    [{ endpointId: "lmstudio", kind: "lmstudio", online: true, models: [{}] }],
    { execFn }
  );
  assert.equal(fallback, sources[0].key);
});

test("pickActiveLogSourceKey returns null when nothing tailable is active", async () => {
  const dir = await makeFixtureHome();
  const sources = await discoverLogSources(ENDPOINTS, homeDeps(dir));
  // idle (no loaded models) or offline servers don't count as active
  assert.equal(
    await pickActiveLogSourceKey(sources, [
      { endpointId: "lmstudio", kind: "lmstudio", online: true, models: [] },
      { endpointId: "ollama", kind: "ollama", online: false, models: [] },
    ]),
    null
  );
  // an active stdout-only server (llama.cpp) has no log file to pick
  assert.equal(
    await pickActiveLogSourceKey(sources, [
      { endpointId: "lc", kind: "llamacpp", online: true, models: [{ modelId: "m" }] },
    ]),
    null
  );
  // no statuses at all (poll never ran) and empty sources are safe
  assert.equal(await pickActiveLogSourceKey(sources, undefined), null);
  assert.equal(await pickActiveLogSourceKey([], [{ endpointId: "x", kind: "ollama", online: true, models: [{}] }]), null);
});

// --- tail ---------------------------------------------------------------------------

test("fetchLogTail returns the last N lines and caps at LOG_MAX_LINES", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llmon-tail-"));
  const path = join(dir, "big.log");
  const all = [];
  for (let i = 0; i < 500; i++) all.push(`line-${String(i).padStart(3, "0")}`);
  writeFileSync(path, `${all.join("\n")}\n`);

  const res = await fetchLogTail(path, { homeFn: () => dir });
  assert.equal(res.ok, true);
  assert.equal(res.lines.length, LOG_MAX_LINES);
  assert.equal(res.lines[0], "line-100");
  assert.equal(res.lines[res.lines.length - 1], "line-499");

  const small = await fetchLogTail(path, { maxLines: 3 });
  assert.deepEqual(small.lines, ["line-497", "line-498", "line-499"]);
});

test("pickActiveLogSourceKey prefers the root whose log was written last on windows", async () => {
  const dir = await makeFixtureHome();
  const stale = new Date(Date.now() - 7200_000);
  utimesSync(join(dir, ".lmstudio", "server-logs", "2026-12", "2026-12-01.1.log"), stale, stale);
  utimesSync(join(dir, ".lmstudio", "server-logs", "2026-12", "2026-12-02.1.log"), stale, stale);

  const sources = await discoverLogSources(
    [{ id: "lmstudio", kind: "lmstudio", enabled: true }],
    windowsDeps(dir),
  );
  const picked = await pickActiveLogSourceKey(
    sources,
    [{ endpointId: "lmstudio", kind: "lmstudio", online: true, models: [{}] }],
    windowsDeps(dir),
  );
  assert.equal(picked, sources.find((s) => s.label === "LM Studio Bionic").key);
});

test("fetchLogTail reads the last N lines via PowerShell on windows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llmon-tail-win-"));
  const path = join(dir, "server.log");
  writeFileSync(path, `${Array.from({ length: 10 }, (_, i) => `line-${i}`).join("\n")}\n`);

  const res = await fetchLogTail(path, { platform: "windows", execFn: windowsStubExec, maxLines: 3 });
  assert.deepEqual(res, { ok: true, path, lines: ["line-7", "line-8", "line-9"] });

  const missing = await fetchLogTail(join(dir, "nope.log"), {
    platform: "windows",
    execFn: windowsStubExec,
  });
  assert.equal(missing.ok, false);
});

test("fetchLogTail reports missing files instead of throwing", async () => {
  const res = await fetchLogTail("/nonexistent/llmon-test.log");
  assert.equal(res.ok, false);
  assert.match(String(res.error), /No such file|not found|exited/i);
  assert.equal((await fetchLogTail(null)).ok, false);
});