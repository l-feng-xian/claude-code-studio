import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

test("environment distinguishes missing tools, broken launchers and failed probes", async t => {
  const vite = await createServer({
    configFile: false, server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const load = name => vite.ssrLoadModule("/src/" + name + ".ts");
  const { api } = await load("backend");
  const { probeRuntime, toolStatus } = await load("environment");
  const missing = { found: false, path: "", version: "", error: "missing" };
  const present = { found: true, path: "/bin/node", version: "22.12.0", error: null };
  assert.equal(toolStatus(), "busy");
  assert.equal(toolStatus(present, "install"), "busy");
  assert.equal(toolStatus(present), "ready");
  assert.equal(toolStatus(missing), "missing");
  assert.equal(toolStatus({ ...missing, path: "/broken/node" }), "failed");

  const calls = [];
  api.runtimeInfo = async tool => {
    calls.push(tool);
    if (tool === "npm") throw Error("IPC failure");
    if (tool === "gitBash") return null;
    return present;
  };
  const first = probeRuntime("node");
  assert.equal(probeRuntime("node"), first);
  assert.equal(await first, present);
  assert.equal(toolStatus(await probeRuntime("npm")), "failed");
  assert.equal(await probeRuntime("gitBash"), null);
  assert.equal(await probeRuntime("node"), present);
  assert.deepEqual(calls, ["node", "npm", "gitBash", "node"]);

  // A manual retry updates only the selected provider's sidebar status.
  globalThis.document = { getElementById: () => null };
  globalThis.localStorage = { getItem: () => "codex" };
  const { state } = await load("state");
  const { refreshCli, cliStatus } = await load("cliUpdates");
  api.cliInfo = async () => missing;
  await refreshCli("codex");
  assert.equal(state.cliInfo, missing);
  const installed = { ...present, path: "/bin/codex" };
  api.cliInfo = async () => installed;
  await refreshCli("claude");
  assert.equal(state.cliInfo, missing);
  await refreshCli("codex");
  assert.equal(state.cliInfo, installed);
  assert.equal(toolStatus(cliStatus("codex").local), "ready");
});
