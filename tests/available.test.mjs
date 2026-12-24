// Tests for available-model catalog + load (mods/llmon/providers.js):
// the details window lists every model a server knows about (not only the
// loaded ones) and can load / switch to an unloaded one where the backend
// has a load API. Run from the repo root: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./runtime-hook.mjs", import.meta.url);

const { fetchAvailableEndpoint, fetchAvailableModels, loadModel } = await import(
  "../mods/llmon/providers.js"
);

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (payload === null || payload === undefined ? "" : JSON.stringify(payload)),
  };
}

const OLLAMA = { id: "ollama", name: "Ollama", kind: "ollama", url: "http://ollama.test:11434", enabled: true };
const LMSTUDIO = { id: "lmstudio", name: "LM Studio", kind: "lmstudio", url: "http://lm.test:1234", enabled: true };
const LLAMACPP = { id: "llamacpp", name: "llama.cpp", kind: "llamacpp", url: "http://llama.test:8080", enabled: true };
const OPENAI = { id: "openai-local", name: "MLX / vLLM", kind: "openai", url: "http://oa.test:8000", enabled: true };

test("ollama catalog comes from /api/tags, loaded state from /api/ps", async () => {
  const res = await fetchAvailableEndpoint(OLLAMA, {
    fetchFn: async (url) => {
      if (url.endsWith("/api/ps")) return jsonResponse(200, { models: [{ name: "llama3.2:latest" }] });
      return jsonResponse(200, {
        models: [
          { name: "llama3.2:latest", size: 2019, details: { parameter_size: "3.2B", quantization_level: "Q4_K_M" } },
          { name: "mistral:latest", size: 4100, details: { parameter_size: "7B", quantization_level: "Q4_0" } },
        ],
      });
    },
  });
  assert.equal(res.online, true);
  assert.equal(res.models.length, 2);
  const loaded = res.models.find((m) => m.modelId === "llama3.2:latest");
  assert.equal(loaded.loaded, true);
  assert.equal(loaded.loadable, false);
  const unloaded = res.models.find((m) => m.modelId === "mistral:latest");
  assert.equal(unloaded.loaded, false);
  assert.equal(unloaded.loadable, true);
  assert.equal(unloaded.params, "7B");
  assert.equal(unloaded.quant, "Q4_0");
});

test("ollama load preloads via empty /api/generate with keep_alive -1", async () => {
  let seenUrl = null;
  let seenBody = null;
  const res = await loadModel({ modelId: "mistral:latest", displayName: "mistral:latest", loadable: true }, OLLAMA, {
    fetchFn: async (url, options) => {
      seenUrl = url;
      seenBody = JSON.parse(options.body);
      return jsonResponse(200, { model: "mistral:latest", done: true });
    },
  });
  assert.equal(seenUrl, "http://ollama.test:11434/api/generate");
  assert.deepEqual(seenBody, { model: "mistral:latest", prompt: "", keep_alive: -1, stream: false });
  assert.equal(res.method, "api");
});

test("ollama load throws on HTTP error", async () => {
  await assert.rejects(
    () =>
      loadModel({ modelId: "nope:latest", loadable: true }, OLLAMA, {
        fetchFn: async () => jsonResponse(404, { error: "model not found" }),
      }),
    /HTTP 404/
  );
});

test("lmstudio catalog marks loaded_instances; load uses POST /api/v1/models/load", async () => {
  const res = await fetchAvailableEndpoint(LMSTUDIO, {
    fetchFn: async () =>
      jsonResponse(200, {
        models: [
          { key: "google/gemma-4", display_name: "Gemma 4", size_bytes: 100, params_string: "26B", max_context_length: 262144, type: "llm", quantization: { name: "Q4_K_M" }, loaded_instances: [{ id: "google/gemma-4" }] },
          { key: "deepseek-r1", display_name: "DeepSeek R1", size_bytes: 200, params_string: "671B", type: "llm", quantization: { name: "Q4_K_M" }, loaded_instances: [] },
        ],
      }),
  });
  assert.equal(res.models.length, 2);
  assert.equal(res.models[0].loaded, true);
  assert.equal(res.models[0].loadable, false);
  assert.equal(res.models[1].loaded, false);
  assert.equal(res.models[1].loadable, true);

  let seenUrl = null;
  let seenBody = null;
  await loadModel(res.models[1], LMSTUDIO, {
    fetchFn: async (url, options) => {
      seenUrl = url;
      seenBody = JSON.parse(options.body);
      return jsonResponse(200, { type: "llm", instance_id: "deepseek-r1", status: "loaded" });
    },
  });
  assert.equal(seenUrl, "http://lm.test:1234/api/v1/models/load");
  assert.deepEqual(seenBody, { model: "deepseek-r1" });
});

test("llamacpp router catalog uses status; load uses POST /models/load", async () => {
  const res = await fetchAvailableEndpoint(LLAMACPP, {
    fetchFn: async () =>
      jsonResponse(200, {
        data: [
          { id: "chat-model", status: { value: "loaded" } },
          { id: "other.gguf", status: { value: "unloaded" } },
        ],
      }),
  });
  assert.equal(res.models[0].loaded, true);
  assert.equal(res.models[0].loadable, false);
  assert.equal(res.models[1].loaded, false);
  assert.equal(res.models[1].loadable, true);

  let seenBody = null;
  await loadModel(res.models[1], LLAMACPP, {
    fetchFn: async (url, options) => {
      assert.equal(url, "http://llama.test:8080/models/load");
      seenBody = JSON.parse(options.body);
      return jsonResponse(200, { success: true });
    },
  });
  assert.deepEqual(seenBody, { model: "other.gguf" });
});

test("llamacpp single-model server reports the listed model as read-only", async () => {
  const res = await fetchAvailableEndpoint(LLAMACPP, {
    fetchFn: async () => jsonResponse(200, { data: [{ id: "solo.gguf" }] }),
  });
  assert.equal(res.models.length, 1);
  assert.equal(res.models[0].loaded, true);
  assert.equal(res.models[0].loadable, false);
});

test("openai catalog is listed-only and loadModel refuses", async () => {
  const res = await fetchAvailableEndpoint(OPENAI, {
    fetchFn: async () => jsonResponse(200, { data: [{ id: "llama-3" }] }),
  });
  assert.equal(res.models[0].loaded, true);
  assert.equal(res.models[0].status, "listed");
  assert.equal(res.models[0].loadable, false);
  await assert.rejects(() => loadModel(res.models[0], OPENAI, {}), /not loadable/);
});

test("fetchAvailableModels only queries enabled endpoints", async () => {
  const seen = [];
  const res = await fetchAvailableModels([OLLAMA, { ...LMSTUDIO, enabled: false }], {
    fetchFn: async (url) => {
      seen.push(url);
      if (url.endsWith("/api/ps")) return jsonResponse(200, { models: [] });
      return jsonResponse(200, { models: [{ name: "llama3.2:latest", size: 1, details: {} }] });
    },
  });
  assert.equal(res.models.length, 1);
  assert.ok(seen.every((u) => u.startsWith("http://ollama.test")));
});
