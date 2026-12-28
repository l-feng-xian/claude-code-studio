import { api } from "./backend";
import { fileIcon, ico } from "./icons";
import { newSession } from "./tabs";
import { disposeSession, loadHistory } from "./session";
import {
  activeSessionTab,
  basename,
  dirname,
  emit,
  isPathInside,
  normalizePath,
  on,
  peekRuntime,
  projectById,
  runtimes,
  samePath,
  scheduleSave,
  scopeKey,
  state,
  toForward,
  toast,
} from "./state";
import type { ClaudeInfo, DirEntry, Project, TabRef } from "./types";
import { confirmDialog, copyText, openMenuAt, openPopover, promptTextDialog } from "./ui";
import { handleSidebarMode } from "./sessions";
import { openGitGraph } from "./gitgraph";
import { addContextFile } from "./composer";

let listEl: HTMLElement;
let sessionsEl: HTMLElement | null = null;
let btnAddProject: HTMLElement | null = null;
let tabProjects: HTMLElement | null = null;
let tabSessions: HTMLElement | null = null;
let resizerEl: HTMLElement;
let initialized = false;
const expandedDirs = new Set<string>();

export function initSidebar(): void {
  if (initialized) return;
  initialized = true;
  listEl = document.getElementById("project-list")!;
  sessionsEl = document.getElementById("sessions-view");
  btnAddProject = document.getElementById("btn-add-project");
  tabProjects = document.getElementById("sb-tab-projects");
  tabSessions = document.getElementById("sb-tab-sessions");
  resizerEl = document.getElementById("sidebar-resizer")!;
  const icoProjects = document.getElementById("sb-ico-projects");
  if (icoProjects) icoProjects.innerHTML = ico("folder");
  const icoSessions = document.getElementById("sb-ico-sessions");
  if (icoSessions) icoSessions.innerHTML = ico("spark");

  const addBtn = document.getElementById("btn-add-project")!;
  addBtn.innerHTML = ico("folderPlus");
  addBtn.addEventListener("click", () => void addProject());
  const collapseBtn = document.getElementById("btn-collapse-sidebar")!;
  collapseBtn.innerHTML = ico("panelLeft");
  collapseBtn.addEventListener("click", () => setSidebarCollapsed(true));
  tabProjects?.addEventListener("click", () => setSidebarMode("projects"));
  tabSessions?.addEventListener("click", () => setSidebarMode("sessions"));
  on("sidebar-mode", () => applySidebarMode());

  document.getElementById("cli-status")?.addEventListener("click", () => {
    const info = state.claudeInfo;
    if (!info) return;
    if (!info.found) toast(info.error || "未找到 Claude Code CLI", "error", 6000);
    else toast(`Claude Code ${info.version}\n${info.path}`, "info", 3800);
  });

  initResizer();

  on("sidebar", (p) => {
    if (p?.action === "add-project") void addProject();
    else if (p?.action === "new-session-pick") void newSessionFromFolderPicker();
    else if (p?.action === "rerender") renderProjects();
    else syncActiveProject();
  });
  on("tabs", () => updateBadges());
  on("session-running", () => updateBadges());
  // Claude edited or created files: refresh the folders that changed in the project tree.
  on("files-changed", (p) => {
    const paths = Array.isArray(p?.paths) ? p.paths.filter((x: unknown): x is string => typeof x === "string") : [];
    if (paths.length) refreshChangedPaths(paths);
  });

  applyLayout();
  applySidebarMode();
  renderProjects();
}

/* ----------------------------- auto refresh ----------------------------- */

let fileRefreshTimer: number | undefined;
let fileRefreshTries = 0;

function dirKeyOf(path: string): string {
  return scopeKey(toForward(normalizePath(path))).replace(/\/+$/, "");
}

/**
 * Claude wrote / edited files: drop the cached listing of each file's folder (for a new or removed
 * top-level entry that is the project's own folder) and redraw the tree shortly after, keeping
 * expanded folders and the scroll position.
 */
export function refreshChangedPaths(paths: string[]): void {
  let touched = false;
  for (const raw of paths) {
    const file = normalizePath(raw);
    if (!file) continue;
    const dir = dirname(file);
    if (!dir) continue;
    state.dirCache.delete(dirKeyOf(dir));
    touched = true;
  }
  if (!touched) return;
  if (fileRefreshTimer) window.clearTimeout(fileRefreshTimer);
  fileRefreshTries = 0;
  fileRefreshTimer = window.setTimeout(applyFileRefresh, 450);
}

function applyFileRefresh(): void {
  fileRefreshTimer = undefined;
  // With the Sessions list showing the tree is not on screen; the cache is already invalidated
  // and the tree is rebuilt fresh when switching back to Projects.
  if (state.sidebarMode !== "projects" || !listEl) return;
  // Wait a little while a popover / context menu is open so it does not lose its anchor.
  if (document.querySelector("#popover-root .popover") && fileRefreshTries < 8) {
    fileRefreshTries += 1;
    fileRefreshTimer = window.setTimeout(applyFileRefresh, 600);
    return;
  }
  renderProjects();
}

export function setSidebarMode(mode: "projects" | "sessions"): void {
  if (state.sidebarMode === mode) return;
  state.sidebarMode = mode;
  applySidebarMode();
  scheduleSave();
}

export function applySidebarMode(): void {
  const sessions = state.sidebarMode === "sessions";
  if (listEl) listEl.hidden = sessions;
  if (sessionsEl) sessionsEl.hidden = !sessions;
  if (btnAddProject) btnAddProject.hidden = sessions;
  tabProjects?.classList.toggle("active", !sessions);
  tabSessions?.classList.toggle("active", sessions);
  tabProjects?.setAttribute("aria-selected", sessions ? "false" : "true");
  tabSessions?.setAttribute("aria-selected", sessions ? "true" : "false");
  handleSidebarMode(state.sidebarMode);
}

export function setCliStatus(info: ClaudeInfo): void {
  state.claudeInfo = info;
  const wrap = document.getElementById("cli-status");
  const text = document.getElementById("cli-status-text");
  if (!wrap || !text) return;
  wrap.classList.toggle("ok", info.found);
  wrap.classList.toggle("err", !info.found);
  const cleanVersion = (info.version || "").replace(/\s*\(Claude Code\)\s*/i, "").trim();
  text.textContent = info.found ? `Claude Code ${cleanVersion || "CLI"}` : "未找到 Claude Code";
  wrap.title = info.found ? `${info.path}\n点击查看详情` : info.error || "未找到 Claude Code CLI";
}

/* ----------------------------- layout ----------------------------- */

export function applyLayout(): void {
  const width = Math.min(460, Math.max(200, state.sidebar.width));
  document.documentElement.style.setProperty("--sidebar-w", `${width}px`);
  document.body.classList.toggle("sidebar-collapsed", state.sidebar.collapsed);
  const tbBtn = document.getElementById("titlebar-sidebar");
  if (tbBtn) tbBtn.setAttribute("aria-pressed", state.sidebar.collapsed ? "false" : "true");
}

export function setSidebarCollapsed(collapsed: boolean): void {
  if (state.sidebar.collapsed === collapsed) return;
  state.sidebar.collapsed = collapsed;
  applyLayout();
  scheduleSave();
}

export function toggleSidebar(): void {
  setSidebarCollapsed(!state.sidebar.collapsed);
}

function initResizer(): void {
  let startX = 0;
  let startW = 0;
  let dragging = false;
  const onMove = (ev: PointerEvent) => {
    if (!dragging) return;
    const next = Math.min(460, Math.max(200, startW + (ev.clientX - startX)));
    state.sidebar.width = Math.round(next);
    document.documentElement.style.setProperty("--sidebar-w", `${state.sidebar.width}px`);
  };
  const onUp = (ev: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove("resizing-sidebar");
    try {
      resizerEl.releasePointerCapture(ev.pointerId);
    } catch {
      /* ignore */
    }
    scheduleSave();
    emit("sidebar");
  };
  resizerEl.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    dragging = true;
    startX = ev.clientX;
    startW = state.sidebar.width;
    document.body.classList.add("resizing-sidebar");
    resizerEl.setPointerCapture(ev.pointerId);
    ev.preventDefault();
  });
  resizerEl.addEventListener("pointermove", onMove);
  resizerEl.addEventListener("pointerup", onUp);
  resizerEl.addEventListener("pointercancel", onUp);
  resizerEl.addEventListener("dblclick", () => {
    state.sidebar.width = 272;
    applyLayout();
    scheduleSave();
  });
}

/* ----------------------------- projects ----------------------------- */

export async function addProject(): Promise<void> {
  try {
    const picked = await api.pickFolder();
    if (!picked) return;
    const path = normalizePath(picked);
    const existing = state.projects.find((p) => samePath(p.path, path));
    if (existing) {
      existing.expanded = true;
      state.activeProjectId = existing.id;
      scheduleSave();
      renderProjects();
      newSession(existing.id);
      toast("该项目已在列表中", "info", 1800);
      return;
    }
    const project: Project = {
      id: `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      path,
      name: basename(path) || path,
      expanded: true,
      addedAt: Date.now(),
    };
    state.projects.push(project);
    state.activeProjectId = project.id;
    scheduleSave();
    renderProjects();
    newSession(project.id);
  } catch (err) {
    toast(`添加项目失败：${err instanceof Error ? err.message : String(err)}`, "error");
  }
}

/**
 * 解析用于新建会话的文件夹：
 * - 与已有项目路径相同：直接使用该项目；
 * - 位于已有项目的子目录中：复用该项目，不新增项目，并用该子目录作为会话 cwd；
 * - 完全不在任何项目下：把该文件夹添加到项目列表。
 */
function resolveProjectForFolder(folderPath: string): { project: Project; cwd?: string } | null {
  const path = normalizePath(folderPath);
  if (!path) return null;
  const exact = state.projects.find((p) => samePath(p.path, path));
  if (exact) return { project: exact };
  const parents = state.projects
    .filter((p) => isPathInside(p.path, path))
    .sort((a, b) => normalizePath(b.path).length - normalizePath(a.path).length);
  if (parents.length) return { project: parents[0], cwd: path };
  const added = addProjectByPath(path, { activate: true, expanded: true });
  return added ? { project: added } : null;
}

function activateProjectForFolder(project: Project): void {
  project.expanded = true;
  state.activeProjectId = project.id;
  scheduleSave();
  renderProjects();
}

/** 顶部/快捷键「新建会话」：先选择本地文件夹作为会话空间；子目录复用所属项目，不在任何项目下才添加项目。 */
export async function newSessionFromFolderPicker(): Promise<void> {
  try {
    const picked = await api.pickFolder();
    if (!picked) return;
    const resolved = resolveProjectForFolder(picked);
    if (!resolved) return;
    activateProjectForFolder(resolved.project);
    newSession(resolved.project.id, { cwd: resolved.cwd ?? null });
  } catch (err) {
    toast(`选择会话文件夹失败：${err instanceof Error ? err.message : String(err)}`, "error");
  }
}

export function addProjectByPath(rawPath: string, opts: { activate?: boolean; expanded?: boolean } = {}): Project | null {
  const path = normalizePath(rawPath);
  if (!path) return null;
  const existing = state.projects.find((p) => samePath(p.path, path));
  if (existing) return existing;
  const project: Project = {
    id: `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    path,
    name: basename(path) || path,
    expanded: opts.expanded !== false,
    addedAt: Date.now(),
  };
  state.projects.push(project);
  if (opts.activate !== false) {
    state.activeProjectId = project.id;
  }
  scheduleSave();
  renderProjects();
  return project;
}

function projectEl(project: Project): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = `project${project.expanded ? " expanded" : ""}`;
  wrap.dataset.id = project.id;

  const row = document.createElement("div");
  row.className = "project-row";
  row.tabIndex = 0;
  row.setAttribute("role", "button");
  row.title = project.path;

  const chevron = document.createElement("span");
  chevron.className = "p-chevron";
  chevron.innerHTML = ico("chevronRight");

  const folder = document.createElement("span");
  folder.className = "p-folder";
  folder.innerHTML = ico(project.expanded ? "folderOpen" : "folder");

  const name = document.createElement("span");
  name.className = "p-name";
  name.textContent = project.name;

  const badge = document.createElement("span");
  badge.className = "p-badge";
  badge.hidden = true;

  const actions = document.createElement("div");
  actions.className = "p-actions";

  const btnNew = document.createElement("button");
  btnNew.className = "icon-btn p-act";
  btnNew.title = "在此项目中新建会话";
  btnNew.innerHTML = ico("plus");
  btnNew.addEventListener("click", (ev) => {
    ev.stopPropagation();
    state.activeProjectId = project.id;
    newSession(project.id);
  });

  const btnRefresh = document.createElement("button");
  btnRefresh.className = "icon-btn p-act";
  btnRefresh.title = "刷新文件列表";
  btnRefresh.innerHTML = ico("refresh");
  btnRefresh.addEventListener("click", (ev) => {
    ev.stopPropagation();
    invalidateDir(project.path);
    renderProjects();
  });

  const btnMore = document.createElement("button");
  btnMore.className = "icon-btn p-act";
  btnMore.title = "更多操作";
  btnMore.innerHTML = ico("more");
  btnMore.addEventListener("click", (ev) => {
    ev.stopPropagation();
    openProjectMenu(btnMore, project);
  });

  actions.append(btnNew, btnRefresh, btnMore);
  row.append(chevron, folder, name, badge, actions);
  wrap.appendChild(row);

  const toggle = () => {
    project.expanded = !project.expanded;
    state.activeProjectId = project.id;
    scheduleSave();
    renderProjects();
  };
  row.addEventListener("click", (ev) => {
    if ((ev.target as HTMLElement).closest(".p-actions")) return;
    toggle();
  });
  row.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    openProjectContextMenu(ev.clientX, ev.clientY, project);
  });
  row.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      toggle();
    } else if (ev.key === "ArrowRight" && !project.expanded) toggle();
    else if (ev.key === "ArrowLeft" && project.expanded) toggle();
  });

  const tree = document.createElement("div");
  tree.className = "project-tree";
  tree.dataset.project = project.id;
  wrap.appendChild(tree);
  if (project.expanded) {
    void renderTree(tree, project, 0);
  }
  return wrap;
}

function syncActiveProject(): void {
  const activeId = state.activeProjectId;
  listEl.querySelectorAll<HTMLElement>(".project").forEach((el) => {
    el.classList.toggle("active", el.dataset.id === activeId);
  });
  updateBadges();
}

function updateBadges(): void {
  if (!listEl) return;
  const counts = new Map<string, { n: number; busy: boolean }>();
  for (const tab of state.sessionTabs.values()) {
    const c = counts.get(tab.projectId) || { n: 0, busy: false };
    c.n++;
    const rt = peekRuntime(tab.id);
    if (rt && (rt.running || rt.permissions.some((p) => p.state === "pending"))) c.busy = true;
    counts.set(tab.projectId, c);
  }
  listEl.querySelectorAll<HTMLElement>(".project").forEach((el) => {
    const id = el.dataset.id || "";
    const info = counts.get(id);
    const badge = el.querySelector<HTMLElement>(".p-badge");
    if (badge) {
      if (info && info.n > 0) {
        badge.hidden = false;
        badge.textContent = info.busy ? `${info.n} · 运行中` : String(info.n);
        badge.classList.toggle("busy", info.busy);
      } else if (peekRuntimeFromProject(id)) {
        badge.hidden = false;
        badge.textContent = "运行中";
        badge.classList.add("busy");
      } else {
        badge.hidden = true;
      }
    }
  });
}

function peekRuntimeFromProject(projectId: string): boolean {
  for (const [tabId, rt] of runtimes) {
    const tab = state.sessionTabs.get(tabId);
    if (tab?.projectId === projectId && (rt.running || rt.historyLoading)) return true;
  }
  return false;
}

export function renderProjects(): void {
  if (!listEl) return;
  const prevScroll = listEl.scrollTop;
  const count = document.getElementById("project-count");
  if (count) count.textContent = state.projects.length ? String(state.projects.length) : "";
  if (!state.projects.length) {
    const empty = document.createElement("div");
    empty.className = "sidebar-empty";
    empty.innerHTML = `<div class="se-icon">${ico("folderPlus")}</div><div class="se-title">还没有项目</div><div class="se-sub">添加本地文件夹，Claude Code 会在其中阅读代码、执行命令并修改文件。</div>`;
    const btn = document.createElement("button");
    btn.className = "btn btn-primary se-btn";
    btn.textContent = "添加项目文件夹";
    btn.addEventListener("click", () => void addProject());
    empty.appendChild(btn);
    listEl.replaceChildren(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const p of state.projects) frag.appendChild(projectEl(p));
  listEl.replaceChildren(frag);
  listEl.scrollTop = prevScroll;
  syncActiveProject();
}

function openProjectMenu(anchor: HTMLElement, project: Project): void {
  const menu = document.createElement("div");
  menu.className = "menu";
  const addItem = (icon: string, label: string, fn: () => void, danger = false, hint = "") => {
    const btn = document.createElement("button");
    btn.className = `menu-item${danger ? " danger" : ""}`;
    btn.innerHTML = `<span class="mi-icon">${ico(icon)}</span><span class="mi-label"></span>${hint ? `<span class="mi-hint">${hint}</span>` : ""}`;
    btn.querySelector(".mi-label")!.textContent = label;
    btn.addEventListener("click", () => {
      pop.close();
      fn();
    });
    menu.appendChild(btn);
  };
  const sep = () => menu.appendChild(Object.assign(document.createElement("div"), { className: "menu-sep" }));
  const pop = openPopover(anchor, menu, { align: "end", width: 232 });

  addItem("plus", "新建会话", () => {
    state.activeProjectId = project.id;
    newSession(project.id);
  });
  addItem("branch", "Git Graph（Git 图谱）", () => {
    openGitGraph(project.path);
  });
  addItem("refresh", "刷新文件列表", () => {
    invalidateDir(project.path);
    renderProjects();
  });
  addItem("folderOpen", "在文件资源管理器中显示", () => void revealInExplorer(project.path));
  addItem("copy", "复制项目路径", () => void copyText(project.path, "已复制项目路径"));
  sep();
  addItem("trash", "从列表移除项目", () => void removeProject(project), true);
}

function openProjectContextMenu(x: number, y: number, project: Project): void {
  const menu = document.createElement("div");
  menu.className = "menu";
  const addItem = (icon: string, label: string, fn: () => void, opts: { danger?: boolean; disabled?: boolean; hint?: string } = {}) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `menu-item${opts.danger ? " danger" : ""}`;
    btn.disabled = !!opts.disabled;
    btn.innerHTML = `<span class="mi-icon">${ico(icon)}</span><span class="mi-label"></span>${opts.hint ? `<span class="mi-hint"></span>` : ""}`;
    (btn.querySelector(".mi-label") as HTMLElement).textContent = label;
    if (opts.hint) (btn.querySelector(".mi-hint") as HTMLElement).textContent = opts.hint;
    btn.addEventListener("click", () => {
      pop.close();
      if (opts.disabled) return;
      fn();
    });
    menu.appendChild(btn);
  };
  const sep = () => menu.appendChild(Object.assign(document.createElement("div"), { className: "menu-sep" }));
  const pop = openMenuAt(x, y, menu, { width: 244 });
  addItem("newChat", "新建会话（当前项目）", () => {
    state.activeProjectId = project.id;
    newSession(project.id);
  });
  addItem("paste", "粘贴到此项目根目录", () => void pasteTreeClip(project.path), { disabled: !treeClip, hint: treeClip ? undefined : "剪贴板为空" });
  addItem("refresh", "刷新文件列表", () => {
    invalidateDir(project.path);
    renderProjects();
  });
  addItem("branch", "Git Graph（Git 图谱）", () => openGitGraph(project.path));
  addItem("folderOpen", "在文件资源管理器中显示", () => void revealInExplorer(project.path));
  addItem("copy", "复制项目路径", () => void copyText(project.path, "已复制项目路径"));
  sep();
  addItem("trash", "从列表移除项目", () => void removeProject(project), { danger: true });
}

export async function removeProject(project: Project): Promise<void> {
  const ok = await confirmDialog({
    title: "移除项目",
    message: `从列表中移除「${project.name}」？\n本地文件不会被删除，相关会话记录仍保留在 Claude Code 中。`,
    confirmText: "移除",
    danger: true,
  });
  if (!ok) return;
  const doomedSessions = [...state.sessionTabs.values()].filter((t) => t.projectId === project.id).map((t) => t.id);
  const doomedFiles = [...state.fileTabs.values()]
    .filter((f) => f.projectId === project.id || isPathInside(project.path, f.path))
    .map((f) => f.id);
  for (const id of doomedSessions) state.sessionTabs.delete(id);
  for (const id of doomedFiles) state.fileTabs.delete(id);
  state.tabOrder = state.tabOrder.filter((r) => !(r.kind === "session" ? doomedSessions.includes(r.id) : doomedFiles.includes(r.id)));
  for (const id of doomedSessions) {
    void disposeSession(id);
  }
  state.projects = state.projects.filter((p) => p.id !== project.id);
  invalidateDir(project.path);
  if (state.active && ((state.active.kind === "session" && doomedSessions.includes(state.active.id)) || (state.active.kind === "file" && doomedFiles.includes(state.active.id)))) {
    const last = state.tabOrder[state.tabOrder.length - 1] as TabRef | undefined;
    state.active = last ? { ...last } : null;
    if (last?.kind === "session") {
      const t = state.sessionTabs.get(last.id);
      if (t) state.activeProjectId = t.projectId;
    }
  }
  if (state.activeProjectId === project.id) {
    const actTab = activeSessionTab();
    state.activeProjectId = actTab?.projectId || state.projects[0]?.id || null;
  }
  if (state.sessionScopePath && samePath(state.sessionScopePath, project.path)) {
    state.sessionScopePath = state.activeProjectId ? projectById(state.activeProjectId)?.path || null : null;
  }
  if (state.active?.kind === "session") {
    const tab = state.sessionTabs.get(state.active.id);
    if (tab && tab.claudeSessionId && !peekRuntime(tab.id)?.historyLoaded) {
      void loadHistory(tab);
    }
  }
  scheduleSave();
  emit("tabs");
  emit("active");
  emit("sidebar");
  renderProjects();
}

/* ----------------------------- file tree ----------------------------- */

/** Open Explorer at a folder, or show a file selected in its folder. */
function revealInExplorer(path: string): void {
  void api.revealPath(path).catch((e) => toast(`无法打开文件资源管理器：${e}`, "error", 4200));
}

export function invalidateDir(root: string): void {
  const rootKey = scopeKey(toForward(normalizePath(root))).replace(/\/+$/, "");
  for (const key of [...state.dirCache.keys()]) {
    if (key === rootKey || key.startsWith(rootKey + "/")) state.dirCache.delete(key);
  }
}

async function ensureDir(path: string, force = false): Promise<DirEntry[] | null> {
  const key = scopeKey(toForward(normalizePath(path))).replace(/\/+$/, "");
  if (!force) {
    const cached = state.dirCache.get(key);
    if (cached) return cached;
  }
  try {
    const res = await api.listDir(path);
    state.dirCache.delete(key);
    state.dirCache.set(key, res.entries);
    while (state.dirCache.size > 96) {
      const first = state.dirCache.keys().next().value as string | undefined;
      if (!first) break;
      state.dirCache.delete(first);
    }
    return res.entries;
  } catch (err) {
    console.warn("list_dir failed", path, err);
    return null;
  }
}

/* ----------------------------- tree context menu ----------------------------- */

interface TreeClip {
  path: string;
  name: string;
  isDir: boolean;
  cut: boolean;
}
let treeClip: TreeClip | null = null;

function forgetExpandedUnder(path: string): void {
  const key = scopeKey(toForward(normalizePath(path))).replace(/\/+$/, "");
  for (const k of [...expandedDirs]) {
    if (k === key || k.startsWith(key + "/")) expandedDirs.delete(k);
  }
}

async function startNewSessionForFolder(folderPath: string): Promise<void> {
  const resolved = resolveProjectForFolder(folderPath);
  if (!resolved) return;
  activateProjectForFolder(resolved.project);
  newSession(resolved.project.id, { cwd: resolved.cwd ?? null });
}

function openTreeMenu(x: number, y: number, project: Project, entry: DirEntry): void {
  const menu = document.createElement("div");
  menu.className = "menu";
  const addItem = (
    icon: string,
    label: string,
    fn: () => void,
    opts: { danger?: boolean; disabled?: boolean; hint?: string } = {},
  ) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `menu-item${opts.danger ? " danger" : ""}`;
    btn.disabled = !!opts.disabled;
    btn.innerHTML = `<span class="mi-icon">${ico(icon)}</span><span class="mi-label"></span>${opts.hint ? `<span class="mi-hint"></span>` : ""}`;
    (btn.querySelector(".mi-label") as HTMLElement).textContent = label;
    if (opts.hint) (btn.querySelector(".mi-hint") as HTMLElement).textContent = opts.hint;
    btn.addEventListener("click", () => {
      pop.close();
      if (opts.disabled) return;
      fn();
    });
    menu.appendChild(btn);
  };
  const sep = () => menu.appendChild(Object.assign(document.createElement("div"), { className: "menu-sep" }));
  const pop = openMenuAt(x, y, menu, { width: 256 });

  if (entry.isDir) {
    addItem("newChat", "新建会话（以此文件夹为会话空间）", () => void startNewSessionForFolder(entry.path));
    sep();
  }
  addItem("external", "打开预览", () => {
    window.dispatchEvent(new CustomEvent("ccs-open-file", { detail: { path: entry.path, projectId: project.id } }));
  });
  addItem("folderOpen", "在文件资源管理器中显示", () => void revealInExplorer(entry.path));
  addItem("copy", "复制", () => {
    treeClip = { path: entry.path, name: entry.name, isDir: entry.isDir, cut: false };
    toast(`已复制“${entry.name}”，在目标文件夹上右键粘贴`, "success", 2000);
  });
  addItem("cut", "剪切", () => {
    treeClip = { path: entry.path, name: entry.name, isDir: entry.isDir, cut: true };
    toast(`已剪切“${entry.name}”，在目标文件夹上右键粘贴`, "info", 2000);
  });
  const destDir = entry.isDir ? entry.path : dirname(entry.path);
  addItem(
    "paste",
    entry.isDir ? "粘贴到此文件夹" : "粘贴到当前目录",
    () => void pasteTreeClip(destDir),
    { disabled: !treeClip, hint: treeClip ? undefined : "剪贴板为空" },
  );
  sep();
  addItem("edit", "重命名…", () => void renameTreeEntry(entry));
  addItem("trash", "删除", () => void deleteTreeEntry(project, entry), { danger: true });
}

async function pasteTreeClip(destDir: string): Promise<void> {
  const clip = treeClip;
  if (!clip || !destDir) return;
  try {
    const target = await api.fsPaste(clip.path, destDir, clip.cut);
    const srcDir = dirname(clip.path);
    if (clip.cut && clip.isDir) forgetExpandedUnder(clip.path);
    if (clip.cut) treeClip = null;
    invalidateDir(destDir);
    if (srcDir && !samePath(srcDir, destDir)) invalidateDir(srcDir);
    renderProjects();
    toast(`已${clip.cut ? "移动" : "复制"}到 ${target}`, "success", 2600);
  } catch (err) {
    toast(`粘贴失败：${err instanceof Error ? err.message : String(err)}`, "error", 5000);
  }
}

async function deleteTreeEntry(_project: Project, entry: DirEntry): Promise<void> {
  const ok = await confirmDialog({
    title: entry.isDir ? "删除文件夹" : "删除文件",
    message: entry.isDir
      ? `确定要永久删除文件夹“${entry.path}”及其中的所有内容吗？此操作无法撤销。`
      : `确定要永久删除文件“${entry.path}”吗？此操作无法撤销。`,
    confirmText: "删除",
    danger: true,
  });
  if (!ok) return;
  try {
    await api.fsDelete(entry.path);
    const parent = dirname(entry.path);
    if (entry.isDir) forgetExpandedUnder(entry.path);
    if (parent) invalidateDir(parent);
    renderProjects();
    toast(`已删除 ${entry.name}`, "success", 2000);
  } catch (err) {
    toast(`删除失败：${err instanceof Error ? err.message : String(err)}`, "error", 5000);
  }
}

async function renameTreeEntry(entry: DirEntry): Promise<void> {
  const next = await promptTextDialog({
    title: entry.isDir ? "重命名文件夹" : "重命名文件",
    message: entry.path,
    value: entry.name,
    confirmText: "重命名",
  });
  if (!next || next === entry.name) return;
  try {
    const target = await api.fsRename(entry.path, next);
    const parent = dirname(entry.path);
    if (entry.isDir) forgetExpandedUnder(entry.path);
    if (parent) invalidateDir(parent);
    renderProjects();
    toast(`已重命名为 ${target}`, "success", 2200);
  } catch (err) {
    toast(`重命名失败：${err instanceof Error ? err.message : String(err)}`, "error", 5000);
  }
}

async function renderTree(container: HTMLElement, project: Project, depth: number): Promise<void> {
  container.replaceChildren();
  const loading = document.createElement("div");
  loading.className = "tree-note";
  loading.textContent = "正在读取…";
  container.appendChild(loading);
  const entries = await ensureDir(project.path);
  container.replaceChildren();
  if (!entries) {
    const err = document.createElement("div");
    err.className = "tree-note error";
    err.textContent = "无法读取该目录";
    container.appendChild(err);
    return;
  }
  if (!entries.length) {
    const empty = document.createElement("div");
    empty.className = "tree-note";
    empty.textContent = "文件夹为空";
    container.appendChild(empty);
    return;
  }
  buildRows(container, project, entries, depth);
}

function buildRows(container: HTMLElement, project: Project, entries: DirEntry[], depth: number): void {
  const frag = document.createDocumentFragment();
  for (const entry of entries) {
    const row = document.createElement("div");
    row.className = `tree-row ${entry.isDir ? "is-dir" : "is-file"}`;
    row.style.setProperty("--depth", String(depth));
    row.dataset.path = entry.path;
    row.title = entry.path;
    if (entry.isDir) {
      const key = scopeKey(toForward(normalizePath(entry.path))).replace(/\/+$/, "");
      const expanded = expandedDirs.has(key);
      row.classList.toggle("open", expanded);
      const caret = document.createElement("span");
      caret.className = "tree-caret";
      caret.innerHTML = ico("chevronRight");
      const ficon = document.createElement("span");
      ficon.className = "tree-ficon";
      ficon.innerHTML = ico(expanded ? "folderOpen" : "folder");
      const name = document.createElement("span");
      name.className = "tree-name";
      name.textContent = entry.name;
      row.append(caret, ficon, name);
      const children = document.createElement("div");
      children.className = `tree-children${expanded ? " open" : ""}`;
      if (expanded) populateChildren(children, project, entry.path, depth + 1, key);
      row.addEventListener("click", () => {
        const nowExpanded = !expandedDirs.has(key);
        if (nowExpanded) expandedDirs.add(key);
        else expandedDirs.delete(key);
        row.classList.toggle("open", nowExpanded);
        ficon.innerHTML = ico(nowExpanded ? "folderOpen" : "folder");
        children.classList.toggle("open", nowExpanded);
        if (nowExpanded) populateChildren(children, project, entry.path, depth + 1, key);
        else children.replaceChildren();
      });
      row.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openTreeMenu(ev.clientX, ev.clientY, project, entry);
      });
      frag.append(row, children);
    } else {
      const spacer = document.createElement("span");
      spacer.className = "tree-caret";
      const icon = document.createElement("span");
      icon.className = "tree-ficon";
      icon.innerHTML = fileIcon(entry.path, 14);
      const name = document.createElement("span");
      name.className = "tree-name";
      name.textContent = entry.name;
      const openBtn = document.createElement("button");
      openBtn.className = "tree-open-btn";
      openBtn.type = "button";
      openBtn.title = "打开文件预览";
      openBtn.setAttribute("aria-label", `打开预览 ${entry.name}`);
      openBtn.innerHTML = ico("external");
      openBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        window.dispatchEvent(new CustomEvent("ccs-open-file", { detail: { path: entry.path, projectId: project.id } }));
      });
      row.title = `${entry.path}\n点击在会话中定位 / 引用，右侧图标打开预览`;
      row.append(spacer, icon, name, openBtn);
      row.addEventListener("click", (ev) => {
        if ((ev.target as HTMLElement).closest(".tree-open-btn")) return;
        // 仅在会话页点击文件时加入输入框下方上下文栏；非会话页不自动打开空会话。
        if (state.active?.kind !== "session" || !activeSessionTab()) {
          toast("请先进入会话页，再点击文件将其加入上下文（右侧图标可打开预览）", "info", 2200);
          return;
        }
        addContextFile(entry.path);
      });
      row.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openTreeMenu(ev.clientX, ev.clientY, project, entry);
      });
      frag.appendChild(row);
    }
  }
  container.appendChild(frag);
}

function populateChildren(container: HTMLElement, project: Project, dirPath: string, depth: number, key: string): void {
  const cached = state.dirCache.get(key);
  if (cached) {
    buildRows(container, project, cached, depth);
    return;
  }
  container.replaceChildren();
  const note = document.createElement("div");
  note.className = "tree-note";
  note.style.setProperty("--depth", String(depth));
  note.textContent = "正在读取…";
  container.appendChild(note);
  void ensureDir(dirPath).then((entries) => {
    if (!expandedDirs.has(key)) return;
    container.replaceChildren();
    if (!entries) {
      const err = document.createElement("div");
      err.className = "tree-note error";
      err.style.setProperty("--depth", String(depth));
      err.textContent = "无法读取该目录";
      container.appendChild(err);
      return;
    }
    if (!entries.length) {
      const empty = document.createElement("div");
      empty.className = "tree-note";
      empty.style.setProperty("--depth", String(depth));
      empty.textContent = "空文件夹";
      container.appendChild(empty);
      return;
    }
    buildRows(container, project, entries, depth);
  });
}

/** Called on startup after loading persisted projects. */
export function refreshSidebarAfterLoad(): void {
  applyLayout();
  applySidebarMode();
  const act = activeSessionTab();
  if (act) state.activeProjectId = act.projectId;
  renderProjects();
  syncActiveProject();
}
