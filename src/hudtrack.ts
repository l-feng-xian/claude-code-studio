/* ------------------------------------------------------------------
   HUD state tracking
   ------------------------------------------------------------------
   Feeds SessionRuntime.hud from the live Claude Code stream: running tools,
   subagents, the todo list, run time and token usage. The rules are a port of
   claude-hud's transcript parser (MIT, github.com/jarrodwatts/claude-hud), so
   the HUD under the composer reads the same activity that plugin reports.
   ------------------------------------------------------------------ */
import { emit } from "./state";
import type { HudRateLimits, HudState, HudTodo, SessionRuntime, TokenUsage, ToolBlock } from "./types";

const TOOLS_MAX = 40;
const AGENTS_MAX = 12;
const NAMES_MAX = 24;
const NAME_MAX = 64;
const USAGE_IDS_MAX = 4096;
const INPUT_SEEN_MAX = 2000;
const RECENT_FILES_MAX = 60;
const DEFAULT_CONTEXT_WINDOW = 200_000;
/** Below this much API time an output rate is mostly noise. */
const MIN_API_MS_FOR_SPEED = 500;

const MCP_TOOL = /^mcp__(.+?)__(.+)$/;
const FILE_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit"]);
/** Tracked elsewhere: agents get their own list, the task tools drive the todo list. */
const NOT_A_TOOL = new Set(["Task", "Agent", "TodoWrite", "TaskCreate", "TaskUpdate"]);

/* ----------------------------- small helpers ----------------------------- */

const zeroUsage = (): TokenUsage => ({ input: 0, output: 0, cacheCreate: 0, cacheRead: 0 });

function count(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : 0;
}

function clean(s: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, max);
}

function text(v: unknown): string | undefined {
  return typeof v === "string" ? clean(v, 200) || undefined : undefined;
}

function shortName(v: unknown): string | undefined {
  const t = text(v);
  return t ? t.slice(0, NAME_MAX) : undefined;
}

function cleanModel(v: unknown): string | undefined {
  return typeof v === "string" && v && v !== "<synthetic>" ? clean(v, 80) || undefined : undefined;
}

function addUsage(total: TokenUsage, usage: TokenUsage): void {
  total.input += usage.input;
  total.output += usage.output;
  total.cacheCreate += usage.cacheCreate;
  total.cacheRead += usage.cacheRead;
}

function maxUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: Math.max(a.input, b.input),
    output: Math.max(a.output, b.output),
    cacheCreate: Math.max(a.cacheCreate, b.cacheCreate),
    cacheRead: Math.max(a.cacheRead, b.cacheRead),
  };
}

function addName(list: string[], name: string): void {
  if (list.includes(name)) return;
  list.push(name);
  if (list.length > NAMES_MAX) list.shift();
}

function emitHud(rt: SessionRuntime): void {
  emit("session-hud", { tabId: rt.tabId });
}

/* ----------------------------- tools + agents ----------------------------- */

function reindexTools(h: HudState): void {
  h.toolIndex.clear();
  h.tools.forEach((t, i) => h.toolIndex.set(t.id, i));
}

function reindexAgents(h: HudState): void {
  h.agentIndex.clear();
  h.agents.forEach((a, i) => h.agentIndex.set(a.id, i));
}

/** What a tool acts on, shown next to its name while it runs. */
function toolTarget(name: string, input: Record<string, unknown>): string | undefined {
  switch (name) {
    case "Codex 文件修改":
      return Array.isArray(input.changes) ? text(input.changes[0]?.path) : undefined;
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return text(input.file_path ?? input.path ?? input.notebook_path);
    case "Glob":
    case "Grep":
      return text(input.pattern);
    case "Skill":
      return shortName(input.skill);
    case "Bash": {
      const command = text(input.command)?.replace(/\s+/g, " ");
      if (!command) return undefined;
      // A command line is cut from the end so the program name stays visible.
      return command.length > 30 ? `${command.slice(0, 30).trimEnd()}...` : command;
    }
    default:
      return undefined;
  }
}

/** A tool_use block was seen (its input may still be streaming). */
export function hudToolStart(rt: SessionRuntime, id: string, name: string, at: number): void {
  const h = rt.hud;
  if (h.toolIndex.has(id) || h.agentIndex.has(id)) return;
  if (name === "Task" || name === "Agent") {
    h.agents.push({ id, type: "agent", status: "running", start: at });
    if (h.agents.length > AGENTS_MAX) {
      h.agents.shift();
      for (const [agentId, toolUseId] of h.agentIdToToolUse) {
        if (!h.agents.some((a) => a.id === toolUseId)) h.agentIdToToolUse.delete(agentId);
      }
    }
    reindexAgents(h);
  } else if (!NOT_A_TOOL.has(name)) {
    h.tools.push({ id, name, status: "running", start: at });
    if (h.tools.length > TOOLS_MAX) h.tools.shift();
    reindexTools(h);
  }
  emitHud(rt);
}

function rememberRecentFile(rt: SessionRuntime, name: string, input: Record<string, unknown>): void {
  if (!FILE_TOOLS.has(name)) return;
  const p = text(input.file_path ?? input.path ?? input.notebook_path);
  if (!p) return;
  const list = rt.recentFiles;
  const i = list.lastIndexOf(p);
  if (i >= 0) list.splice(i, 1);
  list.push(p);
  if (list.length > RECENT_FILES_MAX) list.shift();
}

function todoStatus(v: unknown): HudTodo["status"] | null {
  switch (v) {
    case "pending":
    case "not_started":
      return "pending";
    case "in_progress":
    case "running":
      return "in_progress";
    case "completed":
    case "complete":
    case "done":
      return "completed";
    default:
      return null;
  }
}

/** Points each live task id at its todo's new index, or retires it with -1. */
function moveTasks(h: HudState, to: (index: number) => number): void {
  for (const [id, index] of h.taskIndex) {
    if (index >= 0) h.taskIndex.set(id, to(index));
  }
}

/** TodoWrite replaces the list; ids of todos kept by content follow them. */
function replaceTodos(h: HudState, next: HudTodo[]): void {
  const oldByContent = new Map<string, number[]>();
  h.todos.forEach((todo, index) => oldByContent.set(todo.content, [...(oldByContent.get(todo.content) ?? []), index]));
  const moved = new Map<number, number>();
  next.forEach((todo, index) => {
    const old = oldByContent.get(todo.content)?.shift();
    if (old !== undefined) moved.set(old, index);
  });
  h.todos = next;
  moveTasks(h, (index) => moved.get(index) ?? -1);
}

/** TaskUpdate names a task by the id TaskCreate returned, or by its 1-based position. */
function findTask(h: HudState, taskId: unknown): number | null {
  if (typeof taskId !== "string" && typeof taskId !== "number") return null;
  const key = String(taskId);
  const mapped = h.taskIndex.get(key);
  if (mapped !== undefined) return mapped >= 0 ? mapped : null;
  const position = /^\d+$/.test(key) ? Number(key) - 1 : -1;
  return position >= 0 && position < h.todos.length ? position : null;
}

/** A short digest of a tool's input: two 32-bit hashes, so thousands of large inputs cost no memory. */
function inputFingerprint(input: unknown): string {
  let s: string;
  try {
    s = JSON.stringify(input);
  } catch {
    return "";
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x1000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ c, 2246822519) >>> 0;
  }
  return `${s.length}:${h1.toString(36)}${h2.toString(36)}`;
}

/** The tool's input became known: what it targets, which skill / MCP server it uses, todo changes. */
export function hudToolInput(rt: SessionRuntime, tool: ToolBlock, at: number): void {
  const h = rt.hud;
  const raw = tool.input;
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const name = tool.name;
  // The same block arrives twice (end of its stream, then in the complete message): count it once.
  const fingerprint = inputFingerprint(input);
  if (h.inputSeen.get(tool.id) === fingerprint) return;
  h.inputSeen.set(tool.id, fingerprint);
  if (h.inputSeen.size > INPUT_SEEN_MAX) {
    const first = h.inputSeen.keys().next().value;
    if (first !== undefined) h.inputSeen.delete(first);
  }

  const server = MCP_TOOL.exec(name)?.[1];
  if (server) addName(h.mcp, server);
  rememberRecentFile(rt, name, input);

  if (name === "Task" || name === "Agent") {
    const agent = h.agents[h.agentIndex.get(tool.id) ?? -1];
    if (agent) {
      const type = shortName(input.subagent_type);
      if (type) agent.type = type;
      const model = cleanModel(input.model);
      if (model) agent.model = model;
      const description = text(input.description);
      if (description) agent.description = description;
    }
  } else if (name === "Skill") {
    const skill = shortName(input.skill);
    if (skill) addName(h.skills, skill);
  } else if (name === "TodoWrite") {
    if (Array.isArray(input.todos)) {
      replaceTodos(
        h,
        input.todos.flatMap((todo: any) => {
          const content = text(todo?.content);
          const status = todoStatus(todo?.status);
          return content && status ? [{ content, status }] : [];
        }),
      );
    }
  } else if (name === "TaskCreate") {
    const content = text(input.subject) ?? text(input.description);
    // An input that is still streaming has neither: wait for the real one.
    if (content) {
      h.todos.push({ content, status: todoStatus(input.status) ?? "pending" });
      // Claude Code numbers tasks 1, 2, 3… and never reuses a number.
      const numbered = String(h.nextTaskId++);
      const explicit = typeof input.taskId === "string" || typeof input.taskId === "number" ? String(input.taskId) : null;
      for (const id of explicit ? [explicit] : [numbered, tool.id]) {
        if (id) h.taskIndex.set(id, h.todos.length - 1);
      }
    }
  } else if (name === "TaskUpdate") {
    const index = findTask(h, input.taskId);
    if (index !== null) {
      const todo = h.todos[index];
      if (input.status === "deleted") {
        h.todos.splice(index, 1);
        moveTasks(h, (i) => (i === index ? -1 : i > index ? i - 1 : i));
      } else {
        const status = todoStatus(input.status);
        if (status) todo.status = status;
        const content = text(input.subject) ?? text(input.description);
        if (content) todo.content = content;
      }
    }
  } else {
    const entry = h.tools[h.toolIndex.get(tool.id) ?? -1];
    if (entry) {
      const target = toolTarget(name, input);
      if (target) entry.target = target;
    }
  }
  emitHud(rt);
}

/** The tool's result arrived: it is no longer running, and a failed MCP call marks its server. */
export function hudToolResult(rt: SessionRuntime, tool: ToolBlock, msg: any, at: number): void {
  const h = rt.hud;
  const entry = h.tools[h.toolIndex.get(tool.id) ?? -1];
  if (entry) {
    entry.status = tool.isError ? "error" : "done";
    entry.end = at;
    const server = MCP_TOOL.exec(tool.name)?.[1];
    if (server) {
      // A call declined at the permission prompt is an error result that says nothing about the server.
      const rejected = msg?.tool_use_result === "User rejected tool use";
      if (tool.isError && !rejected) addName(h.mcpErrors, server);
      else if (!tool.isError) h.mcpErrors = h.mcpErrors.filter((n) => n !== server);
    }
  }
  const agent = h.agents[h.agentIndex.get(tool.id) ?? -1];
  if (agent) {
    const r = msg?.tool_use_result;
    if (r && typeof r === "object") {
      if (typeof r.agentId === "string" && r.agentId) h.agentIdToToolUse.set(r.agentId, tool.id);
      // resolvedModel is what the subagent actually ran on, so it beats the caller's alias.
      const resolved = cleanModel(r.resolvedModel);
      if (resolved) agent.model = resolved;
      // A background agent keeps running past its launch result, until its completion notice.
      const background = r.isAsync === true || r.status === "async_launched";
      if (!background) {
        agent.status = "done";
        agent.end = at;
      }
    } else {
      agent.status = "done";
      agent.end = at;
    }
  }
  emitHud(rt);
}

/** A background agent finished: its notice names it by tool-use id or task id. */
export function hudTaskNotice(rt: SessionRuntime, msg: any, at: number): void {
  const h = rt.hud;
  const content =
    msg?.origin?.kind === "task-notification" && typeof msg.message?.content === "string"
      ? msg.message.content
      : msg?.type === "queue-operation" && typeof msg.content === "string"
        ? msg.content
        : undefined;
  if (typeof content !== "string") return;
  const taskId = /<task-id>([^<]+)<\/task-id>/.exec(content)?.[1];
  const toolUseId =
    /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(content)?.[1] ?? (taskId ? h.agentIdToToolUse.get(taskId) : undefined);
  const agent = toolUseId ? h.agents[h.agentIndex.get(toolUseId) ?? -1] : undefined;
  if (agent && agent.status === "running") {
    agent.status = "done";
    agent.end = at;
    emitHud(rt);
  }
}

/** Close whatever is still marked running (a failed or stopped task, or the end of a reloaded history). */
export function hudCloseOpenTasks(rt: SessionRuntime, at: number, asError: boolean): void {
  const h = rt.hud;
  let changed = false;
  for (const t of h.tools) {
    if (t.status === "running") {
      t.status = asError ? "error" : "done";
      t.end = at;
      changed = true;
    }
  }
  for (const a of h.agents) {
    if (a.status === "running") {
      a.status = "done";
      a.end = at;
      changed = true;
    }
  }
  if (changed) emitHud(rt);
}

/* ----------------------------- tokens + context ----------------------------- */

/**
 * Usage of one model response. It also keeps the context indicator fed: the
 * context in use is the latest response's prompt, not a running total, and a
 * result message without usage (interrupted, failed) must not blank it.
 */
export function hudAssistantUsage(rt: SessionRuntime, msg: any, at: number): void {
  const raw = msg?.message?.usage;
  if (!raw || typeof raw !== "object") return;
  const h = rt.hud;
  const u: TokenUsage = {
    input: count(raw.input_tokens),
    output: count(raw.output_tokens),
    cacheCreate: count(raw.cache_creation_input_tokens),
    cacheRead: count(raw.cache_read_input_tokens),
  };
  if (h.turnPending) {
    h.turnPending = false;
    h.turnIds.clear();
    h.turnSettled = zeroUsage();
  }
  // A main-conversation request always sends context, so zero is a placeholder
  // (some gateways log one record per block, all but the last with zero usage).
  const contextTokens = u.input + u.cacheCreate + u.cacheRead;
  if (contextTokens > 0) {
    rt.usage.contextUsed = contextTokens + u.output;
    h.lastUsage = u;
    if (!rt.usage.contextWindow) rt.usage.contextWindow = DEFAULT_CONTEXT_WINDOW;
    // A prompt bigger than the assumed window means the model's window is larger (the next
    // size up is 1M), unless a result has already said what it is.
    if (!rt.contextWindowReported && rt.usage.contextUsed > rt.usage.contextWindow) {
      rt.usage.contextWindow = 1_000_000;
    }
  }

  const id = msg?.message?.id;
  if (typeof id === "string" && id && id.length <= 128) {
    h.lastIdlessUsage = undefined;
    const prev = h.usageById.get(id);
    h.usageById.set(id, prev ? maxUsage(prev, u) : u);
    h.turnIds.add(id);
    if (h.usageById.size > USAGE_IDS_MAX) {
      const [oldestId, oldest] = h.usageById.entries().next().value as [string, TokenUsage];
      h.usageById.delete(oldestId);
      addUsage(h.settled, oldest);
      if (h.turnIds.delete(oldestId)) addUsage(h.turnSettled, oldest);
    }
  } else {
    // Without an id, only a different record counts: an identical one right after the last is a duplicate.
    let fingerprint: string;
    try {
      fingerprint = JSON.stringify(u);
    } catch {
      fingerprint = "";
    }
    if (fingerprint !== h.lastIdlessUsage) {
      addUsage(h.settled, u);
      addUsage(h.turnSettled, u);
    }
    h.lastIdlessUsage = fingerprint;
  }
  void at;
  emit("session-meta");
}

/** Every token the session's own requests used (subagents have their own transcripts). */
export function hudSessionTokens(rt: SessionRuntime): TokenUsage {
  const h = rt.hud;
  const total = { ...h.settled };
  for (const u of h.usageById.values()) addUsage(total, u);
  if (h.codexTotal) addUsage(total, h.codexTotal);
  return total;
}

/** Tokens used since the latest prompt. */
export function hudTurnTokens(rt: SessionRuntime): TokenUsage {
  const h = rt.hud;
  if (rt.provider === "codex") {
    const total = h.codexTotal ?? zeroUsage();
    const before = h.codexBeforeTurn ?? total;
    const delta = zeroUsage();
    for (const k of Object.keys(delta) as Array<keyof TokenUsage>) delta[k] = Math.max(0, total[k] - before[k]);
    return delta;
  }
  const total = { ...h.turnSettled };
  for (const id of h.turnIds) {
    const u = h.usageById.get(id);
    if (u) addUsage(total, u);
  }
  return total;
}

/* ----------------------------- turn lifecycle ----------------------------- */

function percentOf(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(100, Math.max(0, Math.round(v))) : null;
}

function epochMs(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v * 1000) : null;
}

export function hudCodexUsage(rt: SessionRuntime, usage: any, history: boolean): void {
  if (!usage?.last) return;
  const h = rt.hud;
  const convert = (raw: any): TokenUsage => {
    const cacheRead = count(raw.cachedInputTokens);
    const cacheCreate = count(raw.cacheWriteInputTokens);
    return { input: Math.max(0, count(raw.inputTokens) - cacheRead - cacheCreate),
      output: count(raw.outputTokens), cacheRead, cacheCreate };
  };
  const last = usage.last;
  h.lastUsage = convert(last);
  if (history) h.codexBeforeTurn = h.codexTotal;
  h.codexTotal = convert(usage.total || last);
  rt.usage.contextUsed = count(last.totalTokens) || count(last.inputTokens) + count(last.outputTokens);
  rt.usage.contextWindow = count(usage.modelContextWindow);
  rt.contextWindowReported = rt.usage.contextWindow > 0;
  emitHud(rt);
}

export function hudCodexLimits(rt: SessionRuntime, limits: any): void {
  const windows = [limits?.primary, limits?.secondary];
  const five = windows.find(w => w?.windowDurationMins === 300);
  const seven = windows.find(w => w?.windowDurationMins === 10080);
  if (!five && !seven) return;
  rt.hud.codexLimits = {
    fiveHour: percentOf(five?.usedPercent), fiveHourResetAt: epochMs(five?.resetsAt),
    sevenDay: percentOf(seven?.usedPercent), sevenDayResetAt: epochMs(seven?.resetsAt),
  };
  emitHud(rt);
}

/** Plan limits when a message carries them (Claude Code's status-line shape). */
function readRateLimits(msg: any): HudRateLimits | null {
  const limits = msg?.rate_limits;
  if (!limits || typeof limits !== "object") return null;
  const five = percentOf(limits.five_hour?.used_percentage);
  const seven = percentOf(limits.seven_day?.used_percentage);
  if (five === null && seven === null) return null;
  return {
    fiveHour: five,
    sevenDay: seven,
    fiveHourResetAt: epochMs(limits.five_hour?.resets_at),
    sevenDayResetAt: epochMs(limits.seven_day?.resets_at),
  };
}

export function hudTurnStart(rt: SessionRuntime): void {
  const h = rt.hud;
  h.speed = null;
  if (rt.provider === "codex") {
    h.codexBeforeTurn = h.codexTotal ?? zeroUsage();
    h.todos = [];
  }
  h.turnStartedAt = Date.now();
  h.turnEndedAt = 0;
  h.turnPending = true;
  emitHud(rt);
}

/** The task ended. `completed` is false when it failed or was stopped. */
export function hudTurnEnd(rt: SessionRuntime, msg: any, completed: boolean): void {
  const h = rt.hud;
  const now = Date.now();
  if (h.turnStartedAt > 0 && !h.turnEndedAt) {
    h.turnEndedAt = now;
    h.totalRunMs += Math.max(0, now - h.turnStartedAt);
    h.turnCount += 1;
  }
  h.turnPending = false;
  const apiMs = count(rt.provider === "codex" ? msg?.duration_ms : msg?.duration_api_ms);
  const output = hudTurnTokens(rt).output;
  if (apiMs >= MIN_API_MS_FOR_SPEED && output > 0) h.speed = output / (apiMs / 1000);
  const limits = readRateLimits(msg);
  if (limits) h.rateLimits = limits;
  // Nothing outlives the task that launched it: a failed or stopped task leaves tools
  // without a result, and closing them keeps none shown as running forever.
  hudCloseOpenTasks(rt, now, !completed);
  emitHud(rt);
}

export function hudCompact(rt: SessionRuntime): void {
  rt.hud.compactions += 1;
  emitHud(rt);
}

/** After a history reload nothing is running, whatever the transcript left open. */
export function hudFinishAfterHistory(rt: SessionRuntime): void {
  const h = rt.hud;
  hudCloseOpenTasks(rt, Date.now(), false);
  if (!rt.running) {
    h.turnEndedAt = h.turnStartedAt || 0;
    h.turnPending = false;
  }
}
