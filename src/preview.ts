import { api } from "./backend";
import { confirmDiscardEdits, editorLabel, fileEdits, serializeEdit, startEdit, type FileEdit } from "./fileEditor";
import { fileIcon, ico } from "./icons";
import { highlightCode, renderMarkdown, resolveLang, splitFrontMatter } from "./markdown";
import { activeFileTab, dirname, emit, on, projectById, relativePath, state, toast } from "./state";
import { closeTab } from "./tabs";
import type { FilePreviewData, FileTab, GitFileDiff } from "./types";
import { copyText } from "./ui";
import { formatBytes, formatClock } from "./util";

const cache = new Map<string, FilePreviewData>();
const diffCache = new Map<string, GitFileDiff>();
const blobUrls = new Map<string, string>();
const htmlUrls = new Map<string, string>();
const htmlMode = new Map<string, "source" | "preview">();
const zoomState = new Map<string, number>();
let viewEl: HTMLElement;
let inited = false;
let renderToken = 0;

export function initPreview(): void {
  if (inited) return;
  inited = true;
  viewEl = document.getElementById("preview-view")!;
  on("active", () => {
    const tab = activeFileTab();
    if (tab) {
      void showFile(tab);
    } else {
      ++renderToken;
      // Hidden DOM can keep thousands of highlighted spans, media decoders or an iframe alive.
      viewEl.replaceChildren();
    }
    // Media bytes are outside the text cache budget. Keep only the visible tab's URLs.
    for (const urls of [blobUrls, htmlUrls]) {
      for (const [id, url] of urls) {
        if (id === tab?.id) continue;
        URL.revokeObjectURL(url);
        urls.delete(id);
      }
    }
  });
  on("preview", (p) => {
    const tab = activeFileTab();
    if (tab && tab.id === p?.tabId) {
      if (typeof p.line === "number") tab.line = p.line;
      renderPreview(tab);
      if (tab.line) scrollToLine(tab.line);
    }
  });
  on("tabs", pruneCache);
}

const MAX_PREVIEW_CACHE = 3;
/** Total characters (text + base64) allowed across cached previews. */
const MAX_PREVIEW_CACHE_CHARS = 20 * 1024 * 1024;
const MAX_DIFF_CACHE = 4;
const MAX_DIFF_CACHE_CHARS = 8 * 1024 * 1024;
const MAX_DIFF_RENDER_CHARS = 1_200_000;

function previewEntryChars(d: FilePreviewData): number {
  return (d.text?.length || 0) + (d.data?.length || 0);
}

function evictPreviewEntry(id: string): void {
  cache.delete(id);
  diffCache.delete(id);
  const b = blobUrls.get(id);
  if (b) {
    URL.revokeObjectURL(b);
    blobUrls.delete(id);
  }
  const h = htmlUrls.get(id);
  if (h) {
    URL.revokeObjectURL(h);
    htmlUrls.delete(id);
  }
  htmlMode.delete(id);
  zoomState.delete(id);
}

/** Bound how many / how many bytes of file previews (text / base64 media) stay cached across tabs. */
function prunePreviewMemory(keepId: string): void {
  let total = 0;
  for (const d of cache.values()) total += previewEntryChars(d);
  for (const [id, data] of cache) {
    if (cache.size <= MAX_PREVIEW_CACHE && total <= MAX_PREVIEW_CACHE_CHARS) break;
    // An open editor needs its original bytes for conflict detection on save.
    if (id === keepId || fileEdits.has(id)) continue;
    total -= previewEntryChars(data);
    evictPreviewEntry(id);
  }
}

function pruneDiffMemory(keepId: string): void {
  let total = 0;
  for (const d of diffCache.values()) total += d.patch?.length || 0;
  while (diffCache.size > 1 && (diffCache.size > MAX_DIFF_CACHE || total > MAX_DIFF_CACHE_CHARS)) {
    const first = diffCache.keys().next().value as string | undefined;
    if (!first || first === keepId) break;
    const d = diffCache.get(first);
    if (d) total -= d.patch?.length || 0;
    diffCache.delete(first);
  }
}

function pruneCache(): void {
  for (const id of [...cache.keys()]) {
    if (!state.fileTabs.has(id)) cache.delete(id);
  }
  for (const id of [...blobUrls.keys()]) {
    if (!state.fileTabs.has(id)) {
      URL.revokeObjectURL(blobUrls.get(id)!);
      blobUrls.delete(id);
    }
  }
  for (const id of [...htmlMode.keys()]) {
    if (!state.fileTabs.has(id)) {
      htmlMode.delete(id);
      const u = htmlUrls.get(id);
      if (u) {
        URL.revokeObjectURL(u);
        htmlUrls.delete(id);
      }
    }
  }
  for (const id of [...zoomState.keys()]) {
    if (!state.fileTabs.has(id)) zoomState.delete(id);
  }
  for (const id of fileEdits.keys()) {
    if (!state.fileTabs.has(id)) fileEdits.delete(id);
  }
  for (const id of [...diffCache.keys()]) {
    if (!state.fileTabs.has(id)) diffCache.delete(id);
  }
}

/** Extensions the backend previews as media: their bytes never travel through the JSON payload. */
const MEDIA_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg|pdf|mp3|wav|ogg|m4a|flac|aac|mp4|webm|mov|m4v|ogv)$/i;

export async function showFile(tab: FileTab, force = false): Promise<void> {
  if (tab.diff) {
    await showDiffFile(tab, force);
    return;
  }
  if (force && fileEdits.has(tab.id)) {
    if (!(await confirmDiscardEdits([tab.id])) || activeFileTab()?.id !== tab.id) return;
    fileEdits.delete(tab.id);
    cache.delete(tab.id);
  }
  const token = ++renderToken;
  if (!force && cache.has(tab.id)) {
    renderPreview(tab);
    return;
  }
  if (force) {
    // Re-reads must pick up the file's new bytes, not the cached object URL.
    const old = blobUrls.get(tab.id);
    if (old) {
      URL.revokeObjectURL(old);
      blobUrls.delete(tab.id);
    }
  }
  viewEl.hidden = false;
  viewEl.replaceChildren();
  const loading = document.createElement("div");
  loading.className = "preview-loading";
  loading.innerHTML = `<div class="spinner"></div><div>正在读取 ${escapeText(tab.name)}…</div>`;
  viewEl.appendChild(loading);
  try {
    // Media files: metadata only here; the bytes are fetched as a binary blob URL when rendered.
    const data = await api.readPreview(tab.path, MEDIA_EXT.test(tab.path) ? 0 : 420_000);
    if (token !== renderToken || !state.fileTabs.has(tab.id)) return;
    cache.delete(tab.id);
    cache.set(tab.id, data);
    prunePreviewMemory(tab.id);
    if (state.active?.kind !== "file" || state.active.id !== tab.id) return;
    renderPreview(tab);
  } catch (err) {
    if (token !== renderToken) return;
    renderError(tab, err instanceof Error ? err.message : String(err));
  }
}

function escapeText(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
}

function renderError(tab: FileTab, message: string): void {
  viewEl.hidden = false;
  viewEl.replaceChildren();
  const wrap = document.createElement("div");
  wrap.className = "preview-error";
  wrap.innerHTML = `<div class="pe-icon">${ico("alert")}</div>`;
  const h = document.createElement("div");
  h.className = "pe-title";
  h.textContent = "无法预览此文件";
  const p = document.createElement("div");
  p.className = "pe-path";
  p.textContent = tab.path;
  const m = document.createElement("div");
  m.className = "pe-msg";
  m.textContent = message;
  const actions = document.createElement("div");
  actions.className = "pe-actions";
  const retry = document.createElement("button");
  retry.className = "btn btn-ghost";
  retry.textContent = "重试";
  retry.addEventListener("click", () => void showFile(tab, true));
  const open = document.createElement("button");
  open.className = "btn btn-ghost";
  open.textContent = "用系统程序打开";
  open.addEventListener("click", () => void api.openExternalPath(tab.path).catch((e) => toast(String(e), "error")));
  const close = document.createElement("button");
  close.className = "btn btn-primary";
  close.textContent = "关闭标签页";
  close.addEventListener("click", () => void closeTab({ kind: "file", id: tab.id }));
  actions.append(retry, open, close);
  wrap.append(h, p, m, actions);
  viewEl.appendChild(wrap);
}

function renderHeader(tab: FileTab, data: FilePreviewData): { header: HTMLElement; extra: HTMLElement } {
  const header = document.createElement("header");
  header.className = "preview-header";
  const icon = document.createElement("span");
  icon.className = "ph-icon";
  icon.innerHTML = fileIcon(tab.path, 18);
  const info = document.createElement("div");
  info.className = "ph-info";
  const title = document.createElement("div");
  title.className = "ph-name";
  title.textContent = data.name;
  const project = projectById(tab.projectId);
  const rel = project ? relativePath(project.path, tab.path) : "";
  const pathEl = document.createElement("div");
  pathEl.className = "ph-path";
  pathEl.textContent = rel && rel !== tab.path ? rel : dirname(tab.path);
  pathEl.title = tab.path;
  info.append(title, pathEl);
  header.append(icon, info);

  const meta = document.createElement("div");
  meta.className = "ph-meta";
  const chip = (text: string, cls = "") => {
    const s = document.createElement("span");
    s.className = `ph-chip ${cls}`;
    s.textContent = text;
    meta.appendChild(s);
    return s;
  };
  const label = editorLabel(data);
  if (label === ".env") chip("ENV", "ext");
  else if (data.ext) chip(data.ext.toUpperCase(), "ext");
  chip(formatBytes(data.size));
  if (typeof data.lines === "number" && data.kind !== "image") chip(`${data.lines} 行`);
  if (data.kind === "image" || data.kind === "video") {
    const dim = chip("读取尺寸…", "dims");
    dim.dataset.dims = "1";
  }
  if (tab.line) chip(`第 ${tab.line} 行`, "line");
  header.appendChild(meta);

  const extra = document.createElement("div");
  extra.className = "ph-extra";
  const actions = document.createElement("div");
  actions.className = "ph-actions";
  header.appendChild(extra);

  const action = (iconName: string, title: string, fn: () => void, cls = "") => {
    const b = document.createElement("button");
    b.className = `icon-btn ph-btn ${cls}`;
    b.title = title;
    b.setAttribute("aria-label", title);
    b.innerHTML = ico(iconName);
    b.addEventListener("click", fn);
    actions.appendChild(b);
    return b;
  };

  if (label && !fileEdits.has(tab.id)) {
    const edit = document.createElement("button");
    edit.className = "btn btn-ghost ph-toggle";
    edit.innerHTML = `${ico("edit")}<span>编辑</span>`;
    edit.title = data.truncated ? "文件过大（仅加载了开头部分），暂不支持在应用内编辑" : `编辑 ${label} 文件`;
    edit.addEventListener("click", () => {
      if (data.truncated) {
        toast("文件过大（仅加载了开头部分），暂不支持在应用内编辑", "info", 2800);
        return;
      }
      fileEdits.set(tab.id, startEdit(data.text ?? ""));
      renderPreview(tab);
    });
    actions.appendChild(edit);
  }
  if (data.kind === "html") {
    const cur = htmlMode.get(tab.id) || "source";
    const toggle = document.createElement("button");
    toggle.className = "btn btn-ghost ph-toggle";
    toggle.innerHTML = `${ico(cur === "source" ? "eye" : "code")}<span>${cur === "source" ? "预览" : "源码"}</span>`;
    toggle.title = cur === "source" ? "在沙箱中预览 HTML" : "查看源码";
    toggle.addEventListener("click", () => {
      htmlMode.set(tab.id, cur === "source" ? "preview" : "source");
      renderPreview(tab);
    });
    actions.appendChild(toggle);
  }
  action("copy", "复制文件路径", () => void copyText(tab.path, "已复制文件路径"));
  action("refresh", "重新读取文件", () => void showFile(tab, true));
  action("external", "用系统默认程序打开", () => {
    void api.openExternalPath(tab.path).catch((e) => toast(`无法打开：${e}`, "error"));
  });
  action("close", "关闭预览", () => void closeTab({ kind: "file", id: tab.id }));
  header.appendChild(actions);
  return { header, extra };
}

function renderPreview(tab: FileTab): void {
  if (activeFileTab()?.id !== tab.id) return;
  const data = cache.get(tab.id);
  if (!data) return;
  viewEl.hidden = false;
  viewEl.replaceChildren();
  viewEl.dataset.kind = data.kind;

  const { header, extra } = renderHeader(tab, data);
  const body = document.createElement("div");
  body.className = "preview-body";
  viewEl.append(header, body);

  const edit = fileEdits.get(tab.id);
  if (edit) {
    renderTextEditor(tab, data, body, edit);
    return;
  }
  switch (data.kind) {
    case "markdown":
      renderMarkdownView(tab, data, body);
      break;
    case "code":
    case "text":
      renderCodeView(tab, data, body);
      break;
    case "html":
      if ((htmlMode.get(tab.id) || "source") === "preview") renderHtmlPreview(tab, data, body);
      else renderCodeView(tab, data, body);
      break;
    case "image":
      renderImageView(tab, data, body, extra, header);
      break;
    case "pdf":
      renderPdfView(tab, data, body);
      break;
    case "audio":
    case "video":
      renderMediaView(tab, data, body, header);
      break;
    default:
      renderBinaryView(tab, data, body);
      break;
  }
}

function renderMarkdownView(tab: FileTab, data: FilePreviewData, body: HTMLElement): void {
  const scroll = document.createElement("div");
  scroll.className = "preview-scroll";
  const article = document.createElement("article");
  article.className = "preview-article preview-md";
  const { frontMatter, body: mdBody } = splitFrontMatter(data.text || "");
  if (frontMatter) {
    const fm = document.createElement("pre");
    fm.className = "front-matter";
    fm.textContent = frontMatter;
    article.appendChild(fm);
  }
  const project = projectById(tab.projectId);
  const rendered = renderMarkdown(mdBody, {
    baseDir: data.dir,
    projectPath: project?.path,
    mode: "preview",
  });
  article.appendChild(rendered);
  if (data.truncated) {
    const note = document.createElement("div");
    note.className = "truncated-note";
    note.textContent = "文件较大，仅显示开头部分内容。";
    article.appendChild(note);
  }
  scroll.appendChild(article);
  body.appendChild(scroll);
}

function renderTextEditor(tab: FileTab, data: FilePreviewData, body: HTMLElement, st: FileEdit): void {
  const label = editorLabel(data);
  const wrap = document.createElement("div");
  wrap.className = "md-editor";
  const bar = document.createElement("div");
  bar.className = "md-editor-bar";
  const info = document.createElement("div");
  info.className = "md-editor-info";
  info.innerHTML = `${ico("edit")}<span>正在编辑 ${label}</span>`;
  const stateEl = document.createElement("span");
  stateEl.className = "md-editor-state";
  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "btn btn-primary md-editor-save";
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn btn-ghost";
  cancelBtn.textContent = "取消";
  const refreshButtons = () => {
    const dirty = st.draft !== st.original;
    stateEl.textContent = st.saving ? "正在保存…" : dirty ? "未保存 · Ctrl+S 保存" : "已保存";
    stateEl.classList.toggle("dirty", dirty && !st.saving);
    saveBtn.disabled = st.saving || !dirty;
    saveBtn.textContent = st.saving ? "保存中…" : "保存";
    cancelBtn.disabled = st.saving;
    ta.readOnly = st.saving;
  };
  const ta = document.createElement("textarea");
  ta.className = "md-editor-area";
  ta.spellcheck = false;
  ta.value = st.draft;
  ta.autocomplete = "off";
  ta.setAttribute("aria-label", `${label} 编辑器`);
  const save = async () => {
    if (fileEdits.get(tab.id) !== st || st.saving || st.draft === st.original) return;
    st.saving = true;
    refreshButtons();
    try {
      const original = data.text ?? "";
      const content = serializeEdit(original, st.draft);
      const result = await api.writeTextFile(tab.path, content, original);
      data.text = content;
      data.size = result.size;
      data.lines = st.draft.split("\n").length - Number(st.draft.endsWith("\n") || !st.draft);
      fileEdits.delete(tab.id);
      toast(`已保存 ${tab.name}`, "success", 1800);
      renderPreview(tab);
    } catch (err) {
      st.saving = false;
      if (ta.isConnected) refreshButtons();
      else renderPreview(tab);
      toast(`保存失败：${err instanceof Error ? err.message : String(err)}`, "error", 5200);
    }
  };
  const cancel = async () => {
    if (!(await confirmDiscardEdits([tab.id]))) return;
    fileEdits.delete(tab.id);
    renderPreview(tab);
  };
  saveBtn.addEventListener("click", () => void save());
  cancelBtn.addEventListener("click", () => void cancel());
  ta.addEventListener("input", () => {
    st.draft = ta.value;
    refreshButtons();
  });
  ta.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") {
      ev.preventDefault();
      void save();
    } else if (ev.key === "Tab" && !st.saving) {
      ev.preventDefault();
      const start = ta.selectionStart ?? 0;
      const end = ta.selectionEnd ?? start;
      ta.value = `${ta.value.slice(0, start)}  ${ta.value.slice(end)}`;
      ta.selectionStart = ta.selectionEnd = start + 2;
      st.draft = ta.value;
      refreshButtons();
    }
  });
  refreshButtons();
  bar.append(info, stateEl, saveBtn, cancelBtn);
  wrap.append(bar, ta);
  body.appendChild(wrap);
  requestAnimationFrame(() => {
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  });
}

function languageForFile(data: FilePreviewData): string | undefined {
  const name = data.name.toLowerCase();
  if (name === "dockerfile") return "dockerfile";
  if (name === "makefile" || name === "cmakelists.txt") return "bash";
  if (editorLabel(data) === ".env") return "ini";
  if (name === ".gitignore" || name === ".dockerignore") return "bash";
  if (name === "cargo.lock") return "ini";
  if (data.ext === "vue" || data.ext === "svelte" || data.ext === "astro") return data.ext;
  if (data.ext) return data.ext;
  return undefined;
}

function renderCodeView(tab: FileTab, data: FilePreviewData, body: HTMLElement): void {
  const text = data.text ?? "";
  let lineCount = 1;
  for (let i = text.indexOf("\n"); i >= 0 && i < text.length - 1; i = text.indexOf("\n", i + 1)) lineCount++;
  const lang = languageForFile(data);
  const resolved = resolveLang(lang);
  const highlighted = lang || resolved ? highlightCode(text, lang) : escapeText(text);

  const scroll = document.createElement("div");
  scroll.className = "code-scroll";
  const inner = document.createElement("div");
  inner.className = "code-inner";

  const gutter = document.createElement("pre");
  gutter.className = "code-gutter";
  gutter.setAttribute("aria-hidden", "true");
  let nums = "";
  for (let i = 1; i <= lineCount; i++) nums += `${i}\n`;
  gutter.textContent = nums;

  const code = document.createElement("pre");
  code.className = "code-content";
  const codeEl = document.createElement("code");
  codeEl.className = "hljs";
  // trailing newline keeps the last line height predictable
  codeEl.innerHTML = highlighted + (text.endsWith("\n") || text === "" ? " " : "");
  code.appendChild(codeEl);

  const hl = document.createElement("div");
  hl.className = "line-highlight";
  hl.hidden = true;

  inner.append(hl, gutter, code);
  scroll.appendChild(inner);
  if (data.truncated) {
    const note = document.createElement("div");
    note.className = "truncated-banner";
    note.textContent = `文件较大（${formatBytes(data.size)}），仅预览前 ${formatBytes((text || "").length)} 内容。点击右上角用系统程序打开完整文件。`;
    body.appendChild(note);
  }
  body.appendChild(scroll);
  body.dataset.tab = tab.id;

  requestAnimationFrame(() => {
    const headerH = viewEl.querySelector<HTMLElement>(".preview-header")?.offsetHeight ?? 46;
    scroll.style.setProperty("--header-h", `${headerH}px`);
    if (tab.line && tab.line > 0) scrollToLine(tab.line);
  });
}

function scrollToLine(line: number): void {
  const scroll = viewEl.querySelector<HTMLElement>(".code-scroll");
  if (!scroll) return;
  const lineH = 21;
  const total = scroll.scrollHeight;
  const target = (line - 1) * lineH;
  scroll.scrollTop = Math.max(0, Math.min(total, target - scroll.clientHeight / 3));
  const hl = scroll.querySelector<HTMLElement>(".line-highlight");
  if (hl) {
    hl.hidden = false;
    hl.style.top = `${(line - 1) * lineH}px`;
    hl.style.height = `${lineH}px`;
  }
}

function renderHtmlPreview(tab: FileTab, data: FilePreviewData, body: HTMLElement): void {
  const wrap = document.createElement("div");
  wrap.className = "html-preview";
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "");
  frame.setAttribute("title", data.name);
  const old = htmlUrls.get(tab.id);
  if (old) URL.revokeObjectURL(old);
  const url = URL.createObjectURL(new Blob([data.text || ""], { type: "text/html" }));
  htmlUrls.set(tab.id, url);
  frame.src = url;
  wrap.appendChild(frame);
  body.appendChild(wrap);
}

/**
 * Object URL for a media preview. The bytes arrive as an ArrayBuffer (binary IPC), so a
 * 30 MB video or PDF costs one buffer and one blob instead of base64 strings inside the
 * preview cache and a data: URL in the DOM. Only the visible preview retains its URL.
 */
async function getBlobUrl(tab: FileTab, data: FilePreviewData): Promise<string> {
  const existing = blobUrls.get(tab.id);
  if (existing) return existing;
  const bytes = await api.readMediaBytes(tab.path);
  if (activeFileTab()?.id !== tab.id) throw new Error("预览已切换");
  const again = blobUrls.get(tab.id);
  if (again) return again;
  const url = URL.createObjectURL(new Blob([bytes], { type: data.mime || "application/octet-stream" }));
  // The tab may have been closed or refreshed while the bytes were loading.
  if (!state.fileTabs.has(tab.id) || cache.get(tab.id) !== data) {
    URL.revokeObjectURL(url);
    throw new Error("预览已切换");
  }
  blobUrls.set(tab.id, url);
  return url;
}

function isStalePreview(err: unknown): boolean {
  return (err instanceof Error ? err.message : String(err)) === "预览已切换";
}

function renderImageView(tab: FileTab, data: FilePreviewData, body: HTMLElement, extra: HTMLElement, header: HTMLElement): void {
  const stage = document.createElement("div");
  stage.className = "image-stage";
  const img = document.createElement("img");
  img.className = "preview-image";
  img.alt = data.name;
  img.draggable = false;
  stage.appendChild(img);
  body.appendChild(stage);

  const controls = document.createElement("div");
  controls.className = "zoom-controls";
  const zoomLabel = document.createElement("span");
  zoomLabel.className = "zoom-label";
  const setZoom = (z: number | "fit") => {
    const nw = img.naturalWidth || 100;
    const nh = img.naturalHeight || 100;
    if (z === "fit") {
      zoomState.delete(tab.id);
      img.classList.remove("zoomed");
      img.style.width = "";
      img.style.height = "";
      zoomLabel.textContent = "适应窗口";
      return;
    }
    const clamped = Math.min(8, Math.max(0.1, z));
    zoomState.set(tab.id, clamped);
    img.classList.add("zoomed");
    img.style.width = `${Math.round(nw * clamped)}px`;
    img.style.height = `${Math.round(nh * clamped)}px`;
    zoomLabel.textContent = `${Math.round(clamped * 100)}%`;
  };
  const zbtn = (icon: string, title: string, fn: () => void) => {
    const b = document.createElement("button");
    b.className = "icon-btn zoom-btn";
    b.title = title;
    b.innerHTML = ico(icon);
    b.addEventListener("click", fn);
    controls.appendChild(b);
  };
  const currentZoom = () => {
    const z = zoomState.get(tab.id);
    if (z) return z;
    const nw = img.naturalWidth || 1;
    const rect = img.getBoundingClientRect();
    return rect.width / nw || 1;
  };
  zbtn("zoomOut", "缩小", () => setZoom(currentZoom() / 1.25));
  controls.appendChild(zoomLabel);
  zbtn("zoomIn", "放大", () => setZoom(currentZoom() * 1.25));
  zbtn("fit", "适应窗口", () => setZoom("fit"));
  extra.appendChild(controls);

  img.addEventListener("dblclick", () => {
    if (zoomState.has(tab.id)) setZoom("fit");
    else setZoom(1);
  });
  stage.addEventListener("wheel", (ev) => {
    if (!ev.ctrlKey) return;
    ev.preventDefault();
    setZoom(currentZoom() * (ev.deltaY < 0 ? 1.1 : 0.9));
  }, { passive: false });

  const applyInitialZoom = () => {
    const z = zoomState.get(tab.id);
    if (z) setZoom(z);
    else zoomLabel.textContent = "适应窗口";
    const dims = header.querySelector<HTMLElement>('[data-dims="1"]');
    if (dims && img.naturalWidth) dims.textContent = `${img.naturalWidth} × ${img.naturalHeight}`;
  };
  if (img.complete && img.naturalWidth) applyInitialZoom();
  else img.addEventListener("load", applyInitialZoom, { once: true });
  img.addEventListener("error", () => {
    if (!img.getAttribute("src")) return;
    const dims = header.querySelector<HTMLElement>('[data-dims="1"]');
    if (dims) dims.textContent = "尺寸未知";
    stage.classList.add("broken");
    stage.textContent = "图片加载失败";
  }, { once: true });
  void getBlobUrl(tab, data)
    .then((url) => {
      if (blobUrls.get(tab.id) !== url) return;
      img.src = url;
    })
    .catch((err) => {
      if (isStalePreview(err)) return;
      stage.classList.add("broken");
      stage.textContent = "图片加载失败";
    });
}

function renderPdfView(tab: FileTab, data: FilePreviewData, body: HTMLElement): void {
  const loading = document.createElement("div");
  loading.className = "preview-loading";
  loading.innerHTML = `<div class="spinner"></div><div>正在载入 ${escapeText(data.name)}…</div>`;
  body.appendChild(loading);
  void getBlobUrl(tab, data)
    .then((url) => {
      if (!loading.isConnected) return;
      loading.remove();
      const frame = document.createElement("iframe");
      frame.className = "pdf-frame";
      frame.src = url;
      frame.title = data.name;
      body.appendChild(frame);
    })
    .catch((err) => {
      if (!loading.isConnected) return;
      loading.remove();
      if (isStalePreview(err)) return;
      renderBinaryView(tab, data, body);
    });
}

function renderMediaView(tab: FileTab, data: FilePreviewData, body: HTMLElement, header: HTMLElement): void {
  const wrap = document.createElement("div");
  wrap.className = "media-stage";
  body.appendChild(wrap);
  void getBlobUrl(tab, data)
    .then((url) => {
      if (!wrap.isConnected) return;
      let el: HTMLElement;
      if (data.kind === "video") {
        const video = document.createElement("video");
        video.controls = true;
        video.src = url;
        video.className = "media-video";
        video.addEventListener("loadedmetadata", () => {
          const dims = header.querySelector<HTMLElement>('[data-dims="1"]');
          if (dims) dims.textContent = `${video.videoWidth} × ${video.videoHeight}`;
        });
        el = video;
      } else {
        const card = document.createElement("div");
        card.className = "audio-card";
        card.innerHTML = `<div class="audio-art">${ico("spark")}</div>`;
        const name = document.createElement("div");
        name.className = "audio-name";
        name.textContent = data.name;
        const audio = document.createElement("audio");
        audio.controls = true;
        audio.src = url;
        audio.className = "media-audio";
        card.append(name, audio);
        el = card;
      }
      wrap.appendChild(el);
    })
    .catch((err) => {
      if (!wrap.isConnected || isStalePreview(err)) return;
      wrap.textContent = `媒体加载失败：${err instanceof Error ? err.message : String(err)}`;
    });
}

function renderBinaryView(tab: FileTab, data: FilePreviewData, body: HTMLElement): void {
  const card = document.createElement("div");
  card.className = "binary-card";
  card.innerHTML = `<div class="bc-icon">${fileIcon(tab.path, 44)}</div>`;
  const title = document.createElement("div");
  title.className = "bc-title";
  title.textContent = data.name;
  const sub = document.createElement("div");
  sub.className = "bc-sub";
  sub.textContent = `${formatBytes(data.size)} · ${data.mime || "未知类型"} · 修改于 ${new Date(data.modified).toLocaleString("zh-CN", { hour12: false })}`;
  const note = document.createElement("div");
  note.className = "bc-note";
  note.textContent = "这是二进制文件，无法以文本方式预览。可以使用系统默认程序打开它。";
  const btn = document.createElement("button");
  btn.className = "btn btn-primary";
  btn.innerHTML = `${ico("external")}<span>用系统默认程序打开</span>`;
  btn.addEventListener("click", () => void api.openExternalPath(tab.path).catch((e) => toast(`无法打开：${e}`, "error")));
  card.append(title, sub, note, btn);
  body.appendChild(card);
  void emit;
}

export function getPreviewCache(tabId: string): FilePreviewData | undefined {
  return cache.get(tabId);
}

export function formatPreviewTime(ts: number): string {
  return formatClock(ts);
}


/* ------------------------------------------------------------------ */
/* Git diff preview tab                                                */
/* ------------------------------------------------------------------ */

async function showDiffFile(tab: FileTab, force = false): Promise<void> {
  const meta = tab.diff;
  if (!meta) return;
  const token = ++renderToken;
  viewEl.hidden = false;
  if (!force && diffCache.has(tab.id)) {
    renderDiffPreview(tab);
    return;
  }
  viewEl.replaceChildren();
  const loading = document.createElement("div");
  loading.className = "preview-loading";
  loading.innerHTML = `<div class="spinner"></div><div>正在计算差异…</div>`;
  viewEl.appendChild(loading);
  try {
    const data = await api.gitFileDiff(meta.repoRoot, meta.base || null, meta.target, meta.path, meta.oldPath ?? null);
    if (token !== renderToken || !state.fileTabs.has(tab.id)) return;
    diffCache.delete(tab.id);
    diffCache.set(tab.id, data);
    pruneDiffMemory(tab.id);
    if (state.active?.kind !== "file" || state.active.id !== tab.id) return;
    renderDiffPreview(tab);
  } catch (err) {
    if (token !== renderToken) return;
    if (state.active?.kind !== "file" || state.active.id !== tab.id) return;
    renderError(tab, err instanceof Error ? err.message : String(err));
  }
}

function diffTargetLabel(meta: NonNullable<FileTab["diff"]>): string {
  const target = meta.target === "WORKING" ? "工作区" : meta.target.slice(0, 8);
  if (!meta.base) {
    if (meta.target === "WORKING") return `HEAD → 工作区`;
    return `提交 ${target}（相对父提交）`;
  }
  return `${meta.base.slice(0, 8)} → ${target}`;
}

function parseUnifiedDiff(patch: string): Array<{ cls: string; oldNo: string; newNo: string; sign: string; text: string }> {
  const out: Array<{ cls: string; oldNo: string; newNo: string; sign: string; text: string }> = [];
  let oldNo = 0;
  let newNo = 0;
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === lines.length - 1 && line === "") continue;
    if (line.startsWith("diff --git ")) {
      out.push({ cls: "filehead", oldNo: "", newNo: "", sign: "", text: line.slice(11) });
      continue;
    }
    if (line.startsWith("index ") || line.startsWith("new file mode ") || line.startsWith("deleted file mode ") || line.startsWith("old mode ") || line.startsWith("new mode ") || line.startsWith("similarity index ") || line.startsWith("rename from ") || line.startsWith("rename to ")) {
      out.push({ cls: "meta", oldNo: "", newNo: "", sign: "", text: line });
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      out.push({ cls: "meta", oldNo: "", newNo: "", sign: "", text: line });
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (hunk) {
      oldNo = parseInt(hunk[1], 10);
      newNo = parseInt(hunk[2], 10);
      out.push({ cls: "hunk", oldNo: "", newNo: "", sign: "", text: line });
      continue;
    }
    if (line.startsWith("\\")) {
      out.push({ cls: "meta", oldNo: "", newNo: "", sign: "", text: line });
      continue;
    }
    if (line.startsWith("+")) {
      out.push({ cls: "add", oldNo: "", newNo: String(newNo++), sign: "+", text: line.slice(1) });
    } else if (line.startsWith("-")) {
      out.push({ cls: "del", oldNo: String(oldNo++), newNo: "", sign: "-", text: line.slice(1) });
    } else if (line.startsWith(" ")) {
      out.push({ cls: "ctx", oldNo: String(oldNo++), newNo: String(newNo++), sign: " ", text: line.slice(1) });
    } else if (line === "") {
      out.push({ cls: "ctx", oldNo: String(oldNo++), newNo: String(newNo++), sign: " ", text: "" });
    } else {
      out.push({ cls: "meta", oldNo: "", newNo: "", sign: "", text: line });
    }
  }
  return out;
}

function renderDiffPreview(tab: FileTab): void {
  const meta = tab.diff;
  const data = diffCache.get(tab.id);
  if (!meta || !data) return;
  viewEl.hidden = false;
  viewEl.replaceChildren();
  viewEl.dataset.kind = "diff";

  const header = document.createElement("header");
  header.className = "preview-header gd-header";
  const icon = document.createElement("span");
  icon.className = "ph-icon";
  icon.innerHTML = fileIcon(meta.path, 18);
  const info = document.createElement("div");
  info.className = "ph-info";
  const title = document.createElement("div");
  title.className = "ph-name";
  title.textContent = `${meta.path.split(/[\\/]/).pop() || meta.path} · Diff`;
  const pathEl = document.createElement("div");
  pathEl.className = "ph-path";
  pathEl.textContent = `${diffTargetLabel(meta)} · ${meta.path}${meta.oldPath ? ` (原 ${meta.oldPath})` : ""}`;
  pathEl.title = meta.path;
  info.append(title, pathEl);
  header.append(icon, info);

  const diffTruncated = !data.binary && data.patch.length > MAX_DIFF_RENDER_CHARS;
  const patchText = diffTruncated ? data.patch.slice(0, MAX_DIFF_RENDER_CHARS) : data.patch;
  const parsed = data.binary ? [] : parseUnifiedDiff(patchText);
  let added = 0;
  let removed = 0;
  for (const l of parsed) {
    if (l.cls === "add") added++;
    else if (l.cls === "del") removed++;
  }

  const metaRow = document.createElement("div");
  metaRow.className = "ph-meta";
  const chip = (text: string, cls = "") => {
    const s = document.createElement("span");
    s.className = `ph-chip ${cls}`;
    s.textContent = text;
    metaRow.appendChild(s);
  };
  if (meta.status) chip(meta.status === "U" ? "未跟踪" : meta.status, "ext");
  if (added) chip(`+${added}`, "gd-add-chip");
  if (removed) chip(`-${removed}`, "gd-del-chip");
  header.appendChild(metaRow);

  const actions = document.createElement("div");
  actions.className = "ph-actions";
  const btn = (iconName: string, label: string, fn: () => void) => {
    const b = document.createElement("button");
    b.className = "icon-btn ph-btn";
    b.title = label;
    b.setAttribute("aria-label", label);
    b.innerHTML = ico(iconName);
    b.addEventListener("click", fn);
    actions.appendChild(b);
  };
  btn("copy", "复制文件路径", () => void copyText(meta.path, "已复制文件路径"));
  btn("refresh", "重新计算差异", () => void showDiffFile(tab, true));
  btn("close", "关闭差异预览", () => void closeTab({ kind: "file", id: tab.id }));
  header.appendChild(actions);

  const body = document.createElement("div");
  body.className = "preview-body gd-body";
  if (data.binary) {
    const card = document.createElement("div");
    card.className = "binary-card";
    card.appendChild(Object.assign(document.createElement("div"), { className: "bc-title", textContent: "二进制文件差异" }));
    card.appendChild(Object.assign(document.createElement("div"), { className: "bc-note", textContent: "该文件是二进制文件，无法以文本方式展示差异。" }));
    body.appendChild(card);
  } else if (!parsed.length) {
    const card = document.createElement("div");
    card.className = "binary-card";
    card.appendChild(Object.assign(document.createElement("div"), { className: "bc-title", textContent: "没有文本差异" }));
    card.appendChild(Object.assign(document.createElement("div"), { className: "bc-note", textContent: "两次快照之间的内容相同，或文件为空。" }));
    body.appendChild(card);
  } else {
    const scroll = document.createElement("div");
    scroll.className = "gd-scroll scroll";
    const table = document.createElement("div");
    table.className = "gd-table";
    const frag = document.createDocumentFragment();
    for (const line of parsed) {
      const row = document.createElement("div");
      row.className = `gd-line ${line.cls}`;
      const oldN = document.createElement("span");
      oldN.className = "gd-no";
      oldN.textContent = line.oldNo;
      const newN = document.createElement("span");
      newN.className = "gd-no";
      newN.textContent = line.newNo;
      const sign = document.createElement("span");
      sign.className = "gd-sign";
      sign.textContent = line.sign;
      const text = document.createElement("span");
      text.className = "gd-text";
      text.textContent = line.text;
      row.append(oldN, newN, sign, text);
      frag.appendChild(row);
    }
    table.appendChild(frag);
    scroll.appendChild(table);
    if (diffTruncated) {
    const note = document.createElement("div");
    note.className = "truncated-banner";
    note.textContent = "差异内容较大，仅显示前一部分；完整差异请使用系统 Git 工具查看。";
    body.appendChild(note);
  }
  body.appendChild(scroll);
  }
  viewEl.append(header, body);
}
