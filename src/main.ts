import "./styles/base.css";
import "./styles/layout.css";
import "./styles/chat.css";
import "./styles/composer.css";
import "./styles/preview.css";
import "./styles/sessions.css";
import "./styles/gitgraph.css";
import "./styles/hud.css";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, type UpdateCheckResult, type UpdatePullResult } from "./backend";
import { initChat, resetRenderedTab, updateHeader } from "./chat";
import { MODES, focusComposer, initComposer } from "./composer";
import { resolveFileRef, sessionRefContext } from "./fileref";
import { initHud } from "./hud";
import { WIN_ICONS, fileIcon, ico } from "./icons";
import { initMarkdownDelegation, markdownCacheStats } from "./markdown";
import { initPreview } from "./preview";
import { initGitGraph, openGitGraph } from "./gitgraph";
import { initSessionsView } from "./sessions";
import { initSessionBridge, loadHistory } from "./session";
import {
  addProjectByPath,
  initSidebar,
  newSessionFromFolderPicker,
  refreshSidebarAfterLoad,
  setCliStatus,
  toggleSidebar,
} from "./sidebar";
import {
  DEFAULT_SIDEBAR_WIDTH,
  activeSessionTab,
  basename,
  buildPersisted,
  defaultSessionManager,
  dirname,
  emit,
  flushSave,
  getRuntime,
  normalizePath,
  on,
  projectById,
  scheduleSave,
  state,
  toast,
} from "./state";
import {
  activateTab,
  closeTab,
  initTabs,
  newSession,
  openFileTab,
  openSessionFromHistory,
  refreshTabs,
} from "./tabs";
import type { FileTab, HistorySession, PersistedState, Project, SessionTab } from "./types";
import {
  CONTEXT_THRESHOLDS,
  getBoolSetting,
  getContextUsageThreshold,
  getInitialPermissionMode,
  setBoolSetting,
  setContextUsageThreshold,
  setInitialPermissionMode,
} from "./settings";
import { closePopover, initUI, isPopoverOpen, openMenuAt, openPopover } from "./ui";
import { formatRelative, truncate } from "./util";

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

async function boot(): Promise<void> {
  initUI();
  initMarkdownDelegation();

  const [persisted, info] = await Promise.all([
    api.loadState().catch((err) => {
      console.warn("load state failed", err);
      return null;
    }),
    api.claudeInfo().catch((err) => ({ found: false, path: "", version: "", error: String(err) })),
  ]);
  state.claudeInfo = info;

  let firstRun = false;
  if (persisted && typeof persisted === "object") {
    applyPersisted(persisted);
  } else {
    firstRun = true;
    state.sidebar = { collapsed: false, width: DEFAULT_SIDEBAR_WIDTH };
    state.theme = "dark";
  }

  // Init UI modules after state is in place so initial renders are correct.
  initTabs();
  initChat();
  initComposer();
  initHud();
  initPreview();
  initSidebar();
  initSessionsView();
  initGitGraph();
  wireGlobalEvents();
  wireTitlebar();
  wireHeaderButtons();
  wireWelcome();
  await initSessionBridge();

  if (firstRun && !state.projects.length) {
    try {
      const dir = await api.defaultProjectDir();
      if (dir) addProjectByPath(dir, { activate: true });
    } catch {
      /* ignore */
    }
  }
  // A light directory probe gives the sidebar fast first paint without blocking boot.
  if (state.projects.length) {
    const meta: Project | undefined = projectById(state.activeProjectId) || state.projects[0];
    if (state.active?.kind === "session") {
      const t = state.sessionTabs.get(state.active.id);
      if (t) state.activeProjectId = t.projectId;
    } else if (meta) {
      state.activeProjectId = meta.id;
    }
  }

  state.initialized = true;
  refreshSidebarAfterLoad();
  setCliStatus(info);
  applyTheme();
  refreshTabs();
  updateHeader();

  // Restore active tab or create one.
  const savedActive = state.active;
  const activeOk =
    savedActive &&
    ((savedActive.kind === "session" && state.sessionTabs.has(savedActive.id)) ||
      (savedActive.kind === "file" && state.fileTabs.has(savedActive.id)) ||
      (savedActive.kind === "git" && savedActive.id === "git"));
  if (activeOk && savedActive) {
    activateTab(savedActive);
    if (savedActive.kind === "session") {
      const tab = state.sessionTabs.get(savedActive.id);
      if (tab && tab.claudeSessionId) void loadHistory(tab);
    }
  } else if (state.tabOrder.length) {
    activateTab(state.tabOrder[state.tabOrder.length - 1]);
  } else if (state.projects.length) {
    state.activeProjectId = state.activeProjectId && projectById(state.activeProjectId) ? state.activeProjectId : state.projects[0].id;
    newSession(state.activeProjectId || undefined);
  } else {
    // No projects yet: show onboarding welcome.
    emit("active");
  }
  updateViews();
  if (state.active?.kind === "session") {
    window.setTimeout(() => {
      const tab = activeSessionTab();
      if (tab && state.active?.kind === "session" && document.activeElement === document.body) focusComposer();
    }, 60);
  }
  startUpdateAutoCheck();
}

/* ------------------------------------------------------------------ */
/* Incremental update: check GitHub for a newer version, show the      */
/* "更新" badge on the settings button, pull it from the settings menu */
/* ------------------------------------------------------------------ */

const UPDATE_CHECK_TTL_MS = 10 * 60_000;
const UPDATE_AUTO_INTERVAL_MS = 3 * 60 * 60_000;
let updateInfo: UpdateCheckResult | null = null;
let updateCheckedAt = 0;
let updateError: string | null = null;
let updateChecking = false;
let updatePulling = false;
let updatePullResult: UpdatePullResult | null = null;
let updatePullError: string | null = null;
let renderUpdateSection: (() => void) | null = null;
let updateAutoStarted = false;

function applyUpdateBadge(): void {
  const btn = document.getElementById("btn-app-settings");
  if (!btn) return;
  const avail = !!updateInfo && updateInfo.available;
  let badge = btn.querySelector<HTMLElement>(".update-badge");
  if (avail) {
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "update-badge";
      badge.textContent = "更新";
      btn.appendChild(badge);
    }
    btn.classList.add("has-update");
    btn.title = `应用设置 · 有可用更新 v${updateInfo!.latest}（当前 v${updateInfo!.current}）`;
  } else {
    badge?.remove();
    btn.classList.remove("has-update");
    btn.title = "应用设置（通知 / 阅读 / 初始权限模式）";
  }
}

async function checkForUpdate(force = false): Promise<void> {
  if (updateChecking || updatePulling) return;
  if (!force && updateInfo && Date.now() - updateCheckedAt < UPDATE_CHECK_TTL_MS) return;
  updateChecking = true;
  updateError = null;
  renderUpdateSection?.();
  try {
    const res = await api.updateCheck();
    if (updateInfo && updateInfo.latest !== res.latest) {
      updatePullResult = null;
      updatePullError = null;
    }
    updateInfo = res;
    updateCheckedAt = Date.now();
  } catch (err) {
    updateError = err instanceof Error ? err.message : String(err);
  } finally {
    updateChecking = false;
  }
  applyUpdateBadge();
  renderUpdateSection?.();
}

function startUpdateAutoCheck(): void {
  if (updateAutoStarted) return;
  updateAutoStarted = true;
  void checkForUpdate();
  window.setInterval(() => void checkForUpdate(), UPDATE_AUTO_INTERVAL_MS);
}

/** The package to download for a release: installer first, then portable exe, then any exe / zip. */
function pickUpdateAsset(info: UpdateCheckResult): { name: string; url: string; browserUrl: string } | null {
  const assets = info.assets || [];
  if (!assets.length) return null;
  const find = (re: RegExp) => assets.find((a) => re.test(a.name));
  const a = find(/-setup\.exe$/i) || find(/portable.*\.exe$/i) || find(/\.exe$/i) || find(/\.zip$/i) || assets[0];
  return a ? { name: a.name, url: a.url, browserUrl: a.browserUrl } : null;
}

async function pullUpdate(): Promise<void> {
  if (updatePulling || !updateInfo || !updateInfo.available) return;
  updatePulling = true;
  updatePullError = null;
  updatePullResult = null;
  const info = updateInfo;
  renderUpdateSection?.();
  try {
    const asset = info.kind === "release" ? pickUpdateAsset(info) : null;
    updatePullResult = await api.updatePull(info.kind, info.latest, asset?.name ?? null, asset?.url ?? null, asset?.browserUrl ?? null);
  } catch (err) {
    updatePullError = err instanceof Error ? err.message : String(err);
  } finally {
    updatePulling = false;
  }
  renderUpdateSection?.();
  if (updatePullResult) void checkForUpdate(true);
}

/** The "版本与更新" block at the bottom of the app settings panel. */
function addUpdateSection(group: HTMLElement): void {
  const box = document.createElement("div");
  box.className = "settings-update";
  group.appendChild(box);
  renderUpdateSection = () => {
    const info = updateInfo;
    const avail = !!info && info.available;
    box.replaceChildren();

    const head = document.createElement("div");
    head.className = "settings-update-head";
    const title = document.createElement("div");
    title.className = "settings-label";
    title.textContent = "当前版本";
    const ver = document.createElement("div");
    ver.className = "settings-update-ver";
    ver.textContent = `v${info?.current || "1.0.0"}`;
    head.append(title, ver);
    box.appendChild(head);

    const status = document.createElement("div");
    status.className = "settings-update-status";
    const actions = document.createElement("div");
    actions.className = "settings-update-actions";
    const addBtn = (label: string, cls: string, fn: () => void, disabled = false) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `btn ${cls}`;
      b.textContent = label;
      b.disabled = disabled;
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        fn();
      });
      actions.appendChild(b);
      return b;
    };
    const setBusy = (text: string) => {
      status.classList.add("busy");
      const spin = document.createElement("span");
      spin.className = "mini-spin";
      status.append(spin, document.createElement("span"));
      (status.lastChild as HTMLElement).textContent = text;
    };

    if (updatePulling) {
      setBusy("正在拉取更新…");
      addBtn("拉取中…", "btn-primary", () => {}, true);
    } else if (updatePullResult) {
      const r = updatePullResult;
      status.classList.add("ok");
      if (r.kind === "source-git") {
        status.textContent = r.updated
          ? `已拉取最新代码：${r.before} → ${r.after}${r.version ? `（v${r.version}）` : ""}。重新构建并重启应用后生效。`
          : `代码已是最新${r.after ? `（${r.after}）` : ""}。`;
        if (r.root) addBtn("打开所在位置", "btn-ghost", () => void api.revealInExplorer(r.root!));
      } else if (r.kind === "release") {
        status.textContent = `已下载 v${r.version || info?.latest || ""} 更新包：${r.name || ""}。运行安装包即可完成更新。`;
        if (r.path) addBtn("运行安装包", "btn-primary", () => void api.openExternalPath(r.path!).catch((e) => toast(String(e), "error")));
      } else {
        status.textContent = `已下载 v${r.version || info?.latest || ""} 源码包：${r.path || ""}`;
        if (r.path) addBtn("打开", "btn-primary", () => void api.openExternalPath(r.path!).catch((e) => toast(String(e), "error")));
      }
      addBtn("重新检查", "btn-ghost", () => {
        updatePullResult = null;
        updatePullError = null;
        void checkForUpdate(true);
      });
    } else if (updatePullError) {
      status.classList.add("err");
      status.textContent = `拉取更新失败：${updatePullError}`;
      if (avail) addBtn("重试拉取", "btn-primary", () => void pullUpdate());
      addBtn("重新检查", "btn-ghost", () => {
        updatePullError = null;
        void checkForUpdate(true);
      });
    } else if (updateChecking && !info) {
      setBusy("正在检查更新…");
    } else if (!info) {
      status.classList.add("err");
      status.textContent = `检查更新失败：${updateError || "未知错误"}`;
      addBtn("重试", "btn-ghost", () => void checkForUpdate(true));
    } else if (avail) {
      status.classList.add("avail");
      const dot = document.createElement("span");
      dot.className = "upd-dot";
      const txt = document.createElement("span");
      txt.append("发现新版本 ");
      const b = document.createElement("b");
      b.textContent = `v${info.latest}`;
      txt.append(b, info.kind === "repo" ? "（源码仓库）" : "");
      status.append(dot, txt);
      addBtn("拉取更新", "btn-primary upd-pull", () => void pullUpdate());
      addBtn("重新检查", "btn-ghost", () => void checkForUpdate(true), updateChecking);
    } else {
      status.classList.add("idle");
      status.textContent = updateError ? `检查更新失败：${updateError}` : "已是最新版本";
      addBtn("检查更新", "btn-ghost", () => void checkForUpdate(true), updateChecking);
    }
    box.appendChild(status);
    if (avail && info?.notes && info.notes.trim() && !updatePulling) {
      const notes = document.createElement("div");
      notes.className = "settings-update-notes";
      notes.textContent = info.notes.trim().slice(0, 240);
      box.appendChild(notes);
    }
    box.appendChild(actions);
  };
  renderUpdateSection();
  void checkForUpdate();
}

function applyPersisted(p: PersistedState): void {
  state.projects = Array.isArray(p.projects) ? p.projects.filter((x) => x && x.id && x.path) : [];
  state.sidebar = {
    collapsed: !!p.sidebar?.collapsed,
    width: Math.min(460, Math.max(200, p.sidebar?.width || DEFAULT_SIDEBAR_WIDTH)),
  };
  state.sidebarMode = p.sidebarMode === "sessions" ? "sessions" : "projects";
  state.sessionScopePath = p.sessionScopePath || null;
  state.sessionManager = { ...defaultSessionManager(), ...(p.sessionManager || {}) };
  const oldManager = p.sessionManager as (Partial<PersistedState["sessionManager"]> | undefined);
  if (oldManager && !("managedSessionIds" in oldManager)) {
    // State written before the scan-and-select importer existed showed every session of a scope.
    state.sessionManager.managedSessionIds = null;
  } else {
    state.sessionManager.managedSessionIds = Array.isArray(oldManager?.managedSessionIds) ? [...oldManager!.managedSessionIds!] : [];
  }
  state.sessionManager.archivedIds = Array.isArray(p.sessionManager?.archivedIds) ? [...p.sessionManager.archivedIds] : [];
  state.sessionManager.vscodeOpenIds = Array.isArray(p.sessionManager?.vscodeOpenIds) ? [...p.sessionManager.vscodeOpenIds] : [];
  state.sessionManager.vscodeUserDirs = Array.isArray(p.sessionManager?.vscodeUserDirs) ? [...p.sessionManager.vscodeUserDirs] : [];
  state.sessionManager.unreadIds = Array.isArray(p.sessionManager?.unreadIds) ? [...p.sessionManager.unreadIds] : [];
  state.sessionManager.titles = { ...(p.sessionManager?.titles || {}) };
  state.sessionManager.vscodeTitles = { ...(p.sessionManager?.vscodeTitles || {}) };
  state.sessionManager.groupsByScope = { ...(p.sessionManager?.groupsByScope || {}) };
  state.sessionManager.sessionProjects = { ...(p.sessionManager?.sessionProjects || {}) };
  state.theme = p.theme === "light" ? "light" : "dark";
  state.activeProjectId = p.activeProjectId || null;
  state.sessionTabs.clear();
  state.fileTabs.clear();
  state.tabOrder = [];
  const sessions = Array.isArray(p.sessionTabs) ? p.sessionTabs : [];
  for (const raw of sessions) {
    if (!raw || !raw.id || !raw.projectId) continue;
    const tab: SessionTab = {
      kind: "session",
      id: raw.id,
      projectId: raw.projectId,
      cwd: typeof raw.cwd === "string" && raw.cwd ? raw.cwd : undefined,
      title: raw.title || "新会话",
      customTitle: raw.customTitle,
      claudeSessionId: raw.claudeSessionId,
      bookmarked: !!raw.bookmarked,
      draft: typeof raw.draft === "string" ? raw.draft : "",
      attachments: [],
      contextFiles: (() => {
        const arr = Array.isArray(raw.contextFiles)
          ? raw.contextFiles.filter((x: any) => typeof x === "string" && x)
          : [];
        return arr.length ? [arr[arr.length - 1]] : [];
      })(),
      includeClaudeMd: raw.includeClaudeMd !== false,
      model: raw.model || "",
      effort: raw.effort || "",
      mode: raw.mode || "auto",
      createdAt: raw.createdAt || Date.now(),
      updatedAt: raw.updatedAt || Date.now(),
      contextWindow: typeof raw.contextWindow === "number" && raw.contextWindow > 0 ? raw.contextWindow : undefined,
      bookmarks: Array.isArray(raw.bookmarks)
        ? raw.bookmarks
            .filter((b: any) => b && typeof b.key === "string" && typeof b.text === "string")
            .map((b: any) => ({
              key: b.key,
              ...(typeof b.messageId === "string" ? { messageId: b.messageId } : {}),
              text: b.text,
              at: typeof b.at === "number" ? b.at : Date.now(),
            }))
        : undefined,
    };
    state.sessionTabs.set(tab.id, tab);
  }
  const files = Array.isArray(p.fileTabs) ? p.fileTabs : [];
  for (const raw of files) {
    if (!raw || !raw.id || !raw.path) continue;
    const tab: FileTab = {
      kind: "file",
      id: raw.id,
      path: raw.path,
      name: raw.name || basename(raw.path),
      projectId: raw.projectId,
      line: raw.line,
    };
    state.fileTabs.set(tab.id, tab);
  }
  const order = Array.isArray(p.tabOrder) ? p.tabOrder : [];
  for (const ref of order) {
    if (!ref || (ref.kind !== "session" && ref.kind !== "file" && ref.kind !== "git")) continue;
    if (ref.kind === "session" && !state.sessionTabs.has(ref.id)) continue;
    if (ref.kind === "file" && !state.fileTabs.has(ref.id)) continue;
    if (ref.kind === "git" && ref.id !== "git") continue;
    if (state.tabOrder.some((r) => r.kind === ref.kind && r.id === ref.id)) continue;
    state.tabOrder.push({ kind: ref.kind, id: ref.id });
  }
  // Ensure every restored tab is present in the tab order.
  for (const id of state.sessionTabs.keys()) {
    if (!state.tabOrder.some((r) => r.kind === "session" && r.id === id)) state.tabOrder.push({ kind: "session", id });
  }
  for (const id of state.fileTabs.keys()) {
    if (!state.tabOrder.some((r) => r.kind === "file" && r.id === id)) state.tabOrder.push({ kind: "file", id });
  }
  const activeValid =
    !!p.active &&
    ((p.active.kind === "session" && state.sessionTabs.has(p.active.id)) ||
      (p.active.kind === "file" && state.fileTabs.has(p.active.id)) ||
      (p.active.kind === "git" && p.active.id === "git" && state.tabOrder.some((r) => r.kind === "git" && r.id === "git")));
  state.active = activeValid ? { ...p.active! } : null;
  if (!state.projects.length) {
    state.active = null;
    state.tabOrder = [];
    state.sessionTabs.clear();
    state.fileTabs.clear();
  }
}

/* ------------------------------------------------------------------ */
/* Theme + titlebar                                                    */
/* ------------------------------------------------------------------ */

function applyTheme(): void {
  document.body.dataset.theme = state.theme;
  const btn = document.getElementById("btn-theme");
  if (btn) {
    btn.innerHTML = ico(state.theme === "dark" ? "sun" : "moon");
    btn.title = state.theme === "dark" ? "切换到浅色主题" : "切换到深色主题";
    btn.setAttribute("aria-label", btn.title);
  }
}

function toggleTheme(): void {
  state.theme = state.theme === "dark" ? "light" : "dark";
  applyTheme();
  scheduleSave();
  emit("theme");
}

/** Where the last click landed, so a picker menu opens next to what was clicked. */
const lastPointer = { x: 0, y: 0 };

function wireGlobalEvents(): void {
  document.addEventListener(
    "pointerdown",
    (ev) => {
      lastPointer.x = ev.clientX;
      lastPointer.y = ev.clientY;
    },
    true,
  );

  window.addEventListener("ccs-open-file", (ev) => {
    const detail = (ev as CustomEvent).detail || {};
    const path = typeof detail.path === "string" ? detail.path : "";
    if (!path) return;
    let projectId: string | undefined = detail.projectId;
    if (!projectId) {
      const s = activeSessionTab();
      projectId = s?.projectId;
    }
    const opts = {
      projectId,
      line: typeof detail.line === "number" ? detail.line : undefined,
      newTab: detail.newTab === true,
    };
    const rel = typeof detail.rel === "string" ? detail.rel : "";
    if (rel) {
      void openFileReference(rel, typeof detail.base === "string" ? detail.base : undefined, opts);
      return;
    }
    openFileTab(normalizePath(path), opts);
  });

  document.getElementById("btn-theme")?.addEventListener("click", toggleTheme);

  on("active", () => {
    updateViews();
    document.getElementById("btn-git-graph")?.classList.toggle("active", state.active?.kind === "git");
  });
  document.getElementById("btn-git-graph")?.classList.toggle("active", state.active?.kind === "git");

  window.addEventListener("keydown", (ev) => {
    const ctrl = ev.ctrlKey || ev.metaKey;
    if (ctrl && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === "b") {
      ev.preventDefault();
      toggleSidebar();
      return;
    }
    if (ctrl && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === "n") {
      ev.preventDefault();
      void newSessionFromFolderPicker();
      return;
    }
  });

  void api
    .onNotificationClick((p) => {
      const tabId = p?.tabId;
      if (!tabId || !state.sessionTabs.has(tabId)) return;
      activateTab({ kind: "session", id: tabId });
    })
    .catch(() => {});

  window.addEventListener("beforeunload", () => {
    if (state.initialized) void flushSave();
  });
  document.addEventListener("unhandledrejection", (ev) => {
    console.error("[unhandledrejection]", (ev as PromiseRejectionEvent).reason);
  });
}

/**
 * A relative path in a reply points where Claude wrote it from, which is often a
 * repository below the session's working directory. Look it up before giving up.
 */
async function openFileReference(
  ref: string,
  base: string | undefined,
  opts: { projectId?: string; line?: number; newTab: boolean },
): Promise<void> {
  const res = await resolveFileRef(ref, sessionRefContext(base)).catch(() => null);
  if (res && "path" in res) {
    openFileTab(res.path, opts);
    return;
  }
  if (res && "choices" in res && res.choices.length) {
    if (res.choices.length === 1) {
      openFileTab(res.choices[0], opts);
      return;
    }
    chooseFileRef(ref, res.choices, opts);
    return;
  }
  toast(`没有找到 ${ref}：会话目录、Claude 操作过的目录和项目内都没有这个路径`, "error", 4200);
}

/** Several files end with the same relative path: let the user pick the one meant. */
function chooseFileRef(ref: string, choices: string[], opts: { projectId?: string; line?: number; newTab: boolean }): void {
  const menu = document.createElement("div");
  menu.className = "menu";
  const head = document.createElement("div");
  head.className = "menu-section";
  head.textContent = `“${truncate(ref, 48)}”对应多个文件，请选择`;
  menu.appendChild(head);
  for (const p of choices.slice(0, 8)) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "menu-item";
    const ic = document.createElement("span");
    ic.className = "mi-icon";
    ic.innerHTML = fileIcon(p, 17);
    const body = document.createElement("span");
    body.className = "mi-body";
    const title = document.createElement("span");
    title.className = "mi-label";
    title.textContent = basename(p);
    const desc = document.createElement("span");
    desc.className = "mi-desc";
    desc.textContent = dirname(p);
    body.append(title, desc);
    b.append(ic, body);
    b.addEventListener("click", () => {
      closePopover();
      openFileTab(p, opts);
    });
    menu.appendChild(b);
  }
  openMenuAt(lastPointer.x, lastPointer.y, menu, { width: 400, placement: "bottom" });
}

function wireChatFontSlider(): void {
  const slider = document.getElementById("chat-font-slider") as HTMLInputElement | null;
  const valEl = document.getElementById("chat-font-value");
  if (!slider) return;
  const icoEl = document.getElementById("sh-font-ico");
  if (icoEl) icoEl.innerHTML = ico("fontSize");
  const apply = (pct: number) => {
    const v = Math.max(85, Math.min(140, Math.round(Number.isFinite(pct) ? pct : 100)));
    const sv = document.getElementById("session-view");
    if (sv) sv.style.setProperty("--chat-scale", String(v / 100));
    if (valEl) valEl.textContent = `${v}%`;
    slider.value = String(v);
    slider.style.setProperty("--fill", `${((v - 85) / (140 - 85)) * 100}%`);
    slider.closest(".sh-font")?.setAttribute("title", `拖动调节会话页文字大小（当前 ${v}%）`);
  };
  let saved = 100;
  try {
    const raw = localStorage.getItem("ccs.chatFontScale");
    if (raw) saved = Number(raw) || 100;
  } catch {
    /* ignore */
  }
  apply(saved);
  slider.addEventListener("input", () => {
    const v = Math.max(85, Math.min(140, Math.round(Number(slider.value) || 100)));
    apply(v);
    try {
      localStorage.setItem("ccs.chatFontScale", String(v));
    } catch {
      /* ignore */
    }
  });
}

function promptCloseChoice(): Promise<"minimize" | "exit" | "cancel"> {
  return new Promise((resolve) => {
    const root = document.getElementById("modal-root")!;
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay close-choice-overlay";
    const card = document.createElement("div");
    card.className = "modal-card close-choice-card";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    const icon = document.createElement("div");
    icon.className = "close-choice-ico";
    icon.innerHTML = ico("alert");
    const h = document.createElement("div");
    h.className = "modal-title";
    h.textContent = "要关闭 Claude Code Studio 吗？";
    const msg = document.createElement("div");
    msg.className = "modal-message";
    msg.textContent = "可以选择最小化到任务栏（任务会继续在后台运行，完成后通过系统通知提醒），或直接退出应用。";
    const actions = document.createElement("div");
    actions.className = "modal-actions close-choice-actions";
    const cancel = document.createElement("button");
    cancel.className = "btn btn-ghost";
    cancel.textContent = "取消";
    const minimize = document.createElement("button");
    minimize.className = "btn btn-primary";
    minimize.textContent = "最小化";
    const exit = document.createElement("button");
    exit.className = "btn btn-danger";
    exit.textContent = "退出应用";
    actions.append(cancel, minimize, exit);
    card.append(icon, h, msg, actions);
    overlay.appendChild(card);
    root.appendChild(overlay);
    let done = false;
    const finish = (val: "minimize" | "exit" | "cancel") => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey, true);
      overlay.classList.add("leaving");
      window.setTimeout(() => overlay.remove(), 130);
      resolve(val);
    };
    const onKey = (ev: KeyboardEvent) => {
      ev.stopPropagation();
      if (ev.key === "Escape") {
        ev.preventDefault();
        finish("cancel");
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        finish("minimize");
      }
    };
    cancel.addEventListener("click", () => finish("cancel"));
    minimize.addEventListener("click", () => finish("minimize"));
    exit.addEventListener("click", () => finish("exit"));
    overlay.addEventListener("pointerdown", (ev) => {
      if (ev.target === overlay) finish("cancel");
    });
    document.addEventListener("keydown", onKey, true);
    window.setTimeout(() => minimize.focus(), 0);
  });
}

let closeChoiceOpen = false;
async function promptCloseAction(): Promise<void> {
  if (closeChoiceOpen) return;
  closeChoiceOpen = true;
  try {
    const win = getCurrentWindow();
    const action = await promptCloseChoice();
    if (action === "minimize") {
      try {
        await flushSave();
      } catch {
        /* ignore */
      }
      await win.minimize();
    } else if (action === "exit") {
      try {
        await flushSave();
      } catch {
        /* ignore */
      }
      await win.destroy();
    }
  } catch (err) {
    console.warn("close action failed", err);
  } finally {
    closeChoiceOpen = false;
  }
}

function applyReadingClasses(): void {
  document.body.classList.toggle("hide-timestamps", !getBoolSetting("showTimestamps"));
  document.body.classList.toggle("focus-view", getBoolSetting("focusView"));
  document.getElementById("btn-focus-view")?.classList.toggle("active", getBoolSetting("focusView"));
}

function openAppSettings(anchor: HTMLElement): void {
  if (isPopoverOpen(anchor)) {
    closePopover();
    return;
  }
  // A fixed header + a scrollable body of grouped cards, so the panel stays usable on a
  // small window (nothing is cut off; the long list scrolls inside the body).
  const panel = document.createElement("div");
  panel.className = "settings-panel";

  const head = document.createElement("div");
  head.className = "settings-head";
  const headIco = document.createElement("span");
  headIco.className = "settings-head-ico";
  headIco.innerHTML = ico("gear");
  const headTexts = document.createElement("div");
  headTexts.className = "settings-head-texts";
  const headTitle = document.createElement("div");
  headTitle.className = "settings-head-title";
  headTitle.textContent = "应用设置";
  const headSub = document.createElement("div");
  headSub.className = "settings-head-sub";
  headSub.textContent = "偏好修改即时生效并自动保存";
  headTexts.append(headTitle, headSub);
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "settings-close";
  closeBtn.title = "关闭";
  closeBtn.setAttribute("aria-label", "关闭设置");
  closeBtn.innerHTML = ico("close");
  closeBtn.addEventListener("click", () => closePopover());
  head.append(headIco, headTexts, closeBtn);
  panel.appendChild(head);

  const body = document.createElement("div");
  body.className = "settings-body";
  panel.appendChild(body);

  const addGroup = (title: string): HTMLElement => {
    const group = document.createElement("section");
    group.className = "settings-group";
    const t = document.createElement("div");
    t.className = "settings-group-title";
    t.textContent = title;
    group.appendChild(t);
    body.appendChild(group);
    return group;
  };
  const addToggle = (
    parent: HTMLElement,
    key: "systemNotifications" | "focusView" | "pinPrompt" | "showTimestamps",
    icon: string,
    tone: string,
    label: string,
    desc: string,
  ) => {
    const row = document.createElement("label");
    row.className = "settings-row is-clickable";
    const ic = document.createElement("span");
    ic.className = `settings-row-ico tone-${tone}`;
    ic.innerHTML = ico(icon);
    const texts = document.createElement("span");
    texts.className = "settings-texts";
    const l = document.createElement("span");
    l.className = "settings-label";
    l.textContent = label;
    const d = document.createElement("span");
    d.className = "settings-desc";
    d.textContent = desc;
    texts.append(l, d);
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.className = "switch";
    cb.checked = getBoolSetting(key);
    cb.setAttribute("aria-label", label);
    cb.addEventListener("change", () => setBoolSetting(key, cb.checked));
    row.append(ic, texts, cb);
    parent.appendChild(row);
  };

  const readGroup = addGroup("界面与阅读");
  addToggle(
    readGroup,
    "systemNotifications",
    "bell",
    "blue",
    "系统通知",
    "任务完成或需要确认、回答、审阅计划时发送系统通知，点击通知可定位到对应会话",
  );
  addToggle(readGroup, "focusView", "eye", "purple", "专注视图", "折叠工具调用与活动行，只突出你的提问和 Claude 的回复；点击单个工具行仍可展开");
  addToggle(readGroup, "pinPrompt", "pin", "green", "置顶提问", "向上滚动查看回复时，在会话顶部固定显示当前提问，点击可回到提问位置");
  addToggle(readGroup, "showTimestamps", "clock", "amber", "显示消息时间戳", "在消息旁显示发送时间");

  const sessionGroup = addGroup("会话与上下文");
  addContextThresholdSetting(sessionGroup);
  const consumeEscape = addPermissionModeSetting(sessionGroup);
  const updateGroup = addGroup("版本与更新");
  addUpdateSection(updateGroup);

  openPopover(anchor, panel, {
    align: "start",
    placement: "top",
    width: 360,
    className: "app-settings-popover",
    // Escape first closes the open mode list; a second Escape closes the settings.
    onEscape: consumeEscape,
    onClose: () => {
      renderUpdateSection = null;
    },
  });
}

/**
 * "上下文占比显示阈值": the usage ring next to the composer's «+» only appears once usage
 * passes this share of the window (always / 30% / 50% / 70%). Clicking the ring compacts.
 */
function addContextThresholdSetting(group: HTMLElement): void {
  const row = document.createElement("div");
  row.className = "settings-row is-stack";
  const top = document.createElement("div");
  top.className = "settings-row-top";
  const ic = document.createElement("span");
  ic.className = "settings-row-ico tone-amber";
  ic.innerHTML = ico("sliders");
  const texts = document.createElement("div");
  texts.className = "settings-texts";
  const label = document.createElement("div");
  label.className = "settings-label";
  label.textContent = "上下文占比显示阈值";
  const desc = document.createElement("div");
  desc.className = "settings-desc";
  desc.textContent = "上下文占用超过该比例后才显示圆环；点击圆环可立即压缩上下文（/compact）";
  texts.append(label, desc);
  top.append(ic, texts);
  const seg = document.createElement("div");
  seg.className = "seg-control";
  seg.setAttribute("role", "group");
  seg.setAttribute("aria-label", "上下文占比显示阈值");
  for (const v of CONTEXT_THRESHOLDS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `seg-btn${getContextUsageThreshold() === v ? " active" : ""}`;
    b.textContent = v === 0 ? "总是显示" : `${v}%`;
    b.title = v === 0 ? "达到任何占比都显示" : `上下文占用达到 ${v}% 时显示`;
    b.addEventListener("click", () => {
      setContextUsageThreshold(v);
      seg.querySelectorAll(".seg-btn").forEach((x) => x.classList.toggle("active", x === b));
    });
    seg.appendChild(b);
  }
  row.append(top, seg);
  group.appendChild(row);
}

/**
 * "新会话初始权限模式": a select in the app's own style. Each mode shows its icon
 * and what it means, the current one is ticked. Returns the handler that closes
 * the list when it is open.
 */
function addPermissionModeSetting(group: HTMLElement): () => boolean {
  // Manual is the default, so it leads; the rest keep the composer's order.
  const modes = [...MODES].sort((a, b) => (a.value === "default" ? -1 : b.value === "default" ? 1 : 0));
  const row = document.createElement("div");
  row.className = "settings-row is-stack";

  const top = document.createElement("div");
  top.className = "settings-row-top";
  const rowIco = document.createElement("span");
  rowIco.className = "settings-row-ico";
  const texts = document.createElement("div");
  texts.className = "settings-texts";
  const label = document.createElement("label");
  label.className = "settings-label";
  label.textContent = "新会话初始权限模式";
  const desc = document.createElement("div");
  desc.className = "settings-desc";
  desc.textContent = "新建会话时使用的权限模式，不影响已有会话";
  texts.append(label, desc);
  top.append(rowIco, texts);

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "settings-select";
  btn.setAttribute("aria-haspopup", "listbox");
  btn.setAttribute("aria-expanded", "false");
  let panel: HTMLElement | null = null;
  let detachPanel: (() => void) | null = null;

  const current = () => modes.find((m) => m.value === getInitialPermissionMode()) || modes[0];
  const renderValue = (): void => {
    const m = current();
    rowIco.className = `settings-row-ico mode-ico mode-${m.value}`;
    rowIco.innerHTML = ico(m.icon);
    const ic = document.createElement("span");
    ic.className = `ss-ico mode-ico mode-${m.value}`;
    ic.innerHTML = ico(m.icon);
    const name = document.createElement("span");
    name.className = "ss-label";
    name.textContent = m.label;
    const chev = document.createElement("span");
    chev.className = "ss-chev";
    chev.innerHTML = ico("chevronDown");
    btn.replaceChildren(ic, name, chev);
    btn.title = m.desc;
  };
  const closePanel = (refocus: boolean): void => {
    if (!panel) return;
    detachPanel?.();
    detachPanel = null;
    panel.remove();
    panel = null;
    btn.setAttribute("aria-expanded", "false");
    btn.classList.remove("open");
    if (refocus) btn.focus();
  };
  const choose = (m: (typeof modes)[number]): void => {
    closePanel(true);
    if (m.value === getInitialPermissionMode()) return;
    setInitialPermissionMode(m.value);
    renderValue();
    toast(`新会话初始权限模式：${m.label}`, "info", 1800);
  };
  const openPanel = (): void => {
    const pop = btn.closest<HTMLElement>(".popover");
    if (!pop) return;
    panel = document.createElement("div");
    panel.className = "settings-select-panel";
    panel.setAttribute("role", "listbox");
    panel.setAttribute("aria-label", "新会话初始权限模式");
    const list = panel;
    const selected = getInitialPermissionMode();
    modes.forEach((m) => {
      const o = document.createElement("button");
      o.type = "button";
      o.className = `ss-option${m.value === selected ? " selected" : ""}${m.danger ? " danger" : ""}`;
      o.setAttribute("role", "option");
      o.setAttribute("aria-selected", m.value === selected ? "true" : "false");
      const ic = document.createElement("span");
      ic.className = `ss-ico mode-ico mode-${m.value}`;
      ic.innerHTML = ico(m.icon);
      const body = document.createElement("span");
      body.className = "ss-body";
      const title = document.createElement("span");
      title.className = "ss-title";
      title.textContent = m.value === "default" ? `${m.label}（默认）` : m.label;
      const d = document.createElement("span");
      d.className = "ss-desc";
      d.textContent = m.desc;
      body.append(title, d);
      const check = document.createElement("span");
      check.className = "ss-check";
      check.innerHTML = m.value === selected ? ico("check") : "";
      o.append(ic, body, check);
      o.addEventListener("click", () => choose(m));
      o.addEventListener("pointerenter", () => o.focus({ preventScroll: true }));
      list.appendChild(o);
    });
    // The list is fixed to the viewport, so it is never clipped by the scrollable body or
    // carried away when the body scrolls; it opens directly below its trigger, or above it
    // when there is more room there.
    pop.appendChild(panel);
    const br = btn.getBoundingClientRect();
    const margin = 8;
    const width = Math.round(Math.min(Math.max(br.width, 240), window.innerWidth - margin * 2));
    panel.style.width = `${width}px`;
    const maxH = Math.max(120, window.innerHeight - margin * 2);
    panel.style.maxHeight = `${maxH}px`;
    panel.style.overflowY = "auto";
    const ph = panel.offsetHeight;
    let top = br.bottom + 6;
    if (top + ph > window.innerHeight - margin) top = br.top - ph - 6;
    top = Math.max(margin, Math.min(top, window.innerHeight - ph - margin));
    const left = Math.max(margin, Math.min(Math.round(br.left), window.innerWidth - width - margin));
    panel.style.left = `${left}px`;
    panel.style.top = `${Math.round(top)}px`;
    btn.setAttribute("aria-expanded", "true");
    btn.classList.add("open");
    panel.addEventListener("keydown", (ev) => {
      const opts = [...list.querySelectorAll<HTMLElement>(".ss-option")];
      const idx = opts.indexOf(document.activeElement as HTMLElement);
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        closePanel(true);
      } else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        opts[(idx + (ev.key === "ArrowDown" ? 1 : -1) + opts.length) % opts.length]?.focus({ preventScroll: true });
      } else if (ev.key === "Tab") {
        closePanel(false);
      }
    });
    // A press anywhere else (on a switch, outside the list) or scrolling the panel's body
    // closes the list; listeners live only while it is open.
    const onDocDown = (ev: PointerEvent) => {
      const t = ev.target as Node;
      if (panel && !panel.contains(t) && !btn.contains(t)) closePanel(false);
    };
    const onScroll = (ev: Event) => {
      const t = ev.target as Node;
      if (panel && !panel.contains(t)) closePanel(false);
    };
    document.addEventListener("pointerdown", onDocDown, true);
    pop.addEventListener("scroll", onScroll, true);
    detachPanel = () => {
      document.removeEventListener("pointerdown", onDocDown, true);
      pop.removeEventListener("scroll", onScroll, true);
    };
    window.setTimeout(() => list.querySelector<HTMLElement>(".ss-option.selected")?.focus({ preventScroll: true }), 0);
  };
  btn.addEventListener("click", () => (panel ? closePanel(true) : openPanel()));
  label.addEventListener("click", () => btn.click());

  renderValue();
  row.append(top, btn);
  group.appendChild(row);
  return () => {
    if (!panel) return false;
    closePanel(true);
    return true;
  };
}

function wireTitlebar(): void {
  const sidebarBtn = document.getElementById("titlebar-sidebar");
  if (sidebarBtn) {
    sidebarBtn.innerHTML = ico("panelLeft");
    sidebarBtn.addEventListener("click", () => toggleSidebar());
  }
  document.getElementById("win-min")!.innerHTML = WIN_ICONS.min;
  document.getElementById("win-max")!.innerHTML = WIN_ICONS.max;
  document.getElementById("win-close")!.innerHTML = WIN_ICONS.close;
  const focusBtn = document.getElementById("btn-focus-view") as HTMLButtonElement | null;
  if (focusBtn) {
    focusBtn.innerHTML = ico("list");
    focusBtn.addEventListener("click", () => setBoolSetting("focusView", !getBoolSetting("focusView")));
  }
  const settingsBtn = document.getElementById("btn-app-settings");
  if (settingsBtn) {
    settingsBtn.innerHTML = ico("gear");
    settingsBtn.addEventListener("click", () => openAppSettings(settingsBtn));
    applyUpdateBadge();
  }
  applyReadingClasses();
  window.addEventListener("ccs-setting-changed", (ev) => {
    const key = (ev as CustomEvent).detail?.key;
    if (key === "showTimestamps" || key === "focusView") applyReadingClasses();
  });
  wireChatFontSlider();
  document.getElementById("tab-new")!.innerHTML = ico("plus");
  document.getElementById("btn-history")!.innerHTML = ico("history");
  document.getElementById("btn-new-session")!.innerHTML = ico("newChat");
  document.getElementById("btn-bookmark")!.innerHTML = ico("bookmark");
  const gitBtn = document.getElementById("btn-git-graph");
  if (gitBtn) {
    gitBtn.innerHTML = ico("branch");
    gitBtn.addEventListener("click", () => openGitGraph());
  }

  try {
    const win = getCurrentWindow();
    document.getElementById("win-min")!.addEventListener("click", () => void win.minimize());
    document.getElementById("win-max")!.addEventListener("click", () => void win.toggleMaximize());
    document.getElementById("win-close")!.addEventListener("click", () => void promptCloseAction());
    void win
      .onCloseRequested((event) => {
        event.preventDefault();
        void promptCloseAction();
      })
      .catch((err) => console.warn("onCloseRequested unavailable", err));
    const syncMax = async () => {
      try {
        const max = await win.isMaximized();
        const btn = document.getElementById("win-max")!;
        btn.innerHTML = max ? WIN_ICONS.restore : WIN_ICONS.max;
        btn.title = max ? "还原" : "最大化";
      } catch {
        /* ignore */
      }
    };
    void syncMax();
    void win.onResized(() => void syncMax());
    const dragArea = document.querySelector<HTMLElement>(".tb-drag");
    dragArea?.addEventListener("dblclick", () => void win.toggleMaximize());
  } catch (err) {
    console.warn("window controls unavailable", err);
  }
}

/* ------------------------------------------------------------------ */
/* View switching + welcome                                            */
/* ------------------------------------------------------------------ */

function updateViews(): void {
  const active = state.active;
  const hasSession = active?.kind === "session" && state.sessionTabs.has(active.id);
  const hasFile = active?.kind === "file" && state.fileTabs.has(active.id);
  const hasGit = active?.kind === "git" && active.id === "git";
  const sessionView = document.getElementById("session-view")!;
  const previewView = document.getElementById("preview-view")!;
  const gitView = document.getElementById("git-view")!;
  const welcomeView = document.getElementById("welcome-view")!;
  sessionView.hidden = !hasSession;
  previewView.hidden = !hasFile;
  gitView.hidden = !hasGit;
  welcomeView.hidden = !!(hasSession || hasFile || hasGit);
  if (!hasSession && !hasFile && !hasGit) {
    renderWelcome(welcomeView);
  }
  if (hasSession) {
    // Chats that were restored from disk might still need their transcript.
    const tab = state.sessionTabs.get(active!.id);
    if (tab && tab.claudeSessionId && !getRuntime(tab.id).historyLoaded && !getRuntime(tab.id).historyLoading) {
      void loadHistory(tab);
    }
  }
}

function renderWelcome(root: HTMLElement): void {
  root.replaceChildren();
  const wrap = document.createElement("div");
  wrap.className = "welcome";
  if (!state.projects.length) {
    wrap.classList.add("onboarding");
    const glow = document.createElement("div");
    glow.className = "welcome-glow";
    const logo = document.createElement("div");
    logo.className = "welcome-logo";
    logo.innerHTML = ico("spark");
    const h1 = document.createElement("h1");
    h1.className = "welcome-title";
    h1.textContent = "Claude Code Studio";
    const sub = document.createElement("p");
    sub.className = "welcome-sub";
    sub.textContent = "为 Claude Code 打造的轻量桌面工作台。多项目文件树、完整会话体验与即点即看的文件预览，全部运行在本机。";
    const features = document.createElement("div");
    features.className = "welcome-features";
    const items: Array<[string, string, string]> = [
      ["folderOpen", "多项目工作区", "左侧添加多个本地项目，文件目录按需展开，支持收起与拖拽调宽。"],
      ["spark", "原生会话体验", "流式输出、工具调用、思考过程、计划审阅与权限确认，一应俱全。"],
      ["eye", "点击即预览", "对话中的 Markdown、图片、代码与 PDF 等文件一键预览。"],
      ["bolt", "极致低内存", "Rust + 系统 WebView 构建，空闲会话自动休眠，长时间使用依然轻快。"],
    ];
    for (const [icon, title, desc] of items) {
      const card = document.createElement("div");
      card.className = "wf-card";
      card.innerHTML = `<span class="wf-ico">${ico(icon)}</span>`;
      const t = document.createElement("div");
      t.className = "wf-title";
      t.textContent = title;
      const d = document.createElement("div");
      d.className = "wf-desc";
      d.textContent = desc;
      card.append(t, d);
      features.appendChild(card);
    }
    const cta = document.createElement("button");
    cta.className = "btn btn-primary welcome-cta";
    cta.innerHTML = `${ico("folderPlus")}<span>添加项目文件夹</span>`;
    cta.addEventListener("click", () => emit("sidebar", { action: "add-project" }));
    const hint = document.createElement("div");
    hint.className = "welcome-hint";
    hint.innerHTML = `<kbd>Ctrl</kbd>+<kbd>N</kbd> 新建会话 · <kbd>Ctrl</kbd>+<kbd>B</kbd> 收起侧边栏 · <kbd>Alt</kbd>+<kbd>Y</kbd> 聚焦输入框`;
    wrap.append(glow, logo, h1, sub, features, cta, hint);
    if (state.claudeInfo && !state.claudeInfo.found) {
      const warn = document.createElement("div");
      warn.className = "welcome-warn";
      warn.innerHTML = `<span class="ww-ico">${ico("alert")}</span>`;
      const t = document.createElement("div");
      const b = document.createElement("strong");
      b.textContent = "未检测到 Claude Code CLI。";
      const p = document.createElement("div");
      p.textContent = state.claudeInfo.error || "请先安装并登录 Claude Code。";
      t.append(b, p);
      warn.appendChild(t);
      wrap.appendChild(warn);
    }
    const foot = document.createElement("div");
    foot.className = "welcome-foot";
    foot.textContent = "本地运行 · 复用 Claude Code 的登录状态、设置与会话记录 · 非 Anthropic 官方产品";
    wrap.appendChild(foot);
  } else {
    wrap.classList.add("idle");
    const logo = document.createElement("div");
    logo.className = "welcome-logo small";
    logo.innerHTML = ico("spark");
    const h2 = document.createElement("h2");
    h2.className = "welcome-title small";
    h2.textContent = "选择一个会话，或开始新的任务";
    const sub = document.createElement("p");
    sub.className = "welcome-sub";
    sub.textContent = "在左侧展开项目浏览文件，或直接在当前项目中新建一个 Claude Code 会话。";
    wrap.append(logo, h2, sub);
    const list = document.createElement("div");
    list.className = "welcome-projects";
    for (const p of state.projects) {
      const row = document.createElement("button");
      row.className = "wp-row";
      row.innerHTML = `${ico("folderOpen")}`;
      const name = document.createElement("span");
      name.className = "wp-name";
      name.textContent = p.name;
      const path = document.createElement("span");
      path.className = "wp-path";
      path.textContent = p.path;
      row.append(name, path);
      row.title = `在 ${p.name} 中新建会话`;
      row.addEventListener("click", () => {
        state.activeProjectId = p.id;
        newSession(p.id);
      });
      list.appendChild(row);
    }
    wrap.appendChild(list);
    const hint = document.createElement("div");
    hint.className = "welcome-hint";
    hint.innerHTML = `<kbd>Ctrl</kbd>+<kbd>N</kbd> 新建会话 · <kbd>Ctrl</kbd>+<kbd>B</kbd> 切换侧边栏`;
    wrap.appendChild(hint);
  }
  root.appendChild(wrap);
}

function wireWelcome(): void {
  // Welcome is re-rendered when the active view changes.
  on("sidebar", () => {
    if (state.active) return;
    const wv = document.getElementById("welcome-view");
    if (wv && !wv.hidden) renderWelcome(wv);
  });
}

/* ------------------------------------------------------------------ */
/* Header buttons: history + new session                               */
/* ------------------------------------------------------------------ */

function wireHeaderButtons(): void {
  const histBtn = document.getElementById("btn-history") as HTMLButtonElement;
  const newBtn = document.getElementById("btn-new-session") as HTMLButtonElement;
  newBtn.addEventListener("click", () => {
    const tab = activeSessionTab();
    if (!tab) return;
    newSession(tab.projectId);
  });
  histBtn.addEventListener("click", () => {
    const tab = activeSessionTab();
    if (!tab) return;
    openHistoryPopover(histBtn, tab.projectId, tab.claudeSessionId);
  });
}

function openHistoryPopover(anchor: HTMLElement, projectId: string, currentSessionId?: string): void {
  const project = projectById(projectId);
  if (!project) return;
  const panel = document.createElement("div");
  panel.className = "history-panel";
  const head = document.createElement("div");
  head.className = "history-head";
  const title = document.createElement("span");
  title.className = "history-title";
  title.textContent = "历史会话";
  const sub = document.createElement("span");
  sub.className = "history-sub";
  sub.textContent = project.name;
  const grow = document.createElement("div");
  grow.className = "grow";
  const refresh = document.createElement("button");
  refresh.className = "icon-btn";
  refresh.title = "刷新";
  refresh.innerHTML = ico("refresh");
  head.append(title, sub, grow, refresh);
  const body = document.createElement("div");
  body.className = "history-body scroll";
  panel.append(head, body);
  const pop = openPopover(anchor, panel, { align: "end", placement: "bottom", width: 380, className: "history-popover" });

  const load = async () => {
    body.replaceChildren();
    const loading = document.createElement("div");
    loading.className = "history-empty";
    loading.textContent = "正在读取本地会话记录…";
    body.appendChild(loading);
    let sessions: HistorySession[] = [];
    try {
      sessions = await api.listSessions(project.path);
    } catch (err) {
      const e = document.createElement("div");
      e.className = "history-empty error";
      e.textContent = `读取失败：${err instanceof Error ? err.message : String(err)}`;
      body.replaceChildren(e);
      return;
    }
    body.replaceChildren();
    if (!sessions.length) {
      const empty = document.createElement("div");
      empty.className = "history-empty";
      empty.textContent = "这个项目还没有历史会话。发送第一条消息后，Claude Code 会自动保存记录。";
      body.appendChild(empty);
      return;
    }
    for (const s of sessions) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = `history-item${s.id === currentSessionId ? " current" : ""}`;
      item.title = `会话 ID：${s.id}`;
      const icoWrap = document.createElement("span");
      icoWrap.className = "hi-ico";
      icoWrap.innerHTML = ico("spark");
      const main = document.createElement("span");
      main.className = "hi-main";
      const t = document.createElement("span");
      t.className = "hi-title";
      t.textContent = truncate(s.title || "新会话", 62);
      const meta = document.createElement("span");
      meta.className = "hi-meta";
      const parts = [formatRelative(s.mtime)];
      if (s.gitBranch) parts.push(s.gitBranch);
      if (s.cwd) parts.push(truncate(s.cwd, 42));
      meta.textContent = parts.join(" · ");
      main.append(t, meta);
      const open = document.createElement("span");
      open.className = "hi-open";
      open.textContent = s.id === currentSessionId ? "当前" : "打开";
      item.append(icoWrap, main, open);
      item.addEventListener("click", () => {
        pop.close();
        openSessionFromHistory(project.id, s.id, s.title);
      });
      body.appendChild(item);
    }
  };
  refresh.addEventListener("click", () => void load());
  void load();
}

/* ------------------------------------------------------------------ */
/* Expose for debugging + tests                                        */
/* ------------------------------------------------------------------ */

declare global {
  interface Window {
    __ccs?: Record<string, any>;
  }
}
window.__ccs = {
  state,
  api,
  newSession,
  openFileTab,
  activateTab,
  closeTab,
  openSessionFromHistory,
  emit,
  flushSave,
  buildPersisted: () => buildPersisted(),
  updateHeader,
  resetRenderedTab,
  markdownStats: markdownCacheStats,
};

void boot().catch((err) => {
  console.error("boot failed", err);
  document.body.innerHTML = `<div style="padding:40px;color:#f07178;font-family:monospace">启动失败：${String(err)}</div>`;
});

