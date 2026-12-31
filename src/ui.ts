import { ico } from "./icons";
import { emit, on } from "./state";

/* ----------------------------- toasts ----------------------------- */

let toastRoot: HTMLElement | null = null;
let uiInited = false;

export function initUI(): void {
  if (uiInited) return;
  uiInited = true;
  toastRoot = document.getElementById("toast-root");
  on("toast", (p) => showToast(p.message, p.kind, p.ms));
  window.addEventListener("resize", () => closePopover());
}

export function showToast(message: string, kind: "info" | "error" | "success" = "info", ms = 3200): void {
  if (!toastRoot) toastRoot = document.getElementById("toast-root");
  if (!toastRoot) return;
  while (toastRoot.children.length >= 4) toastRoot.firstElementChild?.remove();
  const el = document.createElement("div");
  el.className = `toast toast-${kind}`;
  const iconName = kind === "error" ? "alert" : kind === "success" ? "check" : "spark";
  el.innerHTML = `<span class="toast-ico">${ico(iconName)}</span>`;
  const text = document.createElement("span");
  text.className = "toast-text";
  text.textContent = message;
  el.appendChild(text);
  toastRoot.appendChild(el);
  const ttl = Math.max(1600, kind === "error" ? Math.max(ms, 4600) : ms);
  window.setTimeout(() => {
    el.classList.add("leaving");
    window.setTimeout(() => el.remove(), 220);
  }, ttl);
}

/* ----------------------------- popovers ----------------------------- */

let activePopover: { el: HTMLElement; anchor: HTMLElement; cleanup: () => void } | null = null;

export function closePopover(): void {
  if (!activePopover) return;
  const { cleanup } = activePopover;
  activePopover = null;
  cleanup();
}

export function isPopoverOpen(anchor?: HTMLElement): boolean {
  if (!activePopover) return false;
  return anchor ? activePopover.anchor === anchor : true;
}

export interface PopoverOptions {
  align?: "start" | "end" | "center";
  width?: number;
  placement?: "top" | "bottom";
  className?: string;
  onClose?: () => void;
  /** Called first on Escape; return true to handle it here and keep the popover open. */
  onEscape?: () => boolean;
}

export interface PopoverHandle {
  close: () => void;
  el: HTMLElement;
  /** Re-run placement, for content whose height or position changed after opening. */
  reposition: () => void;
}

export function openPopover(anchor: HTMLElement, content: HTMLElement, opts: PopoverOptions = {}): PopoverHandle {
  closePopover();
  const root = document.getElementById("popover-root")!;
  const el = document.createElement("div");
  el.className = `popover ${opts.className || ""}`;
  if (opts.width) el.style.width = `${opts.width}px`;
  el.appendChild(content);
  root.appendChild(el);

  const place = () => {
    const rect = anchor.getBoundingClientRect();
    const pw = el.offsetWidth;
    const ph = el.offsetHeight;
    const margin = 8;
    let left: number;
    if (opts.align === "end") left = rect.right - pw;
    else if (opts.align === "center") left = rect.left + rect.width / 2 - pw / 2;
    else left = rect.left;
    left = Math.min(Math.max(margin, left), window.innerWidth - pw - margin);
    let top: number;
    if (opts.placement === "top") {
      top = rect.top - ph - 8;
      if (top < margin) top = rect.bottom + 8;
    } else {
      top = rect.bottom + 6;
      if (top + ph > window.innerHeight - margin) {
        const above = rect.top - ph - 8;
        top = above >= margin ? above : Math.max(margin, window.innerHeight - ph - margin);
      }
    }
    // Tall content that fits neither above nor below still stays on screen.
    top = Math.min(Math.max(margin, top), Math.max(margin, window.innerHeight - ph - margin));
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
  };
  place();
  requestAnimationFrame(place);

  const onPointerDown = (ev: PointerEvent) => {
    const t = ev.target as Node;
    if (el.contains(t) || anchor.contains(t)) return;
    closePopover();
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape") return;
    ev.stopPropagation();
    if (opts.onEscape?.()) return;
    closePopover();
  };
  const onResize = () => closePopover();
  // Defer so the opening click does not immediately close the popover.
  const listenTimer = window.setTimeout(() => {
    document.addEventListener("pointerdown", onPointerDown, true);
  }, 0);
  document.addEventListener("keydown", onKey, true);
  window.addEventListener("resize", onResize);
  window.addEventListener("blur", onResize);

  const cleanup = () => {
    window.clearTimeout(listenTimer);
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("resize", onResize);
    window.removeEventListener("blur", onResize);
    el.classList.add("leaving");
    window.setTimeout(() => el.remove(), 90);
    opts.onClose?.();
  };
  activePopover = { el, anchor, cleanup };
  el.classList.add("entering");
  return { close: closePopover, el, reposition: place };
}

/** Anchor a popover at a point (used for right-click context menus). */
export function openMenuAt(x: number, y: number, content: HTMLElement, opts: PopoverOptions = {}): { close: () => void; el: HTMLElement } {
  const anchor = document.createElement("div");
  anchor.style.cssText = `position:fixed;left:${x}px;top:${y}px;width:0;height:0;pointer-events:none;`;
  document.body.appendChild(anchor);
  const prevOnClose = opts.onClose;
  return openPopover(anchor, content, {
    ...opts,
    align: "start",
    onClose: () => {
      anchor.remove();
      prevOnClose?.();
    },
  });
}

/* ----------------------------- modal confirm ----------------------------- */

export function confirmDialog(opts: {
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}): Promise<boolean> {
  return new Promise((resolve) => {
    closePopover();
    const root = document.getElementById("modal-root")!;
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    const card = document.createElement("div");
    card.className = "modal-card";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    const h = document.createElement("div");
    h.className = "modal-title";
    h.textContent = opts.title;
    const msg = document.createElement("div");
    msg.className = "modal-message";
    msg.textContent = opts.message;
    const actions = document.createElement("div");
    actions.className = "modal-actions";
    const cancel = document.createElement("button");
    cancel.className = "btn btn-ghost";
    cancel.textContent = opts.cancelText || "取消";
    const ok = document.createElement("button");
    ok.className = `btn ${opts.danger ? "btn-danger" : "btn-primary"}`;
    ok.textContent = opts.confirmText || "确定";
    actions.append(cancel, ok);
    card.append(h, msg, actions);
    overlay.appendChild(card);
    root.appendChild(overlay);

    let done = false;
    const finish = (val: boolean) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey, true);
      overlay.classList.add("leaving");
      window.setTimeout(() => overlay.remove(), 130);
      resolve(val);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        finish(false);
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        // A destructive action requires explicit focus on its confirmation button.
        finish(!opts.danger || document.activeElement === ok);
      }
    };
    cancel.addEventListener("click", () => finish(false));
    ok.addEventListener("click", () => finish(true));
    overlay.addEventListener("pointerdown", (ev) => {
      if (ev.target === overlay) finish(false);
    });
    document.addEventListener("keydown", onKey, true);
    window.setTimeout(() => (opts.danger ? cancel : ok).focus(), 0);
  });
}

export function promptTextDialog(opts: {
  title: string;
  message?: string;
  value?: string;
  placeholder?: string;
  confirmText?: string;
  danger?: boolean;
}): Promise<string | null> {
  return new Promise((resolve) => {
    closePopover();
    const root = document.getElementById("modal-root")!;
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    const card = document.createElement("div");
    card.className = "modal-card";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    const h = document.createElement("div");
    h.className = "modal-title";
    h.textContent = opts.title;
    card.appendChild(h);
    if (opts.message) {
      const msg = document.createElement("div");
      msg.className = "modal-message";
      msg.textContent = opts.message;
      card.appendChild(msg);
    }
    const input = document.createElement("input");
    input.type = "text";
    input.className = "modal-input";
    input.value = opts.value || "";
    input.placeholder = opts.placeholder || "";
    input.spellcheck = false;
    card.appendChild(input);
    const actions = document.createElement("div");
    actions.className = "modal-actions";
    const cancel = document.createElement("button");
    cancel.className = "btn btn-ghost";
    cancel.textContent = "取消";
    const ok = document.createElement("button");
    ok.className = `btn ${opts.danger ? "btn-danger" : "btn-primary"}`;
    ok.textContent = opts.confirmText || "确定";
    actions.append(cancel, ok);
    card.appendChild(actions);
    overlay.appendChild(card);
    root.appendChild(overlay);
    let done = false;
    const finish = (val: string | null) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey, true);
      overlay.classList.add("leaving");
      window.setTimeout(() => overlay.remove(), 130);
      resolve(val);
    };
    const submit = () => {
      const v = input.value.trim();
      if (!v) {
        input.focus();
        return;
      }
      finish(v);
    };
    const onKey = (ev: KeyboardEvent) => {
      ev.stopPropagation();
      if (ev.key === "Escape") {
        ev.preventDefault();
        finish(null);
      } else if (ev.key === "Enter") {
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
      input.focus();
      const dot = input.value.lastIndexOf(".");
      if (!input.value.startsWith(".") && dot > 0) input.setSelectionRange(0, dot);
      else input.select();
    }, 0);
  });
}

/* ----------------------------- image lightbox ----------------------------- */

export function openLightbox(src: string, alt = ""): void {
  const root = document.getElementById("modal-root")!;
  const overlay = document.createElement("div");
  overlay.className = "lightbox-overlay";
  const img = document.createElement("img");
  img.src = src;
  img.alt = alt;
  const close = document.createElement("button");
  close.type = "button";
  close.className = "lightbox-close";
  close.innerHTML = ico("close");
  close.title = "关闭 (Esc)";
  close.setAttribute("aria-label", "关闭图片预览");
  overlay.append(img, close);
  const dismiss = () => {
    document.removeEventListener("keydown", onKey, true);
    overlay.remove();
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      dismiss();
    }
  };
  // The × is a button wrapping an <svg>: a click usually lands on the icon inside it,
  // so listen on the button itself rather than comparing the event target.
  close.addEventListener("click", (ev) => {
    ev.stopPropagation();
    dismiss();
  });
  overlay.addEventListener("click", (ev) => {
    if (ev.target === overlay) dismiss();
  });
  document.addEventListener("keydown", onKey, true);
  root.appendChild(overlay);
}

export async function copyText(text: string, okMessage = "已复制到剪贴板"): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    showToast(okMessage, "success", 1600);
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      showToast(okMessage, "success", 1600);
    } catch {
      emit("toast", { message: "复制失败", kind: "error", ms: 2500 });
    }
  }
}
