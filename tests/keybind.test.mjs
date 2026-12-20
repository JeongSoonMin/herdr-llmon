// Tests for llmon's one-time shortcut self-registration:
//   - planKeyRegistration + boundMarker (pure logic in mods/llmon/keybind.js)
//   - ensureKeyBinding (IO wrapper in mods/llmon/main.js, via runtime stubs)
// Run from the repo root: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import fs from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

register("./runtime-hook.mjs", import.meta.url);

const { planKeyRegistration, LLMON_CHORD, LLMON_TOGGLE_ACTION, boundMarker } = await import(
  "../mods/llmon/keybind.js"
);
const { ensureKeyBinding } = await import("../mods/llmon/main.js");

// --- localStorage stub (bare global in the Herdr runtime) -------------------
function makeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    _map: map,
  };
}
globalThis.localStorage = makeStorage();

function clearFlag() {
  globalThis.localStorage._map.delete(boundMarker);
}

async function fixtureDir(initialKeysText) {
  const dir = mkdtempSync(join(tmpdir(), "llmon-keys-"));
  if (initialKeysText !== undefined) {
    await fs.writeFile(join(dir, "keys.json"), initialKeysText);
  }
  return dir;
}

function withHome(dir, fn) {
  process.env.__LLMON_TEST_HOME = dir;
  return fn();
}

// --- pure logic --------------------------------------------------------------

test("plan: empty object registers into a fresh global section", () => {
  const plan = planKeyRegistration({});
  assert.equal(plan.status, "register");
  assert.deepEqual(plan.updatedKeys, { global: { [LLMON_CHORD]: LLMON_TOGGLE_ACTION } });
});

test("plan: preserves existing sections and keys, adds only the new chord", () => {
  const input = {
    global: { "cmd-t": "tab.new", "cmd-w": "tab.close" },
    terminal: { "cmd-c": "terminal.copy" },
    "layout:foo": { "cmd-g": "tabs-graph.graph" },
  };
  const snapshot = JSON.stringify(input);
  const plan = planKeyRegistration(input);
  assert.equal(plan.status, "register");
  assert.equal(JSON.stringify(input), snapshot, "input must not be mutated");
  assert.notEqual(plan.updatedKeys, input, "updatedKeys must be a deep copy");
  assert.equal(plan.updatedKeys.global[LLMON_CHORD], LLMON_TOGGLE_ACTION);
  const { [LLMON_CHORD]: _addedChord, ...restGlobal } = plan.updatedKeys.global;
  assert.deepEqual(restGlobal, input.global);
  assert.deepEqual(plan.updatedKeys.terminal, input.terminal);
  assert.deepEqual(plan.updatedKeys["layout:foo"], input["layout:foo"]);
});

test("plan: action already bound (string form) in any section → already-bound", () => {
  const plan = planKeyRegistration({ "layout:x": { "cmd-g": LLMON_TOGGLE_ACTION } });
  assert.equal(plan.status, "already-bound");
});

test("plan: action already bound (object form) → already-bound", () => {
  const plan = planKeyRegistration({ global: { "cmd-x": { command: LLMON_TOGGLE_ACTION } } });
  assert.equal(plan.status, "already-bound");
});

test("plan: structured {command, args:{id}} binding of the toggle → already-bound", () => {
  // Exact matching must recognise the object form of the same command+argument
  // — the old serialized-JSON substring match missed it and would register a
  // duplicate binding for the same action.
  const plan = planKeyRegistration({ global: { "cmd-x": { command: "layout.toggle", args: { id: "llmon" } } } });
  assert.equal(plan.status, "already-bound");
});

test("plan: unrelated structured action mentioning the target → register (no false positive)", () => {
  // JSON.stringify().includes() would treat an action that merely contains the
  // target string in its arguments as already bound and skip registration.
  const plan = planKeyRegistration({ global: { "cmd-x": { command: "send:text", args: { text: "layout.toggle:llmon" } } } });
  assert.equal(plan.status, "register");
});

test("plan: structured binding of a different command/arg → register", () => {
  const plan = planKeyRegistration({ global: { "cmd-x": { command: "layout.toggle", args: { id: "sidebar" } } } });
  assert.equal(plan.status, "register");
  const plan2 = planKeyRegistration({ global: { "cmd-x": { command: "mod.open", args: { name: "llmon" } } } });
  assert.equal(plan2.status, "register");
});

test("plan: chord taken in global with another action → chord-taken", () => {
  const plan = planKeyRegistration({ global: { [LLMON_CHORD]: "app.palette" } });
  assert.equal(plan.status, "chord-taken");
  assert.equal(plan.where, "global");
});

test("plan: chord taken in a non-global section → chord-taken (no shadowing)", () => {
  const plan = planKeyRegistration({ terminal: { [LLMON_CHORD]: "terminal.copy" } });
  assert.equal(plan.status, "chord-taken");
  assert.equal(plan.where, "terminal");
});

test("plan: non-object input → invalid", () => {
  for (const bad of [null, undefined, 42, "str", []]) {
    assert.equal(planKeyRegistration(bad).status, "invalid");
  }
});

// --- IO wrapper end-to-end ---------------------------------------------------

test("ensure: registers the toggle chord when free, sets flag, is idempotent", async () => {
  const dir = await fixtureDir(
    JSON.stringify({ global: { "cmd-t": "tab.new" }, terminal: { "cmd-c": "terminal.copy" } }, null, 2),
  );
  clearFlag();
  await withHome(dir, () => ensureKeyBinding());
  const written = JSON.parse(await fs.readFile(join(dir, "keys.json"), "utf8"));
  assert.equal(written.global[LLMON_CHORD], LLMON_TOGGLE_ACTION);
  assert.equal(written.global["cmd-t"], "tab.new");
  assert.deepEqual(written.terminal, { "cmd-c": "terminal.copy" });
  assert.equal(globalThis.localStorage.getItem(boundMarker), "1");

  // Second run: flag short-circuits; file untouched even if chord later freed.
  const before = await fs.readFile(join(dir, "keys.json"), "utf8");
  await withHome(dir, () => ensureKeyBinding());
  assert.equal(await fs.readFile(join(dir, "keys.json"), "utf8"), before);
});

test("ensure: leaves file untouched when action already bound; sets flag", async () => {
  const text = JSON.stringify({ "layout:x": { "cmd-g": LLMON_TOGGLE_ACTION } }, null, 2);
  const dir = await fixtureDir(text);
  clearFlag();
  await withHome(dir, () => ensureKeyBinding());
  assert.equal(await fs.readFile(join(dir, "keys.json"), "utf8"), text);
  assert.equal(globalThis.localStorage.getItem(boundMarker), "1");
});

test("ensure: leaves file untouched when chord is taken; sets flag", async () => {
  const text = JSON.stringify({ global: { [LLMON_CHORD]: "app.palette" } }, null, 2);
  const dir = await fixtureDir(text);
  clearFlag();
  await withHome(dir, () => ensureKeyBinding());
  assert.equal(await fs.readFile(join(dir, "keys.json"), "utf8"), text);
  assert.equal(globalThis.localStorage.getItem(boundMarker), "1");
});

test("ensure: corrupt keys.json is left byte-identical and retried next launch", async () => {
  const dir = await fixtureDir("{ not json at all");
  clearFlag();
  await withHome(dir, () => ensureKeyBinding());
  assert.equal(await fs.readFile(join(dir, "keys.json"), "utf8"), "{ not json at all");
  assert.equal(globalThis.localStorage.getItem(boundMarker), null);

  // Repair the file → next launch registers.
  await fs.writeFile(join(dir, "keys.json"), JSON.stringify({ global: {} }, null, 2));
  await withHome(dir, () => ensureKeyBinding());
  const written = JSON.parse(await fs.readFile(join(dir, "keys.json"), "utf8"));
  assert.equal(written.global[LLMON_CHORD], LLMON_TOGGLE_ACTION);
});

test("ensure: missing keys.json is not created; no flag set", async () => {
  const dir = await fixtureDir(undefined); // empty temp dir
  clearFlag();
  await withHome(dir, () => ensureKeyBinding());
  const entries = await fs.readdir(dir);
  assert.deepEqual(entries, [], "must not create keys.json or leave temp files");
  assert.equal(globalThis.localStorage.getItem(boundMarker), null);
});

test.after(() => {
  delete process.env.__LLMON_TEST_HOME;
});