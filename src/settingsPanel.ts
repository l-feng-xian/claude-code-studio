import { mountCliUpdates, refreshCli } from "./cliUpdates";
import { currentProvider } from "./handoff";
import { mountEnvironment } from "./environment";
import { MODES } from "./composer";
import { ico } from "./icons";
import {
  CONTEXT_THRESHOLDS, getBoolSetting, getContextUsageThreshold, getInitialPermissionMode,
  getProvider, providerLabel, setProvider, setBoolSetting, setContextUsageThreshold,
  setInitialPermissionMode, type BoolSettingKey,
} from "./settings";
import { emit, runtimes, state, toast } from "./state";
import { closePopover } from "./ui";

const pages = [
  ["assistant", "spark", "助手与会话"],
  ["display", "sliders", "界面与通知"],
  ["environment", "activity", "环境检查"],
  ["updates", "download", "版本与更新"],
] as const;
type Page = typeof pages[number][0];

export function openAppSettings(anchor: HTMLElement, mountUpdate: (group: HTMLElement) => () => void, initial: Page = "assistant"): void {
  if (document.querySelector(".settings-panel")) return;
  closePopover();
  const app = document.getElementById("app")!;
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay settings-overlay";
  overlay.innerHTML = `
    <div class="settings-panel" role="dialog" aria-modal="true" aria-label="应用设置">
      <aside class="settings-nav">
        <div class="settings-brand">${ico("gear")}应用设置</div>
        <div class="settings-links" role="tablist" aria-label="设置分类"></div>
        <div class="settings-saved">${ico("check")}更改自动保存</div>
      </aside>
      <div class="settings-content">
        <div class="settings-head">
          <h2></h2>
          <button type="button" class="settings-close" title="关闭 (Esc)" aria-label="关闭设置">${ico("close")}</button>
        </div>
        <div class="settings-body" id="settings-page" role="tabpanel"></div>
      </div>
    </div>`;
  const links = overlay.querySelector<HTMLElement>(".settings-links")!;
  links.setAttribute("aria-orientation", window.innerWidth <= 720 ? "horizontal" : "vertical");
  const title = overlay.querySelector("h2")!;
  const body = overlay.querySelector<HTMLElement>(".settings-body")!;
  const closeBtn = overlay.querySelector<HTMLButtonElement>(".settings-close")!;
  const tabs = pages.map(([key, icon, name]) => {
    const button = document.createElement("button");
    button.type = "button";
    button.id = "settings-" + key;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", "settings-page");
    button.innerHTML = ico(icon) + name;
    if (key === "updates" && document.getElementById("btn-app-settings")?.classList.contains("has-update")) button.classList.add("has-update");
    button.onclick = () => {
      button.focus({ preventScroll: true });
      select(key);
    };
    links.append(button);
    return button;
  });
  const sections = new Map<Page, HTMLElement>();
  let closeMode: (() => boolean) | undefined;
  let unmountEnvironment: (() => void) | undefined;
  let unmountUpdates: (() => void) | undefined;
  function select(key: Page): void {
    if (body.dataset.page === key) return;
    closeMode?.();
    tabs.forEach((tab, i) => {
      const selected = key === pages[i][0];
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (selected) title.textContent = pages[i][2];
    });
    body.dataset.page = key;
    body.setAttribute("aria-labelledby", "settings-" + key);
    let page = sections.get(key);
    if (!page) {
      page = document.createElement("div");
      page.className = "settings-page";
      sections.set(key, page);
      if (key === "assistant") {
        addProviderSetting(page);
        const defaults = group(page, "会话偏好");
        closeMode = addPermissionModeSetting(defaults);
        addContextThresholdSetting(defaults);
      } else if (key === "display") {
        const reading = group(page, "阅读");
        addToggle(reading, "focusView", "eye", "purple", "专注视图", "默认折叠工具调用和活动记录，可随时展开。");
        addToggle(reading, "pinPrompt", "pin", "green", "置顶提问", "滚动时固定当前提问，点击可回到原文。");
        addToggle(reading, "showTimestamps", "clock", "amber", "消息时间戳", "在消息旁显示发送时间。");
        addToggle(group(page, "通知"), "systemNotifications", "bell", "blue", "系统通知", "任务完成时通知。应用在后台时，提问和审批也会提醒，点击可跳到对应会话。");
      } else if (key === "environment") {
        unmountEnvironment = mountEnvironment(page);
      } else {
        const stopCli = mountCliUpdates(group(page, "编程助手"), !unmountEnvironment);
        const stopApp = mountUpdate(group(page, "桌面应用"));
        unmountUpdates = () => { stopCli(); stopApp(); };
      }
    }
    body.replaceChildren(page);
    body.scrollTop = 0;
  }

  function close(): void {
    closeMode?.();
    unmountEnvironment?.();
    unmountUpdates?.();
    document.removeEventListener("keydown", handleKey);
    overlay.remove();
    app.inert = false;
    anchor.focus({ preventScroll: true });
  }
  links.onkeydown = ev => {
    const i = tabs.indexOf(ev.target as HTMLButtonElement);
    const next = ["ArrowDown", "ArrowRight"].includes(ev.key) ? i + 1 :
      ["ArrowUp", "ArrowLeft"].includes(ev.key) ? i - 1 :
      ev.key === "Home" ? 0 : ev.key === "End" ? tabs.length - 1 : null;
    if (next === null) return;
    ev.preventDefault();
    const target = tabs[(next + tabs.length) % tabs.length];
    target.focus();
    target.click();
  };
  function handleKey(ev: KeyboardEvent): void {
    if (ev.target !== document.body && !overlay.contains(ev.target as Node)) return;
    ev.stopPropagation();
    if (ev.key === "Escape" && !closeMode?.()) close();
  }
  document.addEventListener("keydown", handleKey);
  overlay.addEventListener("pointerdown", ev => {
    if (ev.target === overlay) close();
  });
  closeBtn.onclick = close;
  select(initial);
  app.inert = true;
  document.getElementById("modal-root")!.append(overlay);
  tabs[pages.findIndex(([key]) => key === initial)].focus({ preventScroll: true });
}

function group(page: HTMLElement, title: string): HTMLElement {
  const heading = document.createElement("h3");
  heading.textContent = title;
  const section = document.createElement("section");
  section.className = "settings-group";
  page.append(heading, section);
  return section;
}

function addToggle(parent: HTMLElement, key: keyof BoolSettingKey, icon: string, tone: string, label: string, desc: string): void {
  const row = document.createElement("label");
  row.className = "settings-row is-clickable";
  row.innerHTML = `
    <span class="settings-row-ico tone-${tone}">${ico(icon)}</span>
    <span class="settings-texts"><span class="settings-label">${label}</span><span class="settings-desc">${desc}</span></span>
    <input type="checkbox" class="switch" aria-label="${label}">`;
  const input = row.querySelector("input")!;
  input.checked = getBoolSetting(key);
  input.onchange = () => setBoolSetting(key, input.checked);
  parent.append(row);
}

function addProviderSetting(page: HTMLElement): void {
  const engine = group(page, "编程助手");
  engine.classList.add("provider-group");
  const choices = document.createElement("div");
  choices.className = "provider-choices";
  choices.setAttribute("role", "group");
  choices.setAttribute("aria-label", "编程助手");
  const hint = document.createElement("div");
  hint.className = "settings-desc";
  hint.textContent = "默认助手适用于跟随全局设置的会话。切换后，下一轮会把近期对话文本和附件名称发给新助手。正在运行的任务由原助手完成。";
  const refresh = () => {
    const selected = getProvider();
    for (const button of choices.querySelectorAll("button")) {
      button.classList.toggle("active", button.value === selected);
      button.setAttribute("aria-pressed", String(button.value === selected));
    }
  };
  for (const provider of ["claude", "codex"] as const) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "provider-choice";
    button.value = provider;
    button.innerHTML = `<span class="provider-mark">${ico(provider === "claude" ? "spark" : "terminal")}</span>
      <span>${providerLabel(provider)}</span><span class="provider-check">${ico("check")}</span>`;
    button.onclick = async () => {
      if (provider === getProvider()) return;
      try { setProvider(provider); } catch { toast("无法保存助手选择", "error"); return; }
      state.cliInfo = null;
      refresh();
      for (const rt of runtimes.values()) {
        if (!rt.running && rt.provider !== currentProvider(rt)) rt.suggestion = null;
      }
      emit("session-running");
      emit("session-meta");
      await refreshCli(provider);
    };
    choices.append(button);
  }
  refresh();
  engine.append(choices, hint);
}

/**
 * "上下文占比显示阈值": the usage ring next to the composer's «+» only appears once usage
 * passes this share of the window (always / 30% / 50% / 70%). Clicking the ring compacts.
 */
function addContextThresholdSetting(group: HTMLElement): void {
  const row = document.createElement("div");
  row.className = "settings-row is-stack";
  const top = document.createElement("div");
  top.className = "settings-row-top";
  const ic = document.createElement("span");
  ic.className = "settings-row-ico tone-amber";
  ic.innerHTML = ico("sliders");
  const texts = document.createElement("div");
  texts.className = "settings-texts";
  const label = document.createElement("div");
  label.className = "settings-label";
  label.textContent = "上下文占比显示阈值";
  const desc = document.createElement("div");
  desc.className = "settings-desc";
  desc.textContent = "用量达到所选比例时显示圆环，点击可压缩上下文。";
  texts.append(label, desc);
  top.append(ic, texts);
  const seg = document.createElement("div");
  seg.className = "seg-control";
  seg.setAttribute("role", "group");
  seg.setAttribute("aria-label", "上下文占比显示阈值");
  for (const v of CONTEXT_THRESHOLDS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `seg-btn${getContextUsageThreshold() === v ? " active" : ""}`;
    b.setAttribute("aria-pressed", String(b.classList.contains("active")));
    b.textContent = v === 0 ? "总是显示" : `${v}%`;
    b.title = v === 0 ? "达到任何占比都显示" : `上下文占用达到 ${v}% 时显示`;
    b.addEventListener("click", () => {
      setContextUsageThreshold(v);
      seg.querySelectorAll(".seg-btn").forEach(x => {
        x.classList.toggle("active", x === b);
        x.setAttribute("aria-pressed", String(x === b));
      });
    });
    seg.appendChild(b);
  }
  row.append(top, seg);
  group.appendChild(row);
}

/**
 * "新会话初始权限模式": a select in the app's own style. Each mode shows its icon
 * and what it means, the current one is ticked. Returns the handler that closes
 * the list when it is open.
 */
function addPermissionModeSetting(group: HTMLElement): () => boolean {
  // Manual is the default, so it leads; the rest keep the composer's order.
  const modes = [...MODES].sort((a, b) => (a.value === "default" ? -1 : b.value === "default" ? 1 : 0));
  const row = document.createElement("div");
  row.className = "settings-row is-stack";

  const top = document.createElement("div");
  top.className = "settings-row-top";
  const rowIco = document.createElement("span");
  rowIco.className = "settings-row-ico";
  const texts = document.createElement("div");
  texts.className = "settings-texts";
  const label = document.createElement("label");
  label.className = "settings-label";
  label.textContent = "Claude Code 初始权限模式";
  const desc = document.createElement("div");
  desc.className = "settings-desc";
  desc.textContent = "仅影响新建的 Claude Code 会话。Codex 默认可写入工作区，可在输入框下方改为只读。";
  texts.append(label, desc);
  top.append(rowIco, texts);

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "settings-select";
  btn.setAttribute("aria-label", label.textContent);
  btn.setAttribute("aria-haspopup", "listbox");
  btn.setAttribute("aria-expanded", "false");
  let panel: HTMLElement | null = null;
  let detachPanel: (() => void) | null = null;

  const current = () => modes.find((m) => m.value === getInitialPermissionMode()) || modes[0];
  const renderValue = (): void => {
    const m = current();
    rowIco.className = `settings-row-ico mode-ico mode-${m.value}`;
    rowIco.innerHTML = ico(m.icon);
    const ic = document.createElement("span");
    ic.className = `ss-ico mode-ico mode-${m.value}`;
    ic.innerHTML = ico(m.icon);
    const name = document.createElement("span");
    name.className = "ss-label";
    name.textContent = m.label;
    const chev = document.createElement("span");
    chev.className = "ss-chev";
    chev.innerHTML = ico("chevronDown");
    btn.replaceChildren(ic, name, chev);
    btn.title = m.desc;
  };
  const closePanel = (refocus: boolean): void => {
    if (!panel) return;
    detachPanel?.();
    detachPanel = null;
    panel.remove();
    panel = null;
    btn.setAttribute("aria-expanded", "false");
    btn.classList.remove("open");
    if (refocus) btn.focus();
  };
  const choose = (m: (typeof modes)[number]): void => {
    closePanel(true);
    if (m.value === getInitialPermissionMode()) return;
    setInitialPermissionMode(m.value);
    renderValue();
    toast(`新会话初始权限模式：${m.label}`, "info", 1800);
  };
  const openPanel = (): void => {
    const pop = btn.closest<HTMLElement>(".settings-overlay");
    if (!pop) return;
    panel = document.createElement("div");
    panel.className = "settings-select-panel";
    panel.setAttribute("role", "listbox");
    panel.setAttribute("aria-label", "新会话初始权限模式");
    const list = panel;
    const selected = getInitialPermissionMode();
    modes.forEach((m) => {
      const o = document.createElement("button");
      o.type = "button";
      o.className = `ss-option${m.value === selected ? " selected" : ""}${m.danger ? " danger" : ""}`;
      o.setAttribute("role", "option");
      o.setAttribute("aria-selected", m.value === selected ? "true" : "false");
      const ic = document.createElement("span");
      ic.className = `ss-ico mode-ico mode-${m.value}`;
      ic.innerHTML = ico(m.icon);
      const body = document.createElement("span");
      body.className = "ss-body";
      const title = document.createElement("span");
      title.className = "ss-title";
      title.textContent = m.value === "default" ? `${m.label}（默认）` : m.label;
      const d = document.createElement("span");
      d.className = "ss-desc";
      d.textContent = m.desc;
      body.append(title, d);
      const check = document.createElement("span");
      check.className = "ss-check";
      check.innerHTML = m.value === selected ? ico("check") : "";
      o.append(ic, body, check);
      o.addEventListener("click", () => choose(m));
      o.addEventListener("pointerenter", () => o.focus({ preventScroll: true }));
      list.appendChild(o);
    });
    // The list is fixed to the viewport, so it is never clipped by the scrollable body or
    // carried away when the body scrolls; it opens directly below its trigger, or above it
    // when there is more room there.
    pop.appendChild(panel);
    const br = btn.getBoundingClientRect();
    const margin = 8;
    const width = Math.round(Math.min(Math.max(br.width, 240), window.innerWidth - margin * 2));
    panel.style.width = `${width}px`;
    const maxH = Math.max(120, window.innerHeight - margin * 2);
    panel.style.maxHeight = `${maxH}px`;
    panel.style.overflowY = "auto";
    const ph = panel.offsetHeight;
    let top = br.bottom + 6;
    if (top + ph > window.innerHeight - margin) top = br.top - ph - 6;
    top = Math.max(margin, Math.min(top, window.innerHeight - ph - margin));
    const left = Math.max(margin, Math.min(Math.round(br.left), window.innerWidth - width - margin));
    panel.style.left = `${left}px`;
    panel.style.top = `${Math.round(top)}px`;
    btn.setAttribute("aria-expanded", "true");
    btn.classList.add("open");
    panel.addEventListener("keydown", (ev) => {
      const opts = [...list.querySelectorAll<HTMLElement>(".ss-option")];
      const idx = opts.indexOf(document.activeElement as HTMLElement);
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        closePanel(true);
      } else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        opts[(idx + (ev.key === "ArrowDown" ? 1 : -1) + opts.length) % opts.length]?.focus({ preventScroll: true });
      } else if (ev.key === "Tab") {
        closePanel(false);
      }
    });
    // A press anywhere else (on a switch, outside the list) or scrolling the panel's body
    // closes the list; listeners live only while it is open.
    const onDocDown = (ev: PointerEvent) => {
      const t = ev.target as Node;
      if (panel && !panel.contains(t) && !btn.contains(t)) closePanel(false);
    };
    const onScroll = (ev: Event) => {
      const t = ev.target as Node;
      if (panel && !panel.contains(t)) closePanel(false);
    };
    document.addEventListener("pointerdown", onDocDown, true);
    pop.addEventListener("scroll", onScroll, true);
    detachPanel = () => {
      document.removeEventListener("pointerdown", onDocDown, true);
      pop.removeEventListener("scroll", onScroll, true);
    };
    window.setTimeout(() => list.querySelector<HTMLElement>(".ss-option.selected")?.focus({ preventScroll: true }), 0);
  };
  btn.addEventListener("click", () => (panel ? closePanel(true) : openPanel()));
  label.addEventListener("click", () => btn.click());

  renderValue();
  row.append(top, btn);
  group.appendChild(row);
  return () => {
    if (!panel) return false;
    closePanel(true);
    return true;
  };
}
