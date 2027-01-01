import { exec, home, window } from "herdr";
import { PROVIDER_META } from "./config.js";

const LLM_PROCESS_PATTERN =
  /llama-server|mlx_lm|mlx\.server|mlx-serve|omlx|vllm|sglang|tabbyapi|koboldcpp|text-generation-launcher|lmstudio|llmster|ollama/i;

export function isLocalUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function getPortFromUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.port) return Number(parsed.port);
    return parsed.protocol === "https:" ? 443 : 80;
  } catch {
    return null;
  }
}

function buildHeaders(endpoint, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (endpoint?.token) {
    headers.Authorization = `Bearer ${endpoint.token}`;
  }
  return headers;
}

export async function fetchJson(url, options = {}, deps = {}) {
  const fetchFn = deps.fetchFn ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 2500;
  // Timeout only applies when the caller injects a context sleep (cx.sleep — it is
  // cancellable with the view); herdr's fetch has no abort option to race against.
  const sleepFn = deps.sleepFn ?? null;

  const requestPromise = fetchFn(url, options);
  const res = sleepFn
    ? await Promise.race([
        requestPromise,
        sleepFn(timeoutMs).then(() => {
          throw new Error(`Timed out after ${timeoutMs}ms`);
        }),
      ])
    : await requestPromise;

  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return {
    ok: res.ok,
    status: res.status,
    json,
    text,
  };
}

function inferEngineFromCommand(command) {
  const cmd = String(command ?? "");
  if (/omlx/i.test(cmd)) return { label: "oMLX", badge: "oMLX" };
  if (/mlx_lm|mlx\.server|mlx-serve/i.test(cmd)) return { label: "MLX", badge: "MLX" };
  if (/vllm/i.test(cmd)) return { label: "vLLM", badge: "vLLM" };
  if (/sglang/i.test(cmd)) return { label: "SGLang", badge: "SG" };
  if (/llama-server/i.test(cmd)) return { label: "llama.cpp", badge: "LC" };
  if (/tabbyapi/i.test(cmd)) return { label: "TabbyAPI", badge: "TB" };
  if (/koboldcpp/i.test(cmd)) return { label: "KoboldCpp", badge: "KB" };
  if (/ollama/i.test(cmd)) return { label: "Ollama", badge: "OL" };
  if (/llmster|lm[\s_-]?studio/i.test(cmd)) return { label: "LM Studio", badge: "LM" };
  return { label: "Local LLM", badge: "OA" };
}

// deps.platform overrides the host probe (tests); window() is the runtime
// source of truth, falling back to macOS when the host API is unavailable.
function platformOf(deps) {
  if (typeof deps?.platform === "string" && deps.platform) return deps.platform;
  try { return window()?.platform ?? "macos"; } catch { return "macos"; }
}

// Windows counterpart of the lsof+ps probe: `netstat -ano` maps a LISTENING
// port to a PID, then `tasklist` names that PID. Only verified LLM-server
// image names qualify, exactly as the POSIX path verifies the command line.
// tasklist only reports the image name, so two cases need more than that:
// "LM Studio.exe" carries a space the pattern would miss, and Python-hosted
// servers (vLLM, MLX, TabbyAPI) only name the interpreter — for those the
// command line is fetched via PowerShell, as `ps` provides it on POSIX.
async function windowsProcessCommandLine(pid, execFn) {
  try {
    const res = await execFn(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" | Select-Object -ExpandProperty CommandLine`,
      ],
      { timeout: 3000 },
    );
    if (!res || res.code !== 0) return null;
    const line = String(res.stdout ?? "").trim();
    return line || null;
  } catch {
    return null;
  }
}

async function detectWindowsServerProcess(port, execFn) {
  const netstatRes = await execFn("netstat", ["-ano", "-p", "TCP"], { timeout: 3000 });
  if (!netstatRes || netstatRes.code !== 0 || !netstatRes.stdout) return null;
  const pids = new Set();
  for (const line of netstatRes.stdout.split(/\r?\n/)) {
    const m = /^\s*TCP\s+(\S+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
    if (!m) continue;
    if (m[1].endsWith(`:${port}`)) pids.add(Number(m[2]));
  }
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 4) continue; // 0/4 = System / Idle
    const tasklistRes = await execFn("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { timeout: 3000 });
    if (!tasklistRes || tasklistRes.code !== 0 || !tasklistRes.stdout) continue;
    const row = tasklistRes.stdout.split(/\r?\n/).find((l) => l.trim());
    const image = row ? /^"([^"]+)"/.exec(row)?.[1] ?? "" : "";
    const base = image.replace(/\.(exe)$/i, "");
    if (!base) continue;
    if (LLM_PROCESS_PATTERN.test(base.replace(/\s+/g, ""))) {
      const engine = inferEngineFromCommand(base);
      return { pid, rssBytes: null, command: image, engineLabel: engine.label, badge: engine.badge };
    }
    if (/^(python|pythonw|node)$/i.test(base)) {
      const cmdline = await windowsProcessCommandLine(pid, execFn);
      if (cmdline && LLM_PROCESS_PATTERN.test(cmdline)) {
        const engine = inferEngineFromCommand(cmdline);
        return { pid, rssBytes: null, command: cmdline, engineLabel: engine.label, badge: engine.badge };
      }
    }
  }
  return null;
}

export async function detectLocalServerProcess(port, deps = {}) {
  if (!port || !Number.isFinite(port)) return null;
  const execFn = deps.execFn ?? exec;
  if (platformOf(deps) === "windows") {
    try { return await detectWindowsServerProcess(port, execFn); } catch { return null; }
  }
  try {
    const lsofRes = await execFn(
      "lsof",
      ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-F", "pc"],
      { timeout: 2000 }
    );
    if (!lsofRes || lsofRes.code !== 0 || !lsofRes.stdout) return null;

    const pids = [];
    for (const line of lsofRes.stdout.split(/\r?\n/)) {
      if (line.startsWith("p")) {
        const pid = Number(line.slice(1).trim());
        if (Number.isInteger(pid) && pid > 1) pids.push(pid);
      }
    }
    if (!pids.length) return null;

    for (const pid of pids) {
      const psRes = await execFn("ps", ["-p", String(pid), "-o", "rss=,command="], {
        timeout: 2000,
      });
      if (!psRes || psRes.code !== 0 || !psRes.stdout) continue;
      const line = psRes.stdout.trim();
      const match = /^(\d+)\s+(.+)$/.exec(line);
      if (!match) continue;
      const rssKb = Number(match[1]);
      const command = match[2].trim();
      if (!LLM_PROCESS_PATTERN.test(command)) continue;
      const engine = inferEngineFromCommand(command);
      return {
        pid,
        rssBytes: Number.isFinite(rssKb) && rssKb > 0 ? rssKb * 1024 : null,
        command,
        engineLabel: engine.label,
        badge: engine.badge,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function formatRemaining(iso) {
  if (!iso) return null;
  const raw = String(iso).trim();
  if (raw.startsWith("0001-")) return "pinned (∞)";
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return null;
  if (parsed <= 0) return "pinned (∞)";
  const ms = parsed - Date.now();
  if (ms > 365 * 86400 * 1000) return "pinned (∞)";
  if (ms <= 0) return "expiring";
  const sec = Math.ceil(ms / 1000);
  if (sec < 60) return `${sec}s left`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m left`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m left`;
}

function makeModelItem(endpoint, fields) {
  const meta = PROVIDER_META[endpoint.kind] ?? PROVIDER_META.openai;
  return {
    key: `${endpoint.id}::${fields.modelId}`,
    endpointId: endpoint.id,
    endpointName: endpoint.name,
    endpointUrl: endpoint.url,
    kind: endpoint.kind,
    badge: fields.badge || endpoint.badge || meta.badge,
    modelId: fields.modelId,
    displayName: fields.displayName ?? fields.modelId,
    sizeBytes: typeof fields.sizeBytes === "number" && Number.isFinite(fields.sizeBytes) ? fields.sizeBytes : null,
    vramBytes: typeof fields.vramBytes === "number" && Number.isFinite(fields.vramBytes) ? fields.vramBytes : null,
    gpuPct: typeof fields.gpuPct === "number" && Number.isFinite(fields.gpuPct) ? fields.gpuPct : null,
    quant: fields.quant ?? null,
    params: fields.params ?? null,
    contextLength: typeof fields.contextLength === "number" && Number.isFinite(fields.contextLength) ? fields.contextLength : null,
    modelType: fields.modelType ?? null,
    expiresAt: fields.expiresAt ?? null,
    status: fields.status ?? "loaded",
    unloadable: Boolean(fields.unloadable),
    unloadMethod: fields.unloadMethod ?? "none",
    unloadHint: fields.unloadHint ?? "",
    pid: typeof fields.pid === "number" ? fields.pid : null,
    // Splash-style resident servers expose POST /v1/memory/release: the engine
    // gives its weights back while idle and restores them on the next request,
    // so offer a non-destructive release action instead of a process kill.
    memoryRelease: Boolean(fields.memoryRelease),
  };
}

async function pollOllama(endpoint, deps) {
  const res = await fetchJson(
    `${endpoint.url}/api/ps`,
    { headers: buildHeaders(endpoint) },
    deps
  );
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  if (!res.json || !Array.isArray(res.json.models)) {
    throw new Error("Unexpected /api/ps response");
  }

  const models = res.json.models
    .filter((m) => m && (m.name || m.model))
    .map((m) => {
      const modelId = String(m.name ?? m.model);
      const sizeBytes = typeof m.size === "number" ? m.size : null;
      const vramBytes = typeof m.size_vram === "number" ? m.size_vram : null;
      const gpuPct =
        sizeBytes && sizeBytes > 0 && vramBytes !== null
          ? Math.max(0, Math.min(100, Math.round((vramBytes / sizeBytes) * 100)))
          : null;
      return makeModelItem(endpoint, {
        modelId,
        displayName: modelId,
        sizeBytes,
        vramBytes,
        gpuPct,
        quant: m.details?.quantization_level ?? null,
        params: m.details?.parameter_size ?? null,
        contextLength: typeof m.context_length === "number" ? m.context_length : null,
        expiresAt: m.expires_at ?? null,
        status: "loaded",
        unloadable: true,
        unloadMethod: "api",
        unloadHint: "Unload via Ollama API (keep_alive: 0)",
      });
    });

  return models;
}

async function pollLmStudio(endpoint, deps) {
  const headers = buildHeaders(endpoint);
  const local = isLocalUrl(endpoint.url);

  const v1 = await fetchJson(`${endpoint.url}/api/v1/models`, { headers }, deps);
  if (v1.ok && v1.json && Array.isArray(v1.json.models)) {
    const models = [];
    for (const m of v1.json.models) {
      if (!m || !Array.isArray(m.loaded_instances) || m.loaded_instances.length === 0) {
        continue;
      }
      const quant =
        typeof m.quantization === "string"
          ? m.quantization
          : (m.quantization?.name ?? null);
      for (const inst of m.loaded_instances) {
        const instanceId = String(inst?.id ?? m.key ?? m.id ?? "");
        if (!instanceId) continue;
        models.push(
          makeModelItem(endpoint, {
            modelId: instanceId,
            displayName: m.display_name || m.key || instanceId,
            sizeBytes: typeof m.size_bytes === "number" ? m.size_bytes : null,
            vramBytes: null,
            quant,
            params: m.params_string ?? null,
            contextLength: inst?.config?.context_length ?? m.max_context_length ?? null,
            modelType: m.type ?? null,
            status: "loaded",
            unloadable: true,
            unloadMethod: "api",
            unloadHint: "Unload via LM Studio v1 API",
          })
        );
      }
    }
    return models;
  }

  if (v1.status === 401 || v1.status === 403) {
    throw new Error(`Authentication failed (HTTP ${v1.status})`);
  }

  const v0 = await fetchJson(`${endpoint.url}/api/v0/models`, { headers }, deps);
  if (v0.ok && v0.json && Array.isArray(v0.json.data)) {
    const models = [];
    for (const m of v0.json.data) {
      if (!m) continue;
      const instances = Array.isArray(m.loaded_instances) ? m.loaded_instances : [];
      if (instances.length > 0) {
        for (const inst of instances) {
          const id = String(inst?.id ?? m.id ?? "");
          if (!id) continue;
          models.push(
            makeModelItem(endpoint, {
              modelId: id,
              displayName: m.id || id,
              quant: typeof m.quantization === "string" ? m.quantization : null,
              contextLength: inst?.config?.context_length ?? m.max_context_length ?? null,
              modelType: m.type ?? null,
              status: "loaded",
              unloadable: local,
              unloadMethod: local ? "cli" : "none",
              unloadHint: local
                ? "Unload via LM Studio CLI (lms unload)"
                : "LM Studio v0 requires local lms CLI to unload",
            })
          );
        }
      } else if (m.state === "loaded" && m.id) {
        models.push(
          makeModelItem(endpoint, {
            modelId: String(m.id),
            displayName: String(m.id),
            quant: typeof m.quantization === "string" ? m.quantization : null,
            contextLength: m.max_context_length ?? null,
            modelType: m.type ?? null,
            status: "loaded",
            unloadable: local,
            unloadMethod: local ? "cli" : "none",
            unloadHint: local
              ? "Unload via LM Studio CLI (lms unload)"
              : "LM Studio v0 requires local lms CLI to unload",
          })
        );
      }
    }
    return models;
  }

  const openai = await fetchJson(`${endpoint.url}/v1/models`, { headers }, deps);
  if (openai.ok && openai.json && Array.isArray(openai.json.data)) {
    return openai.json.data
      .filter((m) => m && typeof m.id === "string")
      .map((m) =>
        makeModelItem(endpoint, {
          modelId: m.id,
          displayName: m.id,
          status: "loaded",
          unloadable: local,
          unloadMethod: local ? "cli" : "none",
          unloadHint: local ? "Unload via LM Studio CLI (lms unload)" : "Remote LM Studio endpoint",
        })
      );
  }

  throw new Error(`HTTP ${v1.status || v0.status || openai.status || "error"}`);
}

function isValidModelObject(m) {
  return Boolean(m && typeof m === "object" && (typeof m.id === "string" || typeof m.model === "string"));
}

async function pollLlamaCpp(endpoint, deps) {
  const headers = buildHeaders(endpoint);
  let res = await fetchJson(`${endpoint.url}/models`, { headers }, deps);
  if (res.status === 404) {
    res = await fetchJson(`${endpoint.url}/v1/models`, { headers }, deps);
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  const rawList = Array.isArray(res.json?.data)
    ? res.json.data
    : Array.isArray(res.json?.models)
      ? res.json.models
      : null;

  if (!rawList || !rawList.every(isValidModelObject)) {
    throw new Error("Not a llama.cpp models JSON endpoint");
  }

  const hasRouterStatus = rawList.some((m) => m.status !== undefined);
  if (hasRouterStatus) {
    return rawList
      .filter((m) => {
        const st = typeof m.status === "string" ? m.status : m.status?.value;
        return st === "loaded" || st === "loading";
      })
      .map((m) => {
        const id = String(m.id ?? m.model);
        const st = typeof m.status === "string" ? m.status : m.status?.value;
        return makeModelItem(endpoint, {
          modelId: id,
          displayName: m.name || id,
          status: st || "loaded",
          unloadable: true,
          unloadMethod: "api",
          unloadHint: "Unload via llama-server router (/models/unload)",
        });
      });
  }

  const local = isLocalUrl(endpoint.url);
  const proc = local ? await detectLocalServerProcess(getPortFromUrl(endpoint.url), deps) : null;
  return rawList.map((m) => {
    const id = String(m.id ?? m.model);
    return makeModelItem(endpoint, {
      badge: proc?.badge ?? "LC",
      modelId: id,
      displayName: id,
      sizeBytes: proc?.rssBytes ?? null,
      status: "loaded",
      pid: proc?.pid ?? null,
      unloadable: Boolean(proc),
      unloadMethod: proc ? "process" : "none",
      unloadHint: proc
        ? `Stop local ${proc.engineLabel} server (PID ${proc.pid})`
        : "Single-model server without router unload API",
    });
  });
}

// Splash serves one resident model under two ids: the short served name and
// the full source id (e.g. "AtomicChat/...:Q4_K_M"), the latter carrying
// `root` set to the former. They are the same weights, so drop the
// root-bearing alias and keep the canonical entry it points to — otherwise
// the loaded-models list shows the model twice.
function dedupeSplashAliases(rawList) {
  return rawList.filter((m) => {
    if (m?.owned_by !== "splash" || typeof m.root !== "string" || !m.root) return true;
    const id = String(m.id ?? m.model ?? "");
    if (m.root === id) return true;
    return !rawList.some((other) => String(other?.id ?? other?.model ?? "") === m.root);
  });
}

// Splash keeps its resident model listed in /v1/models even after
// POST /v1/memory/release hands the weights back to the OS: /status.weights is
// the only place that says whether they are actually resident. Returns true
// only for splash model lists whose weights are released and not restoring.
async function splashWeightsReleased(models, endpoint, deps) {
  if (!models.some((m) => m?.owned_by === "splash")) return false;
  try {
    const res = await fetchJson(`${endpoint.url}/status`, { headers: buildHeaders(endpoint) }, deps);
    if (!res.ok || !res.json) return false;
    const w = res.json.weights;
    return Boolean(w && w.released === true && w.restoring !== true);
  } catch {
    return false;
  }
}

async function pollOpenAi(endpoint, deps) {
  const headers = buildHeaders(endpoint);
  const res = await fetchJson(`${endpoint.url}/v1/models`, { headers }, deps);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const rawList = Array.isArray(res.json?.data) ? res.json.data : null;
  if (!rawList || !rawList.every(isValidModelObject)) {
    throw new Error("Unexpected /v1/models response");
  }
  const deduped = dedupeSplashAliases(rawList);
  // A released splash model holds no weights, so it is not a loaded model.
  if (await splashWeightsReleased(deduped, endpoint, deps)) return [];

  const local = isLocalUrl(endpoint.url);
  const proc = local ? await detectLocalServerProcess(getPortFromUrl(endpoint.url), deps) : null;

  return deduped.map((m) => {
    const id = String(m.id ?? m.model);
    const allowApi = Boolean(endpoint.allowApiUnload);
    const unloadable = Boolean(proc) || allowApi;
    const unloadMethod = proc ? "process" : allowApi ? "api" : "none";
    const unloadHint = proc
      ? `Unload via /models/unload or stop local ${proc.engineLabel} (PID ${proc.pid})`
      : allowApi
        ? "Unload via POST /models/unload"
        : "Enable 'API Unload' in Endpoints if this server supports /models/unload";
    return makeModelItem(endpoint, {
      badge: proc?.badge || endpoint.badge || "OA",
      modelId: id,
      displayName: id,
      sizeBytes: deduped.length === 1 ? (proc?.rssBytes ?? null) : null,
      status: "loaded",
      pid: proc?.pid ?? null,
      unloadable,
      unloadMethod,
      unloadHint,
      memoryRelease: m.owned_by === "splash",
    });
  });
}

export async function pollEndpoint(endpoint, deps = {}) {
  const startedAt = Date.now();
  try {
    let models = [];
    if (endpoint.kind === "ollama") {
      models = await pollOllama(endpoint, deps);
    } else if (endpoint.kind === "lmstudio") {
      models = await pollLmStudio(endpoint, deps);
    } else if (endpoint.kind === "llamacpp") {
      models = await pollLlamaCpp(endpoint, deps);
    } else {
      models = await pollOpenAi(endpoint, deps);
    }
    return {
      endpointId: endpoint.id,
      name: endpoint.name,
      kind: endpoint.kind,
      url: endpoint.url,
      online: true,
      models,
      error: null,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      endpointId: endpoint.id,
      name: endpoint.name,
      kind: endpoint.kind,
      url: endpoint.url,
      online: false,
      models: [],
      error: String(err?.message ?? err ?? "Unavailable"),
      latencyMs: Date.now() - startedAt,
    };
  }
}

// --- Available (not necessarily loaded) model catalog ------------------------
// Distinct from poll*: poll* reports only models currently in memory, while
// the catalog lists every model a server knows about (downloaded / discovered
// / listed) so the details window can let the user load — or switch to —
// another model. Loadability is per backend: Ollama, LM Studio and the
// llama.cpp router have explicit load APIs; plain OpenAI-compatible servers
// only list models and decide loading themselves (JIT), so they stay read-only.

function makeAvailableItem(endpoint, fields) {
  const meta = PROVIDER_META[endpoint.kind] ?? PROVIDER_META.openai;
  return {
    key: `${endpoint.id}::${fields.modelId}`,
    endpointId: endpoint.id,
    endpointName: endpoint.name,
    endpointUrl: endpoint.url,
    kind: endpoint.kind,
    badge: fields.badge || endpoint.badge || meta.badge,
    modelId: fields.modelId,
    displayName: fields.displayName ?? fields.modelId,
    sizeBytes: typeof fields.sizeBytes === "number" && Number.isFinite(fields.sizeBytes) ? fields.sizeBytes : null,
    quant: fields.quant ?? null,
    params: fields.params ?? null,
    contextLength: typeof fields.contextLength === "number" && Number.isFinite(fields.contextLength) ? fields.contextLength : null,
    modelType: fields.modelType ?? null,
    loaded: Boolean(fields.loaded),
    status: fields.status ?? (fields.loaded ? "loaded" : "unloaded"),
    loadable: Boolean(fields.loadable),
    loadHint: fields.loadHint ?? "",
  };
}

async function fetchAvailableOllama(endpoint, deps) {
  const tags = await fetchJson(`${endpoint.url}/api/tags`, { headers: buildHeaders(endpoint) }, deps);
  if (!tags.ok) throw new Error(`HTTP ${tags.status}`);
  if (!tags.json || !Array.isArray(tags.json.models)) throw new Error("Unexpected /api/tags response");
  // Best-effort: mark which catalog entries are already in memory.
  let loadedIds = new Set();
  try {
    const ps = await fetchJson(`${endpoint.url}/api/ps`, { headers: buildHeaders(endpoint) }, deps);
    if (ps.ok && Array.isArray(ps.json?.models)) {
      loadedIds = new Set(ps.json.models.map((m) => String(m?.name ?? m?.model ?? "")));
    }
  } catch {}
  return tags.json.models
    .filter((m) => m && (m.name || m.model))
    .map((m) => {
      const modelId = String(m.name ?? m.model);
      const loaded = loadedIds.has(modelId);
      return makeAvailableItem(endpoint, {
        modelId,
        displayName: modelId,
        sizeBytes: typeof m.size === "number" ? m.size : null,
        quant: m.details?.quantization_level ?? null,
        params: m.details?.parameter_size ?? null,
        loaded,
        loadable: !loaded,
        loadHint: loaded ? "Already loaded" : "Load via Ollama API (empty /api/generate)",
      });
    });
}

async function fetchAvailableLmStudio(endpoint, deps) {
  const headers = buildHeaders(endpoint);
  const local = isLocalUrl(endpoint.url);
  const v1 = await fetchJson(`${endpoint.url}/api/v1/models`, { headers }, deps);
  if (v1.ok && v1.json && Array.isArray(v1.json.models)) {
    return v1.json.models
      .filter((m) => m && typeof m.key === "string")
      .map((m) => {
        const loaded = Array.isArray(m.loaded_instances) && m.loaded_instances.length > 0;
        return makeAvailableItem(endpoint, {
          modelId: m.key,
          displayName: m.display_name || m.key,
          sizeBytes: typeof m.size_bytes === "number" ? m.size_bytes : null,
          quant: typeof m.quantization === "string" ? m.quantization : (m.quantization?.name ?? null),
          params: m.params_string ?? null,
          contextLength: typeof m.max_context_length === "number" ? m.max_context_length : null,
          modelType: m.type ?? null,
          loaded,
          loadable: !loaded,
          loadHint: loaded ? "Already loaded" : "Load via LM Studio v1 API",
        });
      });
  }
  if (v1.status === 401 || v1.status === 403) throw new Error(`Authentication failed (HTTP ${v1.status})`);

  const v0 = await fetchJson(`${endpoint.url}/api/v0/models`, { headers }, deps);
  if (v0.ok && v0.json && Array.isArray(v0.json.data)) {
    return v0.json.data
      .filter((m) => m && typeof m.id === "string")
      .map((m) => {
        const loaded = (Array.isArray(m.loaded_instances) && m.loaded_instances.length > 0) || m.state === "loaded";
        return makeAvailableItem(endpoint, {
          modelId: m.id,
          displayName: m.id,
          quant: typeof m.quantization === "string" ? m.quantization : null,
          contextLength: typeof m.max_context_length === "number" ? m.max_context_length : null,
          modelType: m.type ?? null,
          loaded,
          loadable: !loaded && local,
          loadHint: loaded
            ? "Already loaded"
            : local
              ? "Load via LM Studio CLI (lms load)"
              : "LM Studio v0 requires a local server to load models",
        });
      });
  }

  const openai = await fetchJson(`${endpoint.url}/v1/models`, { headers }, deps);
  if (openai.ok && openai.json && Array.isArray(openai.json.data)) {
    return openai.json.data
      .filter((m) => m && typeof m.id === "string")
      .map((m) =>
        makeAvailableItem(endpoint, {
          modelId: m.id,
          displayName: m.id,
          loaded: true,
          status: "listed",
          loadable: false,
          loadHint: "OpenAI-compatible list has no load API",
        })
      );
  }
  throw new Error(`HTTP ${v1.status || v0.status || openai.status || "error"}`);
}

async function fetchAvailableLlamaCpp(endpoint, deps) {
  const headers = buildHeaders(endpoint);
  let res = await fetchJson(`${endpoint.url}/models`, { headers }, deps);
  if (res.status === 404) res = await fetchJson(`${endpoint.url}/v1/models`, { headers }, deps);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const rawList = Array.isArray(res.json?.data)
    ? res.json.data
    : Array.isArray(res.json?.models)
      ? res.json.models
      : null;
  if (!rawList || !rawList.every(isValidModelObject)) throw new Error("Not a llama.cpp models JSON endpoint");

  const hasRouterStatus = rawList.some((m) => m.status !== undefined);
  if (!hasRouterStatus) {
    // Single-model server: the listed model is the one it was started with;
    // there is no catalog to switch between without restarting the process.
    return rawList.map((m) => {
      const id = String(m.id ?? m.model);
      return makeAvailableItem(endpoint, {
        modelId: id,
        displayName: id,
        loaded: true,
        loadable: false,
        loadHint: "Single-model server — restart with a different -m to switch",
      });
    });
  }
  return rawList.map((m) => {
    const id = String(m.id ?? m.model);
    const st = typeof m.status === "string" ? m.status : m.status?.value;
    const loaded = st === "loaded" || st === "loading";
    return makeAvailableItem(endpoint, {
      modelId: id,
      displayName: m.name || id,
      status: typeof st === "string" ? st : "unknown",
      loaded,
      loadable: st === "unloaded",
      loadHint: loaded ? "Already loaded" : "Load via llama-server router (/models/load)",
    });
  });
}

async function fetchAvailableOpenAi(endpoint, deps) {
  const res = await fetchJson(`${endpoint.url}/v1/models`, { headers: buildHeaders(endpoint) }, deps);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const rawList = Array.isArray(res.json?.data) ? res.json.data : null;
  if (!rawList || !rawList.every(isValidModelObject)) throw new Error("Unexpected /v1/models response");
  const deduped = dedupeSplashAliases(rawList);
  const splashReleased = await splashWeightsReleased(deduped, endpoint, deps);
  return deduped.map((m) => {
    const id = String(m.id ?? m.model);
    const released = splashReleased && m?.owned_by === "splash";
    return makeAvailableItem(endpoint, {
      modelId: id,
      displayName: id,
      loaded: !released,
      status: released ? "released" : "listed",
      loadable: false,
      loadHint: released
        ? "Weights released — the server restores them on the next request"
        : "No load API for this endpoint — the server decides what to load (JIT)",
    });
  });
}

export async function fetchAvailableEndpoint(endpoint, deps = {}) {
  const startedAt = Date.now();
  try {
    let models = [];
    if (endpoint.kind === "ollama") models = await fetchAvailableOllama(endpoint, deps);
    else if (endpoint.kind === "lmstudio") models = await fetchAvailableLmStudio(endpoint, deps);
    else if (endpoint.kind === "llamacpp") models = await fetchAvailableLlamaCpp(endpoint, deps);
    else models = await fetchAvailableOpenAi(endpoint, deps);
    return {
      endpointId: endpoint.id,
      name: endpoint.name,
      kind: endpoint.kind,
      url: endpoint.url,
      online: true,
      models,
      error: null,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      endpointId: endpoint.id,
      name: endpoint.name,
      kind: endpoint.kind,
      url: endpoint.url,
      online: false,
      models: [],
      error: String(err?.message ?? err ?? "Unavailable"),
      latencyMs: Date.now() - startedAt,
    };
  }
}

export async function fetchAvailableModels(endpoints, deps = {}) {
  const enabled = (endpoints ?? []).filter((e) => e.enabled);
  const statuses = await Promise.all(enabled.map((ep) => fetchAvailableEndpoint(ep, deps)));
  const models = [];
  for (const st of statuses) models.push(...st.models);
  return { statuses, models, enabledCount: enabled.length, sampledAt: Date.now() };
}

export async function loadModel(available, endpoint, deps = {}) {
  if (available?.loadable === false) {
    throw new Error(`Model is not loadable from this endpoint: ${available?.displayName ?? available?.modelId ?? "unknown"}`);
  }
  const execFn = deps.execFn ?? exec;
  const headers = buildHeaders(endpoint, { "Content-Type": "application/json" });
  const local = isLocalUrl(endpoint.url);
  const modelId = available.modelId;

  if (endpoint.kind === "ollama") {
    // Empty-prompt /api/generate preloads the model; keep_alive -1 pins it.
    const res = await fetchJson(
      `${endpoint.url}/api/generate`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ model: modelId, prompt: "", keep_alive: -1, stream: false }),
      },
      { ...deps, timeoutMs: deps.timeoutMs ?? 60000 }
    ).catch((err) => ({ ok: false, status: 0, error: err }));
    if (res.ok) return { method: "api", detail: "ollama/generate" };
    throw new Error(`Ollama load failed (HTTP ${res.status || "error"})`);
  }

  if (endpoint.kind === "lmstudio") {
    const v1 = await fetchJson(
      `${endpoint.url}/api/v1/models/load`,
      { method: "POST", headers, body: JSON.stringify({ model: modelId }) },
      { ...deps, timeoutMs: deps.timeoutMs ?? 60000 }
    ).catch((err) => ({ ok: false, status: 0, error: err }));
    if (v1.ok) return { method: "api", detail: "lmstudio/v1" };
    if (local && (v1.status === 0 || v1.status === 404 || v1.status === 405 || v1.status === 501)) {
      const port = getPortFromUrl(endpoint.url);
      const lmsArgs =
        port && port !== 1234
          ? ["load", modelId, "--host", `127.0.0.1:${port}`]
          : ["load", modelId];
      try {
        await execFirstAvailable(lmsCandidates(deps), lmsArgs, execFn);
        return { method: "cli", detail: "lms load" };
      } catch (cliErr) {
        throw new Error(
          `LM Studio load failed on port ${port ?? "unknown"} (HTTP ${v1.status || "error"}, CLI: ${String(cliErr?.message ?? cliErr)})`
        );
      }
    }
    throw new Error(`LM Studio load failed (HTTP ${v1.status || "error"})`);
  }

  if (endpoint.kind === "llamacpp") {
    const res = await fetchJson(
      `${endpoint.url}/models/load`,
      { method: "POST", headers, body: JSON.stringify({ model: modelId }) },
      { ...deps, timeoutMs: deps.timeoutMs ?? 60000 }
    ).catch((err) => ({ ok: false, status: 0, error: err }));
    if (res.ok) return { method: "api", detail: "llamacpp/load" };
    if (local && (res.status === 0 || res.status === 404 || res.status === 405 || res.status === 501)) {
      throw new Error("llama-server does not expose /models/load — it is not running in router mode");
    }
    throw new Error(`llama.cpp load failed (HTTP ${res.status || "error"})`);
  }

  throw new Error(
    `Endpoint does not support model loading (${endpoint.name}): ${available?.loadHint || "no load API"}`
  );
}

export async function pollAllEndpoints(endpoints, deps = {}) {
  const enabled = (endpoints ?? []).filter((e) => e.enabled);
  const statuses = await Promise.all(enabled.map((ep) => pollEndpoint(ep, deps)));
  const models = [];
  let totalSizeBytes = 0;
  let onlineCount = 0;

  for (const st of statuses) {
    if (st.online) onlineCount++;
    for (const m of st.models) {
      models.push(m);
      const mem = m.vramBytes ?? m.sizeBytes ?? 0;
      if (mem > 0) totalSizeBytes += mem;
    }
  }

  return {
    statuses,
    models,
    totalSizeBytes,
    onlineCount,
    enabledCount: enabled.length,
    sampledAt: Date.now(),
  };
}

// LM Studio ships its `lms` CLI under ~/.lmstudio/bin (lms.exe on Windows);
// bare `lms` covers PATH installs, the homebrew paths cover macOS.
function lmsCandidates(deps = {}) {
  const homeFn = deps.homeFn ?? home;
  const base = `${homeFn()}/.lmstudio/bin/lms`;
  const candidates = ["lms", base];
  if (platformOf(deps) === "windows") candidates.push(`${base}.exe`);
  candidates.push("/opt/homebrew/bin/lms", "/usr/local/bin/lms");
  return candidates;
}

async function execFirstAvailable(candidates, args, execFn) {
  let lastErr = null;
  for (const bin of candidates) {
    try {
      const res = await execFn(bin, args, { timeout: 5000 });
      if (res && res.code === 0) return res;
      lastErr = new Error((res?.stderr || res?.stdout || `${bin} exited with ${res?.code}`).trim());
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("Command failed");
}

async function stopVerifiedLocalProcess(endpoint, deps) {
  if (!isLocalUrl(endpoint.url)) {
    throw new Error("Cannot stop process on a remote endpoint.");
  }
  const execFn = deps.execFn ?? exec;
  const port = getPortFromUrl(endpoint.url);
  const proc = await detectLocalServerProcess(port, deps);
  if (!proc) {
    throw new Error(`No recognized local LLM server found listening on port ${port}.`);
  }
  if (platformOf(deps) === "windows") {
    // taskkill /F terminates the process tree; the PID was just verified as an
    // LLM server by the netstat/tasklist probe above.
    const res = await execFn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { timeout: 5000 });
    if (!res || res.code !== 0) {
      throw new Error((res?.stderr || `Failed to stop PID ${proc.pid}`).trim());
    }
    return { method: "process", pid: proc.pid, engineLabel: proc.engineLabel };
  }
  const res = await execFn("kill", ["-TERM", String(proc.pid)], { timeout: 3000 });
  if (!res || res.code !== 0) {
    throw new Error((res?.stderr || `Failed to stop PID ${proc.pid}`).trim());
  }
  return { method: "process", pid: proc.pid, engineLabel: proc.engineLabel };
}

export async function unloadModel(model, endpoint, deps = {}) {
  const execFn = deps.execFn ?? exec;
  const headers = buildHeaders(endpoint, { "Content-Type": "application/json" });
  const local = isLocalUrl(endpoint.url);

  if (endpoint.kind === "ollama") {
    const gen = await fetchJson(
      `${endpoint.url}/api/generate`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ model: model.modelId, prompt: "", keep_alive: 0, stream: false }),
      },
      { ...deps, timeoutMs: deps.timeoutMs ?? 6000 }
    ).catch((err) => ({ ok: false, status: 0, error: err }));

    if (gen.ok) return { method: "api", detail: "ollama/generate" };

    const embed = await fetchJson(
      `${endpoint.url}/api/embed`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ model: model.modelId, input: "", keep_alive: 0 }),
      },
      { ...deps, timeoutMs: deps.timeoutMs ?? 6000 }
    ).catch((err) => ({ ok: false, status: 0, error: err }));

    if (embed.ok) return { method: "api", detail: "ollama/embed" };

    if (local) {
      await execFirstAvailable(
        ["ollama", "/opt/homebrew/bin/ollama", "/usr/local/bin/ollama"],
        ["stop", model.modelId],
        execFn
      );
      return { method: "cli", detail: "ollama stop" };
    }
    throw new Error(`Ollama unload failed (HTTP ${gen.status || embed.status || "error"})`);
  }

  if (endpoint.kind === "lmstudio") {
    const v1 = await fetchJson(
      `${endpoint.url}/api/v1/models/unload`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ instance_id: model.modelId }),
      },
      { ...deps, timeoutMs: deps.timeoutMs ?? 6000 }
    ).catch((err) => ({ ok: false, status: 0, error: err }));

    if (v1.ok) return { method: "api", detail: "lmstudio/v1" };

    if (local && (v1.status === 0 || v1.status === 404 || v1.status === 405 || v1.status === 501)) {
      const port = getPortFromUrl(endpoint.url);
      const lmsArgs =
        port && port !== 1234
          ? ["unload", model.modelId, "--host", `127.0.0.1:${port}`]
          : ["unload", model.modelId];
      try {
        await execFirstAvailable(lmsCandidates(deps), lmsArgs, execFn);
        return { method: "cli", detail: "lms unload" };
      } catch (cliErr) {
        throw new Error(
          `LM Studio unload failed on port ${port ?? "unknown"} (HTTP ${v1.status || "error"}, CLI: ${String(cliErr?.message ?? cliErr)})`
        );
      }
    }
    throw new Error(`LM Studio unload failed (HTTP ${v1.status || "error"})`);
  }

  if (endpoint.kind === "llamacpp") {
    const router = await fetchJson(
      `${endpoint.url}/models/unload`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ model: model.modelId }),
      },
      { ...deps, timeoutMs: deps.timeoutMs ?? 6000 }
    ).catch((err) => ({ ok: false, status: 0, error: err }));

    if (router.ok) return { method: "api", detail: "llamacpp/unload" };

    if (local && (router.status === 0 || router.status === 404 || router.status === 405 || router.status === 501)) {
      return await stopVerifiedLocalProcess(endpoint, deps);
    }
    throw new Error(`llama.cpp unload failed (HTTP ${router.status || "error"})`);
  }

  // OpenAI / MLX / vLLM: try router unload first, else stop verified local LLM process
  const unloadRes = await fetchJson(
    `${endpoint.url}/models/unload`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ model: model.modelId }),
    },
    { ...deps, timeoutMs: deps.timeoutMs ?? 5000 }
  ).catch((err) => ({ ok: false, status: 0, error: err }));

  if (unloadRes.ok) return { method: "api", detail: "models/unload" };

  if (local) {
    return await stopVerifiedLocalProcess(endpoint, deps);
  }
  throw new Error(`Endpoint does not support remote model unload (HTTP ${unloadRes.status || "error"})`);
}

// Splash-style resident servers expose POST /v1/memory/release: the engine gives
// its weights back (only while no request is in service) and restores them
// automatically on the next request — a non-destructive "unload" that keeps the
// endpoint online, unlike stopping the server process.
export async function releaseSplashMemory(endpoint, deps = {}) {
  const headers = buildHeaders(endpoint, { "Content-Type": "application/json" });
  const res = await fetchJson(
    `${endpoint.url}/v1/memory/release`,
    { method: "POST", headers, body: JSON.stringify({}) },
    { ...deps, timeoutMs: deps.timeoutMs ?? 6000 }
  );
  if (!res.ok) {
    // 409 = engine busy serving a request or restoring weights; its JSON error
    // message says so, which is much more actionable than the status alone.
    const detail = res.json?.error?.message ? `: ${res.json.error.message}` : "";
    throw new Error(`Memory release failed (HTTP ${res.status || "error"}${detail})`);
  }
  return res.json;
}
