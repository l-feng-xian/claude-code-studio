import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

test("permanent deletion requires confirmation, preserves failed deletes and clears only the chosen session", async t => {
  const vite = await createServer({
    configFile: false, server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  globalThis.localStorage = { getItem: () => null };
  globalThis.window = { setTimeout(fn, ms) { if (!ms) fn(); return 1; }, clearTimeout() {} };
  let dialog, keydown;
  globalThis.document = {
    hasFocus: () => true,
    getElementById: () => ({ appendChild(overlay) { dialog = overlay.children[0]; } }),
    addEventListener(name, fn) { if (name === "keydown") keydown = fn; },
    removeEventListener() { keydown = null; },
    createElement: () => ({
      children: [], classList: { add() {} }, setAttribute() {},
      append(...nodes) { this.children.push(...nodes); },
      appendChild(node) { this.children.push(node); },
      focus() { document.activeElement = this; },
      addEventListener(name, fn) { this[name] = fn; },
    }),
  };
  const load = name => vite.ssrLoadModule("/src/" + name + ".ts");
  const { api } = await load("backend");
  const { state, buildPersisted, getRuntime, peekRuntime, smScopeKey } = await load("state");
  const { newSession } = await load("tabs");
  const { buildViewModel, deleteManagedSession } = await load("sessions");
  state.projects.push({ id: "p", path: "/project" });
  const draft = newSession("p");
  const tab = newSession("p", { conversationId: "abc123", title: "Selected" });
  const manager = state.sessionManager;
  manager.archivedIds = ["abc123"];
  manager.unreadIds = ["abc123"];
  manager.vscodeOpenIds = ["abc123"];
  manager.vscodeTitles.abc123 = manager.titles.abc123 = "Selected";
  manager.sessionProviders.abc123 = "codex";
  manager.groupsByScope[smScopeKey("/project")] = [{ id: "g", name: "A", sessionIds: ["abc123", draft.id] }];
  const item = buildViewModel().items.find(s => s.archived);
  const rt = getRuntime(tab.id);
  const remove = () => deleteManagedSession(item, "/project");
  const calls = [];
  state.initialized = true;
  let persisted;
  api.saveState = async data => { persisted = data; };
  api.sessionStop = async () => {};
  api.deleteSession = async (...args) => { calls.push(args); throw Error("locked"); };
  rt.running = true;
  await remove();
  assert.equal(dialog, undefined);
  rt.running = false;
  const canceled = remove();
  assert.match(dialog.children[1].textContent, /Selected[\s\S]*无法撤销/);
  assert.equal(document.activeElement.textContent, "取消");
  keydown({ key: "Enter", preventDefault() {} });
  await canceled;
  assert.equal(calls.length, 0);
  const confirm = () => dialog.children[2].children[1].click();
  const failed = remove();
  confirm();
  await failed;
  assert.deepEqual(calls, [["/project", "abc123"]]);
  assert.ok(state.sessionTabs.has(tab.id));
  assert.ok(manager.archivedIds.includes("abc123"));
  api.deleteSession = async (...args) => { calls.push(args); };
  const deleted = remove();
  confirm();
  await deleted;
  assert.equal(peekRuntime(tab.id), undefined);
  assert.equal(state.active.id, draft.id);
  assert.equal(JSON.stringify(buildPersisted()).includes("abc123"), false);
  assert.deepEqual(persisted, buildPersisted());
  const discard = deleteManagedSession(buildViewModel().items[0], "/project");
  confirm();
  await discard;
  assert.equal(calls.length, 2);
  assert.equal(buildViewModel().items.length, 0);
});

test("selective Codex import registers the project only after native history is saved", async t => {
  const vite = await createServer({
    configFile: false, server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  globalThis.localStorage = { getItem: () => null };
  globalThis.window = { setTimeout: () => 1, clearTimeout() {} };
  const load = name => vite.ssrLoadModule("/src/" + name + ".ts");
  const { api } = await load("backend");
  const { state } = await load("state");
  const { applyScannedImport, buildViewModel } = await load("sessions");
  state.sessionManager.managedSessionIds = ["existing"];
  const selected = [
    { id: "external", projectPath: "/project", title: "Native", mtime: 4, nativeCodex: true },
    { id: "archive", projectPath: "/project", title: "Archive", mtime: 3, nativeCodex: true, codexArchived: true },
    { id: "mixed", projectPath: "/project", title: "Studio", mtime: 2, source: "mixed" },
  ];
  const result = { sessions: [...selected, { id: "skip", nativeCodex: true }], scannedAt: 5, vscode: {} };
  api.importCodexSessions = async () => { throw new Error("missing rollout"); };
  await assert.rejects(applyScannedImport(selected, result), /missing rollout/);
  assert.deepEqual(state.sessionManager.managedSessionIds, ["existing"]);
  assert.equal(state.projects.length, 0);
  let imported, listed;
  api.importCodexSessions = async rows => { imported = rows; };
  api.listSessions = async (_, ids) => { listed = ids; return selected; };
  await applyScannedImport(selected, result);
  assert.deepEqual(imported, { external: "/project", archive: "/project" });
  assert.deepEqual(listed, ["existing", "external", "archive", "mixed"]);
  assert.equal(state.sessionScopePath, state.projects[0].path);
  assert.deepEqual(buildViewModel().items.map(s => [s.id, s.archived]), [
    ["external", false], ["archive", true], ["mixed", false],
  ]);
});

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
