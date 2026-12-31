import { api, type SessionEvent } from "./backend";
import { computeLineDiff } from "./diff";
import {
  hudAssistantUsage,
  hudCodexLimits,
  hudCodexUsage,
  hudCompact,
  hudFinishAfterHistory,
  hudTaskNotice,
  hudToolInput,
  hudToolResult,
  hudToolStart,
  hudTurnEnd,
  hudTurnStart,
} from "./hudtrack";
import { currentProvider, handoff } from "./handoff";
import { providerLabel, getBoolSetting } from "./settings";
import {
  sessionCwd,
  DEFAULT_TITLE,
  IDLE_SLEEP_MS,
  activeSessionTab,
  deleteRuntime,
  deletingSessions,
  managedSessionId,
  emit,
  getRuntime,
  isPathInside,
  isRuntimeBusy,
  peekRuntime,
  projectById,
  relativePath,
  resolveAgainst,
  bindConversation,
  runtimes,
  scheduleSave,
  scopeKey,
  state,
  toast,
  uid,
} from "./state";
import { utf8Length } from "./util";
import type {
  Attachment,
  DocumentBlock,
  ImageBlock,
  InitInfo,
  PermissionItem,
  PermissionMode,
  RewindFilesResult,
  SessionRuntime,
  SessionTab,
  Step,
  StepBlock,
  SubagentState,
  TextBlock,
  ThinkingBlock,
  ToolBlock,
} from "./types";

const MAX_TOOL_RESULT = 60_000;
const MAX_MARKDOWN_TEXT = 80_000;
const MAX_INLINE_IMAGE_CHARS = 420_000;
const MAX_TOOL_INPUT_CHARS = 60_000;
const MAX_RUNTIME_STEPS = 600;
/** How long a result waits for the CLI to pick up a message inserted around the same moment. */
const HELD_RESULT_GRACE_MS = 2000;

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function ts(v: any): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return Date.now();
}

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "");
}

function cap(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n… [输出过长，已截断 ${s.length - max} 个字符]`;
}

function cleanTitle(text: string, max = 46): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t) return DEFAULT_TITLE;
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function isAssistantVisible(step: Step): boolean {
  return step.blocks.length > 0 || !!step.thinkingDurationMs || !!step.error;
}

function trimRuntimeSteps(rt: SessionRuntime): void {
  if (rt.steps.length <= MAX_RUNTIME_STEPS) return;
  const drop = rt.steps.length - MAX_RUNTIME_STEPS;
  const removed = rt.steps.splice(0, drop);
  for (const step of removed) {
    if (step.messageId) rt.stepByMsgId.delete(step.messageId);
    if (step.uuid) rt.byUuid.delete(step.uuid);
    for (const b of step.blocks) {
      if (b.type === "tool_use") {
        const id = (b as ToolBlock).id;
        rt.toolById.delete(id);
        rt.countedTools.delete(id);
        // Subagent trails and HUD input fingerprints of dropped tools are no longer shown.
        rt.subagents.delete(id);
        rt.hud.inputSeen.delete(id);
      }
    }
  }
  rt.historyTruncated = true;
}

function requestRender(rt: SessionRuntime, forceBottom = false): void {
  if (rt.historyLoading && rt.steps.length) return;
  trimRuntimeSteps(rt);
  emit("session-render", { tabId: rt.tabId, forceBottom });
}

function emitRunning(rt: SessionRuntime): void {
  emit("session-running", { tabId: rt.tabId });
}

/**
 * Header / context-chip refresh. Loading a history emits it once per message and a batch
 * of events can emit it many times in one task, so it is coalesced into a single emit
 * after the current synchronous work (microtask) instead of running once per message.
 */
let metaQueued = false;
function emitMeta(): void {
  if (metaQueued) return;
  metaQueued = true;
  queueMicrotask(() => {
    metaQueued = false;
    emit("session-meta");
  });
}

/* ------------------------------------------------------------------ */
/* Step / tool helpers                                                 */
/* ------------------------------------------------------------------ */

function addLocalUserStep(rt: SessionRuntime, text: string, attachments: Attachment[], at = Date.now(), uuid?: string): Step {
  const blocks: StepBlock[] = [];
  if (text) blocks.push({ type: "text", text, done: true });
  for (const a of attachments) {
    if (a.kind === "text" || a.kind === "pdf") {
      const doc: DocumentBlock = {
        type: "document",
        title: a.name,
        mediaType: a.kind === "pdf" ? "application/pdf" : "text/plain",
        size: a.size,
        ...(a.path ? { path: a.path } : {}),
      };
      blocks.push(doc);
    } else {
      blocks.push({ type: "image", mediaType: a.mediaType, data: a.data, name: a.name });
    }
  }
  const step: Step = {
    provider: rt.provider,
    key: `u:${uid()}`,
    kind: "user",
    timestamp: at,
    blocks,
    ...(uuid ? { uuid } : {}),
  };
  rt.steps.push(step);
  if (uuid) rt.byUuid.set(uuid, step);
  return step;
}

/** Tell the transcript view that a user step's state (queued / inserted / done) changed. */
function emitStep(rt: SessionRuntime, step: Step): void {
  emit("session-step", { tabId: rt.tabId, stepKey: step.key });
}

/** The text a user step carries, for putting it back into the composer. */
function stepText(step: Step): string {
  for (const b of step.blocks) {
    if (b.type === "text" && (b as TextBlock).text) return (b as TextBlock).text;
  }
  return "";
}

/**
 * Take back inserted messages the CLI has not picked up yet (the user stopped the task,
 * or the process ended): their bubbles leave the transcript and the text returns to the
 * composer, as the VS Code plugin does with queued messages on Esc.
 */
function takeBackInserts(rt: SessionRuntime, tab: SessionTab): boolean {
  const taken: Step[] = [];
  for (let i = rt.steps.length - 1; i >= 0; i--) {
    const s = rt.steps[i];
    if (s.kind === "user" && s.inserted && s.held) taken.unshift(s);
  }
  if (!taken.length) return false;
  for (const s of taken) {
    const i = rt.steps.indexOf(s);
    if (i >= 0) rt.steps.splice(i, 1);
    if (s.uuid) rt.byUuid.delete(s.uuid);
    const text = stepText(s);
    if (text) tab.draft = tab.draft.trim() ? `${text}\n${tab.draft}` : text;
  }
  rt.steps = rt.steps.filter((s) => !taken.includes(s));
  scheduleSave();
  // takeBack: the composer should show the returned text, not just refresh its state.
  emit("session-draft", { tabId: tab.id, takeBack: true });
  return true;
}

/** A message the CLI refused or discarded: mark the bubble and hand the text back. */
function refuseInsert(rt: SessionRuntime, tab: SessionTab, step: Step): void {
  step.held = false;
  step.inserted = false;
  step.queuedAck = false;
  step.error = true;
  const text = stepText(step);
  if (text && !tab.draft.trim()) {
    tab.draft = text;
    emit("session-draft", { tabId: tab.id, takeBack: true });
  }
  emitStep(rt, step);
  addNotice(rt, "有一条消息未被助手接收，已放回输入框", "error");
  requestRender(rt);
  scheduleSave();
}

function addNotice(rt: SessionRuntime, text: string, kind: "info" | "error" = "info"): void {
  const last = rt.steps[rt.steps.length - 1];
  if (last && last.kind === "notice" && last.meta === "notice" && last.blocks[0]?.type === "text" && (last.blocks[0] as TextBlock).text === text) {
    last.timestamp = Date.now();
    return;
  }
  rt.steps.push({
    key: `n:${uid()}`,
    kind: "notice",
    timestamp: Date.now(),
    error: kind === "error",
    meta: "notice",
    blocks: [{ type: "text", text, done: true }],
  });
}

function ensureAssistantStep(rt: SessionRuntime, msgId: string, model: string | undefined, timestamp: number, fromHistory = false): Step {
  let step = rt.stepByMsgId.get(msgId);
  if (!step) {
    step = {
      provider: rt.provider,
      key: `m:${msgId}`,
      kind: "assistant",
      timestamp,
      blocks: [],
      messageId: msgId,
      model,
      fromHistory,
    };
    rt.stepByMsgId.set(msgId, step);
    rt.steps.push(step);
  }
  return step;
}

function capJsonStrings(v: any, max: number, depth = 0): any {
  if (depth > 6) return v;
  if (typeof v === "string") return v.length > max ? cap(v, max) : v;
  if (Array.isArray(v)) return v.map((x) => capJsonStrings(x, max, depth + 1));
  if (v && typeof v === "object") {
    for (const k of Object.keys(v)) v[k] = capJsonStrings(v[k], max, depth + 1);
    return v;
  }
  return v;
}

function applyToolInput(rt: SessionRuntime, tool: ToolBlock, input: any): void {
  const obj = input && typeof input === "object" ? input : {};
  tool.input = capJsonStrings(obj, MAX_TOOL_INPUT_CHARS);
  tool.partial = false;
  if (tool.status === "preparing") tool.status = "pending";
  countToolStats(rt, tool);
  hudToolInput(rt, tool, Date.now());
}

/* ---- Project files changed by Claude: let the sidebar refresh those folders ---- */

const FILE_WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "NotepadEdit"]);
const pendingFileChanges = new Set<string>();
let fileChangeTimer: number | undefined;

function noteFileToolResult(tool: ToolBlock): void {
  if (tool.isError || !FILE_WRITE_TOOLS.has(tool.name)) return;
  const input = tool.input || {};
  const raw = input.file_path ?? input.path ?? input.notebook_path;
  if (typeof raw !== "string" || !raw.trim()) return;
  pendingFileChanges.add(raw.trim());
  if (fileChangeTimer) window.clearTimeout(fileChangeTimer);
  fileChangeTimer = window.setTimeout(() => {
    fileChangeTimer = undefined;
    const paths = [...pendingFileChanges];
    pendingFileChanges.clear();
    // Refresh the sidebar tree now; a file watcher would not be needed for files Claude writes.
    if (paths.length) emit("files-changed", { paths });
  }, 300);
}

function countToolStats(rt: SessionRuntime, tool: ToolBlock): void {
  if (rt.countedTools.has(tool.id)) return;
  const input = tool.input || {};
  let added = 0;
  let removed = 0;
  if (tool.name === "Edit") {
    const d = computeLineDiff(String(input.old_string ?? ""), String(input.new_string ?? ""));
    added += d.added;
    removed += d.removed;
  } else if (tool.name === "MultiEdit" && Array.isArray(input.edits)) {
    for (const e of input.edits) {
      const d = computeLineDiff(String(e?.old_string ?? ""), String(e?.new_string ?? ""));
      added += d.added;
      removed += d.removed;
    }
  } else if (tool.name === "Write") {
    const text = String(input.content ?? "");
    const lines = text === "" ? 0 : text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;
    added += lines;
  } else if (tool.name === "NotebookEdit") {
    // Cells edited, not lines: the file still belongs in the session changes list.
  } else {
    return;
  }
  rt.countedTools.add(tool.id);
  const path = String(input.file_path ?? input.path ?? input.notebook_path ?? "").trim();
  recordChange(rt, path, added, removed);
}

function recordChange(rt: SessionRuntime, rawPath: string, added: number, removed: number): void {
  if (added || removed) {
    rt.diffs.added += added;
    rt.diffs.removed += removed;
    emitMeta();
  }
  // Per-file record for the "本次会话改动" panel.
  if (rawPath) {
    const key = scopeKey(rawPath);
    const cur = rt.changedFiles.get(key) || { path: rawPath, added: 0, removed: 0, edits: 0, lastAt: 0 };
    cur.path = rawPath;
    cur.added += added;
    cur.removed += removed;
    cur.edits += 1;
    cur.lastAt = Date.now();
    rt.changedFiles.set(key, cur);
  }
}

/* ---- Subagent progress: messages the CLI tags with the Agent / Task tool call that launched them ---- */

function subagentState(rt: SessionRuntime, parentId: string): SubagentState {
  let st = rt.subagents.get(parentId);
  if (!st) {
    st = { tools: [], steps: 0, updatedAt: Date.now() };
    rt.subagents.set(parentId, st);
  }
  return st;
}

function subagentTarget(name: string, input: any): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 120) : undefined);
  if (["Read", "Write", "Edit", "MultiEdit", "NotebookEdit"].includes(name)) return str(input.file_path ?? input.path);
  if (name === "Glob" || name === "Grep") return str(input.pattern);
  if (name === "Bash" || name === "PowerShell") return str(input.command);
  if (name === "Skill") return str(input.skill);
  if (name === "WebFetch") return str(input.url);
  if (name === "WebSearch") return str(input.query);
  return undefined;
}

function collectSubagentAssistant(rt: SessionRuntime, msg: any): void {
  const parentId = String(msg.parent_tool_use_id || "");
  if (!parentId) return;
  if (!rt.subagents.has(parentId) && rt.subagents.size >= 16) return;
  const st = subagentState(rt, parentId);
  st.steps += 1;
  st.updatedAt = Date.now();
  const content = msg.message?.content;
  if (Array.isArray(content)) {
    for (const cb of content) {
      if (!cb || typeof cb !== "object") continue;
      if (cb.type === "tool_use" && cb.id) {
        const id = String(cb.id);
        if (!st.tools.some((t) => t.id === id)) {
          st.tools.push({ id, name: String(cb.name || "Tool"), target: subagentTarget(String(cb.name || ""), cb.input), status: "running" });
          if (st.tools.length > 30) st.tools.splice(0, st.tools.length - 30);
        }
      } else if (cb.type === "text" && typeof cb.text === "string" && cb.text.trim()) {
        st.lastText = cap(cb.text.trim().replace(/\s+/g, " "), 180);
      }
    }
  }
  emit("session-subagent", { tabId: rt.tabId, toolId: parentId });
}

function collectSubagentResult(rt: SessionRuntime, msg: any): void {
  const parentId = String(msg.parent_tool_use_id || "");
  const st = rt.subagents.get(parentId);
  if (!st) return;
  const content = msg.message?.content;
  if (!Array.isArray(content)) return;
  for (const b of content) {
    if (b && b.type === "tool_result" && b.tool_use_id) {
      const t = st.tools.find((x) => x.id === String(b.tool_use_id));
      if (t && t.status === "running") t.status = b.is_error ? "error" : "done";
    }
  }
  st.updatedAt = Date.now();
  emit("session-subagent", { tabId: rt.tabId, toolId: parentId });
}

/* ---- Background tasks: commands and subagents Claude left running ---- */

function backgroundTaskIdFromText(text: string): string | undefined {
  const m = /(?:running in background|moved to the background|backgrounded|后台)[^\n]{0,60}?(?:ID|id)[:：]\s*([A-Za-z0-9_-]+)/.exec(text || "");
  return m ? m[1] : undefined;
}

function trackCodexTask(rt: SessionRuntime, tool: ToolBlock, endedAt?: number): void {
  if (rt.provider !== "codex" || !["Agent", "Bash"].includes(tool.name)) return;
  const agent = tool.name === "Agent";
  const id = tool.id;
  const task = {
    id, toolUseId: id, startAt: tool.startedAt || Date.now(), endAt: endedAt,
    kind: agent ? "agent" : "bash",
    label: String(tool.input?.command || tool.input?.description || tool.input?.subagent_type || tool.name).slice(0, 120),
    detail: agent ? "Codex 子代理操作" : "Codex 命令",
    status: endedAt === undefined ? "running" : tool.isError ? "failed" : "done",
  } as const;
  rt.backgroundTasks.set(id, task);
  if (rt.backgroundTasks.size > 100) {
    for (const [key, item] of rt.backgroundTasks) {
      if (item.status !== "running") { rt.backgroundTasks.delete(key); break; }
    }
  }
  if (!rt.historyLoading) emit("session-tasks", { tabId: rt.tabId });
}

function noteBackgroundTool(rt: SessionRuntime, tool: ToolBlock, msg: any, resultText: string): void {
  const input = tool.input || {};
  const raw = msg?.tool_use_result;
  const r = raw && typeof raw === "object" ? (raw as Record<string, any>) : {};
  const isAgent = tool.name === "Task" || tool.name === "Agent";
  const bg =
    input.run_in_background === true ||
    r.isAsync === true ||
    r.status === "async_launched" ||
    typeof r.backgroundTaskId === "string" ||
    typeof r.background_task_id === "string";
  if (!bg) return;
  const id = String(r.backgroundTaskId || r.background_task_id || r.taskId || r.task_id || r.agentId || (isAgent ? "" : backgroundTaskIdFromText(resultText)) || tool.id);
  const label = isAgent
    ? String(input.description || input.subagent_type || "子代理").replace(/\s+/g, " ").slice(0, 100)
    : String(input.command || input.description || tool.name).replace(/\s+/g, " ").slice(0, 120);
  const existing = rt.backgroundTasks.get(id);
  if (existing) {
    existing.toolUseId = tool.id;
    existing.label = label;
    existing.status = "running";
    existing.endAt = undefined;
  } else {
    rt.backgroundTasks.set(id, {
      id,
      kind: isAgent ? "agent" : "bash",
      toolUseId: tool.id,
      label,
      detail: isAgent ? String(input.subagent_type || "") : tool.name,
      status: "running",
      startAt: tool.startedAt || Date.now(),
    });
  }
  emit("session-tasks");
  emitMeta();
}

function noteTaskNotification(rt: SessionRuntime, msg: any, at: number): void {
  if (!msg || msg.origin?.kind !== "task-notification") return;
  const content = msg.message?.content;
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((b: any) => (b && typeof b.text === "string" ? b.text : "")).join("\n") : "";
  if (!text.includes("<task-notification>")) return;
  const taskId = /<task-id>([^<]+)<\/task-id>/.exec(text)?.[1]?.trim();
  const toolUseId = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(text)?.[1]?.trim();
  const status = (/<status>([^<]*)<\/status>/.exec(text)?.[1] || "").trim().toLowerCase();
  const summary = /<summary>([^<]*)<\/summary>/.exec(text)?.[1]?.trim();
  let task = taskId ? rt.backgroundTasks.get(taskId) : undefined;
  if (!task && (toolUseId || taskId)) {
    for (const t of rt.backgroundTasks.values()) {
      if ((toolUseId && t.toolUseId === toolUseId) || (taskId && (t.toolUseId === taskId || t.id === toolUseId))) {
        task = t;
        break;
      }
    }
  }
  if (!task) return;
  if (taskId && !rt.backgroundTasks.has(taskId)) rt.backgroundTasks.set(taskId, { ...task, id: taskId });
  const failed = /fail|error|kill|cancel|abort/.test(status);
  task.status = failed ? "failed" : "done";
  task.endAt = at;
  if (summary) task.summary = cap(summary, 200);
  emit("session-tasks");
  requestRender(rt);
}

function failRunningBackgroundTasks(rt: SessionRuntime): void {
  let changed = false;
  for (const t of rt.backgroundTasks.values()) {
    if (t.status === "running") {
      t.status = "failed";
      t.endAt = Date.now();
      t.summary = t.summary || "CLI 进程已结束";
      changed = true;
    }
  }
  if (changed) emit("session-tasks");
}

function defaultExpanded(tool: ToolBlock): boolean {
  if (tool.isError) return true;
  const resultLen = tool.result?.length ?? 0;
  if (tool.name === "Bash" || tool.name === "PowerShell") {
    const cmdLen = String((tool.input || {}).command ?? "").length;
    return cmdLen <= 700 && resultLen <= 2200;
  }
  if (tool.name === "Glob" || tool.name === "Grep") return resultLen > 0 && resultLen <= 1400;
  return false;
}

function finalizeToolDisplay(tool: ToolBlock): void {
  if (tool.userToggled) return;
  tool.expanded = defaultExpanded(tool);
}

function extractToolResult(block: any, msg: any): { text: string; images: string[]; isError: boolean } {
  let text = "";
  const images: string[] = [];
  const content = block?.content;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "text" && typeof item.text === "string") {
        parts.push(item.text);
      } else if (item.type === "image" && item.source?.data) {
        const data = String(item.source.data);
        const media = String(item.source.media_type || "image/png");
        if (data.length <= MAX_INLINE_IMAGE_CHARS) {
          images.push(`data:${media};base64,${data}`);
        } else {
          parts.push("[图片输出较大，已省略内嵌预览]");
        }
      }
    }
    text = parts.join("\n");
  } else if (content && typeof content === "object") {
    text = JSON.stringify(content, null, 2);
  }
  if (!text) {
    const meta = msg?.tool_use_result;
    if (meta && typeof meta === "object") {
      if (typeof meta.stdout === "string" && meta.stdout) text = meta.stdout;
      else if (typeof meta.stderr === "string" && meta.stderr) text = meta.stderr;
    }
  }
  text = stripAnsi(text);
  if (text.length > MAX_TOOL_RESULT) text = cap(text, MAX_TOOL_RESULT);
  const isError = block?.is_error === true || msg?.tool_use_result?.is_error === true;
  return { text, images, isError };
}

function attachToolResult(rt: SessionRuntime, msg: any, block: any, fromHistory = false): boolean {
  const id = block?.tool_use_id;
  if (!id) return false;
  const tool = rt.toolById.get(id);
  if (!tool) return false;
  const { text, images, isError } = extractToolResult(block, msg);
  tool.result = text;
  tool.resultImages = images.length ? images : undefined;
  tool.isError = isError;
  tool.status = isError ? "error" : "done";
  if (!tool.result && images.length) tool.result = "";
  finalizeToolDisplay(tool);
  hudToolResult(rt, tool, msg, ts(msg.timestamp));
  if (rt.provider === "codex") trackCodexTask(rt, tool, ts(msg.timestamp));
  else if (!fromHistory) noteBackgroundTool(rt, tool, msg, text);
  if (!isError && tool.name === "Codex 文件修改" && !rt.countedTools.has(id) && Array.isArray(tool.input?.changes)) {
    rt.countedTools.add(id);
    const tab = state.sessionTabs.get(rt.tabId);
    const base = tab && sessionCwd(tab);
    const paths: string[] = [];
    for (const change of tool.input.changes) {
      if (!change?.path) continue;
      const path = base ? resolveAgainst(base, change.path) : change.path;
      const lines = String(change.diff || "").split("\n");
      const kind = change.kind?.type || change.kind;
      const raw = lines.at(-1) === "" ? lines.length - 1 : lines.length;
      const patch = lines.some(l => l.startsWith("@@ "));
      const added = kind === "add" && !patch ? raw : lines.filter(l => l.startsWith("+") && !l.startsWith("+++ ")).length;
      const removed = kind === "delete" && !patch ? raw : lines.filter(l => l.startsWith("-") && !l.startsWith("--- ")).length;
      recordChange(rt, path, added, removed);
      paths.push(path);
    }
    if (!fromHistory && paths.length) emit("files-changed", { paths });
  }
  if (!fromHistory) noteFileToolResult(tool);
  if (tool.permissionId) {
    const item = rt.permissions.find((p) => p.requestId === tool.permissionId);
    if (item && item.state === "pending") {
      item.state = "resolved";
      item.resolution = isError ? "denied" : "allowed";
    }
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Streaming + complete assistant messages                             */
/* ------------------------------------------------------------------ */

function handleStreamEvent(rt: SessionRuntime, ev: any): void {
  if (!ev || typeof ev !== "object") return;
  switch (ev.type) {
    case "message_start": {
      const msg = ev.message || {};
      const msgId = msg.id || `live-${++rt.counter}`;
      const step = ensureAssistantStep(rt, msgId, msg.model, Date.now());
      step.streaming = true;
      rt.live = {
        msgId,
        model: msg.model,
        step,
        blocks: new Map(),
        toolBufs: new Map(),
      };
      break;
    }
    case "content_block_start": {
      if (!rt.live) return;
      const live = rt.live;
      const idx = Number(ev.index ?? 0);
      const cb = ev.content_block || {};
      if (cb.type === "text") {
        const block: TextBlock = { type: "text", text: cb.text || "", done: false };
        live.step.blocks.push(block);
        live.step.streaming = true;
        live.blocks.set(idx, { type: "text", block });
        requestRender(rt);
      } else if (cb.type === "thinking") {
        const initial = typeof cb.thinking === "string" ? cb.thinking : "";
        let block: ThinkingBlock | null = null;
        if (initial) {
          block = { type: "thinking", text: initial, done: false };
          live.step.blocks.push(block);
          requestRender(rt);
        }
        live.blocks.set(idx, { type: "thinking", block });
      } else if (cb.type === "tool_use") {
        const id = String(cb.id || `tool-${++rt.counter}`);
        const existing = rt.toolById.get(id);
        let block: ToolBlock;
        if (existing) {
          block = existing;
        } else {
          block = {
            type: "tool_use",
            id,
            name: String(cb.name || "Tool"),
            input: {},
            partial: true,
            status: "preparing",
            expanded: true,
            startedAt: Date.now(),
          };
          live.step.blocks.push(block);
          rt.toolById.set(id, block);
          hudToolStart(rt, id, block.name, block.startedAt);
        }
        live.blocks.set(idx, { type: "tool_use", block });
        live.toolBufs.set(idx, { id, name: block.name, json: "", block });
        requestRender(rt);
      }
      break;
    }
    case "content_block_delta": {
      if (!rt.live) return;
      const live = rt.live;
      const idx = Number(ev.index ?? 0);
      const delta = ev.delta || {};
      const entry = live.blocks.get(idx);
      if (!entry) return;
      if (delta.type === "text_delta" && entry.type === "text" && entry.block) {
        const block = entry.block as TextBlock;
        block.text += delta.text || "";
        live.step.streaming = true;
        emit("session-stream", { tabId: rt.tabId, stepKey: live.step.key, block });
      } else if (delta.type === "thinking_delta" && entry.type === "thinking") {
        let created = false;
        if (!entry.block) {
          const block: ThinkingBlock = { type: "thinking", text: "", done: false };
          entry.block = block;
          live.step.blocks.push(block);
          created = true;
        }
        const block = entry.block as ThinkingBlock;
        block.text += delta.thinking || "";
        live.step.streaming = true;
        if (created) requestRender(rt);
        else emit("session-stream", { tabId: rt.tabId, stepKey: live.step.key, block });
      } else if (delta.type === "input_json_delta") {
        const buf = live.toolBufs.get(idx);
        if (buf) buf.json += delta.partial_json || "";
      }
      break;
    }
    case "content_block_stop": {
      if (!rt.live) return;
      const live = rt.live;
      const idx = Number(ev.index ?? 0);
      const buf = live.toolBufs.get(idx);
      if (buf) {
        let parsed: any = {};
        try {
          parsed = buf.json ? JSON.parse(buf.json) : {};
        } catch {
          parsed = {};
        }
        applyToolInput(rt, buf.block, parsed);
        buf.json = "";
        requestRender(rt);
      }
      break;
    }
    case "message_stop": {
      if (!rt.live) break;
      const live = rt.live;
      for (const entry of live.blocks.values()) {
        if (entry.block && entry.type !== "tool_use") {
          (entry.block as TextBlock | ThinkingBlock).done = true;
        }
      }
      const step = live.step;
      step.streaming = false;
      if (!isAssistantVisible(step)) {
        const i = rt.steps.indexOf(step);
        if (i >= 0) rt.steps.splice(i, 1);
        rt.stepByMsgId.delete(step.messageId || "");
      } else {
        requestRender(rt);
      }
      break;
    }
    case "error": {
      const message = ev.error?.message || ev.message || "模型流式输出出错";
      rt.error = String(message);
      toast(`Claude 输出出错：${rt.error}`, "error");
      break;
    }
    default:
      break;
  }
}

function handleAssistantComplete(rt: SessionRuntime, msg: any, fromHistory: boolean): void {
  if (msg.parent_tool_use_id) return;
  const message = msg.message || {};
  const msgId = String(message.id || msg.uuid || `m-${++rt.counter}`);
  const step = ensureAssistantStep(rt, msgId, message.model, ts(msg.timestamp), fromHistory);
  if (message.model && !step.model) step.model = message.model;
  const thinkingDuration = msg.thinking_duration_ms ?? msg.thinkingDurationMs;
  if (typeof thinkingDuration === "number") {
    step.thinkingDurationMs = Math.max(step.thinkingDurationMs || 0, thinkingDuration);
  }
  let content = message.content;
  if (typeof content === "string") content = [{ type: "text", text: content }];
  if (!Array.isArray(content)) content = [];

  let structural = false;
  for (const cb of content) {
    if (!cb || typeof cb !== "object") continue;
    if (cb.type === "thinking") {
      const text = typeof cb.thinking === "string" ? cb.thinking : "";
      if (!text.trim()) continue;
      const pending = step.blocks.find((b) => b.type === "thinking" && !b.done) as ThinkingBlock | undefined;
      if (pending) {
        pending.text = text;
        pending.done = true;
      } else {
        const dup = step.blocks.some((b) => b.type === "thinking" && b.done && (b as ThinkingBlock).text === text);
        if (!dup) step.blocks.push({ type: "thinking", text, done: true } as ThinkingBlock);
      }
      structural = true;
    } else if (cb.type === "text") {
      const text = typeof cb.text === "string" ? cb.text : "";
      if (!text) continue;
      const pending = step.blocks.find((b) => b.type === "text" && !b.done) as TextBlock | undefined;
      if (pending) {
        pending.text = cap(text, MAX_MARKDOWN_TEXT);
        pending.done = true;
      } else {
        const dup = step.blocks.some((b) => b.type === "text" && b.done && (b as TextBlock).text === text);
        if (!dup) step.blocks.push({ type: "text", text: cap(text, MAX_MARKDOWN_TEXT), done: true } as TextBlock);
      }
      structural = true;
    } else if (cb.type === "tool_use") {
      const id = String(cb.id || `tool-${++rt.counter}`);
      const input = capJsonStrings(cb.input && typeof cb.input === "object" ? cb.input : {}, MAX_TOOL_INPUT_CHARS);
      const existing = rt.toolById.get(id);
      if (existing) {
        existing.name = String(cb.name || existing.name);
        existing.input = input;
        existing.partial = false;
        if (existing.status === "preparing") existing.status = "pending";
        countToolStats(rt, existing);
      } else {
        const tool: ToolBlock = {
          type: "tool_use",
          id,
          name: String(cb.name || "Tool"),
          input,
          status: "pending",
          expanded: true,
          startedAt: ts(msg.timestamp),
        };
        step.blocks.push(tool);
        rt.toolById.set(id, tool);
        countToolStats(rt, tool);
        hudToolStart(rt, id, tool.name, tool.startedAt);
      }
      const activeTool = existing ?? rt.toolById.get(id)!;
      hudToolInput(rt, activeTool, ts(msg.timestamp));
      if (!fromHistory) trackCodexTask(rt, activeTool);
      structural = true;
    }
  }
  // In history every transcript line is a complete block, so the step is never "streaming".
  step.streaming = false;
  if (structural) requestRender(rt);
  hudAssistantUsage(rt, msg, ts(msg.timestamp));
}

/* ------------------------------------------------------------------ */
/* User messages, history loading                                      */
/* ------------------------------------------------------------------ */

function isSyntheticPrompt(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (/^<(?:ccs-history|system-reminder|command-name|command-message|command-args|local-command-|task-notification|environment_context|turn_aborted|ide_opened_file|ide_selection)/.test(t) || t.startsWith("Caveat:")) return true;
  if (t.startsWith("[Request interrupted")) return true;
  return false;
}

/** A transcript "document" block (text or PDF) reduced to what a history chip needs. */
function historyDocumentBlock(block: any): DocumentBlock | null {
  const rawTitle = typeof block?.title === "string" ? block.title.trim() : "";
  const src = block?.source;
  if (!src || typeof src !== "object") {
    // Compact form emitted by the Rust transcript loader: { type, title, media_type, size }.
    const media = String(block?.media_type || "");
    if (media !== "text/plain" && media !== "application/pdf") return null;
    return {
      type: "document",
      title: rawTitle || (media === "application/pdf" ? "document.pdf" : "text.txt"),
      mediaType: media,
      size: typeof block.size === "number" ? block.size : 0,
    };
  }
  const media = String(src.media_type || "");
  if (src.type === "text" && media === "text/plain") {
    const text = typeof src.data === "string" ? src.data : "";
    const doc: DocumentBlock = {
      type: "document",
      title: rawTitle || "text.txt",
      mediaType: "text/plain",
      size: typeof src.bytes === "number" ? src.bytes : utf8Length(text),
    };
    return doc;
  }
  if (src.type === "base64" && media === "application/pdf" && typeof src.data === "string") {
    const doc: DocumentBlock = {
      type: "document",
      title: rawTitle || "document.pdf",
      mediaType: "application/pdf",
      size: Math.floor((src.data.length * 3) / 4),
    };
    return doc;
  }
  return null;
}

function handleUserMessage(rt: SessionRuntime, msg: any, fromHistory: boolean): void {
  if (msg.parent_tool_use_id) return;
  // With --replay-user-messages the CLI echoes each user message once it has taken it up.
  if (!fromHistory && handleReplayUser(rt, msg)) return;
  hudTaskNotice(rt, msg, ts(msg.timestamp));
  if (!fromHistory) noteTaskNotification(rt, msg, ts(msg.timestamp));
  const message = msg.message || {};
  const content = message.content;
  let touchedTools = false;
  const historyBlocks: StepBlock[] = [];

  if (typeof content === "string") {
    if (fromHistory && !isSyntheticPrompt(content)) {
      historyBlocks.push({ type: "text", text: cap(content, MAX_MARKDOWN_TEXT), done: true });
    }
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "tool_result") {
        if (attachToolResult(rt, msg, block, fromHistory)) touchedTools = true;
      } else if (fromHistory && block.type === "text") {
        const text = String(block.text || "");
        if (!isSyntheticPrompt(text)) {
          historyBlocks.push({ type: "text", text: cap(text, MAX_MARKDOWN_TEXT), done: true });
        }
      } else if (fromHistory && block.type === "image" && block.source?.data) {
        const data = String(block.source.data);
        if (data.length <= MAX_INLINE_IMAGE_CHARS) {
          const img: ImageBlock = {
            type: "image",
            mediaType: String(block.source.media_type || "image/png"),
            data,
          };
          historyBlocks.push(img);
        }
      } else if (fromHistory && block.type === "document") {
        // File attachments are stored in the transcript as "document" blocks. History only needs
        // the chip (name, type, size): the content itself is never re-rendered or re-sent.
        const doc = historyDocumentBlock(block);
        if (doc) historyBlocks.push(doc);
      }
    }
  }

  if (fromHistory && historyBlocks.length) {
    rt.steps.push({
      provider: rt.provider,
      key: `u:${msg.uuid || uid()}`,
      kind: "user",
      timestamp: ts(msg.timestamp),
      blocks: historyBlocks,
      fromHistory: true,
      // The transcript's own id, so this message can be anchored for rewind / fork.
      ...(typeof msg.uuid === "string" && msg.uuid ? { uuid: msg.uuid } : {}),
    });
  }
  if (touchedTools || historyBlocks.length) requestRender(rt);
}

function addToolFromHistory(rt: SessionRuntime, msg: any): void {
  // Tool results are always attached through handleUserMessage.
  void msg;
}

/* ------------------------------------------------------------------ */
/* Init / result / control messages                                    */
/* ------------------------------------------------------------------ */

function strings(v: any): string[] {
  return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
}

function restoreLaunch(rt: SessionRuntime, tab: SessionTab): void {
  const pending = rt.pendingLaunch;
  if (!pending) return;
  rt.pendingLaunch = undefined;
  rt.steps = rt.steps.filter(step => step.uuid !== pending.uuid);
  rt.byUuid.delete(pending.uuid);
  tab.draft = [pending.text, tab.draft].filter(Boolean).join("\n");
  tab.attachments = [...pending.attachments, ...tab.attachments];
  tab.contextFiles = [...new Set([...pending.contextFiles, ...tab.contextFiles])];
  scheduleSave();
  emit("session-draft", { tabId: tab.id, takeBack: true });
}

function handleInit(rt: SessionRuntime, tab: SessionTab, msg: any): void {
  const info: InitInfo = {
    sessionId: String(msg.session_id || ""),
    model: String(msg.model || ""),
    permissionMode: String(msg.permissionMode || ""),
    tools: strings(msg.tools),
    slashCommands: strings(msg.slash_commands),
    mcpServers: Array.isArray(msg.mcp_servers)
      ? msg.mcp_servers.map((m: any) => ({ name: String(m?.name || ""), status: String(m?.status || ""), source: m?.source }))
      : [],
    version: String(msg.claude_code_version || ""),
    cwd: String(msg.cwd || ""),
    skills: strings(msg.skills),
    agents: strings(msg.agents),
    capabilities: strings(msg.capabilities),
  };
  rt.init = info;
  rt.pendingLaunch = undefined;
  if (rt.provider === "codex") {
    rt.sendReady = true;
    flushPendingInserts(tab, rt);
  }
  rt.processAlive = true;
  rt.sleeping = false;
  // The CLI starts in the mode it was launched with (or one it chose itself, e.g. it may refuse
  // bypassPermissions): its report is what the session really runs in.
  noteCliMode(rt, msg.permissionMode);
  if (info.sessionId) {
    if (rt.provider === "claude") rt.hasClaude = true;
    bindConversation(tab, info.sessionId);
  }
  rt.historyLoaded = true;
  if (info.model) rt.effectiveModel = info.model;
  tab.updatedAt = Date.now();
  scheduleSave();
  emit("tabs");
  emitMeta();
  emit("sessions-refresh");
  requestRender(rt);
}

/** The context window of the model the session is talking to, from a result's `modelUsage`. */
function contextWindowFor(modelUsage: any, rt: SessionRuntime): number | undefined {
  if (!modelUsage || typeof modelUsage !== "object") return undefined;
  const want = String(rt.effectiveModel || lastStepModel(rt) || "").toLowerCase();
  let largest: number | undefined;
  for (const [key, val] of Object.entries<any>(modelUsage)) {
    const win = val && typeof val.contextWindow === "number" ? val.contextWindow : 0;
    if (!(win > 0)) continue;
    // modelUsage can list a small helper model beside the main one: the main model's window wins.
    if (want && key.toLowerCase() === want) return win;
    if (!largest || win > largest) largest = win;
  }
  return largest;
}

/** A reopened session starts from the context window its last result reported. */
function restoreContextWindow(tab: SessionTab, rt: SessionRuntime): void {
  if (currentProvider(rt) === "codex") return;
  const saved = tab.contextWindow;
  if (rt.contextWindowReported || !saved || saved <= 0) return;
  rt.usage.contextWindow = saved;
  rt.contextWindowReported = true;
}

function lastStepModel(rt: SessionRuntime): string | undefined {
  for (let i = rt.steps.length - 1; i >= 0; i--) {
    const step = rt.steps[i];
    if (step.kind === "assistant" && step.model) return step.model;
  }
  return undefined;
}

function handleResult(rt: SessionRuntime, tab: SessionTab, msg: any): void {
  if (rt.provider === "codex") {
    rt.compactRequested = false;
    failRunningBackgroundTasks(rt);
  }
  const success = msg.subtype === "success" && !msg.is_error;
  if (!success) restoreLaunch(rt, tab);
  else rt.pendingLaunch = undefined;
  const wasStopped = rt.stopRequested;
  // User messages this result belongs to.
  const answered = new Set<string>();
  if (typeof msg.user_message_uuid === "string") answered.add(msg.user_message_uuid);
  if (Array.isArray(msg.user_message_uuids)) for (const u of msg.user_message_uuids) if (typeof u === "string") answered.add(u);
  const held = rt.steps.filter((s) => s.kind === "user" && s.inserted && s.held && s.uuid && !answered.has(s.uuid));
  const usage = rt.usage;
  // The context in use is tracked from the assistant messages (hudAssistantUsage).
  // The result's own `usage` is a running total for the whole turn, and empty when a
  // task fails or is interrupted, so it must not overwrite the context indicator. It is
  // only the fallback for a gateway that reports usage on the result alone.
  const win = contextWindowFor(msg.modelUsage, rt);
  if (win) {
    usage.contextWindow = win;
    rt.contextWindowReported = true;
    if (tab.contextWindow !== win) {
      tab.contextWindow = win;
      scheduleSave();
    }
  }
  if (rt.provider !== "codex" && !usage.contextWindow) usage.contextWindow = 200_000;
  if (!(usage.contextUsed > 0)) {
    const u = msg.usage || {};
    const sum =
      Number(u.input_tokens || 0) +
      Number(u.output_tokens || 0) +
      Number(u.cache_read_input_tokens || 0) +
      Number(u.cache_creation_input_tokens || 0);
    if (sum > 0) usage.contextUsed = sum;
  }
  if (typeof msg.total_cost_usd === "number") usage.costUsd += msg.total_cost_usd;
  if (typeof msg.duration_ms === "number") usage.durationMs += msg.duration_ms;
  if (typeof msg.num_turns === "number") usage.turns += msg.num_turns;
  rt.lastResultAt = Date.now();

  // A message inserted while Claude was working that has not been answered by this result yet
  // belongs to the next turn: the CLI ends the current turn with this result and goes on to the
  // inserted message right away (its lifecycle / replay events can arrive a moment after the
  // result, or the message was already acknowledged as "queued"). Keep the task running — no
  // "done", no notification — until that turn's own result arrives. Only if the CLI never takes
  // the message up within a short grace period does the turn really end here.
  if (!wasStopped && held.length) {
    for (const s of rt.steps) {
      if (s.kind === "user" && s.uuid && answered.has(s.uuid) && (s.inserted || s.held || s.queuedAck)) {
        s.inserted = false;
        s.held = false;
        s.queuedAck = false;
        emitStep(rt, s);
      }
    }
    tab.updatedAt = Date.now();
    scheduleSave();
    emitMeta();
    rt.deferredResult = { msg, success };
    if (rt.resultHoldTimer) window.clearTimeout(rt.resultHoldTimer);
    rt.resultHoldTimer = window.setTimeout(() => {
      rt.resultHoldTimer = undefined;
      if (!rt.running || rt.live) return;
      const stuck = rt.steps.filter((s) => s.kind === "user" && s.inserted && s.held && !s.queuedAck);
      if (!stuck.length) return;
      // A message the CLI has already taken up (no longer "held") is running its turn now.
      const takenOver = rt.steps.some((s) => s.kind === "user" && s.inserted && !s.held);
      for (const s of stuck) refuseInsert(rt, tab, s);
      if (takenOver) return;
      // The CLI ignored the inserted message(s): the turn ended with the deferred result.
      const deferred = rt.deferredResult || {
        msg: { subtype: "success", is_error: false, uuid: `held-${Date.now()}` },
        success: true,
      };
      finishTurn(rt, tab, deferred.msg, deferred.success, false);
    }, HELD_RESULT_GRACE_MS);
    return;
  }

  finishTurn(rt, tab, msg, success, wasStopped);
}

/** Ends a turn once its result is final: status UI, completion notice, idle-sleep timer. */
function finishTurn(rt: SessionRuntime, tab: SessionTab, msg: any, success: boolean, wasStopped: boolean): void {
  if (rt.resultHoldTimer) {
    window.clearTimeout(rt.resultHoldTimer);
    rt.resultHoldTimer = undefined;
  }
  rt.deferredResult = null;
  rt.running = false;
  rt.sleeping = false;
  rt.live = undefined;
  rt.statusText = undefined;
  rt.sendReady = true;
  if (rt.interruptFallback) {
    window.clearTimeout(rt.interruptFallback);
    rt.interruptFallback = undefined;
  }
  hudTurnEnd(rt, msg, success && !wasStopped);
  // The turn is over: whatever was inserted into it is now ordinary history.
  for (const s of rt.steps) {
    if (s.kind === "user" && (s.inserted || s.held || s.queuedAck)) {
      s.inserted = false;
      s.held = false;
      s.queuedAck = false;
      emitStep(rt, s);
    }
  }
  if (wasStopped) takeBackInserts(rt, tab);

  // Cancel any permissions that were never answered.
  if (rt.permissions.length) {
    for (const p of rt.permissions) {
      if (p.state === "pending" || p.state === "submitting") {
        p.state = "cancelled";
      }
    }
    rt.permissions = rt.permissions.filter((p) => p.state !== "cancelled");
    emit("session-permissions", { tabId: rt.tabId });
  }

  if (wasStopped || !success) {
    for (const tool of rt.toolById.values()) {
      if (tool.status === "pending" || tool.status === "preparing") {
        tool.partial = false;
        tool.status = "error";
        tool.isError = true;
        if (!tool.result) tool.result = wasStopped ? "操作已中断" : "未返回结果";
        if (!tool.userToggled) tool.expanded = true;
      }
    }
  }
  if (success) {
    const resultText = typeof msg.result === "string" ? msg.result.trim() : "";
    if (!wasStopped && !rt.historyLoading && tab.id && getBoolSetting("systemNotifications")) {
      const plain = resultText.replace(/\s+/g, " ").trim();
      const body = plain ? (plain.length > 150 ? `${plain.slice(0, 150)}…` : plain) : "任务已完成";
      pushSystemNotification(tab, body);
    }
    if (resultText) {
      const capped = cap(resultText, MAX_MARKDOWN_TEXT);
      const recent = rt.steps.slice(-10);
      const duplicate = recent.some(
        (s) =>
          s.kind === "assistant" &&
          s.blocks.some((b) => b.type === "text" && (b as TextBlock).text.trim() === resultText),
      );
      if (!duplicate) {
        const step: Step = {
          provider: rt.provider,
          key: `res:${msg.uuid || ++rt.counter}`,
          kind: "assistant",
          timestamp: Date.now(),
          blocks: [{ type: "text", text: capped, done: true }],
          synthetic: true,
        };
        rt.steps.push(step);
      }
    }
    if (wasStopped) addNotice(rt, "已停止生成");
  } else if (wasStopped) {
    addNotice(rt, "已停止生成");
  } else {
    const detail =
      (typeof msg.result === "string" && msg.result.trim()) ||
      (typeof msg.error === "string" && msg.error) ||
      `执行未成功（${msg.subtype || "未知错误"}）`;
    rt.error = detail;
    const step: Step = {
      key: `err:${msg.uuid || ++rt.counter}`,
      kind: "assistant",
      timestamp: Date.now(),
      error: true,
      blocks: [{ type: "text", text: cap(detail, MAX_MARKDOWN_TEXT), done: true }],
    };
    rt.steps.push(step);
  }
  rt.stopRequested = false;
  // A fresh suggestion (if any) arrives right after the result message.
  rt.suggestion = null;
  emit("session-suggestion", { tabId: rt.tabId });
  tab.updatedAt = Date.now();
  scheduleSave();
  requestRender(rt, true);
  emitRunning(rt);
  emitMeta();
  emit("sessions-refresh");
  const rtRef = rt;
  const tabRef = tab;
  // Free the CLI process after an idle period; the next message transparently resumes the session.
  if (rt.sleepTimer) window.clearTimeout(rt.sleepTimer);
  const sleepWhenIdle = () => {
    rtRef.sleepTimer = undefined;
    if (rtRef.running || !rtRef.processAlive || peekRuntime(tabRef.id) !== rtRef) return;
    if (isRuntimeBusy(rtRef)) {
      rtRef.sleepTimer = window.setTimeout(sleepWhenIdle, IDLE_SLEEP_MS);
      return;
    }
    rtRef.sleeping = true;
    rtRef.processAlive = false;
    rtRef.sendReady = false;
    void api.sessionStop(tabRef.id).catch(() => {});
  };
  rt.sleepTimer = window.setTimeout(sleepWhenIdle, IDLE_SLEEP_MS);
}

function handleControlRequest(rt: SessionRuntime, msg: any): void {
  const req = msg.request;
  if (!req || req.subtype !== "can_use_tool") return;
  const requestId = String(msg.request_id || "");
  if (!requestId) return;
  if (rt.permissions.some((p) => p.requestId === requestId)) return;
  const item: PermissionItem = {
    requestId,
    toolName: String(req.tool_name || "Tool"),
    input: req.input && typeof req.input === "object" ? req.input : {},
    suggestions: Array.isArray(req.permission_suggestions) ? req.permission_suggestions : [],
    reason: typeof req.decision_reason === "string" ? req.decision_reason : undefined,
    decisionReasonType: typeof req.decision_reason_type === "string" ? req.decision_reason_type : undefined,
    blockedPath: typeof req.blocked_path === "string" ? req.blocked_path : undefined,
    toolUseId: typeof req.tool_use_id === "string" ? req.tool_use_id : undefined,
    description: typeof req.description === "string" ? req.description : undefined,
    displayName: typeof req.display_name === "string" ? req.display_name : undefined,
    requestTitle: typeof req.title === "string" ? req.title : undefined,
    state: "pending",
    createdAt: Date.now(),
  };
  if (item.toolUseId) {
    const tool = rt.toolById.get(item.toolUseId);
    if (tool) {
      if (rt.provider === "codex") {
        item.input = { ...tool.input, ...Object.fromEntries(Object.entries(item.input).filter(([, v]) => v != null)) };
      }
      tool.permissionId = requestId;
      tool.expanded = true;
    }
  }
  rt.permissions.push(item);
  if (rt.running && !rt.stopRequested && getBoolSetting("systemNotifications") &&
      (document.hidden || !document.hasFocus())) {
    const tab = state.sessionTabs.get(rt.tabId);
    if (tab) {
      // Keep question text, commands and file paths off the lock screen.
      const body = item.toolName === "AskUserQuestion" ? "有问题等待你回答"
        : item.toolName === "ExitPlanMode" ? "计划已就绪，等待你的确认"
        : item.toolName === "EnterPlanMode" ? "请求进入计划模式，请确认"
        : item.toolName === "Bash" || item.toolName === "PowerShell" ? "请求执行命令，等待你的批准"
        : `请求使用 ${item.toolName}，等待你的批准`;
      pushSystemNotification(tab, body, requestId);
    }
  }
  emit("session-permissions", { tabId: rt.tabId });
  requestRender(rt);
}

/** Permissions modes the CLI understands (it calls "default" manual in some payloads). */
const KNOWN_MODES: PermissionMode[] = ["auto", "default", "acceptEdits", "plan", "dontAsk", "bypassPermissions"];

export function normalizePermissionMode(v: unknown): PermissionMode | null {
  if (typeof v !== "string") return null;
  const m = v === "manual" ? "default" : v;
  return (KNOWN_MODES as string[]).includes(m) ? (m as PermissionMode) : null;
}

/** The tab's mode changed from outside the menu (CLI report / refused switch): refresh chip and state. */
function refreshModeUi(tab: SessionTab): void {
  tab.updatedAt = Date.now();
  scheduleSave();
  emit("session-draft", { tabId: tab.id });
  emitMeta();
}

/**
 * The CLI reports the permission mode actually in effect in `system/init` and in `system/status`
 * messages (`permissionMode`). Like the VS Code plugin, that report is authoritative: when the CLI
 * refuses a switch (e.g. bypass permissions not allowed on this install) or changes the mode by
 * itself (EnterPlanMode / ExitPlanMode approved, session restored), the chip follows the CLI.
 */
function noteCliMode(rt: SessionRuntime, raw: unknown): void {
  const mode = normalizePermissionMode(raw);
  if (!mode) return;
  rt.cliMode = mode;
  // While one of our switches is in flight its control_response settles the tab's mode.
  if (rt.modeReq) return;
  const tab = state.sessionTabs.get(rt.tabId);
  if (tab && tab.mode !== mode) {
    tab.mode = mode;
    refreshModeUi(tab);
  }
}

function handleControlResponse(rt: SessionRuntime, msg: any): void {
  const resp = msg.response;
  // Answers to our own `rewind_files` requests (request id `rw-…`).
  const rid = resp && typeof resp.request_id === "string" ? resp.request_id : "";
  // Answers to `set_permission_mode` requests (`mode-…`): the CLI names the mode now in effect,
  // or refuses the switch.
  if (rid && rt.modeReq && rt.modeReq.id === rid) {
    const req = rt.modeReq;
    rt.modeReq = null;
    const tab = state.sessionTabs.get(rt.tabId);
    if (resp.subtype === "error") {
      const fallback = rt.cliMode || req.prev;
      rt.cliMode = fallback;
      if (tab && tab.mode !== fallback) {
        tab.mode = fallback;
        refreshModeUi(tab);
      }
      toast(`权限模式切换被 Claude Code 拒绝：${resp.error || "未知原因"}`, "error");
    } else {
      const mode = normalizePermissionMode(resp.response && resp.response.mode) || req.mode;
      rt.cliMode = mode;
      if (tab && tab.mode !== mode) {
        tab.mode = mode;
        refreshModeUi(tab);
      }
    }
    return;
  }
  // A superseded mode request (the user picked another mode meanwhile): its answer is moot.
  if (rid.startsWith("mode-")) return;
  if (rid && rt.rewindWaiters.has(rid)) {
    const resolve = rt.rewindWaiters.get(rid)!;
    rt.rewindWaiters.delete(rid);
    if (resp.subtype === "error") {
      resolve({ ok: false, error: String(resp.error || "回退失败") });
    } else {
      const r = resp.response && typeof resp.response === "object" ? resp.response : {};
      resolve({
        ok: true,
        data: {
          canRewind: r.canRewind === true,
          filesChanged: Array.isArray(r.filesChanged) ? r.filesChanged.filter((x: any) => typeof x === "string") : [],
          insertions: Number(r.insertions || 0),
          deletions: Number(r.deletions || 0),
          skippedLinks: Number(r.skippedLinks || 0),
          skippedForFailedBackup: Number(r.skippedForFailedBackup || 0),
        },
      });
    }
    return;
  }
  if (resp && resp.subtype === "error") {
    toast(`Claude Code 设置请求失败：${resp.error || "未知错误"}`, "error");
  }
}

export type RewindFilesOutcome = { ok: true; data: RewindFilesResult } | { ok: false; error: string };

/**
 * Ask the running CLI which files it would restore to undo everything after `userMessageId`
 * (dry run), or restore them. Needs the file checkpoints the CLI keeps for SDK sessions.
 */
export async function rewindFiles(tab: SessionTab, userMessageId: string, dryRun: boolean): Promise<RewindFilesOutcome> {
  const rt = getRuntime(tab.id);
  if (rt.provider === "codex" || currentProvider(rt) === "codex") {
    return { ok: false, error: "Codex 不支持 Claude Code 文件检查点，可仅回退对话" };
  }
  if (!rt.processAlive || !rt.sendReady) {
    return { ok: false, error: "CLI 进程不在运行，先发送一条消息后才能回退代码改动" };
  }
  if (!userMessageId) return { ok: false, error: "这条消息没有代码检查点" };
  const requestId = `rw-${uid()}`;
  return await new Promise<RewindFilesOutcome>((resolve) => {
    const timer = window.setTimeout(() => {
      if (rt.rewindWaiters.delete(requestId)) resolve({ ok: false, error: "等待 Claude 响应超时" });
    }, 20_000);
    rt.rewindWaiters.set(requestId, (res) => {
      window.clearTimeout(timer);
      resolve(res);
    });
    api.sessionRewindFiles(tab.id, requestId, userMessageId, dryRun).catch((err) => {
      window.clearTimeout(timer);
      rt.rewindWaiters.delete(requestId);
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
    });
  });
}

/**
 * The CLI picked up (or started / dropped) a user message we wrote to it while it was working.
 * `command_lifecycle` carries the message's uuid and a state: queued → started → completed, or
 * cancelled / discarded / refused. An inserted message that is started has been absorbed into the
 * running task (or begins a new turn when the previous one already produced its result).
 */
function handleCommandLifecycle(rt: SessionRuntime, tab: SessionTab, msg: any, fromHistory: boolean): void {
  if (fromHistory) return;
  const cid = typeof msg.command_uuid === "string" ? msg.command_uuid : "";
  const state = typeof msg.state === "string" ? msg.state : "";
  if (!cid) return;
  rt.lifecycleSeen = true;
  const step = rt.byUuid.get(cid);
  if (!step || step.kind !== "user") return;
  if (state === "queued") {
    // In the CLI's queue: it will be absorbed at Claude's next step. Say so on the bubble.
    if (step.inserted && !step.queuedAck) {
      step.queuedAck = true;
      emitStep(rt, step);
    }
    return;
  }
  if (state === "started" || state === "completed") {
    let changed = false;
    if (step.held) {
      step.held = false;
      changed = true;
    }
    step.queuedAck = false;
    // A queued message can begin its own turn right after the previous turn's result.
    if (step.inserted && !rt.running) {
      rt.running = true;
      rt.stopRequested = false;
      rt.sleeping = false;
      rt.error = undefined;
      rt.live = undefined;
      rt.statusText = undefined;
      rt.suggestion = null;
      rt.historyLoaded = true;
      emitRunning(rt);
      hudTurnStart(rt);
      requestRender(rt, true);
      changed = false;
    }
    if (changed) emitStep(rt, step);
    if (step.inserted) requestRender(rt);
    return;
  }
  if (state === "cancelled" || state === "discarded" || state === "refused") {
    if (step.inserted) refuseInsert(rt, tab, step);
  }
}

/** A user message echoed back by the CLI (--replay-user-messages): it has been taken up. */
function handleReplayUser(rt: SessionRuntime, msg: any): boolean {
  if (msg?.isReplay !== true || typeof msg.uuid !== "string") return false;
  rt.lifecycleSeen = true;
  const step = rt.byUuid.get(msg.uuid);
  if (!step || step.kind !== "user" || !step.inserted) return false;
  let started = false;
  if (step.held) {
    step.held = false;
    emitStep(rt, step);
  }
  step.queuedAck = false;
  if (!rt.running) {
    // It begins a new turn after the previous one already ended.
    rt.running = true;
    rt.stopRequested = false;
    rt.sleeping = false;
    rt.error = undefined;
    rt.live = undefined;
    rt.statusText = undefined;
    rt.suggestion = null;
    rt.historyLoaded = true;
    emitRunning(rt);
    hudTurnStart(rt);
    requestRender(rt, true);
    started = true;
  }
  if (!started) requestRender(rt);
  return true;
}

export function applyCliMessage(rt: SessionRuntime, tab: SessionTab, msg: any, fromHistory = false): void {
  if (!msg || typeof msg !== "object") return;
  switch (msg.type) {
    case "codex_usage": {
      hudCodexUsage(rt, msg.usage, fromHistory);
      emitMeta();
      break;
    }
    case "codex_limits":
      hudCodexLimits(rt, msg.limits);
      break;
    case "codex_plan":
      if (Array.isArray(msg.plan)) {
        rt.hud.todos = msg.plan.filter((s: any) => typeof s?.step === "string").map((s: any) => ({
          content: s.step, status: s.status === "completed" ? "completed" : s.status === "inProgress" ? "in_progress" : "pending",
        }));
        emit("session-hud", { tabId: tab.id });
      }
      break;
    case "system":
      if (msg.subtype === "init") handleInit(rt, tab, msg);
      else if (msg.subtype === "status") {
        // Every mode change inside the CLI (our set_permission_mode, EnterPlanMode / ExitPlanMode
        // approved, bypass switch-back) is pushed as a status message carrying `permissionMode`.
        if ("permissionMode" in msg) noteCliMode(rt, msg.permissionMode);
        // "requesting" (waiting on the model) is the ordinary working state: the spinner verb and
        // its "(elapsed · ↓ tokens · effort)" line cover it, as in the CLI and the VS Code plugin.
        // Only compacting has wording of its own.
        const next = msg.status === "compacting" ? "正在压缩上下文…" : undefined;
        if (next !== rt.statusText) {
          rt.statusText = next;
          if (rt.running) requestRender(rt);
        }
      } else if (msg.subtype === "compact_boundary") {
        addNotice(rt, rt.compactRequested ? "已压缩上下文" : "对话上下文已自动压缩");
        rt.compactRequested = false;
        hudCompact(rt);
        requestRender(rt);
      }
      break;
    case "stream_event":
      if (!msg.parent_tool_use_id) handleStreamEvent(rt, msg.event);
      break;
    case "assistant":
      // A subagent's own messages carry the Agent / Task tool call that launched it.
      if (msg.parent_tool_use_id) {
        if (!fromHistory) collectSubagentAssistant(rt, msg);
        break;
      }
      handleAssistantComplete(rt, msg, fromHistory);
      break;
    case "user":
      if (msg.parent_tool_use_id) {
        if (!fromHistory) collectSubagentResult(rt, msg);
        break;
      }
      handleUserMessage(rt, msg, fromHistory);
      break;
    case "result":
      handleResult(rt, tab, msg);
      break;
    case "prompt_suggestion": {
      const suggestion = typeof msg.suggestion === "string" ? msg.suggestion.trim() : "";
      if (suggestion) {
        rt.suggestion = suggestion;
        emit("session-suggestion", { tabId: rt.tabId });
      }
      break;
    }
    case "control_request":
      if (!fromHistory) handleControlRequest(rt, msg);
      break;
    case "control_cancel_request": {
      const rid = msg.request_id;
      if (rid) {
        rt.permissions = rt.permissions.filter((p) => p.requestId !== rid);
        emit("session-permissions", { tabId: rt.tabId });
      }
      break;
    }
    case "control_response":
      handleControlResponse(rt, msg);
      break;
    case "command_lifecycle":
      handleCommandLifecycle(rt, tab, msg, fromHistory);
      break;
    case "summary": {
      const s = typeof msg.summary === "string" ? cleanTitle(msg.summary, 60) : "";
      if (s && !tab.customTitle && tab.title !== s) {
        tab.title = s;
        scheduleSave();
        emit("tabs");
        emitMeta();
      }
      break;
    }
    default:
      break;
  }
}

/* ------------------------------------------------------------------ */
/* Backend event bridge                                                */
/* ------------------------------------------------------------------ */

function handleExit(rt: SessionRuntime, tab: SessionTab, ev: SessionEvent): void {
  restoreLaunch(rt, tab);
  const wasRunning = rt.running;
  const wasStopping = rt.stopRequested;
  const wasSleeping = rt.sleeping;
  rt.processAlive = false;
  rt.sendReady = false;
  rt.running = false;
  rt.live = undefined;
  rt.cliMode = null;
  rt.modeReq = null;
  rt.deferredResult = null;
  if (rt.resultHoldTimer) {
    window.clearTimeout(rt.resultHoldTimer);
    rt.resultHoldTimer = undefined;
  }
  rt.deferredResult = null;
  if (rt.resultHoldTimer) {
    window.clearTimeout(rt.resultHoldTimer);
    rt.resultHoldTimer = undefined;
  }
  rt.statusText = undefined;
  rt.sleeping = false;
  rt.stopRequested = false;
  if (rt.sleepTimer) {
    window.clearTimeout(rt.sleepTimer);
    rt.sleepTimer = undefined;
  }
  if (rt.interruptFallback) {
    window.clearTimeout(rt.interruptFallback);
    rt.interruptFallback = undefined;
  }
  // Mark dangling tools as aborted.
  for (const tool of rt.toolById.values()) {
    if (tool.status === "pending" || tool.status === "preparing") {
      tool.partial = false;
      tool.status = "error";
      tool.isError = true;
      if (!tool.result) tool.result = wasStopping ? "操作已中断" : "CLI 进程已结束，未返回结果";
      if (!tool.userToggled) tool.expanded = true;
    }
  }
  if (rt.permissions.length) {
    for (const p of rt.permissions) {
      if (p.state === "pending" || p.state === "submitting") p.state = "cancelled";
    }
    rt.permissions = rt.permissions.filter((p) => p.state !== "cancelled");
    emit("session-permissions", { tabId: rt.tabId });
  }
  if (!wasSleeping) {
    const code = ev.code;
    const tail = (ev.stderrTail && ev.stderrTail.length ? ev.stderrTail : rt.stderrTail).slice(-4).join("\n");
    if (wasRunning && !wasStopping) {
      const message = tail ? `CLI 进程意外退出（代码 ${code ?? "?"}）：\n${tail}` : `CLI 进程意外退出（代码 ${code ?? "?"}）`;
      rt.error = message;
      addNotice(rt, message, "error");
      toast("CLI 进程意外退出，请查看会话中的错误信息", "error");
    } else if (wasStopping) {
      addNotice(rt, "已中断");
    } else if (code !== 0 && code !== null && code !== undefined && tail) {
      addNotice(rt, `CLI 进程已退出（代码 ${code}）：${tail}`, "error");
    }
  }
  // Entries typed while the previous run was starting never reached a CLI: hand them back.
  if (rt.pendingInserts.length) {
    for (const item of rt.pendingInserts.splice(0)) {
      const i = rt.steps.indexOf(item.step);
      if (i >= 0) rt.steps.splice(i, 1);
      rt.byUuid.delete(item.uuid);
      const t = stepText(item.step);
      if (t) tab.draft = tab.draft.trim() ? `${t}\n${tab.draft}` : t;
    }
    emit("session-draft", { tabId: tab.id, takeBack: true });
  }
  takeBackInserts(rt, tab);
  tab.updatedAt = Date.now();
  requestRender(rt);
  emitRunning(rt);
  emitMeta();
  // A task cut short by the exit is over; nothing it started is still running.
  if (wasRunning) hudTurnEnd(rt, null, false);
  failRunningBackgroundTasks(rt);
}

export async function initSessionBridge(): Promise<void> {
  await api.onSessionEvent((ev) => {
    const tab = state.sessionTabs.get(ev.tabId);
    const rt = runtimes.get(ev.tabId);
    if (!tab || !rt) return;
    try {
      if (ev.kind === "batch" && Array.isArray(ev.items)) {
        for (const item of ev.items) applyCliMessage(rt, tab, item, false);
      } else if (ev.kind === "message") {
        applyCliMessage(rt, tab, ev.payload, false);
      } else if (ev.kind === "stderr") {
        if (ev.line) {
          rt.stderrTail.push(ev.line);
          if (rt.stderrTail.length > 20) rt.stderrTail.shift();
        }
      } else if (ev.kind === "exit") {
        handleExit(rt, tab, ev);
      }
    } catch (err) {
      console.error("[session event]", err);
    }
  });
}

/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

export async function loadHistory(tab: SessionTab): Promise<void> {
  const rt = getRuntime(tab.id);
  if (rt.historyLoaded || rt.historyLoading || !tab.conversationId) return;
  const project = projectById(tab.projectId);
  if (!project) {
    rt.historyError = "无法加载历史记录，关联项目不存在";
    requestRender(rt);
    return;
  }
  rt.historyError = undefined;
  rt.historyLoading = true;
  restoreContextWindow(tab, rt);
  requestRender(rt);
  try {
    const res = await api.loadSession(sessionCwd(tab) || project.path, tab.conversationId);
    // Rapid tab switches can evict a runtime while its history is still in flight.
    if (peekRuntime(tab.id) !== rt) return;
    rt.hasClaude = res.hasClaude ?? true;
    if (res.cwd && res.cwd !== project.path) tab.cwd = res.cwd;
    for (const ev of res.events) {
      if (!ev || typeof ev !== "object") continue;
      rt.provider = ev.provider === "codex" ? "codex" : "claude";
      const before = rt.steps.length;
      try {
        applyCliMessage(rt, tab, ev, true);
      } catch (err) {
        console.warn("跳过无法解析的历史消息", err);
        continue;
      }
      if (ev.provider === "snapshot" && rt.steps.length > before) rt.steps[before].provider = "snapshot";
    }
    if (!rt.steps.some(s => s.blocks.length)) {
      throw new Error("当前记录中没有可显示的消息，请稍后重试");
    }
    rt.historyTruncated = !!res.truncated;
  } catch (err) {
    if (peekRuntime(tab.id) !== rt) return;
    console.warn("加载历史会话失败", err);
    const msg = err instanceof Error ? err.message : String(err);
    rt.historyError = `无法读取历史记录：${msg}`;
  } finally {
    rt.historyLoading = false;
    rt.historyLoaded = !rt.historyError;
    if (peekRuntime(tab.id) === rt) {
      requestRender(rt);
      emitMeta();
      hudFinishAfterHistory(rt);
    }
  }
}

export function historyLoadedFor(tab: SessionTab): boolean {
  return !!peekRuntime(tab.id)?.historyLoaded;
}

function titleFromPrompt(text: string, attachments: Attachment[]): string {
  const firstLine = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
  if (firstLine) return cleanTitle(firstLine, 44);
  if (attachments.length) return cleanTitle(attachments[0].name, 44);
  return DEFAULT_TITLE;
}

export interface SendOptions {
  silent?: boolean;
  attachments?: Attachment[];
  contextFiles?: string[];
}

function pushSystemNotification(tab: SessionTab, body: string, requestId?: string): void {
  const rt = peekRuntime(tab.id);
  const title = `${providerLabel(rt?.provider ?? currentProvider(rt, tab))} · ${tab.title || "会话"}`;
  void api.notifyTaskDone(tab.id, title, body, requestId).catch(err => console.warn("发送系统通知失败", err));
}

/**
 * A message typed while Claude is working. Like the VS Code plugin, nothing is held back:
 * the message is written to the running CLI at once, and Claude absorbs it into the current
 * task at its next step (or starts the next turn right after if the reply was already under way).
 */
function insertPrompt(
  tab: SessionTab,
  rt: SessionRuntime,
  p: { text: string; sendText: string; attachments: Attachment[]; contextFiles: string[]; content: any[] },
): boolean {
  const uuid = uid();
  const step = addLocalUserStep(rt, p.sendText, p.attachments, Date.now(), uuid);
  step.inserted = true;
  step.held = true;
  if (!tab.customTitle && (tab.title === DEFAULT_TITLE || !tab.title)) {
    const titleSource = p.text || (p.contextFiles.length ? p.contextFiles[0].split(/[\\/]/).pop() || "" : "");
    tab.title = titleFromPrompt(titleSource, p.attachments);
    emit("tabs");
  }
  tab.draft = "";
  tab.attachments = [];
  tab.contextFiles = [];
  tab.updatedAt = Date.now();
  scheduleSave();
  emit("session-draft", { tabId: tab.id });
  requestRender(rt);
  deliverInsert(tab, rt, { uuid, content: p.content, step });
  return true;
}

function deliverInsert(tab: SessionTab, rt: SessionRuntime, item: { uuid: string; content: any[]; step: Step }): void {
  // The first message of a turn may still be starting the process: write once it is up.
  if (!rt.sendReady) {
    rt.pendingInserts.push(item);
    return;
  }
  void api.sessionSend(tab.id, item.content, item.uuid).catch((err) => {
    // Never reached Claude: take the bubble back and return the text to the composer.
    const msg = err instanceof Error ? err.message : String(err);
    rt.byUuid.delete(item.uuid);
    const i = rt.steps.indexOf(item.step);
    if (i >= 0) rt.steps.splice(i, 1);
    const text = stepText(item.step);
    if (text) tab.draft = tab.draft.trim() ? `${text}\n${tab.draft}` : text;
    addNotice(rt, `消息未能送达助手：${msg}`, "error");
    scheduleSave();
    emit("session-draft", { tabId: tab.id });
    requestRender(rt);
    toast("消息发送失败", "error");
  });
}

function flushPendingInserts(tab: SessionTab, rt: SessionRuntime): void {
  if (!rt.pendingInserts.length) return;
  const items = rt.pendingInserts.splice(0);
  for (const item of items) deliverInsert(tab, rt, item);
}

/** Split a prompt into the text sent (with @file mentions) and the content blocks. */
function composePrompt(tab: SessionTab, text: string, attachments: Attachment[], contextFiles: string[]): { sendText: string; content: any[] } | null {
  const project = projectById(tab.projectId);
  if (!project) return null;
  const base = sessionCwd(tab) || project.path;
  const mentionTokens = contextFiles.map((abs) => {
    let mention = abs;
    const rel = relativePath(base, abs);
    if (rel && rel !== abs && isPathInside(base, abs)) mention = rel;
    return `@${mention.replace(/\\/g, "/")}`;
  });
  const sendText = text && mentionTokens.length ? `${text}\n\n${mentionTokens.join(" ")}` : text || mentionTokens.join(" ");
  if (!sendText && attachments.length === 0) return null;
  const content: any[] = [];
  if (sendText) content.push({ type: "text", text: sendText });
  for (const a of attachments) {
    if (a.kind === "text") {
      // Same shape the VS Code Claude Code plugin sends for text/code files.
      content.push({
        type: "document",
        source: { type: "text", media_type: "text/plain", data: a.data },
        title: a.name,
      });
    } else if (a.kind === "pdf") {
      content.push({
        type: "document",
        source: currentProvider(getRuntime(tab.id)) === "codex"
          ? { type: "file", media_type: "application/pdf", path: a.path, size: a.size }
          : { type: "base64", media_type: "application/pdf", data: a.data },
        title: a.name,
      });
    } else {
      content.push({ type: "image", source: { type: "base64", media_type: a.mediaType, data: a.data } });
    }
  }
  return { sendText, content };
}

export async function sendPrompt(tab: SessionTab, overrideText?: string, opts: SendOptions = {}): Promise<boolean> {
  const rt = getRuntime(tab.id);
  const text = (overrideText ?? tab.draft).trim();
  const attachments = opts.attachments ?? tab.attachments;
  const contextFiles = (opts.contextFiles ?? tab.contextFiles ?? []).filter(Boolean);
  const project = projectById(tab.projectId);
  if (!project) {
    toast("当前会话没有关联的项目", "error");
    return false;
  }
  if (tab.conversationId && !rt.historyLoaded) {
    if (rt.historyLoading) { toast("历史记录正在载入"); return false; }
    await loadHistory(tab);
  }
  if (rt.historyError || peekRuntime(tab.id) !== rt) { toast("请重新加载历史记录后再发送", "error"); return false; }
  if (deletingSessions.has(managedSessionId(tab))) { toast("正在删除会话"); return false; }
  const provider = currentProvider(rt);
  if (state.updatingCli === provider) {
    toast(providerLabel(provider) + " 正在更新，请稍后再发送");
    return false;
  }
  const codex = provider === "codex";
  if (codex && attachments.some(a => a.kind === "pdf" && !a.path)) {
    toast("Codex 需要 PDF 本地路径，请通过添加附件选择文件", "error");
    return false;
  }
  const compact = codex && text === "/compact";
  if (compact && (rt.running || !tab.conversationId || rt.provider !== "codex" || attachments.length || contextFiles.length)) {
    toast("请在已有 Codex 对话中单独执行压缩，等待任务结束后再试");
    return false;
  }
  if (codex && rt.running && rt.compactRequested) {
    toast("正在压缩上下文，请稍后再发送");
    return false;
  }
  const composed = composePrompt(tab, text, attachments, contextFiles);
  if (!composed) return false;
  const { sendText, content } = composed;
  if (compact) {
    content.splice(0, content.length, { type: "codex_compact" });
    rt.compactRequested = true;
  }
  // /compact typed or clicked by the user: the next compact_boundary is a manual one.
  if (!codex && /^\/compact(?:\s|$)/.test(sendText.trim())) rt.compactRequested = true;

  // Claude is working: insert the message into the running task instead of waiting for it.
  if (rt.running && !opts.silent) {
    return insertPrompt(tab, rt, { text, sendText, attachments, contextFiles, content });
  }

  if (rt.sleepTimer) {
    window.clearTimeout(rt.sleepTimer);
    rt.sleepTimer = undefined;
  }
  const bridge = tab.conversationId ? handoff(rt.steps, provider) : undefined;
  if (rt.provider !== provider) {
    rt.cliMode = null;
    rt.modeReq = null;
    rt.init = undefined;
    rt.effectiveModel = "";
    rt.contextWindowReported = false;
    rt.usage.contextWindow = rt.usage.contextUsed = 0;
    rt.hud.todos = [];
    rt.hud.taskIndex.clear();
    rt.stderrTail = [];
  }
  rt.provider = provider;
  const uuid = uid();
  if (!opts.silent) {
    if (codex || !rt.processAlive || !rt.init) rt.pendingLaunch = { uuid, text, attachments, contextFiles };
    addLocalUserStep(rt, sendText, attachments, Date.now(), uuid);
    if (!tab.customTitle && (tab.title === DEFAULT_TITLE || !tab.title)) {
      const titleSource = text || (contextFiles.length ? contextFiles[0].split(/[\\/]/).pop() || "" : "");
      tab.title = titleFromPrompt(titleSource, attachments);
      emit("tabs");
    }
    tab.draft = "";
    tab.attachments = [];
    tab.contextFiles = [];
    tab.updatedAt = Date.now();
    scheduleSave();
  }
  rt.running = true;
  rt.stopRequested = false;
  rt.sleeping = false;
  rt.error = undefined;
  rt.live = undefined;
  rt.suggestion = null;
  rt.sendReady = false;
  emit("session-suggestion", { tabId: tab.id });
  // From this point on the runtime holds the complete live state; switching tabs
  // must never re-read the transcript from disk (that would duplicate steps).
  rt.historyLoaded = true;
  rt.statusText = compact ? "正在压缩上下文…" : undefined;
  restoreContextWindow(tab, rt);
  emitRunning(rt);
  emit("session-draft", { tabId: tab.id });
  requestRender(rt, true);
  emitMeta();
  hudTurnStart(rt);

  try {
    await api.sessionPrepare({
      tabId: tab.id,
      cwd: sessionCwd(tab) || project.path,
      provider,
      title: tab.title,
      project: project.path,
      conversationId: tab.conversationId || (codex ? uid() : undefined),
      handoff: bridge,
      mode: codex ? tab.codexMode || "default" : tab.mode,
      model: (codex ? tab.codexModel : tab.model) || null,
      effort: (codex ? tab.codexEffort : tab.effort) || null,
      resumeSessionId: !codex && rt.hasClaude ? tab.conversationId : null,
    });
    rt.processAlive = true;
    // A reused CLI process keeps its own mode: make sure it switches to the tab's mode before the
    // prompt arrives (a freshly spawned one was launched with it). Like the VS Code plugin, the
    // chosen mode is (re)asserted at the start of every turn.
    if (!codex && rt.cliMode && rt.cliMode !== tab.mode) {
      const rid = uid("mode");
      const prev = rt.cliMode;
      rt.modeReq = { id: rid, mode: tab.mode, prev };
      try {
        const sent = await api.sessionSetMode(tab.id, tab.mode, rid);
        if (!sent && rt.modeReq && rt.modeReq.id === rid) rt.modeReq = null;
      } catch {
        if (rt.modeReq && rt.modeReq.id === rid) rt.modeReq = null;
        /* the CLI stays in its reported mode; init / status will say which */
      }
    }
    // Write after preparation so Rust can spawn or reuse the process for this tab.
    await api.sessionSend(tab.id, content, uuid);
    if (!codex) {
      rt.sendReady = true;
      flushPendingInserts(tab, rt);
    }
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    rt.running = false;
    rt.compactRequested = false;
    hudTurnEnd(rt, null, false);
    rt.processAlive = false;
    rt.sendReady = false;
    rt.error = msg;
    addNotice(rt, msg, "error");
    if (rt.pendingInserts.length) {
      // Messages typed while this one was starting are taken back with it.
      for (const item of rt.pendingInserts.splice(0)) {
        rt.byUuid.delete(item.uuid);
        const i = rt.steps.indexOf(item.step);
        if (i >= 0) rt.steps.splice(i, 1);
        const t = stepText(item.step);
        if (t) tab.draft = tab.draft.trim() ? `${t}\n${tab.draft}` : t;
      }
    }
    if (!opts.silent) {
      rt.pendingLaunch = undefined;
      const unsent = rt.byUuid.get(uuid);
      if (unsent) {
        rt.steps = rt.steps.filter(s => s !== unsent);
        rt.byUuid.delete(uuid);
      }
      // Give the user their draft back so nothing is lost on a failed launch
      // (after any messages taken back from pendingInserts above).
      tab.draft = tab.draft.trim() ? `${text}\n${tab.draft}` : text;
      tab.attachments = attachments;
      tab.contextFiles = contextFiles;
      scheduleSave();
      emit("session-draft", { tabId: tab.id });
    }
    toast("发送失败", "error");
    requestRender(rt, true);
    emitRunning(rt);
    return false;
  }
}

async function forceStop(rt: SessionRuntime, tab: SessionTab): Promise<void> {
  restoreLaunch(rt, tab);
  if (rt.interruptFallback) {
    window.clearTimeout(rt.interruptFallback);
    rt.interruptFallback = undefined;
  }
  if (rt.resultHoldTimer) {
    window.clearTimeout(rt.resultHoldTimer);
    rt.resultHoldTimer = undefined;
  }
  rt.deferredResult = null;
  rt.processAlive = false;
  rt.sendReady = false;
  // Suppress the generic "unexpected exit" notice for a stop we initiated.
  rt.sleeping = true;
  if (rt.running) {
    rt.running = false;
    rt.live = undefined;
    addNotice(rt, "已中断");
    hudTurnEnd(rt, null, false);
    failRunningBackgroundTasks(rt);
  }
  // Messages still waiting in the CLI's queue when it was forced down come back to the composer.
  takeBackInserts(rt, tab);
  for (const tool of rt.toolById.values()) {
    if (tool.status === "pending" || tool.status === "preparing") {
      tool.partial = false;
      tool.status = "error";
      tool.isError = true;
      if (!tool.result) tool.result = "操作已中断";
      if (!tool.userToggled) tool.expanded = true;
    }
  }
  if (rt.permissions.length) {
    rt.permissions = [];
    emit("session-permissions", { tabId: rt.tabId });
  }
  rt.stopRequested = false;
  try {
    await api.sessionStop(tab.id);
  } catch {
    /* already gone */
  }
  requestRender(rt, true);
  emitRunning(rt);
}

export async function interruptSession(tab: SessionTab): Promise<void> {
  const rt = getRuntime(tab.id);
  if (!rt.running) return;
  rt.stopRequested = true;
  // Like the VS Code plugin: stopping takes back messages that are still waiting in the
  // CLI's queue (not yet picked up by Claude); ones already taken up stay in the transcript.
  takeBackInserts(rt, tab);
  emitRunning(rt);
  // Unblock pending approvals so the CLI can wind down immediately.
  const pending = rt.permissions.filter((p) => p.state === "pending");
  for (const p of pending) {
    p.state = "cancelled";
    try {
      await api.sessionRespondPermission(tab.id, p.requestId, {
        behavior: "deny",
        message: "用户中断了本次操作。",
        interrupt: true,
      });
    } catch {
      /* ignore */
    }
  }
  if (pending.length) {
    rt.permissions = rt.permissions.filter((p) => p.state !== "cancelled");
    emit("session-permissions", { tabId: tab.id });
  }
  try {
    await api.sessionInterrupt(tab.id);
  } catch {
    await forceStop(rt, tab);
    return;
  }
  const rtRef = rt;
  rt.interruptFallback = window.setTimeout(() => {
    if (rtRef.running) void forceStop(rtRef, tab);
  }, 4500);
}

export async function respondPermission(
  tab: SessionTab,
  item: PermissionItem,
  action: "once" | "always" | "deny" | "answer" | "plan-accept",
  options: { updatedInput?: any; message?: string; interrupt?: boolean } = {},
): Promise<boolean> {
  const rt = getRuntime(tab.id);
  const live = rt.permissions.find((p) => p.requestId === item.requestId);
  if (!live || live.state === "submitting" || live.state === "resolved") return false;
  live.state = "submitting";
  emit("session-permissions", { tabId: tab.id });

  let response: any;
  let resolution: PermissionItem["resolution"];
  if (action === "deny") {
    response = {
      behavior: "deny",
      message: options.message?.trim() || "用户拒绝了此操作。",
      ...(options.interrupt ? { interrupt: true } : {}),
    };
    resolution = "denied";
  } else if (action === "once") {
    response = { behavior: "allow", updatedInput: options.updatedInput ?? item.input };
    resolution = "allowed";
  } else if (action === "always") {
    const perms = item.suggestions && item.suggestions.length
      ? item.suggestions
      : [{ type: "addRules", rules: [{ toolName: item.toolName }], behavior: "allow", destination: "session" }];
    response = {
      behavior: "allow",
      updatedInput: options.updatedInput ?? item.input,
      updatedPermissions: perms,
    };
    resolution = "always";
  } else if (action === "answer") {
    response = { behavior: "allow", updatedInput: options.updatedInput ?? item.input };
    resolution = "answered";
  } else {
    response = {
      behavior: "allow",
      updatedInput: options.updatedInput ?? item.input,
      ...(item.suggestions.length ? { updatedPermissions: item.suggestions } : {}),
    };
    resolution = "plan-accepted";
  }

  try {
    await api.sessionRespondPermission(tab.id, item.requestId, response);
    live.state = "resolved";
    live.resolution = resolution;
    if (resolution === "plan-accepted" && tab.mode === "plan") {
      void changeMode(tab, "acceptEdits");
    }
    emit("session-permissions", { tabId: tab.id });
    window.setTimeout(() => {
      rt.permissions = rt.permissions.filter((p) => p.requestId !== item.requestId);
      emit("session-permissions", { tabId: tab.id });
      requestRender(rt);
    }, 320);
    return true;
  } catch (err) {
    live.state = "pending";
    const msg = err instanceof Error ? err.message : String(err);
    toast(`提交授权失败：${msg}`, "error");
    emit("session-permissions", { tabId: tab.id });
    return false;
  }
}

/** Codex reads model, effort and sandbox when the transport opens. */
function updateCodex(tab: SessionTab, patch: Partial<Pick<SessionTab, "codexMode" | "codexModel" | "codexEffort">>): void {
  const rt = getRuntime(tab.id);
  if (rt.running) return;
  Object.assign(tab, patch);
  if (rt.provider === "codex" && rt.processAlive) {
    rt.processAlive = false;
    rt.effectiveModel = "";
    void api.sessionStop(tab.id).catch(() => {});
  }
  scheduleSave();
  emit("session-draft", { tabId: tab.id });
}

export function changeMode(tab: SessionTab, mode: PermissionMode): void {
  if (currentProvider(getRuntime(tab.id)) === "codex")
    return updateCodex(tab, { codexMode: mode === "plan" ? "plan" : "default" });
  const prev = tab.mode;
  if (prev === mode) {
    emit("session-draft", { tabId: tab.id });
    return;
  }
  tab.mode = mode;
  tab.updatedAt = Date.now();
  scheduleSave();
  emit("session-draft", { tabId: tab.id });
  emitMeta();
  const rt = getRuntime(tab.id);
  // A newer pick supersedes an older one still waiting for its control_response.
  const seq = (rt.modeSeq = (rt.modeSeq || 0) + 1);
  // Register the pending request before writing it: the CLI's answer can arrive before the write's reply.
  const rid = uid("mode");
  rt.modeReq = { id: rid, mode, prev };
  void api
    .sessionSetMode(tab.id, mode, rid)
    .then((sent) => {
      // No CLI process yet: the next launch is started with this mode (session_prepare sends it).
      if (seq === rt.modeSeq && !sent && rt.modeReq && rt.modeReq.id === rid) {
        rt.modeReq = null;
        rt.cliMode = mode;
      }
    })
    .catch((err) => {
      if (seq !== rt.modeSeq) return;
      if (rt.modeReq && rt.modeReq.id === rid) rt.modeReq = null;
      // Could not even reach the CLI: fall back to what it actually runs.
      const fallback = rt.cliMode || prev;
      tab.mode = fallback;
      refreshModeUi(tab);
      toast(`切换权限模式失败：${err}`, "error");
    });
}

export function changeModel(tab: SessionTab, model: string): void {
  if (currentProvider(getRuntime(tab.id)) === "codex") return updateCodex(tab, { codexModel: model });
  tab.model = model;
  tab.updatedAt = Date.now();
  scheduleSave();
  void api.sessionSetModel(tab.id, model || null).catch((err) => toast(`切换模型失败：${err}`, "error"));
  emit("session-draft", { tabId: tab.id });
}

export function changeEffort(tab: SessionTab, effort: SessionTab["effort"]): void {
  if (currentProvider(getRuntime(tab.id)) === "codex") return updateCodex(tab, { codexEffort: effort });
  tab.effort = effort;
  tab.updatedAt = Date.now();
  scheduleSave();
  const rt = peekRuntime(tab.id);
  // Effort is a launch flag; recycle an idle process so the next turn picks it up.
  if (rt && rt.processAlive && !rt.running) {
    rt.sleeping = true;
    rt.processAlive = false;
    void api.sessionStop(tab.id).catch(() => {});
  }
  emit("session-draft", { tabId: tab.id });
}

export async function disposeSession(tabId: string): Promise<void> {
  const rt = runtimes.get(tabId);
  if (rt) {
    if (rt.sleepTimer) window.clearTimeout(rt.sleepTimer);
    if (rt.interruptFallback) window.clearTimeout(rt.interruptFallback);
    if (rt.permissions.length) {
      for (const p of rt.permissions) {
        if (p.state === "pending") {
          void api.sessionRespondPermission(tabId, p.requestId, {
            behavior: "deny",
            message: "会话已关闭。",
            interrupt: true,
          }).catch(() => {});
        }
      }
      rt.permissions = [];
    }
  }
  deleteRuntime(tabId);
  try {
    await api.sessionStop(tabId);
  } catch {
    /* ignore */
  }
}

export function activeRuntime(): SessionRuntime | null {
  const tab = activeSessionTab();
  return tab ? getRuntime(tab.id) : null;
}

/** Keep unused helper exported for history replay debugging. */
export function replayToolRows(rt: SessionRuntime, rows: any[]): void {
  for (const row of rows) addToolFromHistory(rt, row);
}
