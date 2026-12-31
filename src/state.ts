import { api } from "./backend";
import type {
  CliInfo,
  Provider,
  DirEntry,
  FileTab,
  HudState,
  PersistedState,
  Project,
  SessionManagerState,
  SessionRuntime,
  SessionTab,
  TabRef,
} from "./types";

export const DEFAULT_TITLE = "新会话";
export const DEFAULT_SIDEBAR_WIDTH = 272;
export const IDLE_SLEEP_MS = 5 * 60 * 1000;

export interface AppState {
  projects: Project[];
  sessionTabs: Map<string, SessionTab>;
  fileTabs: Map<string, FileTab>;
  tabOrder: TabRef[];
  active: TabRef | null;
  sidebar: { collapsed: boolean; width: number };
  theme: "dark" | "light";
  activeProjectId: string | null;
  sidebarMode: "projects" | "sessions";
  sessionScopePath: string | null;
  sessionManager: SessionManagerState;
  cliInfo: CliInfo | null;
  updatingCli: Provider | null;
  dirCache: Map<string, DirEntry[]>;
  initialized: boolean;
}

export function defaultSessionManager(): SessionManagerState {
  return {
    importedFromVscode: false,
    importedAt: null,
    managedSessionIds: [],
    scannedAt: null,
    vscodeUserDirs: [],
    archivedIds: [],
    titles: {},
    vscodeOpenIds: [],
    vscodeTitles: {},
    unreadIds: [],
    groupsByScope: {},
    sessionProjects: {},
    sessionProviders: {},
  };
}

export const state: AppState = {
  projects: [],
  sessionTabs: new Map(),
  fileTabs: new Map(),
  tabOrder: [],
  active: null,
  sidebar: { collapsed: false, width: DEFAULT_SIDEBAR_WIDTH },
  theme: "dark",
  activeProjectId: null,
  sidebarMode: "projects",
  sessionScopePath: null,
  sessionManager: defaultSessionManager(),
  cliInfo: null,
  updatingCli: null,
  dirCache: new Map(),
  initialized: false,
};

export const runtimes = new Map<string, SessionRuntime>();
export const deletingSessions = new Set<string>();

/* ----------------------------- tiny bus ----------------------------- */

export type AppEvent =
  | "tabs"
  | "sidebar"
  | "sidebar-mode"
  | "sessions-refresh"
  | "cli-status"
  | "session-created"
  | "session-suggestion"
  | "session-evicted"
  | "workspace"
  | "active"
  | "session-render"
  | "session-stream"
  | "session-meta"
  | "session-hud"
  | "session-step"
  | "session-tasks"
  | "session-subagent"
  | "composer-insert"
  | "session-permissions"
  | "session-running"
  | "session-draft"
  | "files-changed"
  | "preview"
  | "toast"
  | "theme";

type Handler = (payload?: any) => void;
const listeners = new Map<AppEvent, Set<Handler>>();

export function on(evt: AppEvent, fn: Handler): () => void {
  let set = listeners.get(evt);
  if (!set) {
    set = new Set();
    listeners.set(evt, set);
  }
  set.add(fn);
  return () => set!.delete(fn);
}

export function emit(evt: AppEvent, payload?: any): void {
  const set = listeners.get(evt);
  if (!set) return;
  for (const fn of [...set]) {
    try {
      fn(payload);
    } catch (err) {
      console.error(`[bus:${evt}]`, err);
    }
  }
}

export function toast(message: string, kind: "info" | "error" | "success" = "info", ms = 3200): void {
  emit("toast", { message, kind, ms });
}

/* ----------------------------- helpers ----------------------------- */

export function uid(prefix = ""): string {
  const raw = typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return prefix ? `${prefix}-${raw}` : raw;
}

export function projectById(id: string | null | undefined): Project | undefined {
  if (!id) return undefined;
  return state.projects.find((p) => p.id === id);
}

export function activeSessionTab(): SessionTab | null {
  if (!state.active || state.active.kind !== "session") return null;
  return state.sessionTabs.get(state.active.id) ?? null;
}

export function activeFileTab(): FileTab | null {
  if (!state.active || state.active.kind !== "file") return null;
  return state.fileTabs.get(state.active.id) ?? null;
}

export function projectForTab(tab: SessionTab): Project | undefined {
  return projectById(tab.projectId);
}

/** 会话的实际工作目录：优先使用会话自选的子目录，否则回退到所属项目路径。 */
export function sessionCwd(tab: SessionTab): string | undefined {
  return tab.cwd || projectById(tab.projectId)?.path;
}

export function createHudState(): HudState {
  return {
    tools: [],
    agents: [],
    skills: [],
    mcp: [],
    mcpErrors: [],
    todos: [],
    compactions: 0,
    turnStartedAt: 0,
    turnEndedAt: 0,
    turnCount: 0,
    totalRunMs: 0,
    speed: null,
    rateLimits: null,
    lastUsage: null,
    usageById: new Map(),
    settled: { input: 0, output: 0, cacheCreate: 0, cacheRead: 0 },
    turnIds: new Set(),
    turnSettled: { input: 0, output: 0, cacheCreate: 0, cacheRead: 0 },
    turnPending: false,
    toolIndex: new Map(),
    agentIndex: new Map(),
    inputSeen: new Map(),
    taskIndex: new Map(),
    nextTaskId: 1,
    agentIdToToolUse: new Map(),
  };
}

export function createRuntime(tabId: string): SessionRuntime {
  const rt: SessionRuntime = {
    tabId,
    steps: [],
    stepByMsgId: new Map(),
    toolById: new Map(),
    diffs: { added: 0, removed: 0 },
    countedTools: new Set(),
    running: false,
    processAlive: false,
    sleeping: false,
    effectiveModel: "",
    permissions: [],
    stderrTail: [],
    stopRequested: false,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheRead: 0,
      cacheCreation: 0,
      contextWindow: 0,
      contextUsed: 0,
      costUsd: 0,
      durationMs: 0,
      turns: 0,
    },
    renderLimit: 90,
    historyLoaded: false,
    historyLoading: false,
    historyTruncated: false,
    lastResultAt: 0,
    selectingFiles: false,
    counter: 0,
    suggestion: null,
    byUuid: new Map(),
    sendReady: false,
    pendingInserts: [],
    lifecycleSeen: false,
    changedFiles: new Map(),
    backgroundTasks: new Map(),
    subagents: new Map(),
    rewindWaiters: new Map(),
    cliMode: null,
    modeReq: null,
    modeSeq: 0,
    compactRequested: false,
    hud: createHudState(),
    recentFiles: [],
  };
  runtimes.set(tabId, rt);
  return rt;
}

export function getRuntime(tabId: string): SessionRuntime {
  return runtimes.get(tabId) ?? createRuntime(tabId);
}

export function peekRuntime(tabId: string): SessionRuntime | undefined {
  return runtimes.get(tabId);
}

export function isRuntimeBusy(rt: SessionRuntime): boolean {
  if (rt.running || rt.pendingLaunch || rt.rewindWaiters.size) return true;
  if (rt.permissions.some(p => p.state === "pending" || p.state === "submitting")) return true;
  for (const task of rt.backgroundTasks.values()) if (task.status === "running") return true;
  return false;
}

/** Upper bound of in-memory session runtimes (active + recently used idle ones). */
export const MAX_SESSION_RUNTIMES = 4;

/**
 * Free memory held by inactive session runtimes (parsed history, tool results,
 * height caches). Sessions that are running or waiting for approval are never evicted.
 * Switching back transparently reloads history from disk and resumes the CLI session.
 */
export function evictInactiveRuntimes(activeTabId: string | null): void {
  const idle: Array<{ tabId: string; last: number }> = [];
  for (const [tabId, rt] of runtimes) {
    if (tabId === activeTabId) continue;
    if (isRuntimeBusy(rt)) continue;
    const meaningful = rt.steps.length > 0 || rt.processAlive || rt.historyLoading;
    if (!meaningful) {
      deleteRuntime(tabId);
      emit("session-evicted", { tabId });
      continue;
    }
    const tab = state.sessionTabs.get(tabId);
    idle.push({ tabId, last: tab?.updatedAt || 0 });
  }
  const keep = MAX_SESSION_RUNTIMES - 1;
  if (idle.length > keep) {
    idle.sort((a, b) => b.last - a.last);
    for (const c of idle.slice(Math.max(0, keep))) {
      const rt = runtimes.get(c.tabId);
      if (rt?.processAlive) {
        rt.sleeping = true;
        void api.sessionStop(c.tabId).catch(() => {});
      }
      deleteRuntime(c.tabId);
      emit("session-evicted", { tabId: c.tabId });
    }
  }
}

export function deleteRuntime(tabId: string): void {
  const rt = runtimes.get(tabId);
  if (!rt) return;
  if (rt.sleepTimer) window.clearTimeout(rt.sleepTimer);
  if (rt.interruptFallback) window.clearTimeout(rt.interruptFallback);
  runtimes.delete(tabId);
}

/* ----------------------------- persistence ----------------------------- */

function persistableTab(tab: SessionTab): Omit<SessionTab, "attachments" | "kind"> {
  const { attachments: _a, kind: _k, ...rest } = tab;
  return rest;
}

export function buildPersisted(): PersistedState {
  const sessionTabs: PersistedState["sessionTabs"] = [];
  const seen = new Set<string>();
  for (const ref of state.tabOrder) {
    if (ref.kind === "session" && !seen.has(ref.id)) {
      const tab = state.sessionTabs.get(ref.id);
      if (tab) {
        sessionTabs.push(persistableTab(tab));
        seen.add(ref.id);
      }
    }
  }
  const fileTabs: PersistedState["fileTabs"] = [];
  for (const ref of state.tabOrder) {
    if (ref.kind === "file") {
      const tab = state.fileTabs.get(ref.id);
      if (tab) {
        const { kind: _k, ...rest } = tab;
        fileTabs.push(rest);
      }
    }
  }
  return {
    version: 1,
    projects: state.projects.map((p) => ({ ...p })),
    sidebar: { ...state.sidebar },
    sidebarMode: state.sidebarMode,
    theme: state.theme,
    activeProjectId: state.activeProjectId,
    sessionScopePath: state.sessionScopePath,
    sessionManager: {
      ...state.sessionManager,
      managedSessionIds: state.sessionManager.managedSessionIds === null ? null : [...state.sessionManager.managedSessionIds],
      archivedIds: [...state.sessionManager.archivedIds],
      vscodeOpenIds: [...state.sessionManager.vscodeOpenIds],
      vscodeUserDirs: [...state.sessionManager.vscodeUserDirs],
      unreadIds: [...state.sessionManager.unreadIds],
      titles: { ...state.sessionManager.titles },
      vscodeTitles: { ...state.sessionManager.vscodeTitles },
      sessionProjects: { ...(state.sessionManager.sessionProjects || {}) },
      sessionProviders: { ...state.sessionManager.sessionProviders },
      groupsByScope: Object.fromEntries(
        Object.entries(state.sessionManager.groupsByScope).map(([k, groups]) => [
          k,
          groups.map((g) => ({ ...g, sessionIds: [...g.sessionIds] })),
        ]),
      ),
    },
    sessionTabs,
    fileTabs,
    tabOrder: state.tabOrder.map((r) => ({ ...r })),
    active: state.active ? { ...state.active } : null,
  };
}

let saveTimer: number | undefined;

export function scheduleSave(): void {
  if (saveTimer) window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    saveTimer = undefined;
    void flushSave();
  }, 350);
}

export async function flushSave(): Promise<boolean> {
  if (!state.initialized) return false;
  try {
    await api.saveState(buildPersisted());
    return true;
  } catch (err) {
    console.warn("保存状态失败", err);
    return false;
  }
}

/** A draft has a stable tab key, but no CLI history to resume yet. */
export function managedSessionId(tab: SessionTab): string {
  return tab.conversationId || tab.id;
}

export function rememberManagedSession(tab: SessionTab): void {
  const manager = state.sessionManager;
  const id = managedSessionId(tab);
  const path = projectById(tab.projectId)?.path;
  if (path) manager.sessionProjects[id] = path;
  if (manager.managedSessionIds && !manager.managedSessionIds.includes(id)) {
    manager.managedSessionIds.push(id);
  }
}

// Move draft metadata on first CLI init, or discard it on draft close / permanent deletion.
export function releaseSession(id: string, conversationId?: string): void {
  const manager = state.sessionManager;
  function replace(ids: string[]): void {
    for (let index = ids.length - 1; index >= 0; index--) {
      if (ids[index] !== id) continue;
      if (conversationId && !ids.includes(conversationId)) ids[index] = conversationId;
      else ids.splice(index, 1);
    }
  }
  if (manager.managedSessionIds) replace(manager.managedSessionIds);
  replace(manager.archivedIds);
  replace(manager.unreadIds);
  replace(manager.vscodeOpenIds);
  delete manager.vscodeTitles[id];
  for (const groups of Object.values(manager.groupsByScope)) {
    for (const group of groups) replace(group.sessionIds);
  }
  if (conversationId && manager.titles[id]) manager.titles[conversationId] = manager.titles[id];
  if (conversationId && manager.sessionProviders[id]) manager.sessionProviders[conversationId] = manager.sessionProviders[id];
  delete manager.sessionProviders[id];
  delete manager.titles[id];
  delete manager.sessionProjects[id];
}

export function bindConversation(tab: SessionTab, conversationId: string): void {
  if (!tab.conversationId) releaseSession(tab.id, conversationId);
  tab.conversationId = conversationId;
  rememberManagedSession(tab);
}

export function removeSessionTab(id: string): void {
  const tab = state.sessionTabs.get(id);
  if (tab && !tab.conversationId) releaseSession(id);
  state.sessionTabs.delete(id);
}

/* ----------------------------- path helpers ----------------------------- */

export function isWindowsPath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\") || /^[a-zA-Z]:$/.test(p);
}

export function toForward(p: string): string {
  return p.replace(/\\/g, "/");
}

export function normalizePath(p: string): string {
  const win = isWindowsPath(p);
  let raw = toForward(p);
  let prefix = "";
  if (win) {
    if (raw.startsWith("//")) {
      prefix = "//";
      raw = raw.slice(2);
    } else if (/^[a-zA-Z]:\//.test(raw)) {
      prefix = raw.slice(0, 3);
      raw = raw.slice(3);
    } else if (/^[a-zA-Z]:$/.test(raw)) {
      return p.replace(/\//g, "\\");
    }
  } else if (raw.startsWith("/")) {
    prefix = "/";
    raw = raw.slice(1);
  }
  const out: string[] = [];
  for (const seg of raw.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (out.length && out[out.length - 1] !== "..") out.pop();
      else if (!prefix) out.push("..");
    } else {
      out.push(seg);
    }
  }
  const joined = prefix + out.join("/");
  return win ? joined.replace(/\//g, "\\") : joined || "/";
}

export function joinPath(dir: string, rel: string): string {
  return normalizePath(`${dir}/${rel}`);
}

export function resolveAgainst(baseDir: string, p: string): string {
  const cleaned = p.trim();
  if (!cleaned) return cleaned;
  if (isWindowsPath(cleaned) || cleaned.startsWith("/")) return normalizePath(cleaned);
  return joinPath(baseDir, cleaned);
}

export function basename(p: string): string {
  const f = toForward(p).replace(/\/+$/, "");
  const i = f.lastIndexOf("/");
  return i >= 0 ? f.slice(i + 1) : f;
}

export function dirname(p: string): string {
  const win = isWindowsPath(p);
  const f = toForward(p).replace(/\/+$/, "");
  const i = f.lastIndexOf("/");
  if (i < 0) return "";
  let out: string;
  if (i === 0) out = "/";
  else if (i === 2 && /^[a-zA-Z]:\//.test(f)) out = f.slice(0, 3);
  else out = f.slice(0, i);
  return win ? out.replace(/\//g, "\\") : out;
}

export function relativePath(root: string, p: string): string {
  const a = toForward(normalizePath(root)).replace(/\/+$/, "");
  const b = toForward(normalizePath(p));
  const cmpA = isWindowsPath(root) ? a.toLowerCase() : a;
  const cmpB = isWindowsPath(root) ? b.toLowerCase() : b;
  if (cmpB === cmpA) return "";
  if (cmpB.startsWith(cmpA + "/")) return b.slice(a.length + 1);
  return p;
}

export function samePath(a: string, b: string): boolean {
  const na = toForward(normalizePath(a)).replace(/\/+$/, "");
  const nb = toForward(normalizePath(b)).replace(/\/+$/, "");
  return isWindowsPath(a) || isWindowsPath(b) ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export function isPathInside(root: string, p: string): boolean {
  const rel = relativePath(root, p);
  return rel === "" || (!isWindowsPath(rel) && !rel.startsWith("/") && !/^[a-zA-Z]:/.test(rel) && rel !== p);
}

export function scopeKey(path: string): string {
  return isWindowsPath(path) ? path.toLowerCase() : path;
}

/** Stable key for Sessions manager groups / collapse state per workspace. */
export function smScopeKey(path: string): string {
  const normalized = toForward(normalizePath(path)).replace(/\/+$/, "");
  return (isWindowsPath(path) ? normalized.toLowerCase() : normalized) || normalized;
}
