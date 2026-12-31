import { api } from "./backend";
import { compactDiff, computeLineDiff } from "./diff";
import { fileIcon, ico } from "./icons";
import { hudTurnTokens } from "./hudtrack";
import { currentProvider } from "./handoff";
import { renderMarkdown } from "./markdown";
import { loadHistory, respondPermission, rewindFiles } from "./session";
import { activateTab, forkSessionTab, openDiffTab } from "./tabs";
import {
  sessionCwd,
  activeSessionTab,
  basename,
  dirname,
  emit,
  getRuntime,
  isWindowsPath,
  joinPath,
  normalizePath,
  on,
  projectById,
  relativePath,
  resolveAgainst,
  samePath,
  scheduleSave,
  scopeKey,
  state,
  toForward,
  toast,
} from "./state";
import type {
  BackgroundTask,
  DocumentBlock,
  ImageBlock,
  PermissionItem,
  Project,
  ResponseBookmark,
  SessionRuntime,
  SessionTab,
  Step,
  SubagentState,
  TextBlock,
  ThinkingBlock,
  ToolBlock,
} from "./types";
import { closePopover, copyText, isPopoverOpen, openLightbox, openPopover } from "./ui";
import { formatBytes, formatClock, formatDurationCn, formatElapsed, imageDataUrl, truncate } from "./util";
import { getBoolSetting, providerLabel } from "./settings";

let transcriptEl: HTMLElement;
let approvalDock: HTMLElement;
let scrollBottomBtn: HTMLButtonElement;
let titleEl: HTMLElement;
let diffAddEl: HTMLElement;
let diffDelEl: HTMLElement;
let bookmarkBtn: HTMLButtonElement;
let refsBtn: HTMLButtonElement;
let refsCountEl: HTMLElement;
let tasksBtn: HTMLButtonElement;
let tasksCountEl: HTMLElement;
let replyBookmarksBtn: HTMLButtonElement;
let replyBookmarksCountEl: HTMLElement;
let forkBtn: HTMLButtonElement;
let diffStatsEl: HTMLElement;
let pendingRevealKey: string | null = null;
let pinnedPromptEl: HTMLElement | null = null;
let focusView = getBoolSetting("focusView");
let pinPrompt = getBoolSetting("pinPrompt");
let inited = false;

let stickToBottom = true;
let lastTranscriptScrollTop = 0;
/** When the user last scrolled by hand (wheel / touch / keys / scrollbar). Layout-driven scroll events are not user intent. */
let lastUserScrollAt = 0;
function markUserScroll(): void {
  lastUserScrollAt = performance.now();
}
let renderQueued = false;
let queuedForceBottom = false;
let queuedAnchorBottom: number | null = null;
let lastRenderedTabId: string | null = null;
let renderCount = 0;

const openThinking = new Set<string>();
const STREAM_REFRESH_MS = 70;
const pendingStreams = new Map<string, { stepKey: string; block: TextBlock | ThinkingBlock; at: number }>();
let streamTimer: number | undefined;
let lastStreamFlush = 0;

interface AskState {
  selected: Map<number, Set<string>>;
  other: Map<number, string>;
  /** Index of the question shown when there is more than one (the card uses tabs). */
  active: number;
}
// Switching to another notification must not lose a partially answered question.
let askStates = new WeakMap<PermissionItem, AskState>();
let denyReasons = new WeakMap<PermissionItem, string>();

/* ------------------------------------------------------------------ */
/* Virtualized transcript state                                        */
/* ------------------------------------------------------------------ */

interface TabViewState {
  scrollTop: number;
  stick: boolean;
}

interface VList {
  tabId: string;
  root: HTMLElement;
  windowEl: HTMLElement;
  workingEl: HTMLElement | null;
  steps: Step[];
  indexByKey: Map<string, number>;
  heights: number[];
  offsets: number[];
  mounted: Map<string, HTMLElement>;
  rangeStart: number;
  rangeEnd: number;
  resizeObs: ResizeObserver | null;
  scrollRaf: number;
  layoutRaf: number;
}

/** Per-tab scroll position + bottom-stick flag so switching sessions restores instantly. */
const tabViews = new Map<string, TabViewState>();
/** Per-tab measured row heights keyed by step key; reused across session switches. */
const tabHeights = new Map<string, Map<string, number>>();
let vlist: VList | null = null;

/* ------------------------------------------------------------------ */
/* Init + subscriptions                                                */
/* ------------------------------------------------------------------ */

export function initChat(): void {
  if (inited) return;
  inited = true;
  transcriptEl = document.getElementById("transcript")!;
  approvalDock = document.getElementById("approval-dock")!;
  scrollBottomBtn = document.getElementById("scroll-bottom") as HTMLButtonElement;
  titleEl = document.getElementById("session-title")!;
  diffAddEl = document.getElementById("diff-add")!;
  diffDelEl = document.getElementById("diff-del")!;
  bookmarkBtn = document.getElementById("btn-bookmark") as HTMLButtonElement;
  refsBtn = document.getElementById("btn-refs") as HTMLButtonElement;
  refsCountEl = document.getElementById("refs-count") as HTMLElement;
  pinnedPromptEl = document.getElementById("pinned-prompt");
  if (pinnedPromptEl) {
    pinnedPromptEl.addEventListener("click", () => {
      const v = vlist;
      if (!v) return;
      const idx = Number(pinnedPromptEl?.dataset.idx);
      if (!Number.isFinite(idx) || idx < 0 || idx >= v.steps.length) return;
      const top = getWindowTop(v) + (v.offsets[idx] || 0);
      stickToBottom = false;
      transcriptEl.scrollTop = Math.max(0, top - 12);
      lastTranscriptScrollTop = transcriptEl.scrollTop;
      renderCommitWindowSafe();
      updateScrollButton();
      updatePinnedPrompt();
    });
  }
  document.body.classList.toggle("focus-view", focusView);
  window.addEventListener("ccs-setting-changed", (ev) => {
    const key = (ev as CustomEvent).detail?.key;
    if (key === "focusView") applyFocusView(getBoolSetting("focusView"));
    else if (key === "pinPrompt") {
      pinPrompt = getBoolSetting("pinPrompt");
      updatePinnedPrompt();
    }
  });
  scrollBottomBtn.innerHTML = ico("arrowDown");
  refsBtn.innerHTML = `<span class="refs-ico">${ico("refs")}</span><span class="refs-count" id="refs-count"></span>`;
  refsCountEl = document.getElementById("refs-count") as HTMLElement;
  refsBtn.addEventListener("click", () => openRefsPopover());

  // Session header: background tasks, reply bookmarks, fork, and the session changes panel.
  diffStatsEl = document.getElementById("diff-stats")!;
  tasksBtn = document.getElementById("btn-tasks") as HTMLButtonElement;
  tasksCountEl = document.getElementById("tasks-count") as HTMLElement;
  replyBookmarksBtn = document.getElementById("btn-bookmarks") as HTMLButtonElement;
  replyBookmarksCountEl = document.getElementById("bookmarks-count") as HTMLElement;
  forkBtn = document.getElementById("btn-fork") as HTMLButtonElement;
  tasksBtn.innerHTML = `<span class="refs-ico">${ico("tasks")}</span><span class="hdr-count" id="tasks-count"></span>`;
  replyBookmarksBtn.innerHTML = `<span class="refs-ico">${ico("bookmarkLines")}</span><span class="hdr-count" id="bookmarks-count"></span>`;
  forkBtn.innerHTML = ico("fork");
  tasksCountEl = document.getElementById("tasks-count") as HTMLElement;
  replyBookmarksCountEl = document.getElementById("bookmarks-count") as HTMLElement;
  tasksBtn.addEventListener("click", () => openTasksPanel(tasksBtn));
  replyBookmarksBtn.addEventListener("click", () => openBookmarksPanel(replyBookmarksBtn));
  forkBtn.addEventListener("click", () => {
    const tab = activeSessionTab();
    if (tab) void forkSessionTab(tab);
  });
  diffStatsEl.addEventListener("click", () => openChangesPanel(diffStatsEl));
  diffStatsEl.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      openChangesPanel(diffStatsEl);
    }
  });
  on("session-tasks", () => updateHeader());
  on("session-subagent", (p) => {
    const tab = activeSessionTab();
    if (!tab || p?.tabId !== tab.id) return;
    syncSubagentUi(getRuntime(tab.id), String(p.toolId || ""));
  });

  transcriptEl.addEventListener("scroll", onTranscriptScroll, { passive: true });
  transcriptEl.addEventListener(
    "wheel",
    (ev) => {
      markUserScroll();
      if (ev.deltaY < 0 && stickToBottom && transcriptEl.scrollTop > 0) stickToBottom = false;
    },
    { passive: true },
  );
  transcriptEl.addEventListener("touchmove", markUserScroll, { passive: true });
  transcriptEl.addEventListener("keydown", markUserScroll);
  // Dragging the scrollbar itself (the pointer lands on the scroller, not on its content).
  transcriptEl.addEventListener("pointerdown", (ev) => {
    if (ev.target === transcriptEl) markUserScroll();
  }, { passive: true });
  // The transcript viewport changes height when the approval dock (permission / plan / question
  // card) or the composer grows or shrinks. While following the latest output, stay pinned to the
  // bottom across that change instead of counting the browser's scrollTop clamp as "scrolled up".
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => {
      if (vlist && transcriptEl.clientHeight) scheduleVirtualRelayout(vlist);
      updateScrollButton();
      updatePinnedPrompt();
    }).observe(transcriptEl);
  }
  scrollBottomBtn.addEventListener("click", () => {
    scrollToLatest();
  });
  bookmarkBtn.addEventListener("click", () => {
    const tab = activeSessionTab();
    if (!tab) return;
    tab.bookmarked = !tab.bookmarked;
    tab.updatedAt = Date.now();
    scheduleSave();
    updateHeader();
    emit("tabs");
  });

  on("active", () => {
    // Remember where the outgoing session was reading.
    if (lastRenderedTabId && state.sessionTabs.has(lastRenderedTabId)) {
      tabViews.set(lastRenderedTabId, { scrollTop: transcriptEl.scrollTop, stick: stickToBottom });
    }
    const tab = activeSessionTab();
    if (!tab) {
      teardownVirtualList();
      lastRenderedTabId = null;
      transcriptEl.replaceChildren();
      return;
    }
    const changed = lastRenderedTabId !== tab.id;
    if (changed) {
      const saved = tabViews.get(tab.id);
      stickToBottom = saved ? saved.stick : true;
      lastRenderedTabId = tab.id;
    }
    updateHeader();
    updateApprovalDock();
    scheduleRender(false);
  });
  on("session-render", (p) => {
    const tab = activeSessionTab();
    if (!tab || p?.tabId !== tab.id) return;
    if (p.forceBottom) stickToBottom = true;
    scheduleRender(!!p.forceBottom);
  });
  on("session-stream", (p) => {
    const tab = activeSessionTab();
    if (!tab || p?.tabId !== tab.id) return;
    queueStream(p.stepKey, p.block);
  });
  on("session-meta", () => updateHeader());
  on("tabs", () => {
    updateHeader();
    for (const id of [...tabViews.keys()]) if (!state.sessionTabs.has(id)) tabViews.delete(id);
    for (const id of [...tabHeights.keys()]) if (!state.sessionTabs.has(id)) tabHeights.delete(id);
    for (const id of [...tabEstimates.keys()]) if (!state.sessionTabs.has(id)) tabEstimates.delete(id);
  });
  on("session-evicted", (p) => {
    const tabId = p?.tabId as string | undefined;
    if (!tabId) return;
    tabHeights.delete(tabId);
    tabViews.delete(tabId);
    tabEstimates.delete(tabId);
    if (vlist && vlist.tabId === tabId) teardownVirtualList();
  });
  on("session-permissions", (p) => {
    const tab = activeSessionTab();
    if (!tab || p?.tabId !== tab.id) return;
    updateApprovalDock();
    if (vlist?.tabId === tab.id && vlist.workingEl) {
      paintWorkingRow(vlist.workingEl, tab, getRuntime(tab.id));
    }
  });
  on("session-running", () => {
    const tab = activeSessionTab();
    if (!tab) return;
    updateHeader();
    scheduleRender(false);
  });
  on("session-step", (p) => {
    const tab = activeSessionTab();
    if (!tab || p?.tabId !== tab.id) return;
    const step = getRuntime(tab.id).steps.find((s) => s.key === p.stepKey);
    if (step) syncUserStepBadge(step);
  });
}

export function resetRenderedTab(): void {
  lastRenderedTabId = null;
}

/* ------------------------------------------------------------------ */
/* Header                                                              */
/* ------------------------------------------------------------------ */

function compactNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(n);
}

let headerRaf = 0;
let headerBookmarkIcon = "";

/** Coalesced to one repaint per frame: several events (render, meta, tabs, tasks) often land together. */
export function updateHeader(): void {
  if (!titleEl) return;
  if (headerRaf) return;
  headerRaf = requestAnimationFrame(() => {
    headerRaf = 0;
    paintHeader();
  });
}

function paintHeader(): void {
  if (!titleEl) return;
  const tab = activeSessionTab();
  if (!tab) return;
  const rt = getRuntime(tab.id);
  titleEl.textContent = tab.title || "新会话";
  titleEl.title = tab.title || "";
  diffAddEl.textContent = `+${compactNum(rt.diffs.added)}`;
  diffDelEl.textContent = `-${compactNum(rt.diffs.removed)}`;
  const bookmarkIcon = tab.bookmarked ? "bookmarkFilled" : "bookmark";
  if (bookmarkIcon !== headerBookmarkIcon) {
    headerBookmarkIcon = bookmarkIcon;
    bookmarkBtn.innerHTML = ico(bookmarkIcon);
  }
  bookmarkBtn.classList.toggle("active", tab.bookmarked);
  bookmarkBtn.title = tab.bookmarked ? "取消收藏" : "收藏此会话";
  // Context usage is shown once, by the ring next to the composer's «+» button.
  updateRefsButton(tab, rt);
  updateHeaderCounts(tab, rt);
}

/** Counts on the header buttons: running background tasks and bookmarked replies. */
function updateHeaderCounts(tab: SessionTab, rt: SessionRuntime): void {
  if (tasksCountEl && tasksBtn) {
    tasksBtn.title = currentProvider(rt) === "codex" ? "查看 Codex 命令与子代理活动" : "查看后台命令与子代理";
    const running = [...rt.backgroundTasks.values()].filter((t) => t.status === "running").length;
    tasksCountEl.textContent = running ? String(running) : "";
    tasksBtn.classList.toggle("has-refs", running > 0);
    tasksBtn.title = running
      ? `后台任务：${running} 个正在运行，点击查看`
      : "后台任务：查看 助手在后台运行的命令与子代理";
  }
  if (replyBookmarksCountEl && replyBookmarksBtn) {
    const n = tab.bookmarks?.length || 0;
    replyBookmarksCountEl.textContent = n ? String(n) : "";
    replyBookmarksBtn.classList.toggle("has-refs", n > 0);
    replyBookmarksBtn.title = n ? `回复书签：${n} 条收藏的回复，点击查看` : "回复书签：收藏的回复";
  }
}

/* ------------------------------------------------------------------ */
/* Transcript scheduling + rendering                                   */
/* ------------------------------------------------------------------ */

function scheduleRender(forceBottom = false, anchorBottom: number | null = null): void {
  if (forceBottom) queuedForceBottom = true;
  if (anchorBottom !== null) queuedAnchorBottom = anchorBottom;
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    const fb = queuedForceBottom;
    const anchor = queuedAnchorBottom;
    queuedForceBottom = false;
    queuedAnchorBottom = null;
    renderTranscript(fb, anchor);
  });
}

function isVisibleStep(step: Step): boolean {
  if (step.kind === "user") return step.blocks.length > 0;
  if (step.kind === "notice") return step.blocks.length > 0;
  return step.blocks.length > 0 || !!step.thinkingDurationMs || !!step.error;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function activeCtx(tab: SessionTab): { baseDir?: string; projectPath?: string; project?: Project } {
  const project = projectById(tab.projectId);
  const cwd = sessionCwd(tab) || project?.path;
  return { baseDir: cwd, projectPath: cwd, project };
}

function nearBottom(): boolean {
  return transcriptEl.scrollHeight - transcriptEl.scrollTop - transcriptEl.clientHeight < 90;
}

function updateScrollButton(): void {
  const dist = transcriptEl.scrollHeight - transcriptEl.scrollTop - transcriptEl.clientHeight;
  scrollBottomBtn.hidden = dist < 180;
}

function scrollToBottom(): void {
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
  lastTranscriptScrollTop = transcriptEl.scrollTop;
  stickToBottom = true;
  scrollBottomBtn.hidden = true;
}

/** 回到最新消息：先挂载并测量列表尾部行，确保总高度稳定后直接滚到底部。 */
function scrollToLatest(): void {
  stickToBottom = true;
  const tab = activeSessionTab();
  if (!tab) return;
  const rt = getRuntime(tab.id);
  const v = vlist && vlist.tabId === tab.id ? vlist : null;
  if (!v) {
    scheduleRender(true, null);
    return;
  }
  // Mount/measure the tail rows in two passes so offset/height estimates near the end settle.
  for (let pass = 0; pass < 2; pass++) {
    const tailTop = v.offsets[v.steps.length] || 0;
    const calc = Math.max(0, tailTop - transcriptEl.clientHeight);
    const [start, end] = rangeFor(v, calc);
    mountRange(v, start, end, false, tab, rt);
    const changed = measureMounted(v);
    recomputeOffsets(v);
    positionMounted(v);
    if (!changed && pass === 1) break;
  }
  v.rangeStart = -1;
  v.rangeEnd = -1;
  scrollToBottom();
  ensureRangeForScroll(v, tab, rt);
  scrollToBottom();
  updateScrollButton();
  updatePinnedPrompt();
  const settle = () => {
    if (!vlist || vlist.tabId !== tab.id || !stickToBottom) return;
    const t = activeSessionTab();
    if (!t || t.id !== tab.id) return;
    const r = getRuntime(t.id);
    const vv = vlist;
    const tailTop = vv.offsets[vv.steps.length] || 0;
    const [start, end] = rangeFor(vv, Math.max(0, tailTop - transcriptEl.clientHeight));
    mountRange(vv, start, end, false, t, r);
    const changed = measureMounted(vv);
    if (changed) {
      recomputeOffsets(vv);
      positionMounted(vv);
    }
    if (stickToBottom) scrollToBottom();
    ensureRangeForScroll(vv, t, r);
    updateScrollButton();
  };
  // Let ResizeObserver/relayout triggered by the newly mounted tail rows settle, then pin to bottom again.
  requestAnimationFrame(() => requestAnimationFrame(settle));
}

function renderCommitWindowSafe(): void {
  const tab = activeSessionTab();
  if (!tab || !vlist) return;
  ensureRangeForScroll(vlist, tab, getRuntime(tab.id));
}

function applyFocusView(on: boolean): void {
  document.body.classList.toggle("focus-view", on);
  document.getElementById("btn-focus-view")?.classList.toggle("active", on);
  if (focusView === on) return;
  focusView = on;
  if (on) openThinking.clear();
  rerenderActiveTranscript();
}

function rerenderActiveTranscript(): void {
  const tab = activeSessionTab();
  if (!tab) return;
  if (!vlist || vlist.tabId !== tab.id) {
    scheduleRender(false);
    return;
  }
  tabViews.set(tab.id, { scrollTop: transcriptEl.scrollTop, stick: stickToBottom });
  teardownVirtualList();
  lastRenderedTabId = null;
  renderTranscript(false, null);
}

function updatePinnedPrompt(): void {
  if (!pinnedPromptEl) return;
  if (!pinPrompt) {
    pinnedPromptEl.hidden = true;
    return;
  }
  const v = vlist;
  const tab = activeSessionTab();
  if (!v || !tab || v.tabId !== tab.id || !v.steps.length) {
    pinnedPromptEl.hidden = true;
    return;
  }
  let idx = -1;
  for (let i = v.steps.length - 1; i >= 0; i--) {
    if (v.steps[i].kind === "user") {
      idx = i;
      break;
    }
  }
  if (idx < 0) {
    pinnedPromptEl.hidden = true;
    return;
  }
  const step = v.steps[idx];
  const tb = step.blocks.find((b) => b.type === "text") as TextBlock | undefined;
  const text = (tb?.text || "").replace(/\s+/g, " ").trim();
  if (!text) {
    pinnedPromptEl.hidden = true;
    return;
  }
  const top = getWindowTop(v) + (v.offsets[idx] || 0);
  const show = transcriptEl.scrollTop > top + 10;
  pinnedPromptEl.hidden = !show;
  if (show) {
    // The bar is updated on every scroll event: only touch it when the prompt changed.
    const shown = text.length > 120 ? `${text.slice(0, 120)}…` : text;
    const prevIdx = pinnedPromptEl.dataset.idx;
    let textEl = pinnedPromptEl.querySelector<HTMLElement>(".pin-text");
    if (!textEl) {
      pinnedPromptEl.title = "点击回到当前提问";
      pinnedPromptEl.innerHTML = `<span class="pin-ico">${ico("spark")}</span><span class="pin-label">提问</span><span class="pin-text"></span>`;
      textEl = pinnedPromptEl.querySelector<HTMLElement>(".pin-text");
    }
    if (prevIdx !== String(idx)) pinnedPromptEl.dataset.idx = String(idx);
    if (textEl && textEl.textContent !== shown) textEl.textContent = shown;
  }
}

function getTabHeights(tabId: string): Map<string, number> {
  let map = tabHeights.get(tabId);
  if (!map) {
    map = new Map();
    tabHeights.set(tabId, map);
  }
  return map;
}

/** Per-tab memo of step height estimates, so unchanged steps are not re-estimated on every render. */
const tabEstimates = new Map<string, Map<string, { sig: string; h: number }>>();

/** A cheap fingerprint of everything estimateStepHeight depends on. */
function stepEstimateSig(step: Step): string {
  let sig = `${step.kind}|${focusView ? 1 : 0}|${step.thinkingDurationMs || 0}|`;
  for (const b of step.blocks) {
    if (b.type === "text") sig += `t${(b as TextBlock).text.length},`;
    else if (b.type === "thinking") {
      const tb = b as ThinkingBlock;
      sig += `k${tb.text.length},${tb.done ? 1 : 0},${openThinking.has(step.key) ? 1 : 0},`;
    } else if (b.type === "tool_use") {
      const tb = b as ToolBlock;
      sig += `u${tb.status},${tb.expanded ? 1 : 0},${tb.partial ? 1 : 0},${tb.resultImages?.length || 0},${tb.name.length},`;
    } else if (b.type === "image") sig += "i,";
    else if (b.type === "document") sig += "d,";
  }
  return sig;
}

function estimateStepHeightCached(tabId: string, step: Step): number {
  let map = tabEstimates.get(tabId);
  if (!map) {
    map = new Map();
    tabEstimates.set(tabId, map);
  }
  const sig = stepEstimateSig(step);
  const hit = map.get(step.key);
  if (hit && hit.sig === sig) return hit.h;
  const h = estimateStepHeight(step);
  map.set(step.key, { sig, h });
  return h;
}

function estimateStepHeight(step: Step): number {
  if (step.kind === "user") {
    let text = "";
    let images = 0;
    for (const b of step.blocks) {
      if (b.type === "text") text += (b as TextBlock).text + "\n";
      else if (b.type === "image") images++;
    }
    const lines = Math.max(1, text.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 46)), 0));
    let h = 22 + 24 + lines * 23;
    if (images) h += 170;
    return h + 14;
  }
  let h = 6;
  let hasThinking = false;
  for (const block of step.blocks) {
    if (block.type === "thinking") {
      const tb = block as ThinkingBlock;
      if (!tb.text.trim()) continue;
      hasThinking = true;
      const open = !tb.done || openThinking.has(step.key);
      h += open ? 44 + Math.min(320, Math.ceil(tb.text.length / 70) * 20) : 32;
    } else if (block.type === "text") {
      const tb = block as TextBlock;
      if (!tb.text) h += 34;
      else {
        const paras = tb.text.split(/\n{2,}/);
        let lines = 0;
        for (const p of paras) lines += Math.max(1, Math.ceil(p.length / 50));
        h += Math.min(8000, 10 + lines * 25 + paras.length * 8);
      }
    } else if (block.type === "tool_use") {
      const tool = block as ToolBlock;
      if (tool.status === "preparing" || tool.partial) h += 48;
      else if ((tool.expanded && (!focusView || tool.userToggled)) || tool.status === "pending") h += tool.name === "Bash" || tool.name === "PowerShell" || tool.name === "Edit" || tool.name === "Write" ? 156 : 74;
      else h += 44 + (tool.resultImages?.length ? 120 : 0);
    }
  }
  if (!hasThinking && step.thinkingDurationMs) h += 32;
  if (step.blocks.length === 0) h += 40;
  return h + 20;
}

function teardownVirtualList(): void {
  if (pinnedPromptEl) pinnedPromptEl.hidden = true;
  stopWorkingTimer();
  workingState = null;
  if (!vlist) return;
  if (vlist.resizeObs) vlist.resizeObs.disconnect();
  if (vlist.scrollRaf) cancelAnimationFrame(vlist.scrollRaf);
  if (vlist.layoutRaf) cancelAnimationFrame(vlist.layoutRaf);
  vlist = null;
}

function createVirtualList(tab: SessionTab, rt: SessionRuntime): VList {
  teardownVirtualList();
  const root = el("div", "v-root");
  if (rt.historyTruncated) {
    root.appendChild(el("div", "history-note", "该会话记录较长，仅载入了最近的部分内容。"));
  }
  const windowEl = el("div", "v-window");
  root.appendChild(windowEl);
  const v: VList = {
    tabId: tab.id,
    root,
    windowEl,
    workingEl: null,
    steps: [],
    indexByKey: new Map(),
    heights: [],
    offsets: [0],
    mounted: new Map(),
    rangeStart: -1,
    rangeEnd: -1,
    resizeObs: null,
    scrollRaf: 0,
    layoutRaf: 0,
  };
  if (typeof ResizeObserver !== "undefined") {
    v.resizeObs = new ResizeObserver(() => {
      if (vlist !== v) return;
      scheduleVirtualRelayout(v);
    });
  }
  vlist = v;
  transcriptEl.replaceChildren(root);
  return v;
}

/* ---- The working row: what Claude is doing right now, in the CLI's own style ----
   `Cascading… (1m 58s · ↓ 6.7k tokens · thinking with xhigh effort)`
   `└ Tip: Use /btw to ask a side question without interrupting Claude`            */

/** Claude Code's spinner verbs; one is picked per turn and rotated while the model works. */
const WORKING_VERBS = [
  "Accomplishing", "Actioning", "Actualizing", "Baking", "Booping", "Brewing", "Calculating", "Cascading", "Cerebrating",
  "Channeling", "Churning", "Clauding", "Coalescing", "Cogitating", "Computing", "Combobulating", "Concocting", "Considering",
  "Contemplating", "Cooking", "Crafting", "Creating", "Crunching", "Deciphering", "Deliberating", "Determining",
  "Discombobulating", "Doing", "Effecting", "Elucidating", "Enchanting", "Envisioning", "Finagling", "Flibbertigibbeting",
  "Forging", "Forming", "Frolicking", "Generating", "Germinating", "Hatching", "Herding", "Honking", "Ideating", "Imagining",
  "Incubating", "Inferring", "Manifesting", "Marinating", "Meandering", "Moseying", "Mulling", "Mustering", "Noodling",
  "Percolating", "Perusing", "Philosophizing", "Pontificating", "Pondering", "Processing", "Puttering", "Puzzling",
  "Reticulating", "Ruminating", "Schlepping", "Shimmying", "Simmering", "Smooshing", "Spelunking", "Spinning", "Stewing",
  "Sussing", "Synthesizing", "Thinking", "Tinkering", "Transmuting", "Unfurling", "Unraveling", "Vibing", "Wandering",
  "Whirring", "Wibbling", "Working", "Wrangling",
];

/** Shown under the verb, one at a time, as the CLI does. */
const WORKING_TIPS = [
  "Use /btw to ask a side question without interrupting Claude",
  "Send a message while Claude is working to steer it mid-task",
  "Type / for commands and @ to reference project files",
  "Press Alt+Y to focus the input from anywhere",
  "Press Ctrl+B to toggle the sidebar",
];

const WORKING_ROTATE_MS = [2000, 3000, 5000];
const WORKING_TIP_MS = 9000;

let workingState: { verb: string; verbAt: number; turn: number; rotations: number; tip: number; tipAt: number } | null = null;
let workingTimer: number | undefined;

function stopWorkingTimer(): void {
  if (workingTimer !== undefined) {
    window.clearInterval(workingTimer);
    workingTimer = undefined;
  }
}

function pickWorkingVerb(except?: string): string {
  for (let i = 0; i < 6; i++) {
    const v = WORKING_VERBS[Math.floor(Math.random() * WORKING_VERBS.length)];
    if (v !== except) return v;
  }
  return WORKING_VERBS[0];
}

/** `6.7k` for thousands, as the CLI prints token counts. */
function workingTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

/** Output tokens of this turn so far: finished responses' usage plus what is streaming now. */
function workingOutputTokens(rt: SessionRuntime): number {
  let tokens = hudTurnTokens(rt).output;
  const live = rt.live;
  if (live && live.msgId && rt.hud.turnIds.has(live.msgId)) return tokens;
  if (live) {
    let chars = 0;
    for (const b of live.step.blocks) {
      if (b.type === "text") chars += (b as TextBlock).text.length;
      else if (b.type === "thinking") chars += (b as ThinkingBlock).text.length;
    }
    if (chars > 0) tokens += Math.ceil(chars / 3.5);
  }
  return tokens;
}

function workingVerbText(rt: SessionRuntime, pendingPermission: boolean): string {
  if (pendingPermission) return "等待你的确认…";
  if (rt.statusText) return rt.statusText;
  return `${workingState?.verb || "Working"}…`;
}

/** `0s`, `12s`, `1m 58s`, `1h 5m`: the elapsed time in the CLI's parenthesis. */
function workingElapsed(ms: number): string {
  const total = Math.floor(Math.max(0, ms) / 1000);
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  if (m < 60) return `${m}m ${total % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function workingMetaText(tab: SessionTab, rt: SessionRuntime, now: number): string {
  const parts: string[] = [];
  if (rt.hud.turnStartedAt > 0) parts.push(workingElapsed(now - rt.hud.turnStartedAt));
  const out = workingOutputTokens(rt);
  if (out > 0) parts.push(`↓ ${workingTokenCount(out)} tokens`);
  // The CLI names the thinking effort in the same parenthesis, e.g. "thinking with xhigh effort".
  const effort = rt.provider === "codex" ? tab.codexEffort : tab.effort;
  if (effort) parts.push(`thinking with ${effort} effort`);
  return parts.length ? `(${parts.join(" · ")})` : "";
}

function paintWorkingRow(row: HTMLElement, tab: SessionTab, rt: SessionRuntime): void {
  const now = Date.now();
  const turn = rt.hud.turnStartedAt || now;
  if (!workingState || workingState.turn !== turn) {
    // Every task opens on the first tip, like the CLI's ("Tip: Use /btw to ask a side question…").
    workingState = { verb: pickWorkingVerb(), verbAt: now, turn, rotations: 0, tip: 0, tipAt: now };
  }
  const pendingPermission = rt.permissions.some(p => p.state === "pending" || p.state === "submitting");
  const provider = currentProvider(rt, tab);
  const status = pendingPermission ? "waiting" : "running";
  // Preserve the animated SVG across streaming updates and timer ticks.
  if (row.dataset.provider !== provider) {
    row.dataset.provider = provider;
    const icon = row.querySelector<HTMLElement>(".assistant-icon")!;
    icon.innerHTML = ico(provider);
    icon.setAttribute("aria-label", providerLabel(provider));
  }
  if (row.dataset.status !== status) row.dataset.status = status;
  // Rotate the verb while the model works, the way the plugin does (2s, 3s, then every 5s).
  if (rt.running && !pendingPermission && !rt.statusText) {
    const every = WORKING_ROTATE_MS[Math.min(workingState.rotations, WORKING_ROTATE_MS.length - 1)];
    if (now - workingState.verbAt >= every) {
      workingState.verb = pickWorkingVerb(workingState.verb);
      workingState.verbAt = now;
      workingState.rotations += 1;
    }
  }
  if (now - workingState.tipAt >= WORKING_TIP_MS) {
    workingState.tip = (workingState.tip + 1) % WORKING_TIPS.length;
    workingState.tipAt = now;
  }
  const verbEl = row.querySelector<HTMLElement>(".working-verb");
  const metaEl = row.querySelector<HTMLElement>(".working-meta");
  const tipEl = row.querySelector<HTMLElement>(".working-tip-text");
  if (verbEl) verbEl.textContent = workingVerbText(rt, pendingPermission);
  if (metaEl) metaEl.textContent = workingMetaText(tab, rt, now);
  if (tipEl) tipEl.textContent = provider === "codex" ? "Codex · 可在输入框追加指示" : `Tip: ${WORKING_TIPS[workingState.tip]}`;
}

function updateWorkingRow(v: VList, tab: SessionTab, rt: SessionRuntime): void {
  if (!rt.running) {
    if (v.workingEl) {
      v.workingEl.remove();
      v.workingEl = null;
    }
    workingState = null;
    stopWorkingTimer();
    return;
  }
  if (!v.workingEl) {
    const working = el("div", "working-row");
    working.innerHTML = `<span class="assistant-icon" role="img"></span>`;
    const body = el("div", "working-body");
    const line = el("div", "working-line");
    line.append(el("span", "working-verb"), el("span", "working-meta"));
    const tip = el("div", "working-tip");
    tip.innerHTML = `<span class="working-tip-arrow" aria-hidden="true">└</span>`;
    tip.append(el("span", "working-tip-text"));
    body.append(line, tip);
    working.appendChild(body);
    v.root.appendChild(working);
    v.workingEl = working;
  }
  paintWorkingRow(v.workingEl, tab, rt);
  if (workingTimer === undefined) {
    workingTimer = window.setInterval(() => {
      if (vlist !== v || !v.workingEl || !rt.running) {
        stopWorkingTimer();
        return;
      }
      const cur = activeSessionTab();
      if (cur && cur.id === v.tabId) paintWorkingRow(v.workingEl, cur, rt);
    }, 1000);
  }
}

function getWindowTop(v: VList): number {
  const wr = v.windowEl.getBoundingClientRect();
  const tr = transcriptEl.getBoundingClientRect();
  return wr.top - tr.top + transcriptEl.scrollTop;
}

function recomputeOffsets(v: VList): void {
  const n = v.steps.length;
  const off = v.offsets;
  off.length = n + 1;
  off[0] = 0;
  for (let i = 0; i < n; i++) off[i + 1] = off[i] + v.heights[i];
  v.windowEl.style.height = `${off[n]}px`;
}

function rangeFor(v: VList, scrollTop: number): [number, number] {
  const n = v.steps.length;
  if (!n) return [0, 0];
  const winTop = getWindowTop(v);
  const viewTop = scrollTop - winTop;
  const over = Math.max(650, transcriptEl.clientHeight);
  const lo = viewTop - over;
  const hi = viewTop + transcriptEl.clientHeight + over;
  // First item whose bottom edge is below lo.
  let a = 0;
  let b = n;
  while (a < b) {
    const mid = (a + b) >> 1;
    if (v.offsets[mid + 1] > lo) b = mid;
    else a = mid + 1;
  }
  let start = Math.min(a, n - 1);
  // First item whose top edge is at / after hi.
  a = 0;
  b = n;
  while (a < b) {
    const mid = (a + b) >> 1;
    if (v.offsets[mid] >= hi) b = mid;
    else a = mid + 1;
  }
  let end = Math.max(start + 1, Math.min(n, a));
  start = Math.max(0, Math.min(start, n));
  end = Math.max(start, Math.min(end, n));
  return [start, end];
}

function createVirtualRow(v: VList, i: number, tab: SessionTab, rt: SessionRuntime, ctx: { baseDir?: string; projectPath?: string; project?: Project }, visible: Step[]): HTMLElement {
  const step = visible[i];
  let row: HTMLElement;
  if (step.kind === "user") {
    row = renderUserStep(step, tab, rt);
  } else {
    const prev = visible[i - 1];
    const next = visible[i + 1];
    const groupStart = !prev || prev.kind === "user";
    const groupEnd = !next || next.kind === "user";
    row = renderAssistantStep(rt, tab, step, groupEnd, groupStart, ctx);
  }
  row.classList.add("v-item");
  row.dataset.stepKey = step.key;
  row.style.transform = `translateY(${v.offsets[i]}px)`;
  return row;
}

function mountRange(v: VList, start: number, end: number, refreshAll: boolean, tab: SessionTab, rt: SessionRuntime): void {
  const ctx = activeCtx(tab);
  for (const [key, node] of [...v.mounted]) {
    const idx = v.indexByKey.get(key);
    if (refreshAll || idx === undefined || idx < start || idx >= end) {
      v.resizeObs?.unobserve(node);
      node.remove();
      v.mounted.delete(key);
    }
  }
  for (let i = start; i < end; i++) {
    const key = v.steps[i].key;
    if (v.mounted.has(key)) continue;
    let row: HTMLElement;
    try {
      row = createVirtualRow(v, i, tab, rt, ctx, v.steps);
    } catch (error) {
      // A legacy tool payload must never prevent the rest of the viewport from mounting.
      console.warn("会话消息渲染失败", error);
      const text = v.steps[i].blocks.map(b => b.type === "text" ? b.text : b.type === "tool_use" ? b.name : "").filter(Boolean);
      row = el("div", "v-item history-note", text.join("\n") || "这条记录暂时无法显示");
      row.dataset.stepKey = key;
    }
    v.windowEl.appendChild(row);
    v.mounted.set(key, row);
    v.resizeObs?.observe(row);
  }
  // Keep DOM order in sync with visual order (windowed mounts can arrive out of order
  // when the range grows upward), so copy/paste and screen readers see the real sequence.
  let prev: HTMLElement | null = null;
  for (let i = start; i < end; i++) {
    const node = v.mounted.get(v.steps[i].key);
    if (!node) continue;
    const ref: ChildNode | null = prev ? prev.nextSibling : v.windowEl.firstChild;
    if (ref !== node) v.windowEl.insertBefore(node, ref);
    prev = node;
  }
  v.rangeStart = start;
  v.rangeEnd = end;
}

function measureMounted(v: VList): boolean {
  const cache = getTabHeights(v.tabId);
  let changed = false;
  for (const [key, node] of v.mounted) {
    const idx = v.indexByKey.get(key);
    if (idx === undefined) continue;
    const h = node.offsetHeight;
    if (h > 0 && Math.abs(h - v.heights[idx]) > 0.5) {
      v.heights[idx] = h;
      cache.set(key, h);
      changed = true;
    }
  }
  return changed;
}

function positionMounted(v: VList): void {
  for (const [key, node] of v.mounted) {
    const idx = v.indexByKey.get(key);
    if (idx !== undefined) node.style.transform = `translateY(${v.offsets[idx]}px)`;
  }
}

function captureAnchor(v: VList): { key: string; contentTop: number; scrollTop: number } | null {
  if (!v.mounted.size) return null;
  const winTop = getWindowTop(v);
  const st = transcriptEl.scrollTop;
  let bestKey: string | null = null;
  let bestTop = Infinity;
  for (const [key, node] of v.mounted) {
    const idx = v.indexByKey.get(key);
    if (idx === undefined) continue;
    const top = winTop + v.offsets[idx];
    if (top + node.offsetHeight > st + 1 && top < bestTop) {
      bestTop = top;
      bestKey = key;
    }
  }
  if (!bestKey) return null;
  return { key: bestKey, contentTop: bestTop, scrollTop: st };
}

function restoreAnchor(v: VList, anchor: { key: string; contentTop: number; scrollTop: number }): void {
  const idx = v.indexByKey.get(anchor.key);
  if (idx === undefined) return;
  const newTop = getWindowTop(v) + v.offsets[idx];
  const max = Math.max(0, transcriptEl.scrollHeight - transcriptEl.clientHeight);
  transcriptEl.scrollTop = Math.min(max, Math.max(0, anchor.scrollTop + (newTop - anchor.contentTop)));
  lastTranscriptScrollTop = transcriptEl.scrollTop;
}

/** Ensure mounted rows cover the viewport after a scroll or layout change. */
function hasVisibleMountedRow(v: VList): boolean {
  const tr = transcriptEl.getBoundingClientRect();
  for (const node of v.mounted.values()) {
    const r = node.getBoundingClientRect();
    if (r.bottom > tr.top + 1 && r.top < tr.bottom - 1) return true;
  }
  return false;
}

function ensureRangeForScroll(v: VList, tab: SessionTab, rt: SessionRuntime): void {
  if (!v.steps.length) return;
  const requestedTop = transcriptEl.scrollTop;
  const [start, end] = rangeFor(v, requestedTop);
  if (start === v.rangeStart && end === v.rangeEnd && v.mounted.size) return;
  // Only anchor to an existing row for incremental scrolls. On a far jump (top/bottom
  // buttons, scrollbar drag, programmatic test) keep the requested position instead.
  const canAnchor = !stickToBottom && hasVisibleMountedRow(v);
  const anchor = canAnchor ? captureAnchor(v) : null;
  mountRange(v, start, end, false, tab, rt);
  const changed = measureMounted(v);
  recomputeOffsets(v);
  positionMounted(v);
  if (stickToBottom) {
    scrollToBottom();
  } else if (changed && anchor) {
    restoreAnchor(v, anchor);
  } else if (!canAnchor) {
    const max = Math.max(0, transcriptEl.scrollHeight - transcriptEl.clientHeight);
    transcriptEl.scrollTop = Math.min(max, Math.max(0, requestedTop));
    lastTranscriptScrollTop = transcriptEl.scrollTop;
  }
}

function onTranscriptScroll(): void {
  // Update the bottom-stick flag synchronously: a pending virtual relayout may
  // run in the same frame and must already see that the user scrolled away.
  const st = transcriptEl.scrollTop;
  if (st < lastTranscriptScrollTop - 0.5) {
    // An upward move is the user scrolling away (wheel, keys, scrollbar) unless nothing but the
    // viewport height changed: when the approval dock appears / closes, or the composer grows,
    // the browser clamps or shifts scrollTop while the bottom is still on screen — keep following.
    const userDriven = performance.now() - lastUserScrollAt < 600;
    if (userDriven || !nearBottom()) stickToBottom = false;
  } else if (st > lastTranscriptScrollTop + 0.5) {
    stickToBottom = nearBottom();
  }
  lastTranscriptScrollTop = st;
  updateScrollButton();
  updatePinnedPrompt();
  if (!vlist || vlist.scrollRaf) return;
  vlist.scrollRaf = requestAnimationFrame(() => {
    if (!vlist) return;
    vlist.scrollRaf = 0;
    const v = vlist;
    const tab = activeSessionTab();
    if (!tab || tab.id !== v.tabId) return;
    ensureRangeForScroll(v, tab, getRuntime(tab.id));
  });
}

/** Coalesced re-measure after row content resized (streaming, expand/collapse, images). */
function scheduleVirtualRelayout(v: VList): void {
  if (v.layoutRaf) return;
  v.layoutRaf = requestAnimationFrame(() => {
    v.layoutRaf = 0;
    if (vlist !== v) return;
    const tab = activeSessionTab();
    if (!tab || tab.id !== v.tabId) return;
    const rt = getRuntime(tab.id);
    const wasStick = stickToBottom;
    const anchor = wasStick ? null : captureAnchor(v);
    const changed = measureMounted(v);
    recomputeOffsets(v);
    positionMounted(v);
    if (wasStick) {
      stickToBottom = true;
      scrollToBottom();
    } else {
      if (changed && anchor) restoreAnchor(v, anchor);
      stickToBottom = false;
      updateScrollButton();
    }
    ensureRangeForScroll(v, tab, rt);
    updatePinnedPrompt();
  });
}

function syncVirtualList(
  v: VList,
  tab: SessionTab,
  rt: SessionRuntime,
  visible: Step[],
  opts: { forceBottom?: boolean; targetScrollTop?: number | null } = {},
): void {
  const forceBottom = !!opts.forceBottom;
  const targetScrollTop = opts.targetScrollTop ?? null;
  const wantStick = forceBottom || stickToBottom;
  const anchor = !wantStick && targetScrollTop === null ? captureAnchor(v) : null;

  const cache = getTabHeights(tab.id);
  const est = tabEstimates.get(tab.id);
  v.steps = visible;
  v.indexByKey.clear();
  v.heights.length = visible.length;
  for (let i = 0; i < visible.length; i++) {
    const step = visible[i];
    v.indexByKey.set(step.key, i);
    v.heights[i] = cache.get(step.key) ?? estimateStepHeightCached(tab.id, step);
  }
  for (const entries of [cache, est]) {
    if (!entries || entries.size <= visible.length + 200) continue;
    for (const key of entries.keys()) if (!v.indexByKey.has(key)) entries.delete(key);
  }
  recomputeOffsets(v);
  updateWorkingRow(v, tab, rt);

  let calcScroll = transcriptEl.scrollTop;
  if (wantStick) calcScroll = Math.max(0, v.offsets[visible.length] - transcriptEl.clientHeight);
  else if (targetScrollTop !== null) calcScroll = targetScrollTop;
  const [start, end] = rangeFor(v, calcScroll);
  mountRange(v, start, end, true, tab, rt);
  measureMounted(v);
  recomputeOffsets(v);
  positionMounted(v);

  if (wantStick) {
    stickToBottom = true;
    scrollToBottom();
  } else if (targetScrollTop !== null) {
    const max = Math.max(0, transcriptEl.scrollHeight - transcriptEl.clientHeight);
    transcriptEl.scrollTop = Math.min(max, Math.max(0, targetScrollTop));
    lastTranscriptScrollTop = transcriptEl.scrollTop;
    stickToBottom = false;
    updateScrollButton();
  } else if (anchor) {
    restoreAnchor(v, anchor);
    stickToBottom = false;
    updateScrollButton();
  }
  ensureRangeForScroll(v, tab, rt);
  updatePinnedPrompt();
}

function renderTranscript(forceBottom: boolean, _anchorBottom: number | null): void {
  const tab = activeSessionTab();
  if (!tab) return;
  const rt = getRuntime(tab.id);
  renderCount++;
  const visible = rt.steps.filter(isVisibleStep);

  if (rt.historyError && !rt.running) {
    teardownVirtualList();
    const panel = el("div", "history-loading");
    const retry = el("button", "btn btn-ghost", "重新加载");
    retry.onclick = () => void loadHistory(tab);
    panel.append(el("span", "", rt.historyError), retry);
    transcriptEl.replaceChildren(panel);
    scrollBottomBtn.hidden = true;
    return;
  }
  if (!visible.length && !rt.running) {
    teardownVirtualList();
    const frag = document.createDocumentFragment();
    if (rt.historyLoading) frag.appendChild(renderHistoryLoading());
    else frag.appendChild(renderEmptyState(tab));
    transcriptEl.replaceChildren(frag);
    if (pinnedPromptEl) pinnedPromptEl.hidden = true;
    stickToBottom = true;
    lastTranscriptScrollTop = 0;
    scrollBottomBtn.hidden = true;
    updateHeader();
    return;
  }

  const tabChanged = !vlist || vlist.tabId !== tab.id;
  if (tabChanged) {
    const saved = tabViews.get(tab.id);
    stickToBottom = saved ? saved.stick : true;
    if (forceBottom) stickToBottom = true;
    const targetScrollTop = saved && !stickToBottom ? saved.scrollTop : null;
    const v = createVirtualList(tab, rt);
    syncVirtualList(v, tab, rt, visible, { forceBottom, targetScrollTop });
    updateHeader();
    flushPendingReveal();
    return;
  }
  if (forceBottom) stickToBottom = true;
  syncVirtualList(vlist!, tab, rt, visible, { forceBottom });
  updateHeader();
  flushPendingReveal();
}

function renderHistoryLoading(): HTMLElement {
  const wrap = el("div", "history-loading");
  wrap.innerHTML = `${ico("activityLines")}<div>正在载入历史会话…</div>`;
  return wrap;
}

function renderEmptyState(tab: SessionTab): HTMLElement {
  const project = projectById(tab.projectId);
  const wrap = el("div", "empty-state");
  const logo = el("div", "empty-logo");
  logo.innerHTML = ico("spark");
  const h = el("h2", "empty-title", "有什么可以帮你？");
  const p = el("div", "empty-sub");
  const cwd = project ? sessionCwd(tab) || project.path : "";
  p.textContent = project ? `${project.name} · ${cwd}` : "选择或创建一个会话开始";
  const chips = el("div", "empty-chips");
  const suggestions = [
    "解释这个项目的整体结构",
    "检查最近改动并找出潜在问题",
    "帮我实现一个新功能",
    "为关键模块补充测试",
  ];
  if (project) {
    for (const s of suggestions) {
      const b = el("button", "empty-chip", s);
      b.type = "button";
      b.addEventListener("click", () => {
        window.dispatchEvent(new CustomEvent("ccs-suggest", { detail: { text: s } }));
      });
      chips.appendChild(b);
    }
  }
  const hint = el("div", "empty-hint");
  hint.innerHTML = `输入 <kbd>/</kbd> 调用斜杠命令 · <kbd>@</kbd> 引用项目文件 · <kbd>Alt</kbd>+<kbd>Y</kbd> 聚焦输入框`;
  wrap.append(logo, h, p, chips, hint);
  return wrap;
}

/**
 * A message sent while Claude was working carries a note above its bubble until it is
 * part of the conversation: on its way in, waiting in Claude's queue, inserted, or dropped.
 */
function insertBadgeInfo(step: Step): { text: string; cls: string } | null {
  if (step.kind !== "user") return null;
  if (step.error === true) return { text: "未被 助手接收，已放回输入框", cls: "error" };
  if (!step.inserted) return null;
  if (step.held) {
    return step.queuedAck
      ? { text: "已进入队列，助手会在下一步处理", cls: "held" }
      : { text: "正在插入当前任务…", cls: "held" };
  }
  return { text: "已插入当前任务", cls: "done" };
}

function insertBadgeEl(info: { text: string; cls: string }): HTMLElement {
  const badge = el("div", `user-insert-badge ${info.cls}`);
  const ic = el("span", "uib-ico");
  ic.innerHTML = ico(info.cls === "done" ? "cornerDown" : info.cls === "error" ? "alert" : "activityLines");
  badge.append(ic, el("span", "uib-text", info.text));
  return badge;
}

/** Bring a mounted bubble's inserted-note in line with its step (queued → inserted → plain). */
function syncUserStepBadge(step: Step): void {
  if (step.kind !== "user") return;
  const row = vlist?.mounted.get(step.key);
  if (!row) return;
  const info = insertBadgeInfo(step);
  const old = row.querySelector<HTMLElement>(":scope > .user-insert-badge");
  if (!info) {
    old?.remove();
    return;
  }
  const fresh = insertBadgeEl(info);
  if (old) old.replaceWith(fresh);
  else row.insertBefore(fresh, row.firstChild);
}

function renderUserStep(step: Step, tab: SessionTab, rt: SessionRuntime): HTMLElement {
  const wrap = el("div", "user-step");
  const badge = insertBadgeInfo(step);
  if (badge) wrap.appendChild(insertBadgeEl(badge));
  const meta = el("div", "user-meta");
  // A message Claude has taken up can be rewound to (restore files and/or the conversation).
  if (!step.inserted && !step.held) {
    const rw = el("button", "user-rewind") as HTMLButtonElement;
    rw.type = "button";
    rw.title = "回退到这条消息：还原代码改动，和 / 或在新会话中回退对话";
    rw.setAttribute("aria-label", "回退到这条消息");
    rw.innerHTML = ico("undo");
    rw.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openRewindDialog(tab, rt, step);
    });
    meta.appendChild(rw);
  }
  meta.appendChild(el("span", "msg-time", formatClock(step.timestamp)));
  const bubble = el("div", "user-bubble");
  let hasText = false;
  for (const b of step.blocks) {
    if (b.type === "text") {
      hasText = true;
      bubble.appendChild(el("div", "user-text", (b as TextBlock).text));
    } else if (b.type === "image") {
      const ib = b as ImageBlock;
      const url = imageDataUrl(ib.mediaType, ib.data);
      const img = el("img", "user-img");
      img.src = url;
      img.alt = ib.name || "附件图片";
      img.title = "点击查看大图";
      img.addEventListener("click", () => openLightbox(url, ib.name || "图片"));
      bubble.appendChild(img);
    } else if (b.type === "document") {
      const db = b as DocumentBlock;
      const chip = el("span", "user-doc");
      const sizeText = db.size ? formatBytes(db.size) : "";
      const kindLabel = db.mediaType === "application/pdf" ? "PDF 文档" : "文本文件";
      const openable = !!db.path;
      chip.title = `${db.title} · ${kindLabel}${sizeText ? ` · ${sizeText}` : ""}${openable ? "\n点击预览原文件" : ""}`;
      const ic = el("span", "user-doc-ico");
      ic.innerHTML = fileIcon(db.path || db.title, 15);
      const name = el("span", "user-doc-name", db.title);
      chip.append(ic, name);
      if (sizeText) chip.appendChild(el("span", "user-doc-size", sizeText));
      if (openable) {
        chip.classList.add("clickable");
        chip.setAttribute("role", "button");
        chip.tabIndex = 0;
        const open = (ev: Event) => {
          ev.stopPropagation();
          window.dispatchEvent(new CustomEvent("ccs-open-file", { detail: { path: db.path, projectId: tab.projectId } }));
        };
        chip.addEventListener("click", open);
        chip.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            open(ev);
          }
        });
      }
      bubble.appendChild(chip);
    }
  }
  if (!hasText) bubble.classList.add("media-only");
  wrap.append(meta, bubble);
  return wrap;
}

function dotClass(rt: SessionRuntime, step: Step): string {
  if (step.error) return "error";
  if (step.streaming) return "active";
  const tools = step.blocks.filter((b) => b.type === "tool_use") as ToolBlock[];
  if (tools.length) {
    if (tools.some((t) => t.status === "error" || t.status === "denied")) return "error";
    if (tools.some((t) => t.status === "pending" || t.status === "preparing")) return "active";
    if (tools.some((t) => rt.permissions.some((p) => p.requestId === t.permissionId && p.state === "pending"))) return "waiting";
    return "done";
  }
  return "plain";
}

function renderAssistantStep(
  rt: SessionRuntime,
  tab: SessionTab,
  step: Step,
  isLastInGroup: boolean,
  isFirstInGroup: boolean,
  ctx: { baseDir?: string; projectPath?: string },
): HTMLElement {
  const wrap = el("div", `t-step${isFirstInGroup ? " group-start" : ""}${isLastInGroup ? " group-end" : ""}${step.error ? " error" : ""}`);
  wrap.dataset.stepKey = step.key;
  const rail = el("div", "t-rail");
  const status = dotClass(rt, step);
  const dot = el("span", `t-dot ${status}`);
  if (status === "active") dot.innerHTML = ico("activityLines");
  rail.appendChild(dot);
  const content = el("div", "t-content");
  // Reply actions (copy / bookmark / quote) and the time share one row above the message.
  const replyText = stepPlainText(step);
  const showTime = isLastInGroup && !step.streaming && step.blocks.length > 0;
  if (showTime || (replyText && !step.streaming && !step.error && !step.synthetic)) {
    const metaRow = el("div", "t-meta");
    if (replyText && !step.streaming && !step.error && !step.synthetic) metaRow.appendChild(buildReplyActions(tab, step, replyText));
    if (showTime) metaRow.appendChild(el("span", "msg-time t-time", formatClock(step.timestamp)));
    content.appendChild(metaRow);
  }

  const hasNonEmptyThinking = step.blocks.some((b) => b.type === "thinking" && (b as ThinkingBlock).text.trim().length > 0);
  if (!hasNonEmptyThinking && step.thinkingDurationMs) {
    const line = el("div", "think-line");
    line.innerHTML = `<span class="think-ico">${ico("thought")}</span><span>思考了 ${formatDurationCn(step.thinkingDurationMs)}</span>`;
    content.appendChild(line);
  }
  step.blocks.forEach((block, idx) => {
    if (block.type === "thinking") {
      const tb = block as ThinkingBlock;
      if (!tb.text.trim()) return;
      content.appendChild(renderThinking(step, tb, idx));
    } else if (block.type === "text") {
      const tb = block as TextBlock;
      // Unfinished text skips highlighting and the render cache; the finished block is rendered in full.
      const md = renderMarkdown(tb.text, { ...ctx, streaming: !tb.done });
      md.classList.add("assistant-md");
      if (step.error) md.classList.add("error-md");
      if (!tb.done) md.classList.add("streaming-md");
      md.dataset.blockIdx = String(idx);
      md.dataset.stepKey = step.key;
      content.appendChild(md);
    } else if (block.type === "tool_use") {
      content.appendChild(renderToolCard(rt, tab, block as ToolBlock, ctx));
    }
  });

  wrap.append(rail, content);
  return wrap;
}

function renderThinking(step: Step, block: ThinkingBlock, idx: number): HTMLElement {
  const details = el("details", "think-details") as HTMLDetailsElement;
  const live = !block.done;
  if (live || openThinking.has(step.key)) details.open = true;
  const summary = el("summary", "think-summary");
  const label = live
    ? "正在思考…"
    : `思考了 ${formatDurationCn(step.thinkingDurationMs || Math.max(1000, block.text.length * 8))}`;
  summary.innerHTML = `<span class="think-ico${live ? " live" : ""}">${ico(live ? "activityLines" : "thought")}</span><span class="think-label"></span>${ico("chevronRight", "think-chev")}`;
  (summary.querySelector(".think-label") as HTMLElement).textContent = label;
  const pre = el("pre", live ? "think-text think-live-text" : "think-text", block.text);
  pre.dataset.blockIdx = String(idx);
  pre.dataset.stepKey = step.key;
  details.append(summary, pre);
  summary.addEventListener("click", () => {
    window.setTimeout(() => {
      if (details.open) openThinking.add(step.key);
      else openThinking.delete(step.key);
    }, 0);
  });
  return details;
}

/* ------------------------------------------------------------------ */
/* Streaming updates                                                   */
/* ------------------------------------------------------------------ */

/**
 * Re-rendering a streaming reply parses its markdown, rebuilds the block's DOM and forces a
 * layout, all of which grow with the text. Short replies refresh at the CLI's 70 ms cadence;
 * long ones refresh less often (still visibly streaming) so the main thread stays responsive.
 */
function streamFlushInterval(len: number): number {
  if (len <= 4_000) return STREAM_REFRESH_MS; // 70 ms
  if (len <= 12_000) return 110;
  if (len <= 24_000) return 160;
  if (len <= 48_000) return 250;
  return 400;
}

function queueStream(stepKey: string, block: TextBlock | ThinkingBlock): void {
  const key = `${stepKey}:${block.type}`;
  pendingStreams.set(key, { stepKey, block, at: performance.now() });
  if (streamTimer !== undefined) return;
  const interval = streamFlushInterval(block.text ? block.text.length : 0);
  const wait = Math.max(0, interval - (performance.now() - lastStreamFlush));
  streamTimer = window.setTimeout(flushStreams, wait);
}

function flushStreams(): void {
  streamTimer = undefined;
  lastStreamFlush = performance.now();
  if (renderQueued) {
    // A structural render is already scheduled; it will pick up latest state.
    pendingStreams.clear();
    return;
  }
  const tab = activeSessionTab();
  if (!tab) {
    pendingStreams.clear();
    return;
  }
  const rt = getRuntime(tab.id);
  const ctx = activeCtx(tab);
  let touched = false;
  for (const item of pendingStreams.values()) {
    const block = item.block;
    // A finished block was just rendered in full (with highlighting); a stale flush must not
    // replace it with a streaming render.
    if (block.done) continue;
    const step = rt.steps.find((s) => s.key === item.stepKey);
    if (!step) continue;
    const idx = step.blocks.indexOf(block);
    if (idx < 0) continue;
    const sel = `[data-step-key="${cssEscape(item.stepKey)}"] [data-block-idx="${idx}"]`;
    const target = transcriptEl.querySelector<HTMLElement>(sel);
    // A null target simply means the step is outside the virtual window right now;
    // it will be rendered with the latest text when scrolled back into view.
    if (!target) continue;
    if (block.type === "text") {
      const tb = block as TextBlock;
      if (tb.text) {
        // Move the freshly rendered children in instead of serialising them to HTML and re-parsing.
        const fresh = renderMarkdown(tb.text, { ...ctx, streaming: true });
        target.replaceChildren(...Array.from(fresh.childNodes));
      }
    } else {
      target.textContent = (block as ThinkingBlock).text;
    }
    touched = true;
  }
  pendingStreams.clear();
  if (touched && vlist && vlist.tabId === tab.id) {
    scheduleVirtualRelayout(vlist);
  } else if (stickToBottom) {
    scrollToBottom();
  }
}

function cssEscape(s: string): string {
  return typeof CSS !== "undefined" && CSS.escape ? CSS.escape(s) : s.replace(/["\\]/g, "\\$&");
}

/* ------------------------------------------------------------------ */
/* Agent references, reveal-in-transcript, locate file                 */
/* ------------------------------------------------------------------ */

interface RefItem {
  key: string;
  label: string;
  detail?: string;
  stepKey: string;
  path?: string;
  url?: string;
  count?: number;
}

interface RefGroups {
  context: RefItem[];
  agents: RefItem[];
  skills: RefItem[];
  mcp: RefItem[];
  files: RefItem[];
  web: RefItem[];
  tools: Array<{ name: string; count: number }>;
  total: number;
}

const FILE_TOOLS = new Set(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit"]);

function claudeMdForProject(tab: SessionTab, project?: Project): string | null {
  if (!project || !tab.includeClaudeMd) return null;
  const key = scopeKey(toForward(project.path)).replace(/\/+$/, "");
  const entries = state.dirCache.get(key);
  if (!entries) return null;
  const found = entries.find((e) => !e.isDir && e.name.toLowerCase() === "claude.md");
  return found ? found.path : null;
}

export function collectReferences(rt: SessionRuntime, tab: SessionTab, project?: Project): RefGroups {
  const context: RefItem[] = [];
  const agents: RefItem[] = [];
  const skills: RefItem[] = [];
  const mcp: RefItem[] = [];
  const web: RefItem[] = [];
  const fileMap = new Map<string, RefItem>();
  const toolCounts = new Map<string, number>();
  const claudeMd = currentProvider(rt) === "codex" ? null : claudeMdForProject(tab, project);
  if (claudeMd) {
    context.push({ key: "ctx:claude-md", label: "CLAUDE.md", detail: "项目记忆 · 自动加载", stepKey: "", path: claudeMd });
  }
  for (const step of rt.steps) {
    for (const block of step.blocks) {
      if (step.kind === "user" && (block.type === "document" || block.type === "image")) {
        const name = block.type === "document" ? block.title : block.name || "图片";
        context.push({ key: `att:${step.key}:${context.length}`, label: name, detail: "会话附件", stepKey: step.key,
          path: block.type === "document" ? block.path : undefined });
      }
      if (block.type !== "tool_use") continue;
      const tool = block as ToolBlock;
      const input = tool.input || {};
      toolCounts.set(tool.name, (toolCounts.get(tool.name) || 0) + 1);
      if (tool.name === "Task" || tool.name === "Agent") {
        const label = String(input.subagent_type || "Agent");
        const desc = String(input.description || "").trim();
        agents.push({ key: `a:${tool.id}`, label, detail: desc || "子代理调用", stepKey: step.key });
      } else if (tool.name === "Skill") {
        const name = String(input.skill || input.command || "Skill");
        const detail = String(input.args || "").trim();
        skills.push({ key: `s:${tool.id}`, label: name, detail: detail ? truncateText(detail, 80) : "技能调用", stepKey: step.key });
      } else if (tool.name === "MCP") {
        mcp.push({ key: `m:${tool.id}`, label: `${input.server || "MCP"} · ${input.tool || "tool"}`, detail: "MCP 调用", stepKey: step.key });
      } else if (tool.name.startsWith("mcp__")) {
        const parts = tool.name.split("__");
        const server = parts[1] || "mcp";
        const toolName = parts.slice(2).join("__") || "tool";
        let detail = "";
        try {
          detail = truncateText(JSON.stringify(input), 84);
        } catch {
          detail = "";
        }
        mcp.push({ key: `m:${tool.id}`, label: `${server} · ${toolName}`, detail, stepKey: step.key });
      } else if (tool.name === "Codex 文件修改" || (tool.name === "Bash" && Array.isArray(input.actions))) {
        const changes = tool.name === "Codex 文件修改";
        const list = changes ? input.changes : input.actions.filter((a: any) => a?.type === "read");
        if (!Array.isArray(list)) continue;
        for (const file of list) {
          if (typeof file?.path !== "string" || !file.path) continue;
          const path = resolveAgainst(input.cwd || sessionCwd(tab) || project?.path || "", file.path);
          const key = scopeKey(path);
          const count = (fileMap.get(key)?.count || 0) + 1;
          fileMap.set(key, { key: "f:" + key, label: shortPath(path, project) || basename(path),
            detail: `${changes ? "修改" : "读取"} · 共 ${count} 次`, stepKey: step.key, path, count });
        }
      } else if (FILE_TOOLS.has(tool.name)) {
        const p = resolveInputPath(input, project);
        if (!p) continue;
        const norm = normalizePath(p);
        const key = scopeKey(norm);
        const prev = fileMap.get(key);
        if (prev) {
          prev.count = (prev.count || 1) + 1;
          prev.detail = `${tool.name} · 共 ${prev.count} 次`;
          prev.stepKey = step.key;
        } else {
          fileMap.set(key, {
            key: `f:${key}`,
            label: shortPath(norm, project) || basename(norm),
            detail: tool.name,
            stepKey: step.key,
            path: norm,
            count: 1,
          });
        }
      } else if (tool.name === "WebFetch") {
        const url = String(input.url || "");
        web.push({ key: `w:${tool.id}`, label: url || "WebFetch", detail: "抓取网页", stepKey: step.key, url: /^https?:/i.test(url) ? url : undefined });
      } else if (tool.name === "WebSearch") {
        web.push({ key: `w:${tool.id}`, label: String(input.query || "WebSearch"), detail: "网页搜索", stepKey: step.key });
      }
    }
  }
  const files = [...fileMap.values()];
  const tools = [...toolCounts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
  const total = context.length + agents.length + skills.length + mcp.length + files.length + web.length;
  return { context, agents, skills, mcp, files, web, tools, total };
}

function truncateText(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function updateRefsButton(tab: SessionTab, rt: SessionRuntime): void {
  if (!refsBtn || !refsCountEl) return;
  const project = projectById(tab.projectId);
  const refs = collectReferences(rt, tab, project);
  refsCountEl.textContent = refs.total > 0 ? String(refs.total) : "";
  refsBtn.classList.toggle("has-refs", refs.total > 0);
  refsBtn.title = refs.total > 0 ? `Agent 引用了 ${refs.total} 项上下文 / 文件 / 技能 / 子代理 / MCP 工具，点击查看` : "查看 Agent 引用了哪些上下文、文件、技能、子代理与 MCP 工具";
}

function flashStepRow(stepKey: string): void {
  const row = vlist?.mounted.get(stepKey);
  if (!row) return;
  row.classList.remove("flash-target");
  // Force a reflow so repeated jumps replay the highlight animation.
  void row.offsetWidth;
  row.classList.add("flash-target");
  window.setTimeout(() => row.classList.remove("flash-target"), 1800);
}

/** Scroll the virtualized transcript to a step and briefly highlight it. */
export function revealStep(stepKey: string, center = true): boolean {
  const tab = activeSessionTab();
  if (!tab) return false;
  if (!vlist || vlist.tabId !== tab.id) {
    pendingRevealKey = stepKey;
    scheduleRender(false);
    return true;
  }
  const v = vlist;
  const rt = getRuntime(tab.id);
  const idx = v.indexByKey.get(stepKey);
  if (idx === undefined) return false;
  stickToBottom = false;
  const place = () => {
    const winTop = getWindowTop(v);
    const target = Math.max(0, winTop + v.offsets[idx] - (center ? Math.max(40, Math.round(transcriptEl.clientHeight * 0.28)) : 64));
    transcriptEl.scrollTop = target;
    ensureRangeForScroll(v, tab, rt);
    positionMounted(v);
  };
  place();
  flashStepRow(stepKey);
  updateScrollButton();
  requestAnimationFrame(() => {
    if (vlist !== v) return;
    const row = v.mounted.get(stepKey);
    if (!row) return;
    const tr = transcriptEl.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    if (rr.top < tr.top + 8 || rr.bottom > tr.bottom - 8) place();
    flashStepRow(stepKey);
  });
  return true;
}

function flushPendingReveal(): void {
  if (!pendingRevealKey) return;
  const key = pendingRevealKey;
  pendingRevealKey = null;
  requestAnimationFrame(() => {
    revealStep(key);
  });
}

/** Find the latest step in the active session that references a file, and jump to it. */
export function locateFileInActiveSession(absPath: string): "found" | "not-found" | "no-session" {
  const tab = activeSessionTab();
  if (!tab) return "no-session";
  const rt = getRuntime(tab.id);
  const project = projectById(tab.projectId);
  const refs = collectReferences(rt, tab, project);
  let targetKey = refs.files.find(f => f.path && samePath(f.path, absPath))?.stepKey;
  if (!targetKey) {
    const rel = project ? relativePath(project.path, absPath).replace(/\\/g, "/") : absPath.replace(/\\/g, "/");
    const needle = `@${rel}`;
    for (const step of rt.steps) {
      if (step.kind !== "user") continue;
      const text = step.blocks.filter((b) => b.type === "text").map((b) => (b as TextBlock).text).join("\n");
      if (text.includes(needle)) targetKey = step.key;
    }
  }
  if (!targetKey) return "not-found";
  pendingRevealKey = targetKey;
  if (vlist && vlist.tabId === tab.id) {
    pendingRevealKey = null;
    return revealStep(targetKey) ? "found" : "not-found";
  }
  scheduleRender(false);
  return "found";
}

function openRefsPopover(): void {
  if (isPopoverOpen(refsBtn)) {
    closePopover();
    return;
  }
  const tab = activeSessionTab();
  if (!tab) return;
  const rt = getRuntime(tab.id);
  const project = projectById(tab.projectId);
  const refs = collectReferences(rt, tab, project);

  const panel = el("div", "refs-panel");
  const head = el("div", "refs-head");
  head.appendChild(el("div", "refs-title", "Agent 引用与调用"));
  head.appendChild(el("div", "refs-sub", "当前会话中 助手使用的上下文、文件、技能、子代理与 MCP 工具 · 点击条目可定位到对应步骤"));
  panel.appendChild(head);
  const body = el("div", "refs-body scroll");

  const goStep = (stepKey: string, e?: Event) => {
    e?.stopPropagation();
    closePopover();
    pendingRevealKey = stepKey;
    if (vlist && vlist.tabId === tab.id) {
      pendingRevealKey = null;
      revealStep(stepKey);
    } else {
      scheduleRender(false);
    }
  };
  const openPath = (path: string, e: Event) => {
    e.stopPropagation();
    closePopover();
    window.dispatchEvent(new CustomEvent("ccs-open-file", { detail: { path, projectId: project?.id } }));
  };

  const addSection = (title: string, iconName: string, items: RefItem[], opts: { openable?: boolean; external?: boolean } = {}) => {
    if (!items.length) return;
    const section = el("div", "refs-section");
    const sh = el("div", "refs-section-head");
    sh.innerHTML = `<span class="refs-sec-ico">${ico(iconName)}</span><span class="refs-sec-title"></span><span class="refs-sec-count"></span>`;
    (sh.querySelector(".refs-sec-title") as HTMLElement).textContent = title;
    (sh.querySelector(".refs-sec-count") as HTMLElement).textContent = String(items.length);
    section.appendChild(sh);
    const list = el("div", "refs-items");
    for (const item of items) {
      const row = el("div", "refs-item");
      row.tabIndex = 0;
      row.setAttribute("role", "button");
      const info = el("button", "refs-item-main");
      info.type = "button";
      info.innerHTML = `<span class="refs-item-ico">${ico(opts.openable ? "fileCode" : opts.external ? "globe" : iconName)}</span>`;
      const texts = el("span", "refs-item-texts");
      const label = el("span", "refs-item-label", item.label);
      label.title = item.path || item.label;
      texts.appendChild(label);
      if (item.detail) texts.appendChild(el("span", "refs-item-detail", item.detail));
      info.appendChild(texts);
      if (item.stepKey) {
        info.addEventListener("click", (ev) => goStep(item.stepKey, ev));
        row.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            goStep(item.stepKey);
          }
        });
      } else if (item.path && opts.openable) {
        info.addEventListener("click", (ev) => openPath(item.path!, ev));
      }
      row.appendChild(info);
      if (opts.openable && item.path) {
        const openBtn = iconButtonEl("external", "打开文件预览", "refs-open-btn");
        openBtn.addEventListener("click", (ev) => openPath(item.path!, ev));
        row.appendChild(openBtn);
      } else if (opts.external && item.url) {
        const extBtn = iconButtonEl("external", "在浏览器中打开", "refs-open-btn");
        extBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          closePopover();
          void api.openExternalUrl(item.url!).catch(() => {});
        });
        row.appendChild(extBtn);
      }
      list.appendChild(row);
    }
    section.appendChild(list);
    body.appendChild(section);
  };

  addSection("项目上下文与附件", "spark", refs.context, { openable: true });
  addSection("子代理 Agent", "branch", refs.agents);
  addSection("技能 Skill", "spark", refs.skills);
  addSection("MCP 工具", "terminal", refs.mcp);
  addSection("引用文件", "fileText", refs.files, { openable: true });
  addSection("网页搜索 / 抓取", "globe", refs.web, { external: true });

  if (refs.tools.length) {
    const section = el("div", "refs-section");
    const sh = el("div", "refs-section-head");
    sh.innerHTML = `<span class="refs-sec-ico">${ico("terminal")}</span><span class="refs-sec-title">工具调用统计</span><span class="refs-sec-count"></span>`;
    (sh.querySelector(".refs-sec-count") as HTMLElement).textContent = String(refs.tools.reduce((n, t) => n + t.count, 0));
    section.appendChild(sh);
    const chips = el("div", "refs-tool-chips");
    for (const t of refs.tools) {
      const chip = el("span", "refs-tool-chip", `${toolLabel(t.name)} × ${t.count}`);
      chips.appendChild(chip);
    }
    section.appendChild(chips);
    body.appendChild(section);
  }

  if (!body.children.length) {
    const empty = el("div", "refs-empty");
    empty.textContent = "当前会话中 助手还没有引用文件、技能、子代理或 MCP 工具。";
    body.appendChild(empty);
  }
  panel.appendChild(body);
  openPopover(refsBtn, panel, { align: "end", placement: "bottom", width: 390, className: "refs-popover" });
}

function iconButtonEl(iconName: string, title: string, cls = ""): HTMLButtonElement {
  const b = el("button", `icon-btn ${cls}`.trim());
  b.type = "button";
  b.title = title;
  b.setAttribute("aria-label", title);
  b.innerHTML = ico(iconName);
  return b;
}

/* ------------------------------------------------------------------ */
/* Tool cards                                                          */
/* ------------------------------------------------------------------ */

function toolLabel(name: string): string {
  if (name === "Task") return "Agent";
  if (name === "MultiEdit") return "Edit";
  if (name.startsWith("mcp__")) {
    const parts = name.split("__");
    return `${parts[1] || "mcp"} · ${parts.slice(2).join("__") || "tool"}`;
  }
  return name;
}

function resolveInputPath(input: any, project?: Project): string {
  const raw = String(input?.file_path || input?.path || input?.notebook_path || "");
  if (!raw) return "";
  if (isWindowsPath(raw) || raw.startsWith("/")) return normalizePath(raw);
  return project ? joinPath(project.path, raw) : raw;
}

function shortPath(path: string, project?: Project): string {
  if (!path) return "";
  if (project) {
    const rel = relativePath(project.path, path);
    if (rel && rel !== path) return rel;
  }
  return path;
}

interface ToolDescription {
  label: string;
  summary: string;
  target?: string;
}

function describeTool(tool: ToolBlock, project?: Project): ToolDescription {
  const input = tool.input || {};
  const name = tool.name;
  const label = toolLabel(name);
  if (name === "Bash" || name === "PowerShell") {
    const cmd = String(input.command || "");
    const desc = String(input.description || "").trim();
    const first = cmd.split(/\r?\n/).map((l) => l.trim()).find((l) => l) || "";
    return { label, summary: desc || (first.length > 78 ? `${first.slice(0, 78)}…` : first) || "执行命令" };
  }
  if (name === "Read") {
    const p = resolveInputPath(input, project);
    const range = input.offset || input.limit ? ` · L${input.offset || 1}${input.limit ? `+${input.limit}` : ""}` : "";
    return { label, summary: `${shortPath(p, project)}${range}`, target: p };
  }
  if (name === "Edit" || name === "MultiEdit" || name === "Write") {
    const p = resolveInputPath(input, project);
    return { label, summary: shortPath(p, project) || "文件", target: p };
  }
  if (name === "NotebookEdit") {
    const p = resolveInputPath(input, project);
    return { label, summary: shortPath(p, project), target: p };
  }
  if (name === "Glob") {
    return { label, summary: `${input.pattern || "*"}${input.path ? ` · ${shortPath(String(input.path), project)}` : ""}` };
  }
  if (name === "Grep") {
    const p = input.path ? shortPath(String(input.path), project) : "";
    return { label, summary: `"${String(input.pattern || "")}"${p ? ` · ${p}` : ""}${input.glob ? ` · ${input.glob}` : ""}` };
  }
  if (name === "WebFetch") return { label, summary: String(input.url || "").replace(/^https?:\/\//, "") };
  if (name === "WebSearch") return { label, summary: String(input.query || "") };
  if (name === "Task" || name === "Agent") {
    return { label, summary: `${String(input.description || "子任务")}${input.subagent_type ? ` · ${input.subagent_type}` : ""}` };
  }
  if (name === "TodoWrite") {
    const todos = Array.isArray(input.todos) ? input.todos : [];
    const done = todos.filter((t: any) => t?.status === "completed").length;
    const active = todos.filter((t: any) => t?.status === "in_progress").length;
    return { label, summary: `${todos.length} 项任务 · ${done} 已完成${active ? ` · ${active} 进行中` : ""}` };
  }
  if (name === "ExitPlanMode") {
    const firstLine = String(input.plan || "").split(/\r?\n/).find((l) => l.trim()) || "实施计划";
    return { label, summary: firstLine.replace(/^#+\s*/, "").slice(0, 70) };
  }
  if (name === "AskUserQuestion") {
    const q = Array.isArray(input.questions) && input.questions[0] ? String(input.questions[0].question || "") : "向用户提问";
    return { label, summary: q.length > 72 ? `${q.slice(0, 72)}…` : q };
  }
  if (name === "Skill") return { label, summary: String(input.skill || input.command || "") };
  if (name === "EnterPlanMode" || name === "EnterWorktree" || name === "ExitWorktree") return { label, summary: String(input.name || input.reason || "") };
  const keys = Object.keys(input).slice(0, 3).join(", ");
  return { label, summary: keys };
}

function toolStats(tool: ToolBlock): { added: number; removed: number } | null {
  const input = tool.input || {};
  if (tool.name === "Edit") {
    const d = computeLineDiff(String(input.old_string ?? ""), String(input.new_string ?? ""));
    return { added: d.added, removed: d.removed };
  }
  if (tool.name === "Write") {
    const text = String(input.content ?? "");
    return { added: text === "" ? 0 : text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length, removed: 0 };
  }
  if (tool.name === "MultiEdit" && Array.isArray(input.edits)) {
    let a = 0;
    let r = 0;
    for (const e of input.edits) {
      const d = computeLineDiff(String(e?.old_string ?? ""), String(e?.new_string ?? ""));
      a += d.added;
      r += d.removed;
    }
    return { added: a, removed: r };
  }
  return null;
}

function renderToolCard(rt: SessionRuntime, tab: SessionTab, tool: ToolBlock, ctx: { baseDir?: string; projectPath?: string; project?: Project }): HTMLElement {
  const desc = describeTool(tool, ctx.project);
  const pendingPerm = tool.permissionId
    ? rt.permissions.find((p) => p.requestId === tool.permissionId && (p.state === "pending" || p.state === "submitting"))
    : undefined;
  const statusKey = pendingPerm ? "waiting" : tool.status;
  const visibleOpen = tool.expanded && (!focusView || tool.userToggled);
  const wrap = el("div", `tool-card status-${statusKey}${visibleOpen ? " open" : ""}`);
  wrap.dataset.toolId = tool.id;

  const head = el("button", "tool-head");
  head.type = "button";
  head.setAttribute("aria-expanded", visibleOpen ? "true" : "false");

  const dot = el("span", `tool-dot ${statusKey}`);
  if (statusKey === "preparing" || statusKey === "pending") dot.innerHTML = ico("activityLines");
  else if (statusKey === "done") dot.innerHTML = ico("check");
  else if (statusKey === "error") dot.innerHTML = ico("close");
  else if (statusKey === "waiting") dot.innerHTML = ico("shield");
  else dot.innerHTML = ico("question");

  const label = el("span", "tool-label", desc.label);
  const summary = el("span", "tool-summary", pendingPerm ? `${desc.summary ? `${desc.summary} · ` : ""}等待授权` : desc.summary || "");
  const right = el("span", "tool-right");
  const stats = toolStats(tool);
  if (stats && (stats.added || stats.removed)) {
    const s = el("span", "tool-stats");
    if (stats.added) s.appendChild(el("span", "tstat-add", `+${stats.added}`));
    if (stats.removed) s.appendChild(el("span", "tstat-del", `-${stats.removed}`));
    right.appendChild(s);
  }
  if (tool.status === "done" && tool.durationMs && tool.durationMs > 400) {
    right.appendChild(el("span", "tool-duration", `${(tool.durationMs / 1000).toFixed(1)}s`));
  }
  const chev = el("span", "tool-chev");
  chev.innerHTML = ico("chevronRight");
  right.appendChild(chev);
  head.append(dot, label, summary, right);
  if (desc.target) {
    head.title = "点击展开 / 收起，双击预览文件";
    head.addEventListener("dblclick", (ev) => {
      ev.preventDefault();
      window.dispatchEvent(new CustomEvent("ccs-open-file", { detail: { path: desc.target, projectId: ctx.project?.id } }));
    });
  }
  wrap.appendChild(head);
  // Subagents: a one-line live summary under the headline; the full trail lives in the body.
  if (tool.name === "Task" || tool.name === "Agent") {
    const miniText = subagentMiniText(rt.subagents.get(tool.id), tool);
    if (miniText) {
      const mini = el("div", "tool-subagent-mini", miniText);
      mini.classList.toggle("running", miniText.startsWith("子代理进行中"));
      wrap.appendChild(mini);
    }
  }

  let body: HTMLElement | null = null;
  const ensureBody = () => {
    if (!body) {
      body = buildToolBody(tool, rt, tab, ctx, desc);
      wrap.appendChild(body);
    }
    return body;
  };
  // Images a tool returned stay visible as thumbnails under the headline even while the
  // card is collapsed; expanded, the body shows them in place (so no second copy here).
  let thumbs: HTMLElement | null = null;
  const ensureThumbs = () => {
    if (thumbs || !tool.resultImages?.length || wrap.classList.contains("open")) return;
    thumbs = el("div", "tool-thumbs");
    appendResultImages(thumbs, tool);
    wrap.appendChild(thumbs);
  };
  if (visibleOpen) ensureBody();
  else ensureThumbs();
  head.addEventListener("click", () => {
    const open = !wrap.classList.contains("open");
    wrap.classList.toggle("open", open);
    tool.expanded = open;
    tool.userToggled = true;
    head.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) {
      thumbs?.remove();
      thumbs = null;
      ensureBody();
    } else {
      ensureThumbs();
    }
  });
  return wrap;
}

function addPathChip(container: HTMLElement, path: string, project?: Project, fallbackLabel?: string): void {
  if (!path) return;
  const btn = el("button", "tool-path-chip");
  btn.type = "button";
  btn.title = `点击预览：${path}`;
  btn.innerHTML = fileIcon(path, 14);
  btn.appendChild(el("span", "tpc-name", fallbackLabel || shortPath(path, project) || basename(path)));
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    window.dispatchEvent(new CustomEvent("ccs-open-file", { detail: { path, projectId: project?.id } }));
  });
  container.appendChild(btn);
}

function appendResultImages(container: HTMLElement, tool: ToolBlock): void {
  if (!tool.resultImages?.length) return;
  const wrap = el("div", "tool-images");
  tool.resultImages.forEach((src, i) => {
    const img = el("img", "tool-image");
    img.src = src;
    img.alt = `工具输出图片 ${i + 1}`;
    img.title = "点击查看大图";
    img.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openLightbox(src, `工具输出图片 ${i + 1}`);
    });
    wrap.appendChild(img);
  });
  container.appendChild(wrap);
}

function addIORow(panel: HTMLElement, label: string, content: string, opts: { empty?: string; limit?: number } = {}): void {
  const row = el("div", "io-row");
  row.appendChild(el("span", "io-label", label));
  const limit = opts.limit ?? 34_000;
  let text = content;
  if (text.length > limit) text = `${text.slice(0, limit)}\n… [显示已截断，完整内容 ${content.length} 字符]`;
  const pre = el("pre", "io-text" + (content ? "" : " empty"), content ? text : opts.empty || "");
  row.appendChild(pre);
  panel.appendChild(row);
}

function renderDiffInto(container: HTMLElement, oldText: string, newText: string, maxOps: number): void {
  if (oldText === newText) {
    container.appendChild(el("div", "diff-empty", "内容没有变化"));
    return;
  }
  const diff = computeLineDiff(oldText, newText);
  const compact = compactDiff(diff.ops, 3, maxOps);
  const box = el("div", "diff-view");
  for (const op of compact.ops) {
    const row = el("div", `diff-line ${op.type}`);
    row.appendChild(el("span", "diff-no", op.type === "del" ? String(op.oldNo ?? "") : String(op.newNo ?? op.oldNo ?? "")));
    row.appendChild(el("span", "diff-sign", op.type === "add" ? "+" : op.type === "del" ? "-" : " "));
    row.appendChild(el("span", "diff-text", op.text || " "));
    box.appendChild(row);
  }
  container.appendChild(box);
  if (compact.omitted > 0) {
    container.appendChild(el("div", "tool-note", `差异较大，省略了 ${compact.omitted} 行，仅显示前 ${maxOps} 行。`));
  }
}

function buildToolBody(
  tool: ToolBlock,
  rt: SessionRuntime,
  tab: SessionTab,
  ctx: { baseDir?: string; projectPath?: string; project?: Project },
  desc: ToolDescription,
): HTMLElement {
  void rt;
  void tab;
  const body = el("div", "tool-body");
  const input = tool.input || {};
  const project = ctx.project;
  if (tool.status === "preparing" || tool.partial) {
    body.appendChild(el("div", "tool-preparing", "正在接收工具参数…"));
    return body;
  }
  const refBadges: string[] = [];
  if (tool.name === "Task" || tool.name === "Agent") {
    if (input.subagent_type) refBadges.push(`子代理：${input.subagent_type}`);
    if (input.description) refBadges.push(`任务：${truncateText(String(input.description), 72)}`);
  } else if (tool.name === "Skill") {
    refBadges.push(`技能：${input.skill || input.command || ""}`);
  } else if (tool.name.startsWith("mcp__")) {
    const parts = tool.name.split("__");
    refBadges.push(`MCP：${parts[1] || "mcp"} · ${parts.slice(2).join("__") || "tool"}`);
  }
  if (refBadges.length) {
    const badgeRow = el("div", "tool-ref-badges");
    for (const text of refBadges) badgeRow.appendChild(el("span", "tool-ref-badge", text));
    body.appendChild(badgeRow);
  }
  switch (tool.name) {
    case "Bash":
    case "PowerShell": {
      const panel = el("div", "io-panel");
      addIORow(panel, "IN", String(input.command ?? ""));
      if (tool.result !== undefined) addIORow(panel, "OUT", tool.result, { empty: "（无输出）" });
      else addIORow(panel, "OUT", "", { empty: tool.permissionId ? "等待授权后执行…" : "正在执行…" });
      body.appendChild(panel);
      appendResultImages(body, tool);
      break;
    }
    case "Read": {
      const p = resolveInputPath(input, project);
      const head = el("div", "tool-file-head");
      addPathChip(head, p, project);
      body.appendChild(head);
      if (tool.result !== undefined) {
        const panel = el("div", "io-panel");
        addIORow(panel, "OUT", tool.result, { empty: "（空文件）", limit: 20_000 });
        body.appendChild(panel);
      }
      appendResultImages(body, tool);
      break;
    }
    case "Edit": {
      const p = resolveInputPath(input, project);
      const head = el("div", "tool-file-head");
      addPathChip(head, p, project);
      body.appendChild(head);
      if (typeof input.old_string === "string" && typeof input.new_string === "string") {
        renderDiffInto(body, input.old_string, input.new_string, 160);
      }
      if (tool.isError && tool.result) body.appendChild(el("pre", "tool-error-output", tool.result));
      else if (tool.result && tool.result.length < 240) body.appendChild(el("div", "tool-note", tool.result.trim()));
      break;
    }
    case "MultiEdit": {
      const p = resolveInputPath(input, project);
      const head = el("div", "tool-file-head");
      addPathChip(head, p, project);
      body.appendChild(head);
      if (Array.isArray(input.edits)) {
        input.edits.slice(0, 12).forEach((e: any, i: number) => {
          body.appendChild(el("div", "edit-sep", `修改 ${i + 1}`));
          renderDiffInto(body, String(e?.old_string ?? ""), String(e?.new_string ?? ""), 80);
        });
      }
      if (tool.isError && tool.result) body.appendChild(el("pre", "tool-error-output", tool.result));
      break;
    }
    case "Write": {
      const p = resolveInputPath(input, project);
      const head = el("div", "tool-file-head");
      addPathChip(head, p, project);
      body.appendChild(head);
      renderDiffInto(body, "", String(input.content ?? ""), 140);
      if (tool.isError && tool.result) body.appendChild(el("pre", "tool-error-output", tool.result));
      else if (tool.result && tool.result.length < 240) body.appendChild(el("div", "tool-note", tool.result.trim()));
      break;
    }
    case "Glob": {
      const panel = el("div", "io-panel");
      addIORow(panel, "IN", `${input.pattern || "*"}${input.path ? `\n${input.path}` : ""}`);
      body.appendChild(panel);
      if (tool.result) {
        const files = tool.result.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^No files found/i.test(l));
        if (!files.length) {
          body.appendChild(el("div", "tool-note", "没有匹配的文件"));
        } else {
          const list = el("div", "file-link-list");
          const max = 140;
          for (const f of files.slice(0, max)) {
            const abs = isWindowsPath(f) || f.startsWith("/") ? normalizePath(f) : project ? joinPath(project.path, f) : f;
            const btn = el("button", "out-file-link");
            btn.type = "button";
            btn.title = abs;
            btn.innerHTML = fileIcon(abs, 14);
            btn.appendChild(el("span", "", f));
            btn.addEventListener("click", () => window.dispatchEvent(new CustomEvent("ccs-open-file", { detail: { path: abs, projectId: project?.id } })));
            list.appendChild(btn);
          }
          body.appendChild(list);
          if (files.length > max) body.appendChild(el("div", "tool-note", `共 ${files.length} 个文件，仅列出前 ${max} 个`));
        }
      } else if (tool.status === "error") {
        body.appendChild(el("pre", "tool-error-output", tool.result || "搜索失败"));
      } else {
        body.appendChild(el("div", "tool-note", "正在搜索文件…"));
      }
      break;
    }
    case "Grep": {
      const panel = el("div", "io-panel");
      addIORow(panel, "IN", `pattern: ${input.pattern || ""}${input.path ? `\npath: ${input.path}` : ""}${input.glob ? `\nglob: ${input.glob}` : ""}${input.output_mode ? `\nmode: ${input.output_mode}` : ""}`);
      body.appendChild(panel);
      if (tool.result !== undefined) {
        const text = tool.result.trim();
        if (!text) {
          body.appendChild(el("div", "tool-note", "没有匹配结果"));
        } else {
          const lines = text.split(/\r?\n/);
          const re = /^(.+?):(\d+):(.*)$/;
          const parseable = lines.slice(0, 12).filter((l) => re.test(l)).length;
          if (parseable >= Math.min(1, lines.length) && parseable >= lines.slice(0, 12).length * 0.5) {
            const list = el("div", "grep-lines");
            const max = 160;
            for (const line of lines.slice(0, max)) {
              const m = re.exec(line);
              if (!m) {
                list.appendChild(el("div", "grep-plain", line));
                continue;
              }
              const fileRef = m[1];
              const abs = isWindowsPath(fileRef) || fileRef.startsWith("/") ? normalizePath(fileRef) : project ? joinPath(project.path, fileRef) : fileRef;
              const btn = el("button", "grep-line");
              btn.type = "button";
              btn.title = `${abs}:${m[2]}`;
              const f = el("span", "grep-file", shortPath(abs, project) || fileRef);
              const ln = el("span", "grep-ln", `:${m[2]}: `);
              const bodyTxt = el("span", "grep-text", m[3]);
              btn.append(f, ln, bodyTxt);
              btn.addEventListener("click", () => window.dispatchEvent(new CustomEvent("ccs-open-file", { detail: { path: abs, line: parseInt(m[2], 10), projectId: project?.id } })));
              list.appendChild(btn);
            }
            body.appendChild(list);
            if (lines.length > max) body.appendChild(el("div", "tool-note", `共 ${lines.length} 行匹配，仅显示前 ${max} 行`));
          } else {
            const pre = el("pre", "tool-out-text", text.length > 30_000 ? `${text.slice(0, 30_000)}\n… [输出过长，已截断]` : text);
            body.appendChild(pre);
          }
        }
      } else if (tool.status === "error") {
        body.appendChild(el("pre", "tool-error-output", tool.result || "搜索失败"));
      } else {
        body.appendChild(el("div", "tool-note", "正在搜索…"));
      }
      break;
    }
    case "TodoWrite": {
      const todos = Array.isArray(input.todos) ? input.todos : [];
      const list = el("div", "todo-list");
      for (const t of todos) {
        const row = el("div", `todo-item ${t?.status || "pending"}`);
        const mark = t?.status === "completed" ? "check" : t?.status === "in_progress" ? "clock" : "question";
        row.innerHTML = `<span class="todo-ico">${ico(mark)}</span>`;
        row.appendChild(el("span", "todo-text", String(t?.content || t?.activeForm || "")));
        list.appendChild(row);
      }
      body.appendChild(list);
      break;
    }
    case "ExitPlanMode": {
      if (typeof input.plan === "string" && input.plan.trim()) {
        const md = el("div", "md-body plan-md");
        md.innerHTML = renderMarkdown(input.plan, ctx).innerHTML;
        body.appendChild(md);
      } else {
        const panel = el("div", "io-panel");
        addIORow(panel, "IN", JSON.stringify(input, null, 2));
        body.appendChild(panel);
      }
      if (tool.result) body.appendChild(el("div", "tool-note", tool.result.slice(0, 400)));
      break;
    }
    case "AskUserQuestion": {
      const panel = el("div", "io-panel");
      addIORow(panel, "IN", JSON.stringify(input.questions || input, null, 2), { limit: 6000 });
      body.appendChild(panel);
      if (tool.result) {
        const out = el("div", "io-panel");
        addIORow(out, "OUT", tool.result, { limit: 6000 });
        body.appendChild(out);
      }
      break;
    }
    case "WebFetch":
    case "WebSearch":
    case "Task":
    case "Agent":
    case "Skill":
    case "NotebookEdit": {
      const panel = el("div", "io-panel");
      const inText = tool.name === "WebFetch"
        ? `${input.url || ""}${input.prompt ? `\n\n${input.prompt}` : ""}`
        : tool.name === "WebSearch"
          ? String(input.query || "")
          : JSON.stringify(input, null, 2);
      addIORow(panel, "IN", inText, { limit: 6000 });
      if (tool.result !== undefined) addIORow(panel, "OUT", tool.result, { empty: "（无输出）", limit: 26_000 });
      else addIORow(panel, "OUT", "", { empty: tool.permissionId ? "等待授权后执行…" : "正在处理…" });
      body.appendChild(panel);
      if (tool.name === "Task" || tool.name === "Agent") appendSubagentActivity(body, rt.subagents.get(tool.id));
      appendResultImages(body, tool);
      break;
    }
    default: {
      if (desc.target) {
        const head = el("div", "tool-file-head");
        addPathChip(head, desc.target, project);
        body.appendChild(head);
      }
      const panel = el("div", "io-panel");
      let inText = "";
      try {
        inText = JSON.stringify(input, null, 2) || "";
      } catch {
        inText = String(input);
      }
      addIORow(panel, "IN", inText, { limit: 6000 });
      if (tool.result !== undefined) addIORow(panel, "OUT", tool.result, { empty: "（无输出）", limit: 26_000 });
      else addIORow(panel, "OUT", "", { empty: tool.permissionId ? "等待授权后执行…" : "正在执行…" });
      body.appendChild(panel);
      appendResultImages(body, tool);
      break;
    }
  }
  return body;
}

/* ------------------------------------------------------------------ */
/* Approval dock                                                       */
/* ------------------------------------------------------------------ */

function getAskState(item: PermissionItem): AskState {
  let s = askStates.get(item);
  if (!s) {
    s = { selected: new Map(), other: new Map(), active: 0 };
    askStates.set(item, s);
  }
  return s;
}

function updateApprovalDock(): void {
  const tab = activeSessionTab();
  if (!tab) {
    approvalDock.replaceChildren();
    return;
  }
  const rt = getRuntime(tab.id);
  const perms = rt.permissions;
  if (!perms.length) {
    approvalDock.replaceChildren();
    return;
  }
  const item = perms[0];
  const card = renderPermissionCard(rt, tab, item);
  const pendingCount = perms.filter((p) => p.state === "pending" || p.state === "submitting").length;
  const frag = document.createDocumentFragment();
  if (pendingCount > 1) {
    const more = el("div", "perm-more", `还有 ${pendingCount - 1} 项操作等待确认`);
    frag.appendChild(more);
  }
  frag.appendChild(card);
  approvalDock.replaceChildren(frag);
}

function renderPermissionCard(rt: SessionRuntime, tab: SessionTab, item: PermissionItem): HTMLElement {
  const project = projectById(tab.projectId);
  const tool = item.toolName;
  const input = item.input || {};
  const submitting = item.state === "submitting";
  const resolved = item.state === "resolved";
  const card = el("div", `perm-card perm-${tool.toLowerCase()}${submitting ? " submitting" : ""}${resolved ? " resolved" : ""}`);
  card.dataset.requestId = item.requestId;

  const head = el("div", "perm-head");
  const icon = el("div", "perm-icon");
  icon.innerHTML = ico(tool === "ExitPlanMode" ? "list" : tool === "AskUserQuestion" ? "question" : "shield");
  const titles = el("div", "perm-titles");
  const title = el("div", "perm-title");
  if (tool === "ExitPlanMode") title.textContent = "计划已就绪，等待你的确认";
  else if (tool === "EnterPlanMode") title.textContent = "Claude 想先进入计划模式";
  else if (tool === "AskUserQuestion") title.textContent = providerLabel(rt.provider) + " 需要你的回答";
  else title.textContent = `${rt.provider === "codex" ? "Codex" : "Claude"} 请求使用 ${toolLabel(tool)}`;
  const sub = el("div", "perm-sub");
  if (tool === "ExitPlanMode") sub.textContent = "接受后将退出计划模式并开始修改文件";
  else if (tool === "AskUserQuestion") sub.textContent = "请回答下方问题，提交后继续任务";
  else if (item.description || item.reason) sub.textContent = item.description || item.reason || "";
  else if (item.blockedPath) sub.textContent = `涉及路径：${item.blockedPath}`;
  else sub.textContent = "请确认是否允许本次操作";
  titles.append(title, sub);
  const badge = el("div", "perm-badge", tool === "AskUserQuestion" ? "提问" : tool === "ExitPlanMode" ? "计划" : "权限确认");
  head.append(icon, titles, badge);
  card.appendChild(head);

  if (resolved) {
    const done = el("div", "perm-resolved");
    done.innerHTML = `${ico(item.resolution === "denied" ? "close" : "check")}<span>${
      item.resolution === "denied" ? "已拒绝" : item.resolution === "always" ? "已允许并记住" : item.resolution === "answered" ? "已回答" : item.resolution === "plan-accepted" ? "已接受计划" : "已允许"
    }</span>`;
    card.appendChild(done);
    return card;
  }

  const body = el("div", "perm-body");
  card.appendChild(body);

  if (tool === "AskUserQuestion") {
    buildAskBody(body, tab, item, submitting, rt.provider === "codex");
    return card;
  }

  if (tool === "ExitPlanMode") {
    const plan = String(input.plan || "");
    const planBox = renderMarkdown(plan || "（没有提供计划内容）", { baseDir: project?.path, projectPath: project?.path });
    planBox.classList.add("perm-plan");
    body.appendChild(planBox);
    const actions = el("div", "perm-actions");
    const keep = el("button", "btn btn-ghost");
    keep.type = "button";
    keep.textContent = "继续规划";
    keep.disabled = submitting;
    keep.addEventListener("click", () => void respondPermission(tab, item, "deny", { message: "请继续完善计划，先不要修改文件。" }));
    const accept = el("button", "btn btn-primary");
    accept.type = "button";
    accept.innerHTML = `${ico("check")}<span>${submitting ? "正在提交…" : "接受计划并开始编辑"}</span>`;
    accept.disabled = submitting;
    accept.addEventListener("click", () => void respondPermission(tab, item, "plan-accept"));
    actions.append(keep, accept);
    body.appendChild(actions);
    return card;
  }

  // Tool-specific previews
  const preview = el("div", "perm-preview");
  if (tool === "Bash" || tool === "PowerShell") {
    const details = rt.provider === "codex" ? [input.command, input.cwd, input.network && JSON.stringify(input.network)].filter(Boolean).join("\n") : input.command;
    const pre = el("pre", "perm-code", String(details ?? ""));
    preview.appendChild(pre);
  } else if (tool === "Codex 本轮额外权限") {
    preview.appendChild(el("pre", "perm-code", JSON.stringify(input, null, 2)));
  } else if (tool === "Edit" || tool === "MultiEdit") {
    const p = resolveInputPath(input, project);
    const head2 = el("div", "tool-file-head");
    addPathChip(head2, p, project);
    preview.appendChild(head2);
    if (tool === "Edit") {
      if (typeof input.old_string === "string" && typeof input.new_string === "string") {
        renderDiffInto(preview, input.old_string, input.new_string, 60);
      }
    } else if (Array.isArray(input.edits)) {
      input.edits.slice(0, 5).forEach((e: any, i: number) => {
        preview.appendChild(el("div", "edit-sep", `修改 ${i + 1}`));
        renderDiffInto(preview, String(e?.old_string ?? ""), String(e?.new_string ?? ""), 40);
      });
    }
  } else if (tool === "Write") {
    const p = resolveInputPath(input, project);
    const head2 = el("div", "tool-file-head");
    addPathChip(head2, p, project);
    preview.appendChild(head2);
    renderDiffInto(preview, "", String(input.content ?? ""), 36);
  } else if (tool === "WebFetch") {
    preview.appendChild(el("pre", "perm-code", `${input.url || ""}${input.prompt ? `\n\n${input.prompt}` : ""}`));
  } else if (tool === "WebSearch") {
    preview.appendChild(el("pre", "perm-code", String(input.query || "")));
  } else if (descTarget(item, project)) {
    const head2 = el("div", "tool-file-head");
    addPathChip(head2, descTarget(item, project), project);
    preview.appendChild(head2);
    preview.appendChild(el("pre", "perm-code", JSON.stringify(input, null, 2)));
  } else {
    let text = "";
    try {
      text = JSON.stringify(input, null, 2);
    } catch {
      text = String(input);
    }
    preview.appendChild(el("pre", "perm-code", text.length > 3600 ? `${text.slice(0, 3600)}\n…` : text));
  }
  body.appendChild(preview);

  const footer = el("div", "perm-footer");
  const reasonInput = el("input", "perm-reason") as HTMLInputElement;
  reasonInput.type = "text";
  reasonInput.placeholder = "拒绝原因（可选），例如：改用另一种实现方式";
  reasonInput.value = denyReasons.get(item) || "";
  reasonInput.disabled = submitting;
  reasonInput.addEventListener("input", () => denyReasons.set(item, reasonInput.value));
  reasonInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      denyBtn.click();
    }
    ev.stopPropagation();
  });
  if (rt.provider !== "codex") footer.appendChild(reasonInput);

  const actions = el("div", "perm-actions");
  const denyBtn = el("button", "btn btn-ghost perm-deny");
  denyBtn.type = "button";
  denyBtn.textContent = submitting ? "处理中…" : "拒绝";
  denyBtn.disabled = submitting;
  denyBtn.addEventListener("click", () => {
    void respondPermission(tab, item, "deny", { message: reasonInput.value.trim() || "用户拒绝了此操作。" });
  });
  actions.appendChild(denyBtn);

  if (input.content === undefined && tool !== "Edit") {
    // keep order; nothing to add
  }
  if (item.suggestions.length) {
    const always = el("button", "btn btn-ghost perm-always");
    always.type = "button";
    always.textContent = "始终允许";
    always.title = "允许本次操作，并把这条规则加入 Claude Code 权限设置，之后同类操作不再询问";
    always.disabled = submitting;
    always.addEventListener("click", () => void respondPermission(tab, item, "always"));
    actions.appendChild(always);
  }
  const allow = el("button", "btn btn-primary perm-allow");
  allow.type = "button";
  const allowText = tool === "Codex 本轮额外权限" ? "允许本轮使用" : "允许一次";
  allow.innerHTML = `${ico(submitting ? "activityLines" : "check")}<span>${submitting ? "正在提交…" : allowText}</span>`;
  allow.disabled = submitting;
  allow.addEventListener("click", () => void respondPermission(tab, item, "once"));
  actions.appendChild(allow);
  footer.appendChild(actions);
  body.appendChild(footer);
  void rt;
  return card;
}

function descTarget(item: PermissionItem, project?: Project): string {
  return resolveInputPath(item.input, project);
}

function buildAskBody(body: HTMLElement, tab: SessionTab, item: PermissionItem, submitting: boolean, codex: boolean): void {
  const input = item.input || {};
  const questions: any[] = Array.isArray(input.questions) ? input.questions : [];
  const st = getAskState(item);
  const card = body.closest(".perm-card") as HTMLElement;
  const submit = el("button", "btn btn-primary ask-submit");
  submit.type = "button";
  const skip = el("button", "btn btn-ghost");
  skip.type = "button";
  skip.textContent = "跳过";
  skip.title = "跳过问题，让助手自行决定";
  skip.disabled = submitting;
  skip.addEventListener("click", () => void respondPermission(tab, item, "deny", { message: "用户跳过了这个问题，请根据你的判断继续。" }));
  const hint = el("div", "ask-hint");

  const collectAnswers = (): Record<string, string> => {
    const answers: Record<string, string> = Object.create(null);
    questions.forEach((q, qi) => {
      const other = (st.other.get(qi) || "").trim();
      const selected = [...(st.selected.get(qi) || [])];
      const value = other || selected.join(", ");
      if (value) answers[codex ? q.id : String(q.question || `问题 ${qi + 1}`)] = value;
    });
    return answers;
  };
  const isAnswered = (qi: number): boolean => !!(st.other.get(qi) || "").trim() || (st.selected.get(qi)?.size || 0) > 0;
  const multiQ = questions.length > 1;
  const tabs = el("div", "ask-tabs");
  tabs.setAttribute("role", "tablist");
  const tabBtns: HTMLButtonElement[] = [];
  const qBoxes: HTMLElement[] = [];
  const syncTabs = () => {
    if (!multiQ) return;
    const active = Math.min(Math.max(0, st.active || 0), questions.length - 1);
    st.active = active;
    tabBtns.forEach((b, i) => {
      const on = i === active;
      b.classList.toggle("active", on);
      b.classList.toggle("answered", isAnswered(i));
      b.setAttribute("aria-selected", on ? "true" : "false");
      b.tabIndex = on ? 0 : -1;
      b.querySelector(".ask-tab-dot")?.classList.toggle("on", isAnswered(i));
    });
    qBoxes.forEach((box, i) => {
      box.hidden = i !== active;
    });
  };
  const setActive = (i: number) => {
    st.active = ((i % questions.length) + questions.length) % questions.length;
    syncTabs();
  };
  const refreshSubmit = () => {
    const all = questions.length > 0 && questions.every((q, qi) => isAnswered(qi));
    const missing = questions.reduce((n, q, qi) => n + (isAnswered(qi) ? 0 : 1), 0);
    submit.disabled = submitting || !all;
    submit.innerHTML = `${ico(submitting ? "activityLines" : "check")}<span>${submitting ? "正在提交…" : "提交回答"}</span>`;
    hint.textContent = submitting
      ? "正在提交回答…"
      : all
        ? "按 Enter 或点击提交"
        : !questions.length
          ? "没有需要回答的问题"
          : multiQ
            ? `还有 ${missing} 个问题未回答，点击上方标签切换`
            : "请先回答上面的问题";
    hint.classList.toggle("ready", all && !submitting);
    syncTabs();
  };

  const qWrap = el("div", "ask-questions");
  questions.forEach((q, qi) => {
    const box = el("div", "ask-q");
    box.dataset.q = String(qi);
    box.setAttribute("role", "tabpanel");
    if (q.header) box.appendChild(el("div", "ask-tag", String(q.header)));
    box.appendChild(el("div", "ask-question", String(q.question || "")));
    const multi = !!q.multiSelect;
    if (multi) box.appendChild(el("div", "ask-multi-note", "可多选"));
    const rawOpts: any[] = Array.isArray(q.options) ? q.options : [];
    const opts = rawOpts
      .map((opt) => (typeof opt === "string" ? { label: opt, description: "" } : { label: String(opt?.label ?? ""), description: String(opt?.description ?? "") }))
      .filter((o) => o.label);
    const list = el("div", "ask-options");
    for (const opt of opts) {
      const label = opt.label;
      const desc = opt.description;
      if (!label) continue;
      const btn = el("button", "ask-option");
      btn.type = "button";
      if (st.selected.get(qi)?.has(label)) btn.classList.add("selected");
      btn.disabled = submitting;
      btn.innerHTML = `<span class="ask-radio${multi ? " multi" : ""}"></span>`;
      const texts = el("span", "ask-opt-texts");
      texts.appendChild(el("span", "ask-opt-label", label));
      if (desc) texts.appendChild(el("span", "ask-opt-desc", desc));
      btn.appendChild(texts);
      btn.addEventListener("click", () => {
        let set = st.selected.get(qi);
        if (!set) {
          set = new Set();
          st.selected.set(qi, set);
        }
        if (multi) {
          if (set.has(label)) set.delete(label);
          else set.add(label);
        } else {
          if (set.has(label)) set.delete(label);
          else {
            set.clear();
            set.add(label);
          }
        }
        list.querySelectorAll<HTMLButtonElement>(".ask-option").forEach((b, bi) => {
          const l2 = opts[bi]?.label ?? "";
          b.classList.toggle("selected", !!st.selected.get(qi)?.has(l2));
        });
        refreshSubmit();
      });
      list.appendChild(btn);
    }
    box.appendChild(list);
    const otherInput = el("input", "ask-other") as HTMLInputElement;
    otherInput.type = q.isSecret ? "password" : "text";
    otherInput.autocomplete = "off";
    otherInput.placeholder = opts.length ? "其他（可选）：直接输入你的回答" : "输入你的回答";
    otherInput.value = st.other.get(qi) || "";
    otherInput.disabled = submitting;
    otherInput.addEventListener("input", () => {
      st.other.set(qi, otherInput.value);
      refreshSubmit();
    });
    otherInput.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        if (!submit.disabled) submit.click();
      }
    });
    if (!codex || !opts.length || q.isOther) box.appendChild(otherInput);
    qBoxes.push(box);
    qWrap.appendChild(box);
  });
  // More than one question: a tab per question (its header as the label, e.g. "平台范围" /
  // "本地清理"), so every question is reachable without scrolling through a long stack.
  if (multiQ) {
    questions.forEach((q, qi) => {
      const tab = el("button", "ask-tab") as HTMLButtonElement;
      tab.type = "button";
      tab.setAttribute("role", "tab");
      tab.title = String(q.question || q.header || `问题 ${qi + 1}`);
      const dot = el("span", "ask-tab-dot");
      dot.setAttribute("aria-hidden", "true");
      const label = el("span", "ask-tab-label", String(q.header || `问题 ${qi + 1}`));
      tab.append(dot, label);
      tab.addEventListener("click", () => setActive(qi));
      tab.addEventListener("keydown", (ev) => {
        if (ev.key === "ArrowRight" || ev.key === "ArrowDown") {
          ev.preventDefault();
          setActive(qi + 1);
          tabBtns[st.active]?.focus();
        } else if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") {
          ev.preventDefault();
          setActive(qi - 1);
          tabBtns[st.active]?.focus();
        }
      });
      tabBtns.push(tab);
      tabs.appendChild(tab);
    });
    body.appendChild(tabs);
  }
  body.appendChild(qWrap);
  if (multiQ) syncTabs();

  submit.addEventListener("click", () => {
    if (submit.disabled) return;
    const answers = collectAnswers();
    const updatedInput = { ...input, answers };
    void respondPermission(tab, item, "answer", { updatedInput });
  });
  card.addEventListener("keydown", (ev) => {
    const t = ev.target as HTMLElement;
    if (ev.key !== "Enter") return;
    if (t.closest("button") || t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) return;
    ev.preventDefault();
    if (!submit.disabled) submit.click();
  });
  const footer = el("div", "perm-footer ask-footer");
  footer.appendChild(hint);
  const actions = el("div", "perm-actions");
  actions.append(skip, submit);
  footer.appendChild(actions);
  body.appendChild(footer);
  refreshSubmit();
}

/* ------------------------------------------------------------------ */
/* utility exports                                                     */
/* ------------------------------------------------------------------ */

export function getRenderCount(): number {
  return renderCount;
}

export function scrollTranscriptToBottom(): void {
  if (transcriptEl) scrollToBottom();
}

export function clearPermissionUiState(): void {
  askStates = new WeakMap();
  denyReasons = new WeakMap();
}


/* ------------------------------------------------------------------ */
/* Reply actions: copy / bookmark / quote                              */
/* ------------------------------------------------------------------ */

/** The plain text of an assistant step's text blocks (what copy and quote work on). */
function stepPlainText(step: Step): string {
  if (step.kind !== "assistant") return "";
  const parts: string[] = [];
  for (const b of step.blocks) {
    if (b.type === "text") {
      const t = (b as TextBlock).text.trim();
      if (t) parts.push(t);
    }
  }
  return parts.join("\n\n");
}

function findBookmark(tab: SessionTab, step: Step): ResponseBookmark | undefined {
  const list = tab.bookmarks || [];
  return list.find((b) => (step.messageId && b.messageId === step.messageId) || b.key === step.key);
}

function toggleReplyBookmark(tab: SessionTab, step: Step, text: string): boolean {
  const list = tab.bookmarks ? [...tab.bookmarks] : [];
  const i = list.findIndex((b) => (step.messageId && b.messageId === step.messageId) || b.key === step.key);
  let added: boolean;
  if (i >= 0) {
    list.splice(i, 1);
    added = false;
  } else {
    list.push({
      key: step.key,
      ...(step.messageId ? { messageId: step.messageId } : {}),
      text: text.length > 8000 ? `${text.slice(0, 8000)}…` : text,
      at: step.timestamp || Date.now(),
    });
    added = true;
  }
  tab.bookmarks = list;
  tab.updatedAt = Date.now();
  scheduleSave();
  const rt = getRuntime(tab.id);
  updateHeaderCounts(tab, rt);
  return added;
}

/** Quote a reply into the composer as a markdown blockquote. */
function quoteReplyToComposer(text: string): void {
  const lines = text.split(/\r?\n/).slice(0, 40);
  let quote = lines.map((l) => (l.trim() ? `> ${l}` : ">")).join("\n");
  if (quote.length > 1600) quote = `${quote.slice(0, 1600)}…`;
  emit("composer-insert", { text: `${quote}\n\n` });
  toast("已引用到输入框", "success", 1600);
}

function buildReplyActions(tab: SessionTab, step: Step, text: string): HTMLElement {
  const bar = el("div", "msg-actions");
  const mk = (icon: string, title: string): HTMLButtonElement => {
    const b = el("button", "msg-act") as HTMLButtonElement;
    b.type = "button";
    b.title = title;
    b.setAttribute("aria-label", title);
    b.innerHTML = ico(icon);
    b.addEventListener("click", (ev) => ev.stopPropagation());
    return b;
  };
  const copy = mk("copy", "复制回复");
  copy.addEventListener("click", () => void copyText(text, "已复制回复"));
  const marked = !!findBookmark(tab, step);
  const bm = mk(marked ? "bookmarkFilled" : "bookmark", marked ? "取消收藏这条回复" : "收藏这条回复（可在回复书签中回看）");
  bm.classList.toggle("active", marked);
  bm.addEventListener("click", () => {
    const added = toggleReplyBookmark(tab, step, text);
    bm.innerHTML = ico(added ? "bookmarkFilled" : "bookmark");
    bm.title = added ? "取消收藏这条回复" : "收藏这条回复（可在回复书签中回看）";
    bm.classList.toggle("active", added);
    toast(added ? "已收藏回复（点击顶部的回复书签查看）" : "已取消收藏", "success", 1800);
  });
  const quote = mk("quote", "引用到输入框");
  quote.addEventListener("click", () => quoteReplyToComposer(text));
  bar.append(copy, bm, quote);
  return bar;
}

/* ------------------------------------------------------------------ */
/* Reply bookmarks panel                                               */
/* ------------------------------------------------------------------ */

function openBookmarksPanel(anchor: HTMLElement): void {
  if (isPopoverOpen(anchor)) {
    closePopover();
    return;
  }
  const tab = activeSessionTab();
  if (!tab) return;
  const panel = el("div", "bm-panel");
  const head = el("div", "side-panel-head");
  head.appendChild(el("span", "side-panel-title", "回复书签"));
  const list = tab.bookmarks || [];
  head.appendChild(el("span", "side-panel-count", list.length ? `${list.length} 条` : ""));
  panel.appendChild(head);
  if (!list.length) {
    panel.appendChild(el("div", "side-panel-empty", "还没有收藏的回复。把鼠标移到 助手的回复上，点击书签图标即可收藏，方便随时回看。"));
  } else {
    const wrap = el("div", "bm-list");
    for (const bm of [...list].sort((a, b) => b.at - a.at)) {
      const row = el("div", "bm-row");
      const go = el("button", "bm-go") as HTMLButtonElement;
      go.type = "button";
      go.title = "跳转到这条回复";
      go.append(el("span", "bm-time", `${formatClock(bm.at)} · `), el("span", "bm-text", bm.text.replace(/\s+/g, " ")));
      go.addEventListener("click", () => void revealBookmark(tab, bm));
      const rm = el("button", "bm-remove") as HTMLButtonElement;
      rm.type = "button";
      rm.title = "移除书签";
      rm.setAttribute("aria-label", "移除书签");
      rm.innerHTML = ico("close");
      rm.addEventListener("click", () => {
        tab.bookmarks = (tab.bookmarks || []).filter((x) => x !== bm);
        scheduleSave();
        updateHeaderCounts(tab, getRuntime(tab.id));
        closePopover();
        openBookmarksPanel(anchor);
      });
      row.append(go, rm);
      wrap.appendChild(row);
    }
    panel.appendChild(wrap);
  }
  openPopover(anchor, panel, { align: "end", placement: "bottom", width: 420, className: "side-panel-popover" });
}

async function revealBookmark(tab: SessionTab, bm: ResponseBookmark): Promise<void> {
  closePopover();
  const rt = getRuntime(tab.id);
  if (!rt.historyLoaded && tab.conversationId) await loadHistory(tab);
  const step =
    (bm.messageId ? rt.steps.find((s) => s.kind === "assistant" && s.messageId === bm.messageId) : undefined) ||
    rt.steps.find((s) => s.key === bm.key);
  if (!step) {
    toast("没有找到这条回复：可能不在当前载入的历史范围内", "info", 2600);
    return;
  }
  if (state.active?.kind !== "session" || state.active.id !== tab.id) activateTab({ kind: "session", id: tab.id });
  window.setTimeout(() => revealStep(step.key, true), 60);
}

/* ------------------------------------------------------------------ */
/* Background tasks panel                                              */
/* ------------------------------------------------------------------ */

function taskStatusText(t: BackgroundTask, now: number): string {
  if (t.status === "running") return `运行中 · ${formatElapsed(now - t.startAt)}`;
  if (t.status === "failed") return `失败 / 已中断 · ${t.endAt ? formatElapsed(t.endAt - t.startAt) : "—"}`;
  return `已完成 · ${t.endAt ? formatElapsed(t.endAt - t.startAt) : "—"}`;
}

function openTasksPanel(anchor: HTMLElement): void {
  if (isPopoverOpen(anchor)) {
    closePopover();
    return;
  }
  const tab = activeSessionTab();
  if (!tab) return;
  const rt = getRuntime(tab.id);
  const panel = el("div", "tasks-panel");
  const head = el("div", "side-panel-head");
  head.appendChild(el("span", "side-panel-title", currentProvider(rt) === "codex" ? "命令与子代理活动" : "后台任务"));
  const countEl = el("span", "side-panel-count");
  head.appendChild(countEl);
  panel.appendChild(head);
  const list = el("div", "task-list");
  const empty = el(
    "div",
    "side-panel-empty",
    currentProvider(rt) === "codex" ? "Codex 执行命令或调用子代理时，这里将显示状态和对应的工具卡片。" :
      "没有后台任务。Claude 以后台方式运行的命令和子代理会显示在这里。",
  );
  panel.append(list, empty);
  // Redraw from the runtime state, so a task finishing while the panel is open shows up at once.
  const paint = () => {
    const tasks = [...rt.backgroundTasks.values()].sort((a, b) => b.startAt - a.startAt);
    const running = tasks.filter((t) => t.status === "running").length;
    countEl.textContent = tasks.length ? `${running ? `${running} 个运行中 · ` : ""}共 ${tasks.length} 个` : "";
    list.hidden = tasks.length === 0;
    empty.hidden = tasks.length > 0;
    list.replaceChildren();
    const now = Date.now();
    for (const t of tasks) {
      const row = el("button", "task-row") as HTMLButtonElement;
      row.type = "button";
      row.title = "跳转到启动它的工具卡片";
      const ic = el("span", `task-ico ${t.status}`);
      ic.innerHTML = ico(t.status === "running" ? "activityLines" : t.kind === "agent" ? "fork" : "terminal");
      const body = el("span", "task-body");
      const line1 = el("span", "task-line1");
      line1.appendChild(el("span", "task-label", t.label || (t.kind === "agent" ? "子代理" : "命令")));
      line1.appendChild(el("span", `task-status ${t.status}`, taskStatusText(t, now)));
      body.appendChild(line1);
      body.appendChild(
        el("span", "task-meta", `${t.kind === "agent" ? "子代理" : t.detail || "命令"} · ID ${t.id.slice(0, 16)}${t.summary ? ` · ${t.summary}` : ""}`),
      );
      row.append(ic, body);
      row.addEventListener("click", () => {
        closePopover();
        const step = rt.steps.find((s) => s.blocks.some((b) => b.type === "tool_use" && (b as ToolBlock).id === t.toolUseId));
        if (step) revealStep(step.key, true);
        else toast("对应的工具卡片不在当前载入的对话范围内", "info", 2200);
      });
      list.appendChild(row);
    }
  };
  paint();
  const timer = window.setInterval(paint, 1000);
  const offTasks = on("session-tasks", (p) => {
    if (p?.tabId === rt.tabId) paint();
  });
  openPopover(anchor, panel, {
    align: "end",
    placement: "bottom",
    width: 420,
    className: "side-panel-popover",
    onClose: () => {
      window.clearInterval(timer);
      offTasks();
    },
  });
}

/* ------------------------------------------------------------------ */
/* Session changes panel (Review Session Changes)                      */
/* ------------------------------------------------------------------ */

function openChangesPanel(anchor: HTMLElement): void {
  if (isPopoverOpen(anchor)) {
    closePopover();
    return;
  }
  const tab = activeSessionTab();
  if (!tab) return;
  const rt = getRuntime(tab.id);
  const project = projectById(tab.projectId);
  const files = [...rt.changedFiles.values()].sort((a, b) => b.lastAt - a.lastAt);
  const panel = el("div", "changes-panel");
  const head = el("div", "side-panel-head");
  head.appendChild(el("span", "side-panel-title", "本次会话改动"));
  if (files.length) {
    const add = files.reduce((n, f) => n + f.added, 0);
    const del = files.reduce((n, f) => n + f.removed, 0);
    const sum = el("span", "side-panel-count");
    sum.append(el("span", "", `${files.length} 个文件 · `), el("span", "diff-add", `+${add}`), el("span", "", " "), el("span", "diff-del", `-${del}`));
    head.appendChild(sum);
  }
  panel.appendChild(head);
  if (!files.length) {
    panel.appendChild(el("div", "side-panel-empty", "本次会话暂无文件改动。这里汇总助手上报的文件编辑，命令行直接写入的文件可能不会显示。"));
  } else {
    const list = el("div", "change-list");
    for (const f of files) {
      const row = el("button", "change-row") as HTMLButtonElement;
      row.type = "button";
      row.title = `${f.path}\n点击查看改动（与 Git 上一次提交比较）`;
      const ic = el("span", "change-ico");
      ic.innerHTML = fileIcon(f.path, 15);
      const body = el("span", "change-body");
      body.appendChild(el("span", "change-name", basename(f.path)));
      body.appendChild(el("span", "change-dir", shortPath(dirname(f.path), project)));
      const stat = el("span", "change-stat");
      if (f.added) stat.appendChild(el("span", "diff-add", `+${f.added}`));
      if (f.removed) stat.appendChild(el("span", "diff-del", `-${f.removed}`));
      if (f.edits > 1) stat.appendChild(el("span", "change-edits", `×${f.edits}`));
      row.append(ic, body, stat);
      row.addEventListener("click", () => void openChangedFile(tab, f.path));
      list.appendChild(row);
    }
    panel.appendChild(list);
    panel.appendChild(el("div", "side-panel-foot", "行数为工具调用写入的估算值。点击文件在新标签页查看它与 Git 上一次提交的差异；不在 Git 仓库中的文件改为打开预览。"));
  }
  openPopover(anchor, panel, { align: "end", placement: "bottom", width: 400, className: "side-panel-popover" });
}

async function openChangedFile(tab: SessionTab, path: string): Promise<void> {
  closePopover();
  const project = projectById(tab.projectId);
  try {
    const dir = dirname(path);
    const st = dir ? await api.gitBriefStatus(dir) : null;
    if (st && st.root) {
      const rel = relativePath(st.root, path).replace(/\\/g, "/");
      if (rel && rel !== path) {
        openDiffTab({ repoRoot: st.root, base: "", target: "WORKING", path: rel, status: "M" }, project?.id);
        return;
      }
    }
  } catch {
    /* not a git repo: fall through to the file preview */
  }
  window.dispatchEvent(new CustomEvent("ccs-open-file", { detail: { path, projectId: project?.id } }));
  toast("该文件不在 Git 仓库中，已打开文件预览", "info", 2200);
}

/* ------------------------------------------------------------------ */
/* Rewind dialog: restore files and/or fork the conversation back      */
/* ------------------------------------------------------------------ */

function closeModalOverlay(overlay: HTMLElement): void {
  overlay.classList.add("leaving");
  window.setTimeout(() => overlay.remove(), 140);
}

function userStepPlainText(step: Step): string {
  const parts: string[] = [];
  const docs: string[] = [];
  for (const b of step.blocks) {
    if (b.type === "text") {
      const t = (b as TextBlock).text.trim();
      if (t) parts.push(t);
    } else if (b.type === "document") {
      const title = (b as DocumentBlock).title;
      if (title) docs.push(title);
    }
  }
  const text = parts.join(" ");
  if (text) return text;
  return docs.length ? docs.map((t) => `📄 ${t}`).join(" ") : "";
}

function openRewindDialog(tab: SessionTab, rt: SessionRuntime, step: Step): void {
  if (rt.running) {
    toast("助手仍在工作，请等本轮结束后再回退", "info", 2400);
    return;
  }
  const subject = userStepPlainText(step).replace(/\s+/g, " ").trim();
  const root = document.getElementById("modal-root")!;
  const overlay = el("div", "modal-overlay rewind-overlay");
  const card = el("div", "modal-card rewind-card");
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-modal", "true");
  card.appendChild(el("div", "modal-title", "回退到这条消息"));
  card.appendChild(el("div", "rewind-quote", subject ? truncate(subject, 140) : "（图片/附件消息）"));

  // A: restore the files Claude changed after this message (the CLI's file checkpoints).
  const optCode = el("label", "rewind-opt");
  const cbCode = document.createElement("input");
  cbCode.type = "checkbox";
  cbCode.disabled = true;
  const codeTexts = el("span", "rewind-opt-texts");
  const codeDesc = el("span", "rewind-opt-desc", "正在检查可还原的代码改动…");
  codeTexts.append(el("span", "rewind-opt-label", "还原代码改动"), codeDesc);
  optCode.append(cbCode, codeTexts);
  card.appendChild(optCode);
  const codeDetail = el("div", "rewind-detail");
  codeDetail.hidden = true;
  card.appendChild(codeDetail);

  // B: rewind the conversation into a new (forked) session.
  const optConv = el("label", "rewind-opt");
  const cbConv = document.createElement("input");
  cbConv.type = "checkbox";
  const convTexts = el("span", "rewind-opt-texts");
  const convDesc = el("span", "rewind-opt-desc", "新会话里只保留到这条消息为止的对话；原会话及之后的消息保持不变。");
  convTexts.append(el("span", "rewind-opt-label", "回退对话到这条消息（在新会话中继续）"), convDesc);
  const canConv = !!tab.conversationId;
  cbConv.disabled = !canConv;
  cbConv.checked = canConv;
  if (!canConv) convDesc.textContent = "会话还没有保存到本地，无法回退对话。";
  optConv.append(cbConv, convTexts);
  card.appendChild(optConv);

  const errLine = el("div", "rewind-error");
  errLine.hidden = true;
  card.appendChild(errLine);
  const actions = el("div", "modal-actions");
  const cancel = el("button", "btn btn-ghost", "取消") as HTMLButtonElement;
  const confirm = el("button", "btn btn-primary", "回退") as HTMLButtonElement;
  actions.append(cancel, confirm);
  card.appendChild(actions);
  overlay.appendChild(card);
  root.appendChild(overlay);

  let busy = false;
  const refreshConfirm = () => {
    confirm.disabled = busy || (!cbCode.checked && !cbConv.checked);
  };
  const onKey = (ev: KeyboardEvent) => {
    ev.stopPropagation();
    if (ev.key === "Escape") {
      ev.preventDefault();
      if (!busy) {
        document.removeEventListener("keydown", onKey, true);
        closeModalOverlay(overlay);
      }
    }
  };
  document.addEventListener("keydown", onKey, true);
  cancel.addEventListener("click", () => {
    if (busy) return;
    document.removeEventListener("keydown", onKey, true);
    closeModalOverlay(overlay);
  });
  overlay.addEventListener("pointerdown", (ev) => {
    if (ev.target === overlay && !busy) {
      document.removeEventListener("keydown", onKey, true);
      closeModalOverlay(overlay);
    }
  });
  cbCode.addEventListener("change", refreshConfirm);
  cbConv.addEventListener("change", refreshConfirm);
  refreshConfirm();
  window.setTimeout(() => confirm.focus(), 0);

  // Dry run: what would a code rewind restore?
  let codeAvailable = false;
  const uuid = step.uuid;
  if (step.provider === "codex" || step.provider === "snapshot") {
    codeDesc.textContent = "这条消息没有 Claude Code 文件检查点，可仅回退对话。";
  } else if (!uuid) {
    codeDesc.textContent = "这条消息没有代码检查点（只有在本应用里发送并记录了编号的消息可以还原代码）。";
  } else {
    void rewindFiles(tab, uuid, true).then((res) => {
      if (!overlay.isConnected) return;
      if (!res.ok) {
        codeDesc.textContent = `暂时无法还原代码：${res.error}`;
        return;
      }
      const d = res.data;
      if (!d.canRewind || !d.filesChanged.length) {
        codeDesc.textContent = "这条消息之后 Claude 没有改动过可还原的文件。";
        return;
      }
      codeAvailable = true;
      cbCode.disabled = false;
      cbCode.checked = true;
      codeDesc.textContent = `将还原 ${d.filesChanged.length} 个文件：移除 ${d.deletions} 行、恢复 ${d.insertions} 行。命令与子代理在别处的改动不会撤销。`;
      codeDetail.hidden = false;
      codeDetail.replaceChildren();
      const listEl = el("div", "rewind-files");
      const base = sessionCwd(tab) || "";
      for (const f of d.filesChanged.slice(0, 12)) listEl.appendChild(el("div", "rewind-file", (base && relativePath(base, f)) || f));
      if (d.filesChanged.length > 12) listEl.appendChild(el("div", "rewind-file more", `… 另外 ${d.filesChanged.length - 12} 个文件`));
      codeDetail.appendChild(listEl);
      if (d.skippedForFailedBackup) codeDetail.appendChild(el("div", "rewind-warn", `${d.skippedForFailedBackup} 个文件备份失败，不会被还原或删除。`));
      refreshConfirm();
    });
  }

  confirm.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    errLine.hidden = true;
    cancel.disabled = true;
    confirm.textContent = "正在回退…";
    refreshConfirm();
    const restoreCode = cbCode.checked && codeAvailable && !!uuid;
    const rewindConversation = cbConv.checked && canConv;
    if (restoreCode && uuid) {
      const res = await rewindFiles(tab, uuid, false);
      if (!res.ok) {
        errLine.textContent = `还原代码失败：${res.error}`;
        errLine.hidden = false;
        busy = false;
        cancel.disabled = false;
        confirm.textContent = "回退";
        refreshConfirm();
        return;
      }
      toast(`已还原 ${res.data.filesChanged.length} 个文件的改动`, "success", 2400);
    }
    busy = false;
    document.removeEventListener("keydown", onKey, true);
    closeModalOverlay(overlay);
    if (rewindConversation) await forkSessionTab(tab, step.key);
  });
}

/* ------------------------------------------------------------------ */
/* Subagent progress (inside Agent / Task tool cards)                  */
/* ------------------------------------------------------------------ */

function subagentMiniText(st: SubagentState | undefined, tool: ToolBlock): string | null {
  if (!st || (!st.tools.length && !st.steps)) return null;
  const running = tool.status === "pending" || tool.status === "preparing" || st.tools.some((t) => t.status === "running");
  const active = [...st.tools].reverse().find((t) => t.status === "running");
  const tail = active ? `${active.name}${active.target ? ` ${truncate(active.target.replace(/\s+/g, " "), 36)}` : ""}` : "等待下一步";
  const stats = `已调用 ${st.tools.length} 次工具 · ${st.steps} 条消息`;
  return running ? `子代理进行中 · ${tail} · ${stats}` : `子代理已完成 ${stats} · 展开查看执行过程`;
}

function appendSubagentActivity(container: HTMLElement, st: SubagentState | undefined): void {
  if (!st || (!st.tools.length && !st.lastText && !st.steps)) return;
  const box = el("div", "subagent-box");
  const head = el("div", "subagent-head");
  head.appendChild(el("span", "subagent-title", "子代理执行过程"));
  head.appendChild(el("span", "subagent-stats", `${st.tools.length} 次工具调用 · ${st.steps} 条消息`));
  box.appendChild(head);
  if (st.tools.length) {
    const list = el("div", "subagent-tools");
    if (st.tools.length > 14) list.appendChild(el("div", "subagent-more", `更早的 ${st.tools.length - 14} 次工具调用已省略`));
    for (const t of st.tools.slice(-14)) {
      const row = el("div", `subagent-tool ${t.status}`);
      const ic = el("span", "subagent-tool-ico");
      ic.innerHTML = ico(t.status === "running" ? "activityLines" : t.status === "error" ? "close" : "check");
      row.appendChild(ic);
      row.appendChild(el("span", "subagent-tool-name", t.name));
      if (t.target) row.appendChild(el("span", "subagent-tool-target", ` ${truncate(t.target.replace(/\s+/g, " "), 76)}`));
      list.appendChild(row);
    }
    box.appendChild(list);
  }
  if (st.lastText) box.appendChild(el("div", "subagent-last", `最近输出：${st.lastText}`));
  container.appendChild(box);
}

/** Live update of an Agent card already on screen (subagent events don't re-render the transcript). */
function syncSubagentUi(rt: SessionRuntime, toolId: string): void {
  const v = vlist;
  if (!v) return;
  let card: HTMLElement | null = null;
  for (const row of v.mounted.values()) {
    const c = row.querySelector<HTMLElement>(`.tool-card[data-tool-id="${cssEscape(toolId)}"]`);
    if (c) {
      card = c;
      break;
    }
  }
  if (!card) return;
  const step = rt.steps.find((s) => s.blocks.some((b) => b.type === "tool_use" && (b as ToolBlock).id === toolId));
  const tool = step?.blocks.find((b) => b.type === "tool_use" && (b as ToolBlock).id === toolId) as ToolBlock | undefined;
  if (!tool) return;
  const st = rt.subagents.get(toolId);
  // The one-line summary under the headline.
  const text = subagentMiniText(st, tool);
  let mini = card.querySelector<HTMLElement>(":scope > .tool-subagent-mini");
  if (text) {
    if (!mini) {
      mini = el("div", "tool-subagent-mini");
      const anchor = card.querySelector(":scope > .tool-head");
      anchor?.after(mini);
    }
    mini.textContent = text;
    mini.classList.toggle("running", !!text.startsWith("子代理进行中"));
  } else {
    mini?.remove();
  }
  // The trail inside an open body.
  const body = card.querySelector<HTMLElement>(":scope > .tool-body");
  if (body) {
    body.querySelector(":scope > .subagent-box")?.remove();
    appendSubagentActivity(body, st);
  }
  scheduleVirtualRelayout(v);
}
