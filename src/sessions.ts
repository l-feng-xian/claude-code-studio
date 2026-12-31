import { api } from "./backend";
import { ico } from "./icons";
import {
  activeSessionTab,
  basename,
  deletingSessions,
  emit,
  flushSave,
  isRuntimeBusy,
  managedSessionId,
  normalizePath,
  on,
  peekRuntime,
  projectById,
  releaseSession,
  rememberManagedSession,
  samePath,
  scheduleSave,
  smScopeKey,
  state,
  toast,
} from "./state";
import { activateTab, closeTab, newSession, openSessionFromHistory } from "./tabs";
import type {
  HistorySession,
  Project,
  ScannedSession,
  ScanSessionsResult,
  SessionGroup,
  SessionManagerState,
  SessionTab,
  VscodeImportResult,
} from "./types";
import { closePopover, confirmDialog, copyText, isPopoverOpen, openMenuAt, openPopover } from "./ui";

type StatusKey = "waiting" | "working" | "unread";
type DropKind = "group" | "ungrouped" | "archived";

interface ManagedSession {
  id: string;
  title: string;
  mtime: number;
  size: number;
  gitBranch?: string | null;
  archived: boolean;
  groupId: string | null;
  open: boolean;
  current: boolean;
  waiting: boolean;
  working: boolean;
  unreadActive: boolean;
  statuses: Set<StatusKey>;
  active: boolean;
  tabId?: string;
}

interface SessionsViewModel {
  scopePath: string;
  scopeKey: string;
  groups: SessionGroup[];
  items: ManagedSession[];
  counts: { active: number; waiting: number; working: number; unread: number };
  archivedCount: number;
}

interface CollapseState {
  ungrouped?: boolean;
  archived?: boolean;
  manager?: boolean;
}

const ui = {
  query: "",
  searchOpen: false,
  focusSearch: false,
  activeOnly: false,
  statusFilters: new Set<StatusKey>(),
  collapsed: {} as Record<string, CollapseState>,
  renamingSessionId: null as string | null,
  renamingGroupId: null as string | null,
  newGroupId: null as string | null,
  dragSessionId: null as string | null,
  importing: false,
  managerCollapsed: false,
};

let inited = false;
let viewEl: HTMLElement | null = null;
let loadedScope: { path: string; scopeKey: string; at: number; sessions: HistorySession[] } | null = null;
let loading = false;
let loadError: string | null = null;
let loadToken = 0;
let refreshTimer: number | undefined;
/** Set when the user manually picks a scope; suppresses automatic scope healing for that scope. */
let lastExplicitScope: string | null = null;

/* ------------------------------------------------------------------ */
/* Public lifecycle                                                    */
/* ------------------------------------------------------------------ */

export function initSessionsView(): void {
  if (inited) return;
  inited = true;
  viewEl = document.getElementById("sessions-view");
  if (!viewEl) return;

  on("sidebar-mode", (p) => {
    if (p?.mode === "sessions") handleSidebarMode("sessions");
  });
  on("session-created", ({ path }) => {
    resetFilters();
    ui.managerCollapsed = false;
    getCollapse(smScopeKey(path)).ungrouped = false;
  });
  on("tabs", () => {
    if (state.sidebarMode === "sessions") {
      render();
      if (loadedScope && loadedScope.scopeKey === smScopeKey(resolveScopePath() || "")) {
        // New sessions show up on disk shortly after their first turn; refresh lazily.
        if (!loadedScope.sessions.length) refreshSessionsSoon();
      }
    }
  });
  on("session-running", () => {
    if (state.sidebarMode === "sessions") render();
  });
  on("session-permissions", () => {
    if (state.sidebarMode === "sessions") render();
  });
  // Usage and model metadata do not affect rows. Titles arrive via "tabs".
  on("sessions-refresh", () => {
    // A first turn can finish and its tab close within the cache window.
    if (loadedScope) loadedScope.at = 0;
    if (state.sidebarMode === "sessions") {
      void refreshSessions(false, false);
    }
  });
  on("sidebar", () => {
    if (state.sidebarMode === "sessions") {
      const scope = resolveScopePath();
      if (!scope || !loadedScope || loadedScope.scopeKey !== smScopeKey(scope)) void refreshSessions(false, true);
    }
  });
  if (state.sidebarMode === "sessions") handleSidebarMode("sessions");
}

export function handleSidebarMode(mode: "projects" | "sessions"): void {
  if (!inited) return;
  if (mode !== "sessions") {
    closeSessionsMenu();
    setListRenderer(null);
    viewEl?.replaceChildren();
    return;
  }
  const scope = resolveScopePath();
  if (!scope) {
    loadedScope = null;
    render();
    return;
  }
  // If the current scope holds none of the imported sessions (for example after
  // adding/browsing another project), bring the imported sessions back into view.
  const managed = sm().managedSessionIds;
  if (Array.isArray(managed) && managed.length > 0) {
    const candidate = findCandidateScope(scope);
    if (candidate) {
      const mappedHere = managed.some((id) => {
        const p = projectPathForManaged(id);
        return !!p && samePath(p, scope);
      });
      const mappedAnywhere = managed.some((id) => !!projectPathForManaged(id));
      // Only auto-heal when we can prove the current scope owns no managed session
      // and the scope wasn't explicitly picked from the scope menu in this session.
      if (!mappedHere && mappedAnywhere && lastExplicitScope !== scope) {
        state.sessionScopePath = candidate.path;
        scheduleSave();
        emit("sidebar");
      }
    }
  }
  const effective = resolveScopePath() || scope;
  const key = smScopeKey(effective);
  if (!loadedScope || loadedScope.scopeKey !== key) {
    void refreshSessions(true, true);
    return;
  }
  render();
  if (Date.now() - loadedScope.at > 1500) void refreshSessions(false, false);
}

function refreshSessionsSoon(): void {
  if (refreshTimer) window.clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => {
    refreshTimer = undefined;
    if (state.sidebarMode === "sessions") void refreshSessions(false, false);
  }, 900);
}

function closeSessionsMenu(): void {
  closePopover();
}

/* ------------------------------------------------------------------ */
/* Scope + projects                                                    */
/* ------------------------------------------------------------------ */

function resolveScopePath(): string | null {
  if (state.sessionScopePath) return state.sessionScopePath;
  const active = activeSessionTab();
  const p = projectById(active?.projectId) || projectById(state.activeProjectId) || state.projects[0];
  return p?.path ?? null;
}

function ensureProjectForPath(rawPath: string, opts: { activate?: boolean } = {}): Project | null {
  const path = normalizePath(rawPath);
  if (!path) return null;
  const existing = state.projects.find((p) => samePath(p.path, path));
  if (existing) return existing;
  const project: Project = {
    id: `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    path,
    name: basename(path) || path,
    expanded: false,
    addedAt: Date.now(),
  };
  state.projects.push(project);
  if (opts.activate) state.activeProjectId = project.id;
  scheduleSave();
  emit("sidebar", { action: "rerender" });
  return project;
}

/** Project path for a managed session, from stored mapping or an open tab. */
function projectPathForManaged(sessionId: string): string | null {
  const mapped = sm().sessionProjects?.[sessionId];
  if (mapped) return mapped;
  for (const tab of state.sessionTabs.values()) {
    if (managedSessionId(tab) === sessionId) {
      const p = projectById(tab.projectId);
      if (p) return p.path;
    }
  }
  return null;
}

/** Find another project that owns imported sessions (used to keep imported sessions from looking lost). */
function findCandidateScope(currentScope: string | null): { path: string; name: string; count: number } | null {
  const managed = sm().managedSessionIds;
  if (!Array.isArray(managed) || !managed.length) return null;
  const counts = new Map<string, { path: string; count: number }>();
  for (const id of managed) {
    const p = projectPathForManaged(id);
    if (!p) continue;
    if (currentScope && samePath(p, currentScope)) continue;
    const key = smScopeKey(p);
    const cur = counts.get(key);
    if (cur) cur.count++;
    else counts.set(key, { path: p, count: 1 });
  }
  let best: { path: string; count: number } | null = null;
  for (const c of counts.values()) {
    if (!best || c.count > best.count) best = c;
  }
  if (!best) return null;
  // Prefer the canonical path from the project list when present.
  const project = state.projects.find((pr) => samePath(pr.path, best!.path));
  const path = project?.path || best.path;
  return { path, name: project?.name || basename(path), count: best.count };
}

function setScope(path: string): void {
  const normalized = normalizePath(path);
  lastExplicitScope = normalized;
  state.sessionScopePath = normalized;
  const project = state.projects.find((p) => samePath(p.path, normalized));
  if (project) state.activeProjectId = project.id;
  resetFilters();
  scheduleSave();
  emit("sidebar");
  void refreshSessions(true, true);
}

function resetFilters(): void {
  ui.query = "";
  ui.searchOpen = false;
  ui.activeOnly = false;
  ui.statusFilters.clear();
  ui.renamingSessionId = null;
  ui.renamingGroupId = null;
  ui.newGroupId = null;
}

/* ------------------------------------------------------------------ */
/* Loading sessions for the current scope                              */
/* ------------------------------------------------------------------ */

async function refreshSessions(force = false, showLoading = false): Promise<void> {
  const scopePath = resolveScopePath();
  if (!scopePath) {
    loadedScope = null;
    loading = false;
    render();
    return;
  }
  const key = smScopeKey(scopePath);
  const cached = loadedScope && loadedScope.scopeKey === key ? loadedScope : null;
  if (!force && cached && Date.now() - cached.at < 1500) {
    render();
    return;
  }
  const token = ++loadToken;
  loading = true;
  loadError = null;
  if (!cached || showLoading) render();
  try {
    const sessions = await api.listSessions(scopePath, sm().managedSessionIds);
    if (token !== loadToken) return;
    const clean = sessions.map((s) => ({ ...s, title: s.title || "新会话" }));
    clean.sort((a, b) => b.mtime - a.mtime);
    loadedScope = { path: scopePath, scopeKey: key, at: Date.now(), sessions: clean };
    loading = false;
    if (state.sidebarMode === "sessions" && smScopeKey(resolveScopePath() || "") === key) render();
  } catch (err) {
    if (token !== loadToken) return;
    loading = false;
    loadError = err instanceof Error ? err.message : String(err);
    if (state.sidebarMode === "sessions") render();
  }
}

/* ------------------------------------------------------------------ */
/* VS Code import                                                      */
/* ------------------------------------------------------------------ */

/** Merge VS Code's archived / open / unread / group metadata (never writes to VS Code). */
function mergeVscodeMetadata(res: VscodeImportResult): void {
  const manager = state.sessionManager;
  if (Array.isArray(res.userDirs) && res.userDirs.length) manager.vscodeUserDirs = res.userDirs;
  const archived = new Set(manager.archivedIds);
  for (const id of res.archivedIds || []) archived.add(id);
  manager.archivedIds = [...archived];
  for (const ws of res.workspaces || []) {
    if (!ws.root) continue;
    const key = smScopeKey(ws.root);
    for (const id of ws.openIds || []) {
      if (!manager.vscodeOpenIds.includes(id)) manager.vscodeOpenIds.push(id);
    }
    for (const [id, t] of Object.entries(ws.openTitles || {})) {
      if (typeof t === "string" && t.trim()) manager.vscodeTitles[id] = t.trim();
    }
    for (const id of ws.unreadIds || []) {
      if (!manager.unreadIds.includes(id)) manager.unreadIds.push(id);
    }
    if (Array.isArray(ws.groups) && ws.groups.length) {
      manager.groupsByScope[key] = ws.groups
        .filter((g) => g && g.id)
        .map((g) => ({
          id: String(g.id),
          name: String(g.name || "New group"),
          collapsed: !!g.collapsed,
          sessionIds: Array.isArray(g.sessionIds) ? g.sessionIds.map(String) : [],
        }));
    }
  }
  manager.importedFromVscode = true;
  manager.importedAt = Date.now();
}

/* ------------------------------------------------------------------ */
/* Metadata helpers                                                    */
/* ------------------------------------------------------------------ */

function sm(): SessionManagerState {
  return state.sessionManager;
}

function scopeGroups(scopeKey: string): SessionGroup[] {
  const manager = sm();
  let groups = manager.groupsByScope[scopeKey];
  if (!groups) {
    groups = [];
  }
  return groups;
}

function ensureGroupsArray(scopeKey: string): SessionGroup[] {
  const manager = sm();
  if (!manager.groupsByScope[scopeKey]) manager.groupsByScope[scopeKey] = [];
  return manager.groupsByScope[scopeKey];
}

function getCollapse(scopeKey: string): CollapseState {
  if (!ui.collapsed[scopeKey]) ui.collapsed[scopeKey] = {};
  return ui.collapsed[scopeKey];
}

function formatAgeShort(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const m = Math.floor(diff / 60_000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d`;
  const mo = Math.floor(d / 30);
  if (mo < 12) return `${mo}mo`;
  return `${Math.floor(d / 365)}y`;
}

/* ------------------------------------------------------------------ */
/* View model                                                          */
/* ------------------------------------------------------------------ */

export function buildViewModel(): SessionsViewModel | null {
  const scopePath = resolveScopePath();
  if (!scopePath) return null;
  const scopeKey = smScopeKey(scopePath);
  const manager = sm();
  const groups = scopeGroups(scopeKey);
  const archivedSet = new Set(manager.archivedIds);
  const openVscode = new Set(manager.vscodeOpenIds);
  const unreadSet = new Set(manager.unreadIds);

  const tabBySid = new Map<string, SessionTab>();
  for (const tab of state.sessionTabs.values()) {
    const p = projectById(tab.projectId);
    if (p && samePath(p.path, scopePath)) tabBySid.set(managedSessionId(tab), tab);
  }
  const activeTab = activeSessionTab();

  const managed = manager.managedSessionIds;
  const managedSet = managed === null ? null : new Set(managed);
  const seen = new Set<string>();
  const all: HistorySession[] = [];
  if (loadedScope && loadedScope.scopeKey === scopeKey) {
    for (const s of loadedScope.sessions) {
      if (managedSet && !managedSet.has(s.id)) continue;
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      all.push(s);
    }
  }
  // Include sessions opened in this app even if their file is not in the scan yet.
  for (const [id, tab] of tabBySid) {
    if (!seen.has(id)) {
      all.push({ id, title: tab.title || "新会话", mtime: tab.updatedAt || Date.now(), size: 0, messages: 0 });
    }
  }
  all.sort((a, b) => b.mtime - a.mtime);

  const groupOf = new Map<string, string>();
  for (const g of groups) {
    for (const sid of g.sessionIds) {
      if (!groupOf.has(sid)) groupOf.set(sid, g.id);
    }
  }

  const counts = { active: 0, waiting: 0, working: 0, unread: 0 };
  const items: ManagedSession[] = all.map((s) => {
    const tab = tabBySid.get(s.id);
    const rt = tab ? peekRuntime(tab.id) : undefined;
    const waiting = !!rt?.permissions.some((p) => p.state === "pending" || p.state === "submitting");
    const working = !waiting && !!rt?.running;
    const open = !!tab || openVscode.has(s.id);
    const unreadActive = unreadSet.has(s.id) && !tab;
    const statuses = new Set<StatusKey>();
    if (waiting) statuses.add("waiting");
    if (working) statuses.add("working");
    if (unreadActive) statuses.add("unread");
    const archived = archivedSet.has(s.id);
    const active = waiting || working || unreadActive;
    if (!archived) {
      if (waiting) counts.waiting++;
      if (working) counts.working++;
      if (unreadActive) counts.unread++;
      if (active) counts.active++;
    }
    const title = manager.titles[s.id] || manager.vscodeTitles[s.id] || s.title || tab?.title || "新会话";
    return {
      id: s.id,
      title,
      mtime: s.mtime,
      size: s.size || 0,
      gitBranch: s.gitBranch,
      archived,
      groupId: archived ? null : groupOf.get(s.id) ?? null,
      open,
      current: !!tab && tab === activeTab,
      waiting,
      working,
      unreadActive,
      statuses,
      active,
      tabId: tab?.id,
    };
  });
  return {
    scopePath,
    scopeKey,
    groups,
    items,
    counts,
    archivedCount: items.filter((i) => i.archived).length,
  };
}

function itemMatches(it: ManagedSession, query: string): boolean {
  if (query) {
    const q = query.toLowerCase();
    if (!it.title.toLowerCase().includes(q) && !it.id.toLowerCase().includes(q)) return false;
  }
  if (ui.statusFilters.size > 0) {
    for (const s of ui.statusFilters) if (it.statuses.has(s)) return true;
    return false;
  }
  if (ui.activeOnly) return it.active;
  return true;
}

/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

function openManaged(item: ManagedSession, scopePath: string): void {
  const project = ensureProjectForPath(scopePath);
  if (!project) return;
  if (item.tabId) {
    activateTab({ kind: "session", id: item.tabId });
    return;
  }
  openSessionFromHistory(project.id, item.id, item.title);
}

function startNewSession(): void {
  const scopePath = resolveScopePath();
  if (!scopePath) {
    emit("sidebar", { action: "add-project" });
    return;
  }
  const project = ensureProjectForPath(scopePath, { activate: true });
  if (!project) return;
  state.activeProjectId = project.id;
  newSession(project.id);
}

function startRenameSession(id: string): void {
  ui.renamingSessionId = id;
  ui.renamingGroupId = null;
  render();
}

function commitSessionRename(id: string, raw: string): void {
  const title = raw.replace(/\s+/g, " ").trim();
  ui.renamingSessionId = null;
  if (title) {
    sm().titles[id] = title;
    // Keep an already-open tab in sync with the manager title.
    for (const tab of state.sessionTabs.values()) {
      if (managedSessionId(tab) === id) {
        tab.title = title;
        tab.customTitle = true;
        tab.updatedAt = Date.now();
        break;
      }
    }
    scheduleSave();
    emit("tabs");
    emit("session-meta");
  }
  render();
}

function archiveSession(id: string): void {
  const manager = sm();
  if (!manager.archivedIds.includes(id)) manager.archivedIds.push(id);
  scheduleSave();
  render();
}

export async function deleteManagedSession(item: ManagedSession, project: string): Promise<void> {
  const { id, title } = item;
  if (deletingSessions.has(id)) return;
  const matchingTabs = () => [...state.sessionTabs.values()].filter(tab => managedSessionId(tab) === id);
  const busy = () => matchingTabs().some(tab => {
    const rt = peekRuntime(tab.id);
    return rt && isRuntimeBusy(rt);
  });
  const blocked = "请先结束会话中的任务和审批，再删除会话";
  if (busy()) return toast(blocked);
  const draft = matchingTabs().find(tab => !tab.conversationId);
  const detail = draft
    ? "将关闭标签页并清除未发送的草稿。"
    : "将关闭相关标签页，并删除 Studio 历史和关联的 Claude Code、Codex 本地会话记录。其他客户端也将无法通过这些记录恢复会话。";
  const confirmed = await confirmDialog({
    title: "永久删除会话？",
    message: `「${title}」\n${project}${draft ? "" : "\nID  " + id}\n\n${detail}\n不会删除项目文件。此操作无法撤销。`,
    confirmText: "永久删除",
    danger: true,
  });
  if (!confirmed || deletingSessions.has(id)) return;
  if (busy()) return toast(blocked);
  if (draft && (draft.conversationId || state.sessionTabs.get(draft.id) !== draft)) {
    return toast("会话已变化，请重新选择");
  }
  deletingSessions.add(id);
  try {
    const tabs = matchingTabs();
    for (const tab of tabs) {
      const rt = peekRuntime(tab.id);
      if (rt?.processAlive) {
        rt.sleeping = true;
        await api.sessionStop(tab.id);
        rt.processAlive = rt.sendReady = false;
      }
    }
    if (!draft) await api.deleteSession(project, id);
    // Invalidate any in-flight list response, including legacy unfiltered lists.
    ++loadToken;
    loading = false;
    if (loadedScope) loadedScope.sessions = loadedScope.sessions.filter(s => s.id !== id);
    if (!draft) releaseSession(id);
    for (const tab of tabs) await closeTab({ kind: "session", id: tab.id });
    render();
    const saved = await flushSave();
    emit("sessions-refresh");
    if (saved) toast("会话已永久删除", "success");
    else {
      scheduleSave();
      toast("会话已移除，标签页和分组状态保存失败，正在重试", "error");
    }
  } catch (err) {
    toast("删除会话失败：" + (err instanceof Error ? err.message : String(err)), "error", 5000);
  } finally {
    deletingSessions.delete(id);
  }
}

function unarchiveSession(id: string): void {
  const manager = sm();
  manager.archivedIds = manager.archivedIds.filter((x) => x !== id);
  scheduleSave();
  render();
}

function unarchiveMany(ids: string[]): void {
  const set = new Set(ids);
  const manager = sm();
  manager.archivedIds = manager.archivedIds.filter((x) => !set.has(x));
  scheduleSave();
  render();
}

function setSessionGroup(sessionId: string, groupId: string | null): void {
  const vm = buildViewModel();
  if (!vm) return;
  const manager = sm();
  // Moving a session out of the archive implicitly unarchives it.
  if (manager.archivedIds.includes(sessionId)) {
    manager.archivedIds = manager.archivedIds.filter((x) => x !== sessionId);
  }
  const groups = ensureGroupsArray(vm.scopeKey);
  for (const g of groups) {
    g.sessionIds = g.sessionIds.filter((x) => x !== sessionId);
  }
  if (groupId) {
    const target = groups.find((g) => g.id === groupId);
    if (target) target.sessionIds.push(sessionId);
  }
  scheduleSave();
  render();
}

function startNewGroup(withSessionId?: string): void {
  const scope = resolveScopePath();
  if (!scope) return;
  const key = smScopeKey(scope);
  const groups = ensureGroupsArray(key);
  if (groups.length >= 30) {
    toast("分组数量已达上限（30 个）", "info", 2000);
    return;
  }
  const id = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `g-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const group: SessionGroup = { id, name: "New group", collapsed: false, sessionIds: [] };
  groups.push(group);
  if (withSessionId) {
    if (sm().archivedIds.includes(withSessionId)) {
      sm().archivedIds = sm().archivedIds.filter((x) => x !== withSessionId);
    }
    for (const g of groups) {
      if (g.id !== id) g.sessionIds = g.sessionIds.filter((x) => x !== withSessionId);
    }
    group.sessionIds.push(withSessionId);
  }
  ui.renamingGroupId = id;
  ui.newGroupId = id;
  ui.renamingSessionId = null;
  ui.collapsed[key] = { ...getCollapse(key), ungrouped: false };
  scheduleSave();
  render();
}

function commitGroupRename(groupId: string, raw: string): void {
  const scope = resolveScopePath();
  if (!scope) return;
  const groups = ensureGroupsArray(smScopeKey(scope));
  const group = groups.find((g) => g.id === groupId);
  const name = raw.replace(/\s+/g, " ").trim();
  const isNew = ui.newGroupId === groupId;
  ui.renamingGroupId = null;
  ui.newGroupId = null;
  if (group) {
    if (!name) {
      if (isNew && group.sessionIds.length === 0) {
        groups.splice(groups.indexOf(group), 1);
      }
    } else {
      group.name = name.slice(0, 80);
    }
  }
  scheduleSave();
  render();
}

function cancelGroupRename(groupId: string): void {
  const scope = resolveScopePath();
  if (!scope) return;
  const groups = ensureGroupsArray(smScopeKey(scope));
  const group = groups.find((g) => g.id === groupId);
  if (ui.newGroupId === groupId && group && group.sessionIds.length === 0) {
    groups.splice(groups.indexOf(group), 1);
  }
  ui.renamingGroupId = null;
  ui.newGroupId = null;
  render();
}

async function deleteGroup(groupId: string): Promise<void> {
  const vm = buildViewModel();
  if (!vm) return;
  const group = vm.groups.find((g) => g.id === groupId);
  if (!group) return;
  const ok = await confirmDialog({
    title: "删除分组",
    message: `删除分组「${group.name}」？\n分组内的会话会回到 Ungrouped，不会被删除。`,
    confirmText: "删除分组",
    danger: true,
  });
  if (!ok) return;
  const groups = ensureGroupsArray(vm.scopeKey);
  const idx = groups.findIndex((g) => g.id === groupId);
  if (idx >= 0) groups.splice(idx, 1);
  scheduleSave();
  render();
}

function moveGroup(groupId: string, dir: -1 | 1): void {
  const vm = buildViewModel();
  if (!vm) return;
  const groups = ensureGroupsArray(vm.scopeKey);
  const idx = groups.findIndex((g) => g.id === groupId);
  const next = idx + dir;
  if (idx < 0 || next < 0 || next >= groups.length) return;
  const [g] = groups.splice(idx, 1);
  groups.splice(next, 0, g);
  scheduleSave();
  render();
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function iconButton(icon: string, title: string, cls = ""): HTMLButtonElement {
  const b = el("button", `icon-btn ${cls}`.trim());
  b.type = "button";
  b.title = title;
  b.setAttribute("aria-label", title);
  b.innerHTML = ico(icon);
  return b;
}

function render(): void {
  if (!inited || !viewEl) return;
  const scopePath = resolveScopePath();
  if (!scopePath) {
    renderNoScope();
    return;
  }
  const vm = buildViewModel();
  const scopeKey = smScopeKey(scopePath);
  const project = state.projects.find((p) => samePath(p.path, scopePath));
  const root = el("div", "sm");

  /* title row */
  const titleRow = el("div", "sm-title-row");
  const viewTitle = el("div", "sm-view-title");
  viewTitle.innerHTML = `<span class="sm-view-ico">${ico("spark")}</span>`;
  viewTitle.appendChild(el("span", "", "会话管理"));
  const titleActions = el("div", "sm-title-actions");
  const scanBtn = iconButton("scan", "扫描本机会话，勾选后导入", "sm-icon-btn sm-import-btn sm-scan-btn");
  scanBtn.addEventListener("click", openScanModal);
  const refreshBtn = iconButton("refresh", "刷新会话列表", "sm-icon-btn");
  refreshBtn.addEventListener("click", () => void refreshSessions(true, true));
  titleActions.append(scanBtn, refreshBtn);
  titleRow.append(viewTitle, titleActions);
  root.appendChild(titleRow);

  /* scope row */
  const scopeRow = el("div", "sm-scope-row");
  const scopeBtn = el("button", "sm-scope-btn");
  scopeBtn.type = "button";
  scopeBtn.title = "切换会话范围（项目）";
  scopeBtn.innerHTML = `${ico("folderOpen")}<span class="sm-scope-name"></span>${ico("chevronDown", "sm-scope-caret")}`;
  (scopeBtn.querySelector(".sm-scope-name") as HTMLElement).textContent = project?.name || basename(scopePath);
  scopeBtn.addEventListener("click", () => openScopeMenu(scopeBtn, scopePath));
  const scopePathEl = el("span", "sm-scope-path", scopePath);
  scopePathEl.title = scopePath;
  scopeRow.append(scopeBtn, scopePathEl);
  root.appendChild(scopeRow);

  /* SESSION MANAGER section header */
  const sectionHead = el("button", "sm-manager-head");
  sectionHead.type = "button";
  sectionHead.innerHTML = `${ico("chevronRight", "sm-manager-chev")}<span class="sm-manager-label">Session manager</span>`;
  sectionHead.setAttribute("aria-expanded", ui.managerCollapsed ? "false" : "true");
  sectionHead.addEventListener("click", () => {
    ui.managerCollapsed = !ui.managerCollapsed;
    render();
  });
  root.appendChild(sectionHead);
  if (ui.managerCollapsed) {
    setListRenderer(null);
    viewEl.replaceChildren(root);
    return;
  }

  const body = el("div", "sm-body");
  const newBtn = el("button", "sm-new-session");
  newBtn.type = "button";
  newBtn.innerHTML = `${ico("plus")}<span>New session</span>`;
  newBtn.addEventListener("click", startNewSession);
  body.appendChild(newBtn);
  body.appendChild(el("div", "sm-divider"));

  /* toolbar */
  const toolbar = el("div", "sm-toolbar");
  const filterBtn = el("button", "sm-tool-btn sm-filter-btn");
  filterBtn.type = "button";
  filterBtn.title = "Filter by status";
  filterBtn.setAttribute("aria-haspopup", "menu");
  filterBtn.innerHTML = `${ico("filter")}${ico("chevronDown", "sm-caret")}`;
  const activeToggle = el("button", "sm-tool-btn sm-active-toggle");
  activeToggle.type = "button";
  activeToggle.title = "Show sessions that need input, are working, or are unread";
  const activeCount = vm?.counts.active ?? 0;
  activeToggle.innerHTML = `${ico("bolt")}<span>Active · ${activeCount}</span>`;
  const grow = el("div", "grow");
  const searchBtn = el("button", "sm-tool-btn sm-search-btn");
  searchBtn.type = "button";
  searchBtn.title = "Search sessions";
  searchBtn.innerHTML = ico("search");
  const newGroupBtn = el("button", "sm-tool-btn sm-new-group-btn");
  newGroupBtn.type = "button";
  newGroupBtn.title = "New group";
  newGroupBtn.innerHTML = `${ico("plus")}<span>New group</span>`;
  toolbar.append(filterBtn, activeToggle, grow, searchBtn, newGroupBtn);
  body.appendChild(toolbar);

  if (ui.searchOpen) {
    const searchRow = el("div", "sm-search-row");
    searchRow.innerHTML = ico("search", "sm-search-ico");
    const input = el("input", "sm-search-input") as HTMLInputElement;
    input.type = "text";
    input.placeholder = "Search sessions…";
    input.value = ui.query;
    input.spellcheck = false;
    const clear = iconButton("close", "Clear search", "sm-search-clear");
    clear.hidden = !ui.query;
    input.addEventListener("input", () => {
      ui.query = input.value;
      clear.hidden = !ui.query;
      renderList();
    });
    input.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Escape") {
        ev.preventDefault();
        ui.query = "";
        ui.searchOpen = false;
        render();
      }
    });
    clear.addEventListener("click", () => {
      ui.query = "";
      input.value = "";
      clear.hidden = true;
      renderList();
      input.focus();
    });
    searchRow.append(input, clear);
    body.appendChild(searchRow);
    if (ui.focusSearch) {
      ui.focusSearch = false;
      requestAnimationFrame(() => {
        input.focus();
        const len = input.value.length;
        try {
          input.setSelectionRange(len, len);
        } catch {
          /* ignore */
        }
      });
    }
  }

  const list = el("div", "sm-list");
  list.dataset.scope = scopeKey;
  body.appendChild(list);
  root.appendChild(body);
  viewEl.replaceChildren(root);

  /* toolbar state */
  const syncToolbar = () => {
    activeToggle.classList.toggle("on", ui.activeOnly);
    activeToggle.setAttribute("aria-pressed", ui.activeOnly ? "true" : "false");
    const activeFilters = ui.statusFilters.size;
    filterBtn.classList.toggle("on", activeFilters > 0);
    filterBtn.title = activeFilters > 0 ? `Filter by status, ${activeFilters} selected` : "Filter by status";
    searchBtn.classList.toggle("on", ui.searchOpen || !!ui.query);
  };
  syncToolbar();

  activeToggle.addEventListener("click", () => {
    ui.activeOnly = !ui.activeOnly;
    syncToolbar();
    renderList();
  });
  searchBtn.addEventListener("click", () => {
    if (ui.searchOpen && !ui.query) {
      ui.searchOpen = false;
      render();
    } else {
      ui.searchOpen = true;
      ui.focusSearch = true;
      render();
    }
  });
  newGroupBtn.addEventListener("click", () => startNewGroup());
  filterBtn.addEventListener("click", () => {
    if (ui.searchOpen) {
      // no-op; popover closes itself on outside click
    }
    openFilterMenu(filterBtn, syncToolbar);
  });

  // Bind the list renderer to this freshly created container.
  const drawList = (fresh: SessionsViewModel | null) => {
    if (!fresh) {
      list.replaceChildren(renderEmptyState("no-scope"));
      return;
    }
    if (!fresh.items.length && loading && (!loadedScope || loadedScope.scopeKey !== fresh.scopeKey)) {
      const loadingEl = el("div", "sm-loading");
      loadingEl.innerHTML = `${ico("activityLines")}<div>Loading sessions…</div>`;
      list.replaceChildren(loadingEl);
      return;
    }
    if (loadError) {
      const err = el("div", "sm-empty");
      err.appendChild(el("div", "sm-empty-title", "Could not load sessions"));
      err.appendChild(el("div", "sm-empty-sub", loadError));
      const retry = el("button", "btn btn-ghost", "Retry");
      retry.addEventListener("click", () => void refreshSessions(true, true));
      err.appendChild(retry);
      if (fresh.items.length) {
        renderListInto(list, fresh);
        list.appendChild(err);
      } else list.replaceChildren(err);
      return;
    }
    renderListInto(list, fresh);
  };
  setListRenderer(() => drawList(buildViewModel()));
  drawList(vm);
}

function renderNoScope(): void {
  if (!viewEl) return;
  setListRenderer(null);
  const root = el("div", "sm");
  const titleRow = el("div", "sm-title-row");
  const viewTitle = el("div", "sm-view-title");
  viewTitle.innerHTML = `<span class="sm-view-ico">${ico("spark")}</span>`;
  viewTitle.appendChild(el("span", "", "会话管理"));
  const actions = el("div", "sm-title-actions");
  const scanBtn = iconButton("scan", "扫描本机会话，勾选后导入", "sm-icon-btn sm-import-btn sm-scan-btn");
  scanBtn.addEventListener("click", openScanModal);
  actions.appendChild(scanBtn);
  titleRow.append(viewTitle, actions);
  root.appendChild(titleRow);
  const list = el("div", "sm-list");
  list.appendChild(renderEmptyState("no-scope"));
  root.appendChild(list);
  viewEl.replaceChildren(root);
}

function renderOtherScopeEmpty(other: { path: string; name: string; count: number }): HTMLElement {
  const wrap = el("div", "sm-empty");
  wrap.appendChild(el("div", "sm-empty-title", "当前项目没有已导入的会话"));
  wrap.appendChild(el("div", "sm-empty-sub", `其他项目还有 ${other.count} 个已导入的会话。切换项目范围即可查看，或扫描更多本机会话。`));
  const actions = el("div", "sm-empty-actions");
  const go = el("button", "btn btn-primary");
  go.innerHTML = `${ico("folderOpen")}<span>查看 ${other.name}</span>`;
  go.title = other.path;
  go.addEventListener("click", () => setScope(other.path));
  const scanBtn = el("button", "btn btn-ghost sm-scan-cta");
  scanBtn.innerHTML = `${ico("scan")}<span>扫描本机会话</span>`;
  scanBtn.addEventListener("click", openScanModal);
  actions.append(go, scanBtn);
  wrap.appendChild(actions);
  return wrap;
}

function renderEmptyState(kind: "no-scope" | "empty"): HTMLElement {
  const wrap = el("div", "sm-empty");
  if (kind === "no-scope") {
    wrap.appendChild(el("div", "sm-empty-title", "No project selected"));
    wrap.appendChild(el("div", "sm-empty-sub", "添加一个项目，或直接扫描本机已有的会话，勾选后导入并自动加入对应项目。"));
    const actions = el("div", "sm-empty-actions");
    const addBtn = el("button", "btn btn-primary");
    addBtn.innerHTML = `${ico("folderPlus")}<span>添加项目文件夹</span>`;
    addBtn.addEventListener("click", () => emit("sidebar", { action: "add-project" }));
    const scanBtn = el("button", "btn btn-ghost sm-scan-cta");
    scanBtn.innerHTML = `${ico("scan")}<span>扫描本机会话</span>`;
    scanBtn.addEventListener("click", openScanModal);
    actions.append(addBtn, scanBtn);
    wrap.appendChild(actions);
    return wrap;
  }
  wrap.appendChild(el("div", "sm-empty-title", "No sessions yet"));
  wrap.appendChild(el("div", "sm-empty-sub", "新建的会话会自动出现在这里。也可以扫描并导入本机已有的会话。"));
  const actions = el("div", "sm-empty-actions");
  const newBtn = el("button", "btn btn-primary");
  newBtn.innerHTML = `${ico("plus")}<span>New session</span>`;
  newBtn.addEventListener("click", startNewSession);
  const scanBtn = el("button", "btn btn-ghost sm-scan-cta");
  scanBtn.innerHTML = `${ico("scan")}<span>扫描本机会话</span>`;
  scanBtn.addEventListener("click", openScanModal);
  actions.append(newBtn, scanBtn);
  wrap.appendChild(actions);
  return wrap;
}

/* ----------------------------- list rendering ----------------------------- */

let currentListRenderer: (() => void) | null = null;

function renderList(): void {
  if (currentListRenderer) currentListRenderer();
}

function setListRenderer(fn: (() => void) | null): void {
  currentListRenderer = fn;
}

function renderListInto(list: HTMLElement, vm: SessionsViewModel, hooks: { afterRender?: () => void } = {}): void {
  const query = ui.query.trim();
  const filtering = !!query || ui.activeOnly || ui.statusFilters.size > 0;

  const visible = vm.items.filter((it) => itemMatches(it, query));
  const unarchived = visible.filter((it) => !it.archived);
  const archived = visible.filter((it) => it.archived);
  const byGroup = new Map<string, ManagedSession[]>();
  const ungrouped: ManagedSession[] = [];
  for (const it of unarchived) {
    if (it.groupId && vm.groups.some((g) => g.id === it.groupId)) {
      const arr = byGroup.get(it.groupId) || [];
      arr.push(it);
      byGroup.set(it.groupId, arr);
    } else {
      ungrouped.push(it);
    }
  }

  const frag = document.createDocumentFragment();
  let sectionsRendered = 0;

  // Custom groups
  for (const g of vm.groups) {
    const items = byGroup.get(g.id) || [];
    if (filtering && items.length === 0) continue;
    sectionsRendered++;
    frag.appendChild(renderGroupSection(vm, g, items));
  }

  // Ungrouped
  if (ungrouped.length > 0 || (!filtering && vm.groups.length === 0 && vm.items.some((i) => !i.archived))) {
    sectionsRendered++;
    frag.appendChild(renderUngroupedSection(vm, ungrouped));
  }

  // Archived
  if (archived.length > 0) {
    sectionsRendered++;
    frag.appendChild(renderArchivedSection(vm, archived));
  }

  if (sectionsRendered === 0) {
    if (vm.items.length === 0 && vm.groups.length === 0) {
      const other = findCandidateScope(vm.scopePath);
      if (other) frag.appendChild(renderOtherScopeEmpty(other));
      else frag.appendChild(renderEmptyState("empty"));
    } else if (filtering) {
      const empty = el("div", "sm-empty sm-empty-filtered");
      empty.appendChild(el("div", "sm-empty-title", "No sessions found"));
      empty.appendChild(el("div", "sm-empty-sub", "Try a different search or clear the status filters."));
      const clear = el("button", "btn btn-ghost", "Clear filters");
      clear.addEventListener("click", () => {
        ui.query = "";
        ui.activeOnly = false;
        ui.statusFilters.clear();
        render();
      });
      empty.appendChild(clear);
      frag.appendChild(empty);
    } else {
      frag.appendChild(renderEmptyState("empty"));
    }
  }

  list.replaceChildren(frag);
  hooks.afterRender?.();

  // Focus inline editors after the DOM is attached.
  requestAnimationFrame(() => {
    const rename = list.querySelector<HTMLInputElement>(".sm-rename-input");
    if (rename) {
      rename.focus();
      rename.select();
      return;
    }
    const groupRename = list.querySelector<HTMLInputElement>(".sm-group-rename");
    if (groupRename) {
      groupRename.focus();
      groupRename.select();
    }
  });
}

function makeSection(opts: { kind: DropKind; groupId?: string; title?: string; count: number; collapsed: boolean; className?: string }): {
  section: HTMLElement;
  rows: HTMLElement;
  head: HTMLElement;
} {
  const section = el("div", `sm-section ${opts.className || ""}`.trim());
  section.dataset.drop = opts.kind;
  if (opts.groupId) section.dataset.groupId = opts.groupId;
  const head = el("div", "sm-section-head");
  head.tabIndex = 0;
  const rows = el("div", "sm-rows");
  rows.hidden = opts.collapsed;
  section.append(head, rows);
  attachDropTarget(section, opts.kind, opts.groupId || null);
  return { section, rows, head };
}

function makeHeadContent(head: HTMLElement, title: string | HTMLElement, count: number, collapsed: boolean): { nameEl: HTMLElement; countEl: HTMLElement } {
  const chev = el("span", `sm-chev${collapsed ? "" : " open"}`);
  chev.innerHTML = ico("chevronRight");
  const nameEl = el("span", "sm-section-name");
  if (typeof title === "string") nameEl.textContent = title;
  else nameEl.appendChild(title);
  const countEl = el("span", "sm-count", String(count));
  head.append(chev, nameEl, countEl);
  return { nameEl, countEl };
}

function renderGroupSection(vm: SessionsViewModel, group: SessionGroup, items: ManagedSession[]): HTMLElement {
  const { section, rows, head } = makeSection({ kind: "group", groupId: group.id, count: items.length, collapsed: group.collapsed, className: "sm-group" });
  const isRenaming = ui.renamingGroupId === group.id;
  let nameEl: HTMLElement;
  let countEl: HTMLElement;
  if (isRenaming) {
    const chev = el("span", `sm-chev${group.collapsed ? "" : " open"}`);
    chev.innerHTML = ico("chevronRight");
    const input = el("input", "sm-group-rename") as HTMLInputElement;
    input.type = "text";
    input.value = group.name;
    input.maxLength = 80;
    input.spellcheck = false;
    input.addEventListener("click", (ev) => ev.stopPropagation());
    input.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Enter") {
        ev.preventDefault();
        commitGroupRename(group.id, input.value);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        cancelGroupRename(group.id);
      }
    });
    input.addEventListener("blur", () => {
      if (ui.renamingGroupId === group.id) commitGroupRename(group.id, input.value);
    });
    countEl = el("span", "sm-count", String(items.length));
    nameEl = input;
    head.append(chev, input, countEl);
  } else {
    const res = makeHeadContent(head, group.name, items.length, group.collapsed);
    nameEl = res.nameEl;
    countEl = res.countEl;
    const actions = el("span", "sm-head-actions");
    const renameBtn = iconButton("edit", "重命名分组", "sm-ghost-btn");
    renameBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      ui.renamingGroupId = group.id;
      ui.newGroupId = null;
      ui.renamingSessionId = null;
      render();
    });
    const delBtn = iconButton("trash", "删除分组", "sm-ghost-btn");
    delBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void deleteGroup(group.id);
    });
    actions.append(renameBtn, delBtn);
    head.appendChild(actions);
    nameEl.title = group.name;
    nameEl.addEventListener("dblclick", (ev) => {
      ev.stopPropagation();
      ui.renamingGroupId = group.id;
      ui.newGroupId = null;
      render();
    });
  }
  const toggle = () => {
    if (ui.renamingGroupId === group.id) return;
    group.collapsed = !group.collapsed;
    scheduleSave();
    renderList();
  };
  head.addEventListener("click", (ev) => {
    if ((ev.target as HTMLElement).closest(".sm-head-actions")) return;
    toggle();
  });
  head.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      if ((ev.target as HTMLElement).closest("input,button")) return;
      ev.preventDefault();
      toggle();
    }
  });
  head.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    openGroupMenu(ev.clientX, ev.clientY, group);
  });

  if (!group.collapsed) {
    if (items.length === 0) {
      const hint = el("div", "sm-group-empty", "Drag sessions here");
      attachDropTarget(hint, "group", group.id);
      rows.appendChild(hint);
    } else {
      for (const it of items) rows.appendChild(renderRow(vm, it));
    }
  }
  return section;
}

function renderUngroupedSection(vm: SessionsViewModel, items: ManagedSession[]): HTMLElement {
  const collapse = getCollapse(vm.scopeKey);
  const collapsed = !!collapse.ungrouped;
  const { section, rows, head } = makeSection({ kind: "ungrouped", count: items.length, collapsed, className: "sm-ungrouped" });
  makeHeadContent(head, "Ungrouped", items.length, collapsed);
  const toggle = () => {
    collapse.ungrouped = !collapse.ungrouped;
    renderList();
  };
  head.addEventListener("click", toggle);
  head.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      toggle();
    }
  });
  if (!collapsed) {
    for (const it of items) rows.appendChild(renderRow(vm, it));
  }
  return section;
}

function renderArchivedSection(vm: SessionsViewModel, items: ManagedSession[]): HTMLElement {
  const collapse = getCollapse(vm.scopeKey);
  const collapsed = !!collapse.archived;
  const { section, rows, head } = makeSection({ kind: "archived", count: items.length, collapsed, className: "sm-archived" });
  makeHeadContent(head, "Archived sessions", items.length, collapsed);
  const actions = el("span", "sm-head-actions");
  const restore = iconButton("unarchive", "取消归档全部会话", "sm-ghost-btn");
  restore.addEventListener("click", (ev) => {
    ev.stopPropagation();
    unarchiveMany(vm.items.filter((i) => i.archived).map((i) => i.id));
  });
  actions.appendChild(restore);
  head.appendChild(actions);
  const toggle = () => {
    collapse.archived = !collapse.archived;
    renderList();
  };
  head.addEventListener("click", (ev) => {
    if ((ev.target as HTMLElement).closest(".sm-head-actions")) return;
    toggle();
  });
  head.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      toggle();
    }
  });
  if (!collapsed) {
    for (const it of items) rows.appendChild(renderRow(vm, it));
  }
  return section;
}

function renderRow(vm: SessionsViewModel, item: ManagedSession): HTMLElement {
  const isRenaming = ui.renamingSessionId === item.id;
  const row = el(
    "div",
    `sm-row${item.open ? " open" : ""}${item.current ? " current" : ""}${item.waiting ? " waiting" : ""}${item.working ? " working" : ""}${item.archived ? " archived" : ""}${item.unreadActive ? " unread" : ""}`,
  );
  row.dataset.id = item.id;
  row.setAttribute("role", "button");
  row.tabIndex = 0;
  row.title = item.id === item.tabId ? item.title : `${item.title}\n${item.id}`;

  const busy = item.waiting || item.working;
  const dot = el("span", busy ? "sm-activity" : "sm-dot");
  if (busy) dot.innerHTML = ico("activityLines");
  row.appendChild(dot);

  if (isRenaming) {
    const input = el("input", "sm-rename-input") as HTMLInputElement;
    input.type = "text";
    input.value = item.title;
    input.maxLength = 120;
    input.spellcheck = false;
    input.addEventListener("click", (ev) => ev.stopPropagation());
    input.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Enter") {
        ev.preventDefault();
        commitSessionRename(item.id, input.value);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        ui.renamingSessionId = null;
        render();
      }
    });
    input.addEventListener("blur", () => {
      if (ui.renamingSessionId === item.id) commitSessionRename(item.id, input.value);
    });
    row.appendChild(input);
    row.classList.add("renaming");
    return row;
  }

  const title = el("span", "sm-title-text");
  appendHighlighted(title, item.title, ui.query.trim());
  row.appendChild(title);
  row.appendChild(el("span", "sm-age", formatAgeShort(item.mtime)));

  const actions = el("span", "sm-row-actions");
  const renameBtn = iconButton("edit", "重命名会话", "sm-row-btn");
  renameBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    startRenameSession(item.id);
  });
  if (item.archived) {
    const unarchive = iconButton("unarchive", "取消归档", "sm-row-btn");
    unarchive.addEventListener("click", (ev) => {
      ev.stopPropagation();
      unarchiveSession(item.id);
    });
    actions.append(renameBtn, unarchive);
  } else {
    const archive = iconButton("archive", "归档会话", "sm-row-btn");
    archive.addEventListener("click", (ev) => {
      ev.stopPropagation();
      archiveSession(item.id);
    });
    actions.append(renameBtn, archive);
  }
  const remove = iconButton("trash", "删除会话", "sm-row-btn sm-delete");
  remove.addEventListener("click", (ev) => {
    ev.stopPropagation();
    void deleteManagedSession(item, vm.scopePath);
  });
  actions.append(remove);
  row.appendChild(actions);

  row.addEventListener("click", (ev) => {
    if ((ev.target as HTMLElement).closest("button,input")) return;
    openManaged(item, vm.scopePath);
  });
  row.addEventListener("keydown", (ev) => {
    if (ev.target !== row) return;
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      openManaged(item, vm.scopePath);
    } else if (ev.key === "F2") {
      ev.preventDefault();
      startRenameSession(item.id);
    } else if (ev.key === "Delete" || ev.key === "Backspace") {
      if (!item.archived) {
        ev.preventDefault();
        archiveSession(item.id);
      }
    }
  });
  row.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    openRowMenu(ev.clientX, ev.clientY, item, vm);
  });

  if (!item.archived) {
    row.draggable = true;
    row.addEventListener("dragstart", (ev) => {
      ui.dragSessionId = item.id;
      if (ev.dataTransfer) {
        ev.dataTransfer.effectAllowed = "move";
        ev.dataTransfer.setData("text/plain", item.id);
      }
      row.classList.add("dragging");
    });
    row.addEventListener("dragend", () => {
      ui.dragSessionId = null;
      row.classList.remove("dragging");
      clearDropHighlights();
    });
  }
  return row;
}

function appendHighlighted(target: HTMLElement, text: string, query: string): void {
  if (!query) {
    target.textContent = text;
    return;
  }
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  let from = 0;
  let idx = lower.indexOf(q, from);
  if (idx < 0) {
    target.textContent = text;
    return;
  }
  while (idx >= 0) {
    if (idx > from) target.appendChild(document.createTextNode(text.slice(from, idx)));
    const mark = document.createElement("mark");
    mark.textContent = text.slice(idx, idx + q.length);
    target.appendChild(mark);
    from = idx + q.length;
    idx = lower.indexOf(q, from);
  }
  if (from < text.length) target.appendChild(document.createTextNode(text.slice(from)));
}

/* ----------------------------- drag & drop ----------------------------- */

function clearDropHighlights(): void {
  viewEl?.querySelectorAll(".drop-target").forEach((n) => n.classList.remove("drop-target"));
}

function attachDropTarget(target: HTMLElement, kind: DropKind, groupId: string | null): void {
  target.addEventListener("dragover", (ev) => {
    if (!ui.dragSessionId) return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
    target.classList.add("drop-target");
  });
  target.addEventListener("dragleave", (ev) => {
    const related = ev.relatedTarget as Node | null;
    if (!related || !target.contains(related)) target.classList.remove("drop-target");
  });
  target.addEventListener("drop", (ev) => {
    const id = ui.dragSessionId;
    if (!id) return;
    ev.preventDefault();
    clearDropHighlights();
    ui.dragSessionId = null;
    if (kind === "archived") {
      archiveSession(id);
    } else if (kind === "ungrouped") {
      setSessionGroup(id, null);
    } else if (groupId) {
      setSessionGroup(id, groupId);
    }
  });
}

/* ----------------------------- menus ----------------------------- */

function menuButton(label: string, opts: { icon?: string; danger?: boolean; check?: boolean; hint?: string; onClick: () => void }): HTMLButtonElement {
  const b = el("button", `menu-item${opts.danger ? " danger" : ""}${opts.check ? " selected" : ""}`);
  b.type = "button";
  if (opts.icon) {
    const ic = el("span", "mi-icon");
    ic.innerHTML = ico(opts.icon);
    b.appendChild(ic);
  }
  const labelEl = el("span", "mi-label", label);
  b.appendChild(labelEl);
  if (opts.check) {
    const chk = el("span", "mi-check");
    chk.style.marginLeft = "auto";
    chk.innerHTML = ico("check");
    b.appendChild(chk);
  } else if (opts.hint) {
    b.appendChild(el("span", "mi-hint", opts.hint));
  }
  b.addEventListener("click", opts.onClick);
  return b;
}

function openScopeMenu(anchor: HTMLElement, currentScope: string): void {
  if (isPopoverOpen(anchor)) {
    closePopover();
    return;
  }
  const menu = el("div", "menu");
  const head = el("div", "menu-section", "会话范围（项目）");
  menu.appendChild(head);
  if (!state.projects.length) {
    menu.appendChild(el("div", "menu-section", "还没有项目"));
  }
  for (const p of state.projects) {
    const selected = samePath(p.path, currentScope);
    const btn = el("button", `menu-item${selected ? " selected" : ""}`);
    btn.type = "button";
    btn.title = p.path;
    const icon = el("span", "mi-icon");
    icon.innerHTML = ico("folderOpen");
    const body = el("span", "mi-body");
    const label = el("span", "mi-label", p.name);
    const desc = el("span", "mi-desc", p.path);
    body.append(label, desc);
    const chk = el("span", "mi-check");
    chk.innerHTML = selected ? ico("check") : "";
    btn.append(icon, body, chk);
    btn.addEventListener("click", () => {
      closePopover();
      if (!selected) setScope(p.path);
    });
    menu.appendChild(btn);
  }
  const sep = el("div", "menu-sep");
  menu.appendChild(sep);
  const imp = menuButton("扫描本机会话并勾选导入…", {
    icon: "scan",
    onClick: () => {
      closePopover();
      openScanModal();
    },
  });
  menu.appendChild(imp);
  const add = menuButton("添加项目文件夹…", {
    icon: "folderPlus",
    onClick: () => {
      closePopover();
      emit("sidebar", { action: "add-project" });
    },
  });
  menu.appendChild(add);
  openPopover(anchor, menu, { placement: "bottom", align: "start", width: 300 });
}

function openFilterMenu(anchor: HTMLElement, syncToolbar: () => void): void {
  if (isPopoverOpen(anchor)) {
    closePopover();
    return;
  }
  const vm = buildViewModel();
  const counts = vm?.counts ?? { active: 0, waiting: 0, working: 0, unread: 0 };
  const menu = el("div", "menu sm-filter-menu");
  const head = el("div", "menu-section", "Filter by status");
  menu.appendChild(head);
  const defs: Array<{ key: StatusKey; label: string; icon: string; count: number }> = [
    { key: "waiting", label: "Needs input", icon: "question", count: counts.waiting },
    { key: "working", label: "Working", icon: "spark", count: counts.working },
    { key: "unread", label: "Unread", icon: "eye", count: counts.unread },
  ];
  const rows: Array<{ key: StatusKey; el: HTMLElement; check: HTMLElement }> = [];
  for (const d of defs) {
    const btn = el("button", "menu-item sm-filter-item");
    btn.type = "button";
    const icon = el("span", "mi-icon");
    icon.innerHTML = ico(d.icon);
    const label = el("span", "mi-label", `${d.label} · ${d.count}`);
    const chk = el("span", "mi-check");
    chk.style.marginLeft = "auto";
    btn.append(icon, label, chk);
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (ui.statusFilters.has(d.key)) ui.statusFilters.delete(d.key);
      else ui.statusFilters.add(d.key);
      const active = ui.statusFilters.has(d.key);
      btn.classList.toggle("selected", active);
      chk.innerHTML = active ? ico("check") : "";
      syncToolbar();
      renderList();
    });
    if (ui.statusFilters.has(d.key)) {
      btn.classList.add("selected");
      chk.innerHTML = ico("check");
    }
    rows.push({ key: d.key, el: btn, check: chk });
    menu.appendChild(btn);
  }
  const sep = el("div", "menu-sep");
  menu.appendChild(sep);
  menu.appendChild(
    menuButton("Clear status filters", {
      icon: "close",
      onClick: () => {
        ui.statusFilters.clear();
        for (const r of rows) {
          r.el.classList.remove("selected");
          r.check.innerHTML = "";
        }
        syncToolbar();
        renderList();
      },
    }),
  );
  openPopover(anchor, menu, { placement: "bottom", align: "start", width: 230, className: "filter-popover" });
}

function openRowMenu(x: number, y: number, item: ManagedSession, vm: SessionsViewModel): void {
  const menu = el("div", "menu");
  menu.appendChild(menuButton(item.archived ? "打开会话" : item.tabId ? "切换到会话" : "继续会话", { icon: "spark", onClick: () => openManaged(item, vm.scopePath) }));
  menu.appendChild(
    menuButton("重命名", {
      icon: "edit",
      onClick: () => {
        startRenameSession(item.id);
      },
    }),
  );
  if (item.archived) {
    menu.appendChild(menuButton("取消归档", { icon: "unarchive", onClick: () => unarchiveSession(item.id) }));
  } else {
    menu.appendChild(menuButton("归档", { icon: "archive", onClick: () => archiveSession(item.id) }));
  }
  menu.appendChild(menuButton("删除会话", {
    icon: "trash", danger: true, onClick: () => void deleteManagedSession(item, vm.scopePath),
  }));
  if (!item.archived || item.id !== item.tabId) menu.appendChild(el("div", "menu-sep"));
  if (!item.archived) {
    if (vm.groups.length) {
      menu.appendChild(el("div", "menu-section", "Move to group"));
      for (const g of vm.groups) {
        menu.appendChild(
          menuButton(g.name, {
            icon: "folder",
            check: item.groupId === g.id,
            onClick: () => setSessionGroup(item.id, g.id),
          }),
        );
      }
      if (item.groupId) {
        menu.appendChild(menuButton("移出分组", { icon: "close", onClick: () => setSessionGroup(item.id, null) }));
      }
    }
    menu.appendChild(menuButton("用此会话新建分组", { icon: "folderPlus", onClick: () => startNewGroup(item.id) }));
  }
  if (item.id !== item.tabId) {
    if (!item.archived) menu.appendChild(el("div", "menu-sep"));
    menu.appendChild(menuButton("复制会话 ID", { icon: "copy", onClick: () => void copyText(item.id, "已复制会话 ID") }));
  }
  openMenuAt(x, y, menu, { width: 240 });
}

function openGroupMenu(x: number, y: number, group: SessionGroup): void {
  const menu = el("div", "menu");
  menu.appendChild(
    menuButton("Rename group", {
      icon: "edit",
      onClick: () => {
        ui.renamingGroupId = group.id;
        ui.newGroupId = null;
        ui.renamingSessionId = null;
        render();
      },
    }),
  );
  menu.appendChild(
    menuButton("New group", {
      icon: "plus",
      onClick: () => startNewGroup(),
    }),
  );
  menu.appendChild(
    menuButton("Move up", {
      icon: "arrowUp",
      onClick: () => moveGroup(group.id, -1),
    }),
  );
  menu.appendChild(
    menuButton("Move down", {
      icon: "chevronDown",
      onClick: () => moveGroup(group.id, 1),
    }),
  );
  menu.appendChild(el("div", "menu-sep"));
  menu.appendChild(
    menuButton("Delete group", {
      icon: "trash",
      danger: true,
      onClick: () => void deleteGroup(group.id),
    }),
  );
  openMenuAt(x, y, menu, { width: 210 });
}

/* ------------------------------------------------------------------ */
/* Scan local sessions + selective import                              */
/* ------------------------------------------------------------------ */

type ScanTab = "all" | "claude" | "codex" | "vscode-active" | "vscode-archived" | "unmanaged";

const scanSource = { claude: "Claude Code", codex: "Codex", mixed: "Claude Code + Codex", studio: "Studio" };

interface ScanUiState {
  loading: boolean;
  error: string | null;
  result: ScanSessionsResult | null;
  selected: Set<string>;
  query: string;
  tab: ScanTab;
  importing: boolean;
  vscodeArchived: Set<string>;
  vscodeOpen: Set<string>;
  vscodeTitles: Record<string, string>;
}

interface ScanGroup {
  key: string;
  projectPath: string;
  projectName: string;
  sessions: ScannedSession[];
}

let scanState: ScanUiState | null = null;
let scanOverlay: HTMLElement | null = null;
let scanGroupsEl: HTMLElement | null = null;
let scanFooterEl: HTMLElement | null = null;
let scanRefresh: (() => void) | null = null;
let scanKeyHandler: ((ev: KeyboardEvent) => void) | null = null;

function openScanModal(): void {
  closePopover();
  if (scanOverlay) return;
  scanState = {
    loading: true,
    error: null,
    result: null,
    selected: new Set<string>(),
    query: "",
    tab: "all",
    importing: false,
    vscodeArchived: new Set<string>(),
    vscodeOpen: new Set<string>(),
    vscodeTitles: {},
  };
  scanKeyHandler = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closeScanModal();
    }
  };
  document.addEventListener("keydown", scanKeyHandler, true);
  renderScanModal();
  const pending = scanState;
  void (async () => {
    try {
      const res = await api.scanLocalSessions();
      if (scanState !== pending) return;
      scanState.loading = false;
      scanState.result = res;
      const archived = new Set<string>(res.vscode?.archivedIds || []);
      const open = new Set<string>();
      const titles: Record<string, string> = {};
      for (const ws of res.vscode?.workspaces || []) {
        for (const id of ws.openIds || []) open.add(id);
        for (const [id, t] of Object.entries(ws.openTitles || {})) {
          if (typeof t === "string" && t.trim()) titles[id] = t.trim();
        }
      }
      scanState.vscodeArchived = archived;
      scanState.vscodeOpen = open;
      scanState.vscodeTitles = titles;
      renderScanModal();
    } catch (err) {
      if (scanState !== pending) return;
      scanState.loading = false;
      scanState.error = err instanceof Error ? err.message : String(err);
      renderScanModal();
    }
  })();
}

function closeScanModal(): void {
  if (scanState?.importing) return;
  if (scanKeyHandler) document.removeEventListener("keydown", scanKeyHandler, true);
  scanKeyHandler = null;
  scanOverlay?.remove();
  scanOverlay = null;
  scanGroupsEl = null;
  scanFooterEl = null;
  scanRefresh = null;
  scanState = null;
}

function scanIsManaged(id: string): boolean {
  const managed = sm().managedSessionIds;
  return Array.isArray(managed) && managed.includes(id);
}

function scanTitle(s: ScannedSession): string {
  return scanState?.vscodeTitles[s.id] || s.title || `${scanSource[s.source]} 会话 ${s.id.slice(0, 8)}`;
}

function matchesScanTab(s: ScannedSession, tab: ScanTab, archived: Set<string>): boolean {
  const claude = s.source === "claude" || s.source === "mixed";
  switch (tab) {
    case "claude": return claude;
    case "codex": return s.source === "codex" || s.source === "mixed";
    case "vscode-active": return claude && !archived.has(s.id);
    case "vscode-archived": return archived.has(s.id);
    case "unmanaged": return !scanIsManaged(s.id);
    default: return true;
  }
}

function scanVisibleSessions(): ScannedSession[] {
  const st = scanState;
  if (!st?.result) return [];
  const q = st.query.trim().toLowerCase();
  return st.result.sessions.filter((s) => {
    if (!matchesScanTab(s, st.tab, st.vscodeArchived)) return false;
    if (q) {
      const hay = [scanTitle(s), s.projectName, s.projectPath, s.id, s.threadId, scanSource[s.source]].join("\n").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function scanGroups(): ScanGroup[] {
  const map = new Map<string, ScanGroup>();
  for (const s of scanVisibleSessions()) {
    const key = s.projectPath ? smScopeKey(s.projectPath) : `unknown:${s.encodedProject}`;
    let g = map.get(key);
    if (!g) {
      g = {
        key,
        projectPath: s.projectPath,
        projectName: s.projectPath ? s.projectName || basename(s.projectPath) : s.encodedProject || "未知项目",
        sessions: [],
      };
      map.set(key, g);
    }
    g.sessions.push(s);
  }
  const groups = [...map.values()];
  for (const g of groups) g.sessions.sort((a, b) => b.mtime - a.mtime);
  groups.sort((a, b) => (b.sessions[0]?.mtime || 0) - (a.sessions[0]?.mtime || 0));
  return groups;
}

function syncScanGroupCheck(section: HTMLElement, group: ScanGroup): void {
  const st = scanState;
  if (!st) return;
  const headCb = section.querySelector<HTMLInputElement>(".scan-group-head .scan-check");
  if (!headCb) return;
  const selectable = group.sessions.filter((s) => !!s.projectPath && !scanIsManaged(s.id));
  const selected = selectable.filter((s) => st.selected.has(s.id)).length;
  headCb.checked = selectable.length > 0 && selected === selectable.length;
  headCb.indeterminate = selected > 0 && selected < selectable.length;
  headCb.disabled = selectable.length === 0 || st.importing;
}

function renderScanRow(s: ScannedSession, group: ScanGroup, section: HTMLElement): HTMLElement {
  const st = scanState!;
  const managed = scanIsManaged(s.id);
  const selectable = !!s.projectPath && !managed && !st.importing;
  const row = el("label", `scan-row${managed ? " managed" : ""}${!s.projectPath ? " disabled" : ""}`);
  row.title = s.id;

  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.className = "scan-check scan-row-check";
  cb.dataset.id = s.id;
  cb.disabled = !selectable;
  cb.checked = managed || st.selected.has(s.id);
  cb.addEventListener("change", () => {
    if (cb.checked) st.selected.add(s.id);
    else st.selected.delete(s.id);
    syncScanGroupCheck(section, group);
    updateScanFooter();
  });
  row.appendChild(cb);

  const dot = el("span", `scan-dot${st.vscodeOpen.has(s.id) ? " open" : ""}${st.vscodeArchived.has(s.id) ? " archived" : ""}`);
  row.appendChild(dot);

  const main = el("span", "scan-main");
  main.appendChild(el("span", "scan-row-title", scanTitle(s)));
  const metaParts = [scanSource[s.source], formatAgeShort(s.mtime), s.id.slice(0, 8)];
  if (s.projectPath) metaParts.push(s.projectPath);
  else metaParts.push(s.encodedProject);
  main.appendChild(el("span", "scan-row-meta", metaParts.join(" · ")));
  row.appendChild(main);

  const tags = el("span", "scan-tags");
  if (managed) tags.appendChild(el("span", "scan-tag tag-imported", "已导入"));
  if (s.codexArchived) tags.appendChild(el("span", "scan-tag tag-archived", "Codex 归档"));
  if (st.vscodeArchived.has(s.id)) tags.appendChild(el("span", "scan-tag tag-archived", "VS Code 归档"));
  if (st.vscodeOpen.has(s.id)) tags.appendChild(el("span", "scan-tag tag-open", "VS Code 打开"));
  if (!s.projectPath) tags.appendChild(el("span", "scan-tag tag-warn", "缺少项目路径"));
  row.appendChild(tags);
  return row;
}

function renderScanGroups(): void {
  const st = scanState;
  const groupsEl = scanGroupsEl;
  if (!st || !groupsEl) return;
  const scrollTop = groupsEl.scrollTop;
  const groups = scanGroups();
  if (!groups.length) {
    const empty = el("div", "scan-state");
    const hasFilter = !!st.query.trim() || st.tab !== "all";
    empty.appendChild(el("div", "scan-state-title", hasFilter ? "没有匹配的会话" : "没有找到会话"));
    empty.appendChild(el("div", "scan-state-sub", hasFilter ? "换一个关键词，或切换到「全部」查看所有已扫描到的会话。" : "未找到本地 Claude Code、Codex 或 Studio 会话记录。"));
    if (hasFilter) {
      const reset = el("button", "btn btn-ghost", "清除搜索与筛选");
      reset.addEventListener("click", () => {
        st.query = "";
        st.tab = "all";
        renderScanModal();
      });
      empty.appendChild(reset);
    }
    groupsEl.replaceChildren(empty);
    updateScanFooter();
    return;
  }
  const frag = document.createDocumentFragment();
  for (const g of groups) {
    const section = el("div", "scan-group");
    section.dataset.group = g.key;
    const head = el("div", "scan-group-head");
    const selectable = g.sessions.filter((s) => !!s.projectPath && !scanIsManaged(s.id));
    const selectedCount = selectable.filter((s) => st.selected.has(s.id)).length;
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.className = "scan-check";
    cb.title = "选择 / 取消选择此项目的全部会话";
    cb.checked = selectable.length > 0 && selectedCount === selectable.length;
    cb.indeterminate = selectedCount > 0 && selectedCount < selectable.length;
    cb.disabled = selectable.length === 0 || st.importing;
    cb.addEventListener("change", () => {
      for (const s of selectable) {
        if (cb.checked) st.selected.add(s.id);
        else st.selected.delete(s.id);
      }
      section.querySelectorAll<HTMLInputElement>(".scan-row-check").forEach((rowCb) => {
        if (rowCb.dataset.id) rowCb.checked = st.selected.has(rowCb.dataset.id);
      });
      syncScanGroupCheck(section, g);
      updateScanFooter();
    });
    head.appendChild(cb);
    const ic = el("span", "scan-group-ico");
    ic.innerHTML = ico("folderOpen");
    head.appendChild(ic);
    const name = el("span", "scan-group-name", g.projectName);
    name.title = g.projectPath || g.projectName;
    head.appendChild(name);
    const pathEl = el("span", "scan-group-path", g.projectPath || "缺少项目路径");
    pathEl.title = g.projectPath || "";
    head.appendChild(pathEl);
    head.appendChild(el("span", "scan-group-count", String(g.sessions.length)));
    section.appendChild(head);
    const rows = el("div", "scan-rows");
    for (const s of g.sessions) rows.appendChild(renderScanRow(s, g, section));
    section.appendChild(rows);
    frag.appendChild(section);
  }
  groupsEl.replaceChildren(frag);
  groupsEl.scrollTop = scrollTop;
  updateScanFooter();
}

function updateScanFooter(): void {
  const st = scanState;
  const footer = scanFooterEl;
  if (!st || !footer) return;
  const visible = scanVisibleSessions();
  const selectableVisible = visible.filter((s) => !!s.projectPath && !scanIsManaged(s.id));
  const selectedVisibleCount = selectableVisible.filter((s) => st.selected.has(s.id)).length;
  const summary = footer.querySelector(".scan-summary");
  if (summary) {
    const total = st.result?.sessions.length ?? 0;
    summary.textContent = `已扫描 ${total} 个会话 · 当前筛选 ${visible.length} 个 · 已选 ${st.selected.size} 个`;
  }
  const importBtn = footer.querySelector<HTMLButtonElement>(".scan-import-btn");
  if (importBtn) {
    importBtn.disabled = st.selected.size === 0 || st.importing;
    importBtn.innerHTML = `${ico(st.importing ? "activityLines" : "check")}<span>${st.importing ? "正在导入…" : `导入所选会话 (${st.selected.size})`}</span>`;
  }
  const allBtn = footer.querySelector<HTMLButtonElement>(".scan-select-all");
  if (allBtn) {
    allBtn.disabled = st.importing || selectableVisible.length === 0;
    allBtn.textContent = selectableVisible.length > 0 && selectedVisibleCount === selectableVisible.length ? "取消全选当前筛选" : "全选当前筛选";
  }
}

function renderScanModal(): void {
  const st = scanState;
  if (!st) return;
  if (!scanOverlay) {
    scanOverlay = el("div", "scan-overlay");
    scanOverlay.addEventListener("pointerdown", (ev) => {
      if (ev.target === scanOverlay) closeScanModal();
    });
    document.getElementById("modal-root")!.appendChild(scanOverlay);
  }
  const card = el("div", "scan-modal");
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-modal", "true");
  card.setAttribute("aria-label", "扫描本机会话");

  const head = el("div", "scan-head");
  const titles = el("div", "scan-head-titles");
  titles.appendChild(el("div", "scan-title-main", "扫描本机会话"));
  titles.appendChild(
    el(
      "div",
      "scan-sub",
      st.loading ? "正在查找本机会话…" : "勾选想要导入的会话。导入后可在「会话管理」中打开、分组和归档；已导入的会话会标记「已导入」。",
    ),
  );
  const closeBtn = iconButton("close", "关闭", "scan-close");
  if (st.importing) closeBtn.disabled = true;
  closeBtn.addEventListener("click", closeScanModal);
  head.append(titles, closeBtn);
  card.appendChild(head);

  if (st.loading) {
    const body = el("div", "scan-state");
    body.innerHTML = `${ico("activityLines")}<div>正在扫描本机会话…</div><div class="scan-state-sub">读取本地 Claude Code、Codex、Studio 会话和 VS Code 元数据</div>`;
    card.appendChild(body);
  } else if (st.error) {
    const body = el("div", "scan-state");
    body.appendChild(el("div", "scan-state-title", "扫描失败"));
    body.appendChild(el("div", "scan-state-sub", st.error));
    const retry = el("button", "btn btn-primary", "重新扫描");
    retry.addEventListener("click", () => {
      closeScanModal();
      openScanModal();
    });
    body.appendChild(retry);
    card.appendChild(body);
  } else if (st.result) {
    const sessions = st.result.sessions;
    const toolbar = el("div", "scan-toolbar");
    const searchWrap = el("div", "scan-search");
    searchWrap.innerHTML = ico("search", "scan-search-ico");
    const input = document.createElement("input");
    input.type = "text";
    input.className = "scan-search-input";
    input.placeholder = "搜索会话标题、项目或会话 ID…";
    input.value = st.query;
    input.spellcheck = false;
    input.addEventListener("input", () => {
      st.query = input.value;
      scanRefresh?.();
    });
    searchWrap.appendChild(input);
    toolbar.appendChild(searchWrap);

    const chips = el("div", "scan-chips");
    const defs: Array<{ key: ScanTab; label: string }> = [
      { key: "all", label: "全部" },
      { key: "claude", label: "Claude Code" },
      { key: "codex", label: "Codex" },
      { key: "vscode-active", label: "VS Code 活跃" },
      { key: "vscode-archived", label: "VS Code 归档" },
      { key: "unmanaged", label: "未导入" },
    ];
    for (const d of defs) {
      const count = sessions.filter(s => matchesScanTab(s, d.key, st.vscodeArchived)).length;
      const b = el("button", `scan-chip${st.tab === d.key ? " active" : ""}`, `${d.label} · ${count}`);
      b.type = "button";
      b.addEventListener("click", () => {
        st.tab = d.key;
        renderScanModal();
      });
      chips.appendChild(b);
    }
    toolbar.appendChild(chips);
    card.appendChild(toolbar);

    const groupsEl = el("div", "scan-groups scroll");
    scanGroupsEl = groupsEl;
    card.appendChild(groupsEl);

    const footer = el("div", "scan-footer");
    scanFooterEl = footer;
    const left = el("div", "scan-footer-left");
    left.appendChild(el("span", "scan-summary", ""));
    const selectAll = el("button", "scan-link-btn scan-select-all", "全选当前筛选");
    selectAll.type = "button";
    selectAll.addEventListener("click", () => {
      const visible = scanVisibleSessions().filter((s) => !!s.projectPath && !scanIsManaged(s.id));
      const allSelected = visible.length > 0 && visible.every((s) => st.selected.has(s.id));
      for (const s of visible) {
        if (allSelected) st.selected.delete(s.id);
        else st.selected.add(s.id);
      }
      renderScanGroups();
    });
    left.appendChild(selectAll);
    const right = el("div", "scan-footer-right");
    const cancel = el("button", "btn btn-ghost", "取消");
    cancel.type = "button";
    cancel.addEventListener("click", closeScanModal);
    const importBtn = el("button", "btn btn-primary scan-import-btn");
    importBtn.type = "button";
    importBtn.addEventListener("click", () => void runScanImport());
    right.append(cancel, importBtn);
    footer.append(left, right);
    card.appendChild(footer);

    scanRefresh = () => renderScanGroups();
  }
  scanOverlay.replaceChildren(card);
  if (!st.loading && !st.error && st.result) renderScanGroups();
}

async function runScanImport(): Promise<void> {
  const st = scanState;
  if (!st?.result || st.importing) return;
  const selected = st.result.sessions.filter((s) => st.selected.has(s.id) && !!s.projectPath && !scanIsManaged(s.id));
  if (!selected.length) return;
  st.importing = true;
  scanGroupsEl?.querySelectorAll<HTMLInputElement>("input").forEach((i) => (i.disabled = true));
  updateScanFooter();
  try {
    await applyScannedImport(selected, st.result);
    st.importing = false;
    closeScanModal();
  } catch (err) {
    st.importing = false;
    if (scanGroupsEl) renderScanGroups();
    toast(`导入失败：${err instanceof Error ? err.message : String(err)}`, "error");
  }
}

export async function applyScannedImport(selected: ScannedSession[], result: ScanSessionsResult): Promise<void> {
  const native = selected.filter(s => s.nativeCodex);
  if (native.length) {
    await api.importCodexSessions(Object.fromEntries(native.map(s => [s.id, s.projectPath])));
  }
  const manager = state.sessionManager;
  const base = Array.isArray(manager.managedSessionIds) ? new Set(manager.managedSessionIds) : new Set<string>();
  if (!manager.sessionProjects) manager.sessionProjects = {};
  for (const s of selected) {
    base.add(s.id);
    if (s.codexArchived && !manager.archivedIds.includes(s.id)) manager.archivedIds.push(s.id);
    if (s.projectPath) manager.sessionProjects[s.id] = normalizePath(s.projectPath);
  }
  manager.managedSessionIds = [...base];
  // Importing for the first time can switch a legacy workspace to an explicit list.
  for (const tab of state.sessionTabs.values()) rememberManagedSession(tab);
  manager.scannedAt = result.scannedAt;
  if (result.vscode) mergeVscodeMetadata(result.vscode);
  else {
    manager.importedFromVscode = true;
    manager.importedAt = Date.now();
  }
  scheduleSave();

  // Make sure each selected session's project exists and choose the richest scope.
  const counts = new Map<string, { project: Project; n: number }>();
  for (const s of selected) {
    if (!s.projectPath) continue;
    const project = ensureProjectForPath(s.projectPath, { activate: false });
    if (!project) continue;
    const cur = counts.get(project.id);
    if (cur) cur.n++;
    else counts.set(project.id, { project, n: 1 });
  }
  const curScope = resolveScopePath();
  let best: Project | null = null;
  let bestScore = -1;
  for (const c of counts.values()) {
    const score = c.n + (curScope && samePath(curScope, c.project.path) ? 0.5 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = c.project;
    }
  }
  if (best) {
    state.sessionScopePath = best.path;
    lastExplicitScope = null;
    if (!state.activeProjectId) state.activeProjectId = best.id;
  }
  state.sidebarMode = "sessions";
  ui.query = "";
  ui.activeOnly = false;
  ui.statusFilters.clear();
  ui.searchOpen = false;
  scheduleSave();
  emit("sidebar", { action: "rerender" });
  await refreshSessions(true, true);
  emit("sidebar-mode", { mode: "sessions" });
  toast(`已导入 ${selected.length} 个会话`, "success");
}

/* ------------------------------------------------------------------ */
/* Utilities exposed for debugging                                     */
/* ------------------------------------------------------------------ */

export function getLoadedSessionsSnapshot(): HistorySession[] {
  return loadedScope?.sessions ? [...loadedScope.sessions] : [];
}
