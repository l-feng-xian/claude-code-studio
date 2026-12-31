// Run with node --test tests/providers.test.mjs. Load the application's real
// TypeScript modules through Vite, replacing just the desktop IPC boundary.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

test("background prompts notify once per request and clicks reveal the exact tab and queued card", async t => {
  const vite = await createServer({
    configFile: false, server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  let enabled = true, focused = true;
  globalThis.localStorage = { getItem: k => k.endsWith(".systemNotifications") ? (enabled ? "1" : "0") : null };
  globalThis.document = { hidden: false, hasFocus: () => focused };
  globalThis.window = { setTimeout: () => 1, clearTimeout() {} };
  const load = name => vite.ssrLoadModule("/src/" + name + ".ts");
  const { state, getRuntime } = await load("state");
  const { api } = await load("backend");
  const { applyCliMessage } = await load("session");
  const { activateNotificationTab } = await load("tabs");
  const notifications = [];
  api.notifyTaskDone = async (...args) => notifications.push(args);
  for (const id of ["claude", "codex"]) {
    state.sessionTabs.set(id, { id, projectId: id, title: "Review" });
    Object.assign(getRuntime(id), { running: true, historyLoaded: true, provider: id });
  }
  state.active = { kind: "file", id: "readme" };
  const request = (id, rid, tool, history = false) => applyCliMessage(getRuntime(id), state.sessionTabs.get(id), {
    type: "control_request", request_id: rid,
    request: { subtype: "can_use_tool", tool_name: tool, input: { command: "private", questions: [{ question: "private" }] } },
  }, history);
  request("claude", "first", "AskUserQuestion");
  focused = false;
  request("claude", "second", "ExitPlanMode");
  request("claude", "second", "ExitPlanMode");
  request("codex", "first", "Bash");
  focused = true;
  document.hidden = true;
  request("codex", "second", "AskUserQuestion");
  request("codex", "replayed", "Bash", true);
  enabled = false;
  request("claude", "off", "Bash");
  assert.deepEqual(notifications.map(([tab, , , req]) => [tab, req]), [
    ["claude", "second"], ["codex", "first"], ["codex", "second"],
  ]);
  assert.match(notifications[0][1], /Claude Code/);
  assert.match(notifications[0][2], /计划/);
  assert.match(notifications[2][1], /Codex/);
  assert.match(notifications[2][2], /回答/);
  assert.doesNotMatch(JSON.stringify(notifications), /private/);
  assert.equal(state.active.kind, "file");
  for (const [tab, , , req] of notifications.reverse()) {
    activateNotificationTab(tab, req);
    assert.deepEqual(state.active, { kind: "session", id: tab });
    assert.equal(state.activeProjectId, tab);
    assert.equal(getRuntime(tab).permissions[0].requestId, req);
    assert.ok(getRuntime(tab).permissions.every(p => p.state === "pending"));
  }
  activateNotificationTab("closed", "first");
  assert.equal(state.active.id, "claude");
  assert.equal(getRuntime("codex").permissions.length, 2);
});

test("tab SVGs respect saved choices, live ownership and permission status without waking cold tabs", async t => {
  const vite = await createServer({
    configFile: false, server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const prefs = new Map();
  globalThis.localStorage = { getItem: k => prefs.get(k), setItem: (k, v) => prefs.set(k, v) };
  globalThis.window = Object.assign(new EventTarget(), { setTimeout: () => 1, clearTimeout() {} });
  const strip = Object.assign(new EventTarget(), {
    children: [], append(el) { this.children.push(el); }, querySelector() { return null; },
  });
  class Element extends EventTarget {
    dataset = {};
    classList = { contains: name => this.className.split(" ").includes(name) };
    setAttribute() {}
    append(...els) { this.children = els; }
    replaceWith(el) { strip.children[strip.children.indexOf(this)] = el; }
  }
  globalThis.document = { getElementById: id => id === "tabs" ? strip : null, createElement: () => new Element() };
  const load = name => vite.ssrLoadModule("/src/" + name + ".ts");
  const { state, getRuntime, peekRuntime, emit } = await load("state");
  const { setProvider } = await load("settings");
  const { changeProvider } = await load("handoff");
  const { initTabs } = await load("tabs");
  const tab = { id: "a", title: "A" };
  state.sessionTabs.set(tab.id, tab);
  state.sessionTabs.set("b", { id: "b", title: "B", conversationId: "thread" });
  state.sessionManager.sessionProviders.thread = "codex";
  state.tabOrder = [{ kind: "session", id: "a" }, { kind: "session", id: "b" }];
  initTabs();
  const tabs = strip.children;
  assert.deepEqual(tabs.map(t => t.dataset.provider), ["claude", "codex"]);
  const { ico } = await load("icons");
  for (const svg of [...tabs.map(t => t.children[0].innerHTML), ico("activityLines")]) {
    assert.match(svg, /stroke="currentColor"/);
    assert.match(svg, /<path [^>]*pathLength=/);
    assert.doesNotMatch(svg, /fill="(?!none")/);
  }
  assert.match(tabs[1].children[0].innerHTML, /codex-cursor/);
  changeProvider(tab, "codex");
  assert.equal(tabs[0].dataset.provider, "codex");
  changeProvider(tab, undefined);
  const rt = getRuntime("a");
  Object.assign(rt, { running: true, provider: "claude" });
  setProvider("codex");
  emit("session-running");
  const running = tabs[0];
  assert.equal(running.dataset.provider, "claude");
  assert.equal(running.dataset.status, "running");
  assert.doesNotMatch(running.children[0].innerHTML, /codex-cursor/);
  state.active = state.tabOrder[0];
  emit("tabs");
  assert.equal(tabs[0], running);
  rt.permissions.push({ state: "pending" });
  emit("session-permissions");
  assert.equal(tabs[0].dataset.status, "waiting");
  Object.assign(rt, { permissions: [], running: false });
  emit("session-running");
  assert.equal(tabs[0].dataset.status, "idle");
  assert.equal(tabs[0].dataset.provider, "codex");
  assert.equal(peekRuntime("b"), undefined);
});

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
