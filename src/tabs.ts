import { api } from "./backend";
import { ico, fileIcon } from "./icons";
import { getInitialPermissionMode } from "./settings";
import { disposeSession, historyLoadedFor, loadHistory } from "./session";
import {
  DEFAULT_TITLE,
  activeSessionTab,
  activeFileTab,
  basename,
  emit,
  evictInactiveRuntimes,
  getRuntime,
  on,
  peekRuntime,
  projectById,
  rememberManagedSession,
  samePath,
  scheduleSave,
  sessionCwd,
  state,
  toast,
  uid,
} from "./state";
import type { DiffTabMeta, FileTab, SessionTab, TabRef, TextBlock } from "./types";

let tabsEl: HTMLElement;
let initialized = false;

export function initTabs(): void {
  if (initialized) return;
  initialized = true;
  tabsEl = document.getElementById("tabs")!;
  tabsEl.addEventListener("wheel", (ev) => {
    if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX)) {
      tabsEl.scrollLeft += ev.deltaY;
      ev.preventDefault();
    }
  }, { passive: false });

  document.getElementById("tab-new")?.addEventListener("click", () => {
    emit("sidebar", { action: "new-session-pick" });
  });

  tabsEl.addEventListener("auxclick", (ev) => {
    if (ev.button !== 1) return;
    const el = (ev.target as HTMLElement).closest(".tab") as HTMLElement | null;
    if (!el) return;
    ev.preventDefault();
    const ref: TabRef = { kind: el.dataset.kind as "session" | "file" | "git", id: el.dataset.id || "" };
    void closeTab(ref);
  });

  window.addEventListener("resize", () => scrollActiveIntoView());
  on("tabs", renderTabs);
  on("session-running", renderTabs);
  on("session-permissions", renderTabs);
  on("session-meta", renderTabs);
  renderTabs();
}

function tabExists(ref: TabRef): boolean {
  if (ref.kind === "session") return state.sessionTabs.has(ref.id);
  if (ref.kind === "file") return state.fileTabs.has(ref.id);
  return ref.kind === "git" && ref.id === GIT_TAB_ID;
}

function tabTitle(ref: TabRef): string {
  if (ref.kind === "session") {
    return state.sessionTabs.get(ref.id)?.title || DEFAULT_TITLE;
  }
  if (ref.kind === "git") return "Git Graph";
  return state.fileTabs.get(ref.id)?.name || "文件";
}

function tabIconHtml(ref: TabRef): string {
  if (ref.kind === "git") return ico("branch", "tab-git-ico");
  if (ref.kind === "file") {
    const f = state.fileTabs.get(ref.id);
    return fileIcon(f?.path || "", 15);
  }
  const rt = peekRuntime(ref.id);
  let cls = "tab-spark";
  if (rt?.permissions.some((p) => p.state === "pending")) cls += " waiting";
  else if (rt?.running) cls += " running";
  else if (rt?.error) cls += " errored";
  return ico("spark", cls);
}

export function renderTabs(): void {
  if (!tabsEl) return;
  const frag = document.createDocumentFragment();
  for (const ref of state.tabOrder) {
    if (!tabExists(ref)) continue;
    const active = state.active?.kind === ref.kind && state.active?.id === ref.id;
    // A session tab whose task is still running cannot be closed by accident.
    const running = ref.kind === "session" && !!peekRuntime(ref.id)?.running;
    const el = document.createElement("div");
    el.className = `tab${active ? " active" : ""}${running ? " running" : ""}`;
    el.dataset.kind = ref.kind;
    el.dataset.id = ref.id;
    el.setAttribute("role", "tab");
    el.setAttribute("aria-selected", active ? "true" : "false");
    el.title = running ? `${tabTitle(ref)}（会话运行中）` : tabTitle(ref);

    const icon = document.createElement("span");
    icon.className = "tab-icon";
    icon.innerHTML = tabIconHtml(ref);

    const title = document.createElement("span");
    title.className = "tab-title";
    title.textContent = tabTitle(ref);

    const close = document.createElement("button");
    close.className = `tab-close${running ? " blocked" : ""}`;
    close.type = "button";
    close.setAttribute("aria-label", running ? "会话运行中，无法关闭" : "关闭标签页");
    close.title = running ? "会话运行中，无法关闭" : "关闭";
    close.innerHTML = ico("close");
    close.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void closeTab(ref);
    });

    el.append(icon, title, close);
    el.addEventListener("click", () => activateTab(ref));
    el.addEventListener("mousedown", (ev) => {
      if (ev.button === 1) ev.preventDefault();
    });
    el.addEventListener("dblclick", () => {
      if (ref.kind === "file") {
        const tab = state.fileTabs.get(ref.id);
        if (tab) window.dispatchEvent(new CustomEvent("ccs-open-file", { detail: { path: tab.path, newTab: true } }));
      }
    });
    frag.appendChild(el);
  }
  tabsEl.replaceChildren(frag);
  scrollActiveIntoView();
}

function scrollActiveIntoView(): void {
  if (!tabsEl) return;
  const el = tabsEl.querySelector(".tab.active") as HTMLElement | null;
  if (el) el.scrollIntoView({ block: "nearest", inline: "nearest" });
}

export function activateTab(ref: TabRef): void {
  if (!tabExists(ref)) return;
  state.active = { ...ref };
  if (ref.kind === "session") {
    const tab = state.sessionTabs.get(ref.id);
    if (tab) {
      state.activeProjectId = tab.projectId;
      tab.updatedAt = Date.now();
      scheduleSave();
      emit("sidebar");
      evictInactiveRuntimes(tab.id);
      const rt = getRuntime(tab.id);
      if (!rt.historyLoaded && tab.claudeSessionId) {
        // History is rendered asynchronously; the view shows a loading state meanwhile.
        void loadHistory(tab);
      }
    }
  } else if (ref.kind === "file") {
    const f = state.fileTabs.get(ref.id);
    if (f?.projectId) state.activeProjectId = f.projectId;
    scheduleSave();
    emit("sidebar");
  } else {
    scheduleSave();
  }
  emit("tabs");
  emit("active");
}

export interface OpenSessionOptions {
  title?: string;
  claudeSessionId?: string;
  activate?: boolean;
}

function findReusableEmpty(projectId: string): SessionTab | null {
  for (const tab of state.sessionTabs.values()) {
    if (tab.projectId !== projectId) continue;
    if (tab.claudeSessionId) continue;
    if (tab.draft.trim() || tab.attachments.length) continue;
    if (tab.title !== DEFAULT_TITLE) continue;
    if (state.sessionTabs.size === 1) return tab;
    const rt = peekRuntime(tab.id);
    if (rt && (rt.steps.length || rt.running || rt.historyLoading)) continue;
    return tab;
  }
  return null;
}

export function newSession(
  projectId?: string,
  opts: { reuseEmpty?: boolean; title?: string; claudeSessionId?: string; cwd?: string | null } = {},
): SessionTab | null {
  const pid = projectId || state.activeProjectId || state.projects[0]?.id;
  if (!pid) return null;
  const project = projectById(pid);
  if (!project) return null;
  if (opts.reuseEmpty !== false) {
    const reuse = findReusableEmpty(pid);
    if (reuse) {
      if (opts.cwd !== undefined) {
        reuse.cwd = opts.cwd ? opts.cwd : undefined;
        reuse.updatedAt = Date.now();
        scheduleSave();
      }
      if (opts.claudeSessionId) {
        reuse.claudeSessionId = opts.claudeSessionId;
        rememberManagedSession(opts.claudeSessionId, projectById(pid)?.path);
        if (opts.title) {
          reuse.title = opts.title;
          reuse.customTitle = true;
        }
        reuse.updatedAt = Date.now();
        scheduleSave();
        emit("tabs");
        emit("session-meta");
      }
      activateTab({ kind: "session", id: reuse.id });
      return reuse;
    }
  }
  const now = Date.now();
  // 新会话默认使用「应用设置 → 初始权限模式」（默认 Manual/逐次询问，与 VS Code 插件一致）。
  const mode: SessionTab["mode"] = getInitialPermissionMode();
  const tab: SessionTab = {
    kind: "session",
    id: uid("tab"),
    projectId: pid,
    cwd: opts.cwd ? opts.cwd : undefined,
    title: opts.title || DEFAULT_TITLE,
    customTitle: !!opts.title,
    claudeSessionId: opts.claudeSessionId,
    bookmarked: false,
    draft: "",
    attachments: [],
    contextFiles: [],
    includeClaudeMd: true,
    model: "",
    effort: "",
    mode,
    createdAt: now,
    updatedAt: now,
  };
  if (tab.claudeSessionId) rememberManagedSession(tab.claudeSessionId, project?.path);
  state.sessionTabs.set(tab.id, tab);
  state.tabOrder.push({ kind: "session", id: tab.id });
  state.activeProjectId = pid;
  state.active = { kind: "session", id: tab.id };
  evictInactiveRuntimes(tab.id);
  scheduleSave();
  emit("tabs");
  emit("sidebar");
  emit("active");
  return tab;
}

/**
 * Continue this session in a copy: a new tab holding the same conversation, or — for a rewind —
 * only the part up to the chosen user message. The original session stays as it is.
 * `cutKey` is the step key of the user message to rewind to; omitted, the whole conversation is copied.
 */
export async function forkSessionTab(tab: SessionTab, cutKey?: string): Promise<SessionTab | null> {
  const rt = getRuntime(tab.id);
  if (rt.running) {
    toast("Claude 仍在工作，请等本轮结束后再分叉或回退", "info", 2400);
    return null;
  }
  if (rt.historyLoading) {
    toast("历史记录还在载入，请稍候", "info", 1800);
    return null;
  }
  const project = projectById(tab.projectId);
  if (!project) return null;
  if (!tab.claudeSessionId) {
    toast("还没有可复制或回退的对话内容（会话需至少完成一轮对话）", "info", 2600);
    return null;
  }
  let target: { uuid?: string; text?: string; timeMs?: number } | undefined;
  if (cutKey) {
    const step = rt.steps.find((s) => s.key === cutKey);
    if (!step || step.kind !== "user") return null;
    const text = step.blocks
      .filter((b) => b.type === "text")
      .map((b) => (b as TextBlock).text)
      .join("\n");
    target = { uuid: step.uuid, text, timeMs: step.timestamp };
  }
  const newId = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : uid();
  try {
    await api.forkTranscript(sessionCwd(tab) || project.path, tab.claudeSessionId, newId, target);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    toast(`无法${cutKey ? "回退" : "分叉"}会话：${msg}`, "error", 4600);
    return null;
  }
  const baseTitle = (tab.title || "会话").replace(/（(分叉|回退)[^）]*）$/, "").slice(0, 36);
  const title = `${baseTitle}${cutKey ? "（回退）" : "（分叉）"}`;
  const cwd = sessionCwd(tab);
  const nested = cwd && !samePath(cwd, project.path) ? cwd : null;
  const created = newSession(tab.projectId, { reuseEmpty: false, claudeSessionId: newId, title, cwd: nested });
  if (created) {
    toast(
      cutKey ? "已在新会话中回退到这条消息，原会话与后续消息保留不变" : "已分叉到新会话继续，原会话保留不变",
      "success",
      2600,
    );
  }
  return created;
}

export function openSessionFromHistory(projectId: string, sessionId: string, title?: string): SessionTab | null {
  for (const tab of state.sessionTabs.values()) {
    if (tab.projectId === projectId && tab.claudeSessionId === sessionId) {
      activateTab({ kind: "session", id: tab.id });
      return tab;
    }
  }
  return newSession(projectId, { reuseEmpty: true, title: title || undefined, claudeSessionId: sessionId });
}

export function newSessionInProject(projectId: string): void {
  newSession(projectId);
}

export interface OpenFileOptions {
  projectId?: string;
  line?: number;
  newTab?: boolean;
}

export function openFileTab(path: string, opts: OpenFileOptions = {}): FileTab | null {
  if (!path) return null;
  // If the caller asks for a new tab (e.g. a link inside a preview), skip dedupe.
  if (!opts.newTab) {
    for (const tab of state.fileTabs.values()) {
      if (samePath(tab.path, path)) {
        if (opts.line) tab.line = opts.line;
        if (opts.projectId && !tab.projectId) tab.projectId = opts.projectId;
        activateTab({ kind: "file", id: tab.id });
        emit("preview", { tabId: tab.id, line: opts.line });
        return tab;
      }
    }
  } else {
    // If the exact same file+line is already open in a new-tab context, still create a separate tab.
  }
  const tab: FileTab = {
    kind: "file",
    id: uid("file"),
    path,
    name: basename(path),
    projectId: opts.projectId || state.activeProjectId || undefined,
    line: opts.line,
  };
  state.fileTabs.set(tab.id, tab);
  state.tabOrder.push({ kind: "file", id: tab.id });
  state.active = { kind: "file", id: tab.id };
  scheduleSave();
  emit("tabs");
  emit("active");
  return tab;
}

export const GIT_TAB_ID = "git";

/** Open (or focus) the singleton Git Graph tab. */
export function openGitTab(): void {
  if (!state.tabOrder.some((r) => r.kind === "git" && r.id === GIT_TAB_ID)) {
    state.tabOrder.push({ kind: "git", id: GIT_TAB_ID });
  }
  activateTab({ kind: "git", id: GIT_TAB_ID });
}

/** Open a diff of a file between two commits (or a commit and the working tree) in a preview tab. */
export function openDiffTab(meta: DiffTabMeta, projectId?: string): FileTab | null {
  for (const tab of state.fileTabs.values()) {
    const d = tab.diff;
    if (d && samePath(d.repoRoot, meta.repoRoot) && d.base === meta.base && d.target === meta.target && d.path === meta.path && (d.oldPath || "") === (meta.oldPath || "")) {
      activateTab({ kind: "file", id: tab.id });
      return tab;
    }
  }
  const sep = meta.repoRoot.includes("\\") ? "\\" : "/";
  const fullPath = /^([a-zA-Z]:[\\/]|\/)/.test(meta.path) ? meta.path : `${meta.repoRoot}${sep}${meta.path.replace(/\//g, sep)}`;
  const tab: FileTab = {
    kind: "file",
    id: uid("file"),
    path: fullPath,
    name: `${basename(meta.path)} (diff)`,
    projectId: projectId || state.activeProjectId || undefined,
    diff: { ...meta },
  };
  state.fileTabs.set(tab.id, tab);
  state.tabOrder.push({ kind: "file", id: tab.id });
  state.active = { kind: "file", id: tab.id };
  scheduleSave();
  emit("tabs");
  emit("active");
  return tab;
}

function neighborRef(ref: TabRef): TabRef | null {
  const idx = state.tabOrder.findIndex((r) => r.kind === ref.kind && r.id === ref.id);
  if (idx < 0) return null;
  const next = state.tabOrder[idx + 1] || state.tabOrder[idx - 1] || null;
  return next ? { ...next } : null;
}

export async function closeTab(ref: TabRef): Promise<void> {
  // A running session must not be closed by a stray click / middle click: tell the user why.
  if (ref.kind === "session" && peekRuntime(ref.id)?.running) {
    toast("会话运行中，无法关闭", "info", 2200);
    return;
  }
  const isActive = state.active?.kind === ref.kind && state.active?.id === ref.id;
  const neighbor = isActive ? neighborRef(ref) : null;
  if (ref.kind === "session") {
    state.sessionTabs.delete(ref.id);
    state.tabOrder = state.tabOrder.filter((r) => !(r.kind === "session" && r.id === ref.id));
    await disposeSession(ref.id);
  } else if (ref.kind === "file") {
    state.fileTabs.delete(ref.id);
    state.tabOrder = state.tabOrder.filter((r) => !(r.kind === "file" && r.id === ref.id));
  } else {
    state.tabOrder = state.tabOrder.filter((r) => !(r.kind === "git" && r.id === ref.id));
  }
  if (isActive) {
    state.active = neighbor;
    if (neighbor) {
      if (neighbor.kind === "session") {
        const tab = state.sessionTabs.get(neighbor.id);
        if (tab) {
          state.activeProjectId = tab.projectId;
          if (!historyLoadedFor(tab) && tab.claudeSessionId) void loadHistory(tab);
        }
      } else if (neighbor.kind === "file") {
        const f = state.fileTabs.get(neighbor.id);
        if (f?.projectId) state.activeProjectId = f.projectId;
      }
    }
  }
  scheduleSave();
  emit("tabs");
  emit("sidebar");
  emit("active");
}

export function refreshTabs(): void {
  renderTabs();
}

export function currentSessionTab(): SessionTab | null {
  return activeSessionTab();
}

export function currentFileTab(): FileTab | null {
  return activeFileTab();
}

/* expose for quick debugging in dev */
export function _debugTabCount(): number {
  return state.tabOrder.length;
}
