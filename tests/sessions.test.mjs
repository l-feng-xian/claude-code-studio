import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

test("eviction preserves busy work and ignores history that finishes after eviction", async t => {
  const vite = await createServer({
    configFile: false, server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  globalThis.localStorage = { getItem: () => null };
  globalThis.window = { setTimeout: () => 1, clearTimeout: () => {} };
  const load = name => vite.ssrLoadModule("/src/" + name + ".ts");
  const { api } = await load("backend");
  const { state, getRuntime, peekRuntime, evictInactiveRuntimes, MAX_SESSION_RUNTIMES } = await load("state");
  const { loadHistory } = await load("session");
  state.projects.push({ id: "p", path: "/project" });
  const tab = { id: "old", projectId: "p", updatedAt: 1, conversationId: "old-id", title: "original" };
  state.sessionTabs.set(tab.id, tab);
  let complete;
  api.loadSession = () => new Promise(resolve => { complete = resolve; });
  const loading = loadHistory(tab);
  const old = peekRuntime(tab.id);
  assert.equal(old.historyLoading, true);

  const background = getRuntime("background");
  background.backgroundTasks.set("job", { status: "running" });
  const rewind = getRuntime("rewind");
  rewind.rewindWaiters.set("request", () => {});
  for (let i = 0; i < MAX_SESSION_RUNTIMES; i++) {
    const id = "recent-" + i;
    state.sessionTabs.set(id, { ...tab, id, updatedAt: 100 + i });
    getRuntime(id).steps.push({ key: id });
  }
  evictInactiveRuntimes("recent-0");
  assert.equal(peekRuntime(tab.id), undefined);
  assert.equal(peekRuntime("background"), background);
  assert.equal(peekRuntime("rewind"), rewind);
  const replacement = getRuntime(tab.id);
  complete({ cwd: "/stale", events: [{ type: "summary", summary: "stale" }] });
  await loading;
  assert.equal(tab.cwd, undefined);
  assert.equal(tab.title, "original");
  assert.equal(peekRuntime(tab.id), replacement);
  assert.equal(replacement.historyLoaded, false);
  assert.equal(old.historyLoading, false);
  assert.equal(old.steps.length, 0);
});

test("session manager tracks drafts through CLI init, project changes and close", async t => {
  const vite = await createServer({
    configFile: false, server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  globalThis.localStorage = { getItem: () => null };
  globalThis.window = { setTimeout: () => 1, clearTimeout: () => {} };
  globalThis.document = { hasFocus: () => true };
  const load = name => vite.ssrLoadModule("/src/" + name + ".ts");
  const { api } = await load("backend");
  const { buildPersisted, getRuntime, state, smScopeKey } = await load("state");
  const { newSession, closeTab, activateTab } = await load("tabs");
  const { buildViewModel } = await load("sessions");
  const { applyCliMessage } = await load("session");
  const historyRequests = [];
  api.sessionStop = async () => {};
  api.loadSession = async (...args) => { historyRequests.push(args); return { events: [] }; };

  state.projects.push({ id: "a", path: "/a" }, { id: "b", path: "/b" });
  const manager = state.sessionManager;
  const items = () => buildViewModel().items;
  const group = { id: "group", name: "Review", sessionIds: [] };
  manager.groupsByScope[smScopeKey("/a")] = [group];
  const other = newSession("b");
  const draft = newSession("a", { cwd: "/a/sub" });
  assert.equal(state.sessionScopePath, "/a");
  assert.equal(draft.conversationId, undefined);
  assert.equal(manager.sessionProjects[draft.id], "/a");
  assert.deepEqual(items().map(i => [i.tabId, i.current, i.open]), [[draft.id, true, true]]);

  const second = newSession("a");
  assert.equal(items().length, 2);
  activateTab({ kind: "session", id: draft.id });
  assert.equal(items().find(i => i.current).tabId, draft.id);
  assert.deepEqual(historyRequests, []);
  for (const tab of [draft, second]) {
    manager.titles[tab.id] = "Review " + tab.id;
    manager.archivedIds.push(tab.id);
    group.sessionIds.push(tab.id);
  }
  const saved = buildPersisted();
  assert.deepEqual(saved.sessionManager.managedSessionIds, [other.id, draft.id, second.id]);
  assert.equal(saved.sessionTabs.find(tab => tab.id === draft.id).conversationId, undefined);
  await closeTab({ kind: "session", id: second.id });
  assert.equal(JSON.stringify(buildPersisted().sessionManager).includes(second.id), false);

  const runtime = getRuntime(draft.id);
  for (const provider of ["claude", "codex"]) {
    runtime.provider = provider;
    applyCliMessage(runtime, draft, { type: "system", subtype: "init", session_id: "real" });
    assert.equal(items().length, 1);
    assert.equal(items()[0].id, "real");
    assert.equal(items()[0].tabId, draft.id);
    assert.equal(items()[0].title, "Review " + draft.id);
    assert.equal(items()[0].archived, true);
    assert.deepEqual(manager.managedSessionIds, [other.id, "real"]);
    assert.deepEqual(manager.archivedIds, ["real"]);
    assert.deepEqual(group.sessionIds, ["real"]);
    assert.deepEqual(manager.sessionProjects, { [other.id]: "/b", real: "/a" });
    assert.equal(manager.titles[draft.id], undefined);
  }
  await closeTab({ kind: "session", id: draft.id });
  assert.ok(manager.managedSessionIds.includes("real"));
  assert.equal(manager.sessionProjects.real, "/a");

  manager.managedSessionIds = null;
  const legacy = newSession("b");
  getRuntime(legacy.id).provider = "codex";
  applyCliMessage(getRuntime(legacy.id), legacy, { type: "system", subtype: "init", session_id: "codex-first" });
  assert.equal(manager.managedSessionIds, null);
  assert.equal(items().find(i => i.current).id, "codex-first");
  assert.equal(manager.sessionProjects[legacy.id], undefined);
  assert.equal(manager.sessionProjects["codex-first"], "/b");
});
