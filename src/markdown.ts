import DOMPurify from "dompurify";
import { marked } from "marked";
import hljs from "highlight.js/lib/core";
import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import json from "highlight.js/lib/languages/json";
import xml from "highlight.js/lib/languages/xml";
import css from "highlight.js/lib/languages/css";
import scss from "highlight.js/lib/languages/scss";
import bash from "highlight.js/lib/languages/bash";
import powershell from "highlight.js/lib/languages/powershell";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import java from "highlight.js/lib/languages/java";
import kotlin from "highlight.js/lib/languages/kotlin";
import go from "highlight.js/lib/languages/go";
import sql from "highlight.js/lib/languages/sql";
import yaml from "highlight.js/lib/languages/yaml";
import markdownLang from "highlight.js/lib/languages/markdown";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import ini from "highlight.js/lib/languages/ini";
import lua from "highlight.js/lib/languages/lua";
import php from "highlight.js/lib/languages/php";
import ruby from "highlight.js/lib/languages/ruby";
import swift from "highlight.js/lib/languages/swift";
import diff from "highlight.js/lib/languages/diff";
import plaintext from "highlight.js/lib/languages/plaintext";
import vue from "highlight.js/lib/languages/xml";
import { api } from "./backend";
import { resolveFileRef, sessionRefContext } from "./fileref";
import { basename, isWindowsPath, joinPath, normalizePath, toast } from "./state";
import { openLightbox } from "./ui";

const LANGS: Record<string, any> = {
  javascript, typescript, json, xml, css, scss, bash, powershell, python, rust, c, cpp,
  csharp, java, kotlin, go, sql, yaml, markdown: markdownLang, dockerfile, ini, lua, php,
  ruby, swift, diff, plaintext, vue,
};

const ALIASES: Record<string, string> = {
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  jsonc: "json", json5: "json",
  html: "xml", htm: "xml", svg: "xml", xhtml: "xml", vue: "vue", svelte: "xml",
  css: "css", scss: "scss", sass: "scss", less: "css",
  sh: "bash", shell: "bash", zsh: "bash", console: "bash", shellsession: "bash",
  ps: "powershell", ps1: "powershell", pwsh: "powershell",
  py: "python", python3: "python", rs: "rust", "c++": "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", h: "cpp",
  cs: "csharp", "c#": "csharp", kt: "kotlin", kts: "kotlin", golang: "go",
  yml: "yaml", md: "markdown", mdx: "markdown", docker: "dockerfile",
  toml: "ini", conf: "ini", cfg: "ini", properties: "ini", dotenv: "ini", env: "ini",
  rb: "ruby", ex: "ruby", exs: "ruby", pl: "php",
  text: "plaintext", txt: "plaintext", log: "plaintext", plain: "plaintext", csv: "plaintext",
};

let registered = false;
function ensureHljs(): void {
  if (registered) return;
  registered = true;
  for (const [name, lang] of Object.entries(LANGS)) {
    hljs.registerLanguage(name, lang);
  }
}

export function resolveLang(lang?: string): string | null {
  if (!lang) return null;
  const l = lang.toLowerCase().trim();
  const name = ALIASES[l] || l;
  ensureHljs();
  return hljs.getLanguage(name) ? name : null;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

export function highlightCode(code: string, lang?: string): string {
  const l = resolveLang(lang);
  if (l) {
    try {
      return hljs.highlight(code, { language: l, ignoreIllegals: true }).value;
    } catch {
      /* fall through */
    }
  }
  return escapeHtml(code);
}

const FILE_EXT_RE =
  /\.(md|mdx|markdown|txt|json|jsonc|json5|ts|tsx|mts|cts|js|jsx|mjs|cjs|css|scss|sass|less|html|htm|vue|svelte|astro|rs|py|pyi|go|java|kt|kts|scala|swift|c|h|cc|cpp|cxx|hpp|cs|rb|php|lua|r|dart|sh|bash|zsh|fish|ps1|bat|cmd|sql|graphql|gql|yml|yaml|toml|xml|svg|png|jpe?g|gif|webp|bmp|ico|avif|pdf|mp4|webm|mov|m4v|mp3|wav|ogg|flac|log|csv|tsv|lock|env|ini|conf|cfg|proto|prisma|diff|patch|ipynb|dockerfile|exe|zip|7z|tar|gz)$/i;

export function parsePathRef(raw: string): { path: string; line?: number } | null {
  let text = raw.trim();
  if (!text || text.length > 300 || /\s/.test(text)) return null;
  if (/^[a-zA-Z][\w+.-]*:\/\//.test(text) || text.startsWith("#") || text.startsWith("mailto:")) return null;
  text = text.replace(/[),;]+$/, "");
  let line: number | undefined;
  const hashLine = /^(.*?)#L(\d+)$/.exec(text);
  if (hashLine) {
    text = hashLine[1];
    line = parseInt(hashLine[2], 10);
  } else {
    const colon = /^(.*?):(\d+)(?::\d+)?$/.exec(text);
    if (colon && (FILE_EXT_RE.test(colon[1]) || /[\\/]/.test(colon[1]))) {
      text = colon[1];
      line = parseInt(colon[2], 10);
    }
  }
  const absolute = isWindowsPath(text) || text.startsWith("/");
  const looksPath = absolute || text.startsWith("./") || text.startsWith("../") || text.includes("/") || text.includes("\\") || FILE_EXT_RE.test(text);
  if (!looksPath) return null;
  return { path: text, line };
}

export interface MarkdownContext {
  baseDir?: string;
  projectPath?: string;
  /** Clicking internal links in preview maps them to a new file tab instead of scrolling. */
  mode?: "chat" | "preview";
  /**
   * Text that is still streaming is re-rendered several times a second: skip syntax
   * highlighting (the finished text gets it) and keep those intermediate renders out
   * of the HTML cache.
   */
  streaming?: boolean;
}

/* ----------------------------- local images ----------------------------- */

/**
 * Inline images are cached as object URLs backed by raw bytes (read_media_bytes):
 * no base64 copies of the file live in JS strings or the DOM. The LRU is bounded
 * by bytes and revoked when entries leave it.
 */
const imageCache = new Map<string, { url: string; bytes: number }>();
const imagePending = new Map<string, Promise<string>>();
let imageCacheBytes = 0;
const IMAGE_CACHE_MAX_BYTES = 24 * 1024 * 1024;

export async function getImageDataUrl(path: string): Promise<string> {
  const cached = imageCache.get(path);
  if (cached) {
    imageCache.delete(path);
    imageCache.set(path, cached);
    return cached.url;
  }
  const pending = imagePending.get(path);
  if (pending) return pending;
  const load = (async () => {
    const bytes = await api.readMediaBytes(path);
    if (!bytes || bytes.byteLength === 0) throw new Error("不是图片文件");
    const again = imageCache.get(path);
    if (again) return again.url;
    const url = URL.createObjectURL(new Blob([bytes], { type: mimeOfPath(path) }));
    while (imageCacheBytes + bytes.byteLength > IMAGE_CACHE_MAX_BYTES && imageCache.size) {
      const [oldKey, oldVal] = imageCache.entries().next().value as [string, { url: string; bytes: number }];
      imageCache.delete(oldKey);
      imageCacheBytes -= oldVal.bytes;
      URL.revokeObjectURL(oldVal.url);
    }
    imageCache.set(path, { url, bytes: bytes.byteLength });
    imageCacheBytes += bytes.byteLength;
    return url;
  })();
  imagePending.set(path, load);
  try {
    return await load;
  } finally {
    imagePending.delete(path);
  }
}

const IMAGE_MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  bmp: "image/bmp", ico: "image/x-icon", avif: "image/avif", svg: "image/svg+xml",
};

function mimeOfPath(path: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(path);
  return (m && IMAGE_MIME[m[1].toLowerCase()]) || "image/png";
}

// Markdown drive letters look like URL schemes to DOMPurify. Convert only
// local paths to rooted references before sanitizing, leaving URI rules intact.
function localMarkdownRef(href: string): string {
  const path = href.replace(/^file:\/\/(?=\/(?!\/))/i, "").replace(/^sandbox:(?=\/(?!\/))/i, "");
  return /^[a-z]:[\\/]/i.test(path) ? "/" + path.replace(/\\/g, "/") : path;
}

function resolveMarkdownPath(raw: string, baseDir: string): string | null {
  let href = raw.trim();
  if (!href) return null;
  href = href.split("#")[0].split("?")[0];
  try {
    href = decodeURIComponent(href);
  } catch {
    /* keep raw */
  }
  href = href.replace(/^\/(?=[a-z]:[\\/])/i, "");
  if (!href || /^[\\/]{2}/.test(href)) return null;
  if (isWindowsPath(href) || href.startsWith("/")) return normalizePath(href);
  if (!baseDir) return null;
  return joinPath(baseDir, href);
}

/** A link's path as written, when it is relative to some folder; undefined for absolute and web links. */
function relativeRef(raw: string): string | undefined {
  let href = raw.trim();
  if (href.toLowerCase().startsWith("file:///")) return undefined;
  try {
    href = decodeURIComponent(href);
  } catch {
    /* keep raw */
  }
  href = href.split("#")[0].split("?")[0];
  if (!href || isWindowsPath(href) || href.startsWith("/") || href.startsWith("\\\\")) return undefined;
  return href;
}

function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .slice(0, 80) || "section";
}

/* ----------------------------- rendering ----------------------------- */

marked.setOptions({ gfm: true, breaks: false });

function isExternalHref(href: string): boolean {
  return /^(https?:|mailto:|tel:)/i.test(href);
}

function decorate(container: HTMLElement, ctx: MarkdownContext): void {
  const baseDir = ctx.baseDir || ctx.projectPath || "";
  const mode = ctx.mode || "chat";

  // headings get stable ids
  const used = new Set<string>();
  container.querySelectorAll("h1,h2,h3,h4,h5,h6").forEach((h) => {
    let id = slugify(h.textContent || "");
    let n = 2;
    const base = id;
    while (used.has(id)) id = `${base}-${n++}`;
    used.add(id);
    h.id = id;
  });

  // links
  const shownImages = new Set<string>();
  if (mode === "chat") {
    container.querySelectorAll("img[src]").forEach(img => {
      const path = resolveMarkdownPath(img.getAttribute("src") || "", baseDir);
      if (path) shownImages.add(path);
    });
  }
  container.querySelectorAll("a[href]").forEach((a) => {
    const href = a.getAttribute("href") || "";
    if (href.startsWith("#")) {
      const id = href.slice(1);
      a.classList.add("md-anchor");
      a.setAttribute("data-anchor", id);
      return;
    }
    if (isExternalHref(href)) {
      a.classList.add("md-external");
      a.setAttribute("data-ext-href", href);
      a.setAttribute("title", `${href}（在浏览器中打开）`);
      a.removeAttribute("href");
      return;
    }
    const abs = resolveMarkdownPath(href, baseDir);
    a.removeAttribute("href");
    if (abs) {
      const parsed = parsePathRef(abs);
      a.classList.add("md-file-link");
      a.setAttribute("data-open-path", parsed?.path ?? abs);
      // Keep the path as written: when it does not exist, the click is resolved against the
      // folders Claude worked in (resolveFileRef).
      const rel = relativeRef(href);
      if (rel) {
        a.setAttribute("data-open-rel", rel);
        a.setAttribute("data-open-base", baseDir);
      }
      if (parsed?.line) a.setAttribute("data-open-line", String(parsed.line));
      a.setAttribute("title", `打开预览：${abs}`);
      if (mode === "preview") a.setAttribute("data-new-tab", "1");
      // Codex often links the generated file with [name](path) instead of ![name](path).
      if (mode === "chat" && !shownImages.has(abs) && !a.querySelector("img") &&
          /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i.test(abs)) {
        shownImages.add(abs);
        const img = document.createElement("img");
        img.alt = a.textContent || basename(abs);
        img.setAttribute("src", href);
        img.className = "md-linked-image";
        a.after(img);
      }
    }
  });

  // images
  container.querySelectorAll("img").forEach((img) => {
    const src = img.getAttribute("src") || "";
    img.setAttribute("loading", "lazy");
    img.setAttribute("decoding", "async");
    if (/^(https?:|data:|blob:)/i.test(src)) {
      if (/^https?:/i.test(src)) img.setAttribute("referrerpolicy", "no-referrer");
      img.classList.add("md-img");
      // Shown as a thumbnail in the session; a click opens it large (see initMarkdownDelegation).
      img.setAttribute("title", "点击查看大图");
      return;
    }
    const abs = resolveMarkdownPath(src, baseDir);
    img.removeAttribute("src");
    if (!abs) {
      img.classList.add("md-img-broken");
      return;
    }
    img.classList.add("md-img", "md-img-local");
    img.setAttribute("data-open-path", abs);
    img.setAttribute("data-local-path", abs);
    img.setAttribute("title", "点击预览");
    const rel = relativeRef(src);
    // Kept on the element so a cached render can look the image up again when re-mounted.
    if (rel) img.setAttribute("data-open-rel", rel);
    void hydrateImage(img, abs, rel);
  });

  // inline code that names a file becomes clickable
  container.querySelectorAll("code").forEach((code) => {
    if (code.closest("pre")) return;
    const ref = parsePathRef(code.textContent || "");
    if (!ref) return;
    // Inline code usually names repo-relative files, whereas markdown links are relative to the document.
    const inlineBase = ref.path.startsWith("./") || ref.path.startsWith("../") ? baseDir : ctx.projectPath || baseDir;
    const abs = isWindowsPath(ref.path) || ref.path.startsWith("/") ? normalizePath(ref.path) : inlineBase ? joinPath(inlineBase, ref.path) : ref.path;
    code.classList.add("md-code-link");
    code.setAttribute("data-open-path", abs);
    if (!(isWindowsPath(ref.path) || ref.path.startsWith("/"))) {
      code.setAttribute("data-open-rel", ref.path);
      code.setAttribute("data-open-base", inlineBase);
    }
    if (ref.line) code.setAttribute("data-open-line", String(ref.line));
    code.setAttribute("title", `打开预览：${abs}`);
  });

  // tables scroll horizontally inside the bubble
  container.querySelectorAll("table").forEach((table) => {
    if (table.parentElement?.classList.contains("table-wrap")) return;
    const wrap = document.createElement("div");
    wrap.className = "table-wrap";
    table.parentNode?.insertBefore(wrap, table);
    wrap.appendChild(table);
  });

  // code blocks: highlight + copy button
  ensureHljs();
  container.querySelectorAll("pre > code").forEach((code) => {
    const el = code as HTMLElement;
    const cls = el.className || "";
    const m = /language-([\w+#.-]+)/.exec(cls);
    const lang = m?.[1];
    const raw = el.textContent || "";
    const resolved = resolveLang(lang);
    // While a reply streams the same blocks are re-rendered every few dozen milliseconds;
    // highlighting waits for the finished text (the final render highlights everything).
    if (resolved && !ctx.streaming) {
      try {
        el.innerHTML = hljs.highlight(raw, { language: resolved, ignoreIllegals: true }).value;
      } catch {
        el.textContent = raw;
      }
    }
    el.classList.add("hljs");
    const pre = el.parentElement as HTMLElement;
    pre.classList.add("code-block");
    if (!pre.querySelector(".code-copy")) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "code-copy";
      btn.textContent = "复制";
      btn.title = "复制代码";
      pre.appendChild(btn);
    }
  });
}

function markBrokenImage(img: HTMLImageElement, absPath: string): void {
  img.classList.add("md-img-broken");
  img.alt = img.alt || `无法加载图片：${basename(absPath)}`;
}

// Where a relative image path was finally found (null = nowhere), so a reply that
// re-renders while it streams does not repeat the lookup on every frame.
const imageLookups = new Map<string, string | null>();

async function hydrateImage(img: HTMLImageElement, absPath: string, rel?: string): Promise<void> {
  try {
    const url = await getImageDataUrl(absPath);
    img.src = url;
    img.classList.add("is-loaded");
    img.setAttribute("title", `点击预览：${absPath}`);
    return;
  } catch {
    /* the path as written does not exist: look for the file below */
  }
  if (!rel) {
    markBrokenImage(img, absPath);
    return;
  }
  // The image sits where Claude actually worked, not beside the working directory.
  try {
    let found = imageLookups.get(absPath);
    if (found === undefined) {
      const res = await resolveFileRef(rel, sessionRefContext());
      found = res && "path" in res ? res.path : null;
      if (imageLookups.size > 200) imageLookups.clear();
      imageLookups.set(absPath, found);
    }
    if (found) {
      const url = await getImageDataUrl(found);
      img.src = url;
      img.classList.add("is-loaded");
      img.setAttribute("data-open-path", found);
      img.setAttribute("data-local-path", found);
      img.setAttribute("title", `点击预览：${found}`);
      return;
    }
  } catch {
    /* not found either */
  }
  markBrokenImage(img, absPath);
}

/* ----------------------------- render cache ----------------------------- */

/**
 * Finished renders are kept as sanitised HTML so that re-rendering a transcript
 * (new steps arriving, scrolling rows back into view, switching sessions) does not
 * re-run marked + DOMPurify + highlight.js on text that has not changed.
 */
interface MarkdownCacheEntry {
  md: string;
  html: string;
  chars: number;
}
const htmlCache = new Map<string, MarkdownCacheEntry>();
let htmlCacheChars = 0;
// Budget in characters of (source + rendered HTML). Highlighted HTML is several times larger
// than its markdown, so a long reply with many code blocks still fits (≈ 1–2 MB of strings).
const HTML_CACHE_MAX_CHARS = 12_000_000;
const HTML_CACHE_MAX_ENTRIES = 400;
const HTML_CACHE_MAX_ENTRY_CHARS = 900_000;
let htmlCacheHits = 0;
let htmlCacheMisses = 0;

export function markdownCacheStats(): { entries: number; chars: number; hits: number; misses: number } {
  return { entries: htmlCache.size, chars: htmlCacheChars, hits: htmlCacheHits, misses: htmlCacheMisses };
}

function hashText(s: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
    h2 = (h2 << 13) | (h2 >>> 19);
  }
  return `${s.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function cacheKey(md: string, ctx: MarkdownContext): string {
  return `${ctx.mode || "chat"}\u0000${ctx.baseDir || ""}\u0000${ctx.projectPath || ""}\u0000${hashText(md)}`;
}

/** Local images inside cached HTML have no src yet: resolve them again (the bytes are cached). */
function rehydrateImages(host: HTMLElement): void {
  host.querySelectorAll<HTMLImageElement>("img.md-img-local").forEach((img) => {
    const abs = img.getAttribute("data-open-path");
    if (!abs || img.getAttribute("src")) return;
    void hydrateImage(img, abs, img.getAttribute("data-open-rel") || undefined);
  });
}

function storeCached(key: string, md: string, html: string): void {
  const chars = md.length + html.length;
  if (chars > HTML_CACHE_MAX_ENTRY_CHARS) return;
  const prev = htmlCache.get(key);
  if (prev) {
    htmlCacheChars -= prev.chars;
    htmlCache.delete(key);
  }
  htmlCache.set(key, { md, html, chars });
  htmlCacheChars += chars;
  trimHtmlCache();
}

// Retain recent replies when minimized, without holding the full highlighted history.
function trimHtmlCache(): void {
  const budget = document.hidden ? 2_000_000 : HTML_CACHE_MAX_CHARS;
  while (htmlCacheChars > budget || htmlCache.size > HTML_CACHE_MAX_ENTRIES) {
    const [oldKey, old] = htmlCache.entries().next().value as [string, MarkdownCacheEntry];
    htmlCache.delete(oldKey);
    htmlCacheChars -= old.chars;
  }
}

/**
 * Render markdown into a fresh element. Sanitised with DOMPurify, code highlighted
 * with highlight.js, local links/images wired to the preview system via events.
 */
export function renderMarkdown(md: string, ctx: MarkdownContext = {}): HTMLElement {
  const host = document.createElement("div");
  host.className = "md-body";
  // MarkdownContext is copied with the streaming flag above; the cache key ignores it.
  const cacheable = !ctx.streaming && md.length > 0;
  const key = cacheable ? cacheKey(md, ctx) : "";
  if (cacheable) {
    const hit = htmlCache.get(key);
    if (hit && hit.md === md) {
      htmlCache.delete(key);
      htmlCache.set(key, hit);
      htmlCacheHits++;
      host.innerHTML = hit.html;
      rehydrateImages(host);
      return host;
    }
    htmlCacheMisses++;
  }
  let raw = "";
  try {
    raw = marked.parse(md, {
      gfm: true, breaks: false, async: false,
      walkTokens(token) {
        if (token.type === "link" || token.type === "image") token.href = localMarkdownRef(token.href);
      },
    }) as string;
  } catch {
    raw = `<p>${escapeHtml(md)}</p>`;
  }
  host.innerHTML = DOMPurify.sanitize(raw, {
    USE_PROFILES: { html: true },
    ADD_ATTR: ["target", "rel", "disabled", "checked", "type", "start"],
  });
  decorate(host, ctx);
  if (cacheable) storeCached(key, md, host.innerHTML);
  return host;
}

/** Strip YAML front matter, returning metadata text and the remaining markdown. */
export function splitFrontMatter(md: string): { frontMatter: string | null; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(md);
  if (!m) return { frontMatter: null, body: md };
  return { frontMatter: m[1], body: md.slice(m[0].length) };
}

/* ----------------------------- global click delegation ----------------------------- */

let delegated = false;
export function initMarkdownDelegation(): void {
  if (delegated) return;
  delegated = true;
  document.addEventListener("visibilitychange", trimHtmlCache);
  document.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;

    const copyBtn = target.closest(".code-copy") as HTMLElement | null;
    if (copyBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      const pre = copyBtn.closest("pre");
      const code = pre?.querySelector("code");
      const text = code?.textContent || "";
      void navigator.clipboard.writeText(text).then(() => {
        copyBtn.textContent = "已复制";
        copyBtn.classList.add("copied");
        window.setTimeout(() => {
          copyBtn.textContent = "复制";
          copyBtn.classList.remove("copied");
        }, 1400);
      });
      return;
    }

    const thumbnail = target.closest<HTMLImageElement>("#session-view img.md-img-local");
    if (thumbnail) {
      ev.preventDefault();
      const path = thumbnail.dataset.openPath;
      // The image may still be visible after the object URL was evicted.
      if (path) void getImageDataUrl(path).then(url => openLightbox(url, thumbnail.alt))
        .catch(() => toast("无法预览图片，请检查文件是否仍在原位置", "error"));
      return;
    }
    const ext = target.closest("[data-ext-href]") as HTMLElement | null;
    if (ext) {
      ev.preventDefault();
      const href = ext.getAttribute("data-ext-href") || "";
      if (href) void api.openExternalUrl(href).catch(() => {});
      return;
    }

    const anchor = target.closest("[data-anchor]") as HTMLElement | null;
    if (anchor) {
      ev.preventDefault();
      const id = anchor.getAttribute("data-anchor") || "";
      const host = anchor.closest(".md-body, .preview-body") || document;
      const targetEl = id ? host.querySelector(`#${CSS.escape(id)}`) : null;
      if (targetEl) targetEl.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }

    // An image from the web or embedded in the text has no file to open in a preview tab:
    // its thumbnail opens large instead. Local images are handled below, through their path.
    const remoteImg = target.closest("img.md-img:not([data-open-path])") as HTMLImageElement | null;
    if (remoteImg) {
      ev.preventDefault();
      if (!remoteImg.classList.contains("md-img-broken") && remoteImg.src) openLightbox(remoteImg.src, remoteImg.alt || "图片");
      return;
    }

    const opener = target.closest("[data-open-path]") as HTMLElement | null;
    if (opener) {
      // Let text selection win over navigation.
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim()) {
        const selNode = sel.anchorNode;
        if (selNode && opener.contains(selNode)) return;
      }
      ev.preventDefault();
      const path = opener.getAttribute("data-open-path") || "";
      if (!path) return;
      const lineAttr = opener.getAttribute("data-open-line");
      const line = lineAttr ? parseInt(lineAttr, 10) : undefined;
      const newTab = opener.getAttribute("data-new-tab") === "1";
      const detail: Record<string, unknown> = { path, line: Number.isFinite(line) ? line : undefined, newTab };
      const rel = opener.getAttribute("data-open-rel");
      if (rel) {
        detail.rel = rel;
        detail.base = opener.getAttribute("data-open-base") || undefined;
      }
      window.dispatchEvent(new CustomEvent("ccs-open-file", { detail }));
    }
  });
}
