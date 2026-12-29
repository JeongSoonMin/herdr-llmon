// Tests for splash resident-model support (mods/llmon/providers.js): splash
// models are recognized via owned_by in /v1/models and get a non-destructive
// memory-release action (POST /v1/memory/release — weights auto-restore on the
// next request) instead of a destructive process stop.
// Run from the repo root: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./runtime-hook.mjs", import.meta.url);

const { pollEndpoint, fetchAvailableEndpoint, releaseSplashMemory } = await import("../mods/llmon/providers.js");

// Remote URL so pollOpenAi skips local process detection (lsof/ps).
const SPLASH_ENDPOINT = {
  id: "openai-local",
  name: "MLX / vLLM",
  kind: "openai",
  url: "http://splash.test:8000",
  token: "",
  enabled: true,
};

// fetchJson consumes a fetch-style Response: ok, status, and a text() method.
function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (payload === null || payload === undefined ? "" : JSON.stringify(payload)),
  };
}

function splashModelsPayload() {
  return {
    object: "list",
    data: [
      { id: "qwen4-35b-a3b", object: "model", created: 0, owned_by: "splash" },
      {
        id: "unsloth/Qwen4-35B-A3B-GGUF:UD-IQ4_XS",
        object: "model",
        created: 0,
        owned_by: "splash",
        root: "qwen4-35b-a3b",
      },
    ],
  };
}

test("splash models are recognized via owned_by and marked memoryRelease", async () => {
  const res = await pollEndpoint(SPLASH_ENDPOINT, {
    fetchFn: async () => jsonResponse(200, splashModelsPayload()),
  });
  assert.equal(res.online, true);
  // The root-bearing alias (full source id) is the same weights as the
  // short served name it points to, so only the canonical entry is shown.
  assert.equal(res.models.length, 1);
  assert.equal(res.models[0].modelId, "qwen4-35b-a3b");
  assert.equal(res.models[0].memoryRelease, true);
  // No process-kill affordance for splash: release is the safe path.
  assert.equal(res.models[0].unloadable, false);
});

test("splash alias is deduped even when it precedes its root entry", async () => {
  const payload = splashModelsPayload();
  payload.data.reverse();
  const res = await pollEndpoint(SPLASH_ENDPOINT, {
    fetchFn: async () => jsonResponse(200, payload),
  });
  assert.equal(res.models.length, 1);
  assert.equal(res.models[0].modelId, "qwen4-35b-a3b");
});

test("non-splash openai models are not marked memoryRelease", async () => {
  const res = await pollEndpoint(SPLASH_ENDPOINT, {
    fetchFn: async () =>
      jsonResponse(200, {
        object: "list",
        data: [{ id: "llama-3", object: "model", created: 0, owned_by: "meta" }],
      }),
  });
  assert.equal(res.online, true);
  assert.equal(res.models[0].memoryRelease, false);
});

test("released splash weights are not reported as loaded models", async () => {
  const seen = [];
  const res = await pollEndpoint(SPLASH_ENDPOINT, {
    fetchFn: async (url) => {
      seen.push(url);
      if (url.endsWith("/status")) {
        return jsonResponse(200, { weights: { released: true, restoring: false } });
      }
      return jsonResponse(200, splashModelsPayload());
    },
  });
  assert.equal(res.online, true);
  assert.deepEqual(res.models, []);
  assert.ok(seen.some((u) => u === "http://splash.test:8000/status"));
});

test("restoring or resident splash weights stay in the loaded list", async () => {
  for (const weights of [
    { released: false, restoring: false },
    { released: true, restoring: true },
  ]) {
    const res = await pollEndpoint(SPLASH_ENDPOINT, {
      fetchFn: async (url) =>
        url.endsWith("/status")
          ? jsonResponse(200, { weights })
          : jsonResponse(200, splashModelsPayload()),
    });
    assert.equal(res.models.length, 1);
    assert.equal(res.models[0].modelId, "qwen4-35b-a3b");
  }
});

test("available catalog marks released splash models as unloaded", async () => {
  const res = await fetchAvailableEndpoint(SPLASH_ENDPOINT, {
    fetchFn: async (url) =>
      url.endsWith("/status")
        ? jsonResponse(200, { weights: { released: true, restoring: false } })
        : jsonResponse(200, splashModelsPayload()),
  });
  assert.equal(res.online, true);
  assert.equal(res.models.length, 1);
  assert.equal(res.models[0].loaded, false);
  assert.equal(res.models[0].status, "released");
  assert.match(res.models[0].loadHint, /restores them on the next request/i);
});

test("releaseSplashMemory POSTs to /v1/memory/release and returns the result", async () => {
  let seenUrl = null;
  let seenMethod = null;
  let seenBody = null;
  const res = await releaseSplashMemory(SPLASH_ENDPOINT, {
    fetchFn: async (url, options) => {
      seenUrl = url;
      seenMethod = options.method;
      seenBody = options.body;
      return jsonResponse(200, { released: true });
    },
  });
  assert.equal(seenUrl, "http://splash.test:8000/v1/memory/release");
  assert.equal(seenMethod, "POST");
  assert.deepEqual(JSON.parse(seenBody), {});
  assert.equal(res.released, true);
});

test("releaseSplashMemory throws on non-ok responses", async () => {
  await assert.rejects(
    () =>
      releaseSplashMemory(SPLASH_ENDPOINT, {
        fetchFn: async () => jsonResponse(404, null),
      }),
    /HTTP 404/
  );
});

test("releaseSplashMemory surfaces the server error message (409 busy)", async () => {
  await assert.rejects(
    () =>
      releaseSplashMemory(SPLASH_ENDPOINT, {
        fetchFn: async () =>
          jsonResponse(409, {
            error: {
              message: "the engine is serving requests or restoring its weights; it releases them only while idle",
              type: "engine_busy",
            },
          }),
      }),
    /HTTP 409: the engine is serving requests or restoring its weights/
  );
});