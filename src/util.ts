import type { Attachment } from "./types";
import { uid } from "./state";

export function formatBytes(n: number): string {
  if (!Number.isFinite(n)) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10_240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 2 : 1)} MB`;
}

export function formatClock(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  } catch {
    return "";
  }
}

export function formatRelative(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const d = new Date(ts);
  const now = new Date();
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

/** Context usage turns amber at 70% and red at 85% (claude-hud's thresholds). */
export function contextLevel(pct: number): "ok" | "warn" | "crit" {
  return pct >= 85 ? "crit" : pct >= 70 ? "warn" : "ok";
}

/** `12s`, `2m 15s`, `1h 05m`: how long something has been running. */
export function formatElapsed(ms: number): string {
  const v = Math.max(0, ms);
  if (v < 1000) return "<1s";
  if (v < 60_000) return `${Math.round(v / 1000)}s`;
  const total = Math.floor(v / 1000);
  const m = Math.floor(total / 60);
  if (m < 60) return `${m}m ${String(total % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

export function formatDurationCn(ms: number): string {
  if (ms < 1000) return "1 秒";
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return "0";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 1).replace(/\.0$/, "")}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…`;
}

export function debounce<A extends any[], R>(fn: (...args: A) => R, ms: number): (...args: A) => void {
  let timer: number | undefined;
  return (...args: A) => {
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = undefined;
      fn(...args);
    }, ms);
  };
}

export function rafThrottle<A extends any[]>(fn: (...args: A) => void): (...args: A) => void {
  let queued = false;
  let lastArgs: A | null = null;
  return (...args: A) => {
    lastArgs = args;
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (lastArgs) fn(...lastArgs);
    });
  };
}

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function fileToDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", bmp: "image/bmp", avif: "image/avif",
};

export function mimeForImageExt(ext: string): string {
  return MIME_BY_EXT[ext.toLowerCase()] || "image/png";
}

/**
 * Build an attachment from a data URL. Large raster screenshots are downscaled
 * (max 1568px, JPEG q=0.86) so prompts stay small and memory usage stays low.
 */
export async function prepareImageAttachment(name: string, mediaType: string, dataUrl: string, base64Raw?: string): Promise<Attachment> {
  let outUrl = dataUrl;
  let outType = mediaType;
  let outBase64 = base64Raw ?? dataUrl.slice(dataUrl.indexOf(",") + 1);
  const isGifOrSvg = /gif|svg/.test(mediaType);
  const needsResize = !isGifOrSvg && (outBase64.length > 1_400_000 || mediaType !== "image/png");
  if (!isGifOrSvg) {
    try {
      const img = await loadImage(dataUrl);
      const maxSide = 1568;
      const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
      const heavy = outBase64.length > 1_300_000;
      if (scale < 1 || heavy) {
        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          const jpeg = canvas.toDataURL("image/jpeg", 0.86);
          if (jpeg.length < outUrl.length || scale < 1) {
            outUrl = jpeg;
            outType = "image/jpeg";
            outBase64 = jpeg.slice(jpeg.indexOf(",") + 1);
          }
        }
      }
    } catch {
      /* keep original */
    }
  }
  void needsResize;
  if (outBase64.length > 11_000_000) {
    throw new Error("图片过大（超过约 8 MB），请压缩后再添加");
  }
  const size = Math.floor((outBase64.length * 3) / 4);
  void outUrl;
  return { id: uid("att"), kind: "image", name, mediaType: outType, data: outBase64, size };
}

/* ----------------------------- file attachments ----------------------------- */

/** Text/code files longer than this are attached truncated (the tail is dropped). */
export const MAX_TEXT_ATTACHMENT_BYTES = 1_000_000;
/** PDFs larger than this are refused (keeps the prompt and the transcript practical). */
export const MAX_PDF_ATTACHMENT_BYTES = 8 * 1024 * 1024;
/** Images and documents share this many attachment slots per message. */
export const MAX_ATTACHMENTS = 8;

/** Extensions sent as text documents — the list the VS Code Claude Code plugin treats as text (plus a few more). */
export const TEXT_FILE_EXTS: string[] = [
  "txt", "text", "md", "mdx", "markdown", "rst", "org", "adoc", "asciidoc", "tex", "latex", "rtf",
  "json", "jsonc", "json5", "yaml", "yml", "toml", "ini", "cfg", "conf", "config", "env", "properties",
  "js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts", "py", "pyw", "rb", "go", "rs", "java", "kt", "kts",
  "scala", "c", "h", "cpp", "hpp", "cc", "cxx", "cs", "fs", "fsx", "swift", "php", "pl", "pm", "lua", "r",
  "jl", "ex", "exs", "erl", "hrl", "clj", "cljs", "cljc", "elm", "hs", "ml", "mli", "v", "sv", "vhd", "vhdl",
  "asm", "s", "html", "htm", "xhtml", "xml", "svg", "css", "scss", "sass", "less", "vue", "svelte", "astro",
  "sh", "bash", "zsh", "fish", "ps1", "psm1", "psd1", "bat", "cmd", "csv", "tsv", "sql", "graphql", "gql",
  "prisma", "diff", "patch", "log", "lock", "sum", "gitignore", "gitattributes", "editorconfig",
  "prettierrc", "eslintrc", "babelrc", "npmrc", "nvmrc", "yarnrc", "makefile", "cmake", "gradle",
  "dockerfile", "containerfile", "vagrantfile", "rakefile", "gemfile", "podfile", "fastfile", "brewfile", "procfile",
];

const TEXT_FILE_EXT_SET = new Set(TEXT_FILE_EXTS);
const TEXT_FILE_NAMES = new Set([
  "license", "licence", "readme", "changelog", "changes", "authors", "contributors", "copying", "notice",
  "makefile", "dockerfile", "containerfile", "vagrantfile", "rakefile", "gemfile", "podfile", "fastfile",
  "brewfile", "procfile", "jenkinsfile", "cmakelists.txt",
]);
const TEXT_MIME_TYPES = new Set([
  "application/json", "application/xml", "application/javascript", "application/typescript",
  "application/x-javascript", "application/x-typescript", "application/x-yaml", "application/yaml",
  "application/x-sh", "application/x-shellscript", "application/sql", "application/graphql",
  "application/toml", "application/x-toml",
]);

/** Whether a picked/pasted file should travel as a text document. */
export function isTextFile(name: string, mime?: string): boolean {
  const m = (mime || "").toLowerCase();
  if (m === "application/pdf") return false;
  if (m.startsWith("text/") || TEXT_MIME_TYPES.has(m)) return true;
  const lower = name.toLowerCase();
  const base = lower.split(/[\\/]/).pop() || lower;
  if (TEXT_FILE_NAMES.has(base)) return true;
  if (base.startsWith(".") && TEXT_FILE_NAMES.has(base.slice(1))) return true;
  const ext = base.includes(".") ? base.slice(base.lastIndexOf(".") + 1) : "";
  return !!ext && TEXT_FILE_EXT_SET.has(ext);
}

export function isPdfFile(name: string, mime?: string): boolean {
  return (mime || "").toLowerCase() === "application/pdf" || /\.pdf$/i.test(name);
}

export function makeTextAttachment(name: string, text: string, size: number, path?: string, truncated?: boolean): Attachment {
  return {
    id: uid("att"),
    kind: "text",
    name,
    mediaType: "text/plain",
    data: text,
    size: Number.isFinite(size) && size >= 0 ? size : utf8Length(text),
    ...(path ? { path } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

export function makePdfAttachment(name: string, base64: string, size: number, path?: string): Attachment {
  return {
    id: uid("att"),
    kind: "pdf",
    name,
    mediaType: "application/pdf",
    data: base64,
    size: Number.isFinite(size) && size >= 0 ? size : Math.floor((base64.length * 3) / 4),
    ...(path ? { path } : {}),
  };
}

export function utf8Length(text: string): number {
  try {
    return new TextEncoder().encode(text).length;
  } catch {
    return text.length;
  }
}

/** Decode base64 into bytes with the given text encoding (UTF-8 unless a BOM says otherwise). */
export function decodeBase64Text(b64: string, encoding: "utf-8" | "utf-16le" | "utf-16be" = "utf-8"): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder(encoding).decode(bytes);
}

export function imageDataUrl(mediaType: string, data: string): string {
  return `data:${mediaType || "image/png"};base64,${data}`;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("无法解析图片"));
    img.src = src;
  });
}

export function mediaTypeFromName(name: string): string {
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  return MIME_BY_EXT[ext.toLowerCase()] || "";
}
