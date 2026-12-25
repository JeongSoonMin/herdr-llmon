# herdr-llmon

Local LLM model monitor & unload sidebar mod for [Herdr](https://herdr.dev).

Displays currently loaded local LLM models (from **Ollama**, **LM Studio**, **LM Studio Bionic**, **llama.cpp**, **MLX / vLLM / OpenAI-compatible** servers, plus any custom endpoints) in the Herdr sidebar right below **Agents**, with one-click individual/batch **Unload** and a floating **Details & Endpoints** window (`↗`).

![LLMon intro card](preview.png)

*The image above is the intro card — headline, feature pills and a live screenshot — and the preview the Herdr gallery shows.*

## Supported Backends

| Backend | Default URL | Detection | Unload Method |
| --- | --- | --- | --- |
| **Ollama** | `http://127.0.0.1:11434` | `GET /api/ps` | `POST /api/generate` (`keep_alive: 0`), `/api/embed` fallback, `ollama stop` fallback |
| **LM Studio** | `http://127.0.0.1:1234` | `GET /api/v1/models` (`loaded_instances`), `/api/v0/models` & `/v1/models` fallback | `POST /api/v1/models/unload` (`instance_id`), `lms unload` fallback |
| **LM Studio Bionic** | `http://127.0.0.1:1235` | `GET /api/v1/models` (`loaded_instances`), `/api/v0/models` & `/v1/models` fallback | `POST /api/v1/models/unload` (`instance_id`), `lms unload` fallback |
| **llama.cpp** | `http://127.0.0.1:8080` | `GET /models` (router status) or `/v1/models` | `POST /models/unload`, or verified local `llama-server` `SIGTERM` |
| **MLX / vLLM / OpenAI** | `http://127.0.0.1:8000` | `GET /v1/models` + local port process check (`lsof`/`ps`) | `POST /models/unload` (optional `API Unload` toggle), or 2-click verified local LLM server `SIGTERM` |

Custom endpoints (different ports, LAN hosts, Bearer tokens) can be added, edited, toggled, and tested directly in the floating **Endpoints** tab (`↗`).

## Platform Support

- **HTTP polling & API unload:** all platforms — anywhere the server is reachable.
- **Verified local process stop:** macOS/Linux uses `lsof` + `ps` and `kill -TERM`; Windows uses `netstat` + `tasklist` to verify the PID's image name and `taskkill /PID … /T /F`. Only verified LLM-server binaries qualify on both platforms (HTTP unload still works everywhere).
- **Logs tab:** macOS/Linux only. Tail discovery needs the `find`/`ls`/`tail` toolchain and is explicitly disabled on Windows (the tab shows the empty state).
- **Timeouts:** endpoint fetches race a 2.5 s task timer, but the runtime `fetch` cannot abort — an unreachable host's request keeps its socket until the OS timeout. With several dead endpoints, transient socket pile-up during polling is expected, not a leak in the mod.

## Quick Install (via Herdr Agent)

Ask your agent inside Herdr:

> Read `~/.config/herdr-app/AGENTS.md`, then install `https://github.com/JeongSoonMin/herdr-llmon` using its `RECIPE.md`.

## Manual Installation

1. Copy `mods/llmon/` into `~/.config/herdr-app/mods/llmon/`.
2. Check which layout is currently active (`herdr-app status`). If you already use a personal layout, edit it directly in Step 3. Only if you are on a shipped read-only layout (`main`, `main-graph`, `terminals`, `win98`), clone it once first:
   ```sh
   herdr-app do layout.clone '{"name":"main-graph","as":"my-layout"}'
   ```
3. In your active personal layout file (`~/.config/herdr-app/layouts/<your-layout>.json`), insert the `llmon` block inside `sidebar-lists.children` right after `agents`:
   ```json
   {
     "id": "llmon",
     "type": "block",
     "content": {
       "mod": "llmon"
     },
     "size": {
       "px": 120
     },
     "min": 68,
     "max": 360
   }
   ```
4. *(Optional)* Merge `keys.json` into `~/.config/herdr-app/keys.json` to bind `Cmd+Shift+O` to toggle the panel:
   ```json
   "cmd-shift-o": "layout.toggle:llmon"
   ```
   The mod registers this shortcut automatically on first launch when `Cmd+Shift+O` is free, and never overwrites an existing binding — so you can skip this step if you prefer to bind the key yourself.
5. Verify:
   ```sh
   herdr-app check ~/.config/herdr-app/mods/llmon
   ```

## Features

- **Sidebar widget under `Agents`:** Shows provider badge (`OL`, `LM`, `LMB`, `LC`, `MLX`, `vLLM`, `OA`), model name, VRAM/memory size (color-emphasized at 14G+ / 24G+), one-click API unload (`×`), 2-click confirmation for local server process stops (`×` → `Stop?`), a `R` memory-release button for Splash resident models (frees weights while idle; the server restores them on the next request), and `Clear` for unloading all when 2+ models are loaded.
- **Collapsed rail mode (`< 160px` wide):** Compact loaded count + total VRAM indicator; clicking opens the detail window.
- **Polling & auto-pause:** Cycles `3s` → `10s` → `⏸` (broadcast through the shared store — a details-window change applies to the sidebar immediately; `localStorage` kept as backup) and automatically pauses when the Herdr window or panel is hidden. The sidebar and the details window share a single poll loop — whichever instance is live owns it via a heartbeat in the shared store (a stale heartbeat hands ownership back automatically), so every endpoint is checked once per cycle instead of once per mounted instance.
- **Floating Details & Endpoints window (`↗`, `Esc` to close):**
  - **Models tab:** Server status strip, loaded model cards (VRAM, GPU%, quantization, parameters, context length, TTL/pinned status/PID), `Copy ID` button, individual or batch unload, a `Release` button for Splash models (`POST /v1/memory/release` — non-destructive; weights auto-restore on the next request), and an **Available Models** catalog: every model a server knows about (Ollama `/api/tags`, LM Studio `/api/v1/models`, llama.cpp router `/models`, OpenAI `/v1/models`) with a `Load` button — or a two-click `Switch` that first unloads whatever is currently loaded on that endpoint. Loading is supported where a backend has a load API (Ollama, LM Studio, llama.cpp router); OpenAI-compatible endpoints and single-model llama.cpp servers are listed read-only. The catalog is fetched on demand in the detail window (15s throttle, refreshable), not on the sidebar poll loop.
  - **Endpoints tab:** Toggle built-in servers on/off, customize ports/URLs/Bearer tokens, enable `POST /models/unload` for compatible OpenAI endpoints, test connectivity, or add custom local/remote endpoints.
  - **Logs tab:** Live tail (~1.5s refresh) of the server log files that exist on disk — LM Studio (`~/.lmstudio/server-logs`), LM Studio Bionic (`~/.lmstudio/apps/bionic/server-logs`), Ollama (`~/.ollama/logs/server.log`), Splash (`~/.cache/splash/splash-m1.log`, the launchd stdout/stderr redirect). Newest file per app (by mtime, so a rotated/ restarted server is picked up automatically), source chips to switch between them, auto-follow scroll that yields when you scroll up to read, and a `↻` rescan button. llama.cpp / MLX / vLLM print to stdout, so they have no log file to tail.
- **Config persistence:** Saved cleanly at `~/.config/herdr-app/data/llmon/config.json` and synchronized live between sidebar and detail windows via `shared("llmon.revision")`.

## License

Licensed under the [MIT License](LICENSE).
