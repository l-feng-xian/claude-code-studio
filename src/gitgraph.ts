import { api } from "./backend";
import { fileIcon, ico } from "./icons";
import { emit, on, projectById, samePath, state, toast } from "./state";
import { activeSessionTab } from "./state";
import { openDiffTab, openGitTab } from "./tabs";
import type { GitCommit, GitCommitDetails, GitFileChange, GitGraphData, GitRef, GitRepoConfig, GitRepoEntry, GitStash } from "./types";
import { closePopover, confirmDialog, copyText, isPopoverOpen, openMenuAt, openPopover } from "./ui";
import { truncate } from "./util";

const ROW_H = 28;
const COL_W = 14;
const OVERSCAN = 10;
const PAGE_SIZE = 200;
const DETAILS_H = 320;
const PALETTE = ["#5aa7f0", "#f07fb0", "#63d68b", "#f0b35a", "#b58cf5", "#f07178", "#4fd1c5", "#e6d267", "#9aa4b2", "#e08a5a"];

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

interface RepoOption extends GitRepoEntry {
  projectId?: string;
}

interface RefChip {
  kind: "head" | "remote" | "tag" | "stash" | "detached";
  label: string;
  title: string;
  current?: boolean;
  ref?: GitRef;
  stash?: GitStash;
}

interface GraphRowInfo {
  col: number;
  through: number[];
  inEdges: Array<{ from: number; to: number }>;
  outEdges: Array<{ from: number; to: number }>;
}

interface RowMeta {
  key: string;
  index: number;
  isWorking: boolean;
  commit: GitCommit | null;
  refs: RefChip[];
  graph: GraphRowInfo;
}

interface ReviewState {
  active: boolean;
  reviewed: Record<string, true>;
}

interface IssueLinking {
  prefix: string;
  url: string;
}

interface RepoSettings {
  name: string;
  showStashes: boolean;
  showTags: boolean;
  includeReflog: boolean;
  firstParent: boolean;
  showRemoteBranches: boolean;
  initialBranches: string[];
  issueLinkings: IssueLinking[];
  prProviders: string[];
}

const PR_PROVIDERS: Array<{ id: string; label: string }> = [
  { id: "github", label: "GitHub" },
  { id: "gitlab", label: "GitLab" },
  { id: "bitbucket", label: "Bitbucket" },
  { id: "azure", label: "Azure DevOps" },
];

function defaultRepoSettings(): RepoSettings {
  return {
    name: "",
    showStashes: true,
    showTags: true,
    includeReflog: false,
    firstParent: false,
    showRemoteBranches: true,
    initialBranches: [],
    issueLinkings: [],
    prProviders: ["github", "gitlab", "bitbucket", "azure"],
  };
}

function settingsKey(root: string): string {
  return `ccs.gitSettings.${root.toLowerCase()}`;
}

function draftKey(root: string): string {
  return `ccs.gitCommitDraft.${root.toLowerCase()}`;
}

function loadRepoSettings(root: string): RepoSettings {
  const base = defaultRepoSettings();
  try {
    const raw = localStorage.getItem(settingsKey(root));
    if (!raw) return base;
    const p = JSON.parse(raw);
    if (!p || typeof p !== "object") return base;
    return {
      name: typeof p.name === "string" ? p.name : "",
      showStashes: p.showStashes !== false,
      showTags: p.showTags !== false,
      includeReflog: !!p.includeReflog,
      firstParent: !!p.firstParent,
      showRemoteBranches: p.showRemoteBranches !== false,
      initialBranches: Array.isArray(p.initialBranches) ? p.initialBranches.filter((x: any) => typeof x === "string") : [],
      issueLinkings: Array.isArray(p.issueLinkings)
        ? p.issueLinkings.filter((x: any) => x && typeof x.prefix === "string" && typeof x.url === "string")
        : [],
      prProviders: Array.isArray(p.prProviders) ? p.prProviders.filter((x: any) => typeof x === "string") : base.prProviders,
    };
  } catch {
    return base;
  }
}

function saveRepoSettings(root: string, st: RepoSettings): void {
  try {
    localStorage.setItem(settingsKey(root), JSON.stringify(st));
  } catch {
    /* ignore */
  }
}

function currentSettings(): RepoSettings {
  return selectedRepo ? loadRepoSettings(selectedRepo) : defaultRepoSettings();
}

function updateSettings(patch: Partial<RepoSettings>, reload = true): void {
  if (!selectedRepo) return;
  const st = loadRepoSettings(selectedRepo);
  Object.assign(st, patch);
  saveRepoSettings(selectedRepo, st);
  includeStashes = st.showStashes;
  includeTags = st.showTags;
  includeReflog = st.includeReflog;
  firstParent = st.firstParent;
  showRemoteBranches = st.showRemoteBranches;
  if ("initialBranches" in patch) branchesFilter = st.initialBranches.slice();
  if (reload) void runRefresh({ resetScroll: true });
}

let inited = false;
let viewEl: HTMLElement;
let repos: RepoOption[] = [];
let selectedRepo: string | null = null;
let pendingPreferPath: string | null = null;
let data: GitGraphData | null = null;
let loading = false;
let error: string | null = null;
let loadingMore = false;
let actionBusy = false;
let scannedProjects = "";
let pageSize = PAGE_SIZE;
let branchesFilter: string[] = [];
let includeStashes = true;
let includeTags = true;
let includeReflog = false;
let firstParent = false;
let showRemoteBranches = true;
let settingsLoadedFor: string | null = null;
let repoConfig: GitRepoConfig | null = null;
let scDraft = "";
let commitBusy = false;
let scPanelOpen = true;
let inlineDetailsEl: HTMLElement | null = null;
let expandedRowIndex = -1;
const collapsedFolders = new Set<string>();
const revealedUrls = new Set<string>();
let graphMaxCols = 1;
let graphRows: GraphRowInfo[] = [];
let rowMetas: RowMeta[] = [];
let refsByHash = new Map<string, RefChip[]>();

let selectedHash: string | null = null;
let compareBase: string | null = null;
let details: GitCommitDetails | null = null;
let compareFiles: GitFileChange[] | null = null;
let workingFiles: GitFileChange[] | null = null;
let detailsLoading = false;
let detailsError: string | null = null;
let detailsToken = 0;

let findOpen = false;
let findFocus = false;
let findQuery = "";
let findMatches = new Set<string>();
let findPos = -1;

let commitListEl: HTMLElement | null = null;
let commitInnerEl: HTMLElement | null = null;
let findInputEl: HTMLInputElement | null = null;
let findCountEl: HTMLElement | null = null;
let rangeStart = -1;
let rangeEnd = -1;
let listScrollRaf = 0;
let branchReloadTimer: number | undefined;
let repoToken = 0;

const reviewStateCache = new Map<string, ReviewState>();

/* ------------------------------------------------------------------ */
/* Small utilities                                                     */
/* ------------------------------------------------------------------ */

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function iconBtn(icon: string, title: string, cls = ""): HTMLButtonElement {
  const b = el("button", `icon-btn ${cls}`.trim());
  b.type = "button";
  b.title = title;
  b.setAttribute("aria-label", title);
  b.innerHTML = ico(icon);
  return b;
}

const loadingOps = new Set<string>();

function setOpLoading(op: string, loading: boolean): void {
  document.querySelectorAll<HTMLButtonElement>(`#git-view [data-gg-op="${op}"]`).forEach((btn) => {
    if (loading) {
      if (btn.dataset.loading === "1") return;
      btn.dataset.loading = "1";
      btn.dataset.prevDisabled = btn.disabled ? "1" : "0";
      btn.disabled = true;
      btn.classList.add("is-loading");
      if (btn.classList.contains("gg-tb-btn") || btn.classList.contains("gg-file-btn")) return;
      btn.classList.add("has-spinner");
      if (!btn.querySelector(":scope > .gg-spinner")) {
        btn.insertBefore(el("span", "gg-spinner"), btn.firstChild);
      }
    } else {
      if (btn.dataset.loading !== "1") return;
      const prev = btn.dataset.prevDisabled === "1";
      delete btn.dataset.loading;
      delete btn.dataset.prevDisabled;
      btn.disabled = prev;
      btn.classList.remove("is-loading", "has-spinner");
      btn.querySelector(":scope > .gg-spinner")?.remove();
    }
  });
}

async function runWithLoading<T>(op: string, fn: () => Promise<T>): Promise<T | undefined> {
  if (loadingOps.has(op)) return undefined;
  loadingOps.add(op);
  setOpLoading(op, true);
  try {
    return await fn();
  } finally {
    loadingOps.delete(op);
    setOpLoading(op, false);
  }
}

async function withBtnLoading<T>(btn: HTMLButtonElement | null | undefined, fn: () => Promise<T>): Promise<T | undefined> {
  if (!btn || btn.classList.contains("is-loading")) return undefined;
  const prev = btn.disabled;
  btn.classList.add("is-loading");
  btn.disabled = true;
  try {
    return await fn();
  } finally {
    if (btn.isConnected) {
      btn.classList.remove("is-loading");
      btn.disabled = prev;
    }
  }
}

function opForAction(action: string): string | null {
  switch (action) {
    case "sync":
      return "sync";
    case "pull":
    case "pull_current":
      return "pull";
    case "push":
    case "push_current":
      return "push";
    case "fetch":
      return "fetch";
    case "checkout_branch":
    case "checkout_remote":
      return "checkout";
    case "commit":
      return "commit";
    default:
      return null;
  }
}

function runRefresh(opts: { resetScroll?: boolean } = {}): Promise<void> {
  return runWithLoading("refresh", () => selectedRepo ? refreshData(opts) : ensureLoaded(true));
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatGitDate(sec: number): string {
  if (!sec) return "";
  const d = new Date(sec * 1000);
  const now = new Date();
  const base = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return d.getFullYear() === now.getFullYear() ? base : `${d.getFullYear()}-${base}`;
}

function fullDate(sec: number): string {
  if (!sec) return "";
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function repoProjectId(root: string | undefined): string | undefined {
  if (!root) return undefined;
  const r = repos.find((x) => x.root === root);
  if (r?.projectId) return r.projectId;
  const p = state.projects.find((pr) => samePath(pr.path, root));
  return p?.id;
}

function selectedRepoEntry(): RepoOption | undefined {
  return repos.find((r) => r.root === selectedRepo);
}

function applyRepoSettings(root: string, force = false): void {
  if (!force && settingsLoadedFor === root) return;
  settingsLoadedFor = root;
  const st = loadRepoSettings(root);
  includeStashes = st.showStashes;
  includeTags = st.showTags;
  includeReflog = st.includeReflog;
  firstParent = st.firstParent;
  showRemoteBranches = st.showRemoteBranches;
  branchesFilter = st.initialBranches.slice();
  try {
    scDraft = localStorage.getItem(draftKey(root)) || "";
  } catch {
    scDraft = "";
  }
}

function graphLoadOpts(): { includeStashes: boolean; includeTags: boolean; includeReflog: boolean; firstParent: boolean; includeRemotes: boolean } {
  return { includeStashes, includeTags, includeReflog, firstParent, includeRemotes: showRemoteBranches };
}

function saveDraft(): void {
  if (!selectedRepo) return;
  try {
    localStorage.setItem(draftKey(selectedRepo), scDraft);
  } catch {
    /* ignore */
  }
}

function repoDisplayName(): string {
  if (!selectedRepo) return "";
  const custom = currentSettings().name.trim();
  return custom || selectedRepoEntry()?.name || selectedRepo.split(/[\\/]/).pop() || selectedRepo;
}

function blankReview(): ReviewState {
  return { active: false, reviewed: {} };
}

function loadReview(): ReviewState {
  const root = data?.root || selectedRepo;
  if (!root) return blankReview();
  const key = root.toLowerCase();
  const cached = reviewStateCache.get(key);
  if (cached) return cached;
  let st = blankReview();
  try {
    const raw = localStorage.getItem(`ccs.gitReview.${key}`);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        st = { active: !!parsed.active, reviewed: parsed.reviewed && typeof parsed.reviewed === "object" ? parsed.reviewed : {} };
      }
    }
  } catch {
    /* ignore */
  }
  reviewStateCache.set(key, st);
  return st;
}

function saveReview(): void {
  const root = data?.root || selectedRepo;
  if (!root) return;
  const st = loadReview();
  try {
    localStorage.setItem(`ccs.gitReview.${root.toLowerCase()}`, JSON.stringify(st));
  } catch {
    /* ignore */
  }
}

function reviewFileKey(prefix: string, path: string): string {
  return `${prefix}:${path}`;
}

/* ------------------------------------------------------------------ */
/* Graph layout                                                        */
/* ------------------------------------------------------------------ */

function computeGraph(commits: GitCommit[]): { rows: GraphRowInfo[]; maxCols: number } {
  const lanes: Array<string | null> = [];
  const rows: GraphRowInfo[] = [];
  let maxCols = 1;
  const alloc = (): number => {
    const free = lanes.indexOf(null);
    if (free >= 0) return free;
    lanes.push(null);
    return lanes.length - 1;
  };
  for (const c of commits) {
    const hash = c.hash;
    const incoming: number[] = [];
    for (let i = 0; i < lanes.length; i++) if (lanes[i] === hash) incoming.push(i);
    let col: number;
    if (incoming.length) {
      col = incoming[0];
    } else {
      col = alloc();
      lanes[col] = hash;
      incoming.push(col);
    }
    const through: number[] = [];
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i] !== null && lanes[i] !== hash) through.push(i);
    }
    for (const i of incoming) lanes[i] = null;
    const inEdges = incoming.map((from) => ({ from, to: col }));
    const outEdges: Array<{ from: number; to: number }> = [];
    const parents = c.parents || [];
    for (let pi = 0; pi < parents.length; pi++) {
      const p = parents[pi];
      let existing = lanes.findIndex((t) => t === p);
      let to: number;
      if (pi === 0 && lanes[col] === null && existing === -1) {
        lanes[col] = p;
        to = col;
      } else if (existing !== -1) {
        to = existing;
      } else {
        to = alloc();
        lanes[to] = p;
      }
      outEdges.push({ from: col, to });
    }
    maxCols = Math.max(maxCols, lanes.length, col + 1);
    rows.push({ col, through, inEdges, outEdges });
  }
  return { rows, maxCols: Math.max(1, Math.min(maxCols, 22)) };
}

function graphWidth(): number {
  return graphMaxCols * COL_W + 12;
}

function laneX(col: number): number {
  return 8 + Math.min(col, graphMaxCols - 1) * COL_W;
}

function laneColor(col: number): string {
  return PALETTE[col % PALETTE.length];
}

function graphSvg(row: GraphRowInfo, isMerge: boolean, isHead: boolean): string {
  const w = graphWidth();
  const mid = ROW_H / 2;
  const parts: string[] = [];
  for (const t of row.through) {
    const x = laneX(t);
    parts.push(`<line x1="${x}" y1="0" x2="${x}" y2="${ROW_H}" stroke="${laneColor(t)}" stroke-width="1.6"/>`);
  }
  for (const e of row.inEdges) {
    const x1 = laneX(e.from);
    const x2 = laneX(e.to);
    const c = laneColor(e.from);
    if (x1 === x2) parts.push(`<line x1="${x1}" y1="0" x2="${x2}" y2="${mid}" stroke="${c}" stroke-width="1.6"/>`);
    else parts.push(`<path d="M ${x1} 0 C ${x1} ${mid - 5}, ${x2} ${mid - 9}, ${x2} ${mid}" fill="none" stroke="${c}" stroke-width="1.6"/>`);
  }
  const cx = laneX(row.col);
  for (const e of row.outEdges) {
    const x1 = cx;
    const x2 = laneX(e.to);
    const c = laneColor(e.to === e.from ? e.from : e.to);
    if (x1 === x2) parts.push(`<line x1="${x1}" y1="${mid}" x2="${x2}" y2="${ROW_H}" stroke="${c}" stroke-width="1.6"/>`);
    else parts.push(`<path d="M ${x1} ${mid} C ${x1} ${mid + 9}, ${x2} ${mid + 5}, ${x2} ${ROW_H}" fill="none" stroke="${c}" stroke-width="1.6"/>`);
  }
  const cc = laneColor(row.col);
  if (isMerge) parts.push(`<circle cx="${cx}" cy="${mid}" r="6" fill="none" stroke="${cc}" stroke-width="1.2" opacity="0.65"/>`);
  parts.push(`<circle cx="${cx}" cy="${mid}" r="4" fill="${cc}" stroke="${isHead ? "var(--text)" : "var(--bg-app)"}" stroke-width="${isHead ? 1.8 : 1.6}"/>`);
  return `<svg class="gg-graph-svg" width="${w}" height="${ROW_H}" viewBox="0 0 ${w} ${ROW_H}" aria-hidden="true">${parts.join("")}</svg>`;
}

function workingGraphSvg(): string {
  const w = graphWidth();
  const x = laneX(0);
  const mid = ROW_H / 2;
  return `<svg class="gg-graph-svg" width="${w}" height="${ROW_H}" viewBox="0 0 ${w} ${ROW_H}" aria-hidden="true"><line x1="${x}" y1="${mid}" x2="${x}" y2="${ROW_H}" stroke="${laneColor(0)}" stroke-width="1.6"/><circle cx="${x}" cy="${mid}" r="4.5" fill="var(--bg-app)" stroke="var(--text-2)" stroke-width="1.6" stroke-dasharray="2.4 2"/></svg>`;
}

function buildRows(): void {
  refsByHash = new Map();
  rowMetas = [];
  if (!data) {
    graphRows = [];
    graphMaxCols = 1;
    return;
  }
  const addChip = (hash: string, chip: RefChip) => {
    const arr = refsByHash.get(hash) || [];
    arr.push(chip);
    refsByHash.set(hash, arr);
  };
  const heads = [...data.localBranches].sort((a, b) => Number(!!b.current) - Number(!!a.current));
  for (const b of heads) {
    addChip(b.target, {
      kind: "head",
      label: b.name,
      title: `本地分支 ${b.name}${b.upstream ? ` → ${b.upstream}` : ""}${b.track ? ` [${b.track}]` : ""}`,
      current: b.current,
      ref: b,
    });
  }
  for (const b of data.remoteBranches) addChip(b.target, { kind: "remote", label: b.name, title: `远程分支 ${b.name}`, ref: b });
  for (const t of data.tags) addChip(t.target, { kind: "tag", label: t.name, title: `标签 ${t.name}`, ref: t });
  for (const s of data.stashes) addChip(s.hash, { kind: "stash", label: s.ref, title: `${s.ref}: ${s.message}`, stash: s });
  if (data.head.detached && data.head.hash) addChip(data.head.hash, { kind: "detached", label: "HEAD", title: "分离头指针 HEAD" });

  const computed = computeGraph(data.commits);
  graphRows = computed.rows;
  graphMaxCols = computed.maxCols;

  if (data.dirty) {
    rowMetas.push({
      key: "WORKING",
      index: 0,
      isWorking: true,
      commit: null,
      refs: [{ kind: "detached", label: "Uncommitted Changes", title: `${data.workingCount} 个未提交变更` }],
      graph: { col: 0, through: [], inEdges: [], outEdges: [] },
    });
  }
  for (let i = 0; i < data.commits.length; i++) {
    const c = data.commits[i];
    const refs = (refsByHash.get(c.hash) || []).slice().sort((a, b) => refOrder(a) - refOrder(b));
    rowMetas.push({
      key: c.hash,
      index: rowMetas.length,
      isWorking: false,
      commit: c,
      refs,
      graph: graphRows[i],
    });
  }
  updateExpandedIndex();
}

function updateExpandedIndex(): void {
  expandedRowIndex = selectedHash ? rowMetas.findIndex((m) => m.key === selectedHash) : -1;
}

function rowTop(index: number): number {
  return index * ROW_H + (expandedRowIndex >= 0 && index > expandedRowIndex ? DETAILS_H : 0);
}

function totalListHeight(): number {
  return rowMetas.length * ROW_H + (expandedRowIndex >= 0 ? DETAILS_H : 0) + 48;
}

function refOrder(r: RefChip): number {
  if (r.kind === "detached") return 0;
  if (r.kind === "head") return r.current ? 1 : 2;
  if (r.kind === "remote") return 3;
  if (r.kind === "tag") return 4;
  return 5;
}

/* ------------------------------------------------------------------ */
/* Init + lifecycle                                                    */
/* ------------------------------------------------------------------ */

export function initGitGraph(): void {
  if (inited) return;
  inited = true;
  viewEl = document.getElementById("git-view")!;
  on("active", () => {
    if (!isGitGraphActive()) return;
    // updateViews unhides the tab later in this event. Recheck the virtual range
    // before paint in case the window changed size while the graph was hidden.
    queueMicrotask(() => {
      if (isGitGraphActive() && data) renderCommitWindow();
    });
    void ensureLoaded();
  });
  window.addEventListener("keydown", onGlobalKeyDown);
  if (state.active?.kind === "git") void ensureLoaded();
}

export function openGitGraph(projectPath?: string): void {
  pendingPreferPath = projectPath || contextProjectPath();
  // openGitTab emits "active" even when the singleton tab already exists.
  openGitTab();
}

function contextProjectPath(): string | null {
  const s = activeSessionTab();
  const p = projectById(s?.projectId) || projectById(state.activeProjectId);
  return p?.path ?? null;
}

function savedRepoRoot(): string | null {
  try {
    return localStorage.getItem("ccs.gitRepoRoot");
  } catch {
    return null;
  }
}

function saveRepoRoot(root: string): void {
  try {
    localStorage.setItem("ccs.gitRepoRoot", root);
  } catch {
    /* ignore */
  }
}

/** Reuse the repository list across tab switches. A rescan or a change to the
 * project list invalidates it, without clearing the currently displayed graph. */
async function ensureLoaded(rescan = false): Promise<void> {
  const paths = state.projects.map(p => p.path);
  const key = JSON.stringify(paths);
  const prefer = pendingPreferPath || contextProjectPath();
  pendingPreferPath = null;
  if (!rescan && scannedProjects === key && (loading || loadingMore)) return;
  if (rescan || !selectedRepo || scannedProjects !== key) {
    const token = ++repoToken;
    scannedProjects = key;
    loading = true;
    loadingMore = false;
    if (!viewEl.firstChild) render();
    try {
      const found = await api.gitListRepos(paths);
      if (token !== repoToken) return;
      repos = found.map(r => ({
        ...r, projectId: state.projects.find(p => samePath(p.path, r.projectPath))?.id,
      }));
    } catch (err) {
      if (token !== repoToken) return;
      scannedProjects = "";
      loading = false;
      toast(`读取 Git 仓库失败：${err instanceof Error ? err.message : String(err)}`, "error");
      if (!data) render();
      return;
    }
    loading = false;
    const saved = savedRepoRoot();
    const chosen = repos.find(r => r.root === selectedRepo)
      || repos.find(r => prefer && samePath(r.root, prefer))
      || repos.find(r => prefer && samePath(r.projectPath, prefer))
      || repos.find(r => r.root === saved) || repos[0];
    selectedRepo = chosen?.root ?? null;
    if (!selectedRepo) {
      resetRepoView();
      render();
      return;
    }
    saveRepoRoot(selectedRepo);
  }
  await refreshData({ background: !rescan });
}

function resetRepoView(): void {
  ++detailsToken;
  data = null;
  selectedHash = compareBase = null;
  details = null;
  compareFiles = workingFiles = null;
  detailsLoading = false;
  detailsError = null;
  findQuery = "";
  findMatches.clear();
  findPos = -1;
  pageSize = PAGE_SIZE;
  loadingMore = false;
  commitListEl = commitInnerEl = inlineDetailsEl = null;
  buildRows();
}

// Commits are immutable. Compare the ordered hashes without serializing the
// entire history (including author names and subjects) on each activation.
function sameGraph(a: GitGraphData, b: GitGraphData): boolean {
  const { commits: left, ...prev } = a;
  const { commits: right, ...next } = b;
  return left.length === right.length && left.every((c, i) => c.hash === right[i].hash)
    && JSON.stringify(prev) === JSON.stringify(next);
}

async function refreshData(opts: { resetScroll?: boolean; background?: boolean } = {}): Promise<void> {
  const root = selectedRepo;
  if (!root) return;
  const token = ++repoToken;
  loading = true;
  loadingMore = false;
  error = null;
  if (!data || data.root !== root) {
    resetRepoView();
    applyRepoSettings(root);
    render();
  }
  try {
    const branches = branchesFilter.slice();
    const options = graphLoadOpts();
    const res = await api.gitGraphLoad(root, 0, pageSize, branches, options);
    if (token !== repoToken) return;
    // The backend caps a single page at 500. Keep the user's loaded range.
    while (res.hasMore && res.commits.length < pageSize) {
      const page = await api.gitGraphLoad(root, res.commits.length, pageSize - res.commits.length, branches, options);
      if (token !== repoToken) return;
      res.commits.push(...page.commits);
      res.hasMore = page.hasMore && page.commits.length > 0;
    }
    const files = res.dirty ? (await api.gitWorkingDetails(root)).files : [];
    if (token !== repoToken) return;
    // Publish one consistent snapshot only after both reads have succeeded.
    const initial = !data;
    const graphChanged = !data || opts.resetScroll || !sameGraph(data, res);
    const filesChanged = JSON.stringify(workingFiles) !== JSON.stringify(files);
    data = res;
    workingFiles = files;
    loading = false;
    const oldSelection = selectedHash;
    const oldBase = compareBase;
    normalizeSelectionAfterLoad();
    if (graphChanged) {
      buildRows();
      recomputeFind();
      if (findPos >= 0) findPos = [...findMatches].indexOf(selectedHash ?? "");
    }
    if (initial) {
      render({ resetScroll: true });
      return;
    }
    if (graphChanged) updateGraphView(!!opts.resetScroll);
    else updateLoadMoreEl();
    if (filesChanged) refreshScFileList();
    if (oldSelection !== selectedHash || oldBase !== compareBase || detailsError) {
      void loadDetails();
    } else if (effectiveCompare()?.target === "WORKING" && !detailsLoading) {
      void loadDetails(true);
    } else if (selectedHash && (graphChanged || (filesChanged && selectedHash === "WORKING"))) {
      refreshDetailsView();
    }
  } catch (err) {
    if (token !== repoToken) return;
    loading = false;
    const message = err instanceof Error ? err.message : String(err);
    if (data) {
      updateLoadMoreEl();
      if (opts.background) console.warn("Git Graph 后台刷新失败", message);
      else toast(`刷新 Git Graph 失败：${message}`, "error");
      return;
    }
    error = message;
    render();
  }
}

function normalizeSelectionAfterLoad(): void {
  if (!data) return;
  if (compareBase === "WORKING" && !data.dirty) compareBase = null;
  if (selectedHash === "WORKING" && !data.dirty) {
    selectedHash = null;
    compareBase = null;
    return;
  }
  if (selectedHash && selectedHash !== "WORKING" && !data.commits.some((c) => c.hash === selectedHash)) {
    selectedHash = null;
    compareBase = null;
  }
  if (compareBase && compareBase !== "WORKING" && !data.commits.some((c) => c.hash === compareBase)) compareBase = null;
}

async function loadMoreCommits(): Promise<void> {
  if (!data || !selectedRepo || loading || loadingMore || !data.hasMore) return;
  loadingMore = true;
  updateLoadMoreEl();
  const token = repoToken;
  try {
    const res = await api.gitGraphLoad(selectedRepo, data.commits.length, PAGE_SIZE, branchesFilter, graphLoadOpts());
    if (token !== repoToken) return;
    data.commits = [...data.commits, ...res.commits];
    data.hasMore = res.hasMore;
    pageSize = data.commits.length;
    loadingMore = false;
    buildRows();
    recomputeFind();
    updateGraphView(false);
  } catch (err) {
    if (token !== repoToken) return;
    loadingMore = false;
    toast(`加载更多提交失败：${err instanceof Error ? err.message : String(err)}`, "error");
    updateLoadMoreEl();
  }
}

function updateLoadMoreEl(): void {
  const btn = commitListEl?.querySelector<HTMLButtonElement>(".gg-load-more");
  if (!btn) return;
  if (!data?.hasMore) {
    btn.hidden = true;
    return;
  }
  btn.hidden = false;
  btn.disabled = loadingMore;
  btn.textContent = loadingMore ? "正在加载…" : "加载更多提交";
}

/* ------------------------------------------------------------------ */
/* Details loading                                                     */
/* ------------------------------------------------------------------ */

interface CompareMeta {
  base: string;
  target: string;
}

function effectiveCompare(): CompareMeta | null {
  if (!compareBase || !selectedHash || compareBase === selectedHash) return null;
  let base = compareBase;
  let target = selectedHash;
  if (base === "WORKING") {
    base = target;
    target = "WORKING";
  }
  return { base, target };
}

async function loadDetails(background = false): Promise<void> {
  const token = ++detailsToken;
  const cmp = effectiveCompare();
  // A working-tree comparison can change even when the file count is unchanged.
  if (background && cmp && data && compareFiles) {
    try {
      const res = await api.gitCompareFiles(data.root, cmp.base, cmp.target);
      if (token !== detailsToken || JSON.stringify(compareFiles) === JSON.stringify(res.files)) return;
      compareFiles = res.files;
      refreshDetailsView();
    } catch (err) {
      if (token === detailsToken) console.warn("刷新 Git 比较失败", err);
    }
    return;
  }
  details = null;
  compareFiles = null;
  detailsError = null;
  if (!selectedHash || !data) {
    detailsLoading = false;
    renderDetails();
    return;
  }
  // The working tree was read together with the graph.
  if (!cmp && selectedHash === "WORKING") {
    detailsLoading = false;
    renderDetails();
    return;
  }
  detailsLoading = true;
  renderDetails();
  try {
    if (cmp) {
      const res = await api.gitCompareFiles(data.root, cmp.base, cmp.target);
      if (token !== detailsToken) return;
      compareFiles = res.files;
    } else {
      const res = await api.gitCommitDetails(data.root, selectedHash);
      if (token !== detailsToken) return;
      details = res;
    }
  } catch (err) {
    if (token !== detailsToken) return;
    detailsError = err instanceof Error ? err.message : String(err);
  }
  if (token !== detailsToken) return;
  detailsLoading = false;
  renderDetails();
}

/* ------------------------------------------------------------------ */
/* Shell rendering                                                     */
/* ------------------------------------------------------------------ */

// Keep the scrolling container and editable inputs mounted. Rows capture their
// metadata in event handlers, so only reuse them within the same snapshot.
function updateGraphView(resetScroll: boolean): void {
  if (!commitListEl || !commitInnerEl) return;
  viewEl.querySelector(".gg-topbar")?.replaceWith(buildTopbar());
  const branch = currentBranch();
  const chip = viewEl.querySelector<HTMLButtonElement>(".gg-sc-branch");
  const message = viewEl.querySelector<HTMLTextAreaElement>(".gg-sc-msg");
  if (chip && message) setBranchLabels(chip, message, branch);
  const col = viewEl.querySelector<HTMLElement>(".gg-th-graph");
  if (col) col.style.width = `${graphWidth()}px`;
  if (resetScroll) commitListEl.scrollTop = 0;
  commitInnerEl.querySelectorAll(".gg-row").forEach(row => row.remove());
  renderCommitWindow(true);
  updateFindUI();
}

function render(opts: { resetScroll?: boolean } = {}): void {
  if (!inited) return;
  viewEl = viewEl || document.getElementById("git-view")!;
  if (isGitGraphActive()) closePopover();
  const prevScroll = opts.resetScroll ? 0 : commitListEl?.scrollTop ?? 0;

  if (!repos.length && !loading) {
    viewEl.replaceChildren(buildEmptyShell(
      "还没有可用的 Git 仓库",
      "Git Graph 会扫描左侧「项目」中的文件夹。请先添加一个 Git 仓库（包含 .git 目录的项目），然后点击右上角的刷新。",
      true,
    ));
    commitListEl = null;
    commitInnerEl = null;
    return;
  }

  const root = el("div", "gg");
  root.appendChild(buildTopbar());

  if (findOpen) root.appendChild(buildFindBar());

  if (loading && !data) {
    const loadingEl = el("div", "gg-state");
    loadingEl.innerHTML = `<div class="spinner"></div><div>正在读取 Git 仓库…</div>`;
    root.appendChild(loadingEl);
    viewEl.replaceChildren(root);
    return;
  }
  if (error) {
    const errEl = el("div", "gg-state");
    errEl.appendChild(el("div", "gg-state-title", "无法加载 Git Graph"));
    errEl.appendChild(el("div", "gg-state-sub", error));
    const retry = el("button", "btn btn-primary", "重试");
    retry.addEventListener("click", () => void ensureLoaded(true));
    errEl.appendChild(retry);
    root.appendChild(errEl);
    viewEl.replaceChildren(root);
    return;
  }
  if (!data) {
    root.appendChild(buildEmptyShell("请选择一个 Git 仓库", "从左上角的仓库下拉列表中选择要查看的仓库。", true));
    viewEl.replaceChildren(root);
    return;
  }

  const body = el("div", "gg-body");
  if (scPanelOpen) body.appendChild(buildSourceControl());
  const listWrap = el("div", "gg-list-wrap");

  const thead = el("div", "gg-thead");
  const thGraph = el("span", "gg-th gg-th-graph", "图谱");
  thGraph.style.width = `${graphWidth()}px`;
  thead.append(
    thGraph,
    el("span", "gg-th gg-th-desc", "描述"),
    el("span", "gg-th gg-th-date", "日期"),
    el("span", "gg-th gg-th-author", "作者"),
    el("span", "gg-th gg-th-commit", "提交"),
  );
  listWrap.appendChild(thead);

  const list = el("div", "gg-list scroll");
  const inner = el("div", "gg-list-inner");
  inner.style.height = `${totalListHeight()}px`;
  const more = el("button", "gg-load-more");
  more.type = "button";
  more.style.top = `${rowTop(rowMetas.length) + 8}px`;
  more.addEventListener("click", () => void loadMoreCommits());
  inlineDetailsEl = el("div", "gg-details-inline");
  inlineDetailsEl.hidden = true;
  inner.append(more, inlineDetailsEl);
  list.appendChild(inner);
  listWrap.appendChild(list);
  body.appendChild(listWrap);
  root.appendChild(body);
  viewEl.replaceChildren(root);

  commitListEl = list;
  commitInnerEl = inner;
  rangeStart = -1;
  rangeEnd = -1;
  list.addEventListener("scroll", onListScroll, { passive: true });
  // Restore scroll after the DOM is attached (clientHeight is available now).
  list.scrollTop = prevScroll;
  renderCommitWindow(true);
  updateLoadMoreEl();
  updateFindUI();
  renderDetails();
  if (findOpen && findFocus) {
    findFocus = false;
    requestAnimationFrame(() => findInputEl?.focus());
  }
}

function buildEmptyShell(title: string, sub: string, showRefresh: boolean): HTMLElement {
  const wrap = el("div", "gg");
  wrap.appendChild(buildTopbar());
  const stateEl = el("div", "gg-state");
  const ic = el("div", "gg-state-ico");
  ic.innerHTML = ico("branch");
  stateEl.appendChild(ic);
  stateEl.appendChild(el("div", "gg-state-title", title));
  stateEl.appendChild(el("div", "gg-state-sub", sub));
  if (showRefresh) {
    const btn = el("button", "btn btn-primary", "刷新仓库列表");
    btn.addEventListener("click", () => void ensureLoaded(true));
    stateEl.appendChild(btn);
  }
  wrap.appendChild(stateEl);
  return wrap;
}

function currentBranch(): string {
  return data?.head.branch || "";
}

async function doSync(): Promise<void> {
  const branch = currentBranch();
  if (!branch) {
    toast("当前处于分离 HEAD 状态，无法同步", "info", 2200);
    return;
  }
  const cur = data?.localBranches.find((b) => b.name === branch);
  if (!cur?.upstream) {
    const remotes = data?.remotes || [];
    if (!remotes.length) {
      toast("当前仓库还没有配置远程仓库，请先在仓库设置中添加远程", "info", 2600);
      return;
    }
    const remote = remotes.find((r) => r.name === "origin")?.name || remotes[0].name;
    const ok = await confirmDialog({
      title: "发布分支",
      message: `当前分支“${branch}”尚未设置上游分支。是否将其发布到 ${remote}？`,
      confirmText: "发布分支",
    });
    if (!ok) return;
    await runWithLoading("sync", () => runAction("push", { setUpstream: true, remote, branch }, `已发布分支 ${branch} 到 ${remote}`));
    return;
  }
  await runAction("sync", {}, `已同步 ${branch}`);
}

async function doPullCurrent(): Promise<void> {
  const branch = currentBranch();
  if (!branch) {
    toast("当前处于分离 HEAD 状态，无法拉取", "info", 2200);
    return;
  }
  await runAction("pull_current", {}, `已拉取 ${branch}`);
}

function doPushCurrent(): void {
  const branch = currentBranch();
  if (!branch) {
    toast("当前处于分离 HEAD 状态，无法推送", "info", 2200);
    return;
  }
  void pushDialog(branch);
}

function isStagedFile(f: GitFileChange): boolean {
  const raw = f.rawStatus || "";
  return raw.length >= 2 && raw[0] !== " " && raw[0] !== "?";
}

function isUnstagedFile(f: GitFileChange): boolean {
  const raw = f.rawStatus || "";
  if (raw === "??") return true;
  return raw.length >= 2 && raw[1] !== " " && raw[1] !== "?";
}

function compareFileStatus(f: GitFileChange): string {
  return (f.status || "M").toLowerCase();
}

async function stageFile(f: GitFileChange, stage: boolean, btn?: HTMLButtonElement | null): Promise<void> {
  await withBtnLoading(btn, async () => {
    if (stage) await runAction("stage", { path: f.path }, `已暂存 ${f.path}`);
    else await runAction("unstage", { path: f.path }, `已取消暂存 ${f.path}`);
  });
}

async function discardFileChange(f: GitFileChange, btn?: HTMLButtonElement | null): Promise<void> {
  const untracked = (f.rawStatus || "") === "??";
  const ok = await confirmDialog({
    title: untracked ? "删除未跟踪文件" : "放弃更改",
    message: untracked
      ? `确定要删除未跟踪的文件“${f.path}”吗？此操作无法撤销。`
      : `确定要放弃“${f.path}”中未暂存的更改吗？此操作无法撤销。`,
    confirmText: untracked ? "删除" : "放弃更改",
    danger: true,
  });
  if (!ok) return;
  await withBtnLoading(btn, () => runAction("discard_changes", { path: f.path, untracked }, `已放弃 ${f.path} 的更改`));
}

async function doCommit(opts: { amend?: boolean; push?: boolean; stageAll?: boolean } = {}): Promise<void> {
  if (!selectedRepo || commitBusy) return;
  if (!scDraft.trim()) {
    toast("请填写提交说明", "info", 1800);
    return;
  }
  let stagedCount = (workingFiles || []).filter(isStagedFile).length;
  if (stagedCount === 0) {
    if ((data?.workingCount || 0) > 0) {
      if (!opts.stageAll) {
        const ok = await confirmDialog({
          title: "提交更改",
          message: "当前没有已暂存的更改。是否暂存所有更改并提交？",
          confirmText: "暂存全部并提交",
        });
        if (!ok) return;
      }
      const staged = await runAction("stage", {}, undefined, { refresh: false });
      if (!staged) return;
    } else if (!opts.amend) {
      toast("没有可提交的更改", "info", 1800);
      return;
    }
  }
  commitBusy = true;
  setOpLoading("commit", true);
  viewEl?.querySelectorAll<HTMLButtonElement>("[data-gg-commit-caret]").forEach((b) => (b.disabled = true));
  try {
    const res = await api.gitAction(selectedRepo, "commit", { message: scDraft, amend: !!opts.amend });
    const out = (res.output || "").trim();
    toast(out ? `提交成功\n${truncate(out, 220)}` : "提交成功", "success", 3000);
    scDraft = "";
    saveDraft();
    if (opts.push) {
      setOpLoading("push", true);
      try {
        await api.gitAction(selectedRepo, "push_current", {});
        toast("已推送到远程", "success", 2200);
      } catch (err) {
        toast(`推送失败：${err instanceof Error ? err.message : String(err)}`, "error", 6000);
      } finally {
        setOpLoading("push", false);
      }
    }
    await refreshData();
  } catch (err) {
    toast(`提交失败：\n${truncate(err instanceof Error ? err.message : String(err), 600)}`, "error", 6500);
  } finally {
    commitBusy = false;
    setOpLoading("commit", false);
    const message = viewEl.querySelector<HTMLTextAreaElement>(".gg-sc-msg");
    if (message && message.value !== scDraft) message.value = scDraft;
    const submit = viewEl.querySelector<HTMLButtonElement>(".gg-sc-commit-btn");
    if (submit) submit.disabled = !scDraft.trim();
    const caret = viewEl.querySelector<HTMLButtonElement>("[data-gg-commit-caret]");
    if (caret) caret.disabled = false;
  }
}

function buildScFileRow(f: GitFileChange, staged: boolean): HTMLElement {
  const row = el("div", "gg-sc-file");
  const badge = el("span", `gg-sf-badge sf-${compareFileStatus(f)}`, f.status || "M");
  badge.title = f.rawStatus || f.status;
  const slash = f.path.lastIndexOf("/");
  const name = slash >= 0 ? f.path.slice(slash + 1) : f.path;
  const dir = slash >= 0 ? f.path.slice(0, slash) : "";
  const nameEl = el("span", "gg-sf-name", name);
  nameEl.title = f.oldPath ? `${f.oldPath} → ${f.path}` : f.path;
  const dirEl = el("span", "gg-sf-dir", dir);
  dirEl.title = dir;
  const acts = el("span", "gg-sf-acts");
  if (staged) {
    const un = iconBtn("minus", "取消暂存", "gg-file-btn");
    un.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void stageFile(f, false, un);
    });
    acts.appendChild(un);
  } else {
    const add = iconBtn("plus", "暂存更改", "gg-file-btn");
    add.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void stageFile(f, true, add);
    });
    const disc = iconBtn("undo", "放弃更改", "gg-file-btn danger");
    disc.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void discardFileChange(f, disc);
    });
    acts.append(add, disc);
  }
  row.append(badge, nameEl, dirEl, acts);
  row.title = `${f.path}\n${f.oldPath ? `原路径：${f.oldPath}\n` : ""}${f.rawStatus || ""} · 点击查看差异`;
  row.addEventListener("click", () => {
    const review = loadReview();
    const key = reviewFileKey("WORKING", f.path);
    openFileDiff(f, { base: "", target: "WORKING", prefix: "WORKING" }, !!review.reviewed[key], key);
  });
  return row;
}

function setBranchLabels(chip: HTMLButtonElement, message: HTMLTextAreaElement, branch: string): void {
  chip.title = branch ? `当前分支 ${branch} · 点击切换分支` : "分离 HEAD · 点击切换分支";
  chip.querySelector("span")!.textContent = branch || "HEAD";
  message.placeholder = `消息（Ctrl+Enter 在“${branch || "HEAD"}”提交）`;
}

function buildSourceControl(): HTMLElement {
  const panel = el("aside", "gg-sc");
  const head = el("div", "gg-sc-head");
  const title = el("span", "gg-sc-title", "源代码管理");
  const branchChip = el("button", "gg-sc-branch");
  branchChip.type = "button";
  branchChip.innerHTML = `${ico("branch")}<span></span>${ico("chevronDown", "gg-branch-caret")}`;
  branchChip.dataset.ggOp = "checkout";
  branchChip.addEventListener("click", () => openBranchSwitchMenu(branchChip));
  const syncBtn = iconBtn("sync", "同步更改（拉取并推送）", "gg-tb-btn");
  syncBtn.dataset.ggOp = "sync";
  syncBtn.addEventListener("click", () => void doSync());
  const refreshBtn = iconBtn("refresh", "刷新 (Ctrl+R)", "gg-tb-btn");
  refreshBtn.dataset.ggOp = "refresh";
  refreshBtn.addEventListener("click", () => void runRefresh());
  head.append(title, branchChip, syncBtn, refreshBtn);
  panel.appendChild(head);

  const commitBox = el("div", "gg-sc-commit");
  const ta = el("textarea", "gg-sc-msg");
  ta.rows = 3;
  setBranchLabels(branchChip, ta, currentBranch());
  ta.value = scDraft;
  ta.spellcheck = false;
  ta.addEventListener("input", () => {
    scDraft = ta.value;
    saveDraft();
    updateCommitButtons();
  });
  ta.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
      ev.preventDefault();
      void doCommit({});
    }
  });
  commitBox.appendChild(ta);
  const commitRow = el("div", "gg-sc-commit-row");
  const mainBtn = el("button", "gg-sc-commit-btn");
  mainBtn.type = "button";
  mainBtn.dataset.ggOp = "commit";
  mainBtn.innerHTML = `${ico("check")}<span>提交</span>`;
  mainBtn.addEventListener("click", () => void doCommit({}));
  const caretBtn = el("button", "gg-sc-commit-caret");
  caretBtn.type = "button";
  caretBtn.dataset.ggCommitCaret = "1";
  caretBtn.title = "更多提交操作";
  caretBtn.innerHTML = ico("chevronDown");
  caretBtn.addEventListener("click", () => {
    const r = mainBtn.getBoundingClientRect();
    menuAt(r.left, r.bottom + 4, [
      { label: "提交", icon: "check", onClick: () => void doCommit({}) },
      { label: "提交并推送", icon: "upload", onClick: () => void doCommit({ push: true }) },
      { label: "暂存全部并提交", icon: "plus", onClick: () => void doCommit({ stageAll: true }) },
      { label: "提交（修正上次提交 Amend）", icon: "edit", onClick: () => void doCommit({ amend: true }) },
      { label: "", sep: true },
      { label: "Stash 未提交更改…", icon: "archive", onClick: () => void openStashDialog() },
      { label: "重置未提交更改…", icon: "clock", danger: true, onClick: () => void openResetUncommittedDialog() },
      { label: "清理未跟踪文件…", icon: "trash", danger: true, onClick: () => void cleanUntracked() },
      { label: "", sep: true },
      { label: "同步更改（拉取并推送）", icon: "sync", onClick: () => void doSync() },
      { label: "拉取 Pull", icon: "download", onClick: () => void doPullCurrent() },
      { label: "推送 Push…", icon: "upload", onClick: () => doPushCurrent() },
    ]);
  });
  commitRow.append(mainBtn, caretBtn);
  commitBox.appendChild(commitRow);
  panel.appendChild(commitBox);

  const updateCommitButtons = () => {
    const empty = !scDraft.trim() || commitBusy;
    mainBtn.disabled = empty;
    caretBtn.disabled = commitBusy;
  };
  updateCommitButtons();

  const list = el("div", "gg-sc-files scroll");
  fillScFilesInto(list);
  panel.appendChild(list);
  return panel;
}

function refreshScFileList(): void {
  const list = viewEl?.querySelector<HTMLElement>(".gg-sc-files");
  if (!list) return;
  const scroll = list.scrollTop;
  fillScFilesInto(list);
  list.scrollTop = scroll;
}

function fillScFilesInto(list: HTMLElement): void {
  list.replaceChildren();
  const files = workingFiles;
  const addSection = (label: string, arr: GitFileChange[], staged: boolean) => {
    const sec = el("div", "gg-sc-section");
    const sh = el("div", "gg-sc-sec-head");
    const caret = el("span", "gg-sc-sec-caret");
    caret.innerHTML = ico("chevronDown");
    sh.append(caret, el("span", "gg-sc-sec-title", label));
    const cnt = el("span", "gg-sc-sec-count", String(arr.length));
    sh.appendChild(cnt);
    const allBtn = iconBtn(staged ? "minus" : "plus", staged ? "全部取消暂存" : "全部暂存", "gg-file-btn");
    allBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void withBtnLoading(allBtn, () => runAction(staged ? "unstage" : "stage", {}, staged ? "已取消暂存全部更改" : "已暂存全部更改"));
    });
    sh.appendChild(allBtn);
    sec.appendChild(sh);
    const wrap = el("div", "gg-sc-sec-body");
    for (const f of arr) wrap.appendChild(buildScFileRow(f, staged));
    sec.appendChild(wrap);
    let open = true;
    sh.addEventListener("click", () => {
      open = !open;
      wrap.hidden = !open;
      sec.classList.toggle("collapsed", !open);
    });
    list.appendChild(sec);
  };

  if (!files) {
    const loading = el("div", "gg-sc-empty");
    loading.innerHTML = `<div class="spinner"></div><span>正在读取更改…</span>`;
    list.appendChild(loading);
    return;
  }
  const stagedFiles = files.filter(isStagedFile);
  const unstagedFiles = files.filter(isUnstagedFile);
  if (!files.length) list.appendChild(el("div", "gg-sc-empty", "工作区干净，没有未提交的更改"));
  if (stagedFiles.length) addSection("暂存的更改", stagedFiles, true);
  if (unstagedFiles.length) addSection("更改", unstagedFiles, false);
}


async function checkoutBranch(name: string): Promise<void> {
  await runAction("checkout_branch", { name }, `已切换到分支 ${name}`);
}

async function checkoutRemoteBranch(remoteBranch: string): Promise<void> {
  const slash = remoteBranch.indexOf("/");
  const localName = slash >= 0 ? remoteBranch.slice(slash + 1) : remoteBranch;
  if (data?.localBranches.some((b) => b.name === localName)) {
    await checkoutBranch(localName);
    return;
  }
  await runAction("checkout_remote", { name: remoteBranch }, `已检出并切换到分支 ${localName}`);
}

function openBranchSwitchMenu(anchor: HTMLElement): void {
  if (isPopoverOpen(anchor)) {
    closePopover();
    return;
  }
  if (!data) return;
  const menu = el("div", "menu gg-branch-switch-menu");
  menu.appendChild(el("div", "menu-section", "切换分支"));
  const locals = [...data.localBranches].sort((a, b) => Number(!!b.current) - Number(!!a.current) || a.name.localeCompare(b.name));
  if (!locals.length) menu.appendChild(el("div", "menu-section", "还没有本地分支"));
  for (const b of locals) {
    const item = menuButton(b.name, {
      icon: "branch",
      check: !!b.current,
      hint: b.current ? "当前" : undefined,
      onClick: () => {
        closePopover();
        if (b.current) return;
        void checkoutBranch(b.name);
      },
    });
    item.title = b.upstream ? `${b.name} → ${b.upstream}${b.track ? ` [${b.track}]` : ""}` : b.name;
    menu.appendChild(item);
  }
  if (data.remoteBranches.length) {
    menu.appendChild(el("div", "menu-section", "远程分支（检出并跟踪）"));
    const remotes = [...data.remoteBranches].sort((a, b) => a.name.localeCompare(b.name));
    for (const b of remotes) {
      const item = menuButton(b.name, {
        icon: "globe",
        onClick: () => {
          closePopover();
          void checkoutRemoteBranch(b.name);
        },
      });
      item.title = `检出远程分支 ${b.name} 并创建对应的本地跟踪分支`;
      menu.appendChild(item);
    }
  }
  menu.appendChild(el("div", "menu-sep"));
  menu.appendChild(
    menuButton("创建并切换新分支…", {
      icon: "plus",
      onClick: () => {
        closePopover();
        if (data?.head.hash) void createBranchDialog(data.head.hash);
        else toast("当前仓库还没有提交，无法创建分支", "info", 2000);
      },
    }),
  );
  openPopover(anchor, menu, { align: "end", placement: "bottom", width: 290 });
}

function buildTopbar(): HTMLElement {
  const wrap = el("div", "gg-topbar");
  const row1 = el("div", "gg-topbar-row1");

  const repoLabel = el("span", "gg-tb-label", "仓库:");
  const repoBtn = el("button", "gg-repo-btn");
  repoBtn.type = "button";
  repoBtn.title = selectedRepo || "切换 Git 仓库";
  const repoName = repoDisplayName() || "选择仓库";
  repoBtn.innerHTML = `<span class="gg-repo-name"></span>${ico("chevronDown", "gg-repo-caret")}`;
  (repoBtn.querySelector(".gg-repo-name") as HTMLElement).textContent = repoName;
  repoBtn.addEventListener("click", () => openRepoMenu(repoBtn));

  const branchLabel = el("span", "gg-tb-label", "分支:");
  const branchBtn = el("button", "gg-branch-btn");
  branchBtn.type = "button";
  branchBtn.title = "筛选要显示的分支";
  const branchText =
    branchesFilter.length === 0
      ? "显示全部分支"
      : branchesFilter.length === 1
        ? branchesFilter[0].replace(/^refs\/(heads|remotes)\//, "")
        : `已选 ${branchesFilter.length} 个分支`;
  branchBtn.innerHTML = `<span></span>${ico("chevronDown", "gg-repo-caret")}`;
  (branchBtn.querySelector("span") as HTMLElement).textContent = branchText;
  branchBtn.addEventListener("click", () => openBranchFilterMenu(branchBtn));

  row1.append(repoLabel, repoBtn, branchLabel, branchBtn, el("div", "grow"));

  const findBtn = iconBtn("search", "查找提交 (Ctrl+F)", "gg-tb-btn" + (findOpen ? " on" : ""));
  findBtn.addEventListener("click", () => toggleFind());
  row1.appendChild(findBtn);

  const settings = iconBtn("gear", "仓库设置（Repository Settings）", "gg-tb-btn");
  settings.addEventListener("click", () => openRepositorySettings());
  row1.appendChild(settings);

  const fetchBtn = iconBtn("cloud", "从远程获取（Fetch）", "gg-tb-btn");
  fetchBtn.dataset.ggOp = "fetch";
  fetchBtn.addEventListener("click", () => openFetchDialog());
  row1.appendChild(fetchBtn);

  const pullBtn = iconBtn("download", "拉取（Pull）", "gg-tb-btn");
  pullBtn.dataset.ggOp = "pull";
  const behind = data?.behind ?? 0;
  if (behind > 0) {
    pullBtn.classList.add("has-badge");
    pullBtn.title = `拉取（Pull）· 远程有 ${behind} 个尚未同步到本地的提交`;
    const badge = el("span", "gg-tb-badge", behind > 99 ? "99+" : String(behind));
    badge.setAttribute("aria-label", `${behind} 个未同步提交`);
    pullBtn.appendChild(badge);
  }
  pullBtn.addEventListener("click", () => void doPullCurrent());
  row1.appendChild(pullBtn);

  const pushBtn = iconBtn("upload", "推送（Push）", "gg-tb-btn");
  pushBtn.dataset.ggOp = "push";
  pushBtn.addEventListener("click", doPushCurrent);
  row1.appendChild(pushBtn);

  const syncBtn = iconBtn("sync", "同步更改（Sync：拉取并推送）", "gg-tb-btn");
  syncBtn.dataset.ggOp = "sync";
  syncBtn.addEventListener("click", () => void doSync());
  row1.appendChild(syncBtn);

  const refresh = iconBtn("refresh", "刷新 (Ctrl+R)", "gg-tb-btn");
  refresh.dataset.ggOp = "refresh";
  refresh.addEventListener("click", () => void runRefresh());
  row1.appendChild(refresh);
  wrap.appendChild(row1);

  const row2 = el("div", "gg-topbar-row2");
  const remoteLbl = el("label", "gg-tb-check");
  const remoteCb = document.createElement("input");
  remoteCb.type = "checkbox";
  remoteCb.checked = showRemoteBranches;
  remoteCb.addEventListener("change", () => {
    showRemoteBranches = remoteCb.checked;
    updateSettings({ showRemoteBranches: remoteCb.checked });
  });
  remoteLbl.append(remoteCb, el("span", "", "显示远程分支"));
  row2.appendChild(remoteLbl);
  const curRef = data?.localBranches.find((b) => b.current);
  if (curRef?.track) {
    row2.appendChild(el("span", "gg-tb-track", curRef.track));
  }
  wrap.appendChild(row2);
  return wrap;
}

function buildFindBar(): HTMLElement {
  const row = el("div", "gg-find-row");
  row.innerHTML = ico("search", "gg-find-ico");
  const input = el("input", "gg-find-input") as HTMLInputElement;
  input.type = "text";
  input.placeholder = "查找提交：消息 / 作者 / 哈希 / 分支 / 标签…（Enter 下一个，Esc 关闭）";
  input.value = findQuery;
  input.spellcheck = false;
  findInputEl = input;
  input.addEventListener("input", () => {
    findQuery = input.value;
    findPos = -1;
    recomputeFind();
    updateFindUI();
    refreshRowHighlights();
  });
  input.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Enter") {
      ev.preventDefault();
      jumpFind(ev.shiftKey ? -1 : 1);
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      toggleFind(false);
    }
  });
  const count = el("span", "gg-find-count");
  findCountEl = count;
  const prev = iconBtn("arrowUp", "上一个匹配 (Shift+Enter)", "gg-find-btn");
  prev.addEventListener("click", () => jumpFind(-1));
  const next = iconBtn("arrowDown", "下一个匹配 (Enter)", "gg-find-btn");
  next.addEventListener("click", () => jumpFind(1));
  const close = iconBtn("close", "关闭查找 (Esc)", "gg-find-btn");
  close.addEventListener("click", () => toggleFind(false));
  row.append(input, count, prev, next, close);
  return row;
}

function toggleFind(force?: boolean): void {
  findOpen = force !== undefined ? force : !findOpen;
  if (findOpen) findFocus = true;
  else {
    findQuery = "";
    findMatches.clear();
    findPos = -1;
  }
  render();
  if (findOpen) updateFindUI();
}

function recomputeFind(): void {
  findMatches.clear();
  const q = findQuery.trim().toLowerCase();
  if (!q) return;
  for (const m of rowMetas) {
    if (m.isWorking) {
      if ("uncommitted changes working 未提交".includes(q)) findMatches.add("WORKING");
      continue;
    }
    const c = m.commit!;
    const hay = `${c.hash}\n${c.subject}\n${c.author}\n${c.email}\n${m.refs.map((r) => r.label).join(" ")}\n${formatGitDate(c.commitTime)}`.toLowerCase();
    if (hay.includes(q)) findMatches.add(m.key);
  }
}

function updateFindUI(): void {
  if (!findCountEl) return;
  const q = findQuery.trim();
  if (!q) findCountEl.textContent = "";
  else if (!findMatches.size) findCountEl.textContent = "无匹配";
  else findCountEl.textContent = `${findPos >= 0 ? findPos + 1 : "?"} / ${findMatches.size}`;
}

function jumpFind(dir: number): void {
  if (!findMatches.size) return;
  const startIdx = selectedHash ? rowMetas.findIndex((m) => m.key === selectedHash) : -1;
  const total = rowMetas.length;
  for (let step = 1; step <= total; step++) {
    const idx = ((startIdx + dir * step) % total + total) % total;
    const key = rowMetas[idx].key;
    if (findMatches.has(key)) {
      findPos = [...findMatches].indexOf(key);
      selectRow(key, false);
      scrollRowIntoView(idx);
      updateFindUI();
      return;
    }
  }
}

function scrollRowIntoView(index: number): void {
  if (!commitListEl) return;
  const target = Math.max(0, rowTop(index) - commitListEl.clientHeight / 2 + ROW_H / 2);
  commitListEl.scrollTop = target;
  renderCommitWindow(true);
}

function openRepoMenu(anchor: HTMLElement): void {
  if (isPopoverOpen(anchor)) {
    closePopover();
    return;
  }
  const menu = el("div", "menu");
  menu.appendChild(el("div", "menu-section", repos.length ? `Git 仓库（${repos.length}）` : "Git 仓库"));
  if (!repos.length) menu.appendChild(el("div", "menu-section", "没有找到 Git 仓库"));
  for (const r of repos) {
    const selected = r.root === selectedRepo;
    const b = el("button", `menu-item${selected ? " selected" : ""}`);
    b.type = "button";
    b.title = r.root;
    const ic = el("span", "mi-icon");
    ic.innerHTML = ico("branch");
    const body = el("span", "mi-body");
    body.appendChild(el("span", "mi-label", r.name));
    body.appendChild(el("span", "mi-desc", r.root));
    const chk = el("span", "mi-check");
    chk.innerHTML = selected ? ico("check") : "";
    b.append(ic, body, chk);
    b.addEventListener("click", () => {
      closePopover();
      if (selected) return;
      selectedRepo = r.root;
      saveRepoRoot(r.root);
      void refreshData();
    });
    menu.appendChild(b);
  }
  menu.appendChild(el("div", "menu-sep"));
  const rescan = el("button", "menu-item");
  rescan.type = "button";
  rescan.innerHTML = `<span class="mi-icon">${ico("refresh")}</span><span class="mi-label">重新扫描项目中的仓库</span>`;
  rescan.addEventListener("click", () => {
    closePopover();
    void ensureLoaded(true);
  });
  menu.appendChild(rescan);
  openPopover(anchor, menu, { align: "start", placement: "bottom", width: 330 });
}

/* ------------------------------------------------------------------ */
/* Virtual commit list                                                 */
/* ------------------------------------------------------------------ */

function onListScroll(): void {
  if (listScrollRaf) return;
  listScrollRaf = requestAnimationFrame(() => {
    listScrollRaf = 0;
    renderCommitWindow();
    if (commitListEl && data?.hasMore && !loadingMore && data.commits.length < 600) {
      const dist = commitListEl.scrollHeight - commitListEl.scrollTop - commitListEl.clientHeight;
      if (dist < 260) void loadMoreCommits();
    }
  });
}

function relayoutList(): void {
  rangeStart = -1;
  rangeEnd = -1;
  renderCommitWindow(true);
}

function positionInlineDetails(): void {
  if (!inlineDetailsEl) return;
  if (expandedRowIndex < 0 || !selectedHash) {
    inlineDetailsEl.hidden = true;
    return;
  }
  inlineDetailsEl.hidden = false;
  inlineDetailsEl.style.top = `${(expandedRowIndex + 1) * ROW_H}px`;
  inlineDetailsEl.style.height = `${DETAILS_H}px`;
}

function renderCommitWindow(force = false): void {
  const list = commitListEl;
  const inner = commitInnerEl;
  if (!list || !inner) return;
  const total = rowMetas.length;
  const scrollTop = list.scrollTop;
  const ch = list.clientHeight || 600;
  const firstVisible = (y: number): number => {
    let lo = 0;
    let hi = total;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rowTop(mid) + ROW_H <= y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const lastVisible = (y: number): number => {
    let lo = 0;
    let hi = total;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rowTop(mid) < y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const start = Math.max(0, firstVisible(scrollTop) - OVERSCAN);
  const end = Math.min(total, lastVisible(scrollTop + ch) + OVERSCAN);
  if (!force && start === rangeStart && end === rangeEnd) return;
  rangeStart = start;
  rangeEnd = end;

  const existing = new Map<number, HTMLElement>();
  inner.querySelectorAll<HTMLElement>(".gg-row").forEach((node) => {
    const idx = Number(node.dataset.index);
    if (idx >= start && idx < end) existing.set(idx, node);
    else node.remove();
  });
  const frag = document.createDocumentFragment();
  for (let i = start; i < end; i++) {
    let row = existing.get(i);
    if (!row) row = buildRowEl(rowMetas[i]);
    row.style.top = `${rowTop(i)}px`;
    frag.appendChild(row);
  }
  inner.appendChild(frag);

  const more = inner.querySelector<HTMLElement>(".gg-load-more");
  if (more) more.style.top = `${rowTop(total) + 8}px`;
  inner.style.height = `${totalListHeight()}px`;
  positionInlineDetails();
  updateLoadMoreEl();
}

function buildRowEl(meta: RowMeta): HTMLElement {
  const row = el("div", `gg-row${meta.isWorking ? " working" : ""}`);
  row.dataset.index = String(meta.index);
  row.dataset.key = meta.key;
  row.style.top = `${rowTop(meta.index)}px`;

  const gcell = el("span", "gg-gcell");
  gcell.style.width = `${graphWidth()}px`;
  gcell.innerHTML = meta.isWorking ? workingGraphSvg() : graphSvg(meta.graph, (meta.commit?.parents.length || 0) > 1, data?.head.hash === meta.commit?.hash);
  row.appendChild(gcell);

  const desc = el("span", "gg-desc");
  let subjectText: string;
  if (meta.isWorking) {
    subjectText = `未提交的更改 (${data?.workingCount ?? 0})`;
    desc.appendChild(el("span", "gg-subject gg-working-subject", subjectText));
  } else {
    if (meta.refs.length) {
      const refs = el("span", "gg-refs");
      for (const chip of meta.refs) refs.appendChild(buildRefChipEl(chip, meta.key));
      desc.appendChild(refs);
    }
    subjectText = meta.commit?.subject || "(无提交信息)";
    const subject = el("span", "gg-subject", subjectText);
    subject.title = subjectText;
    desc.appendChild(subject);
  }
  row.appendChild(desc);

  const date = el("span", "gg-date", meta.isWorking ? "未提交" : formatGitDate(meta.commit?.commitTime || 0));
  if (!meta.isWorking && meta.commit) date.title = `${fullDate(meta.commit.commitTime)}（作者时间：${fullDate(meta.commit.authorTime)}）`;
  row.appendChild(date);

  const author = el("span", "gg-author", meta.isWorking ? "*" : meta.commit?.author || "");
  if (!meta.isWorking && meta.commit) author.title = `${meta.commit.author} <${meta.commit.email}>`;
  row.appendChild(author);

  const hashEl = el("span", "gg-hash", meta.isWorking ? "*" : meta.commit?.hash.slice(0, 7) || "");
  if (!meta.isWorking && meta.commit) hashEl.title = meta.commit.hash;
  row.appendChild(hashEl);

  row.addEventListener("click", (ev) => {
    if ((ev.target as HTMLElement).closest(".gg-ref")) return;
    selectRow(meta.key, ev.ctrlKey || ev.metaKey);
  });
  row.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    selectRow(meta.key, false);
    if (meta.isWorking) openWorkingMenu(ev.clientX, ev.clientY);
    else openCommitMenu(ev.clientX, ev.clientY, meta.commit!);
  });
  applyRowClasses(row, meta);
  return row;
}

function applyRowClasses(row: HTMLElement, meta: RowMeta): void {
  row.classList.toggle("selected", selectedHash === meta.key);
  row.classList.toggle("compare-base", compareBase === meta.key);
  const q = findQuery.trim();
  if (q) {
    const match = findMatches.has(meta.key);
    row.classList.toggle("find-match", match);
    row.classList.toggle("find-dim", !match);
  } else {
    row.classList.remove("find-match", "find-dim");
  }
  row.classList.toggle("head-row", !!meta.commit && data?.head.hash === meta.commit.hash);
}

function refreshRowHighlights(): void {
  if (!commitInnerEl) return;
  commitInnerEl.querySelectorAll<HTMLElement>(".gg-row").forEach((row) => {
    const idx = Number(row.dataset.index);
    const meta = rowMetas[idx];
    if (meta) applyRowClasses(row, meta);
  });
}

/* ------------------------------------------------------------------ */
/* Selection + details panel                                           */
/* ------------------------------------------------------------------ */

function selectRow(key: string, ctrl: boolean): void {
  if (ctrl && selectedHash && selectedHash !== key) {
    compareBase = selectedHash;
    selectedHash = key;
  } else if (compareBase && selectedHash === key && !ctrl) {
    compareBase = null;
  } else {
    compareBase = null;
    selectedHash = key;
  }
  updateExpandedIndex();
  refreshRowHighlights();
  void loadDetails();
}

function closeDetails(): void {
  ++detailsToken;
  detailsLoading = false;
  selectedHash = null;
  compareBase = null;
  details = null;
  compareFiles = null;
  detailsError = null;
  updateExpandedIndex();
  refreshRowHighlights();
  renderDetails();
}

function refreshDetailsView(): void {
  const offsets = Array.from(inlineDetailsEl?.querySelectorAll(".scroll") ?? [], node => node.scrollTop);
  renderDetails();
  inlineDetailsEl?.querySelectorAll(".scroll").forEach((node, i) => { node.scrollTop = offsets[i] ?? 0; });
}

function renderDetails(): void {
  const host = inlineDetailsEl;
  if (!host) return;
  updateExpandedIndex();
  if (!data || expandedRowIndex < 0 || !selectedHash) {
    host.hidden = true;
    host.replaceChildren();
    relayoutList();
    return;
  }
  host.hidden = false;
  host.replaceChildren();
  const wrap = el("div", "gg-di");
  const content = el("div", "gg-di-content");
  const actions = el("div", "gg-di-actions");
  const cmp = effectiveCompare();
  if (cmp) {
    const clearCmp = iconBtn("close", "退出比较", "gg-d-icon-btn");
    clearCmp.addEventListener("click", () => {
      compareBase = null;
      refreshRowHighlights();
      void loadDetails();
    });
    actions.appendChild(clearCmp);
  } else if (selectedHash !== "WORKING") {
    const menuBtn = iconBtn("more", "提交操作", "gg-d-icon-btn");
    menuBtn.addEventListener("click", () => {
      const r = menuBtn.getBoundingClientRect();
      const c = data!.commits.find((x) => x.hash === selectedHash);
      if (c) openCommitMenu(r.left, r.bottom + 4, c);
    });
    actions.appendChild(menuBtn);
  } else {
    const menuBtn = iconBtn("more", "未提交变更操作", "gg-d-icon-btn");
    menuBtn.addEventListener("click", () => {
      const r = menuBtn.getBoundingClientRect();
      openWorkingMenu(r.left, r.bottom + 4);
    });
    actions.appendChild(menuBtn);
  }
  const closeBtn = iconBtn("close", "关闭详情 (Esc)", "gg-d-icon-btn");
  closeBtn.addEventListener("click", closeDetails);
  actions.appendChild(closeBtn);
  wrap.append(content, actions);
  host.appendChild(wrap);

  if (detailsError) {
    content.appendChild(el("div", "gg-d-error", detailsError));
    relayoutList();
    return;
  }
  if (detailsLoading) {
    const loadingEl = el("div", "gg-d-loading");
    loadingEl.innerHTML = `<div class="spinner"></div><div>正在读取详情…</div>`;
    content.appendChild(loadingEl);
    relayoutList();
    return;
  }

  if (selectedHash === "WORKING" && !cmp) {
    buildWorkingDetails(content);
  } else if (cmp) {
    buildCompareDetails(content, cmp);
  } else if (details) {
    buildCommitDetails(content, details);
  }
  relayoutList();
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function appendLinkified(target: HTMLElement, text: string): void {
  const linkings = currentSettings().issueLinkings.filter((l) => l.prefix.trim() && /^https?:\/\//i.test(l.url.trim()));
  const compiled: Array<{ re: RegExp; url: string; hasPlaceholder: boolean }> = [];
  for (const l of linkings) {
    try {
      compiled.push({
        re: new RegExp(`${escapeRegex(l.prefix.trim())}([A-Za-z0-9][A-Za-z0-9_-]*)`, "g"),
        url: l.url.trim(),
        hasPlaceholder: /\$1|\$\{1\}|\{id\}/.test(l.url),
      });
    } catch {
      /* ignore invalid pattern */
    }
  }
  const urlRe = /https?:\/\/[^\s<>"']+/g;
  const addLink = (label: string, url: string) => {
    const a = el("a", "gg-link", label);
    a.href = "#";
    a.title = `${url}（在浏览器中打开）`;
    a.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      void api.openExternalUrl(url).catch(() => {});
    });
    target.appendChild(a);
  };
  let pos = 0;
  while (pos < text.length) {
    let best: { index: number; end: number; url: string } | null = null;
    urlRe.lastIndex = pos;
    const um = urlRe.exec(text);
    if (um) best = { index: um.index, end: um.index + um[0].length, url: um[0] };
    for (const pat of compiled) {
      pat.re.lastIndex = pos;
      const m = pat.re.exec(text);
      if (m && (!best || m.index < best.index)) {
        const id = m[1];
        const url = pat.hasPlaceholder ? pat.url.replace(/\$1|\$\{1\}|\{id\}/g, id) : pat.url + id;
        best = { index: m.index, end: m.index + m[0].length, url };
      }
    }
    if (!best) break;
    if (best.index > pos) target.appendChild(document.createTextNode(text.slice(pos, best.index)));
    addLink(text.slice(best.index, best.end), best.url);
    pos = best.end;
  }
  if (pos < text.length) target.appendChild(document.createTextNode(text.slice(pos)));
}

function buildRefChipEl(chip: RefChip, commitKey: string): HTMLElement {
  const b = el("button", `gg-ref gg-ref-${chip.kind}${chip.current ? " current" : ""}`);
  b.type = "button";
  b.title = chip.title;
  b.innerHTML = ico(chip.kind === "tag" ? "bookmark" : chip.kind === "stash" ? "archive" : chip.kind === "remote" ? "globe" : "branch");
  const label = el("span", "gg-ref-label", chip.label);
  b.appendChild(label);
  b.addEventListener("click", (ev) => {
    ev.stopPropagation();
    selectRow(commitKey, false);
  });
  b.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    selectRow(commitKey, false);
    if (chip.ref || chip.stash) openRefMenu(ev.clientX, ev.clientY, chip);
  });
  return b;
}

interface DirNode {
  dirs: Map<string, DirNode>;
  files: GitFileChange[];
}

function makeDirNode(): DirNode {
  return { dirs: new Map(), files: [] };
}

function countDirFiles(node: DirNode): number {
  let n = node.files.length;
  for (const c of node.dirs.values()) n += countDirFiles(c);
  return n;
}

function buildFileTree(files: GitFileChange[], ctx: { base: string; target: string; prefix: string }): HTMLElement {
  const root = makeDirNode();
  for (const f of files) {
    const parts = f.path.split("/").filter(Boolean);
    if (!parts.length) continue;
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      let child = node.dirs.get(seg);
      if (!child) {
        child = makeDirNode();
        node.dirs.set(seg, child);
      }
      node = child;
    }
    node.files.push(f);
  }
  const review = loadReview();
  const wrap = el("div", "gg-tree");
  const isWorkingCtx = ctx.target === "WORKING" && ctx.base === "" && ctx.prefix === "WORKING";
  const renderNode = (node: DirNode, prefix: string, depth: number, parent: HTMLElement) => {
    const dirs = [...node.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    for (const [name, child] of dirs) {
      const full = prefix ? `${prefix}/${name}` : name;
      const key = `${ctx.prefix}:${full}`;
      const collapsed = collapsedFolders.has(key);
      const folder = el("div", "gg-tree-folder");
      folder.style.paddingLeft = `${depth * 14 + 4}px`;
      folder.innerHTML = `<span class="gg-tree-caret">${ico("chevronDown")}</span>${ico("folder", "gg-tree-ficon")}<span class="gg-tree-dname"></span><span class="gg-tree-count"></span>`;
      (folder.querySelector(".gg-tree-dname") as HTMLElement).textContent = name;
      (folder.querySelector(".gg-tree-count") as HTMLElement).textContent = String(countDirFiles(child));
      const kids = el("div", "gg-tree-children");
      kids.hidden = collapsed;
      folder.classList.toggle("collapsed", collapsed);
      folder.title = full;
      renderNode(child, full, depth + 1, kids);
      folder.addEventListener("click", () => {
        const nowCollapsed = !collapsedFolders.has(key);
        if (nowCollapsed) collapsedFolders.add(key);
        else collapsedFolders.delete(key);
        folder.classList.toggle("collapsed", nowCollapsed);
        kids.hidden = nowCollapsed;
      });
      parent.append(folder, kids);
    }
    const fs = node.files.slice().sort((a, b) => a.path.localeCompare(b.path));
    for (const f of fs) {
      const key = reviewFileKey(ctx.prefix, f.path);
      const reviewed = !!review.reviewed[key];
      const row = el("div", `gg-tree-file status-${compareFileStatus(f)}${review.active && !isWorkingCtx && !reviewed ? " unreviewed" : ""}${review.active && !isWorkingCtx && reviewed ? " reviewed" : ""}`);
      row.tabIndex = 0;
      row.style.paddingLeft = `${depth * 14 + 22}px`;
      row.title = `${f.path}${f.oldPath ? `（原 ${f.oldPath}）` : ""}\n点击查看差异`;
      const badge = el("span", `gg-status-badge st-${compareFileStatus(f)}`, f.status || "M");
      const fic = el("span", "gg-tree-fic");
      fic.innerHTML = fileIcon(f.path, 14);
      const slash = f.path.lastIndexOf("/");
      const name = slash >= 0 ? f.path.slice(slash + 1) : f.path;
      const nameEl = el("span", "gg-tree-fname", name);
      row.append(badge, fic, nameEl);
      if (f.oldPath) row.title += `\n原路径：${f.oldPath}`;
      if (typeof f.additions === "number" || typeof f.deletions === "number") {
        const stats = el("span", "gg-tree-stats");
        const add = f.additions || 0;
        const del = f.deletions || 0;
        if (add > 0) stats.appendChild(el("span", "gg-st-add", `+${add}`));
        if (del > 0) stats.appendChild(el("span", "gg-st-del", `-${del}`));
        row.appendChild(stats);
      }
      const doOpen = () => openFileDiff(f, ctx, reviewed, key);
      row.addEventListener("click", doOpen);
      row.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          doOpen();
        }
      });
      parent.appendChild(row);
    }
  };
  renderNode(root, "", 0, wrap);
  return wrap;
}

function buildReviewButton(files: GitFileChange[], ctx: { base: string; target: string; prefix: string }): HTMLElement | null {
  const isWorkingCtx = ctx.target === "WORKING" && ctx.base === "" && ctx.prefix === "WORKING";
  if (isWorkingCtx || !files.length) return null;
  const review = loadReview();
  const reviewedCount = files.filter((f) => review.reviewed[reviewFileKey(ctx.prefix, f.path)]).length;
  const reviewBtn = el("button", "gg-review-btn" + (review.active ? " on" : ""));
  reviewBtn.type = "button";
  reviewBtn.title = review.active ? "结束代码评审" : "开始代码评审：未查看的文件将以粗体显示，打开差异后自动标记为已查看";
  reviewBtn.textContent = review.active ? `结束评审 · ${reviewedCount}/${files.length} 已查看` : "开始代码评审";
  reviewBtn.addEventListener("click", () => {
    const rv = loadReview();
    rv.active = !rv.active;
    saveReview();
    renderDetails();
  });
  return reviewBtn;
}

function buildFilesHead(files: GitFileChange[], ctx: { base: string; target: string; prefix: string }): HTMLElement {
  const head = el("div", "gg-files-head gg-di-files-head");
  const totalAdd = files.reduce((n, f) => n + (f.additions || 0), 0);
  const totalDel = files.reduce((n, f) => n + (f.deletions || 0), 0);
  const title = el("span", "gg-files-title", `变更文件 (${files.length})`);
  head.appendChild(title);
  if (totalAdd || totalDel) {
    const stats = el("span", "gg-tree-stats");
    if (totalAdd) stats.appendChild(el("span", "gg-st-add", `+${totalAdd}`));
    if (totalDel) stats.appendChild(el("span", "gg-st-del", `-${totalDel}`));
    head.appendChild(stats);
  }
  const rv = buildReviewButton(files, ctx);
  if (rv) head.appendChild(rv);
  return head;
}

function buildCommitDetails(content: HTMLElement, det: GitCommitDetails): void {
  const c = det.commit;
  const cols = el("div", "gg-di-cols");
  const left = el("div", "gg-di-left scroll");
  const right = el("div", "gg-di-right scroll");

  const addField = (label: string, build: (val: HTMLElement) => void) => {
    const row = el("div", "gg-di-field");
    row.appendChild(el("span", "gg-di-k", label));
    const val = el("span", "gg-di-v");
    build(val);
    row.appendChild(val);
    left.appendChild(row);
  };

  addField("Commit:", (v) => {
    const b = el("button", "gg-link-btn", c.hash);
    b.type = "button";
    b.title = "复制完整哈希";
    b.addEventListener("click", () => void copyText(c.hash, "已复制提交哈希"));
    v.appendChild(b);
  });

  addField("Parents:", (v) => {
    if (!c.parents.length) {
      v.textContent = "—（根提交）";
      return;
    }
    c.parents.forEach((p, i) => {
      if (i > 0) v.appendChild(document.createTextNode(", "));
      const b = el("button", "gg-link-btn", p);
      b.type = "button";
      b.title = `跳转到父提交 ${p}`;
      b.addEventListener("click", () => {
        if (data?.commits.some((x) => x.hash === p)) {
          const idx = rowMetas.findIndex((m) => m.key === p);
          selectRow(p, false);
          if (idx >= 0) scrollRowIntoView(idx);
        } else {
          toast("该父提交不在当前已加载的提交范围内", "info", 1800);
        }
      });
      v.appendChild(b);
    });
  });

  addField("Author:", (v) => {
    v.textContent = `${c.author} <${c.email}>`;
  });
  addField("Committer:", (v) => {
    v.textContent = `${c.committer} <${c.committerEmail}>`;
  });
  addField("Date:", (v) => {
    v.textContent = fullDate(c.commitTime);
    v.title = `提交时间：${fullDate(c.commitTime)}${c.authorTime !== c.commitTime ? `\n作者时间：${fullDate(c.authorTime)}` : ""}`;
    if (c.authorTime !== c.commitTime) v.appendChild(el("span", "gg-di-date-extra", `（作者：${fullDate(c.authorTime)}）`));
  });
  const refs = refsByHash.get(c.hash) || [];
  if (refs.length) {
    addField("Refs:", (v) => {
      const chips = el("span", "gg-d-refs");
      for (const chip of refs) chips.appendChild(buildRefChipEl(chip, c.hash));
      v.appendChild(chips);
    });
  }

  left.appendChild(el("div", "gg-di-sep"));
  const msg = el("div", "gg-di-msg");
  const subject = el("div", "gg-di-subject");
  appendLinkified(subject, c.subject || "(无提交信息)");
  msg.appendChild(subject);
  const bodyText = (c.body || "").replace(/^\s*\S.*\n?/, "").trim();
  if (bodyText) {
    const body = el("div", "gg-di-body");
    appendLinkified(body, bodyText);
    msg.appendChild(body);
  }
  left.appendChild(msg);

  right.appendChild(buildFilesHead(det.files, { base: "", target: c.hash, prefix: c.hash }));
  if (!det.files.length) right.appendChild(el("div", "gg-files-empty", "没有文件变更"));
  else right.appendChild(buildFileTree(det.files, { base: "", target: c.hash, prefix: c.hash }));

  cols.append(left, right);
  content.appendChild(cols);
}

function buildWorkingDetails(content: HTMLElement): void {
  const files = workingFiles || [];
  const cols = el("div", "gg-di-cols");
  const left = el("div", "gg-di-left scroll");
  const right = el("div", "gg-di-right scroll");
  left.appendChild(el("div", "gg-di-subject", `未提交的更改（${files.length} 个文件）`));
  left.appendChild(el("div", "gg-di-body gg-d-hint", "这些更改存在于工作区，尚未提交。可在左侧「源代码管理」面板中暂存、提交、同步，或点击右侧文件查看差异。"));
  const actions = el("div", "gg-d-quick-actions");
  const stashBtn = el("button", "btn btn-ghost", "Stash 未提交更改…");
  stashBtn.addEventListener("click", () => void openStashDialog());
  const resetBtn = el("button", "btn btn-ghost", "重置未提交更改…");
  resetBtn.addEventListener("click", () => openResetUncommittedDialog());
  const cleanBtn = el("button", "btn btn-ghost", "清理未跟踪文件");
  cleanBtn.addEventListener("click", () => void cleanUntracked());
  actions.append(stashBtn, resetBtn, cleanBtn);
  left.appendChild(actions);
  const ctx = { base: "", target: "WORKING", prefix: "WORKING" };
  right.appendChild(buildFilesHead(files, ctx));
  if (!files.length) right.appendChild(el("div", "gg-files-empty", "没有文件变更"));
  else right.appendChild(buildFileTree(files, ctx));
  cols.append(left, right);
  content.appendChild(cols);
}

function buildCompareDetails(content: HTMLElement, cmp: CompareMeta): void {
  const baseCommit = data?.commits.find((c) => c.hash === cmp.base);
  const targetCommit = cmp.target === "WORKING" ? null : data?.commits.find((c) => c.hash === cmp.target);
  const cols = el("div", "gg-di-cols");
  const left = el("div", "gg-di-left scroll");
  const right = el("div", "gg-di-right scroll");
  left.appendChild(el("div", "gg-di-subject", "提交比较"));
  const head = el("div", "gg-compare-head");
  const mkSide = (label: string, hash: string, subject: string | undefined, working: boolean) => {
    const box = el("div", "gg-cmp-side");
    box.appendChild(el("div", "gg-cmp-label", label));
    const hashBtn = el("button", "gg-hash-chip", working ? "WORKING" : hash.slice(0, 8));
    hashBtn.type = "button";
    hashBtn.title = working ? "工作区未提交更改" : `复制哈希 ${hash}`;
    hashBtn.addEventListener("click", () => {
      if (!working) void copyText(hash, "已复制提交哈希");
    });
    box.appendChild(hashBtn);
    box.appendChild(el("div", "gg-cmp-subject", subject || (working ? "工作区未提交更改" : "(未加载的提交)")));
    return box;
  };
  head.append(
    mkSide("基准 (A)", cmp.base, baseCommit?.subject, false),
    el("div", "gg-cmp-arrow", "→"),
    mkSide("目标 (B)", cmp.target, targetCommit?.subject, cmp.target === "WORKING"),
  );
  left.appendChild(head);
  left.appendChild(el("div", "gg-di-body gg-d-hint", "点击右侧文件可查看从基准到目标的差异。按住 Ctrl / Cmd 点击另一个提交可切换比较对象。"));
  const files = compareFiles || [];
  const ctx = { base: cmp.base, target: cmp.target, prefix: `${cmp.base}..${cmp.target}` };
  right.appendChild(buildFilesHead(files, ctx));
  if (!files.length) right.appendChild(el("div", "gg-files-empty", detailsLoading ? "正在读取文件列表…" : "没有文件差异"));
  else right.appendChild(buildFileTree(files, ctx));
  cols.append(left, right);
  content.appendChild(cols);
}

function openFileDiff(f: GitFileChange, ctx: { base: string; target: string; prefix: string }, reviewed: boolean, reviewKey: string): void {
  if (!data) return;
  openDiffTab(
    {
      repoRoot: data.root,
      base: ctx.base,
      target: ctx.target,
      path: f.path,
      oldPath: f.oldPath,
      status: f.status,
    },
    repoProjectId(data.root),
  );
  const review = loadReview();
  const isWorkingCtx = ctx.target === "WORKING" && ctx.base === "" && ctx.prefix === "WORKING";
  if (review.active && !reviewed && !isWorkingCtx) {
    review.reviewed[reviewKey] = true;
    saveReview();
    renderDetails();
  }
}

/* ------------------------------------------------------------------ */
/* Forms + action runner                                               */
/* ------------------------------------------------------------------ */

interface FieldDef {
  name: string;
  label: string;
  type?: "text" | "checkbox" | "select" | "textarea";
  value?: string | boolean;
  options?: Array<{ value: string; label: string }>;
  placeholder?: string;
  hint?: string;
}

function formDialog(title: string, desc: string, fields: FieldDef[], confirmLabel = "确定", danger = false): Promise<Record<string, any> | null> {
  return new Promise((resolve) => {
    const root = document.getElementById("modal-root")!;
    const overlay = el("div", "modal-overlay gg-form-overlay");
    const card = el("div", "modal-card gg-form-card");
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.appendChild(el("div", "modal-title", title));
    if (desc) card.appendChild(el("div", "modal-message gg-form-desc", desc));
    const body = el("div", "gg-form-body");
    const getters: Array<{ name: string; read: () => any }> = [];
    for (const f of fields) {
      const wrap = el("label", `gg-field${f.type === "checkbox" ? " gg-field-check" : ""}`);
      if (f.type === "checkbox") {
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = !!f.value;
        wrap.append(cb, el("span", "gg-field-check-label", f.label));
        if (f.hint) wrap.appendChild(el("span", "gg-field-hint", f.hint));
        body.appendChild(wrap);
        getters.push({ name: f.name, read: () => cb.checked });
      } else if (f.type === "select") {
        wrap.appendChild(el("span", "gg-field-label", f.label));
        const sel = document.createElement("select");
        sel.className = "gg-field-input";
        for (const o of f.options || []) {
          const opt = document.createElement("option");
          opt.value = o.value;
          opt.textContent = o.label;
          sel.appendChild(opt);
        }
        if (typeof f.value === "string") sel.value = f.value;
        wrap.appendChild(sel);
        if (f.hint) wrap.appendChild(el("span", "gg-field-hint", f.hint));
        body.appendChild(wrap);
        getters.push({ name: f.name, read: () => sel.value });
      } else if (f.type === "textarea") {
        wrap.appendChild(el("span", "gg-field-label", f.label));
        const ta = document.createElement("textarea");
        ta.className = "gg-field-input gg-field-textarea";
        ta.rows = 3;
        ta.value = typeof f.value === "string" ? f.value : "";
        ta.placeholder = f.placeholder || "";
        ta.spellcheck = false;
        wrap.appendChild(ta);
        body.appendChild(wrap);
        getters.push({ name: f.name, read: () => ta.value });
      } else {
        wrap.appendChild(el("span", "gg-field-label", f.label));
        const inp = document.createElement("input");
        inp.type = "text";
        inp.className = "gg-field-input";
        inp.value = typeof f.value === "string" ? f.value : "";
        inp.placeholder = f.placeholder || "";
        inp.spellcheck = false;
        wrap.appendChild(inp);
        if (f.hint) wrap.appendChild(el("span", "gg-field-hint", f.hint));
        body.appendChild(wrap);
        getters.push({ name: f.name, read: () => inp.value });
      }
    }
    card.appendChild(body);
    const actions = el("div", "modal-actions");
    const cancel = el("button", "btn btn-ghost", "取消");
    cancel.type = "button";
    const ok = el("button", `btn ${danger ? "btn-danger" : "btn-primary"}`, confirmLabel);
    ok.type = "button";
    actions.append(cancel, ok);
    card.appendChild(actions);
    overlay.appendChild(card);
    root.appendChild(overlay);
    let done = false;
    const finish = (val: Record<string, any> | null) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey, true);
      overlay.classList.add("leaving");
      window.setTimeout(() => overlay.remove(), 120);
      resolve(val);
    };
    const submit = () => {
      const out: Record<string, any> = {};
      for (const g of getters) out[g.name] = g.read();
      finish(out);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        finish(null);
      } else if (ev.key === "Enter" && !(ev.target instanceof HTMLTextAreaElement)) {
        const t = ev.target as HTMLElement;
        if (t instanceof HTMLButtonElement) return;
        ev.preventDefault();
        submit();
      }
    };
    cancel.addEventListener("click", () => finish(null));
    ok.addEventListener("click", submit);
    overlay.addEventListener("pointerdown", (ev) => {
      if (ev.target === overlay) finish(null);
    });
    document.addEventListener("keydown", onKey, true);
    window.setTimeout(() => {
      const first = body.querySelector<HTMLInputElement>("input[type=text], textarea, select");
      first?.focus();
      if (first instanceof HTMLInputElement && first.type === "text") first.select();
    }, 0);
  });
}

async function runAction(action: string, params: Record<string, any>, successMsg?: string, opts: { refresh?: boolean } = {}): Promise<boolean> {
  if (!selectedRepo) return false;
  if (actionBusy) return false;
  actionBusy = true;
  const op = opForAction(action);
  if (op) setOpLoading(op, true);
  try {
    const res = await api.gitAction(selectedRepo, action, params);
    const out = (res.output || "").trim();
    if (successMsg) toast(out ? `${successMsg}\n${truncate(out, 280)}` : successMsg, "success", 3200);
    else if (out) toast(truncate(out, 320), "success", 2800);
    else toast("操作完成", "success", 1800);
    if (opts.refresh !== false) await refreshData();
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    toast(`Git 操作失败：\n${truncate(msg, 600)}`, "error", 6000);
    return false;
  } finally {
    actionBusy = false;
    if (op) setOpLoading(op, false);
  }
}

function remoteOptions(): Array<{ value: string; label: string }> {
  return (data?.remotes || []).map((r) => ({ value: r.name, label: r.name }));
}

/* ------------------------------------------------------------------ */
/* Dialogs + menus                                                     */
/* ------------------------------------------------------------------ */

function menuButton(label: string, opts: { icon?: string; danger?: boolean; check?: boolean; hint?: string; onClick: () => void }): HTMLButtonElement {
  const b = el("button", `menu-item${opts.danger ? " danger" : ""}${opts.check ? " selected" : ""}`);
  b.type = "button";
  if (opts.icon) {
    const ic = el("span", "mi-icon");
    ic.innerHTML = ico(opts.icon);
    b.appendChild(ic);
  }
  b.appendChild(el("span", "mi-label", label));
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

function menuAt(x: number, y: number, items: Array<{ label: string; icon?: string; danger?: boolean; check?: boolean; hint?: string; sep?: boolean; onClick?: () => void }>): void {
  const menu = el("div", "menu");
  for (const it of items) {
    if (it.sep) {
      menu.appendChild(el("div", "menu-sep"));
      continue;
    }
    menu.appendChild(
      menuButton(it.label, {
        icon: it.icon,
        danger: it.danger,
        check: it.check,
        hint: it.hint,
        onClick: () => {
          closePopover();
          it.onClick?.();
        },
      }),
    );
  }
  openMenuAt(x, y, menu, { width: 260 });
}

function openCommitMenu(x: number, y: number, c: GitCommit): void {
  const isSelected = selectedHash === c.hash;
  menuAt(x, y, [
    { label: "Checkout（切换到该提交，分离 HEAD）", icon: "branch", onClick: () => void doCheckoutCommit(c.hash) },
    { label: "在此提交创建分支…", icon: "folderPlus", onClick: () => void createBranchDialog(c.hash) },
    { label: "合并到当前分支…", icon: "branch", onClick: () => void mergeDialog(c.hash, c.subject) },
    { label: "将当前分支变基到此提交…", icon: "refresh", onClick: () => void rebaseDialog(c.hash, c.subject) },
    { label: "Cherry Pick…", icon: "copy", onClick: () => void cherryPickDialog(c.hash) },
    { label: "Revert 此提交", icon: "unarchive", onClick: () => void revertCommit(c.hash, c.subject) },
    { label: "重置当前分支到此提交…", icon: "clock", danger: true, onClick: () => void resetDialog(c.hash) },
    { label: "", sep: true },
    { label: "选择为比较基准 (A)", icon: "code", check: compareBase === c.hash, onClick: () => selectCompareBase(c.hash) },
    { label: "与所选基准比较", icon: "code", onClick: () => compareWithBase(c.hash) },
    { label: "添加标签…", icon: "bookmark", onClick: () => void addTagDialog(c.hash) },
    { label: "开始代码评审", icon: "eye", onClick: () => startReviewForCommit(c) },
    { label: "", sep: true },
    { label: "复制提交哈希", icon: "copy", hint: c.hash.slice(0, 8), onClick: () => void copyText(c.hash, "已复制提交哈希") },
    { label: "复制提交说明", icon: "copy", onClick: () => void copyText(c.subject, "已复制提交说明") },
    { label: isSelected ? "关闭详情" : "查看详情", icon: "eye", onClick: () => selectRow(c.hash, false) },
  ]);
}

function openWorkingMenu(x: number, y: number): void {
  menuAt(x, y, [
    { label: "Stash 未提交更改…", icon: "archive", onClick: () => openStashDialog() },
    { label: "重置未提交更改…", icon: "clock", danger: true, onClick: () => openResetUncommittedDialog() },
    { label: "清理未跟踪文件…", icon: "trash", danger: true, onClick: () => void cleanUntracked() },
    { label: "", sep: true },
    { label: "复制已变更文件数", icon: "copy", onClick: () => void copyText(String(data?.workingCount || 0), "已复制") },
  ]);
}

function openRefMenu(x: number, y: number, chip: RefChip): void {
  if (chip.kind === "head" && chip.ref) {
    const b = chip.ref;
    menuAt(x, y, [
      { label: `Checkout 分支 ${b.name}`, icon: "branch", onClick: () => void runAction("checkout_branch", { name: b.name }, `已切换到分支 ${b.name}`) },
      { label: "合并到当前分支…", icon: "branch", onClick: () => void mergeDialog(b.name, b.name) },
      { label: "将当前分支变基到此分支…", icon: "refresh", onClick: () => void rebaseDialog(b.name, b.name) },
      { label: "Pull（拉取）…", icon: "download", onClick: () => void pullDialog(b.name) },
      { label: "Push（推送）…", icon: "upload", onClick: () => void pushDialog(b.name) },
      { label: "重命名分支…", icon: "edit", onClick: () => void renameBranchDialog(b.name) },
      { label: "删除分支…", icon: "trash", danger: true, onClick: () => void deleteLocalBranchDialog(b.name) },
      { label: "", sep: true },
      { label: "复制分支名称", icon: "copy", onClick: () => void copyText(b.name, "已复制分支名称") },
    ]);
    return;
  }
  if (chip.kind === "remote" && chip.ref) {
    const b = chip.ref;
    const local = b.name.includes("/") ? b.name.slice(b.name.indexOf("/") + 1) : b.name;
    menuAt(x, y, [
      { label: `Checkout 为本地分支 ${local}`, icon: "branch", onClick: () => void runAction("create_branch", { name: local, hash: b.target, checkout: true }, `已检出为本地分支 ${local}`) },
      { label: "合并到当前分支…", icon: "branch", onClick: () => void mergeDialog(b.name, b.name) },
      { label: "将当前分支变基到此远程分支…", icon: "refresh", onClick: () => void rebaseDialog(b.name, b.name) },
      { label: "抓取到新的本地分支…", icon: "download", onClick: () => void fetchIntoLocalDialog(b.name) },
      { label: "删除远程分支…", icon: "trash", danger: true, onClick: () => void deleteRemoteBranch(b.name) },
      { label: "", sep: true },
      { label: "复制分支名称", icon: "copy", onClick: () => void copyText(b.name, "已复制分支名称") },
    ]);
    return;
  }
  if (chip.kind === "tag" && chip.ref) {
    const t = chip.ref;
    menuAt(x, y, [
      { label: `Checkout 标签 ${t.name}`, icon: "bookmark", onClick: () => void runAction("checkout_commit", { hash: t.target }, `已检出标签 ${t.name}`) },
      { label: "推送标签到远程…", icon: "upload", onClick: () => void pushTagDialog(t.name) },
      { label: "删除标签…", icon: "trash", danger: true, onClick: () => void deleteTagDialog(t.name) },
      { label: "", sep: true },
      { label: "复制标签名称", icon: "copy", onClick: () => void copyText(t.name, "已复制标签名称") },
    ]);
    return;
  }
  if (chip.kind === "stash" && chip.stash) {
    const s = chip.stash;
    menuAt(x, y, [
      { label: `应用 Stash（保留）— ${s.ref}`, icon: "archive", onClick: () => void applyStashDialog(s, "apply") },
      { label: `Pop Stash（应用并删除）— ${s.ref}`, icon: "archive", onClick: () => void applyStashDialog(s, "pop") },
      { label: `删除 Stash — ${s.ref}`, icon: "trash", danger: true, onClick: () => void dropStash(s) },
      { label: "", sep: true },
      { label: "复制 Stash 名称", icon: "copy", onClick: () => void copyText(s.ref, "已复制 Stash 名称") },
    ]);
    return;
  }
}

function selectCompareBase(hash: string): void {
  compareBase = hash;
  refreshRowHighlights();
  toast("已选择比较基准，请按住 Ctrl / Cmd 点击另一个提交进行比较", "info", 2800);
}

function compareWithBase(hash: string): void {
  if (!compareBase) {
    toast("请先右键一个提交并选择「选择为比较基准 (A)」", "info", 2400);
    return;
  }
  if (compareBase === hash) return;
  selectedHash = hash;
  refreshRowHighlights();
  void loadDetails();
}

function startReviewForCommit(c: GitCommit): void {
  const rv = loadReview();
  rv.active = true;
  saveReview();
  selectedHash = c.hash;
  compareBase = null;
  refreshRowHighlights();
  void loadDetails();
}

async function doCheckoutCommit(hash: string): Promise<void> {
  const ok = await confirmDialog({
    title: "Checkout 提交",
    message: `将切换到提交 ${hash.slice(0, 8)} 的分离 HEAD 状态。\n如果工作区有未提交的更改，Git 可能会拒绝或保留它们。`,
    confirmText: "Checkout",
  });
  if (!ok) return;
  await runAction("checkout_commit", { hash }, `已检出提交 ${hash.slice(0, 8)}`);
}

async function createBranchDialog(hash: string): Promise<void> {
  const v = await formDialog("在所选提交创建分支", `基于提交 ${hash.slice(0, 8)} 创建新分支`, [
    { name: "name", label: "分支名称", placeholder: "例如 feature/login" },
    { name: "checkout", label: "创建后立即 Checkout 该分支", type: "checkbox", value: true },
  ], "创建分支");
  if (!v) return;
  const name = String(v.name || "").trim();
  if (!name) {
    toast("请输入分支名称", "info", 2000);
    return;
  }
  await runAction("create_branch", { name, hash, checkout: !!v.checkout }, v.checkout ? `已创建并切换到分支 ${name}` : `已创建分支 ${name}`);
}

async function mergeDialog(target: string, targetLabel: string): Promise<void> {
  const v = await formDialog("合并到当前分支", `将 ${truncate(targetLabel, 72)} 合并到当前分支`, [
    { name: "noFf", label: "不使用快进（--no-ff），始终创建合并提交", type: "checkbox", value: false },
    { name: "noCommit", label: "合并但不自动提交（--no-commit）", type: "checkbox", value: false, hint: "与 Squash 同时勾选时忽略" },
    { name: "squash", label: "压缩合并（--squash）", type: "checkbox", value: false },
  ], "合并");
  if (!v) return;
  if (v.squash) v.noCommit = false;
  await runAction("merge", { target, noFf: !!v.noFf, noCommit: !!v.noCommit, squash: !!v.squash }, "合并完成");
}

async function rebaseDialog(onto: string, targetLabel: string): Promise<void> {
  const v = await formDialog("变基当前分支", `将当前分支变基到 ${truncate(targetLabel, 72)}`, [
    { name: "ignoreDate", label: "忽略提交日期（--ignore-date）", type: "checkbox", value: false },
  ], "变基");
  if (!v) return;
  const ok = await confirmDialog({
    title: "确认变基？",
    message: "变基会重写当前分支的提交历史。如果遇到冲突，请在终端或 Git 工具中解决后继续。",
    confirmText: "开始变基",
  });
  if (!ok) return;
  await runAction("rebase", { onto, ignoreDate: !!v.ignoreDate }, "变基完成");
}

async function cherryPickDialog(hash: string): Promise<void> {
  const v = await formDialog("Cherry Pick 提交", `将提交 ${hash.slice(0, 8)} 应用到当前分支`, [
    { name: "noCommit", label: "应用更改但不自动提交（--no-commit）", type: "checkbox", value: false },
    { name: "recordOrigin", label: "在提交信息中记录来源（-x）", type: "checkbox", value: false },
  ], "Cherry Pick");
  if (!v) return;
  await runAction("cherry_pick", { hash, noCommit: !!v.noCommit, recordOrigin: !!v.recordOrigin }, "Cherry Pick 完成");
}

async function revertCommit(hash: string, subject: string): Promise<void> {
  const ok = await confirmDialog({
    title: "Revert 提交",
    message: `创建一个新提交来撤销 ${hash.slice(0, 8)}：\n${truncate(subject, 90)}`,
    confirmText: "Revert",
  });
  if (!ok) return;
  await runAction("revert", { hash }, "已创建 Revert 提交");
}

async function resetDialog(hash: string): Promise<void> {
  const v = await formDialog("重置当前分支", `将当前分支（HEAD）重置到提交 ${hash.slice(0, 8)}`, [
    {
      name: "mode",
      label: "重置模式",
      type: "select",
      value: "mixed",
      options: [
        { value: "soft", label: "Soft — 保留所有更改在暂存区" },
        { value: "mixed", label: "Mixed — 保留工作区更改，取消暂存（默认）" },
        { value: "hard", label: "Hard — 丢弃所有未提交的更改（危险）" },
      ],
    },
  ], "重置", true);
  if (!v) return;
  if (v.mode === "hard") {
    const ok = await confirmDialog({
      title: "Hard Reset？",
      message: "Hard 模式会永久丢弃所有未提交的工作区更改，此操作无法恢复。",
      confirmText: "确认 Hard Reset",
      danger: true,
    });
    if (!ok) return;
  }
  await runAction("reset_branch", { target: hash, mode: v.mode }, `已重置到 ${hash.slice(0, 8)}（${v.mode}）`);
}

async function addTagDialog(hash: string): Promise<void> {
  const remotes = remoteOptions();
  const fields: FieldDef[] = [
    { name: "name", label: "标签名称", placeholder: "例如 v1.2.0" },
    { name: "message", label: "标签说明（可选，填写后创建附注标签）", type: "textarea" },
  ];
  if (remotes.length) {
    fields.push({ name: "push", label: "创建后推送到远程", type: "checkbox", value: false });
    fields.push({ name: "remote", label: "远程", type: "select", value: remotes[0].value, options: remotes });
  }
  const v = await formDialog("添加标签", `在提交 ${hash.slice(0, 8)} 上创建标签`, fields, "创建标签");
  if (!v) return;
  const name = String(v.name || "").trim();
  if (!name) {
    toast("请输入标签名称", "info", 2000);
    return;
  }
  await runAction("add_tag", { name, hash, message: String(v.message || "").trim() || undefined, push: !!v.push, remote: v.remote }, `已创建标签 ${name}`);
}

async function renameBranchDialog(oldName: string): Promise<void> {
  const v = await formDialog("重命名分支", `将分支 ${oldName} 重命名`, [{ name: "name", label: "新分支名称", value: oldName }], "重命名");
  if (!v) return;
  const name = String(v.name || "").trim();
  if (!name || name === oldName) return;
  await runAction("rename_branch", { oldName, newName: name }, `分支已重命名为 ${name}`);
}

async function deleteLocalBranchDialog(name: string): Promise<void> {
  const isCurrent = data?.head.branch === name;
  if (isCurrent) {
    toast("不能删除当前检出的分支，请先切换到其他分支", "info", 2600);
    return;
  }
  const v = await formDialog("删除本地分支", `删除本地分支 ${name}？`, [
    { name: "force", label: "强制删除（-D），即使分支尚未合并", type: "checkbox", value: false },
  ], "删除分支", true);
  if (!v) return;
  await runAction("delete_branch", { name, force: !!v.force, remote: false }, `已删除本地分支 ${name}`);
}

async function deleteRemoteBranch(name: string): Promise<void> {
  const ok = await confirmDialog({
    title: "删除远程分支",
    message: `将在远程仓库中删除分支 ${name}（git push --delete）。此操作会影响所有协作者。`,
    confirmText: "删除远程分支",
    danger: true,
  });
  if (!ok) return;
  await runAction("delete_branch", { name, remote: true }, `已请求删除远程分支 ${name}`);
}

async function fetchIntoLocalDialog(remoteBranch: string): Promise<void> {
  const firstSlash = remoteBranch.indexOf("/");
  const remote = firstSlash > 0 ? remoteBranch.slice(0, firstSlash) : "origin";
  const branch = firstSlash > 0 ? remoteBranch.slice(firstSlash + 1) : remoteBranch;
  const v = await formDialog("抓取到新的本地分支", `从 ${remote}/${branch} 抓取并创建本地分支`, [
    { name: "localBranch", label: "本地分支名称", value: branch },
    { name: "force", label: "如果本地分支已存在则强制覆盖", type: "checkbox", value: false },
  ], "抓取");
  if (!v) return;
  const localBranch = String(v.localBranch || "").trim();
  if (!localBranch) return;
  await runAction("fetch_into_local_branch", { remote, remoteBranch: branch, localBranch, force: !!v.force }, `已抓取到本地分支 ${localBranch}`);
}

async function pullDialog(branch: string): Promise<void> {
  const remotes = remoteOptions();
  if (!remotes.length) {
    toast("当前仓库没有配置远程仓库（remote）", "info", 2400);
    return;
  }
  const b = data?.localBranches.find((x) => x.name === branch);
  const upstream = b?.upstream || "";
  const defaultRemote = upstream.includes("/") ? upstream.slice(0, upstream.indexOf("/")) : remotes[0].value;
  const defaultBranch = upstream.includes("/") ? upstream.slice(upstream.indexOf("/") + 1) : branch;
  const v = await formDialog("Pull（拉取并合并）", `将远程分支拉取并合并到当前分支 ${branch}`, [
    { name: "remote", label: "远程", type: "select", value: remotes.some((r) => r.value === defaultRemote) ? defaultRemote : remotes[0].value, options: remotes },
    { name: "branch", label: "远程分支", value: defaultBranch },
    { name: "noFf", label: "不使用快进（--no-ff）", type: "checkbox", value: false },
    { name: "squash", label: "压缩合并（--squash）", type: "checkbox", value: false },
  ], "Pull");
  if (!v) return;
  await runAction("pull", { remote: v.remote, branch: String(v.branch || "").trim() || undefined, noFf: !!v.noFf, squash: !!v.squash }, "Pull 完成");
}

async function pushDialog(branch: string): Promise<void> {
  const remotes = remoteOptions();
  if (!remotes.length) {
    toast("当前仓库没有配置远程仓库（remote），请先在仓库设置中添加", "info", 2800);
    return;
  }
  const b = data?.localBranches.find((x) => x.name === branch);
  const upstream = b?.upstream || "";
  const defaultRemote = upstream.includes("/") ? upstream.slice(0, upstream.indexOf("/")) : remotes[0].value;
  const v = await formDialog("Push（推送）", `将本地分支 ${branch} 推送到远程`, [
    { name: "remote", label: "远程", type: "select", value: remotes.some((r) => r.value === defaultRemote) ? defaultRemote : remotes[0].value, options: remotes },
    { name: "branch", label: "远程分支", value: branch },
    { name: "setUpstream", label: "设置上游分支（-u）", type: "checkbox", value: !upstream },
    { name: "force", label: "强制推送（--force-with-lease，危险）", type: "checkbox", value: false },
  ], "Push", false);
  if (!v) return;
  if (v.force) {
    const ok = await confirmDialog({
      title: "强制推送？",
      message: "使用 --force-with-lease 可能覆盖远程分支上的提交。请确认你了解其影响。",
      confirmText: "强制推送",
      danger: true,
    });
    if (!ok) return;
  }
  await runAction("push", { remote: v.remote, branch: String(v.branch || "").trim() || undefined, setUpstream: !!v.setUpstream, force: !!v.force }, "Push 完成");
}

async function openFetchDialog(): Promise<void> {
  if (!data) return;
  const remotes = remoteOptions();
  const options = [{ value: "all", label: remotes.length > 1 ? "全部远程（--all）" : remotes[0]?.label || "全部远程" }, ...(remotes.length > 1 ? remotes : [])];
  const v = await formDialog("从远程获取（Fetch）", "获取远程仓库的最新提交与分支，不会自动合并到当前分支", [
    { name: "remote", label: "远程", type: "select", value: "all", options },
    { name: "prune", label: "清理远程已删除的分支（--prune）", type: "checkbox", value: true },
    { name: "pruneTags", label: "同时清理已删除的标签（--prune-tags）", type: "checkbox", value: false },
  ], "Fetch");
  if (!v) return;
  await runAction("fetch", { remote: v.remote === "all" ? "" : v.remote, prune: !!v.prune, pruneTags: !!v.pruneTags }, "Fetch 完成");
}

async function openStashDialog(): Promise<void> {
  const v = await formDialog("Stash 未提交更改", "将当前工作区的更改保存到 stash 栈", [
    { name: "message", label: "说明（可选）", placeholder: "stash 说明" },
    { name: "includeUntracked", label: "包含未跟踪文件（-u）", type: "checkbox", value: false },
  ], "Stash");
  if (!v) return;
  await runAction("stash", { message: String(v.message || "").trim() || undefined, includeUntracked: !!v.includeUntracked }, "已保存到 Stash");
}

async function applyStashDialog(s: GitStash, mode: "apply" | "pop"): Promise<void> {
  const v = await formDialog(mode === "pop" ? "Pop Stash" : "应用 Stash", `${s.ref}: ${truncate(s.message, 80)}`, [
    { name: "reinstateIndex", label: "恢复暂存区状态（--index）", type: "checkbox", value: false },
  ], mode === "pop" ? "Pop" : "应用");
  if (!v) return;
  await runAction(mode === "pop" ? "pop_stash" : "apply_stash", { ref: s.ref, reinstateIndex: !!v.reinstateIndex }, mode === "pop" ? `已 Pop ${s.ref}` : `已应用 ${s.ref}`);
}

async function dropStash(s: GitStash): Promise<void> {
  const ok = await confirmDialog({
    title: "删除 Stash",
    message: `永久删除 ${s.ref}？\n${truncate(s.message, 100)}`,
    confirmText: "删除 Stash",
    danger: true,
  });
  if (!ok) return;
  await runAction("drop_stash", { ref: s.ref }, `已删除 ${s.ref}`);
}

async function openResetUncommittedDialog(): Promise<void> {
  const v = await formDialog("重置未提交的更改", "将工作区与暂存区的未提交更改重置到 HEAD。未跟踪文件不会自动删除。", [
    {
      name: "mode",
      label: "重置模式",
      type: "select",
      value: "mixed",
      options: [
        { value: "mixed", label: "Mixed — 取消暂存并保留工作区更改（git reset --mixed HEAD）" },
        { value: "hard", label: "Hard — 丢弃所有已跟踪文件的未提交更改（危险）" },
      ],
    },
  ], "重置", true);
  if (!v) return;
  if (v.mode === "hard") {
    const ok = await confirmDialog({
      title: "丢弃所有未提交更改？",
      message: "Hard 模式会永久丢弃所有已跟踪文件的暂存区与工作区更改，未跟踪文件会保留。此操作无法恢复。",
      confirmText: "确认丢弃",
      danger: true,
    });
    if (!ok) return;
  }
  await runAction("reset_uncommitted", { mode: v.mode }, `已重置未提交更改（${v.mode}）`);
}

async function cleanUntracked(): Promise<void> {
  const ok = await confirmDialog({
    title: "清理未跟踪文件？",
    message: "将执行 git clean -fd，永久删除工作区中所有未跟踪的文件与目录（不包括 .gitignore 忽略的文件）。此操作无法恢复。",
    confirmText: "清理未跟踪文件",
    danger: true,
  });
  if (!ok) return;
  await runAction("clean_untracked", {}, "已清理未跟踪文件");
}

async function pushTagDialog(name: string): Promise<void> {
  const remotes = remoteOptions();
  if (!remotes.length) {
    toast("当前仓库没有配置远程仓库（remote）", "info", 2400);
    return;
  }
  const v = await formDialog("推送标签", `将标签 ${name} 推送到远程`, [
    { name: "remote", label: "远程", type: "select", value: remotes[0].value, options: remotes },
  ], "推送标签");
  if (!v) return;
  await runAction("push_tag", { name, remote: v.remote }, `已推送标签 ${name}`);
}

async function deleteTagDialog(name: string): Promise<void> {
  const remotes = remoteOptions();
  const fields: FieldDef[] = [];
  if (remotes.length) {
    fields.push({ name: "push", label: "同时删除远程标签（git push :refs/tags/…）", type: "checkbox", value: false });
    fields.push({ name: "remote", label: "远程", type: "select", value: remotes[0].value, options: remotes });
  }
  const v = await formDialog("删除标签", `删除标签 ${name}？`, fields, "删除标签", true);
  if (!v) return;
  await runAction("delete_tag", { name, push: !!v.push, remote: v.remote }, `已删除标签 ${name}`);
}

/* ------------------------------------------------------------------ */
/* Branch filter + remote settings                                     */
/* ------------------------------------------------------------------ */

function openBranchFilterMenu(anchor: HTMLElement): void {
  if (isPopoverOpen(anchor)) {
    closePopover();
    return;
  }
  if (!data) return;
  const menu = el("div", "menu gg-branch-filter-menu");
  menu.appendChild(el("div", "menu-section", "显示的分支"));
  const allBtn = el("button", `menu-item${branchesFilter.length === 0 ? " selected" : ""}`);
  allBtn.type = "button";
  allBtn.innerHTML = `<span class="mi-icon">${ico("branch")}</span><span class="mi-label">显示全部分支</span><span class="mi-check" style="margin-left:auto">${branchesFilter.length === 0 ? ico("check") : ""}</span>`;
  allBtn.addEventListener("click", () => {
    branchesFilter = [];
    scheduleFilterReload();
    closePopover();
  });
  menu.appendChild(allBtn);
  const makeItem = (r: GitRef, kind: "local" | "remote") => {
    const selected = branchesFilter.includes(r.fullName);
    const b = el("button", `menu-item${selected ? " selected" : ""}`);
    b.type = "button";
    b.title = r.fullName;
    b.innerHTML = `<span class="mi-icon">${ico(kind === "local" ? "branch" : "globe")}</span><span class="mi-label"></span><span class="mi-check" style="margin-left:auto">${selected ? ico("check") : ""}</span>`;
    (b.querySelector(".mi-label") as HTMLElement).textContent = r.name;
    b.addEventListener("click", () => {
      const cur = new Set(branchesFilter);
      if (cur.has(r.fullName)) cur.delete(r.fullName);
      else cur.add(r.fullName);
      branchesFilter = [...cur];
      b.classList.toggle("selected", cur.has(r.fullName));
      (b.querySelector(".mi-check") as HTMLElement).innerHTML = cur.has(r.fullName) ? ico("check") : "";
      allBtn.classList.toggle("selected", branchesFilter.length === 0);
      (allBtn.querySelector(".mi-check") as HTMLElement).innerHTML = branchesFilter.length === 0 ? ico("check") : "";
      scheduleFilterReload();
    });
    return b;
  };
  if (data.localBranches.length) menu.appendChild(el("div", "menu-section", "本地分支"));
  for (const b of data.localBranches) menu.appendChild(makeItem(b, "local"));
  if (data.remoteBranches.length) menu.appendChild(el("div", "menu-section", "远程分支"));
  for (const b of data.remoteBranches) menu.appendChild(makeItem(b, "remote"));
  openPopover(anchor, menu, { align: "end", placement: "bottom", width: 280, className: "gg-branch-popover" });
}

function scheduleFilterReload(): void {
  if (branchReloadTimer) window.clearTimeout(branchReloadTimer);
  branchReloadTimer = window.setTimeout(() => {
    branchReloadTimer = undefined;
    void runRefresh({ resetScroll: true });
  }, 220);
}

function maskUrl(url: string): string {
  if (!url) return "";
  const tail4 = (s: string) => {
    const last = s.split(/[\\/]/).filter(Boolean).pop() || "";
    const ext = last.lastIndexOf(".");
    return (ext > 0 ? last.slice(0, ext) : last).slice(0, 4) + "••••";
  };
  if (/^[a-zA-Z]:[\\/]/.test(url)) return `••••••/${tail4(url)}`;
  if (/^file:\/\//i.test(url)) return `file:///••••••/${tail4(url)}`;
  try {
    const u = new URL(url);
    const tail = u.pathname.split("/").filter(Boolean).slice(-1)[0] || "";
    const user = u.username ? `${u.username}@` : "";
    return `${u.protocol}//${user}${u.hostname}/••••••/${tail.slice(0, 4)}••••`;
  } catch {
    return "•".repeat(Math.min(28, Math.max(12, url.length)));
  }
}

function openRepositorySettings(): void {
  if (!data || !selectedRepo) return;
  const root = data.root;
  const overlay = el("div", "modal-overlay gg-settings-overlay");
  const card = el("div", "modal-card gg-settings-card");
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-modal", "true");
  let closed = false;
  let branchesOpen = false;

  const closeOverlay = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKey, true);
    overlay.classList.add("leaving");
    window.setTimeout(() => overlay.remove(), 130);
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape" && !document.querySelector(".gg-form-overlay")) {
      ev.preventDefault();
      ev.stopPropagation();
      closeOverlay();
    }
  };

  const loadConfig = async () => {
    try {
      repoConfig = await api.gitRepoConfig(root);
    } catch {
      repoConfig = null;
    }
    if (!closed) rebuild();
  };

  const rebuild = () => {
    if (closed) return;
    const st = loadRepoSettings(root);
    const cfg = repoConfig;
    card.replaceChildren();

    const head = el("div", "gg-set-head");
    head.appendChild(el("div", "gg-set-title", "Repository Settings"));
    const closeX = iconBtn("close", "关闭", "gg-d-icon-btn gg-set-close");
    closeX.addEventListener("click", closeOverlay);
    head.appendChild(closeX);
    card.appendChild(head);

    const body = el("div", "gg-set-body scroll");

    /* ---------------- General ---------------- */
    const secGeneral = el("div", "gg-set-section");
    secGeneral.appendChild(el("div", "gg-set-h", "General"));
    const defaultName = selectedRepoEntry()?.name || root.split(/[\\/]/).pop() || root;
    const addTextRow = (label: string, value: string, onEdit: () => void, mono = false) => {
      const row = el("div", "gg-set-row");
      row.appendChild(el("span", "gg-set-k", label));
      const v = el("span", `gg-set-v${mono ? " mono" : ""}`, value);
      v.title = value;
      const edit = iconBtn("edit", "编辑", "gg-set-edit");
      edit.addEventListener("click", onEdit);
      row.append(v, edit);
      return row;
    };
    secGeneral.appendChild(addTextRow("Name:", st.name || defaultName, () => {
      void (async () => {
        const v = await formDialog("仓库名称", "设置仅在本机显示的仓库名称（不会重命名磁盘目录）", [
          { name: "name", label: "Name", value: st.name || defaultName, placeholder: defaultName },
        ], "保存");
        if (!v) return;
        const next = String(v.name || "").trim();
        const cur = loadRepoSettings(root);
        cur.name = next === defaultName ? "" : next;
        saveRepoSettings(root, cur);
        render();
        rebuild();
      })();
    }));
    const initLabel =
      st.initialBranches.length === 0
        ? "Show All"
        : st.initialBranches.length === 1
          ? st.initialBranches[0].replace(/^refs\/(heads|remotes)\//, "")
          : `${st.initialBranches.length} selected`;
    const initRow = addTextRow("Initial Branches:", initLabel, () => {
      branchesOpen = !branchesOpen;
      rebuild();
    });
    secGeneral.appendChild(initRow);
    if (branchesOpen) {
      const picker = el("div", "gg-set-branches");
      const allBtn = el("button", `gg-set-branch-item${st.initialBranches.length === 0 ? " selected" : ""}`);
      allBtn.type = "button";
      allBtn.innerHTML = `<span class="mi-check">${st.initialBranches.length === 0 ? ico("check") : ""}</span><span>Show All（显示全部分支）</span>`;
      allBtn.addEventListener("click", () => {
        const cur = loadRepoSettings(root);
        cur.initialBranches = [];
        saveRepoSettings(root, cur);
        branchesFilter = [];
        void runRefresh({ resetScroll: true });
        rebuild();
      });
      picker.appendChild(allBtn);
      const toggleBranch = (full: string) => {
        const cur = loadRepoSettings(root);
        const set = new Set(cur.initialBranches);
        if (set.has(full)) set.delete(full);
        else set.add(full);
        cur.initialBranches = [...set];
        saveRepoSettings(root, cur);
        branchesFilter = cur.initialBranches.slice();
        void runRefresh({ resetScroll: true });
        rebuild();
      };
      const addGroup = (title: string, refs: GitRef[], kind: string) => {
        if (!refs.length) return;
        picker.appendChild(el("div", "gg-set-branch-group", title));
        for (const r of refs) {
          const sel = st.initialBranches.includes(r.fullName);
          const b = el("button", `gg-set-branch-item${sel ? " selected" : ""}`);
          b.type = "button";
          b.innerHTML = `<span class="mi-check">${sel ? ico("check") : ""}</span><span class="mi-icon">${ico(kind === "remote" ? "globe" : "branch")}</span><span></span>`;
          (b.querySelector("span:last-child") as HTMLElement).textContent = r.name;
          b.addEventListener("click", () => toggleBranch(r.fullName));
          picker.appendChild(b);
        }
      };
      addGroup("本地分支", data?.localBranches || [], "local");
      if (st.showRemoteBranches) addGroup("远程分支", data?.remoteBranches || [], "remote");
      secGeneral.appendChild(picker);
    }
    const checks: Array<{ key: "showStashes" | "showTags" | "includeReflog" | "firstParent"; label: string; hint: string }> = [
      { key: "showStashes", label: "Show Stashes（显示 Stash）", hint: "在图谱中包含 stash 提交" },
      { key: "showTags", label: "Show Tags（显示标签）", hint: "在图谱中包含标签引用" },
      { key: "includeReflog", label: "Include commits only mentioned by reflogs", hint: "包含仅被 reflog 提及的提交（git log 使用 --reflog）" },
      { key: "firstParent", label: "Only follow the first parent of commits", hint: "合并提交只沿第一个父提交回溯历史（git log 使用 --first-parent）" },
    ];
    for (const c of checks) {
      const lbl = el("label", "gg-set-check");
      lbl.title = c.hint;
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = !!st[c.key];
      cb.addEventListener("change", () => {
        updateSettings({ [c.key]: cb.checked } as Partial<RepoSettings>, true);
        rebuild();
      });
      lbl.append(cb, el("span", "", c.label));
      const info = el("span", "gg-set-info");
      info.innerHTML = ico("info");
      info.title = c.hint;
      lbl.appendChild(info);
      secGeneral.appendChild(lbl);
    }
    body.appendChild(secGeneral);

    /* ---------------- User Details ---------------- */
    const secUser = el("div", "gg-set-section");
    secUser.appendChild(el("div", "gg-set-h", "User Details"));
    const addUserRow = (label: string, value: string) => {
      const row = el("div", "gg-set-row");
      row.appendChild(el("span", "gg-set-k", label));
      const v = el("span", `gg-set-v${value ? "" : " muted"}`, value || (cfg ? "未设置" : "读取中…"));
      v.title = value;
      row.appendChild(v);
      return row;
    };
    secUser.appendChild(addUserRow("User Name:", cfg?.userName || ""));
    secUser.appendChild(addUserRow("User Email:", cfg?.userEmail || ""));
    const userActs = el("div", "gg-set-user-acts");
    const editUser = el("button", "gg-set-act-btn");
    editUser.type = "button";
    editUser.innerHTML = `${ico("edit")}<span>Edit</span>`;
    editUser.title = "编辑当前仓库的本地 user.name / user.email";
    editUser.addEventListener("click", () => {
      void (async () => {
        const v = await formDialog("编辑用户信息", "写入当前仓库的本地 Git 配置（git config --local）", [
          { name: "userName", label: "User Name", value: cfg?.localUserName || cfg?.userName || "", placeholder: "Your Name" },
          { name: "userEmail", label: "User Email", value: cfg?.localUserEmail || cfg?.userEmail || "", placeholder: "you@example.com" },
        ], "保存");
        if (!v) return;
        const name = String(v.userName || "").trim();
        const email = String(v.userEmail || "").trim();
        try {
          if (name) await api.gitAction(root, "set_config", { key: "user.name", value: name });
          else if (cfg?.localUserName) await api.gitAction(root, "unset_config", { key: "user.name" });
          if (email) await api.gitAction(root, "set_config", { key: "user.email", value: email });
          else if (cfg?.localUserEmail) await api.gitAction(root, "unset_config", { key: "user.email" });
          toast("已更新用户信息", "success", 1800);
        } catch (err) {
          toast(`更新用户信息失败：${err instanceof Error ? err.message : String(err)}`, "error", 4200);
        }
        await loadConfig();
      })();
    });
    const removeUser = el("button", "gg-set-act-btn");
    removeUser.type = "button";
    removeUser.innerHTML = `${ico("close")}<span>Remove</span>`;
    removeUser.title = "清除当前仓库的本地 user.name / user.email 配置";
    removeUser.addEventListener("click", () => {
      void (async () => {
        const ok = await confirmDialog({
          title: "移除用户信息",
          message: "清除当前仓库本地配置中的 user.name 与 user.email？（全局配置不受影响）",
          confirmText: "移除",
          danger: true,
        });
        if (!ok) return;
        try {
          await api.gitAction(root, "unset_config", { key: "user.name" });
          await api.gitAction(root, "unset_config", { key: "user.email" });
          toast("已清除本地用户信息", "success", 1800);
        } catch (err) {
          toast(`清除失败：${err instanceof Error ? err.message : String(err)}`, "error", 4200);
        }
        await loadConfig();
      })();
    });
    userActs.append(editUser, removeUser);
    secUser.appendChild(userActs);
    body.appendChild(secUser);

    /* ---------------- Remote Configuration ---------------- */
    const secRemote = el("div", "gg-set-section");
    secRemote.appendChild(el("div", "gg-set-h", "Remote Configuration"));
    const table = el("div", "gg-set-remote-table");
    const trHead = el("div", "gg-set-remote-tr head");
    trHead.append(el("span", "c-remote", "Remote"), el("span", "c-url", "URL"), el("span", "c-type", "Type"), el("span", "c-act", "Action"));
    table.appendChild(trHead);
    const remotes = data?.remotes || [];
    for (const r of remotes) {
      (["fetch", "push"] as const).forEach((type) => {
        const url = type === "fetch" ? r.fetchUrl : r.pushUrl || r.fetchUrl;
        const key = `${r.name}:${type}`;
        const revealed = revealedUrls.has(key);
        const tr = el("div", "gg-set-remote-tr");
        const cRemote = el("span", "c-remote");
        if (type === "fetch") {
          const eye = iconBtn("eye", revealed ? "隐藏 URL" : "显示 URL", "gg-set-eye" + (revealed ? " on" : ""));
          eye.addEventListener("click", () => {
            if (revealedUrls.has(key)) revealedUrls.delete(key);
            else revealedUrls.add(key);
            rebuild();
          });
          cRemote.append(eye, el("span", "gg-set-rname", r.name));
        } else {
          cRemote.appendChild(el("span", "gg-set-rname spacer", r.name));
        }
        const cUrl = el("span", "c-url");
        const urlEl = el("span", `gg-set-url${revealed ? " revealed" : ""}`, revealed ? url : maskUrl(url));
        urlEl.title = revealed ? url : "点击左侧眼睛图标显示完整地址";
        urlEl.addEventListener("click", () => void copyText(url, "已复制 URL"));
        cUrl.appendChild(urlEl);
        const cType = el("span", "c-type", type === "fetch" ? "Fetch" : "Push");
        const cAct = el("span", "c-act");
        const copyB = iconBtn("copy", "复制 URL", "gg-file-btn");
        copyB.addEventListener("click", () => void copyText(url, "已复制 URL"));
        const editB = iconBtn("edit", `编辑 ${type === "fetch" ? "Fetch" : "Push"} URL`, "gg-file-btn");
        editB.addEventListener("click", () => void editRemoteUrlDialog(r, type, rebuild));
        cAct.append(copyB, editB);
        if (type === "fetch") {
          const delB = iconBtn("close", "移除远程", "gg-file-btn danger");
          delB.addEventListener("click", () => {
            void (async () => {
              await removeRemote(r.name, rebuild);
            })();
          });
          cAct.appendChild(delB);
        }
        tr.append(cRemote, cUrl, cType, cAct);
        table.appendChild(tr);
      });
    }
    if (!remotes.length) table.appendChild(el("div", "gg-set-remote-empty", "还没有配置任何远程仓库"));
    secRemote.appendChild(table);
    const addRemote = el("button", "gg-set-add-btn");
    addRemote.type = "button";
    addRemote.innerHTML = `${ico("plus")}<span>Add Remote</span>`;
    addRemote.addEventListener("click", () => {
      void (async () => {
        await addRemoteDialog(rebuild);
      })();
    });
    secRemote.appendChild(addRemote);
    body.appendChild(secRemote);

    /* ---------------- Issue Linking ---------------- */
    const secIssue = el("div", "gg-set-section");
    secIssue.appendChild(el("div", "gg-set-h", "Issue Linking"));
    secIssue.appendChild(
      el(
        "div",
        "gg-set-desc",
        "Issue Linking converts issue numbers in commit messages into hyperlinks, that open the issue in your issue tracking system.",
      ),
    );
    for (const l of st.issueLinkings) {
      const row = el("div", "gg-set-issue-row");
      const info = el("div", "gg-set-issue-info");
      info.appendChild(el("div", "gg-set-issue-prefix", l.prefix));
      info.appendChild(el("div", "gg-set-issue-url", l.url));
      const acts = el("div", "gg-set-issue-acts");
      const eb = iconBtn("edit", "编辑 Issue Linking", "gg-file-btn");
      eb.addEventListener("click", () => void editIssueLinkingDialog(root, l, rebuild));
      const db = iconBtn("trash", "删除 Issue Linking", "gg-file-btn danger");
      db.addEventListener("click", () => {
        const cur = loadRepoSettings(root);
        cur.issueLinkings = cur.issueLinkings.filter((x) => !(x.prefix === l.prefix && x.url === l.url));
        saveRepoSettings(root, cur);
        renderDetails();
        rebuild();
      });
      acts.append(eb, db);
      row.append(info, acts);
      secIssue.appendChild(row);
    }
    const addIssue = el("button", "gg-set-add-btn");
    addIssue.type = "button";
    addIssue.innerHTML = `${ico("plus")}<span>Add Issue Linking</span>`;
    addIssue.addEventListener("click", () => void editIssueLinkingDialog(root, null, rebuild));
    secIssue.appendChild(addIssue);
    body.appendChild(secIssue);

    /* ---------------- Pull Request Creation ---------------- */
    const secPr = el("div", "gg-set-section");
    secPr.appendChild(el("div", "gg-set-h", "Pull Request Creation"));
    secPr.appendChild(
      el("div", "gg-set-desc", "启用后可通过 Git Graph 在托管平台打开创建 Pull Request / Merge Request 页面（基于远程仓库地址）。"),
    );
    const providersWrap = el("div", "gg-set-providers");
    for (const p of PR_PROVIDERS) {
      const lbl = el("label", "gg-set-check");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = st.prProviders.includes(p.id);
      cb.addEventListener("change", () => {
        const cur = loadRepoSettings(root);
        const set = new Set(cur.prProviders);
        if (cb.checked) set.add(p.id);
        else set.delete(p.id);
        cur.prProviders = [...set];
        saveRepoSettings(root, cur);
        rebuild();
      });
      lbl.append(cb, el("span", "", p.label));
      providersWrap.appendChild(lbl);
    }
    secPr.appendChild(providersWrap);
    const prBtn = el("button", "gg-set-add-btn");
    prBtn.type = "button";
    prBtn.innerHTML = `${ico("pr")}<span>Create Pull Request…</span>`;
    prBtn.disabled = st.prProviders.length === 0;
    if (!st.prProviders.length) prBtn.title = "请先启用至少一个托管平台";
    prBtn.addEventListener("click", () => {
      closeOverlay();
      void openCreatePrDialog();
    });
    secPr.appendChild(prBtn);
    body.appendChild(secPr);

    card.appendChild(body);
  };

  overlay.addEventListener("pointerdown", (ev) => {
    if (ev.target === overlay) closeOverlay();
  });
  document.addEventListener("keydown", onKey, true);
  overlay.appendChild(card);
  document.getElementById("modal-root")!.appendChild(overlay);
  rebuild();
  void loadConfig();
}

async function editRemoteUrlDialog(r: { name: string; fetchUrl: string; pushUrl: string }, type: "fetch" | "push", onDone: () => void): Promise<void> {
  const v = await formDialog(`编辑远程 ${r.name} · ${type === "fetch" ? "Fetch" : "Push"} URL`, "修改远程仓库地址", [
    { name: "url", label: "URL", value: type === "fetch" ? r.fetchUrl : r.pushUrl || r.fetchUrl },
  ], "保存");
  if (!v) return;
  const url = String(v.url || "").trim();
  if (!url) return;
  const ok = await runAction("remote_set_url", { name: r.name, url, push: type === "push" }, `已更新 ${r.name} 的 ${type === "fetch" ? "Fetch" : "Push"} 地址`);
  if (ok) onDone();
}

async function editIssueLinkingDialog(root: string, existing: IssueLinking | null, onDone: () => void): Promise<void> {
  const v = await formDialog(existing ? "编辑 Issue Linking" : "添加 Issue Linking", "在提交信息中匹配前缀后的编号并生成链接；URL 中可使用 $1 代表匹配到的编号（未包含占位符时自动追加在末尾）", [
    { name: "prefix", label: "Issue Prefix（例如 # 或 JIRA-）", value: existing?.prefix || "#" },
    { name: "url", label: "Issue URL（例如 https://github.com/org/repo/issues/$1）", value: existing?.url || "https://", placeholder: "https://example.com/issues/$1" },
  ], "保存");
  if (!v) return;
  const prefix = String(v.prefix || "").trim();
  const url = String(v.url || "").trim();
  if (!prefix || !/^https?:\/\//i.test(url)) {
    toast("请填写前缀和以 http(s):// 开头的 URL", "info", 2400);
    return;
  }
  const cur = loadRepoSettings(root);
  if (existing) {
    cur.issueLinkings = cur.issueLinkings.map((l) => (l.prefix === existing.prefix && l.url === existing.url ? { prefix, url } : l));
  } else {
    cur.issueLinkings.push({ prefix, url });
  }
  saveRepoSettings(root, cur);
  renderDetails();
  onDone();
}

function parseRemoteForPr(url: string): { provider: string; host: string; owner: string; repo: string } | null {
  if (/^[a-zA-Z]:[\\/]/.test(url) || /^file:/i.test(url)) return null;
  let host = "";
  let path = "";
  const scp = url.match(/^(?:[^@/]+@)?([^:/]+):(.+)$/);
  if (scp && !/^[a-zA-Z]:[\\/]/.test(url)) {
    host = scp[1];
    path = scp[2];
  } else {
    try {
      const u = new URL(url);
      host = u.hostname;
      path = u.pathname;
    } catch {
      return null;
    }
  }
  const segs = path.replace(/^\/+/, "").replace(/\.git$/i, "").split("/").filter(Boolean);
  if (segs.length < 2) return null;
  const repo = segs[segs.length - 1];
  let owner = segs[segs.length - 2];
  let provider = "";
  const h = host.toLowerCase();
  if (h.includes("github")) provider = "github";
  else if (h.includes("gitlab")) provider = "gitlab";
  else if (h.includes("bitbucket")) provider = "bitbucket";
  else if (h.includes("azure") || h.includes("visualstudio")) provider = "azure";
  if (provider === "azure") {
    owner = segs.slice(0, -1).join("/");
  }
  return { provider, host, owner, repo };
}

function buildPrUrl(provider: string, host: string, owner: string, repo: string, base: string, head: string): string {
  const enc = encodeURIComponent;
  const originHost = host === "github.com" || host === "gitlab.com" || host === "bitbucket.org" ? host : host;
  if (provider === "github") {
    return `https://${originHost}/${owner}/${repo}/compare/${enc(base)}...${enc(head)}?expand=1`;
  }
  if (provider === "gitlab") {
    return `https://${originHost}/${owner}/${repo}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${enc(head)}&merge_request%5Btarget_branch%5D=${enc(base)}`;
  }
  if (provider === "bitbucket") {
    return `https://${originHost}/${owner}/${repo}/pull-requests/new?source=${enc(head)}&dest=${enc(base)}`;
  }
  if (provider === "azure") {
    const parts = owner.split("/");
    if (parts.length >= 2) {
      const org = parts[0];
      const project = parts[1];
      return `https://dev.azure.com/${enc(org)}/${enc(project)}/_git/${enc(repo)}/pullrequestcreate?sourceRef=${enc(`refs/heads/${head}`)}&targetRef=${enc(`refs/heads/${base}`)}`;
    }
    return `https://${originHost}/${owner}/_git/${repo}/pullrequestcreate?sourceRef=${enc(`refs/heads/${head}`)}&targetRef=${enc(`refs/heads/${base}`)}`;
  }
  return "";
}

async function openCreatePrDialog(): Promise<void> {
  if (!data || !selectedRepo) return;
  const st = loadRepoSettings(selectedRepo);
  const enabled = PR_PROVIDERS.filter((p) => st.prProviders.includes(p.id));
  if (!enabled.length) {
    toast("请先在 Repository Settings 中启用至少一个 Pull Request 创建平台", "info", 2600);
    return;
  }
  const branches = data.localBranches.map((b) => b.name);
  if (branches.length < 1) {
    toast("当前仓库没有本地分支", "info", 2000);
    return;
  }
  const cur = data.localBranches.find((b) => b.current)?.name || branches[0];
  const remote = data.remotes.find((r) => r.name === "origin") || data.remotes[0];
  if (!remote) {
    toast("当前仓库还没有配置远程仓库", "info", 2200);
    return;
  }
  const parsed = parseRemoteForPr(remote.fetchUrl || remote.pushUrl);
  const providerDefault = parsed && enabled.some((p) => p.id === parsed.provider) ? parsed.provider : enabled[0].id;
  const upstreamBranch = data.localBranches.find((b) => b.name === cur)?.upstream?.split("/").slice(1).join("/");
  const baseDefault = upstreamBranch && branches.includes(upstreamBranch) && upstreamBranch !== cur ? upstreamBranch : branches.find((b) => b !== cur) || cur;
  const v = await formDialog(
    "Create Pull Request",
    `远程：${remote.name} · ${remote.fetchUrl}\n将打开对应平台的创建 Pull Request 页面，由平台完成创建（不会自动推送分支）。${parsed ? "" : "\n注意：当前远程地址不是可识别的托管平台 URL，请先在 Remote Configuration 中修改。"}`,
    [
      { name: "provider", label: "平台", type: "select", value: providerDefault, options: enabled.map((p) => ({ value: p.id, label: p.label })) },
      { name: "base", label: "目标分支（Base）", type: "select", value: baseDefault, options: branches.map((b) => ({ value: b, label: b })) },
      { name: "head", label: "源分支（Compare）", type: "select", value: cur, options: branches.map((b) => ({ value: b, label: b })) },
    ],
    "打开创建页面",
  );
  if (!v) return;
  const provider = String(v.provider || providerDefault);
  const base = String(v.base || baseDefault);
  const head = String(v.head || cur);
  if (base === head) {
    toast("目标分支和源分支不能相同", "info", 2000);
    return;
  }
  if (!parsed) {
    toast("无法从远程地址解析仓库路径，请检查远程 URL", "error", 3000);
    return;
  }
  const url = buildPrUrl(provider, parsed.host, parsed.owner, parsed.repo, base, head);
  if (!url) {
    toast("无法生成 Pull Request 地址", "error", 2600);
    return;
  }
  try {
    await api.openExternalUrl(url);
    toast("已在浏览器中打开创建 Pull Request 页面", "success", 2200);
  } catch (err) {
    toast(`打开浏览器失败：${err instanceof Error ? err.message : String(err)}`, "error", 3200);
  }
}

async function addRemoteDialog(onDone: () => void): Promise<void> {
  const v = await formDialog("添加远程仓库", "添加一个 Git 远程仓库（git remote add）", [
    { name: "name", label: "远程名称", value: "origin", placeholder: "origin" },
    { name: "url", label: "远程地址（URL / 本地路径）", placeholder: "https://github.com/user/repo.git" },
  ], "添加");
  if (!v) return;
  const name = String(v.name || "").trim();
  const url = String(v.url || "").trim();
  if (!name || !url) {
    toast("请填写远程名称和地址", "info", 2000);
    return;
  }
  const ok = await runAction("remote_add", { name, url }, `已添加远程 ${name}`);
  if (ok) onDone();
}

async function removeRemote(name: string, onDone: () => void): Promise<void> {
  const ok = await confirmDialog({
    title: "移除远程仓库",
    message: `从当前仓库移除远程 ${name}？（不会删除远程服务器上的任何内容）`,
    confirmText: "移除",
    danger: true,
  });
  if (!ok) return;
  const done = await runAction("remote_remove", { name }, `已移除远程 ${name}`);
  if (done) onDone();
}

/* ------------------------------------------------------------------ */
/* Keyboard shortcuts                                                  */
/* ------------------------------------------------------------------ */

function onGlobalKeyDown(ev: KeyboardEvent): void {
  if (state.active?.kind !== "git") return;
  if (document.querySelector(".gg-form-overlay, .gg-settings-overlay, .scan-overlay")) return;
  if (document.activeElement && document.activeElement.closest(".gg-sc-msg")) return;
  const ctrl = ev.ctrlKey || ev.metaKey;
  const key = ev.key.toLowerCase();
  const target = ev.target as HTMLElement | null;
  const typing = !!target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);
  if (ctrl && !ev.shiftKey && !ev.altKey && key === "f") {
    ev.preventDefault();
    if (!findOpen) toggleFind(true);
    else {
      findFocus = true;
      findInputEl?.focus();
    }
    return;
  }
  if (ctrl && !ev.shiftKey && !ev.altKey && key === "r") {
    ev.preventDefault();
    void runRefresh();
    return;
  }
  if (typing) return;
  if (ctrl && !ev.shiftKey && !ev.altKey && key === "h") {
    ev.preventDefault();
    scrollToHead();
    return;
  }
  if (ctrl && !ev.altKey && key === "s") {
    ev.preventDefault();
    jumpStash(ev.shiftKey ? -1 : 1);
    return;
  }
  if (ctrl && !ev.altKey && (ev.key === "ArrowUp" || ev.key === "ArrowDown")) {
    ev.preventDefault();
    navigateRelated(ev.key === "ArrowUp" ? "parent" : "child");
    return;
  }
  if ((ev.key === "ArrowUp" || ev.key === "ArrowDown") && !ctrl && !ev.altKey) {
    if (!selectedHash) return;
    ev.preventDefault();
    const idx = rowMetas.findIndex((m) => m.key === selectedHash);
    if (idx < 0) return;
    const next = Math.max(0, Math.min(rowMetas.length - 1, idx + (ev.key === "ArrowDown" ? 1 : -1)));
    if (next !== idx) {
      selectRow(rowMetas[next].key, false);
      scrollRowIntoView(next);
    }
    return;
  }
  if (ev.key === "Escape") {
    if (compareBase) {
      compareBase = null;
      refreshRowHighlights();
      void loadDetails();
    } else if (selectedHash) {
      closeDetails();
    } else if (findOpen) {
      toggleFind(false);
    }
  }
}

function scrollToHead(): void {
  const hash = data?.head.hash;
  if (!hash) return;
  const idx = rowMetas.findIndex((m) => m.key === hash);
  if (idx < 0) {
    toast("当前已加载的提交中没有 HEAD", "info", 1800);
    return;
  }
  selectRow(hash, false);
  if (commitListEl) {
    commitListEl.scrollTop = Math.max(0, rowTop(idx) - commitListEl.clientHeight / 2 + ROW_H / 2);
    renderCommitWindow(true);
  }
}

let stashStep = -1;
function jumpStash(dir: number): void {
  const idxs = rowMetas.map((m, i) => (m.refs.some((r) => r.kind === "stash") ? i : -1)).filter((i) => i >= 0);
  if (!idxs.length) {
    toast("当前已加载的提交中没有 stash", "info", 1800);
    return;
  }
  if (stashStep < 0) stashStep = dir > 0 ? 0 : idxs.length - 1;
  else stashStep = (stashStep + dir + idxs.length) % idxs.length;
  const idx = idxs[stashStep];
  selectRow(rowMetas[idx].key, false);
  if (commitListEl) {
    commitListEl.scrollTop = Math.max(0, rowTop(idx) - commitListEl.clientHeight / 2 + ROW_H / 2);
    renderCommitWindow(true);
  }
}

function navigateRelated(dir: "parent" | "child"): void {
  if (!data || !selectedHash) return;
  const c = data.commits.find((x) => x.hash === selectedHash);
  if (!c) return;
  let target: string | undefined;
  if (dir === "parent") {
    const p = c.parents[0];
    if (p && p !== c.hash) target = p;
  } else {
    const child = data.commits.find((x) => x.parents.includes(c.hash));
    target = child?.hash;
  }
  if (!target) {
    toast(dir === "parent" ? "没有更多父提交（可能需要加载更多）" : "没有找到子提交（可能需要加载更多）", "info", 1800);
    return;
  }
  const idx = rowMetas.findIndex((m) => m.key === target);
  if (idx < 0) return;
  selectRow(target, false);
  scrollRowIntoView(idx);
}

/* Used by external modules if needed */
export function isGitGraphActive(): boolean {
  return state.active?.kind === "git";
}

void emit;
void openGitTab;
void refsByHash;
