// Run with node --test tests/providers.test.mjs. Load the application's real
// TypeScript modules through Vite, replacing just the desktop IPC boundary.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

test("per-session assistant survives draft binding and reopen without changing sibling tabs", async t => {
  const vite = await createServer({
    configFile: false, server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const prefs = new Map();
  globalThis.localStorage = { getItem: k => prefs.get(k) ?? null, setItem: (k, v) => prefs.set(k, v) };
  globalThis.window = { setTimeout: () => 1, clearTimeout() {} };
  const load = name => vite.ssrLoadModule("/src/" + name + ".ts");
  const { state, getRuntime, bindConversation, removeSessionTab, buildPersisted } = await load("state");
  const { currentProvider, changeProvider, sessionProvider } = await load("handoff");
  const { setProvider, getProvider } = await load("settings");
  const { changeModel, sendPrompt } = await load("session");
  const { api } = await load("backend");
  const a = { id: "a", projectId: "p", attachments: [], contextFiles: [], draft: "kept", model: "sonnet" };
  const b = { ...a, id: "b" };
  state.projects.push({ id: "p", path: "/repo" });
  for (const tab of [a, b]) state.sessionTabs.set(tab.id, tab);
  const rt = getRuntime(a.id);
  changeProvider(a, "codex");
  changeModel(a, "listed-model");
  assert.equal(a.model, "sonnet");
  assert.equal(a.draft, "kept");
  assert.equal(currentProvider(rt), "codex");
  assert.equal(getProvider(), "claude");
  assert.equal(currentProvider(getRuntime(b.id)), "claude");
  let config;
  api.sessionPrepare = async c => { config = c; };
  api.sessionSend = async () => {};
  assert.equal(await sendPrompt(a), true);
  assert.equal(config.provider, "codex");
  assert.equal(config.model, "listed-model");
  changeProvider(a, "claude");
  assert.equal(sessionProvider(a), "codex");
  bindConversation(a, "thread");
  const saved = buildPersisted();
  assert.deepEqual(saved.sessionManager.sessionProviders, { thread: "codex" });
  removeSessionTab(a.id);
  const reopened = { ...a, id: "c" };
  state.sessionTabs.set(reopened.id, reopened);
  const revived = getRuntime(reopened.id);
  assert.equal(currentProvider(revived), "codex");
  changeProvider(reopened, "claude");
  setProvider("codex");
  assert.equal(currentProvider(revived), "claude");
  assert.equal(currentProvider(getRuntime(b.id)), "codex");
  changeProvider(reopened, undefined);
  assert.equal(currentProvider(revived), "codex");
  changeProvider(b, "claude");
  removeSessionTab(b.id);
  assert.deepEqual(buildPersisted().sessionManager.sessionProviders, {});
  assert.deepEqual(saved.sessionManager.sessionProviders, { thread: "codex" });
});

test("Claude → Codex → Claude, including reload and a mid-turn preference change", async t => {
  const vite = await createServer({
    configFile: false, server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const prefs = new Map();
  globalThis.localStorage = {
    getItem: k => prefs.get(k) ?? null,
    setItem: (k, v) => prefs.set(k, v),
  };
  globalThis.window = { setTimeout: () => 1, clearTimeout: () => {} };
  globalThis.document = { hasFocus: () => true };
  const load = name => vite.ssrLoadModule("/src/" + name + ".ts");
  const { api } = await load("backend");
  const { setProvider, getProvider } = await load("settings");
  const { state, getRuntime, deleteRuntime } = await load("state");
  const { handoff, currentProvider } = await load("handoff");
  const { sendPrompt, applyCliMessage, loadHistory } = await load("session");
  const tab = {
    id: "tab", projectId: "project", conversationId: "legacy", title: "Original",
    mode: "plan", model: "sonnet", effort: "max", attachments: [], contextFiles: [],
    codexModel: "custom", codexEffort: "low", draft: "",
  };
  state.projects.push({ id: "project", path: "/repo" });
  state.sessionTabs.set(tab.id, tab);
  const events = [
    { type: "user", message: { content: "old question" } },
    { type: "assistant", message: { id: "a", content: [
      { type: "text", text: "old answer" },
      { type: "thinking", thinking: "private" },
      { type: "tool_use", id: "tool", name: "Read", input: { file_path: "private" } },
    ] } },
  ];
  const configs = [];
  api.loadSession = async () => ({ events });
  api.sessionPrepare = async config => { configs.push(config); };
  api.sessionSend = async () => {};
  api.notifyTaskDone = async () => {};
  assert.equal(getProvider(), "claude");
  setProvider("codex");
  await loadHistory(tab);
  assert.equal(await sendPrompt(tab, "continue"), true);
  const first = configs[0];
  assert.equal(first.provider, "codex");
  assert.equal(first.model, "custom");
  assert.equal(first.effort, "low");
  assert.equal(first.mode, "default");
  assert.equal(first.resumeSessionId, null);
  assert.equal(first.conversationId, "legacy");
  assert.match(first.handoff, /old question/);
  assert.match(first.handoff, /old answer/);
  assert.doesNotMatch(first.handoff, /private|continue/);
  const rt = getRuntime(tab.id);
  setProvider("claude");
  assert.equal(currentProvider(rt), "codex");
  applyCliMessage(rt, tab, { type: "system", subtype: "init", session_id: "legacy" });
  const answer = { type: "assistant", provider: "codex", message: { id: "b", content: "next answer" } };
  applyCliMessage(rt, tab, answer);
  applyCliMessage(rt, tab, { type: "result", subtype: "success", result: "next answer" });
  assert.equal(handoff(rt.steps, "codex"), undefined);
  const bridge = handoff(rt.steps, "claude");
  assert.match(bridge, /continue/);
  assert.match(bridge, /next answer/);
  assert.doesNotMatch(bridge, /old question|old answer/);
  events.push({ type: "user", provider: "codex", message: { content: "continue" } }, answer);
  deleteRuntime(tab.id);
  await loadHistory(tab);
  assert.equal(await sendPrompt(tab, "final"), true);
  assert.equal(configs[1].handoff, bridge);
  assert.equal(configs[1].provider, "claude");
  assert.equal(configs[1].resumeSessionId, "legacy");
  assert.equal(configs[1].mode, "plan");
  assert.equal(configs[1].model, "sonnet");
  assert.equal(configs[1].effort, "max");

  // Codex-first conversations have a Studio id, but no Claude transcript to resume.
  deleteRuntime(tab.id);
  api.loadSession = async () => ({ hasClaude: false, events: events.slice(-2) });
  await loadHistory(tab);
  await sendPrompt(tab, "first Claude turn");
  assert.equal(configs[2].conversationId, "legacy");
  assert.equal(configs[2].resumeSessionId, null);
  assert.equal(configs[2].handoff, bridge);

  // A failed handshake must not leave a false handoff boundary or lose a draft.
  deleteRuntime(tab.id);
  setProvider("codex");
  api.loadSession = async () => ({ events: events.slice(0, 2) });
  await loadHistory(tab);
  const retry = getRuntime(tab.id);
  tab.draft = "retry me";
  await sendPrompt(tab);
  applyCliMessage(retry, tab, { type: "result", subtype: "error", is_error: true, result: "failed" });
  assert.equal(tab.draft, "retry me");
  assert.equal(handoff(retry.steps, "codex"), first.handoff);
  tab.attachments = [{ kind: "pdf", name: "sample.pdf" }];
  assert.equal(await sendPrompt(tab), false);
  assert.equal(tab.attachments.length, 1);
  assert.equal(configs.length, 4);

  const edit = { type: "assistant", message: { id: "edit", content: [
    { type: "tool_use", id: "change", name: "Codex 文件修改", input: {
      changes: [{ path: "demo.ts", diff: "--- a/demo.ts\n+++ b/demo.ts\n-before\n+after" }],
    } },
  ] } };
  const result = { type: "user", message: { content: [
    { type: "tool_result", tool_use_id: "change", content: "completed" },
  ] } };
  applyCliMessage(retry, tab, edit);
  assert.equal(retry.changedFiles.size, 0);
  applyCliMessage(retry, tab, result);
  applyCliMessage(retry, tab, result);
  assert.deepEqual(retry.diffs, { added: 1, removed: 1 });
  assert.equal(retry.changedFiles.get("/repo/demo.ts").edits, 1);
});

test("updating a CLI only sleeps idle sessions belonging to that CLI", async t => {
  const vite = await createServer({
    configFile: false, server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { api } = await vite.ssrLoadModule("/src/backend.ts");
  const { getRuntime, state } = await vite.ssrLoadModule("/src/state.ts");
  const { sleepIdleSessions } = await vite.ssrLoadModule("/src/cliUpdates.ts");
  const { sendPrompt } = await vite.ssrLoadModule("/src/session.ts");
  const stopped = [];
  api.sessionStop = async id => { stopped.push(id); };
  const idle = Object.assign(getRuntime("one"), { provider: "codex", processAlive: true });
  const busy = Object.assign(getRuntime("two"), { provider: "codex", running: true, processAlive: true });
  const other = Object.assign(getRuntime("three"), { provider: "claude", running: true, processAlive: true });
  idle.steps.push({ kind: "user", uuid: "saved" });
  await assert.rejects(sleepIdleSessions("codex"));
  busy.running = false;
  busy.backgroundTasks.set("task", { status: "running" });
  await assert.rejects(sleepIdleSessions("codex"));
  busy.backgroundTasks.clear();
  busy.permissions.push({ state: "pending" });
  await assert.rejects(sleepIdleSessions("codex"));
  assert.deepEqual(stopped, []);
  busy.permissions = [];
  await sleepIdleSessions("codex");
  assert.deepEqual(stopped, ["one", "two"]);
  assert.equal(idle.sleeping, true);
  assert.equal(idle.steps[0].uuid, "saved");
  assert.equal(other.processAlive, true);

  globalThis.localStorage = { getItem: () => "codex" };
  state.projects.push({ id: "project", path: "/repo" });
  state.updatingCli = "codex";
  const draft = { id: "one", projectId: "project", draft: "save this draft", attachments: [] };
  assert.equal(await sendPrompt(draft), false);
  assert.equal(draft.draft, "save this draft");
});
