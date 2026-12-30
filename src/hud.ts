/* ------------------------------------------------------------------
   Status HUD
   ------------------------------------------------------------------
   A floating panel in the top-right corner of the transcript, collapsible to a
   small capsule: what is happening in a session at a glance. It brings
   claude-hud's status line (MIT, github.com/jarrodwatts/claude-hud) into the
   app: run time, todo progress, subagents, tools, plan limits, cost, output
   speed and the loaded configuration. Context usage is not repeated here: the
   ring beside the «+» button already shows it.
   ------------------------------------------------------------------ */
import { api } from "./backend";
import { currentProvider } from "./handoff";
import { openGitGraph } from "./gitgraph";
import { ico } from "./icons";
import { hudSessionTokens, hudTurnTokens } from "./hudtrack";
import { providerLabel, getHudSettings, setHudSetting, type HudSettingKey, type HudSettings } from "./settings";
import { activeSessionTab, basename, on, peekRuntime, projectById, scopeKey, sessionCwd, state } from "./state";
import type { GitBriefStatus, HudAgent, HudRateLimits, HudState, HudTool, SessionRuntime, SessionTab } from "./types";
import { openPopover } from "./ui";
import { formatElapsed as fmtElapsed } from "./util";

const GIT_TTL_MS = 60_000;
const ENV_TTL_MS = 5 * 60_000;
const USAGE_FILE_TTL_MS = 30_000;
/** A usage snapshot older than this is ignored, as in claude-hud. */
const USAGE_FRESH_MS = 5 * 60_000;
const FIVE_HOUR_MS = 5 * 3_600_000;
const SEVEN_DAY_MS = 7 * 24 * 3_600_000;
const USAGE_WARN = 75;
const USAGE_CRIT = 90;
/** The weekly bar only appears once it matters, as in claude-hud. */
const SEVEN_DAY_SHOW = 80;

type UsagePace = "normal" | "warning" | "critical";

/* ----------------------------- formatting ----------------------------- */

function fmtK(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(Math.round(n));
}

/** Time until a limit resets, rounded up to minutes: `4m`, `1h 5m`, `2d 3h`. */
function fmtUntil(ms: number): string {
  const mins = Math.ceil(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    return hours % 24 > 0 ? `${days}d ${hours % 24}h` : `${days}d`;
  }
  return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`;
}

function fmtUsd(amount: number): string {
  if (amount >= 1) return `$${amount.toFixed(2)}`;
  if (amount >= 0.1) return `$${amount.toFixed(3)}`;
  return `$${amount.toFixed(4)}`;
}

function clock(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  } catch {
    return "";
  }
}

function cut(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** How fast a limit window is being used, projected to its reset (claude-hud's "usage pace"). */
function usagePace(percent: number | null, resetAt: number | null, windowMs: number, now: number): UsagePace | null {
  if (percent === null || !resetAt) return null;
  const remaining = resetAt - now;
  // No usable rate when the reset is past, or a whole window away (nothing elapsed yet).
  if (!Number.isFinite(remaining) || remaining <= 0 || remaining >= windowMs) return null;
  if (percent < 10) return "normal";
  const projected = percent / ((windowMs - remaining) / windowMs);
  if (projected > 100) return "critical";
  if (projected >= 90) return "warning";
  return "normal";
}

function isPaceAlert(pace: UsagePace | null): boolean {
  return pace === "warning" || pace === "critical";
}

/** `claude-haiku-4-5-20251001` → `haiku-4.5`; aliases and unknown ids pass through. */
function shortModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const id = model.replace(/\[[^\]]*\]$/, "");
  const current = id.match(/^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?(?:-\d{8})?$/i);
  if (current) return `${current[1].toLowerCase()}-${current[2]}${current[3] ? `.${current[3]}` : ""}`;
  const legacy = id.match(/^claude-(\d+)(?:-(\d+))?-(opus|sonnet|haiku)(?:-\d{8})?$/i);
  if (legacy) return `${legacy[3].toLowerCase()}-${legacy[1]}${legacy[2] ? `.${legacy[2]}` : ""}`;
  return id;
}

/* ----------------------------- element helpers ----------------------------- */

function el(tag: "span" | "div" | "button", cls = "", text?: string): HTMLElement {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function quotaClass(pct: number, pace: UsagePace | null): string {
  if (pct >= USAGE_CRIT || pace === "critical") return "is-red";
  if (pct >= USAGE_WARN || pace === "warning") return "is-purple";
  return "is-blue";
}

function bar(pct: number, colorClass: string): HTMLElement {
  const wrap = el("span", `hud-bar ${colorClass}`);
  const fill = el("span", "hud-bar-fill");
  fill.style.width = `${Math.min(100, Math.max(0, pct))}%`;
  wrap.appendChild(fill);
  wrap.setAttribute("aria-hidden", "true");
  return wrap;
}

/* ----------------------------- async facts ----------------------------- */

let gitCache = new Map<string, { at: number; status: GitBriefStatus | null }>();
let pendingGit: string | null = null;
let envCache = new Map<string, { at: number; counts: { claudeMd: number; rules: number; hooks: number } | null }>();
let pendingEnv: string | null = null;
let usageFile: { path: string; at: number; data: HudRateLimits | null } | null = null;
let usageFileBusy = false;

async function fetchGit(cwd: string, key: string): Promise<void> {
  pendingGit = key;
  let status: GitBriefStatus | null = null;
  try {
    status = (await api.gitBriefStatus(cwd)) ?? null;
  } catch {
    status = null;
  }
  gitCache.set(key, { at: Date.now(), status });
  if (pendingGit === key) pendingGit = null;
  schedule();
}

/** The session folder's repository state; undefined while it is still being fetched. */
function gitFor(cwd: string): GitBriefStatus | null | undefined {
  const key = scopeKey(cwd);
  const entry = gitCache.get(key);
  if (entry && Date.now() - entry.at < GIT_TTL_MS) return entry.status;
  if (pendingGit !== key) void fetchGit(cwd, key);
  return entry ? entry.status : undefined;
}

async function fetchEnv(projectPath: string, key: string): Promise<void> {
  pendingEnv = key;
  let counts: { claudeMd: number; rules: number; hooks: number } | null = null;
  try {
    counts = await api.hudConfigCounts(projectPath);
  } catch {
    counts = null;
  }
  envCache.set(key, { at: Date.now(), counts });
  if (pendingEnv === key) pendingEnv = null;
  schedule();
}

function envFor(projectPath: string): { claudeMd: number; rules: number; hooks: number } | null | undefined {
  const key = scopeKey(projectPath);
  const entry = envCache.get(key);
  if (entry && Date.now() - entry.at < ENV_TTL_MS) return entry.counts;
  if (pendingEnv !== key) void fetchEnv(projectPath, key);
  return entry ? entry.counts : undefined;
}

function parseTime(v: unknown): number | null {
  // Epoch seconds or milliseconds, or an ISO-8601 string.
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v > 1e12 ? Math.round(v) : Math.round(v * 1000);
  if (typeof v === "string" && v.trim()) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/** claude-hud's external-usage format: `{ updated_at, five_hour, seven_day, balance_label }`. */
function parseUsageSnapshot(text: unknown, now: number): HudRateLimits | null {
  if (typeof text !== "string") return null;
  try {
    const p = JSON.parse(text);
    const updatedAt = parseTime(p?.updated_at);
    if (updatedAt === null || now - updatedAt > USAGE_FRESH_MS) return null;
    const pct = (v: unknown): number | null =>
      typeof v === "number" && Number.isFinite(v) ? Math.min(100, Math.max(0, Math.round(v))) : null;
    const five = pct(p?.five_hour?.used_percentage);
    const seven = pct(p?.seven_day?.used_percentage);
    const balance = typeof p?.balance_label === "string" && p.balance_label.trim() ? p.balance_label.trim().slice(0, 50) : null;
    if (five === null && seven === null && balance === null) return null;
    return {
      fiveHour: five,
      sevenDay: seven,
      fiveHourResetAt: parseTime(p?.five_hour?.resets_at),
      sevenDayResetAt: parseTime(p?.seven_day?.resets_at),
      balanceLabel: balance,
    };
  } catch {
    return null;
  }
}

async function fetchUsageFile(path: string): Promise<void> {
  usageFileBusy = true;
  let data: HudRateLimits | null = null;
  try {
    const file = await api.readPreview(path, 65_536);
    data = parseUsageSnapshot(file.text, Date.now());
  } catch {
    data = null;
  }
  usageFile = { path, at: Date.now(), data };
  usageFileBusy = false;
  schedule();
}

/** Plan limits: what the stream reported, completed by the external snapshot when one is configured. */
function usageOf(rt: SessionRuntime, s: HudSettings): HudRateLimits | null {
  if (currentProvider(rt) === "codex") return rt.hud.codexLimits ?? null;
  let fromFile: HudRateLimits | null = null;
  if (s.usageFile) {
    const fresh = usageFile && usageFile.path === s.usageFile && Date.now() - usageFile.at < USAGE_FILE_TTL_MS;
    if (fresh) fromFile = usageFile!.data;
    else if (!usageFileBusy) void fetchUsageFile(s.usageFile);
  }
  const fromStream = rt.hud.rateLimits;
  if (!fromStream || !fromFile) return fromStream ?? fromFile;
  return {
    ...fromStream,
    ...(fromFile.balanceLabel != null && { balanceLabel: fromFile.balanceLabel }),
    ...(fromStream.sevenDay === null &&
      fromFile.sevenDay != null && { sevenDay: fromFile.sevenDay, sevenDayResetAt: fromFile.sevenDayResetAt ?? null }),
  };
}

/* ----------------------------- today's cost ----------------------------- */

const LEDGER_KEY = "ccs.hud.costLedger";
let ledgerSum = -1;
let ledgerWrittenAt = 0;

function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Adds the session's spend to today's total and returns it. Each session is
 * counted from what it had already spent when first seen today, so a restart
 * or a lost write cannot double-count or drift (claude-hud's ledger).
 */
function noteDailyCost(tab: SessionTab, total: number): number {
  try {
    const now = Date.now();
    const today = dayKey(now);
    let ledger: { date?: unknown; sessions?: unknown } | null = null;
    try {
      ledger = JSON.parse(localStorage.getItem(LEDGER_KEY) || "null");
    } catch {
      ledger = null;
    }
    if (!ledger || typeof ledger !== "object" || ledger.date !== today || typeof ledger.sessions !== "object" || !ledger.sessions) {
      ledger = { date: today, sessions: {} };
    }
    const sessions = ledger.sessions as Record<string, { baseline: number; total: number; ts: number }>;
    const key = tab.conversationId || tab.id;
    const prev = sessions[key];
    if (!prev) {
      sessions[key] = { baseline: total, total, ts: now };
    } else {
      if (total > prev.total) prev.total = total;
      if (total < prev.baseline) prev.baseline = total;
      prev.ts = now;
    }
    let sum = 0;
    let live = 0;
    for (const [k, entry] of Object.entries(sessions)) {
      if (!entry || typeof entry.total !== "number" || typeof entry.baseline !== "number") {
        delete sessions[k];
        continue;
      }
      // A session idle for two days no longer belongs to a day that can still be today.
      if (now - entry.ts > 48 * 3_600_000) {
        delete sessions[k];
        continue;
      }
      live += 1;
      sum += Math.max(0, entry.total - entry.baseline);
    }
    if (sum !== ledgerSum || now - ledgerWrittenAt > 30_000) {
      localStorage.setItem(LEDGER_KEY, JSON.stringify(ledger));
      ledgerSum = sum;
      ledgerWrittenAt = now;
    }
    void live;
    return sum;
  } catch {
    return 0;
  }
}

/* ----------------------------- panel rows ----------------------------- */

/** Tools, agents and a finished todo list stay in the panel this long after the task ends. */
const ACTIVITY_HOLD_MS = 60_000;
const MAX_AGENTS_SHOWN = 3;
const MAX_DONE_AGENTS_SHOWN = 2;
const MAX_TOOL_COUNTS = 6;

/** When the last task, tool or agent of this session ended (0 if none did yet). */
function lastActivityAt(h: HudState): number {
  let last = h.turnEndedAt || 0;
  for (const t of h.tools) last = Math.max(last, t.end ?? 0);
  for (const a of h.agents) last = Math.max(last, a.end ?? 0);
  return last;
}

function iconSpan(name: string, cls = "hud-svg"): HTMLElement {
  const n = el("span", cls);
  n.innerHTML = ico(name);
  return n;
}

function part(icon: string, tone: string, name: string, nameClass: string, extra?: string): HTMLElement {
  const p = el("span", "hud-part");
  p.append(iconSpan(icon, "hud-svg " + tone), el("span", "hud-name " + nameClass, name));
  if (extra) p.append(el("span", "hud-dim", extra));
  return p;
}

function metric(label: string, value: string, title: string): HTMLElement {
  const cell = el("div", "hud-metric");
  cell.title = title;
  cell.append(el("span", "hud-label", label), el("span", "hud-val hud-mono", value));
  return cell;
}

/** One line of the panel: the matter on the left (cut with an ellipsis), a dim figure on the right. */
function row(cls: string, main: HTMLElement, tail?: string, title?: string): HTMLElement {
  const r = el("div", "hud-row " + cls);
  const m = el("span", "hud-row-main");
  m.appendChild(main);
  r.appendChild(m);
  if (tail) r.appendChild(el("span", "hud-row-tail hud-mono", tail));
  if (title) r.title = title;
  return r;
}

function statusOf(rt: SessionRuntime) {
  if (rt.permissions.some(p => p.state === "pending" || p.state === "submitting")) return "waiting";
  if (rt.running) return "running";
  return rt.error ? "error" : "idle";
}

function statusBadge(rt: SessionRuntime, s: HudSettings): HTMLElement {
  const h = rt.hud;
  const status = statusOf(rt);
  const badge = el("span", "hud-status is-" + status);
  const timed = s.runTime && h.turnStartedAt > 0 && (rt.running || h.turnEndedAt >= h.turnStartedAt);
  const labels = { running: "运行中", waiting: "待确认", idle: timed ? "上次" : "空闲", error: "出错" };
  badge.append(el("span", "hud-dot"), el("span", "hud-state", labels[status]));
  if (timed) {
    const time = el("span", "hud-time hud-mono");
    if (rt.running) time.dataset.from = String(h.turnStartedAt);
    else time.textContent = fmtElapsed(h.turnEndedAt - h.turnStartedAt);
    badge.append(time);
    badge.title = `${rt.running ? "当前" : "上次"}任务开始于 ${clock(h.turnStartedAt)}\n已完成 ${h.turnCount} 个任务，累计运行 ${fmtElapsed(h.totalRunMs)}`;
  }
  return badge;
}

function todoListTitle(todos: HudState["todos"]): string {
  return todos.map((t) => `${t.status === "completed" ? "✓" : t.status === "in_progress" ? "▸" : "·"} ${t.content}`).join("\n");
}

/** `▸ 验证链接解析 (1/3)`, or `✓ 全部完成 (3/3)` for a while after the task that finished it. */
function todoRow(h: HudState, rt: SessionRuntime, now: number): HTMLElement | null {
  const todos = h.todos;
  if (!todos.length) return null;
  const completed = todos.filter((t) => t.status === "completed").length;
  const current = todos.find((t) => t.status === "in_progress");
  // A finished list is old news a minute on; one still open stays until it is picked up again.
  if (!current && (completed < todos.length || !(rt.running || now - lastActivityAt(h) <= ACTIVITY_HOLD_MS))) return null;
  const main = part(current ? "list" : "check", current ? "hud-accent" : "is-green", current?.content ?? "全部完成", "");
  const task = row("hud-todo", main, `${completed}/${todos.length}`, todoListTitle(todos));
  task.append(bar(completed / todos.length * 100, current ? "hud-accent" : "is-green"));
  return task;
}

/** Up to three agents: running ones first, then those that finished in the last minute. */
function shownAgents(agents: HudAgent[], now: number): HudAgent[] {
  const seen = new Set<string>();
  const first = (a: HudAgent): boolean => !seen.has(a.id) && !!seen.add(a.id);
  const running = agents.filter((a) => a.status === "running").filter(first).slice(-MAX_AGENTS_SHOWN);
  const slots = Math.min(MAX_DONE_AGENTS_SHOWN, MAX_AGENTS_SHOWN - running.length);
  const done = agents
    .filter((a) => a.status === "done" && typeof a.end === "number" && a.end <= now && now - a.end <= ACTIVITY_HOLD_MS)
    .filter(first);
  return [...running, ...(slots > 0 ? done.slice(-slots) : [])];
}

/** `◐ Explore: Finding auth code (12s)`. The model is in the tooltip. */
function agentRow(a: HudAgent): HTMLElement {
  const running = a.status === "running";
  const main = part(running ? "fork" : "check", running ? "hud-agent-type" : "is-green",
    cut(a.type, 20) || "agent", "hud-agent-type", a.description);
  const title = [running ? "子代理运行中" : "子代理已完成", a.model ? `模型：${shortModel(a.model) ?? a.model}` : "", a.description ?? ""]
    .filter(Boolean)
    .join("\n");
  if (!running) return row("hud-agent", main, fmtElapsed((a.end ?? Date.now()) - a.start), title);
  const r = row("hud-agent", main, undefined, title);
  const time = el("span", "hud-row-tail hud-mono hud-time");
  time.dataset.from = String(a.start);
  r.appendChild(time);
  return r;
}

/** `mcp__github__search` reads as `github·search`, as the references panel shows it. */
function shortToolName(name: string): string {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? `${m[1]}·${m[2]}` : name;
}

function shortTarget(t: HudTool): string {
  const target = t.target || "";
  if (t.name === "Bash" || t.name === "PowerShell") return cut(target, 34);
  const norm = target.replace(/\\/g, "/");
  if (norm.length <= 34) return norm;
  const file = norm.split("/").pop() || norm;
  return file.length >= 34 ? cut(file, 34) : `.../${file}`;
}

/** One row per running tool, then one row of finished counts: `✓ Write ×1 · ✓ Grep ×3`. */
function toolRows(h: HudState, rt: SessionRuntime, now: number): HTMLElement[] {
  const tools = h.tools;
  if (!tools.length || (!rt.running && now - lastActivityAt(h) > ACTIVITY_HOLD_MS)) return [];
  const rows: HTMLElement[] = [];
  for (const t of tools.filter((x) => x.status === "running").slice(-3)) {
    const main = part("terminal", "hud-cyan", shortToolName(t.name), "hud-cyan", shortTarget(t));
    rows.push(row("hud-tool", main, undefined, [t.name, t.target ?? ""].filter(Boolean).join("\n")));
  }
  const counts = new Map<string, [number, number]>();
  for (const t of tools) {
    if (t.status === "running") continue;
    const entry = counts.get(t.name) ?? [0, 0];
    if (t.status === "done") entry[0] += 1;
    else entry[1] += 1;
    counts.set(t.name, entry);
  }
  if (counts.size) {
    const main = el("span", "hud-part");
    let shown = 0;
    for (const [name, [ok, failed]] of counts) {
      if (shown >= MAX_TOOL_COUNTS) break;
      shown++;
      for (const [count, icon, tone] of [[ok, "check", "is-green"], [failed, "close", "is-red"]] as const) {
        if (!count) continue;
        const chip = part(icon, tone, shortToolName(name), "", "×" + count);
        chip.title = name + (icon === "check" ? " 成功 " : " 失败 ") + count + " 次";
        main.append(chip);
      }
    }
    if (counts.size > MAX_TOOL_COUNTS) main.appendChild(el("span", "hud-dim", ` +${counts.size - MAX_TOOL_COUNTS}`));
    rows.push(row("hud-tools", main));
  }
  return rows;
}

/** An MCP server whose latest call failed is worth a glance even once the tools are gone. */
function mcpErrorRow(h: HudState): HTMLElement | null {
  if (!h.mcpErrors.length) return null;
  const main = part("alert", "is-red", h.mcpErrors.join(", "), "");
  return row("hud-mcp-errors", main, undefined, "最近一次调用出错的 MCP 服务器");
}

/** The session folder and its branch; click opens Git Graph. */
function gitRow(tab: SessionTab): HTMLElement | null {
  const cwd = sessionCwd(tab);
  if (!cwd) return null;
  const st = gitFor(cwd);
  const main = el("span", "hud-part");
  const folder = el("span", "hud-folder");
  folder.append(iconSpan("folder"), el("span", "hud-path", basename(cwd) || cwd));
  main.append(folder);
  if (st === undefined) {
    main.append(el("span", "hud-dim", "…"));
  } else if (st) {
    const branch = el("span", "hud-branch");
    branch.append(iconSpan("branch"), el("span", "hud-name", st.branch));
    if (st.dirty) branch.append(el("span", "hud-dot is-amber"));
    const repo = el("span", "hud-repo");
    repo.append(branch);
    if (st.ahead > 0) repo.append(el("span", "hud-mono hud-cyan", `↑${st.ahead}`));
    if (st.behind > 0) repo.append(el("span", "hud-mono hud-cyan", `↓${st.behind}`));
    main.append(repo);
  }
  const r = row("hud-git", main, undefined, `会话目录：${cwd}`);
  if (st) {
    const lines = [
      `会话目录：${cwd}`,
      `仓库：${st.root}`,
      `分支：${st.branch}${st.detached ? "（游离 HEAD）" : ""}${st.dirty ? "，有未提交的改动" : "，工作区干净"}`,
    ];
    if (st.ahead > 0) lines.push(`领先上游 ${st.ahead} 个提交`);
    if (st.behind > 0) lines.push(`落后上游 ${st.behind} 个提交`);
    lines.push("点击打开 Git Graph");
    r.title = lines.join("\n");
    r.classList.add("is-link");
    r.setAttribute("role", "button");
    r.tabIndex = 0;
    r.addEventListener("click", () => openGitGraph());
    r.addEventListener("keydown", ev => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        r.click();
      }
    });
  }
  return r;
}

function usageRow(rt: SessionRuntime, s: HudSettings): HTMLElement | null {
  const usage = usageOf(rt, s);
  if (!usage) return null;
  const now = Date.now();
  const main = el("span", "hud-part");
  const lines: string[] = ["套餐用量（5 小时滚动窗口与每周窗口）"];
  const addWindow = (label: string, pct: number, resetAt: number | null, windowMs: number): void => {
    const left = resetAt && resetAt > now ? fmtUntil(resetAt - now) : "";
    const pace = s.usagePace ? usagePace(pct, resetAt, windowMs, now) : null;
    const tone = quotaClass(pct, pace);
    const alert = pct < 100 && isPaceAlert(pace);
    const meter = el("span", "hud-meter");
    meter.append(el("span", "hud-label", label), bar(pct, tone),
      el("span", "hud-val hud-mono " + tone, `${alert ? "▲" : ""}${pct}%`));
    if (left) meter.append(el("span", "hud-reset", left + " 后重置"));
    main.append(meter);
    lines.push(`${label}：${pct >= 100 ? "已达到用量上限" : pct + "%"}${left ? "，" + left + " 后重置" : ""}${alert ? "，按当前速度会在重置前用完" : ""}`);
  };
  if (usage.balanceLabel) {
    main.appendChild(el("span", "hud-val", usage.balanceLabel));
    lines.push(`余额：${usage.balanceLabel}`);
  }
  const paceSeven = s.usagePace ? usagePace(usage.sevenDay, usage.sevenDayResetAt, SEVEN_DAY_MS, now) : null;
  // The weekly window only appears once it matters, as in claude-hud.
  const showSeven = usage.sevenDay !== null && (usage.fiveHour === null || usage.sevenDay >= SEVEN_DAY_SHOW || isPaceAlert(paceSeven) || usage.sevenDay === 100);
  if (usage.fiveHour !== null) addWindow("5 小时", usage.fiveHour, usage.fiveHourResetAt, FIVE_HOUR_MS);
  if (showSeven && usage.sevenDay !== null) addWindow("本周", usage.sevenDay, usage.sevenDayResetAt, SEVEN_DAY_MS);
  if (!main.childElementCount) return null;
  return row("hud-usage", main, undefined, lines.join("\n"));
}

function costMetrics(tab: SessionTab, rt: SessionRuntime, s: HudSettings): HTMLElement[] {
  const cost = rt.usage.costUsd;
  if (!(cost > 0)) return [];
  const cells = [metric("会话费用", fmtUsd(cost), "当前会话累计费用（Claude Code 按模型定价估算）")];
  if (s.dailyCost) {
    const today = noteDailyCost(tab, cost);
    if (today > 0) cells.push(metric("今日费用", fmtUsd(today), "今日全部会话的合计费用"));
  }
  return cells;
}

function speedRow(rt: SessionRuntime): HTMLElement | null {
  const speed = rt.hud.speed;
  if (speed === null || !(speed > 0)) return null;
  const basis = rt.provider === "codex" ? "任务总耗时，含工具调用" : "模型响应时间";
  return metric("输出速度", `${speed < 100 ? speed.toFixed(1) : Math.round(speed)} tok/s`, `最近一个任务的平均输出速度（输出 token ÷ ${basis}）`);
}

function tokensRow(rt: SessionRuntime): HTMLElement | null {
  const total = hudSessionTokens(rt);
  const sum = total.input + total.output + total.cacheCreate + total.cacheRead;
  if (!(sum > 0)) return null;
  const turn = hudTurnTokens(rt);
  const turnSum = turn.input + turn.output + turn.cacheCreate + turn.cacheRead;
  const lines = [
    `本会话共 ${sum.toLocaleString("en-US")} tokens`,
    `输入 ${total.input.toLocaleString("en-US")} · 输出 ${total.output.toLocaleString("en-US")} · 缓存 ${(total.cacheCreate + total.cacheRead).toLocaleString("en-US")}`,
  ];
  if (turnSum > 0) lines.push(`上一个任务 ${turnSum.toLocaleString("en-US")} tokens`);
  return metric("词元总量", fmtK(sum), lines.join("\n"));
}

function envRow(tab: SessionTab, rt: SessionRuntime): HTMLElement | null {
  const project = projectById(tab.projectId);
  if (!project) return null;
  const codex = currentProvider(rt) === "codex";
  const counts = codex ? null : envFor(project.path);
  const init = currentProvider(rt) === rt.provider ? rt.init : undefined;
  const parts: Array<[number, string]> = [];
  if (codex && rt.hud.mcp.length) parts.push([rt.hud.mcp.length, "已用 MCP"]);
  if (counts) {
    if (counts.claudeMd > 0) parts.push([counts.claudeMd, "CLAUDE.md"]);
    if (counts.rules > 0) parts.push([counts.rules, "规则"]);
    if (counts.hooks > 0) parts.push([counts.hooks, "钩子"]);
  }
  if (init) {
    if (init.mcpServers.length) parts.push([init.mcpServers.length, "MCP"]);
    if (init.skills.length) parts.push([init.skills.length, "技能"]);
    if (init.agents.length) parts.push([init.agents.length, "子代理"]);
  }
  if (!parts.length) return null;
  const main = el("span", "hud-part");
  for (const [count, label] of parts) {
    const entry = el("span", "hud-entry");
    entry.append(el("span", "hud-val hud-mono", String(count)), el("span", "hud-dim", label));
    main.append(entry);
  }
  const lines: string[] = ["当前会话加载的配置"];
  if (init?.mcpServers.length) lines.push(`MCP：${init.mcpServers.map((m) => (m.status && m.status !== "connected" ? `${m.name}（${m.status}）` : m.name)).join("、")}`);
  if (init?.skills.length) lines.push(`技能：${init.skills.join("、")}`);
  if (init?.agents.length) lines.push(`子代理：${init.agents.join("、")}`);
  if (rt.hud.skills.length) lines.push(`本次会话用过：${rt.hud.skills.join("、")}`);
  if (rt.hud.mcp.length) lines.push(`调用过的 MCP：${rt.hud.mcp.join("、")}`);
  return row("hud-env", main, undefined, lines.join("\n"));
}

/* ----------------------------- the panel ----------------------------- */

let root: HTMLElement | null = null;
let inited = false;
let lastSig = "";
let hudSettings: HudSettings | undefined;
let raf = 0;
let tickTimer: number | undefined;
let runningTabId: string | null = null;

function schedule(): void {
  if (!root || raf || document.hidden) return;
  raf = requestAnimationFrame(() => {
    raf = 0;
    render();
  });
}

function stopTick(): void {
  if (tickTimer !== undefined) {
    window.clearInterval(tickTimer);
    tickTimer = undefined;
  }
}

function iconButton(icon: string, label: string, onClick: () => void): HTMLButtonElement {
  const b = el("button", "hud-btn") as HTMLButtonElement;
  b.type = "button";
  b.title = label;
  b.setAttribute("aria-label", label);
  b.innerHTML = ico(icon);
  b.addEventListener("click", (ev) => {
    ev.stopPropagation();
    onClick();
  });
  return b;
}

/** What the panel must redraw on: everything shown that is not a running clock. */
function signature(tab: SessionTab, rt: SessionRuntime, s: HudSettings, now: number): string {
  const h = rt.hud;
  const u = rt.usage;
  if (s.minimized) {
    if (s.dailyCost && currentProvider(rt) === "claude") noteDailyCost(tab, u.costUsd);
    return JSON.stringify([tab.id, currentProvider(rt), s.minimized, s.runTime, statusOf(rt), rt.running, h.turnStartedAt]);
  }
  const cwd = sessionCwd(tab);
  const project = projectById(tab.projectId);
  const st = cwd && s.git ? gitFor(cwd) : null;
  const codex = currentProvider(rt) === "codex";
  const env = s.env && project && !codex ? envFor(project.path) : null;
  const usage = s.usage ? usageOf(rt, s) : null;
  const active = rt.running || now - lastActivityAt(h) <= ACTIVITY_HOLD_MS;
  return JSON.stringify([
    tab.id, cwd, s, u.costUsd, rt.running, statusOf(rt), active, codex,
    h.turnStartedAt, h.turnEndedAt, h.turnCount, h.totalRunMs, h.speed,
    s.tokens ? [hudSessionTokens(rt), hudTurnTokens(rt)] : null,
    active ? h.tools.map((t) => [t.name, t.target, t.status]) : [],
    active ? shownAgents(h.agents, now).map((a) => [a.id, a.type, a.model, a.description, a.status, a.start, a.end]) : [],
    h.todos.map((t) => [t.content, t.status]),
    rt.init ? [rt.init.mcpServers, rt.init.skills, rt.init.agents] : null,
    h.skills, h.mcp, h.mcpErrors,
    st === undefined ? "loading" : st,
    env === undefined ? "loading" : env,
    usage, usage ? Math.floor(now / 60_000) : null,
    s.dailyCost && !codex ? noteDailyCost(tab, u.costUsd) : 0,
  ]);
}

function buildCapsule(rt: SessionRuntime, s: HudSettings): void {
  const b = el("button", "hud-capsule is-" + statusOf(rt)) as HTMLButtonElement;
  b.type = "button";
  b.title = providerLabel(currentProvider(rt)) + " · 展开状态面板";
  b.setAttribute("aria-label", b.title);
  b.append(iconSpan("activity"));
  if (rt.running && s.runTime && rt.hud.turnStartedAt > 0) {
    const t = el("span", "hud-time hud-mono");
    t.dataset.from = String(rt.hud.turnStartedAt);
    b.append(t);
  }
  b.addEventListener("click", () => setHudSetting("minimized", false));
  root!.append(b);
}

function build(tab: SessionTab, rt: SessionRuntime, s: HudSettings): void {
  if (!root) return;
  const panel = root;
  const provider = currentProvider(rt);
  const h = rt.hud;
  const now = Date.now();
  const previousScroll = panel.dataset.tab === tab.id ? panel.querySelector(".hud-body")?.scrollTop : 0;
  panel.replaceChildren();
  panel.dataset.tab = tab.id;
  panel.dataset.provider = provider;
  panel.classList.toggle("is-min", s.minimized);
  if (s.minimized) {
    buildCapsule(rt, s);
    return;
  }

  const head = el("div", "hud-head");
  const gear = iconButton("sliders", "状态面板设置：选择显示哪些信息", () => openHudMenu(gear));
  const title = el("span", "hud-title", providerLabel(provider));
  title.prepend(iconSpan(provider === "codex" ? "terminal" : "spark"));
  head.append(title, statusBadge(rt, s),
    iconButton("minus", "最小化状态面板", () => setHudSetting("minimized", true)), gear);

  const body = el("div", "hud-body");
  const group = (name: string, items: Array<HTMLElement | null>) => {
    const section = el("div", "hud-group " + name);
    for (const item of items) if (item) section.append(item);
    if (section.childElementCount) body.append(section);
  };
  group("hud-activity", [
    s.todos ? todoRow(h, rt, now) : null,
    ...(s.agents ? shownAgents(h.agents, now).map(agentRow) : []),
    ...(s.tools ? toolRows(h, rt, now) : []),
    mcpErrorRow(h),
  ]);
  group("hud-facts", [
    s.git ? gitRow(tab) : null,
    s.usage ? usageRow(rt, s) : null,
    s.env ? envRow(tab, rt) : null,
  ]);
  group("hud-metrics", [
    ...(s.cost && provider === "claude" ? costMetrics(tab, rt, s) : []),
    s.speed ? speedRow(rt) : null,
    s.tokens ? tokensRow(rt) : null,
  ]);
  panel.append(head, body);
  if (previousScroll) body.scrollTop = previousScroll;
}

/** The panel's width, so the pinned prompt keeps clear of it. */
function syncBox(): void {
  if (!root) return;
  const wrap = root.parentElement;
  if (!wrap) return;
  const w = root.hidden ? 0 : Math.ceil(root.getBoundingClientRect().width);
  // A length, not a number: the pinned prompt does arithmetic with it in calc().
  const value = `${Math.max(0, w)}px`;
  if (wrap.style.getPropertyValue("--hud-w") !== value) wrap.style.setProperty("--hud-w", value);
}

/** The clocks: elapsed time of the running task and of each running agent. */
function updateClocks(): void {
  if (!root) return;
  const now = Date.now();
  root.querySelectorAll<HTMLElement>(".hud-time[data-from]").forEach((n) => {
    n.textContent = fmtElapsed(now - Number(n.dataset.from));
  });
}

function syncTick(rt: SessionRuntime): void {
  const now = Date.now();
  // A clock runs while something is in progress, or until the finished activity fades out.
  const needed =
    rt.running ||
    rt.hud.agents.some((a) => a.status === "running") ||
    (lastActivityAt(rt.hud) > 0 && now - lastActivityAt(rt.hud) <= ACTIVITY_HOLD_MS + 1000);
  if (needed && tickTimer === undefined) {
    tickTimer = window.setInterval(render, 1000);
  } else if (!needed && tickTimer !== undefined) {
    stopTick();
  }
}

function hide(): void {
  if (root) root.hidden = true;
  lastSig = "";
  stopTick();
  syncBox();
}

function render(): void {
  if (!root) return;
  const tab = activeSessionTab();
  const s = hudSettings ??= getHudSettings();
  if (!tab || state.active?.kind !== "session" || !s.enabled) {
    hide();
    return;
  }
  const rt = peekRuntime(tab.id);
  if (!rt) {
    hide();
    return;
  }
  // Branch state changes while Claude works: refresh it once the task is over.
  if (rt.running) runningTabId = tab.id;
  else if (runningTabId === tab.id) {
    runningTabId = null;
    gitCache.clear();
  }
  root.hidden = false;
  const sig = signature(tab, rt, s, Date.now());
  if (sig !== lastSig) {
    lastSig = sig;
    build(tab, rt, s);
  }
  updateClocks();
  syncBox();
  syncTick(rt);
}

/* ----------------------------- settings menu ----------------------------- */

const TOGGLES: Array<{ key: HudSettingKey; label: string; desc: string }> = [
  { key: "runTime", label: "运行时长", desc: "任务运行时实时计时，结束后显示本次任务用时" },
  { key: "todos", label: "任务清单进度", desc: "Codex 计划或 Claude Code 任务的进度与当前事项" },
  { key: "agents", label: "子代理", desc: "正在运行与刚完成的子代理及其耗时" },
  { key: "tools", label: "工具活动", desc: "正在运行的工具与已完成工具的次数" },
  { key: "usage", label: "套餐用量", desc: "显示助手上报的 5 小时与每周限额，Claude Code 也支持外部用量文件" },
  { key: "git", label: "目录与 Git 分支", desc: "会话所在文件夹、当前分支、未提交标记、领先 / 落后上游的提交数" },
  { key: "cost", label: "费用", desc: "Claude Code 上报的当前会话累计费用" },
  { key: "dailyCost", label: "今日费用", desc: "Claude Code 今日合计费用" },
  { key: "speed", label: "输出速度", desc: "最近一个任务的输出 tokens/秒" },
  { key: "tokens", label: "Token 统计", desc: "会话累计 token 数" },
  { key: "env", label: "加载的配置", desc: "CLAUDE.md、规则、钩子、MCP、技能与子代理的数量" },
];

function toggleRow(label: string, desc: string, checked: boolean, onChange: (v: boolean) => void): HTMLElement {
  const row = document.createElement("label");
  row.className = "settings-toggle";
  // The menu shows the labels only; the explanation is the row's tooltip.
  row.title = desc;
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.checked = checked;
  cb.addEventListener("change", () => onChange(cb.checked));
  const texts = document.createElement("span");
  texts.className = "settings-texts";
  const l = document.createElement("span");
  l.className = "settings-label";
  l.textContent = label;
  const d = document.createElement("span");
  d.className = "settings-desc";
  d.textContent = desc;
  texts.append(l, d);
  row.append(cb, texts);
  return row;
}

function labeledRow(label: string, desc: string, control: HTMLElement): HTMLElement {
  const r = document.createElement("div");
  r.className = "settings-toggle";
  r.title = desc;
  const texts = document.createElement("span");
  texts.className = "settings-texts";
  const l = document.createElement("span");
  l.className = "settings-label";
  l.textContent = label;
  const d = document.createElement("span");
  d.className = "settings-desc";
  d.textContent = desc;
  texts.append(l, d);
  r.append(texts, control);
  return r;
}

function openHudMenu(anchor: HTMLElement): void {
  const s = getHudSettings();
  const menu = document.createElement("div");
  menu.className = "menu hud-menu";
  const head = document.createElement("div");
  head.className = "menu-section";
  head.textContent = "状态面板设置";
  menu.appendChild(head);
  menu.appendChild(toggleRow("显示状态面板", "在会话区右上角显示浮动的状态面板", s.enabled, (v) => setHudSetting("enabled", v)));
  const section = (name: string) => {
    menu.append(el("div", "menu-section", name));
    const grid = el("div", "hud-toggle-grid");
    menu.append(grid);
    return grid;
  };
  let grid = section("任务动态");
  for (const t of TOGGLES) {
    if (t.key === "usage") grid = section("会话信息");
    grid.append(toggleRow(t.label, t.desc, s[t.key] as boolean, (v) => setHudSetting(t.key, v)));
  }
  menu.append(el("div", "menu-section", "用量设置"));
  menu.appendChild(toggleRow("用量消耗过快提醒", "按当前消耗速度，限额在重置前就会用完时标出 ▲", s.usagePace, (v) => setHudSetting("usagePace", v)));
  const input = document.createElement("input");
  input.type = "text";
  input.className = "settings-input";
  input.value = s.usageFile;
  input.spellcheck = false;
  input.placeholder = "留空则不读取；例如 D:\\data\\claude-usage.json";
  input.addEventListener("change", () => {
    setHudSetting("usageFile", input.value.trim());
    usageFile = null;
    usageFileBusy = false;
  });
  menu.appendChild(labeledRow("外部用量文件", "中转 / 代理写出的 JSON（claude-hud 格式：updated_at、five_hour、seven_day、balance_label）", input));
  openPopover(anchor, menu, { placement: "bottom", align: "end", width: 330, className: "hud-menu-popover" });
}

/* ----------------------------- init ----------------------------- */

export function initHud(): void {
  if (inited) return;
  inited = true;
  root = document.getElementById("hud");
  if (!root) return;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopTick();
    else schedule();
  });
  on("active", schedule);
  on("tabs", schedule);
  on("session-meta", schedule);
  on("session-hud", schedule);
  on("session-running", schedule);
  on("session-permissions", schedule);
  // Resizing the sidebar can change HUD width without resizing the window.
  new ResizeObserver(syncBox).observe(root);
  window.addEventListener("ccs-setting-changed", (ev) => {
    const key = (ev as CustomEvent).detail?.key;
    if (typeof key === "string" && key.startsWith("hud.")) {
      hudSettings = undefined;
      schedule();
    }
  });
  schedule();
}
