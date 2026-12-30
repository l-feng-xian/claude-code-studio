import { api } from "./backend";
import { fileIcon, ico } from "./icons";
import { changeEffort, changeMode, changeModel, interruptSession, loadHistory, sendPrompt } from "./session";
import {
  activeSessionTab,
  emit,
  getRuntime,
  isPathInside,
  joinPath,
  normalizePath,
  on,
  projectById,
  relativePath,
  samePath,
  scheduleSave,
  scopeKey,
  sessionCwd,
  state,
  toast,
  toForward,
} from "./state";
import type { Attachment, EffortLevel, PermissionMode, SessionTab } from "./types";
import { currentProvider } from "./handoff";
import { promptTextDialog, confirmDialog, isPopoverOpen, openLightbox, openPopover, closePopover } from "./ui";
import {
  MAX_ATTACHMENTS,
  MAX_PDF_ATTACHMENT_BYTES,
  MAX_TEXT_ATTACHMENT_BYTES,
  contextLevel,
  debounce,
  decodeBase64Text,
  fileToDataUrl,
  formatBytes,
  formatTokens,
  imageDataUrl,
  isPdfFile,
  isTextFile,
  makePdfAttachment,
  makeTextAttachment,
  prepareImageAttachment,
} from "./util";
import { getContextUsageThreshold } from "./settings";

let textarea: HTMLTextAreaElement;
let predictionGhost: HTMLElement;
let predictionText: HTMLElement;
let composerContext: HTMLElement;
let composerEl: HTMLElement;
let attachRow: HTMLElement;
let chipsRow: HTMLElement;
let btnStop: HTMLButtonElement;
let btnAttach: HTMLButtonElement;
let btnModel: HTMLButtonElement;
let btnMode: HTMLButtonElement;
let btnSend: HTMLButtonElement;
let inited = false;
let boundTabId: string | null = null;
let composing = false;

const saveDraft = debounce(() => scheduleSave(), 500);
const slashUsage = new Map<string, number>();

/* ------------------------------------------------------------------ */
/* Slash commands + models + modes                                     */
/* ------------------------------------------------------------------ */

const COMMAND_DESC: Record<string, string> = {
  compact: "压缩对话历史，释放上下文空间",
  clear: "清空当前会话上下文",
  context: "查看上下文窗口占用明细",
  usage: "查看会话用量、费用与限额",
  cost: "查看当前会话的 Token 用量与费用",
  model: "查看或切换当前模型",
  effort: "调整推理强度（low / medium / high / xhigh / max）",
  init: "分析代码库并生成 CLAUDE.md 项目说明",
  review: "审查当前改动或指定代码",
  "code-review": "审查当前分支的代码问题",
  "security-review": "对当前改动进行安全审查",
  doctor: "诊断 Claude Code 安装与配置",
  config: "打开配置文件",
  mcp: "管理 MCP 服务器连接",
  agents: "管理子代理",
  permissions: "查看或管理权限规则",
  memory: "编辑 CLAUDE.md 记忆文件",
  status: "查看会话与账户状态",
  bug: "报告问题或反馈",
  export: "导出当前会话",
  help: "查看帮助",
  simplify: "清理并简化改动过的代码",
  verify: "端到端验证当前改动",
  debug: "调试当前问题",
  run: "运行项目或技能",
  loop: "定时循环执行任务",
  batch: "批量处理任务",
  "deep-research": "深度研究并生成报告",
  "design-sync": "同步设计规范",
  "reload-plugins": "重新加载插件",
  "reload-skills": "重新加载技能",
  "list-agents": "列出可用子代理",
  "security-review-list": "查看安全审查记录",
  "update-config": "更新 Claude Code 配置",
  "fewer-permission-prompts": "减少权限询问",
  "plugin-authoring": "编写插件",
  "workflow-authoring": "编写工作流",
  "claude-api": "Claude API 参考",
  rename: "重命名当前会话",
  color: "设置会话颜色",
  focus: "切换专注模式",
  fast: "切换快速模式",
  insight: "查看使用洞察",
  insights: "查看使用洞察",
  import: "导入其他工具的配置",
  recap: "回顾本次会话",
  "team-onboarding": "团队上手引导",
  "auto-mode-setup": "配置 Auto 模式",
  autocompact: "配置自动压缩阈值",
  goal: "设置或查看当前目标",
  "output-style": "设置输出风格",
  "run-skill-generator": "生成新技能",
  "skill-doctor": "诊断技能问题",
  "heapdump": "导出内存快照",
};

const STATIC_COMMAND_ORDER = [
  "compact", "context", "usage", "model", "effort", "init", "review", "code-review",
  "security-review", "simplify", "verify", "debug", "mcp", "config", "permissions", "doctor",
];

const MODELS: Array<{ value: string; label: string; desc: string }> = [
  { value: "", label: "跟随设置", desc: "使用 Claude Code 配置的默认模型" },
  { value: "opus", label: "Opus", desc: "能力最强，适合复杂架构与难题" },
  { value: "sonnet", label: "Sonnet", desc: "速度与能力均衡，适合日常开发" },
  { value: "haiku", label: "Haiku", desc: "轻量快速，适合简单改动" },
  { value: "fable", label: "Fable", desc: "最新一代模型" },
];

const EFFORTS: Array<{ value: EffortLevel; label: string; desc: string }> = [
  { value: "", label: "默认", desc: "由 Claude Code 决定" },
  { value: "low", label: "Low", desc: "最快响应，最少思考" },
  { value: "medium", label: "Medium", desc: "平衡速度与思考深度" },
  { value: "high", label: "High", desc: "更充分的推理" },
  { value: "xhigh", label: "Extra high", desc: "深度推理，适合复杂任务" },
  { value: "max", label: "Max", desc: "最大推理强度，耗时更长" },
];

const EFFORT_LABEL: Record<string, string> = {
  "": "", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max",
};

export const MODES: Array<{ value: PermissionMode; label: string; desc: string; icon: string; danger?: boolean }> = [
  { value: "auto", label: "Auto", desc: "由模型判断风险：较低风险的操作自动执行，有风险的操作询问你", icon: "bolt" },
  { value: "default", label: "Manual", desc: "编辑文件和执行命令前都会询问你（默认）", icon: "shield" },
  { value: "acceptEdits", label: "Accept edits", desc: "自动接受文件编辑，执行命令仍会询问", icon: "edit" },
  { value: "plan", label: "Plan", desc: "只读规划模式：先调研并给出计划，不修改文件", icon: "list" },
  { value: "dontAsk", label: "Don't ask", desc: "不弹出权限询问：未明确允许的操作直接拒绝", icon: "ban" },
  { value: "bypassPermissions", label: "Bypass permissions", desc: "跳过所有权限检查，Claude 可执行任意命令（谨慎使用）", icon: "alert", danger: true },
];

const CODEX_MODES: typeof MODES = [
  { value: "default", label: "工作区写入", desc: "允许在工作区内修改文件，超出沙箱范围时可请求批准", icon: "edit" },
  { value: "plan", label: "只读", desc: "使用只读沙箱，禁止请求提升权限", icon: "shield" },
];

function modeInfo(tab: SessionTab) {
  if (currentProvider(getRuntime(tab.id)) === "codex")
    return CODEX_MODES.find(m => m.value === tab.codexMode) || CODEX_MODES[0];
  return MODES.find((m) => m.value === tab.mode) || MODES[0];
}

function modelLabel(tab: SessionTab, rt: ReturnType<typeof getRuntime>): string {
  if (currentProvider(rt) === "codex") {
    const model = tab.codexModel || (rt.provider === "codex" && rt.effectiveModel);
    return ["Codex", model !== "Codex" && model, EFFORT_LABEL[tab.codexEffort || ""]].filter(Boolean).join(" · ");
  }
  let name: string;
  if (tab.model) {
    const m = MODELS.find((x) => x.value === tab.model);
    name = m ? m.label : tab.model;
  } else {
    name = (rt.provider === "claude" && rt.effectiveModel) || "默认";
  }
  const eff = EFFORT_LABEL[tab.effort] || "";
  return eff ? `${name} ${eff}` : name;
}

/* ------------------------------------------------------------------ */
/* Init                                                                */
/* ------------------------------------------------------------------ */

export function initComposer(): void {
  if (inited) return;
  inited = true;
  textarea = document.getElementById("composer-input") as HTMLTextAreaElement;
  predictionGhost = document.getElementById("prediction-ghost")!;
  predictionText = document.getElementById("prediction-text")!;
  composerContext = document.getElementById("composer-context")!;
  composerEl = document.getElementById("composer")!;
  attachRow = document.getElementById("attachment-row")!;
  chipsRow = document.getElementById("context-chips")!;
  btnStop = document.getElementById("btn-stop") as HTMLButtonElement;
  btnAttach = document.getElementById("btn-attach") as HTMLButtonElement;
  btnModel = document.getElementById("btn-model") as HTMLButtonElement;
  btnMode = document.getElementById("btn-mode") as HTMLButtonElement;
  btnSend = document.getElementById("btn-send") as HTMLButtonElement;

  btnAttach.innerHTML = ico("attach");
  btnAttach.addEventListener("click", () => void pickAttachments());
  btnModel.addEventListener("click", () => openModelMenu());
  btnMode.addEventListener("click", () => openModeMenu());
  btnSend.addEventListener("click", () => void onSendClick());
  btnStop.innerHTML = ico("stop");
  btnStop.addEventListener("click", () => {
    const tab = activeSessionTab();
    if (tab) void interruptSession(tab);
  });
  // The context ring is a button: clicking it asks Claude to compact the conversation (/compact).
  const requestCompact = () => {
    const tab = activeSessionTab();
    if (!tab || composerContext.hidden || currentProvider(getRuntime(tab.id)) === "codex") return;
    const rt = getRuntime(tab.id);
    if (rt.historyLoading) return;
    const wasRunning = rt.running;
    void sendPrompt(tab, "/compact").then((ok) => {
      if (ok) toast(wasRunning ? "已请求压缩：当前任务完成后执行 /compact" : "已请求压缩上下文（/compact）", "info", 2200);
    });
  };
  composerContext.addEventListener("click", (ev) => {
    ev.stopPropagation();
    requestCompact();
  });
  composerContext.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      requestCompact();
    }
  });
  window.addEventListener("ccs-setting-changed", (ev) => {
    const key = (ev as CustomEvent).detail?.key;
    if (key === "contextUsageThreshold") {
      const tab = activeSessionTab();
      if (tab) updateContextChip(tab, getRuntime(tab.id));
    }
  });
  // Text inserted into the composer from elsewhere (quoting a reply, etc.).
  on("composer-insert", (p) => {
    const text = typeof p?.text === "string" ? p.text : "";
    if (!text) return;
    const tab = activeSessionTab();
    if (!tab) return;
    textarea.value = textarea.value ? `${textarea.value.replace(/\s*$/, "")}\n\n${text}` : text;
    tab.draft = textarea.value;
    saveDraft();
    autoResize();
    refreshSendEnabled();
    focusComposer();
    const end = textarea.value.length;
    textarea.setSelectionRange(end, end);
  });

  textarea.addEventListener("input", () => {
    const tab = activeSessionTab();
    if (tab) {
      tab.draft = textarea.value;
      saveDraft();
    }
    autoResize();
    refreshSendEnabled();
    updatePrediction(activeSessionTab());
    updateTriggerMenu();
  });
  textarea.addEventListener("click", () => updateTriggerMenu());
  textarea.addEventListener("keyup", (ev) => {
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(ev.key)) updateTriggerMenu();
  });
  textarea.addEventListener("keydown", onTextareaKeyDown);
  textarea.addEventListener("compositionstart", () => (composing = true));
  textarea.addEventListener("compositionend", () => (composing = false));
  textarea.addEventListener("focus", () => composerEl.classList.add("focused"));
  textarea.addEventListener("blur", () => {
    composerEl.classList.remove("focused");
    window.setTimeout(() => {
      if (document.activeElement !== textarea) closeTriggerMenu();
    }, 120);
  });
  textarea.addEventListener("paste", onPaste);
  composerEl.addEventListener("dragover", (ev) => {
    if (ev.dataTransfer?.types?.includes("Files")) {
      ev.preventDefault();
      composerEl.classList.add("dragging");
    }
  });
  composerEl.addEventListener("dragleave", () => composerEl.classList.remove("dragging"));
  composerEl.addEventListener("drop", (ev) => void onDrop(ev));

  window.addEventListener("keydown", (ev) => {
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && (ev.code === "KeyY" || ev.key.toLowerCase() === "y")) {
      ev.preventDefault();
      if (document.activeElement === textarea) textarea.blur();
      else if (activeSessionTab() && state.active?.kind === "session") focusComposer();
    }
  });
  document.addEventListener("pointerdown", (ev) => {
    if (!menuState) return;
    const t = ev.target as Node;
    if (menuEl?.contains(t) || composerEl.contains(t)) return;
    closeTriggerMenu();
  }, true);
  window.addEventListener("resize", () => {
    if (menuState) positionTriggerMenu();
  });
  window.addEventListener("blur", () => closeTriggerMenu());

  window.addEventListener("ccs-suggest", (ev) => {
    const text = (ev as CustomEvent).detail?.text;
    const tab = activeSessionTab();
    if (!tab || typeof text !== "string") return;
    tab.draft = text;
    textarea.value = text;
    autoResize();
    refreshSendEnabled();
    focusComposer();
  });

  on("active", () => {
    closeTriggerMenu();
    syncComposer(true);
  });
  on("session-draft", (p) => {
    const tab = activeSessionTab();
    if (!tab || (p?.tabId && p.tabId !== tab.id)) return;
    // takeBack: messages the CLI did not take were handed back to the draft (stop, refusal).
    if (p?.takeBack) {
      textarea.value = tab.draft;
      autoResize();
      refreshSendEnabled();
    }
    syncComposer(false);
  });
  on("session-running", () => syncComposer(false));
  on("session-meta", () => {
    updateModelChip();
    const tab = activeSessionTab();
    if (tab) updateContextChip(tab, getRuntime(tab.id));
  });
  on("session-suggestion", (p) => {
    const tab = activeSessionTab();
    if (!tab || (p?.tabId && p.tabId !== tab.id)) return;
    updatePrediction(tab);
  });
  on("sidebar", () => {
    if (state.active?.kind === "session") syncComposer(false);
  });
  syncComposer(true);
}

/* ------------------------------------------------------------------ */
/* Sync UI                                                             */
/* ------------------------------------------------------------------ */

export function syncComposer(forceBind = false): void {
  if (!inited) return;
  const tab = activeSessionTab();
  if (!tab) return;
  const rt = getRuntime(tab.id);
  if (forceBind || boundTabId !== tab.id) {
    boundTabId = tab.id;
    textarea.value = tab.draft;
    autoResize();
    if (!tab.draft && tab.title === "新会话" && state.active?.kind === "session") {
      window.setTimeout(() => {
        if (activeSessionTab()?.id === tab.id && state.active?.kind === "session") focusComposer();
      }, 30);
    }
  }
  renderAttachments(tab);
  // The session page takes the colour of the current permission mode (see chat.css).
  const sessionView = document.getElementById("session-view");
  if (sessionView) sessionView.dataset.mode = modeInfo(tab).value;
  updateModelChip();
  updateContextChip(tab, rt);
  updateModeChip(tab);
  refreshSendEnabled();
  renderContextChips(tab);
  composerEl.classList.toggle("is-running", rt.running);
  btnStop.hidden = !rt.running;
  btnStop.disabled = false;
  btnSend.innerHTML = ico("send");
  btnSend.title = rt.running ? "插入发送（消息会送达当前任务）" : "发送 (Enter)";
  btnSend.setAttribute("aria-label", rt.running ? "插入发送" : "发送");
  btnSend.classList.remove("stop");
  updatePrediction(tab);
}

function autoResize(): void {
  textarea.style.height = "auto";
  const h = Math.min(200, Math.max(24, textarea.scrollHeight));
  textarea.style.height = `${h}px`;
  composerEl.classList.toggle("multiline", h > 36);
}

function refreshSendEnabled(): void {
  const tab = activeSessionTab();
  if (!tab) return;
  const rt = getRuntime(tab.id);
  const hasContent = !!textarea.value.trim() || tab.attachments.length > 0 || (tab.contextFiles?.length ?? 0) > 0;
  btnSend.disabled = !hasContent;
  btnStop.hidden = !rt.running;
}

function updateContextChip(tab: SessionTab, rt: ReturnType<typeof getRuntime>): void {
  if (!composerContext) return;
  const codex = currentProvider(rt) === "codex";
  if (rt.provider && currentProvider(rt) !== rt.provider) { composerContext.hidden = true; return; }
  const u = rt.usage;
  const threshold = getContextUsageThreshold();
  const pct = u.contextWindow > 0 ? Math.min(100, Math.round((u.contextUsed / u.contextWindow) * 100)) : 0;
  // Shown only once usage passes the threshold (0 = always), as in the VS Code plugin.
  if (u.contextUsed > 0 && u.contextWindow > 0 && (threshold === 0 || pct >= threshold)) {
    const level = contextLevel(pct);
    composerContext.hidden = false;
    composerContext.innerHTML = `<span class="ctx-ring" style="--pct:${pct}"></span><span class="ctx-pct">${pct}%</span>`;
    composerContext.title = codex ? `上下文窗口占用：${pct}%\n${formatTokens(u.contextUsed)} / ${formatTokens(u.contextWindow)} tokens` : `上下文窗口占用：${pct}%\n${formatTokens(u.contextUsed)} / ${formatTokens(u.contextWindow)} tokens\n累计费用：${u.costUsd.toFixed(4)}\n点击立即压缩上下文（/compact）`;
    // The one place context usage is shown: amber from 70%, red from 85%, as claude-hud colours its bar.
    composerContext.classList.toggle("warn", level === "warn");
    composerContext.classList.toggle("high", level === "crit");
    composerContext.setAttribute("role", codex ? "status" : "button");
    composerContext.tabIndex = codex ? -1 : 0;
  } else {
    composerContext.hidden = true;
    composerContext.replaceChildren();
  }
  void tab;
}

function predictionPlaceholder(rt: ReturnType<typeof getRuntime> | undefined): string {
  if (currentProvider(rt) === "codex") return rt?.running
    ? "Codex 正在处理… 按 Enter 追加指示"
    : "给 Codex 分配任务…  (@ 文件 · Enter 发送 · Shift+Enter 换行)";
  return rt?.running
    ? "Claude 正在处理… 输入内容后按 Enter 将直接插入当前任务"
    : "给 Claude 分配任务…  (/ 命令 · @ 文件 · Enter 发送 · Shift+Enter 换行)";
}

function updatePrediction(tab: SessionTab | null): void {
  if (!predictionGhost) return;
  const rt = tab ? getRuntime(tab.id) : undefined;
  const suggestion = tab && rt && currentProvider(rt) === "claude" && !rt.running && textarea.value === "" ? rt.suggestion : null;
  if (suggestion) {
    predictionText.textContent = suggestion;
    predictionGhost.hidden = false;
    composerEl.classList.add("has-prediction");
    textarea.placeholder = "";
  } else {
    predictionGhost.hidden = true;
    composerEl.classList.remove("has-prediction");
    textarea.placeholder = predictionPlaceholder(rt);
  }
}

function acceptPrediction(): void {
  const tab = activeSessionTab();
  if (!tab) return;
  const rt = getRuntime(tab.id);
  const suggestion = rt.suggestion;
  if (currentProvider(rt) === "codex" || !suggestion || textarea.value !== "") return;
  rt.suggestion = null;
  textarea.value = suggestion;
  tab.draft = suggestion;
  saveDraft();
  autoResize();
  refreshSendEnabled();
  updatePrediction(tab);
  textarea.focus();
  const len = textarea.value.length;
  try {
    textarea.setSelectionRange(len, len);
  } catch {
    /* ignore */
  }
}

function updateModelChip(): void {
  const tab = activeSessionTab();
  if (!tab) return;
  const rt = getRuntime(tab.id);
  btnModel.innerHTML = `${ico("spark", "model-spark")}<span class="chip-text"></span>`;
  (btnModel.querySelector(".chip-text") as HTMLElement).textContent = modelLabel(tab, rt);
  btnModel.title = "切换模型与推理强度";
}

function updateModeChip(tab: SessionTab): void {
  const info = modeInfo(tab);
  btnMode.className = `chip-btn mode-chip mode-${info.value}`;
  btnMode.innerHTML = `${ico(info.icon)}<span class="chip-text">${info.label}</span>`;
  const rt = getRuntime(tab.id);
  btnMode.disabled = rt.running && rt.provider === "codex";
  btnMode.title = `权限模式：${info.label} — ${info.desc}`;
}

function renderAttachments(tab: SessionTab): void {
  if (!tab.attachments.length) {
    attachRow.hidden = true;
    attachRow.replaceChildren();
    return;
  }
  attachRow.hidden = false;
  const frag = document.createDocumentFragment();
  const project = projectById(tab.projectId);
  for (const att of tab.attachments) {
    const chip = document.createElement("div");
    const isImage = att.kind === "image" || !att.kind;
    chip.className = `att-chip${isImage ? "" : " att-doc"}`;
    const rm = document.createElement("button");
    rm.className = "att-remove";
    rm.type = "button";
    rm.title = isImage ? "移除图片" : "移除附件";
    rm.setAttribute("aria-label", `移除 ${att.name}`);
    rm.innerHTML = ico("close");
    rm.addEventListener("click", () => {
      tab.attachments = tab.attachments.filter((a) => a.id !== att.id);
      emit("session-draft", { tabId: tab.id });
    });
    if (isImage) {
      chip.title = `${att.name} · ${formatBytes(att.size)}`;
      const img = document.createElement("img");
      const url = imageDataUrl(att.mediaType, att.data);
      img.src = url;
      img.alt = att.name;
      img.addEventListener("click", () => openLightbox(url, att.name));
      const name = document.createElement("span");
      name.className = "att-name";
      name.textContent = att.name;
      chip.append(img, name, rm);
    } else {
      const kindLabel = att.kind === "pdf" ? "PDF 文档" : "文本文件";
      const note = att.truncated ? `\n文件较长，仅附加了开头约 ${formatBytes(MAX_TEXT_ATTACHMENT_BYTES)}` : "";
      chip.title = `${att.name} · ${formatBytes(att.size)} · ${kindLabel}，将作为文档附件读取${note}${att.path ? "\n点击预览原文件" : ""}`;
      const ic = document.createElement("span");
      ic.className = "att-ico";
      ic.innerHTML = fileIcon(att.path || att.name, 18);
      const texts = document.createElement("button");
      texts.type = "button";
      texts.className = "att-doc-text";
      texts.title = att.path ? "预览文件" : att.name;
      const name = document.createElement("span");
      name.className = "att-name";
      name.textContent = att.name;
      const size = document.createElement("span");
      size.className = "att-size";
      size.textContent = `${att.kind === "pdf" ? "PDF" : "文本"} · ${formatBytes(att.size)}${att.truncated ? " · 已截断" : ""}`;
      texts.append(name, size);
      if (att.path) {
        texts.addEventListener("click", () => {
          window.dispatchEvent(new CustomEvent("ccs-open-file", { detail: { path: att.path, projectId: project?.id } }));
        });
      } else {
        texts.disabled = true;
      }
      chip.append(ic, texts, rm);
    }
    frag.appendChild(chip);
  }
  attachRow.replaceChildren(frag);
}

/* ----------------------------- CLAUDE.md context chip ----------------------------- */

const claudeMdCache = new Map<string, boolean>();
let contextProbeToken = 0;

function rootKey(path: string): string {
  return scopeKey(toForward(normalizePath(path))).replace(/\/+$/, "");
}

function hasClaudeMdAt(path: string): boolean | null {
  const key = rootKey(path);
  const cached = state.dirCache.get(key);
  if (cached) {
    const has = cached.some((e) => !e.isDir && e.name.toLowerCase() === "claude.md");
    claudeMdCache.set(key, has);
    return has;
  }
  if (claudeMdCache.has(key)) return claudeMdCache.get(key)!;
  return null;
}

function probeRootAt(path: string): void {
  const key = rootKey(path);
  const token = ++contextProbeToken;
  void api
    .listDir(path)
    .then((res) => {
      state.dirCache.set(key, res.entries);
      const has = res.entries.some((e) => !e.isDir && e.name.toLowerCase() === "claude.md");
      claudeMdCache.set(key, has);
      if (token === contextProbeToken) renderContextChips(activeSessionTab());
    })
    .catch(() => {});
}

export function addContextFile(absPath: string): boolean {
  const tab = activeSessionTab();
  if (!tab || state.active?.kind !== "session") return false;
  const path = normalizePath(absPath);
  if (!path) return false;
  // 与 VS Code Claude Code 插件一致：当前打开/选中的文件上下文是单一状态，
  // 选择另一个文件会替换之前的文件，而不是叠加多个。
  if (Array.isArray(tab.contextFiles) && tab.contextFiles.length === 1 && samePath(tab.contextFiles[0], path)) {
    renderContextChips(tab);
    return true;
  }
  tab.contextFiles = [path];
  emit("session-draft", { tabId: tab.id });
  scheduleSave();
  renderContextChips(tab);
  focusComposer();
  return true;
}

function renderContextChips(tab: SessionTab | null): void {
  if (!chipsRow) return;
  if (!tab) {
    chipsRow.replaceChildren();
    return;
  }
  chipsRow.replaceChildren();
  const project = projectById(tab.projectId);
  if (project && currentProvider(getRuntime(tab.id)) === "claude") {
    const base = sessionCwd(tab) || project.path;
    const has = hasClaudeMdAt(base);
    if (has === null) {
      probeRootAt(base);
    } else {
      const filePath = joinPath(base, "CLAUDE.md");
      if (has && tab.includeClaudeMd) {
        const chip = document.createElement("div");
        chip.className = "ctx-chip";
        chip.title = "Claude Code 会自动读取项目根目录的 CLAUDE.md 作为上下文。点击预览。";
        const ic = document.createElement("span");
        ic.className = "ctx-ico";
        ic.innerHTML = fileIcon(filePath, 13);
        const label = document.createElement("span");
        label.className = "ctx-label";
        label.textContent = "CLAUDE.md";
        label.addEventListener("click", () => {
          window.dispatchEvent(new CustomEvent("ccs-open-file", { detail: { path: filePath, projectId: project.id } }));
        });
        const rm = document.createElement("button");
        rm.className = "ctx-remove";
        rm.type = "button";
        rm.title = "从上下文栏移除（不会删除文件；Claude Code 仍会读取它）";
        rm.innerHTML = ico("close");
        rm.addEventListener("click", () => {
          tab.includeClaudeMd = false;
          scheduleSave();
          renderContextChips(tab);
        });
        chip.append(ic, label, rm);
        chipsRow.appendChild(chip);
      } else if (has && !tab.includeClaudeMd) {
        const add = document.createElement("button");
        add.className = "ctx-chip ctx-add";
        add.type = "button";
        add.title = "把 CLAUDE.md 显示在上下文中";
        add.innerHTML = `${fileIcon(filePath, 13)}<span>+ CLAUDE.md</span>`;
        add.addEventListener("click", () => {
          tab.includeClaudeMd = true;
          scheduleSave();
          renderContextChips(tab);
        });
        chipsRow.appendChild(add);
      }
    }
  }
  // 文件上下文 chips（位于输入框下方、模型/模式按钮同一行，与 VS Code Claude Code 插件一致）
  const files = Array.isArray(tab.contextFiles) ? tab.contextFiles : [];
  for (const abs of files) {
    const chip = document.createElement("div");
    chip.className = "ctx-chip ctx-file-chip";
    chip.title = `已加入会话上下文：${abs}\n发送消息时会随提示一起提交；点击预览，× 移除`;
    const ic = document.createElement("span");
    ic.className = "ctx-ico";
    ic.innerHTML = fileIcon(abs, 13);
    const label = document.createElement("span");
    label.className = "ctx-label";
    label.textContent = abs.split(/[\\/]/).pop() || abs;
    label.addEventListener("click", () => {
      window.dispatchEvent(new CustomEvent("ccs-open-file", { detail: { path: abs, projectId: project?.id } }));
    });
    const rm = document.createElement("button");
    rm.className = "ctx-remove";
    rm.type = "button";
    rm.title = "移除文件上下文";
    rm.setAttribute("aria-label", `移除 ${label.textContent}`);
    rm.innerHTML = ico("close");
    rm.addEventListener("click", () => {
      tab.contextFiles = (tab.contextFiles || []).filter((p) => !samePath(p, abs));
      emit("session-draft", { tabId: tab.id });
      scheduleSave();
      renderContextChips(tab);
    });
    chip.append(ic, label, rm);
    chipsRow.appendChild(chip);
  }
}

export function focusComposer(): void {
  if (state.active?.kind !== "session") return;
  textarea.focus();
  const len = textarea.value.length;
  try {
    textarea.setSelectionRange(len, len);
  } catch {
    /* ignore */
  }
}

export function focusComposerAndSelect(): void {
  focusComposer();
  textarea.select();
}

/* ------------------------------------------------------------------ */
/* Sending                                                             */
/* ------------------------------------------------------------------ */

async function onSendClick(): Promise<void> {
  if (!activeSessionTab()) return;
  await submit();
}

async function submit(): Promise<void> {
  const tab = activeSessionTab();
  if (!tab) return;
  const rt = getRuntime(tab.id);
  const text = textarea.value.trim();
  if (!text && !tab.attachments.length && !(tab.contextFiles?.length ?? 0)) return;
  closeTriggerMenu();
  closePopover();
  if (tab.conversationId && !rt.historyLoaded) {
    if (rt.historyLoading) {
      toast("正在载入历史记录，请稍候再发送", "info", 1600);
      return;
    }
    await loadHistory(tab);
  }
  // While Claude is working, sendPrompt inserts the message into the running task instead of waiting.
  tab.draft = textarea.value;
  await sendPrompt(tab);
  // sendPrompt clears draft on success; keep textarea in sync either way.
  const cur = activeSessionTab();
  if (cur && cur.id === tab.id) {
    textarea.value = cur.draft;
    autoResize();
    refreshSendEnabled();
    focusComposer();
  }
}

/* ------------------------------------------------------------------ */
/* Attachments                                                         */
/* ------------------------------------------------------------------ */

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;
const PDF_EXT = /\.pdf$/i;
const SVG_EXT = /\.svg$/i;

function attachmentFull(tab: SessionTab): boolean {
  if (tab.attachments.length >= MAX_ATTACHMENTS) {
    toast(`一次最多添加 ${MAX_ATTACHMENTS} 个附件（图片与文件合计）`, "info", 2200);
    return true;
  }
  return false;
}

/** Push a finished attachment onto the tab and refresh the composer. */
function pushAttachment(tab: SessionTab, att: Attachment): boolean {
  if (attachmentFull(tab)) return false;
  tab.attachments.push(att);
  emit("session-draft", { tabId: tab.id });
  scheduleSave();
  return true;
}

/**
 * Attach a non-image file from disk. Text/code files become text documents (their content is sent
 * to Claude as a "document" block, like the VS Code plugin); PDFs become PDF documents; anything
 * else (binaries, audio, video) is refused with a hint.
 */
async function attachDocumentFromPath(path: string, tab: SessionTab): Promise<boolean> {
  if (attachmentFull(tab)) return false;
  const looksPdf = PDF_EXT.test(path);
  try {
    const data = await api.readPreview(path, MAX_TEXT_ATTACHMENT_BYTES);
    if (data.kind === "pdf") {
      if (data.size > MAX_PDF_ATTACHMENT_BYTES) {
        toast(`PDF 过大（${formatBytes(data.size)}，上限 ${formatBytes(MAX_PDF_ATTACHMENT_BYTES)}），未添加`, "info", 2800);
        return false;
      }
      if (!data.data || data.size === 0) {
        toast(`文件为空，未添加：${data.name}`, "info", 2200);
        return false;
      }
      return pushAttachment(tab, makePdfAttachment(data.name, data.data, data.size, path));
    }
    // SVG is previewed as an image, but it is plain text: send it as a text document.
    const isSvg = data.kind === "image" && /svg/i.test(data.mime || "") && SVG_EXT.test(path);
    const text = isSvg ? decodeBase64Text(data.data || "") : data.kind === "binary" || data.kind === "audio" || data.kind === "video" ? undefined : data.text;
    if (text === undefined) {
      if (looksPdf) throw new Error("不是有效的 PDF 文件");
      toast(`暂不支持添加此类型的文件：${data.name}\n支持图片、PDF 和文本/代码文件`, "info", 3000);
      return false;
    }
    if (!text.length) {
      toast(`文件为空，未添加：${data.name}`, "info", 2200);
      return false;
    }
    const truncated = !isSvg && data.truncated === true;
    const ok = pushAttachment(tab, makeTextAttachment(data.name, text, data.size, path, truncated));
    if (ok && truncated) {
      toast(`文件较长，已附加开头约 ${formatBytes(MAX_TEXT_ATTACHMENT_BYTES)}：${data.name}`, "info", 2800);
    }
    return ok;
  } catch (err) {
    toast(`无法添加文件：${err instanceof Error ? err.message : String(err)}`, "error");
    return false;
  }
}

async function attachFromPath(path: string, tab: SessionTab): Promise<boolean> {
  if (IMAGE_EXT.test(path)) {
    if (attachmentFull(tab)) return false;
    try {
      const data = await api.readPreview(path, 64);
      if (data.kind !== "image") throw new Error("不是图片文件");
      const url = `data:${data.mime};base64,${data.data}`;
      const att = await prepareImageAttachment(data.name, data.mime, url);
      return pushAttachment(tab, att);
    } catch (err) {
      toast(`无法添加图片：${err instanceof Error ? err.message : String(err)}`, "error");
      return false;
    }
  }
  // 其他文件：文本/代码、PDF 作为文档附件；不支持的二进制类型给出提示
  return attachDocumentFromPath(path, tab);
}

async function pickAttachments(): Promise<void> {
  const tab = activeSessionTab();
  if (!tab) return;
  let picks: string[] = [];
  try {
    picks = await api.pickFiles();
  } catch (err) {
    toast(`打开文件选择器失败：${err}`, "error");
    return;
  }
  for (const p of picks) await attachFromPath(p, tab);
}

async function attachFromFile(file: File, tab: SessionTab): Promise<void> {
  const anyFile = file as any;
  if (typeof anyFile.path === "string" && anyFile.path) {
    await attachFromPath(anyFile.path, tab);
    return;
  }
  const name = file.name || (file.type.startsWith("image/") ? "image.png" : "file.txt");
  if (file.type.startsWith("image/") && !SVG_EXT.test(name)) {
    if (attachmentFull(tab)) return;
    try {
      const dataUrl = await fileToDataUrl(file);
      const att = await prepareImageAttachment(name, file.type || "image/png", dataUrl);
      pushAttachment(tab, att);
    } catch (err) {
      toast(`无法添加图片：${err instanceof Error ? err.message : String(err)}`, "error");
    }
    return;
  }
  if (isPdfFile(name, file.type)) {
    if (attachmentFull(tab)) return;
    if (file.size > MAX_PDF_ATTACHMENT_BYTES) {
      toast(`PDF 过大（${formatBytes(file.size)}，上限 ${formatBytes(MAX_PDF_ATTACHMENT_BYTES)}），未添加`, "info", 2800);
      return;
    }
    if (file.size === 0) {
      toast(`文件为空，未添加：${name}`, "info", 2200);
      return;
    }
    try {
      const dataUrl = await fileToDataUrl(file);
      const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
      pushAttachment(tab, makePdfAttachment(name, base64, file.size));
    } catch (err) {
      toast(`无法添加文件：${err instanceof Error ? err.message : String(err)}`, "error");
    }
    return;
  }
  if (isTextFile(name, file.type) || SVG_EXT.test(name)) {
    if (attachmentFull(tab)) return;
    if (file.size === 0) {
      toast(`文件为空，未添加：${name}`, "info", 2200);
      return;
    }
    try {
      const truncated = file.size > MAX_TEXT_ATTACHMENT_BYTES;
      const slice = truncated ? file.slice(0, MAX_TEXT_ATTACHMENT_BYTES) : file;
      const text = await slice.text();
      if (!text.length) {
        toast(`文件为空，未添加：${name}`, "info", 2200);
        return;
      }
      const ok = pushAttachment(tab, makeTextAttachment(name, text, file.size, undefined, truncated));
      if (ok && truncated) toast(`文件较长，已附加开头约 ${formatBytes(MAX_TEXT_ATTACHMENT_BYTES)}：${name}`, "info", 2800);
    } catch (err) {
      toast(`无法添加文件：${err instanceof Error ? err.message : String(err)}`, "error");
    }
    return;
  }
  toast(`暂不支持添加此类型的文件：${name}\n支持图片、PDF 和文本/代码文件`, "info", 3000);
}

function onPaste(ev: ClipboardEvent): void {
  const tab = activeSessionTab();
  if (!tab) return;
  const items = ev.clipboardData?.items;
  if (!items) return;
  const files: File[] = [];
  for (const item of items) {
    if (item.kind === "file") {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  if (!files.length) return;
  ev.preventDefault();
  void (async () => {
    for (const f of files) await attachFromFile(f, tab);
  })();
}

async function onDrop(ev: DragEvent): Promise<void> {
  composerEl.classList.remove("dragging");
  const tab = activeSessionTab();
  if (!tab || !ev.dataTransfer) return;
  const files = [...ev.dataTransfer.files];
  if (!files.length) return;
  ev.preventDefault();
  for (const f of files) await attachFromFile(f, tab);
}

/** Insert a file mention (@relative/path) into the active session's composer. */
export function insertFileMention(absPath: string): boolean {
  const tab = activeSessionTab();
  if (!tab) return false;
  const project = projectById(tab.projectId);
  const base = sessionCwd(tab) || project?.path;
  let mention = absPath;
  if (base) {
    const rel = relativePath(base, absPath);
    if (rel && rel !== absPath && isPathInside(base, absPath)) mention = rel;
  }
  mention = mention.replace(/\\/g, "/");
  if (textarea.value.includes(`@${mention}`)) {
    focusComposer();
    return true;
  }
  const prefix = textarea.value && !/\s$/.test(textarea.value) ? " " : "";
  insertAtCaret(`${prefix}@${mention} `);
  return true;
}

function insertAtCaret(text: string): void {
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? start;
  const value = textarea.value.slice(0, start) + text + textarea.value.slice(end);
  textarea.value = value;
  const pos = start + text.length;
  textarea.setSelectionRange(pos, pos);
  const tab = activeSessionTab();
  if (tab) {
    tab.draft = value;
    saveDraft();
  }
  autoResize();
  refreshSendEnabled();
  textarea.focus();
}

/* ------------------------------------------------------------------ */
/* Textarea keys + trigger menus (/ and @)                             */
/* ------------------------------------------------------------------ */

interface TriggerState {
  kind: "slash" | "mention";
  query: string;
  start: number;
  end: number;
  items: Array<{ value: string; label: string; desc?: string; hint?: string }>;
  active: number;
  loading: boolean;
  token: number;
}

let menuState: TriggerState | null = null;
let menuEl: HTMLElement | null = null;
let searchTimer: number | undefined;
let searchToken = 0;
const searchCache = new Map<string, string[]>();

function onTextareaKeyDown(ev: KeyboardEvent): void {
  if (ev.key === "Tab" && !ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey && !predictionGhost.hidden) {
    ev.preventDefault();
    ev.stopPropagation();
    acceptPrediction();
    return;
  }
  if (ev.key === "Escape" && !predictionGhost.hidden) {
    ev.preventDefault();
    ev.stopPropagation();
    const tab = activeSessionTab();
    if (tab) {
      getRuntime(tab.id).suggestion = null;
      updatePrediction(tab);
    }
    return;
  }
  if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing && !composing) {
    if (menuState) {
      ev.preventDefault();
      selectTriggerItem(menuState.active);
      return;
    }
    ev.preventDefault();
    void submit();
    return;
  }
  if (menuState) {
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      moveMenu(1);
      return;
    }
    if (ev.key === "ArrowUp") {
      ev.preventDefault();
      moveMenu(-1);
      return;
    }
    if (ev.key === "Tab") {
      ev.preventDefault();
      selectTriggerItem(menuState.active);
      return;
    }
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closeTriggerMenu();
      return;
    }
  }
  if (ev.key === "Escape" && !isPopoverOpen()) {
    // Let Esc bubble to global handlers (nothing to do here).
  }
}

function slashItems(query: string, tab: SessionTab): TriggerState["items"] {
  const rt = getRuntime(tab.id);
  const names = new Set<string>();
  const init = rt.init;
  if (init) {
    for (const n of init.slashCommands) names.add(n);
    for (const n of init.skills) names.add(n);
  }
  for (const n of STATIC_COMMAND_ORDER) names.add(n);
  const q = query.toLowerCase();
  const ordered: string[] = [];
  for (const n of STATIC_COMMAND_ORDER) if (names.has(n)) {
    ordered.push(n);
    names.delete(n);
  }
  for (const n of [...names].sort()) {
    if (!n.startsWith("__") && n !== "workflow-launch-exec" && n !== "workflow_launch") ordered.push(n);
  }
  const items = ordered
    .filter((n) => !q || n.toLowerCase().includes(q))
    .map((n) => ({
      value: n,
      label: `/${n}`,
      desc: COMMAND_DESC[n] || "运行斜杠命令",
    }));
  // Frequently used commands float to the top for an empty query.
  if (!q) {
    items.sort((a, b) => (slashUsage.get(b.value) || 0) - (slashUsage.get(a.value) || 0));
  }
  return items.slice(0, 80);
}

function updateTriggerMenu(): void {
  const tab = activeSessionTab();
  if (!tab || state.active?.kind !== "session") return;
  const value = textarea.value;
  const caret = textarea.selectionStart ?? value.length;
  if (textarea.selectionStart !== textarea.selectionEnd) {
    closeTriggerMenu();
    return;
  }
  // Slash: the whole input starts with "/" and has no whitespace yet.
  const slash = /^\/([^\s]*)$/.exec(value);
  if (slash && currentProvider(getRuntime(tab.id)) === "claude") {
    const query = slash[1];
    const items = slashItems(query, tab);
    openTriggerMenu({ kind: "slash", query, start: 0, end: value.length, items, active: 0, loading: false, token: 0 });
    return;
  }
  // Mention: last "@" before the caret, preceded by whitespace/start/bracket.
  const before = value.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at >= 0 && !/\s/.test(before.slice(at + 1)) && at + 1 <= caret) {
    const prev = at > 0 ? before[at - 1] : "";
    if (!prev || /[\s(\[{,，。；;:]/.test(prev)) {
      const query = before.slice(at + 1);
      const project = projectById(tab.projectId);
      if (!project) {
        closeTriggerMenu();
        return;
      }
      const cwd = sessionCwd(tab) || project.path;
      const key = `${rootKey(cwd)}|${query}`;
      const cached = searchCache.get(key);
      const token = ++searchToken;
      if (cached) {
        const items = cached.map((p) => ({ value: p, label: p }));
        openTriggerMenu({ kind: "mention", query, start: at, end: caret, items, active: 0, loading: false, token });
        return;
      }
      openTriggerMenu({ kind: "mention", query, start: at, end: caret, items: [], active: 0, loading: true, token });
      if (searchTimer) window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(async () => {
        try {
          const results = await api.searchFiles(cwd, query, 40);
          if (searchCache.size > 80) searchCache.clear();
          searchCache.set(key, results);
          if (menuState && menuState.kind === "mention" && menuState.token === token) {
            menuState.items = results.map((p) => ({ value: p, label: p }));
            menuState.loading = false;
            menuState.active = 0;
            renderTriggerMenu();
          }
        } catch {
          if (menuState && menuState.token === token) {
            menuState.loading = false;
            menuState.items = [];
            renderTriggerMenu();
          }
        }
      }, 60);
      return;
    }
  }
  closeTriggerMenu();
}

function openTriggerMenu(next: TriggerState): void {
  const prev = menuState;
  const same = prev && prev.kind === next.kind && prev.query === next.query && !next.loading && !prev.loading && prev.items.length === next.items.length;
  menuState = next;
  if (same && menuEl) {
    // Items for the same query did not change; keep existing DOM.
    if (prev.active !== next.active) {
      prev.active = next.active;
    }
    return;
  }
  renderTriggerMenu();
}

function closeTriggerMenu(): void {
  if (searchTimer) {
    window.clearTimeout(searchTimer);
    searchTimer = undefined;
  }
  menuState = null;
  if (menuEl) {
    menuEl.remove();
    menuEl = null;
  }
}

function moveMenu(delta: number): void {
  if (!menuState || !menuState.items.length) return;
  const n = menuState.items.length;
  menuState.active = (menuState.active + delta + n) % n;
  if (menuEl) {
    menuEl.querySelectorAll(".cmenu-item").forEach((el, i) => {
      el.classList.toggle("active", i === menuState!.active);
      if (i === menuState!.active) el.scrollIntoView({ block: "nearest" });
    });
  }
}

function selectTriggerItem(index: number): void {
  const st = menuState;
  if (!st) return;
  const item = st.items[index];
  if (!item) return;
  const value = textarea.value;
  let insert = "";
  if (st.kind === "slash") {
    insert = `/${item.value} `;
    slashUsage.set(item.value, (slashUsage.get(item.value) || 0) + 1);
  } else {
    insert = `@${item.value} `;
  }
  const newValue = value.slice(0, st.start) + insert + value.slice(st.end);
  textarea.value = newValue;
  const pos = st.start + insert.length;
  textarea.setSelectionRange(pos, pos);
  const tab = activeSessionTab();
  if (tab) {
    tab.draft = newValue;
    saveDraft();
  }
  closeTriggerMenu();
  autoResize();
  refreshSendEnabled();
  textarea.focus();
}

function renderTriggerMenu(): void {
  const st = menuState;
  if (!st) {
    closeTriggerMenu();
    return;
  }
  if (!menuEl) {
    menuEl = document.createElement("div");
    menuEl.className = "composer-menu scroll";
    menuEl.addEventListener("mousedown", (ev) => ev.preventDefault());
    document.body.appendChild(menuEl);
  }
  menuEl.dataset.kind = st.kind;
  const frag = document.createDocumentFragment();
  const head = document.createElement("div");
  head.className = "cmenu-head";
  if (st.kind === "slash") {
    head.innerHTML = `<span>斜杠命令</span><span class="cmenu-hint">↑↓ 选择 · Enter 确认 · Esc 关闭</span>`;
  } else {
    head.innerHTML = `<span>引用项目文件</span><span class="cmenu-hint">${st.query ? `匹配 “${escapeText(st.query)}”` : "输入文件名筛选"}</span>`;
  }
  frag.appendChild(head);
  if (st.loading) {
    const loading = document.createElement("div");
    loading.className = "cmenu-empty";
    loading.textContent = "正在搜索项目文件…";
    frag.appendChild(loading);
  } else if (!st.items.length) {
    const empty = document.createElement("div");
    empty.className = "cmenu-empty";
    empty.textContent = st.kind === "mention" ? "没有匹配的文件（已忽略 node_modules、.git 等目录）" : "没有匹配的命令";
    frag.appendChild(empty);
  } else {
    const list = document.createElement("div");
    list.className = "cmenu-list";
    st.items.forEach((item, idx) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = `cmenu-item${idx === st.active ? " active" : ""}`;
      if (st.kind === "mention") {
        const ic = document.createElement("span");
        ic.className = "cmenu-ico";
        ic.innerHTML = fileIcon(item.value, 14);
        row.appendChild(ic);
        const label = document.createElement("span");
        label.className = "cmenu-label cmenu-path";
        label.textContent = item.label;
        row.appendChild(label);
      } else {
        const label = document.createElement("span");
        label.className = "cmenu-label cmenu-cmd";
        label.textContent = item.label;
        const desc = document.createElement("span");
        desc.className = "cmenu-desc";
        desc.textContent = item.desc || "";
        row.append(label, desc);
      }
      row.addEventListener("mouseenter", () => {
        if (!menuState) return;
        menuState.active = idx;
        menuEl?.querySelectorAll(".cmenu-item").forEach((el, i) => el.classList.toggle("active", i === idx));
      });
      row.addEventListener("click", () => selectTriggerItem(idx));
      list.appendChild(row);
    });
    frag.appendChild(list);
  }
  menuEl.replaceChildren(frag);
  positionTriggerMenu();
  const active = menuEl.querySelector(".cmenu-item.active") as HTMLElement | null;
  if (active) active.scrollIntoView({ block: "nearest" });
}

function positionTriggerMenu(): void {
  if (!menuEl) return;
  const rect = composerEl.getBoundingClientRect();
  const maxH = Math.min(340, Math.max(180, rect.top - 24));
  menuEl.style.left = `${Math.round(rect.left)}px`;
  menuEl.style.width = `${Math.round(rect.width)}px`;
  menuEl.style.bottom = `${Math.round(window.innerHeight - rect.top + 8)}px`;
  menuEl.style.maxHeight = `${maxH}px`;
}

function escapeText(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
}

/* ------------------------------------------------------------------ */
/* Model / mode popovers                                               */
/* ------------------------------------------------------------------ */

function popoverMenu(): HTMLElement {
  const menu = document.createElement("div");
  menu.className = "menu";
  return menu;
}

function openModelMenu(): void {
  const tab = activeSessionTab();
  if (!tab) return;
  if (isPopoverOpen(btnModel)) {
    closePopover();
    return;
  }
  const rt = getRuntime(tab.id);
  const menu = popoverMenu();
  const section = (text: string) => {
    const s = document.createElement("div");
    s.className = "menu-section";
    s.textContent = text;
    menu.appendChild(s);
  };
  const item = (opts: { selected?: boolean; title: string; desc?: string; disabled?: boolean; onClick: () => void; icon?: string; danger?: boolean }) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `menu-item${opts.selected ? " selected" : ""}${opts.disabled ? " disabled" : ""}${opts.danger ? " danger" : ""}`;
    b.disabled = !!opts.disabled;
    const check = document.createElement("span");
    check.className = "mi-check";
    check.innerHTML = opts.selected ? ico("check") : "";
    const body = document.createElement("span");
    body.className = "mi-body";
    const t = document.createElement("span");
    t.className = "mi-label";
    t.textContent = opts.title;
    body.appendChild(t);
    if (opts.desc) {
      const d = document.createElement("span");
      d.className = "mi-desc";
      d.textContent = opts.desc;
      body.appendChild(d);
    }
    b.append(check, body);
    b.addEventListener("click", () => {
      closePopover();
      opts.onClick();
    });
    menu.appendChild(b);
  };

  const codex = currentProvider(rt) === "codex";
  section(codex ? "Codex 模型" : "模型");
  if (codex) {
    item({ title: "跟随设置", desc: "使用 Codex CLI 配置的默认模型", selected: !tab.codexModel,
      disabled: rt.running, onClick: () => changeModel(tab, "") });
    item({ title: tab.codexModel || "指定模型…", desc: "输入当前账号可用的模型 ID", selected: !!tab.codexModel,
      disabled: rt.running, onClick: async () => {
        const model = await promptTextDialog({ title: "Codex 模型 ID", value: tab.codexModel });
        if (model?.trim()) changeModel(tab, model.trim());
      } });
  } else for (const m of MODELS) {
    const desc = m.value === "" && rt.provider === "claude" && rt.effectiveModel ? `${m.desc}（当前：${rt.effectiveModel}）` : m.desc;
    item({
      title: m.label,
      desc,
      selected: tab.model === m.value,
      onClick: () => changeModel(tab, m.value),
    });
  }
  menu.appendChild(Object.assign(document.createElement("div"), { className: "menu-sep" }));
  section(rt.running ? "推理强度（当前任务结束后可调整）" : "推理强度（Effort）");
  for (const e of EFFORTS) {
    if (codex && e.value === "max") continue;
    item({
      title: e.label,
      desc: codex && !e.value ? "由 Codex 决定" : e.desc,
      selected: (codex ? tab.codexEffort || "" : tab.effort) === e.value,
      disabled: rt.running,
      onClick: () => changeEffort(tab, e.value),
    });
  }
  openPopover(btnModel, menu, { placement: "top", align: "start", width: 300, className: "model-menu" });
}

async function openModeMenu(): Promise<void> {
  const tab = activeSessionTab();
  if (!tab) return;
  if (isPopoverOpen(btnMode)) {
    closePopover();
    return;
  }
  const menu = popoverMenu();
  const head = document.createElement("div");
  head.className = "menu-section";
  head.textContent = "权限模式";
  menu.appendChild(head);
  const selected = modeInfo(tab).value;
  for (const m of currentProvider(getRuntime(tab.id)) === "codex" ? CODEX_MODES : MODES) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `menu-item mode-item${m.value === selected ? " selected" : ""}${m.danger ? " danger" : ""}`;
    const ic = document.createElement("span");
    ic.className = `mi-icon mode-ico mode-${m.value}`;
    ic.innerHTML = ico(m.icon);
    const body = document.createElement("span");
    body.className = "mi-body";
    const t = document.createElement("span");
    t.className = "mi-label";
    t.textContent = m.label;
    const d = document.createElement("span");
    d.className = "mi-desc";
    d.textContent = m.desc;
    body.append(t, d);
    const check = document.createElement("span");
    check.className = "mi-check";
    check.innerHTML = m.value === selected ? ico("check") : "";
    b.append(ic, body, check);
    b.addEventListener("click", async () => {
      closePopover();
      if (m.value === selected) return;
      if (m.value === "bypassPermissions") {
        const ok = await confirmDialog({
          title: "启用 Bypass permissions？",
          message: "该模式会跳过所有权限检查，Claude 可以不经确认执行任何命令和文件修改。\n只建议在隔离的沙箱或完全可信的环境中使用。",
          confirmText: "我了解风险，启用",
          danger: true,
        });
        if (!ok) return;
      }
      changeMode(tab, m.value);
      const running = getRuntime(tab.id).running;
      toast(running ? `权限模式已切换为 ${m.label}，当前任务立即按新权限执行` : `权限模式已切换为 ${m.label}`, "info", running ? 2400 : 1800);
    });
    menu.appendChild(b);
  }
  openPopover(btnMode, menu, { placement: "top", align: "end", width: 330, className: "mode-menu" });
}

