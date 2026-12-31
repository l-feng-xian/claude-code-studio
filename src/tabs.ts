import { api } from "./backend";
import { ico, fileIcon } from "./icons";
import { getInitialPermissionMode, providerLabel } from "./settings";
import { currentProvider } from "./handoff";
import { initTabReorder } from "./tabReorder";
import { confirmDiscardEdits, fileEdits } from "./fileEditor";
import { confirmDialog } from "./ui";
import { disposeSession, historyLoadedFor, loadHistory } from "./session";
import {
  DEFAULT_TITLE,
  activeSessionTab,
  activeFileTab,
  basename,
  deletingSessions,
  emit,
  evictInactiveRuntimes,
  getRuntime,
  on,
  peekRuntime,
  projectById,
  rememberManagedSession,
  removeSessionTab,
  samePath,
  scheduleSave,
  sessionCwd,
  state,
  toast,
  uid,
} from "./state";
import type { DiffTabMeta, FileTab, SessionTab, TabRef, TextBlock } from "./types";

let tabsEl: HTMLElement;
let refreshReorder: () => boolean;
let initialized = false;

export function initTabs(): void {
  if (initialized) return;
  initialized = true;
  tabsEl = document.getElementById("tabs")!;
  refreshReorder = initTabReorder(tabsEl);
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
  // Title and status changes already emit the events above.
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

const statusHint = { idle: "", waiting: " · 等待审批", running: " · 运行中", errored: " · 出错" };

export function renderTabs(): void {
  if (!tabsEl) return;
  let index = 0;
  let reveal = false;
  for (const ref of state.tabOrder) {
    if (!tabExists(ref)) continue;
    const active = state.active?.kind === ref.kind && state.active?.id === ref.id;
    // Restored and evicted tabs keep their assistant selection without a live runtime.
    const session = ref.kind === "session" ? state.sessionTabs.get(ref.id) : undefined;
    const rt = session && peekRuntime(ref.id);
    const provider = session && currentProvider(rt, session);
    const running = !!rt?.running;
    const waiting = rt?.permissions.some(p => p.state === "pending" || p.state === "submitting");
    const status = waiting ? "waiting" : running ? "running" : rt?.error ? "errored" : "idle";
    const label = tabTitle(ref);
    const current = tabsEl.children[index++] as HTMLElement | undefined;
    const sameTab = current?.dataset.kind === ref.kind && current.dataset.id === ref.id;
    const cls = `tab${active ? " active" : ""}${running ? " running" : ""}`;
    const titleText = provider ? `${label}（${providerLabel(provider)}${statusHint[status]}）` : label;
    if (sameTab && current.dataset.provider === provider && current.dataset.status === status &&
        current.classList.contains("running") === running) {
      if (current.className === cls && current.children[1].textContent === label) continue;
      // Keep the SVG animation in phase when switching tabs or receiving a title.
      current.className = cls;
      current.setAttribute("aria-selected", String(active));
      current.title = titleText;
      current.children[1].textContent = label;
      if (active) reveal = true;
      continue;
    }
    if (active || !sameTab) reveal = true;

    const el = document.createElement("div");
    el.className = cls;
    el.dataset.kind = ref.kind;
    el.dataset.id = ref.id;
    el.dataset.status = status;
    if (provider) el.dataset.provider = provider;
    el.setAttribute("role", "tab");
    el.setAttribute("aria-selected", String(active));
    el.title = titleText;

    const icon = document.createElement("span");
    icon.className = provider ? "tab-icon assistant-icon" : "tab-icon";
    if (provider) {
      icon.innerHTML = ico(provider);
      icon.setAttribute("role", "img");
      icon.setAttribute("aria-label", providerLabel(provider) + statusHint[status]);
    } else {
      icon.innerHTML = ref.kind === "git" ? ico("branch", "tab-git-ico") :
        fileIcon(state.fileTabs.get(ref.id)?.path || "", 15);
    }

    const title = document.createElement("span");
    title.className = "tab-title";
    title.textContent = label;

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
    if (current) current.replaceWith(el);
    else tabsEl.append(el);
  }
  while (tabsEl.children.length > index) tabsEl.lastElementChild!.remove();
  if (!refreshReorder() && reveal) scrollActiveIntoView();
}

function scrollActiveIntoView(): void {
  if (!tabsEl) return;
  const el = tabsEl.querySelector(".tab.active") as HTMLElement | null;
  if (el) el.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/** A notification may target a queued request, or an active tab scrolled off screen. */
export function activateNotificationTab(tabId: string, requestId?: string): void {
  if (!state.sessionTabs.has(tabId)) return;
  const queue = peekRuntime(tabId)?.permissions;
  if (queue && requestId) {
    const index = queue.findIndex(p => p.requestId === requestId && p.state === "pending");
    if (index > 0) queue.unshift(...queue.splice(index, 1));
  }
  activateTab({ kind: "session", id: tabId });
  scrollActiveIntoView();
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
      if (!rt.historyLoaded && tab.conversationId) {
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
  conversationId?: string;
  activate?: boolean;
}

// Each draft owns a manager entry. Opening another session must leave it accessible.
export function newSession(
  projectId?: string,
  opts: { title?: string; conversationId?: string; cwd?: string | null } = {},
): SessionTab | null {
  if (opts.conversationId && deletingSessions.has(opts.conversationId)) return null;
  const pid = projectId || state.activeProjectId || state.projects[0]?.id;
  if (!pid) return null;
  const project = projectById(pid);
  if (!project) return null;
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
    conversationId: opts.conversationId,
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
  rememberManagedSession(tab);
  state.sessionTabs.set(tab.id, tab);
  state.tabOrder.push({ kind: "session", id: tab.id });
  state.activeProjectId = pid;
  state.active = { kind: "session", id: tab.id };
  if (!tab.conversationId) {
    state.sessionScopePath = project.path;
    emit("session-created", { path: project.path });
  }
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
    toast("助手仍在工作，请等本轮结束后再分叉或回退", "info", 2400);
    return null;
  }
  if (rt.historyLoading) {
    toast("历史记录还在载入，请稍候", "info", 1800);
    return null;
  }
  const project = projectById(tab.projectId);
  if (!project) return null;
  if (!tab.conversationId) {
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
  const source = tab.conversationId;
  const dir = sessionCwd(tab) || project.path;
  try {
    try {
      await api.forkTranscript(dir, source, newId, target);
    } catch (error) {
      if (String(error) !== "HISTORY_WINDOW_EXCEEDED") throw error;
      const ok = await confirmDialog({
        title: "仅复制最近的对话？",
        message: "历史超过显示范围，新会话只能复制最近 450 条事件范围内的对话。原会话及文件保持不变。",
        confirmText: "复制近期对话",
      });
      if (!ok || rt.running || state.sessionTabs.get(tab.id) !== tab) return null;
      await api.forkTranscript(dir, source, newId, target, true);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    toast(`无法${cutKey ? "回退" : "分叉"}会话：${msg}`, "error", 4600);
    return null;
  }
  const baseTitle = (tab.title || "会话").replace(/（(分叉|回退)[^）]*）$/, "").slice(0, 36);
  const title = `${baseTitle}${cutKey ? "（回退）" : "（分叉）"}`;
  const cwd = sessionCwd(tab);
  const nested = cwd && !samePath(cwd, project.path) ? cwd : null;
  const created = newSession(tab.projectId, { conversationId: newId, title, cwd: nested });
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
    if (tab.projectId === projectId && tab.conversationId === sessionId) {
      activateTab({ kind: "session", id: tab.id });
      return tab;
    }
  }
  return newSession(projectId, { title: title || undefined, conversationId: sessionId });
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
      if (!tab.diff && samePath(tab.path, path)) {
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
  if (ref.kind === "file" && fileEdits.has(ref.id) && !(await confirmDiscardEdits([ref.id]))) return;
  // A running session must not be closed by a stray click / middle click: tell the user why.
  if (ref.kind === "session" && peekRuntime(ref.id)?.running) {
    toast("会话运行中，无法关闭", "info", 2200);
    return;
  }
  const isActive = state.active?.kind === ref.kind && state.active?.id === ref.id;
  const neighbor = isActive ? neighborRef(ref) : null;
  if (ref.kind === "session") {
    removeSessionTab(ref.id);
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
          if (!historyLoadedFor(tab) && tab.conversationId) void loadHistory(tab);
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
