import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, ScrollHandle } from "gpui-base";
import {
  appHome,
  checking,
  closeOverlay,
  keys,
  layout,
  openOverlay,
  props,
  readTextFile,
  setShared,
  settings,
  shared,
  theme,
  window,
  writeTextFile,
} from "herdr";
import {
  PROVIDER_KINDS,
  PROVIDER_META,
  bumpRevision,
  defaultEndpoints,
  loadConfig,
  makeCustomEndpointId,
  normalizeEndpointUrl,
  saveConfig,
} from "./config.js";
import { fetchAvailableModels, formatRemaining, loadModel, pollAllEndpoints, pollEndpoint, releaseSplashMemory, unloadModel } from "./providers.js";
import { LOG_REFRESH_MS, LOG_SCAN_MS, discoverLogSources, fetchLogTail, pickActiveLogSourceKey } from "./logs.js";
import { planKeyRegistration, boundMarker } from "./keybind.js";
import { DETAIL_BEAT_KEY, BEAT_REFRESH_MS, shouldAutoPoll } from "./pollsync.js";

const SIDEBAR_ID = "sidebar";
const DEFAULT_SIDEBAR_WIDTH = 268;
const EXPANDED_THRESHOLD = 160;
const DEFAULT_INTERVAL_MS = 3000;
const ALT_INTERVAL_MS = 10000;

// Cross-view polling-preference channel: cycleInterval() in ANY instance writes
// [intervalMs, paused] here and every tick adopts from it, so a details-window
// toggle moves the sidebar within one second — and survives restarts. The array
// payload keeps the write primitive-shaped on purpose.
const POLL_RT_KEY = ["llmon", "poll-rt"].join(".");

function safeSharedRead(key) {
  try { return shared(key); } catch { return null; }
}

/** @param {unknown} raw @returns {{intervalMs?: number, paused?: boolean}} */
function sanitizePollRuntime(raw) {
  const out = {};
  if (Array.isArray(raw)) {
    const iv = Number(raw[0]);
    if (iv === DEFAULT_INTERVAL_MS || iv === ALT_INTERVAL_MS) out.intervalMs = iv;
    if (typeof raw[1] === "boolean") out.paused = raw[1];
  }
  return out;
}

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function formatBytes(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "–";
  const gib = bytes / (1024 ** 3);
  if (gib >= 1) return `${gib.toFixed(1)}G`;
  const mib = bytes / (1024 ** 2);
  if (mib >= 1) return `${Math.round(mib)}M`;
  return `${Math.round(bytes / 1024)}K`;
}

function formatContext(ctx) {
  if (typeof ctx !== "number" || !Number.isFinite(ctx) || ctx <= 0) return null;
  if (ctx >= 1024 && ctx % 1024 === 0) return `${ctx / 1024}K ctx`;
  if (ctx >= 1000) return `${(ctx / 1000).toFixed(ctx >= 10000 ? 0 : 1)}K ctx`;
  return `${ctx} ctx`;
}

function sizeTone(t, bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return t.muted ?? t.dim;
  if (bytes >= 24 * (1024 ** 3)) return t.ansi1 ?? t.blocked ?? t.muted;
  if (bytes >= 14 * (1024 ** 3)) return t.ansi3 ?? t.done ?? t.muted;
  return t.muted ?? t.dim;
}

function formatShortcutHint(raw, mac) {
  if (!raw) return "";
  const stroke = String(raw).trim().split(/\s+/)[0];
  if (!stroke) return "";
  const parts = stroke.split("-");
  const mods = [];
  let key = "";
  const map = mac
    ? { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘", super: "⌘", win: "⌘" }
    : { ctrl: "Ctrl+", alt: "Alt+", shift: "Shift+", cmd: "Cmd+", super: "Super+", win: "Win+" };
  for (let i = 0; i < parts.length; i++) {
    const low = parts[i].toLowerCase();
    if (i < parts.length - 1 && map[low]) {
      mods.push(map[low]);
    } else {
      key = parts[i].toUpperCase();
    }
  }
  return `${mods.join("")}${key}`;
}

function badgeColor(t, kind) {
  if (kind === "ollama") return t.ansi4 ?? t.accent ?? t.foreground;
  if (kind === "lmstudio") return t.ansi5 ?? t.accent ?? t.foreground;
  if (kind === "llamacpp") return t.ansi3 ?? t.done ?? t.foreground;
  return t.ansi6 ?? t.ansi2 ?? t.foreground;
}

// One-time self-registration of the Cmd+Shift+O sidebar-toggle shortcut so a
// plain folder-copy install (or an installer that skips the keys.json merge
// step) still gets a working keybinding. Herdr applies keys live, no restart.
// Never overwrites an existing binding; bails out silently on any problem and
// retries on the next launch until it succeeds or the chord/action is taken.
export async function ensureKeyBinding() {
  try {
    let flag = null;
    try { flag = localStorage.getItem(boundMarker); } catch {}
    if (flag === "1") return;

    const home = String(appHome() ?? "").replace(/\/+$/, "");
    if (!home) return;
    const keysPath = `${home}/keys.json`;

    let text = null;
    try { text = await readTextFile(keysPath); } catch { return; }
    if (text === null || text === undefined) return; // no keys file yet — retry next launch

    let keysObj;
    try { keysObj = JSON.parse(text); } catch { return; } // corrupt — leave untouched, retry later

    const plan = planKeyRegistration(keysObj);
    if (plan.status !== "register") {
      // already-bound / chord-taken are terminal decisions: record and stop.
      // invalid means an unreadable file — do not set the flag, retry next launch.
      if (plan.status === "already-bound" || plan.status === "chord-taken") {
        try { localStorage.setItem(boundMarker, "1"); } catch {}
      }
      return;
    }

    // CAS commit against the snapshot read above — a concurrent keys.json edit
    // (e.g. from modman) must not be clobbered; on conflict the outer catch skips
    // this launch and retries next time.
    await writeTextFile(keysPath, `${JSON.stringify(plan.updatedKeys, null, 2)}\n`, text);
    try { localStorage.setItem(boundMarker, "1"); } catch {}
  } catch {
    // Registration must never break the mod; swallow and retry next launch.
  }
}

export default class LLMon extends View {
  init(_props, cx) {
    this.config = { version: 1, endpoints: defaultEndpoints() };
    this.poll = {
      statuses: [],
      models: [],
      totalSizeBytes: 0,
      onlineCount: 0,
      enabledCount: this.config.endpoints.filter((e) => e.enabled).length,
      sampledAt: 0,
    };
    this.busy = false;
    this.unloadingKeys = new Set();
    this.releasingKeys = new Set();
    this.confirmStopUntil = new Map();
    this.unloadAllBusy = false;
    this.confirmUnloadAllUntil = 0;
    this.copiedModelKey = null;
    this.copiedModelUntil = 0;
    this.paused = false;
    this.sleeping = false;
    this.intervalMs = DEFAULT_INTERVAL_MS;
    this.lastFetchAt = 0;
    this.lastRevision = 0;
    this.measuredWidth = null;
    this.detailWidth = 540;
    this.activeTab = "models";
    this.feedback = null;
    this.feedbackUntil = 0;

    // Available-models catalog state (detail window only): fetched on demand,
    // not on the poll loop, so opening the details window costs one extra
    // catalog request per enabled endpoint instead of one per cycle.
    this.available = { statuses: [], models: [], enabledCount: 0, sampledAt: 0 };
    this.availableBusy = false;
    this.availableFetchedAt = 0;
    this.availableLoadingKeys = new Set();
    this.confirmSwitchUntil = new Map();

    // Endpoint editor state (detail window only)
    this.editingEndpointId = null; // null = closed, "__new__" = creating, else endpoint.id
    this.formKind = "ollama";
    this.formName = "";
    this.formUrl = "";
    this.formToken = "";
    this.formAllowApiUnload = false;
    this.showToken = false;
    this.formError = null;
    this.focusedInput = null;
    this.testingEndpointId = null;
    this.testResultById = {};
    this.confirmResetUntil = 0;

    // Live server-log tail state (detail window only)
    this.logScroll = null; // ScrollHandle for the log pane, created in init below
    /** @type {{ key: string, label: string, path: string }[]} */
    this.logSources = []; // discovered sources, re-scanned periodically
    this.logSelectedKey = null;
    /** @type {string[]} */
    this.logLines = [];
    this.logError = null;
    this.logBusy = false;
    this.logFetchedAt = 0;
    this.logScannedAt = 0;
    this.logClosed = false; // guards async tasks that finish after close()

    // Poll-ownership heartbeat (pollsync.js): the details-overlay instance stamps
    // DETAIL_BEAT_KEY in the shared store so other instances skip their polls.
    this.lastBeatAt = 0;

    const p = props();
    const isDetail = Boolean(p?.detail || p?.overlay);
    if (p?.initialTab === "endpoints" || p?.initialTab === "models" || p?.initialTab === "logs") {
      this.activeTab = p.initialTab;
    }

    if (!checking() && !isDetail) {
      // Shared-store runtime first (details-window changes broadcast there),
      // localStorage fills the gaps as the pre-broadcast backup.
      const rt = sanitizePollRuntime(safeSharedRead(POLL_RT_KEY));
      let iv = rt.intervalMs;
      let pz = rt.paused;
      try {
        if (iv == null) {
          const savedInterval = Number(localStorage.getItem("llmon.intervalMs"));
          if (savedInterval === DEFAULT_INTERVAL_MS || savedInterval === ALT_INTERVAL_MS) iv = savedInterval;
        }
        if (pz == null && localStorage.getItem("llmon.paused") === "true") pz = true;
      } catch {}
      if (iv != null) this.intervalMs = iv;
      if (pz != null) this.paused = pz;
    }

    if (p?.snapshot) {
      const snap = p.snapshot;
      if (snap.config) this.config = snap.config;
      if (snap.poll) {
        this.poll = snap.poll;
        this.lastFetchAt = snap.poll.sampledAt || Date.now();
      }
      if (snap.intervalMs === DEFAULT_INTERVAL_MS || snap.intervalMs === ALT_INTERVAL_MS) {
        this.intervalMs = snap.intervalMs;
      }
      if (typeof snap.paused === "boolean") this.paused = snap.paused;
    }

    if (isDetail) {
      this.handle = cx.focus_handle();
      this.handle.focus();
      this.logScroll = ScrollHandle.new();
      this.nameInput = InputState.new({ placeholder: "Display name (e.g. Local MLX)" });
      this.nameInput.on("change", (_e, cx) => {
        this.formName = this.nameInput.value();
        cx.notify();
      });
      this.nameInput.on("focus", (_e, cx) => {
        this.focusedInput = "name";
        cx.notify();
      });
      this.nameInput.on("blur", (_e, cx) => {
        if (this.focusedInput === "name") this.focusedInput = null;
        cx.notify();
      });

      this.urlInput = InputState.new({ placeholder: "http://127.0.0.1:8000" });
      this.urlInput.on("change", (_e, cx) => {
        this.formUrl = this.urlInput.value();
        this.formError = null;
        cx.notify();
      });
      this.urlInput.on("submit", (_e, cx) => this.saveEndpointForm(cx));
      this.urlInput.on("focus", (_e, cx) => {
        this.focusedInput = "url";
        cx.notify();
      });
      this.urlInput.on("blur", (_e, cx) => {
        if (this.focusedInput === "url") this.focusedInput = null;
        cx.notify();
      });

      this.tokenInput = InputState.new({ placeholder: "Optional Bearer token" });
      this.tokenInput.set_masked(true);
      this.tokenInput.on("change", (_e, cx) => {
        this.formToken = this.tokenInput.value();
        cx.notify();
      });
      this.tokenInput.on("submit", (_e, cx) => this.saveEndpointForm(cx));
      this.tokenInput.on("focus", (_e, cx) => {
        this.focusedInput = "token";
        cx.notify();
      });
      this.tokenInput.on("blur", (_e, cx) => {
        if (this.focusedInput === "token") this.focusedInput = null;
        cx.notify();
      });
    }

    // Details overlay: claim poll ownership right away so the sidebar behind it
    // yields on its next tick instead of doubling every endpoint check. No-op
    // under `herdr-app check` (stampDetailBeat guards).
    if (isDetail) this.stampDetailBeat(true);

    if (checking()) return;

    // One-time shortcut self-registration (see ensureKeyBinding above).
    // Fire-and-forget: never throws, guarded by a localStorage flag.
    ensureKeyBinding();

    this.lastRevision = Number(safeSharedRead("llmon.revision") ?? 0);
    this.bootstrap(cx);
    cx.timer.every(1000, (cx) => this.tick(cx));
  }

  async close() {
    this.logClosed = true;
    // Hand poll ownership back immediately (pollsync.js): other instances see
    // no fresh heartbeat and resume polling on their next tick. If close()
    // never runs, the stale-heartbeat timeout covers it anyway.
    if (this.isDetail() && !checking()) {
      try {
        setShared(DETAIL_BEAT_KEY, 0);
      } catch {}
    }
    for (const inp of [this.nameInput, this.urlInput, this.tokenInput]) {
      try {
        inp?.release();
      } catch {}
    }
    try {
      this.logScroll?.release();
    } catch {}
  }

  bootstrap(cx) {
    cx.spawn(async (cx) => {
      this.config = await loadConfig();
      if (!this.paused || this.isDetail()) {
        await this.runPoll(cx);
      } else {
        cx.notify();
      }
      if (this.isDetail()) this.refreshAvailable(cx, true);
    });
  }

  isDetail() {
    const p = props();
    return Boolean(p?.detail || p?.overlay);
  }

  // Heartbeat for poll ownership (pollsync.js): while this details instance
  // lives it tells other instances "I own the endpoint checks". Throttled to
  // BEAT_REFRESH_MS; fire-and-forget, no-op under `herdr-app check`.
  stampDetailBeat(force = false) {
    if (checking()) return;
    const now = Date.now();
    if (!force && now - this.lastBeatAt < BEAT_REFRESH_MS) return;
    this.lastBeatAt = now;
    try {
      setShared(DETAIL_BEAT_KEY, now);
    } catch {
      // Shared store unavailable — ownership degrades to last-writer-wins.
    }
  }

  isHiddenInLayout() {
    const root = layout();
    return Boolean(findNode(root, "llmon")?.hidden || findNode(root, SIDEBAR_ID)?.hidden);
  }

  setFeedback(cx, level, text, durationMs = 3500) {
    const until = Date.now() + durationMs;
    this.feedback = { level, text };
    this.feedbackUntil = until;
    cx.notify();
    cx.spawn(async (cx) => {
      await cx.sleep(durationMs + 50);
      if (this.feedbackUntil === until) {
        this.feedback = null;
        cx.notify();
      }
    });
  }

  async runPoll(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.notify();
    try {
      const result = await pollAllEndpoints(this.config.endpoints, {
        timeoutMs: 2500,
        sleepFn: (ms) => cx.sleep(ms),
      });
      this.poll = result;
      this.lastFetchAt = Date.now();
    } finally {
      this.busy = false;
      cx.notify();
    }
  }

  refreshNow(cx) {
    if (this.busy) return;
    cx.spawn(async (cx) => {
      this.config = await loadConfig();
      await this.runPoll(cx);
    });
  }

  tick(cx) {
    // Keep the details-window heartbeat fresh first, so a config-change burst
    // below can't starve it and hand poll ownership back to the sidebar — but
    // only while this instance can actually poll. A detail window that is
    // hidden (other Space, minimized, display sleep) or paused keeps stamping
    // would freeze the whole app out of polling: the sidebar yields to the
    // beat, sleeps like the detail does, and the data on screen goes stale
    // with no owner. Not stamping lets a pollable instance take over, and the
    // detail re-claims on its first pollable tick.
    if (this.isDetail() && !this.paused) {
      const beatWin = window();
      if (!beatWin || beatWin.visible !== false) this.stampDetailBeat();
    }

    // Adopt interval/paused broadcast by another view before anything else —
    // a details-window cycle must move the sidebar within one tick.
    if (this.syncPollRuntime()) cx.notify();

    const rev = Number(safeSharedRead("llmon.revision") ?? 0);
    if (rev !== this.lastRevision) {
      this.lastRevision = rev;
      if (shouldAutoPoll({ isDetail: this.isDetail(), detailBeatAt: safeSharedRead(DETAIL_BEAT_KEY) })) {
        this.refreshNow(cx);
      } else {
        // A live details window owns polling. Still reload config so this
        // instance renders — and later polls — with the current endpoints,
        // without firing a second round of server checks.
        cx.spawn(async () => {
          try {
            this.config = await loadConfig();
            cx.notify();
          } catch {}
        });
      }
      return;
    }

    // Live log tailing runs while the detail window shows the Logs tab, even
    // when model polling is paused — watching logs is an explicit act. The
    // window-visibility gate below keeps it from burning cycles hidden.
    if (this.isDetail() && this.activeTab === "logs") {
      const winNow = window();
      if (!winNow || winNow.visible) this.pullLogs(cx);
    }

    // Single-poller rule (pollsync.js): while a details overlay lives it owns
    // the endpoint checks; this instance keeps rendering its last snapshot.
    // A stale heartbeat (overlay closed uncleanly) resumes polling here.
    if (!shouldAutoPoll({ isDetail: this.isDetail(), detailBeatAt: safeSharedRead(DETAIL_BEAT_KEY) })) {
      return;
    }

    if (this.paused || this.busy) return;
    const win = window();
    if ((win && !win.visible) || (!this.isDetail() && this.isHiddenInLayout())) {
      this.sleeping = true;
      return;
    }
    if (Date.now() - this.lastFetchAt < this.intervalMs) return;
    cx.spawn(async (cx) => {
      await this.runPoll(cx);
    });
  }

  // Adopt polling preferences written by another view (details window). Ticks
  // run at 1 Hz, so a change lands here within a second of any cycle.
  syncPollRuntime() {
    const rt = sanitizePollRuntime(safeSharedRead(POLL_RT_KEY));
    let changed = false;
    if (rt.intervalMs != null && rt.intervalMs !== this.intervalMs) { this.intervalMs = rt.intervalMs; changed = true; }
    if (rt.paused != null && rt.paused !== this.paused) { this.paused = rt.paused; changed = true; }
    return changed;
  }

  cycleInterval(cx) {
    if (!this.paused && this.intervalMs === DEFAULT_INTERVAL_MS) {
      this.intervalMs = ALT_INTERVAL_MS;
    } else if (!this.paused && this.intervalMs === ALT_INTERVAL_MS) {
      this.paused = true;
    } else {
      this.paused = false;
      this.intervalMs = DEFAULT_INTERVAL_MS;
      this.lastFetchAt = 0;
      this.refreshNow(cx);
    }
    if (!checking()) {
      // Persist from ANY instance — a details-window toggle used to be dropped —
      // and broadcast so every mounted view adopts it on its next tick.
      try {
        localStorage.setItem("llmon.intervalMs", String(this.intervalMs));
        localStorage.setItem("llmon.paused", String(this.paused));
      } catch {}
      try { setShared(POLL_RT_KEY, [this.intervalMs, this.paused]); } catch { /* store unavailable */ }
    }
    cx.notify();
  }

  intervalLabel() {
    if (this.paused) return "⏸";
    return `${Math.round(this.intervalMs / 1000)}s`;
  }

  openDetail(initialTab = "models") {
    openOverlay({
      mod: "llmon",
      kind: "window",
      key: "llmon-detail",
      width: 540,
      height: 600,
      props: {
        detail: true,
        initialTab,
        snapshot: {
          config: this.config,
          poll: this.poll,
          intervalMs: this.intervalMs,
          paused: this.paused,
        },
      },
    });
  }

  toggleShortcutHint() {
    const binding = keys().find((k) => k.action === "layout.toggle:llmon")?.keys;
    return formatShortcutHint(binding, window()?.platform === "macos");
  }

  onUnloadOne(cx, model) {
    if (!model?.unloadable || this.unloadingKeys.has(model.key)) return;
    const endpoint = this.config.endpoints.find((e) => e.id === model.endpointId);
    if (!endpoint) return;

    if (model.unloadMethod === "process") {
      const now = Date.now();
      if (now >= (this.confirmStopUntil.get(model.key) ?? 0)) {
        const until = now + 3200;
        this.confirmStopUntil.set(model.key, until);
        cx.notify();
        cx.spawn(async (cx) => {
          await cx.sleep(3250);
          if (this.confirmStopUntil.get(model.key) === until) {
            this.confirmStopUntil.delete(model.key);
            cx.notify();
          }
        });
        return;
      }
      this.confirmStopUntil.delete(model.key);
    }

    this.unloadingKeys.add(model.key);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await unloadModel(model, endpoint, {
          timeoutMs: 6000,
          sleepFn: (ms) => cx.sleep(ms),
        });
        bumpRevision();
        this.lastRevision = Number(safeSharedRead("llmon.revision") ?? this.lastRevision);
        await this.runPoll(cx);
        if (this.isDetail()) this.refreshAvailable(cx, true);
        this.setFeedback(cx, "success", `Unloaded ${model.displayName}`);
      } catch (err) {
        this.setFeedback(
          cx,
          "error",
          `Unload failed (${model.displayName}): ${String(err?.message ?? err)}`
        );
      } finally {
        this.unloadingKeys.delete(model.key);
        cx.notify();
      }
    });
  }

  // Splash-style memory release (providers.js releaseSplashMemory): frees the
  // resident weights while idle; the server restores them on the next request,
  // so this is safe to run mid-conversation — unlike a process stop.
  onReleaseMemory(cx, model) {
    if (!model?.memoryRelease || this.releasingKeys.has(model.key)) return;
    const endpoint = this.config.endpoints.find((e) => e.id === model.endpointId);
    if (!endpoint) return;

    this.releasingKeys.add(model.key);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await releaseSplashMemory(endpoint, {
          timeoutMs: 6000,
          sleepFn: (ms) => cx.sleep(ms),
        });
        // Re-poll right away so the released model drops out of the loaded
        // list (splash /status reports the weights as released) instead of
        // lingering until the next tick as if nothing happened.
        bumpRevision();
        this.lastRevision = Number(safeSharedRead("llmon.revision") ?? this.lastRevision);
        await this.runPoll(cx);
        if (this.isDetail()) this.refreshAvailable(cx, true);
        this.setFeedback(
          cx,
          "success",
          res?.released
            ? `Released ${model.displayName} weights — restored on the next request`
            : `Release requested for ${model.displayName}`
        );
      } catch (err) {
        this.setFeedback(
          cx,
          "error",
          `Release failed (${model.displayName}): ${String(err?.message ?? err)}`
        );
      } finally {
        this.releasingKeys.delete(model.key);
        cx.notify();
      }
    });
  }

  refreshAvailable(cx, force = false) {
    if (!this.isDetail() || this.availableBusy || checking()) return;
    if (!force && Date.now() - this.availableFetchedAt < 15000) return;
    this.availableBusy = true;
    this.availableFetchedAt = Date.now();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        this.available = await fetchAvailableModels(this.config.endpoints, {
          timeoutMs: 2500,
          sleepFn: (ms) => cx.sleep(ms),
        });
      } catch {
        // Catalog failures stay visible via per-endpoint status errors in
        // the Available section; never break the loaded-models view.
      } finally {
        this.availableBusy = false;
        cx.notify();
      }
    });
  }

  // Load an available model into memory. When the endpoint already has a
  // loaded model, the first click arms a two-step confirm: the second click
  // unloads whatever is currently loaded on that endpoint, then loads the
  // target — i.e. a switch, not an accumulation of warm models.
  onLoadAvailable(cx, avail) {
    if (!avail?.loadable || this.availableLoadingKeys.has(avail.key)) return;
    const endpoint = this.config.endpoints.find((e) => e.id === avail.endpointId);
    if (!endpoint) return;
    const loadedOnEndpoint = this.poll.models.filter((m) => m.endpointId === avail.endpointId);
    const switching = loadedOnEndpoint.length > 0;

    if (switching && Date.now() >= (this.confirmSwitchUntil.get(avail.key) ?? 0)) {
      const until = Date.now() + 3200;
      this.confirmSwitchUntil.set(avail.key, until);
      cx.notify();
      cx.spawn(async (cx) => {
        await cx.sleep(3250);
        if (this.confirmSwitchUntil.get(avail.key) === until) {
          this.confirmSwitchUntil.delete(avail.key);
          cx.notify();
        }
      });
      return;
    }
    this.confirmSwitchUntil.delete(avail.key);

    this.availableLoadingKeys.add(avail.key);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (switching) {
          for (const m of loadedOnEndpoint) {
            await unloadModel(m, endpoint, { timeoutMs: 6000, sleepFn: (ms) => cx.sleep(ms) });
          }
        }
        await loadModel(avail, endpoint, { timeoutMs: 60000, sleepFn: (ms) => cx.sleep(ms) });
        bumpRevision();
        this.lastRevision = Number(safeSharedRead("llmon.revision") ?? this.lastRevision);
        await this.runPoll(cx);
        this.refreshAvailable(cx, true);
        this.setFeedback(cx, "success", switching ? `Switched to ${avail.displayName}` : `Loaded ${avail.displayName}`);
      } catch (err) {
        this.setFeedback(cx, "error", `Load failed (${avail.displayName}): ${String(err?.message ?? err)}`);
      } finally {
        this.availableLoadingKeys.delete(avail.key);
        cx.notify();
      }
    });
  }

  onUnloadAll(cx) {
    if (this.unloadAllBusy) return;
    const targets = this.poll.models.filter((m) => m.unloadable);
    if (!targets.length) return;

    const now = Date.now();
    if (targets.length >= 2 && now >= this.confirmUnloadAllUntil) {
      const until = now + 3200;
      this.confirmUnloadAllUntil = until;
      cx.notify();
      cx.spawn(async (cx) => {
        await cx.sleep(3250);
        if (this.confirmUnloadAllUntil === until) cx.notify();
      });
      return;
    }

    this.confirmUnloadAllUntil = 0;
    this.unloadAllBusy = true;
    for (const m of targets) this.unloadingKeys.add(m.key);
    cx.notify();

    cx.spawn(async (cx) => {
      let okCount = 0;
      let failCount = 0;
      let lastError = "";
      try {
        for (const m of targets) {
          const ep = this.config.endpoints.find((e) => e.id === m.endpointId);
          if (!ep) continue;
          try {
            await unloadModel(m, ep, {
              timeoutMs: 6000,
              sleepFn: (ms) => cx.sleep(ms),
            });
            okCount++;
          } catch (err) {
            failCount++;
            lastError = String(err?.message ?? err);
          } finally {
            this.unloadingKeys.delete(m.key);
          }
        }
        bumpRevision();
        this.lastRevision = Number(safeSharedRead("llmon.revision") ?? this.lastRevision);
        await this.runPoll(cx);
        if (this.isDetail()) this.refreshAvailable(cx, true);
        if (failCount === 0) {
          this.setFeedback(cx, "success", `Unloaded ${okCount} model(s)`);
        } else {
          this.setFeedback(
            cx,
            "warning",
            `Unloaded ${okCount}, ${failCount} failed (${lastError})`
          );
        }
      } finally {
        this.unloadAllBusy = false;
        cx.notify();
      }
    });
  }

  startNewEndpoint(cx) {
    this.editingEndpointId = "__new__";
    this.formKind = "openai";
    this.formName = "Custom LLM";
    this.formUrl = PROVIDER_META.openai.defaultUrl;
    this.formToken = "";
    this.formAllowApiUnload = false;
    this.showToken = false;
    this.formError = null;
    this.nameInput?.set_value(this.formName);
    this.urlInput?.set_value(this.formUrl);
    this.tokenInput?.set_value("");
    this.tokenInput?.set_masked(true);
    cx.notify();
  }

  startEditEndpoint(cx, ep) {
    this.editingEndpointId = ep.id;
    this.formKind = ep.kind;
    this.formName = ep.name;
    this.formUrl = ep.url;
    this.formToken = ep.token ?? "";
    this.formAllowApiUnload = Boolean(ep.allowApiUnload);
    this.showToken = false;
    this.formError = null;
    this.nameInput?.set_value(this.formName);
    this.urlInput?.set_value(this.formUrl);
    this.tokenInput?.set_value(this.formToken);
    this.tokenInput?.set_masked(true);
    cx.notify();
  }

  cancelEndpointForm(cx) {
    this.editingEndpointId = null;
    this.formError = null;
    this.tokenInput?.blur();
    this.urlInput?.blur();
    this.nameInput?.blur();
    cx.notify();
  }

  selectFormKind(cx, kind) {
    const prevMeta = PROVIDER_META[this.formKind];
    const nextMeta = PROVIDER_META[kind];
    this.formKind = kind;
    if (this.editingEndpointId === "__new__") {
      if (!this.formUrl || this.formUrl === prevMeta?.defaultUrl) {
        this.formUrl = nextMeta.defaultUrl;
        this.urlInput?.set_value(this.formUrl);
      }
      if (!this.formName || this.formName === "Custom LLM" || this.formName === prevMeta?.label) {
        this.formName = nextMeta.label;
        this.nameInput?.set_value(this.formName);
      }
    }
    cx.notify();
  }

  saveEndpointForm(cx) {
    let normalizedUrl;
    try {
      normalizedUrl = normalizeEndpointUrl(this.formUrl);
    } catch (err) {
      this.formError = String(err?.message ?? err);
      cx.notify();
      return;
    }

    const meta = PROVIDER_META[this.formKind] ?? PROVIDER_META.openai;
    const cleanName = String(this.formName ?? "").trim() || meta.label;
    const cleanToken = String(this.formToken ?? "").trim();

    const nextEndpoints = this.config.endpoints.slice();
    const allowApiUnload = this.formKind === "openai" ? Boolean(this.formAllowApiUnload) : false;
    if (this.editingEndpointId === "__new__") {
      nextEndpoints.push({
        id: makeCustomEndpointId(cleanName, nextEndpoints),
        name: cleanName,
        kind: this.formKind,
        url: normalizedUrl,
        token: cleanToken,
        allowApiUnload,
        enabled: true,
        builtin: false,
      });
    } else {
      const idx = nextEndpoints.findIndex((e) => e.id === this.editingEndpointId);
      if (idx !== -1) {
        nextEndpoints[idx] = {
          ...nextEndpoints[idx],
          name: cleanName,
          kind: this.formKind,
          url: normalizedUrl,
          token: cleanToken,
          allowApiUnload,
        };
      }
    }

    cx.spawn(async (cx) => {
      try {
        this.config = await saveConfig({ version: 1, endpoints: nextEndpoints });
      } catch (err) {
        this.setFeedback(cx, "error", `Save failed: ${err?.message ?? err}`);
        return;
      }
      this.lastRevision = Number(safeSharedRead("llmon.revision") ?? this.lastRevision);
      this.editingEndpointId = null;
      this.formError = null;
      await this.runPoll(cx);
      this.setFeedback(cx, "success", `Saved endpoint "${cleanName}"`);
    });
  }

  toggleEndpointEnabled(cx, ep) {
    const nextEndpoints = this.config.endpoints.map((item) =>
      item.id === ep.id ? { ...item, enabled: !item.enabled } : item
    );
    cx.spawn(async (cx) => {
      try {
        this.config = await saveConfig({ version: 1, endpoints: nextEndpoints });
      } catch (err) {
        this.setFeedback(cx, "error", `Save failed: ${err?.message ?? err}`);
        return;
      }
      this.lastRevision = Number(safeSharedRead("llmon.revision") ?? this.lastRevision);
      await this.runPoll(cx);
    });
  }

  deleteCustomEndpoint(cx, ep) {
    if (ep.builtin) return;
    const nextEndpoints = this.config.endpoints.filter((item) => item.id !== ep.id);
    if (this.editingEndpointId === ep.id) this.editingEndpointId = null;
    cx.spawn(async (cx) => {
      try {
        this.config = await saveConfig({ version: 1, endpoints: nextEndpoints });
      } catch (err) {
        this.setFeedback(cx, "error", `Save failed: ${err?.message ?? err}`);
        return;
      }
      this.lastRevision = Number(safeSharedRead("llmon.revision") ?? this.lastRevision);
      await this.runPoll(cx);
      this.setFeedback(cx, "info", `Removed "${ep.name}"`);
    });
  }

  testSingleEndpoint(cx, ep) {
    if (this.testingEndpointId) return;
    this.testingEndpointId = ep.id;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await pollEndpoint(ep, {
          timeoutMs: 2500,
          sleepFn: (ms) => cx.sleep(ms),
        });
        this.testResultById[ep.id] = res.online
          ? {
              ok: true,
              text: `Online (${res.latencyMs}ms) · ${res.models.length} loaded`,
            }
          : {
              ok: false,
              text: `Offline: ${res.error || "unreachable"}`,
            };
      } finally {
        this.testingEndpointId = null;
        cx.notify();
      }
    });
  }

  resetDefaultEndpoints(cx) {
    const now = Date.now();
    if (now >= this.confirmResetUntil) {
      const until = now + 3200;
      this.confirmResetUntil = until;
      cx.notify();
      cx.spawn(async (cx) => {
        await cx.sleep(3250);
        if (this.confirmResetUntil === until) cx.notify();
      });
      return;
    }
    this.confirmResetUntil = 0;
    this.editingEndpointId = null;
    cx.spawn(async (cx) => {
      try {
        this.config = await saveConfig({ version: 1, endpoints: defaultEndpoints() });
      } catch (err) {
        this.setFeedback(cx, "error", `Reset failed: ${err?.message ?? err}`);
        return;
      }
      this.lastRevision = Number(safeSharedRead("llmon.revision") ?? this.lastRevision);
      this.testResultById = {};
      await this.runPoll(cx);
      this.setFeedback(cx, "info", "Reset endpoints to defaults");
    });
  }

  // --- Live server-log tail (Logs tab) -------------------------------------

  // True when the log pane sits at its bottom edge (or was never laid out),
  // meaning new lines should pull the view down. Read synchronously before a
  // refresh so a user reading mid-scroll is not yanked to the bottom.
  isLogAtBottom() {
    if (!this.logScroll || this.logClosed) return true;
    try {
      const offset = this.logScroll.offset();
      const viewport = this.logScroll.viewport_size();
      const content = this.logScroll.content_size();
      if (!content || content.height <= 0) return true;
      return (offset?.y ?? 0) + (viewport?.height ?? 0) >= content.height - 1;
    } catch {
      return true;
    }
  }

  selectLogSource(cx, sourceKey) {
    if (this.logSelectedKey === sourceKey) return;
    this.logSelectedKey = sourceKey;
    cx.notify();
    this.pullLogs(cx, { forceScan: true });
  }

  // One tail pull: re-discovers sources at most every LOG_SCAN_MS (or on
  // demand), then tails the selected source's newest file. Runs at most one
  // fetch at a time; throttled to LOG_REFRESH_MS unless forced.
  /** @param {{ forceScan?: boolean }} [opts] */
  pullLogs(cx, opts = {}) {
    if (this.logBusy || this.logClosed || checking()) return;
    const forceScan = Boolean(opts.forceScan);
    if (!forceScan && Date.now() - this.logFetchedAt < LOG_REFRESH_MS) return;
    const followBottom = this.isLogAtBottom();
    this.logBusy = true;
    cx.spawn(async (cx) => {
      try {
        const needsScan =
          forceScan || !this.logSources.length || Date.now() - this.logScannedAt >= LOG_SCAN_MS;
        if (needsScan) {
          const sources = await discoverLogSources(this.config.endpoints, {
            platform: window()?.platform,
          });
          if (!this.logClosed) {
            this.logSources = sources;
            this.logScannedAt = Date.now();
            const stillPresent = sources.find((s) => s.key === this.logSelectedKey);
            if (!stillPresent) {
              // Nothing chosen yet (first open of the Logs tab) or the previous
              // pick vanished: default to an LLM server that is active right now
              // (loaded models in the latest poll), else discovery order.
              const activeKey = await pickActiveLogSourceKey(sources, this.poll?.statuses ?? [], {
                platform: window()?.platform,
              });
              this.logSelectedKey = activeKey ?? sources[0]?.key ?? null;
            }
          }
        }
        const selected = this.logSources.find((s) => s.key === this.logSelectedKey) ?? null;
        if (this.logClosed) return;
        if (!selected) {
          this.logLines = [];
          this.logError = null;
        } else {
          const res = await fetchLogTail(selected.path, { platform: window()?.platform });
          if (this.logClosed) return;
          if (res.ok) {
            this.logLines = res.lines ?? [];
            this.logError = null;
          } else {
            this.logError = res.error || "Could not read the log file";
          }
        }
        this.logFetchedAt = Date.now();
        cx.notify();
        if (followBottom && this.logScroll && !this.logClosed && this.logLines.length > 0) {
          try {
            this.logScroll.scroll_to_item(this.logLines.length - 1);
          } catch {}
        }
      } finally {
        this.logBusy = false;
      }
    });
  }

  actionButton(t, id, label, tip, onClick, opts = {}) {
    return h_flex()
      .id(id)
      .h(opts.h ?? 20)
      .px(opts.px ?? 6)
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(5)
      .text_size(opts.textSize ?? 11)
      .when(Boolean(opts.bg), (el) => el.bg(opts.bg))
      .text_color(opts.color ?? t.dim)
      .hover((s) => s.bg(opts.hoverBg ?? t.hover).text_color(opts.hoverColor ?? t.foreground))
      .cursor_pointer()
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(onClick)
      .child(label);
  }

  summaryBadgeText() {
    const count = this.poll.models.length;
    if (this.paused) return count > 0 ? `${count} · paused` : "paused";
    if (count > 0) {
      const mem = formatBytes(this.poll.totalSizeBytes);
      return mem !== "–" ? `${count} · ${mem}` : `${count} loaded`;
    }
    if (this.poll.onlineCount > 0) return "idle";
    if (this.poll.sampledAt === 0) return "…";
    return "offline";
  }

  renderRail(t) {
    const count = this.poll.models.length;
    const mem = count > 0 ? formatBytes(this.poll.totalSizeBytes) : null;
    const sub = count > 0 ? (mem !== "–" ? mem : "loaded") : this.poll.onlineCount > 0 ? "idle" : "off";
    const names = this.poll.models.map((m) => `${m.badge} ${m.displayName}`).join(" · ");
    const tip = count > 0 ? `LLMon (${count}): ${names}` : `LLMon · ${sub}`;

    return v_flex()
      .id("llmon-root")
      .size_full()
      .py(6)
      .px(4)
      .items_center()
      .justify_center()
      .gap(3)
      .cursor_pointer()
      .tooltip(tip)
      .on_size_change((size, cx) => {
        const zoom = settings().zoom || 1;
        const w = Math.round(size.width / zoom);
        if (w > 0 && Math.abs(w - (this.measuredWidth ?? 0)) >= 2) {
          this.measuredWidth = w;
          cx.notify();
        }
      })
      .on_click(() => this.openDetail("models"))
      .hover((s) => s.bg(t.hover))
      .child(div().text_size(10).font_semibold().text_color(t.dim).child("LLM"))
      .child(
        div()
          .text_size(12)
          .font_semibold()
          .text_color(count > 0 ? (t.ansi2 ?? t.accent ?? t.foreground) : t.dim)
          .child(String(count))
      )
      .child(div().text_size(10).text_color(t.dim).child(sub));
  }

  renderSidebarModelRow(t, m, compact) {
    const unloading = this.unloadingKeys.has(m.key);
    const releasing = this.releasingKeys.has(m.key);
    const confirmingStop =
      m.unloadMethod === "process" && Date.now() < (this.confirmStopUntil.get(m.key) ?? 0);
    const memBytes = m.vramBytes ?? m.sizeBytes;
    const memText = formatBytes(memBytes);
    const memColor = sizeTone(t, memBytes);
    const badgeBg = t.surface ?? t.hover;
    const bColor = badgeColor(t, m.kind);

    const tipParts = [`${m.endpointName} (${m.endpointUrl})`, `ID: ${m.modelId}`];
    if (m.vramBytes) tipParts.push(`VRAM: ${formatBytes(m.vramBytes)}`);
    if (m.sizeBytes && m.sizeBytes !== m.vramBytes) tipParts.push(`Size: ${formatBytes(m.sizeBytes)}`);
    if (m.gpuPct !== null) tipParts.push(`GPU: ${m.gpuPct}%`);
    if (m.quant) tipParts.push(m.quant);
    if (m.params) tipParts.push(m.params);
    const ctxText = formatContext(m.contextLength);
    if (ctxText) tipParts.push(ctxText);
    const ttl = formatRemaining(m.expiresAt);
    if (ttl) tipParts.push(ttl);
    tipParts.push(m.unloadHint);

    return h_flex()
      .id(`llmon-row-${m.key}`)
      .h(25)
      .px(6)
      .gap(6)
      .items_center()
      .rounded(6)
      .hover((s) => s.bg(t.hover))
      .tooltip(tipParts.join(" · "))
      .child(
        h_flex()
          .flex_none()
          .px(4)
          .h(16)
          .items_center()
          .justify_center()
          .rounded(4)
          .bg(badgeBg)
          .text_size(9.5)
          .font_semibold()
          .text_color(bColor)
          .child(m.badge)
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(11.5)
          .text_color(t.foreground)
          .child(m.displayName)
      )
      .when(!compact && memText !== "–", (el) =>
        el.child(
          div()
            .flex_none()
            .text_size(11)
            .text_color(memColor)
            .child(memText)
        )
      )
      .child(
        m.unloadable
          ? h_flex()
              .id(`llmon-unload-${m.key}`)
              .when(confirmingStop, (el) =>
                el
                  .h(18)
                  .px(5)
                  .bg(t.ansi1 ?? t.blocked)
                  .text_size(10)
                  .font_semibold()
                  .text_color(t.solid_foreground ?? t.foreground)
              )
              .when(!confirmingStop, (el) =>
                el
                  .w(18)
                  .h(18)
                  .text_size(12)
                  .text_color(unloading ? t.accent : t.dim)
                  .hover((s) => s.bg(t.selected).text_color(t.ansi1 ?? t.blocked ?? t.foreground))
              )
              .flex_none()
              .items_center()
              .justify_center()
              .rounded(4)
              .cursor_pointer()
              .tooltip(
                unloading
                  ? "Unloading…"
                  : confirmingStop
                    ? `Click again to stop local server process (${window()?.platform === "windows" ? "taskkill" : "SIGTERM"})`
                    : m.unloadHint || `Unload ${m.displayName}`
              )
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => this.onUnloadOne(cx, m))
              .child(unloading ? "…" : confirmingStop ? "Stop?" : "×")
          : m.memoryRelease
            ? h_flex()
                .id(`llmon-release-${m.key}`)
                .w(18)
                .h(18)
                .flex_none()
                .items_center()
                .justify_center()
                .rounded(4)
                .text_size(10)
                .font_semibold()
                .text_color(releasing ? t.accent : t.dim)
                .hover((s) => s.bg(t.selected).text_color(t.ansi2 ?? t.accent ?? t.foreground))
                .cursor_pointer()
                .tooltip(
                  releasing
                    ? "Releasing…"
                    : "Release weights from memory — the server restores them on the next request"
                )
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => this.onReleaseMemory(cx, m))
                .child(releasing ? "…" : "R")
            : h_flex()
                .w(18)
                .h(18)
                .flex_none()
                .items_center()
                .justify_center()
                .text_size(11)
                .text_color(t.dim)
                .tooltip(m.unloadHint || "Unload not supported for this endpoint")
                .child("–")
      );
  }

  renderSidebar(t, width) {
    const compact = width < 215;
    const shortcutHint = this.toggleShortcutHint();
    const onlineNames = this.poll.statuses.filter((s) => s.online).map((s) => s.name);
    const unloadableCount = this.poll.models.filter((m) => m.unloadable).length;
    const confirmingAll = Date.now() < this.confirmUnloadAllUntil;

    const headerTip = [
      shortcutHint ? `LLMon · Toggle with ${shortcutHint}` : "LLMon",
      onlineNames.length ? `Online: ${onlineNames.join(", ")}` : "No servers online",
    ].join(" · ");

    const header = h_flex()
      .h(30)
      .flex_none()
      .px(8)
      .mx(8)
      .mt(2)
      .items_center()
      .justify_between()
      .text_size(11.5)
      .font_medium()
      .text_color(t.dim)
      .child(
        h_flex()
          .id("llmon-title")
          .gap(6)
          .min_w(0)
          .items_center()
          .tooltip(headerTip)
          .child("LLMon")
          .child(
            div()
              .text_size(11)
              .truncate()
              .text_color(this.poll.models.length > 0 ? t.muted : t.dim)
              .child(this.summaryBadgeText())
          )
      )
      .child(
        h_flex()
          .gap(2)
          .flex_none()
          .items_center()
          .when(unloadableCount >= 2, (el) =>
            el.child(
              this.actionButton(
                t,
                "llmon-clear-all",
                this.unloadAllBusy ? "…" : confirmingAll ? "All?" : "Clear",
                confirmingAll ? "Click again to unload all models" : "Unload all loaded models",
                (_e, cx) => this.onUnloadAll(cx),
                confirmingAll
                  ? {
                      bg: t.ansi1 ?? t.blocked,
                      color: t.solid_foreground ?? t.foreground,
                      hoverBg: t.ansi1 ?? t.blocked,
                      hoverColor: t.solid_foreground ?? t.foreground,
                    }
                  : {}
              )
            )
          )
          .child(
            this.actionButton(
              t,
              "llmon-refresh",
              this.busy ? "·" : "↻",
              "Refresh local models",
              (_e, cx) => this.refreshNow(cx)
            )
          )
          .child(
            this.actionButton(
              t,
              "llmon-interval",
              this.intervalLabel(),
              this.paused
                ? "Resume polling (3s)"
                : `Polling every ${this.intervalMs / 1000}s (click to change)`,
              (_e, cx) => this.cycleInterval(cx)
            )
          )
          .child(
            this.actionButton(
              t,
              "llmon-popout",
              "↗",
              "Open LLMon details & endpoint settings",
              () => this.openDetail("models")
            )
          )
      );

    const bodyItems = [];
    if (this.feedback && Date.now() < this.feedbackUntil) {
      const fbColor =
        this.feedback.level === "error"
          ? (t.ansi1 ?? t.blocked)
          : this.feedback.level === "warning"
            ? (t.ansi3 ?? t.done)
            : (t.ansi2 ?? t.accent);
      bodyItems.push(
        div()
          .px(8)
          .py(4)
          .rounded(5)
          .bg(t.surface ?? t.hover)
          .text_size(11)
          .text_color(fbColor)
          .truncate()
          .child(this.feedback.text)
      );
    }

    if (this.poll.models.length > 0) {
      for (const m of this.poll.models) {
        bodyItems.push(this.renderSidebarModelRow(t, m, compact));
      }
    } else if (this.poll.onlineCount > 0) {
      bodyItems.push(
        v_flex()
          .py(6)
          .px(4)
          .gap(3)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(div().w(6).h(6).rounded(3).bg(t.ansi2 ?? t.accent))
              .child(div().text_size(11.5).text_color(t.muted).child("No models loaded"))
          )
          .child(
            div()
              .pl(12)
              .text_size(10.5)
              .text_color(t.dim)
              .truncate()
              .child(`${onlineNames.join(" · ")} online`)
          )
      );
    } else {
      bodyItems.push(
        v_flex()
          .py(6)
          .px(4)
          .gap(6)
          .child(
            div()
              .text_size(11.5)
              .text_color(t.dim)
              .child(this.poll.sampledAt === 0 ? "Checking local servers…" : "No local LLM server running")
          )
          .child(
            h_flex()
              .id("llmon-open-endpoints")
              .h(22)
              .px(8)
              .self_start()
              .items_center()
              .rounded(5)
              .bg(t.hover)
              .hover((s) => s.bg(t.selected))
              .cursor_pointer()
              .text_size(11)
              .text_color(t.muted)
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click(() => this.openDetail("endpoints"))
              .child("Configure endpoints ↗")
          )
      );
    }

    return v_flex()
      .id("llmon-root")
      .size_full()
      .min_h(0)
      .on_size_change((size, cx) => {
        const zoom = settings().zoom || 1;
        const w = Math.round(size.width / zoom);
        if (w > 0 && Math.abs(w - (this.measuredWidth ?? 0)) >= 2) {
          this.measuredWidth = w;
          cx.notify();
        }
      })
      .child(header)
      .child(
        v_flex()
          .id("llmon-body")
          .flex_1()
          .min_h(0)
          .px(8)
          .pb(8)
          .gap(2)
          .overflow_y_scrollbar()
          .mode("hover")
          .children(bodyItems)
      );
  }

  renderDetailModelsTab(t) {
    const unloadableCount = this.poll.models.filter((m) => m.unloadable).length;
    const confirmingAll = Date.now() < this.confirmUnloadAllUntil;

    const statusStrip = h_flex()
      .gap(6)
      .flex_wrap()
      .items_center()
      .children(
        this.poll.statuses.length
          ? this.poll.statuses.map((st) =>
              h_flex()
                .id(`llmon-st-${st.endpointId}`)
                .px(8)
                .py(4)
                .gap(5)
                .items_center()
                .rounded(6)
                .bg(t.surface ?? t.hover)
                .tooltip(`${st.url}${st.online ? ` · ${st.latencyMs}ms` : ` · ${st.error}`}`)
                .child(
                  div()
                    .w(6)
                    .h(6)
                    .rounded(3)
                    .bg(st.online ? (t.ansi2 ?? t.accent) : t.dim)
                )
                .child(
                  div()
                    .text_size(11)
                    .text_color(st.online ? t.foreground : t.dim)
                    .child(st.name)
                )
                .when(st.online && st.models.length > 0, (el) =>
                  el.child(
                    div()
                      .text_size(10.5)
                      .font_semibold()
                      .text_color(t.accent ?? t.foreground)
                      .child(String(st.models.length))
                  )
                )
            )
          : [div().text_size(11).text_color(t.dim).child("No enabled endpoints")]
      );

    const toolbar = h_flex()
      .items_center()
      .justify_between()
      .pt(2)
      .child(
        div()
          .text_size(11.5)
          .font_medium()
          .text_color(t.dim)
          .child(
            this.poll.models.length
              ? `Loaded Models (${this.poll.models.length}) · ${formatBytes(this.poll.totalSizeBytes)}`
              : "Loaded Models (0)"
          )
      )
      .when(unloadableCount >= 1, (el) =>
        el.child(
          h_flex()
            .id("llmon-detail-unload-all")
            .h(24)
            .px(10)
            .items_center()
            .justify_center()
            .rounded(6)
            .bg(confirmingAll ? (t.ansi1 ?? t.blocked) : t.hover)
            .hover((s) => s.bg(confirmingAll ? (t.ansi1 ?? t.blocked) : t.selected))
            .cursor_pointer()
            .text_size(11)
            .font_medium()
            .text_color(confirmingAll ? (t.solid_foreground ?? t.foreground) : t.foreground)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => this.onUnloadAll(cx))
            .child(
              this.unloadAllBusy
                ? "Unloading…"
                : confirmingAll
                  ? "Confirm Unload All"
                  : unloadableCount === 1
                    ? "Unload"
                    : "Unload All"
            )
        )
      );

    const cards = this.poll.models.length
      ? this.poll.models.map((m) => {
          const unloading = this.unloadingKeys.has(m.key);
          const confirmingStop =
            m.unloadMethod === "process" && Date.now() < (this.confirmStopUntil.get(m.key) ?? 0);
          const copied = this.copiedModelKey === m.key && Date.now() < this.copiedModelUntil;
          const releasing = this.releasingKeys.has(m.key);
          const memBytes = m.vramBytes ?? m.sizeBytes;
          const metaParts = [];
          if (m.vramBytes) metaParts.push(`VRAM ${formatBytes(m.vramBytes)}`);
          if (m.sizeBytes && m.sizeBytes !== m.vramBytes) metaParts.push(`Size ${formatBytes(m.sizeBytes)}`);
          if (m.gpuPct !== null) metaParts.push(`GPU ${m.gpuPct}%`);
          if (m.quant) metaParts.push(m.quant);
          if (m.params) metaParts.push(m.params);
          const ctxText = formatContext(m.contextLength);
          if (ctxText) metaParts.push(ctxText);
          if (m.modelType) metaParts.push(m.modelType);
          const ttl = formatRemaining(m.expiresAt);
          if (ttl) metaParts.push(ttl);
          if (m.pid) metaParts.push(`PID ${m.pid}`);

          const actionLabel = unloading
            ? "Unloading…"
            : confirmingStop
              ? "Confirm Stop"
              : m.unloadMethod === "process"
                ? "Stop Server"
                : "Unload";

          return h_flex()
            .id(`llmon-card-${m.key}`)
            .p(10)
            .gap(10)
            .items_center()
            .justify_between()
            .rounded(8)
            .bg(t.surface ?? t.hover)
            .child(
              v_flex()
                .flex_1()
                .min_w(0)
                .gap(4)
                .child(
                  h_flex()
                    .gap(6)
                    .items_center()
                    .child(
                      h_flex()
                        .px(5)
                        .h(17)
                        .flex_none()
                        .items_center()
                        .rounded(4)
                        .bg(t.hover)
                        .text_size(10)
                        .font_semibold()
                        .text_color(badgeColor(t, m.kind))
                        .child(m.badge)
                    )
                    .child(
                      div()
                        .text_size(12.5)
                        .font_semibold()
                        .text_color(t.foreground)
                        .truncate()
                        .child(m.displayName)
                    )
                    .child(
                      div()
                        .text_size(10.5)
                        .text_color(t.dim)
                        .truncate()
                        .child(m.endpointName)
                    )
                )
                .child(
                  div()
                    .text_size(11)
                    .text_color(sizeTone(t, memBytes))
                    .truncate()
                    .child(metaParts.length ? metaParts.join("  ·  ") : m.modelId)
                )
            )
            .child(
              h_flex()
                .gap(6)
                .flex_none()
                .items_center()
                .child(
                  h_flex()
                    .id(`llmon-copy-${m.key}`)
                    .h(26)
                    .px(8)
                    .items_center()
                    .justify_center()
                    .rounded(6)
                    .bg(t.hover)
                    .hover((s) => s.bg(t.selected))
                    .cursor_pointer()
                    .text_size(10.5)
                    .text_color(copied ? (t.ansi2 ?? t.accent ?? t.foreground) : t.muted)
                    .tooltip(`Copy model ID: ${m.modelId}`)
                    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                    .on_click((_e, cx) => {
                      cx.write_to_clipboard(m.modelId);
                      const until = Date.now() + 1800;
                      this.copiedModelKey = m.key;
                      this.copiedModelUntil = until;
                      cx.notify();
                      cx.spawn(async (cx) => {
                        await cx.sleep(1850);
                        if (this.copiedModelUntil === until) cx.notify();
                      });
                    })
                    .child(copied ? "Copied" : "Copy ID")
                )
                .child(
                  m.unloadable
                    ? h_flex()
                        .id(`llmon-detail-unload-${m.key}`)
                        .h(26)
                        .px(10)
                        .flex_none()
                        .items_center()
                        .justify_center()
                        .rounded(6)
                        .bg(confirmingStop ? (t.ansi1 ?? t.blocked) : t.hover)
                        .hover((s) =>
                          s
                            .bg(t.ansi1 ?? t.blocked ?? t.selected)
                            .text_color(t.solid_foreground ?? t.foreground)
                        )
                        .cursor_pointer()
                        .text_size(11)
                        .font_medium()
                        .text_color(confirmingStop ? (t.solid_foreground ?? t.foreground) : t.foreground)
                        .tooltip(confirmingStop ? "Click again to stop server process" : m.unloadHint)
                        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                        .on_click((_e, cx) => this.onUnloadOne(cx, m))
                        .child(actionLabel)
                    : m.memoryRelease
                      ? h_flex()
                          .id(`llmon-detail-release-${m.key}`)
                          .h(26)
                          .px(10)
                          .flex_none()
                          .items_center()
                          .justify_center()
                          .rounded(6)
                          .bg(t.hover)
                          .hover((s) => s.bg(t.selected))
                          .cursor_pointer()
                          .text_size(11)
                          .font_medium()
                          .text_color(t.foreground)
                          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                          .on_click((_e, cx) => this.onReleaseMemory(cx, m))
                          .tooltip("Release weights from memory — the server restores them on the next request")
                          .child(releasing ? "Releasing…" : "Release")
                    : div()
                        .px(8)
                        .text_size(11)
                        .text_color(t.dim)
                        .tooltip(m.unloadHint)
                        .child("Read-only")
                )
            );
        })
      : [
          v_flex()
            .p(16)
            .gap(6)
            .items_center()
            .rounded(8)
            .bg(t.surface ?? t.hover)
            .child(
              div()
                .text_size(12)
                .font_medium()
                .text_color(t.muted)
                .child(
                  this.poll.onlineCount > 0
                    ? "Servers are online, with no models currently loaded in memory"
                    : "No enabled local LLM servers responded"
                )
            )
            .child(
              div()
                .text_size(11)
                .text_color(t.dim)
                .child("Switch to Endpoints to adjust ports, URLs, tokens, or add custom servers.")
            ),
        ];

    return [statusStrip, toolbar, ...cards, ...this.renderAvailableModels(t)];
  }

  renderAvailableModels(t) {
    const models = [...(this.available.models ?? [])].sort(
      (a, b) => Number(a.loaded) - Number(b.loaded) || String(a.displayName).localeCompare(String(b.displayName))
    );
    const unloadedCount = models.filter((m) => !m.loaded && m.loadable).length;
    const header = h_flex()
      .items_center()
      .justify_between()
      .pt(4)
      .child(
        div()
          .text_size(11.5)
          .font_medium()
          .text_color(t.dim)
          .child(
            this.availableBusy && !this.available.sampledAt
              ? "Available Models — checking…"
              : `Available Models (${models.length})${unloadedCount ? ` · ${unloadedCount} loadable` : ""}`
          )
      )
      .child(
        this.actionButton(
          t,
          "llmon-available-refresh",
          this.availableBusy ? "·" : "↻",
          "Refresh available models",
          (_e, cx) => this.refreshAvailable(cx, true)
        )
      );

    if (!models.length) {
      const errors = (this.available.statuses ?? []).filter((s) => !s.online).map((s) => `${s.name}: ${s.error}`);
      return [
        header,
        v_flex()
          .p(16)
          .gap(6)
          .items_center()
          .rounded(8)
          .bg(t.surface ?? t.hover)
          .child(
            div()
              .text_size(12)
              .font_medium()
              .text_color(t.muted)
              .child(
                this.availableBusy && !this.available.sampledAt
                  ? "Checking model catalogs…"
                  : "No available models found"
              )
          )
          .when(errors.length > 0, (el) =>
            el.child(
              div()
                .text_size(11)
                .text_color(t.dim)
                .truncate()
                .child(errors.join("  ·  "))
            )
          )
          .when(!errors.length && this.available.sampledAt, (el) =>
            el.child(
              div()
                .text_size(11)
                .text_color(t.dim)
                .child("Endpoints did not report a model catalog.")
            )
          ),
      ];
    }

    const rows = models.map((avail) => {
      const loading = this.availableLoadingKeys.has(avail.key);
      const loadedOnEndpoint = this.poll.models.filter((m) => m.endpointId === avail.endpointId);
      const switching = loadedOnEndpoint.length > 0;
      const confirmingSwitch =
        switching && !avail.loaded && Date.now() < (this.confirmSwitchUntil.get(avail.key) ?? 0);
      const metaParts = [];
      if (avail.sizeBytes) metaParts.push(formatBytes(avail.sizeBytes));
      if (avail.quant) metaParts.push(avail.quant);
      if (avail.params) metaParts.push(avail.params);
      const ctxText = formatContext(avail.contextLength);
      if (ctxText) metaParts.push(ctxText);
      if (avail.modelType) metaParts.push(avail.modelType);
      const statusLabel = avail.loaded ? (avail.status === "listed" ? "Listed" : "Loaded") : "Unloaded";
      const statusColor = avail.loaded ? (t.ansi2 ?? t.accent) : t.dim;

      const right = avail.loaded
        ? div()
            .px(8)
            .text_size(11)
            .font_medium()
            .text_color(statusColor)
            .tooltip(avail.loadHint || "Already loaded")
            .child(statusLabel)
        : avail.loadable
          ? this.actionButton(
              t,
              `llmon-load-${avail.key}`,
              loading ? "Loading…" : confirmingSwitch ? "Confirm Switch" : switching ? "Switch" : "Load",
              loading
                ? "Loading…"
                : confirmingSwitch
                  ? "Click again to unload current model(s) on this endpoint and load this one"
                  : switching
                    ? `Unload current model(s) on ${avail.endpointName} and load ${avail.displayName}`
                    : `Load ${avail.displayName}`,
              (_e, cx) => this.onLoadAvailable(cx, avail),
              confirmingSwitch
                ? {
                    h: 26,
                    px: 10,
                    bg: t.ansi1 ?? t.blocked,
                    color: t.solid_foreground ?? t.foreground,
                    hoverBg: t.ansi1 ?? t.blocked,
                    hoverColor: t.solid_foreground ?? t.foreground,
                  }
                : { h: 26, px: 10, color: t.foreground }
            )
          : div()
              .px(8)
              .text_size(11)
              .text_color(t.dim)
              .tooltip(avail.loadHint || "Not loadable from this endpoint")
              .child("Read-only");

      return h_flex()
        .id(`llmon-avail-${avail.key}`)
        .p(10)
        .gap(10)
        .items_center()
        .justify_between()
        .rounded(8)
        .bg(t.surface ?? t.hover)
        .opacity(avail.loaded ? 0.75 : 1)
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .gap(4)
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .child(
                  h_flex()
                    .px(5)
                    .h(17)
                    .flex_none()
                    .items_center()
                    .rounded(4)
                    .bg(t.hover)
                    .text_size(10)
                    .font_semibold()
                    .text_color(badgeColor(t, avail.kind))
                    .child(avail.badge)
                )
                .child(
                  div()
                    .text_size(12.5)
                    .font_semibold()
                    .text_color(t.foreground)
                    .truncate()
                    .child(avail.displayName)
                )
                .child(
                  div()
                    .px(5)
                    .py(1)
                    .flex_none()
                    .rounded(4)
                    .bg(t.hover)
                    .text_size(10)
                    .font_medium()
                    .text_color(statusColor)
                    .child(statusLabel)
                )
            )
            .child(
              div()
                .text_size(10.5)
                .text_color(t.dim)
                .truncate()
                .child(avail.endpointName)
            )
            .child(
              div()
                .text_size(11)
                .text_color(t.muted)
                .truncate()
                .child(metaParts.length ? metaParts.join("  ·  ") : avail.modelId)
            )
        )
        .child(right);
    });

    return [header, ...rows];
  }

  renderEndpointForm(t) {
    const isNew = this.editingEndpointId === "__new__";
    return v_flex()
      .id("llmon-ep-form")
      .p(12)
      .gap(8)
      .rounded(8)
      .bg(t.surface ?? t.hover)
      .border_1()
      .border_color(t.border)
      .child(
        div()
          .text_size(12)
          .font_semibold()
          .text_color(t.foreground)
          .child(isNew ? "Add Endpoint" : "Edit Endpoint")
      )
      .child(
        h_flex()
          .gap(4)
          .flex_wrap()
          .children(
            PROVIDER_KINDS.map((kind) => {
              const active = this.formKind === kind;
              const meta = PROVIDER_META[kind];
              return h_flex()
                .id(`llmon-kind-${kind}`)
                .h(24)
                .px(8)
                .items_center()
                .rounded(5)
                .bg(active ? t.selected : t.hover)
                .hover((s) => s.bg(t.selected))
                .cursor_pointer()
                .text_size(11)
                .font_medium()
                .text_color(active ? t.foreground : t.muted)
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => this.selectFormKind(cx, kind))
                .child(meta.label);
            })
          )
      )
      .child(
        v_flex()
          .gap(3)
          .child(div().text_size(10.5).text_color(t.dim).child("Name"))
          .child(
            div()
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .child(
                Input.new(this.nameInput)
                  .h(28)
                  .px(8)
                  .rounded(6)
                  .border_1()
                  .border_color(this.focusedInput === "name" ? t.accent : t.input)
                  .bg(t.background)
                  .text_size(11.5)
              )
          )
      )
      .child(
        v_flex()
          .gap(3)
          .child(div().text_size(10.5).text_color(t.dim).child("Base URL"))
          .child(
            div()
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .child(
                Input.new(this.urlInput)
                  .h(28)
                  .px(8)
                  .rounded(6)
                  .border_1()
                  .border_color(this.focusedInput === "url" ? t.accent : t.input)
                  .bg(t.background)
                  .text_size(11.5)
              )
          )
      )
      .child(
        v_flex()
          .gap(3)
          .child(div().text_size(10.5).text_color(t.dim).child("Bearer Token (optional)"))
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(
                div()
                  .flex_1()
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .child(
                    Input.new(this.tokenInput)
                      .h(28)
                      .px(8)
                      .rounded(6)
                      .border_1()
                      .border_color(this.focusedInput === "token" ? t.accent : t.input)
                      .bg(t.background)
                      .text_size(11.5)
                  )
              )
              .child(
                h_flex()
                  .id("llmon-toggle-token")
                  .h(28)
                  .px(8)
                  .items_center()
                  .rounded(6)
                  .bg(t.hover)
                  .hover((s) => s.bg(t.selected))
                  .cursor_pointer()
                  .text_size(11)
                  .text_color(t.muted)
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .on_click((_e, cx) => {
                    this.showToken = !this.showToken;
                    this.tokenInput?.set_masked(!this.showToken);
                    cx.notify();
                  })
                  .child(this.showToken ? "Hide" : "Show")
              )
          )
      )
      .when(this.formKind === "openai", (el) =>
        el.child(
          h_flex()
            .id("llmon-toggle-api-unload")
            .h(24)
            .px(8)
            .self_start()
            .items_center()
            .rounded(5)
            .bg(this.formAllowApiUnload ? t.selected : t.hover)
            .hover((s) => s.bg(t.selected))
            .cursor_pointer()
            .text_size(11)
            .text_color(this.formAllowApiUnload ? t.foreground : t.muted)
            .tooltip("Enable if this server supports POST /models/unload (e.g. mlx-serve, llama router)")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              this.formAllowApiUnload = !this.formAllowApiUnload;
              cx.notify();
            })
            .child(`Allow POST /models/unload: ${this.formAllowApiUnload ? "On" : "Off"}`)
        )
      )
      .when(Boolean(this.formError), (el) =>
        el.child(div().text_size(11).text_color(t.ansi1 ?? t.blocked).child(this.formError))
      )
      .child(
        h_flex()
          .gap(6)
          .justify_end()
          .pt(2)
          .child(
            h_flex()
              .id("llmon-form-cancel")
              .h(26)
              .px(10)
              .items_center()
              .rounded(6)
              .bg(t.hover)
              .hover((s) => s.bg(t.selected))
              .cursor_pointer()
              .text_size(11.5)
              .text_color(t.muted)
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => this.cancelEndpointForm(cx))
              .child("Cancel")
          )
          .child(
            h_flex()
              .id("llmon-form-save")
              .h(26)
              .px(12)
              .items_center()
              .rounded(6)
              .bg(t.solid ?? t.accent)
              .hover((s) => s.opacity(0.9))
              .cursor_pointer()
              .text_size(11.5)
              .font_medium()
              .text_color(t.solid_foreground ?? t.foreground)
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => this.saveEndpointForm(cx))
              .child("Save")
          )
      );
  }

  renderDetailEndpointsTab(t) {
    const statusById = new Map(this.poll.statuses.map((s) => [s.endpointId, s]));
    const confirmingReset = Date.now() < this.confirmResetUntil;

    const topRow = h_flex()
      .items_center()
      .justify_between()
      .child(
        div()
          .text_size(11.5)
          .text_color(t.dim)
          .child("Configure local or custom LLM server endpoints")
      )
      .child(
        h_flex()
          .gap(6)
          .child(
            h_flex()
              .id("llmon-reset-defaults")
              .h(24)
              .px(8)
              .items_center()
              .rounded(6)
              .bg(confirmingReset ? (t.ansi1 ?? t.blocked) : t.hover)
              .hover((s) => s.bg(confirmingReset ? (t.ansi1 ?? t.blocked) : t.selected))
              .cursor_pointer()
              .text_size(11)
              .text_color(confirmingReset ? (t.solid_foreground ?? t.foreground) : t.muted)
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => this.resetDefaultEndpoints(cx))
              .child(confirmingReset ? "Confirm Reset" : "Reset Defaults")
          )
          .child(
            h_flex()
              .id("llmon-add-endpoint")
              .h(24)
              .px(10)
              .items_center()
              .rounded(6)
              .bg(t.solid ?? t.accent)
              .hover((s) => s.opacity(0.9))
              .cursor_pointer()
              .text_size(11)
              .font_medium()
              .text_color(t.solid_foreground ?? t.foreground)
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => this.startNewEndpoint(cx))
              .child("+ Add Endpoint")
          )
      );

    const items = [topRow];
    if (this.editingEndpointId !== null) {
      items.push(this.renderEndpointForm(t));
    }

    for (const ep of this.config.endpoints) {
      const st = statusById.get(ep.id);
      const testRes = this.testResultById[ep.id];
      const testing = this.testingEndpointId === ep.id;
      const meta = PROVIDER_META[ep.kind] ?? PROVIDER_META.openai;

      items.push(
        h_flex()
          .id(`llmon-ep-${ep.id}`)
          .p(10)
          .gap(10)
          .items_center()
          .justify_between()
          .rounded(8)
          .bg(t.surface ?? t.hover)
          .when(!ep.enabled, (el) => el.opacity(0.65))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(3)
              .child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .child(
                    div()
                      .w(6)
                      .h(6)
                      .rounded(3)
                      .bg(
                        !ep.enabled
                          ? t.dim
                          : st?.online
                            ? (t.ansi2 ?? t.accent)
                            : (t.ansi1 ?? t.dim)
                      )
                  )
                  .child(
                    h_flex()
                      .px(4)
                      .h(16)
                      .items_center()
                      .rounded(4)
                      .bg(t.hover)
                      .text_size(9.5)
                      .font_semibold()
                      .text_color(badgeColor(t, ep.kind))
                      .child(ep.badge || meta.badge)
                  )
                  .child(
                    div()
                      .text_size(12)
                      .font_semibold()
                      .text_color(t.foreground)
                      .truncate()
                      .child(ep.name)
                  )
                  .when(Boolean(ep.token), (el) =>
                    el.child(
                      div()
                        .px(5)
                        .py(1)
                        .rounded(4)
                        .bg(t.hover)
                        .text_size(9.5)
                        .text_color(t.muted)
                        .child("Token")
                    )
                  )
                  .when(ep.kind === "openai" && Boolean(ep.allowApiUnload), (el) =>
                    el.child(
                      div()
                        .px(5)
                        .py(1)
                        .rounded(4)
                        .bg(t.hover)
                        .text_size(9.5)
                        .text_color(t.muted)
                        .child("API Unload")
                    )
                  )
              )
              .child(
                div()
                  .text_size(11)
                  .text_color(t.muted)
                  .truncate()
                  .child(ep.url)
              )
              .when(Boolean(testRes || st), (el) => {
                const msg = testRes
                  ? testRes.text
                  : !ep.enabled
                    ? "Disabled"
                    : st?.online
                      ? `Online (${st.latencyMs}ms) · ${st.models.length} loaded`
                      : `Offline (${st?.error || "unreachable"})`;
                const color = testRes
                  ? testRes.ok
                    ? (t.ansi2 ?? t.accent)
                    : (t.ansi1 ?? t.blocked)
                  : st?.online
                    ? (t.ansi2 ?? t.accent)
                    : t.dim;
                return el.child(div().text_size(10.5).text_color(color).truncate().child(msg));
              })
          )
          .child(
            h_flex()
              .gap(4)
              .flex_none()
              .items_center()
              .child(
                this.actionButton(
                  t,
                  `llmon-ep-toggle-${ep.id}`,
                  ep.enabled ? "On" : "Off",
                  ep.enabled ? "Disable endpoint" : "Enable endpoint",
                  (_e, cx) => this.toggleEndpointEnabled(cx, ep),
                  {
                    h: 24,
                    px: 8,
                    bg: ep.enabled ? t.selected : t.hover,
                    color: ep.enabled ? t.foreground : t.dim,
                  }
                )
              )
              .child(
                this.actionButton(
                  t,
                  `llmon-ep-test-${ep.id}`,
                  testing ? "…" : "Test",
                  "Test connection",
                  (_e, cx) => this.testSingleEndpoint(cx, ep),
                  { h: 24, px: 8, bg: t.hover, color: t.muted }
                )
              )
              .child(
                this.actionButton(
                  t,
                  `llmon-ep-edit-${ep.id}`,
                  "Edit",
                  "Edit endpoint",
                  (_e, cx) => this.startEditEndpoint(cx, ep),
                  { h: 24, px: 8, bg: t.hover, color: t.muted }
                )
              )
              .when(!ep.builtin, (el) =>
                el.child(
                  this.actionButton(
                    t,
                    `llmon-ep-del-${ep.id}`,
                    "×",
                    "Delete custom endpoint",
                    (_e, cx) => this.deleteCustomEndpoint(cx, ep),
                    { h: 24, px: 7, bg: t.hover, color: t.dim, hoverColor: t.ansi1 ?? t.blocked }
                  )
                )
              )
          )
      );
    }

    return items;
  }

  renderDetailLogsTab(t) {
    const sources = this.logSources ?? [];
    const selected = sources.find((s) => s.key === this.logSelectedKey) ?? null;
    const monoFont = window()?.platform === "macos" ? "Menlo" : null;

    if (!sources.length) {
      return v_flex()
        .id("llmon-log-tab")
        .flex_1()
        .min_h(0)
        .gap(8)
        .child(
          v_flex()
            .p(16)
            .gap(6)
            .rounded(8)
            .bg(t.surface ?? t.hover)
            .child(
              div()
                .text_size(12)
                .font_medium()
                .text_color(t.muted)
                .child("No server log files found")
            )
            .child(
              v_flex()
                .gap(3)
                .pt(2)
                .children([
                  "Live tails come from log files the servers write themselves:",
                  "LM Studio → ~/.lmstudio/server-logs  ·  Bionic → ~/.lmstudio/apps/bionic/server-logs",
                  "Ollama → ~/.ollama/logs/server.log",
                  "llama.cpp / MLX / vLLM print to stdout, so there is no file to tail.",
                ].map((line) =>
                  div().text_size(11).text_color(t.dim).child(line)
                ))
            )
        )
        .child(
          h_flex()
            .gap(6)
            .items_center()
            .child(
              this.actionButton(
                t,
                "llmon-log-rescan-empty",
                "↻ Rescan",
                "Look for server log files again",
                (_e, cx) => this.pullLogs(cx, { forceScan: true }),
                { h: 24, px: 10 }
              )
            )
        );
    }

    const chips = h_flex()
      .gap(6)
      .flex_wrap()
      .items_center()
      .flex_none()
      .children(
        sources.map((s) => {
          const active = s.key === this.logSelectedKey;
          return h_flex()
            .id(`llmon-log-chip-${s.key}`)
            .h(24)
            .px(8)
            .gap(5)
            .items_center()
            .rounded(6)
            .bg(active ? t.selected : t.hover)
            .hover((st) => st.bg(t.selected))
            .cursor_pointer()
            .tooltip(s.path)
            .text_size(11)
            .font_medium()
            .text_color(active ? t.foreground : t.muted)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => this.selectLogSource(cx, s.key))
            .child(
              div()
                .w(6)
                .h(6)
                .rounded(3)
                .bg(active ? (t.ansi2 ?? t.accent) : t.dim)
            )
            .child(s.label);
        })
      );

    const paneHeader = h_flex()
      .gap(6)
      .items_center()
      .justify_between()
      .px(10)
      .py(6)
      .flex_none()
      .border_b(1)
      .border_color(t.border)
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(10.5)
          .text_color(t.dim)
          .tooltip(selected?.path ?? "")
          .child(selected ? selected.path : "No log file")
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .flex_none()
          .when(this.logLines.length > 0, (el) =>
            el.child(
              div()
                .text_size(10.5)
                .text_color(t.dim)
                .child(`${this.logLines.length} lines · live`)
            )
          )
          .child(
            this.actionButton(
              t,
              "llmon-log-rescan",
              "↻",
              "Rescan log sources & refresh now",
              (_e, cx) => this.pullLogs(cx, { forceScan: true })
            )
          )
      );

    let paneBody;
    if (this.logError) {
      paneBody = v_flex()
        .flex_1()
        .min_h(0)
        .px(10)
        .py(8)
        .child(
          div().text_size(11).text_color(t.ansi1 ?? t.blocked).truncate().child(this.logError)
        );
    } else if (!this.logLines.length) {
      paneBody = v_flex()
        .flex_1()
        .min_h(0)
        .px(10)
        .py(8)
        .items_center()
        .justify_center()
        .child(div().text_size(11).text_color(t.dim).child("Log file is empty"));
    } else {
      paneBody = v_flex()
        .id("llmon-log-body")
        .flex_1()
        .min_h(0)
        .px(10)
        .py(8)
        .overflow_y_scrollbar()
        .when(Boolean(this.logScroll), (el) => el.track_scroll(this.logScroll))
        .children(
          this.logLines.map((line) =>
            div()
              .text_size(10.5)
              .line_height(1.4)
              .when(Boolean(monoFont), (el) => el.font_family(monoFont))
              .text_color(t.muted ?? t.dim)
              .child(line)
          )
        );
    }

    return v_flex()
      .id("llmon-log-tab")
      .flex_1()
      .min_h(0)
      .gap(8)
      .child(chips)
      .child(
        v_flex()
          .id("llmon-log-pane")
          .flex_1()
          .min_h(0)
          .rounded(8)
          .border_1()
          .border_color(t.border)
          .bg(t.surface ?? t.hover)
          .overflow_hidden()
          .child(paneHeader)
          .child(paneBody)
      );
  }

  renderDetail(t, overlayId) {
    const topBar = h_flex()
      .h(36)
      .flex_none()
      .px(12)
      .items_center()
      .justify_between()
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child("LLMon"))
          .child(div().text_size(11).text_color(t.dim).child(this.summaryBadgeText()))
      )
      .child(
        h_flex()
          .gap(4)
          .items_center()
          .child(
            this.actionButton(
              t,
              "llmon-detail-refresh",
              this.busy ? "·" : "↻",
              "Refresh now",
              (_e, cx) => this.refreshNow(cx)
            )
          )
          .child(
            this.actionButton(
              t,
              "llmon-detail-interval",
              this.intervalLabel(),
              "Cycle polling interval / pause",
              (_e, cx) => this.cycleInterval(cx)
            )
          )
          .when(Boolean(overlayId), (el) =>
            el.child(
              this.actionButton(t, "llmon-detail-close", "×", "Close", () => closeOverlay(overlayId))
            )
          )
      );

    const tabs = h_flex()
      .px(12)
      .pt(8)
      .pb(4)
      .gap(6)
      .flex_none()
      .child(
        h_flex()
          .id("llmon-tab-models")
          .h(26)
          .px(10)
          .items_center()
          .rounded(6)
          .bg(this.activeTab === "models" ? t.selected : t.hover)
          .hover((s) => s.bg(t.selected))
          .cursor_pointer()
          .text_size(11.5)
          .font_medium()
          .text_color(this.activeTab === "models" ? t.foreground : t.dim)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            this.activeTab = "models";
            cx.notify();
            this.refreshAvailable(cx);
          })
          .child(`Models (${this.poll.models.length})`)
      )
      .child(
        h_flex()
          .id("llmon-tab-endpoints")
          .h(26)
          .px(10)
          .items_center()
          .rounded(6)
          .bg(this.activeTab === "endpoints" ? t.selected : t.hover)
          .hover((s) => s.bg(t.selected))
          .cursor_pointer()
          .text_size(11.5)
          .font_medium()
          .text_color(this.activeTab === "endpoints" ? t.foreground : t.dim)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            this.activeTab = "endpoints";
            cx.notify();
          })
          .child(`Endpoints (${this.poll.onlineCount}/${this.poll.enabledCount})`)
      )
      .child(
        h_flex()
          .id("llmon-tab-logs")
          .h(26)
          .px(10)
          .items_center()
          .rounded(6)
          .bg(this.activeTab === "logs" ? t.selected : t.hover)
          .hover((s) => s.bg(t.selected))
          .cursor_pointer()
          .text_size(11.5)
          .font_medium()
          .text_color(this.activeTab === "logs" ? t.foreground : t.dim)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            this.activeTab = "logs";
            cx.notify();
            this.pullLogs(cx, { forceScan: true });
          })
          .child("Logs")
      );

    const body = [];
    if (this.feedback && Date.now() < this.feedbackUntil) {
      const fbColor =
        this.feedback.level === "error"
          ? (t.ansi1 ?? t.blocked)
          : this.feedback.level === "warning"
            ? (t.ansi3 ?? t.done)
            : (t.ansi2 ?? t.accent);
      body.push(
        div()
          .px(10)
          .py(6)
          .rounded(6)
          .bg(t.surface ?? t.hover)
          .text_size(11.5)
          .text_color(fbColor)
          .child(this.feedback.text)
      );
    }

    if (this.activeTab === "logs") {
      // The log pane owns its scrolling (live tail + follow-bottom), so this
      // branch drops the outer scrollbar and lets the pane fill the window.
      body.push(this.renderDetailLogsTab(t));
    } else if (this.activeTab === "endpoints") {
      body.push(...this.renderDetailEndpointsTab(t));
    } else {
      body.push(...this.renderDetailModelsTab(t));
    }

    return v_flex()
      .id("llmon-detail-root")
      .size_full()
      .bg(t.popover ?? t.chrome ?? t.surface)
      .when(Boolean(this.handle), (el) => el.track_focus(this.handle))
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (this.editingEndpointId !== null) {
            this.cancelEndpointForm(cx);
            this.handle?.focus();
          } else if (overlayId) {
            closeOverlay(overlayId);
          }
          cx.stop_propagation();
        }
      })
      .on_size_change((size, cx) => {
        const zoom = settings().zoom || 1;
        const w = Math.round(size.width / zoom);
        if (w > 0 && Math.abs(w - this.detailWidth) >= 2) {
          this.detailWidth = w;
          cx.notify();
        }
      })
      .child(topBar)
      .child(tabs)
      .child(
        this.activeTab === "logs"
          ? v_flex()
              .id("llmon-detail-body")
              .flex_1()
              .min_h(0)
              .px(12)
              .pb(12)
              .gap(8)
              .children(body)
          : v_flex()
              .id("llmon-detail-body")
              .flex_1()
              .min_h(0)
              .p(12)
              .gap(8)
              .overflow_y_scrollbar()
              .mode("hover")
              .children(body)
      );
  }

  render() {
    const t = theme();
    const p = props();
    const win = window();
    if (this.sleeping && (!win || win.visible) && (this.isDetail() || !this.isHiddenInLayout())) {
      this.sleeping = false;
      this.lastFetchAt = 0;
    }

    if (p?.detail || p?.overlay) {
      return this.renderDetail(t, p?.overlay ?? null);
    }

    const sidebarNode = findNode(layout(), SIDEBAR_ID);
    const layoutWidth = sidebarNode?.size?.px;
    const width =
      this.measuredWidth ?? (typeof layoutWidth === "number" ? layoutWidth : DEFAULT_SIDEBAR_WIDTH);
    if (width < EXPANDED_THRESHOLD) {
      return this.renderRail(t);
    }
    return this.renderSidebar(t, width);
  }
}
