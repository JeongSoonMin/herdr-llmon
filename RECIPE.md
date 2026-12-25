# LLMon

A sidebar panel that shows which local LLM models are loaded right now across Ollama, LM Studio, llama.cpp, MLX, vLLM and other OpenAI-compatible servers — and lets you free their memory without leaving Herdr. A floating window adds endpoint setup, per-model detail and live server logs.

![LLMon](preview.png)

## What you see

- **Sidebar panel (`120px` tall, `min: 68`, `max: 360`):**
  - **Header (`30px`):** `LLMon` title + live summary badge (`2 · 14.2G`, `idle`, `offline`, or `paused`), with a shortcut tooltip when `layout.toggle:llmon` is bound, plus `Clear` (when 2+ unloadable models are loaded), `↻` refresh, polling interval (`3s` / `10s` / `⏸`), and pop-out (`↗`) buttons.
  - **Model rows:** Provider badge (`OL`, `LM`, `LMB`, `LC`, `MLX`, `vLLM`, `OA`), truncated model display name with full metadata tooltip, VRAM/memory size (warning/alert colors at `>= 14G` / `>= 24G`), `×` unload button (2-click `×` → `Stop?` confirmation when stopping a local server process), and an `R` memory-release button for Splash models (frees the resident weights while idle; they restore on the next request).
  - **Empty / offline states:** Shows `No models loaded` with online server names when servers are running idle, or `No local LLM server running` with a `Configure endpoints ↗` button when none are reachable.
- **Collapsed rail (`< 160px` wide):** Centered `LLM`, loaded model count, and total VRAM / `idle` / `off`; clicking opens the detail window.
- **Floating detail & settings window (`540×600px`, `Esc` closes form or window):**
  - **Models tab:** Live endpoint status strip, `Unload All` control, and detailed cards per loaded model (VRAM, size, GPU%, quantization, parameter size, context length, TTL or `pinned (∞)`, PID, `Copy ID`, and `Unload` / `Stop Server` → `Confirm Stop`).
  - **Endpoints tab:** Built-in and custom endpoints with `On`/`Off` toggle, `Test`, `Edit`, `Delete` (for custom endpoints), `Reset Defaults`, and an inline Add/Edit form supporting Provider Kind, Name, Base URL, masked Bearer Token, and `Allow POST /models/unload` for OpenAI-compatible servers.
  - **Logs tab:** Live tail of on-disk server logs — LM Studio (`~/.lmstudio/server-logs`), LM Studio Bionic (`~/.lmstudio/apps/bionic/server-logs`), Ollama (`~/.ollama/logs/server.log`), Splash (`~/.cache/splash/splash-m1.log`, the launchd stdout/stderr redirect) — newest file per app, source chips, follow-bottom auto-scroll (yields when you scroll up), `↻` rescan. Refreshes every ~1.5s while the tab is open and the window is visible; llama.cpp / MLX / vLLM have no log file (stdout only) and are called out in the empty state.

## How it behaves

- **Polling, persistence & auto-pause:** Polls enabled endpoints every `3s` (or `10s`) with a `2.5s` timeout using `Promise.race` + `cx.sleep`. Broadcasts polling preferences through a shared-store key from any instance — the details window and sidebar adopt each other's changes within one 1 Hz tick — with `localStorage` (`llmon.intervalMs`, `llmon.paused`) as backup; endpoint config lives in `~/.config/herdr-app/data/llmon/config.json`. Automatically pauses when paused (`⏸`), when `window().visible === false`, or when `llmon` / `sidebar` is hidden in the active layout, resuming immediately when visible again.
- **Single poller (pollsync.js):** While a details overlay lives it owns polling — it heartbeats `llmon.detail.beat` into the shared store every 8 s (`BEAT_REFRESH_MS`) and other instances yield while the beat is fresher than 15 s (`BEAT_STALE_MS`); `close()` zeroes the beat so a takeover is immediate, and a crashed detail window hands ownership back via the stale threshold. The heartbeat is only stamped while the detail instance can actually poll (not paused, window visible) — a hidden or paused detail that kept stamping would freeze every instance out of polling. User-initiated refreshes bypass the rule.
- **Splash memory release:** Splash resident models carry an `R` / `Release` action (`POST /v1/memory/release`, `releaseSplashMemory` in providers.js) — non-destructive: the server frees the weights while idle and restores them on the next request.
- **Cross-window sync:** Saving endpoint settings or unloading a model bumps `shared("llmon.revision")` so both the sidebar and floating window refresh immediately.
- **Safe process fallback:** For local single-model OpenAI/llama.cpp servers that lack an HTTP `/models/unload` endpoint, `detectLocalServerProcess` inspects listening PIDs on localhost via `lsof` + `ps` and only allows `SIGTERM` on verified LLM server binaries (`llama-server`, `mlx_lm`, `mlx-serve`, `omlx`, `vllm`, `sglang`, `tabbyapi`, `koboldcpp`, etc.).
- **Toggling:** Pressing `Cmd+Shift+O` (from `keys.json`) or running `Toggle LLMon sidebar` in the command palette toggles the `llmon` block via `layout.toggle:llmon`.

## Built from

- `mods/llmon/mod.json` (`place: "none"`, `"overlay": { "kind": "window", "key": "llmon-detail", "width": 540, "height": 600 }` — the `window` kind makes overlays opened via `mod.open` (palette) draggable and position-remembering like the pop-out button's window; palette actions `layout.toggle` for `id: "llmon"` and `mod.open` for `name: "llmon"`).
- `mods/llmon/config.js` (endpoint presets, URL/config validation, persistence in `data/llmon/config.json`).
- `mods/llmon/providers.js` (HTTP polling & unload adapters for Ollama, LM Studio, llama.cpp, and OpenAI-compatible servers, plus localhost LLM process detection).
- `mods/llmon/logs.js` (log-source discovery for the Logs tab — newest `.log` per LM Studio / Bionic server-log dir via `find` + `ls -t --`, the Ollama `server.log` probe, and the Splash `~/.cache/splash/splash-m1.log` probe gated on enabled OpenAI-kind endpoints — and `tail -n` fetching, all through injectable deps for unit tests).
- `mods/llmon/main.js` exporting `class LLMon extends View` using `gpui-kit`, `gpui-base` (`h_flex`, `v_flex`, `InputState`, `Input`, `ScrollHandle`), and `herdr` (`appHome`, `checking`, `closeOverlay`, `keys`, `layout`, `openOverlay`, `props`, `readTextFile`, `setShared`, `settings`, `shared`, `theme`, `window`, `writeTextFile` — `exec` comes in through providers.js/logs.js), plus `mods/llmon/keybind.js` (pure planning logic for the one-time shortcut self-registration) and `mods/llmon/pollsync.js` (the single-poller heartbeat rules).
- Layout placement: insert `{ "id": "llmon", "type": "block", "content": { "mod": "llmon" }, "size": { "px": 120 }, "min": 68, "max": 360 }` into `sidebar-lists.children` right after `agents` in the user's active personal layout (only cloning if on a shipped read-only layout).
- `keys.json`: `"global": { "cmd-shift-o": "layout.toggle:llmon" }`. The mod also self-registers this binding on first launch when it is missing (see Watch out), so a plain folder copy gets the shortcut without any manual merge.

## Watch out

- **Platform split:** HTTP polling and API unloads work everywhere; the verified local-process stop uses `lsof`/`ps` + `kill -TERM` on macOS/Linux and `netstat`/`tasklist` + `taskkill` on Windows (only verified LLM-server binaries qualify), and the Logs tab's `find`/`ls`/`tail` discovery is explicitly disabled on Windows (`logs.js` returns no sources). The 2.5 s fetch timeout is a race, not an abort — the runtime `fetch` cannot cancel, so unreachable endpoints keep their sockets until the OS timeout.
- Never edit shipped layouts directly; edit the user's active personal layout in place (or clone first if currently on a shipped layout).
- `checking()` is guarded in `init()`, `loadConfig()`, and `saveConfig()` so `herdr-app check` does not perform network requests, write config files, or start timers.
- Note that `cmd-shift-l` is bound by default to `layout.switch` in Herdr, so `llmon` uses `cmd-shift-o`.
- **First-launch shortcut self-registration:** on its first real launch the mod reads `~/.config/herdr-app/keys.json` and — only when `layout.toggle:llmon` is bound nowhere and `cmd-shift-o` is free in every section — adds `"cmd-shift-o": "layout.toggle:llmon"` to `global` with an atomic write (Herdr applies keys live, no restart). It never overwrites or shadows an existing binding: a taken chord or pre-existing action leaves the file untouched. A one-time `localStorage` flag prevents re-registration, so removing the shortcut on purpose sticks. Corrupt/missing/unreadable key files are left alone and retried on the next launch.

## Done when

- `herdr-app check ~/.config/herdr-app/mods/llmon` exits `0`.
- `herdr-app status` reports `"errors": []`.
- `LLMon` renders in the sidebar right under `Agents` and above `Macmon` (or at the bottom of `sidebar-lists`), and `↗` opens the `540×600` Details & Endpoints window cleanly.
- Pressing `Cmd+Shift+O` (or running `herdr-app do layout.toggle '{"id":"llmon"}'`) hides and restores the `LLMon` sidebar block cleanly.
