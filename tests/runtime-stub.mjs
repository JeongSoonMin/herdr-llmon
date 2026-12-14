// Minimal stand-in for the runtime-injected modules ("herdr", "gpui-kit",
// "gpui-base") so mods/llmon/{main,config,providers}.js can be imported under
// plain Node. Only what they import at module scope is provided; everything
// else is a no-op that fails loudly if actually called during these tests.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function exec(cmd, args = [], opts = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, opts);
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: String(err.stderr ?? err.message ?? err),
    };
  }
}

let cachedHome = null;
export function appHome() {
  // Tests point __LLMON_TEST_HOME at a fixture dir per case.
  if (process.env.__LLMON_TEST_HOME) return process.env.__LLMON_TEST_HOME;
  if (!cachedHome) cachedHome = mkdtempSync(join(tmpdir(), "llmon-test-"));
  return cachedHome;
}

export function home() {
  return homedir();
}

export async function readTextFile(path) {
  try {
    return await fs.readFile(path, "utf8");
  } catch {
    return null;
  }
}

// Not exercised by ensureKeyBinding tests; present so the imports link.
export function checking() {
  return false;
}

export function window() {
  return { platform: "macos" };
}

export const props = () => ({});
export const settings = () => ({});
export const theme = () => ({});
export const keys = () => [];
export const layout = () => null;
export const shared = () => null;
export function closeOverlay() {}
export function openOverlay() {}
export async function setShared() {}
// Mirrors the runtime contract (gpui-kit.d.ts): write only when the file still
// matches `expected` (null = must not exist yet); reject stale snapshots; replace atomically.
export async function writeTextFile(path, text, expected) {
  let current = null;
  try {
    current = await fs.readFile(path, "utf8");
  } catch {
    current = null;
  }
  if (current !== (expected ?? null)) {
    throw new Error(`stale snapshot: ${path} no longer matches the expected content`);
  }
  const tmp = `${path}.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await fs.writeFile(tmp, text);
  await fs.rename(tmp, path);
  return null;
}

// gpui-kit / gpui-base surface used at module scope.
export class View {}
export function div() { return {}; }
export function h_flex() { return {}; }
export function v_flex() { return {}; }
export class InputState {}
export function Input() { return {}; }

// Scroll position handle for overflow areas (detail window's log pane).
export class ScrollHandle {
  offset() { return { x: 0, y: 0 }; }
  viewport_size() { return { width: 0, height: 0 }; }
  content_size() { return { width: 0, height: 0 }; }
  scroll_to_item() {}
  release() { return true; }
}