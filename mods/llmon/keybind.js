// Pure planning logic for llmon's one-time self-registration of its sidebar
// toggle shortcut. No herdr/fs imports, so this file is unit-testable under
// plain Node. The IO wrapper (ensureKeyBinding) lives in main.js.

export const LLMON_TOGGLE_ACTION = "layout.toggle:llmon";
export const LLMON_CHORD = "cmd-shift-o";

// localStorage flag marking that the one-time registration decision was made
// (registered, already bound, or chord taken). Kept here so main.js never has
// to inline the literal.
export const boundMarker = "llmon.shortcut.bound.v1";

function actionMatches(action, target) {
  if (typeof action === "string") return action === target;
  if (action && typeof action === "object" && !Array.isArray(action)) {
    // Structured form: compare command exactly. A string target may carry an
    // argument suffix ("layout.toggle:llmon"); the matching object binds the
    // same command with that value as args.id. Exact comparison only — never
    // substring matches, so unrelated actions can't shadow this one (and a
    // structured binding of this very action is still recognised).
    const cmd = typeof action.command === "string" ? action.command : "";
    if (!cmd) return false;
    if (cmd === target) return true;
    const sep = target.indexOf(":");
    if (sep > 0 && cmd === target.slice(0, sep)) {
      const argId = action.args?.id;
      return typeof argId === "string" && argId === target.slice(sep + 1);
    }
    return false;
  }
  return false;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

// Decide what to do with a parsed keys.json object. Never mutates the input.
// Returns one of:
//   { status: "already-bound" }              — the action is bound somewhere; nothing to do.
//   { status: "chord-taken", where }         — the chord exists in some section with another
//                                              action; we never overwrite or shadow it.
//   { status: "register", updatedKeys }      — safe to add; updatedKeys is a deep copy with
//                                              global[chord] = action set.
//   { status: "invalid" }                    — input is not a JSON object (corrupt file);
//                                              caller must leave the file untouched.
export function planKeyRegistration(
  keysObj,
  chord = LLMON_CHORD,
  action = LLMON_TOGGLE_ACTION,
) {
  if (!isPlainObject(keysObj)) return { status: "invalid" };

  // 1) Already bound anywhere? (any section, string or object-form action)
  for (const [section, bindings] of Object.entries(keysObj)) {
    if (!isPlainObject(bindings)) continue;
    for (const bound of Object.values(bindings)) {
      if (actionMatches(bound, action)) return { status: "already-bound" };
    }
  }

  // 2) Chord taken anywhere? Key precedence is terminal > layout:<name> > global,
  //    so a binding in another section would shadow or half-shadow the global one.
  //    Treat any existing use of the chord as "taken" and skip registration.
  for (const [section, bindings] of Object.entries(keysObj)) {
    if (!isPlainObject(bindings)) continue;
    if (bindings[chord] !== undefined) return { status: "chord-taken", where: section };
  }

  // 3) Free — build the merged copy without touching the original.
  const updatedKeys = JSON.parse(JSON.stringify(keysObj));
  if (!isPlainObject(updatedKeys.global)) updatedKeys.global = {};
  updatedKeys.global[chord] = action;
  return { status: "register", updatedKeys };
}