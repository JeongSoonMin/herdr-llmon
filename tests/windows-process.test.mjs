// Tests for the Windows local-process detection/stop path
// (mods/llmon/providers.js): netstat + tasklist verification, then taskkill.
// Run from the repo root: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./runtime-hook.mjs", import.meta.url);

const { detectLocalServerProcess, loadModel, unloadModel } = await import("../mods/llmon/providers.js");

const NETSTAT = [
  "Active Connections",
  "",
  "  Proto  Local Address          Foreign Address        State           PID",
  "  TCP    0.0.0.0:8000           0.0.0.0:0              LISTENING       4321",
  "  TCP    127.0.0.1:1234         0.0.0.0:0              LISTENING       9999",
  "  TCP    127.0.0.1:8000         127.0.0.1:55555        ESTABLISHED     4321",
].join("\r\n");

function stubExec(handlers) {
  const calls = [];
  const execFn = async (bin, args) => {
    calls.push([bin, ...args]);
    return handlers[bin]?.(args) ?? { code: 1, stdout: "", stderr: "" };
  };
  execFn.calls = calls;
  return execFn;
}

test("windows detection verifies the PID via tasklist image name", async () => {
  const execFn = stubExec({
    netstat: () => ({ code: 0, stdout: NETSTAT, stderr: "" }),
    tasklist: (args) => args[1] === "PID eq 4321"
      ? { code: 0, stdout: '"llama-server.exe","4321","Console","1","1,234,567 K"\r\n', stderr: "" }
      : { code: 0, stdout: '"node.exe","9999","Console","1","10,000 K"\r\n', stderr: "" },
  });
  const proc = await detectLocalServerProcess(8000, { platform: "windows", execFn });
  assert.deepEqual(proc, { pid: 4321, rssBytes: null, command: "llama-server.exe", engineLabel: "llama.cpp", badge: "LC" });
});

test("windows detection rejects non-LLM images and other ports", async () => {
  const execFn = stubExec({
    netstat: () => ({ code: 0, stdout: NETSTAT, stderr: "" }),
    tasklist: () => ({ code: 0, stdout: '"python.exe","4321","Console","1","10,000 K"\r\n', stderr: "" }),
  });
  assert.equal(await detectLocalServerProcess(8000, { platform: "windows", execFn }), null);
  assert.equal(await detectLocalServerProcess(4242, { platform: "windows", execFn }), null);
});

test("windows stop uses taskkill after verification", async () => {
  const calls = [];
  const execFn = async (bin, args) => {
    calls.push([bin, ...args]);
    if (bin === "netstat") return { code: 0, stdout: NETSTAT, stderr: "" };
    if (bin === "tasklist") return { code: 0, stdout: '"mlx_lm.exe","4321","Console","1","10,000 K"\r\n', stderr: "" };
    if (bin === "taskkill") return { code: 0, stdout: "SUCCESS: The process with PID 4321 has been terminated.", stderr: "" };
    return { code: 1, stdout: "", stderr: "" };
  };
  const res = await unloadModel(
    { modelId: "qwen", key: "x::qwen" },
    { id: "oa", name: "MLX", kind: "openai", url: "http://127.0.0.1:8000", enabled: true },
    {
      platform: "windows", execFn,
      fetchFn: async () => ({ ok: false, status: 404, text: async () => "" }),
    },
  );
  assert.deepEqual(res, { method: "process", pid: 4321, engineLabel: "MLX" });
  assert.deepEqual(calls.at(-1), ["taskkill", "/PID", "4321", "/T", "/F"]);
});

test("windows detection accepts the spaced LM Studio image name", async () => {
  const execFn = stubExec({
    netstat: () => ({ code: 0, stdout: NETSTAT, stderr: "" }),
    tasklist: (args) => args[1] === "PID eq 4321"
      ? { code: 0, stdout: '"LM Studio.exe","4321","Console","1","1,234,567 K"\r\n', stderr: "" }
      : { code: 0, stdout: '"node.exe","9999","Console","1","10,000 K"\r\n', stderr: "" },
  });
  const proc = await detectLocalServerProcess(8000, { platform: "windows", execFn });
  assert.deepEqual(proc, { pid: 4321, rssBytes: null, command: "LM Studio.exe", engineLabel: "LM Studio", badge: "LM" });
});

test("windows detection verifies python-hosted servers via PowerShell command line", async () => {
  const calls = [];
  const execFn = async (bin, args) => {
    calls.push([bin, ...args]);
    if (bin === "netstat") return { code: 0, stdout: NETSTAT, stderr: "" };
    if (bin === "tasklist") return { code: 0, stdout: '"python.exe","4321","Console","1","1,234,567 K"\r\n', stderr: "" };
    if (bin === "powershell") {
      return {
        code: 0,
        stdout: '"C:\\Python312\\python.exe" -m vllm.entrypoints.openai.api_server --model qwen\r\n',
        stderr: "",
      };
    }
    return { code: 1, stdout: "", stderr: "" };
  };
  const proc = await detectLocalServerProcess(8000, { platform: "windows", execFn });
  assert.equal(proc?.pid, 4321);
  assert.equal(proc?.engineLabel, "vLLM");
  assert.equal(proc?.badge, "vLLM");
  assert.match(proc?.command ?? "", /vllm/);
  assert.ok(calls.some((c) => c[0] === "powershell" && c.at(-1).includes("Get-CimInstance Win32_Process")));
});

test("windows detection rejects python processes with non-LLM command lines", async () => {
  const execFn = stubExec({
    netstat: () => ({ code: 0, stdout: NETSTAT, stderr: "" }),
    tasklist: () => ({ code: 0, stdout: '"python.exe","4321","Console","1","10,000 K"\r\n', stderr: "" }),
    powershell: () => ({ code: 0, stdout: "python.exe C:\\Users\\smjeong\\script.py\r\n", stderr: "" }),
  });
  assert.equal(await detectLocalServerProcess(8000, { platform: "windows", execFn }), null);
});

test("windows lmstudio load/unload fall back to lms.exe under the home dir", async () => {
  const LM_STUDIO = { id: "lmstudio", name: "LM Studio", kind: "lmstudio", url: "http://127.0.0.1:1234", enabled: true };
  const deps = {
    platform: "windows",
    homeFn: () => "C:\\Users\\smjeong",
    fetchFn: async () => ({ ok: false, status: 404, text: async () => "" }),
  };
  const lmsExe = "C:\\Users\\smjeong/.lmstudio/bin/lms.exe";

  const loadCalls = [];
  const loadExec = async (bin, args) => {
    loadCalls.push([bin, ...args]);
    return bin === lmsExe ? { code: 0, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "" };
  };
  const loaded = await loadModel({ modelId: "qwen", displayName: "qwen", loadable: true }, LM_STUDIO, { ...deps, execFn: loadExec });
  assert.deepEqual(loaded, { method: "cli", detail: "lms load" });
  assert.deepEqual(loadCalls.at(-1), [lmsExe, "load", "qwen"]);

  const unloadCalls = [];
  const unloadExec = async (bin, args) => {
    unloadCalls.push([bin, ...args]);
    return bin === lmsExe ? { code: 0, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "" };
  };
  const unloaded = await unloadModel({ modelId: "qwen", key: "x::qwen" }, LM_STUDIO, { ...deps, execFn: unloadExec });
  assert.deepEqual(unloaded, { method: "cli", detail: "lms unload" });
  assert.deepEqual(unloadCalls.at(-1), [lmsExe, "unload", "qwen"]);
});

test("windows stop refuses an unverified process", async () => {
  const execFn = stubExec({ netstat: () => ({ code: 0, stdout: NETSTAT, stderr: "" }) });
  await assert.rejects(
    unloadModel(
      { modelId: "qwen", key: "x::qwen" },
      { id: "oa", name: "MLX", kind: "openai", url: "http://127.0.0.1:8000", enabled: true },
      { platform: "windows", execFn, fetchFn: async () => ({ ok: false, status: 404, text: async () => "" }) },
    ),
    /No recognized local LLM server/,
  );
});
