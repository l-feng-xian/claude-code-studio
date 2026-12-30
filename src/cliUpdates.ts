import { api, type CliUpdate } from "./backend";
import { getProvider, providerLabel } from "./settings";
import { setCliStatus } from "./sidebar";
import { emit, isRuntimeBusy, on, runtimes, state, toast } from "./state";
import type { CliInfo, Provider } from "./types";

interface Entry {
  local?: CliInfo;
  checked?: CliUpdate;
  busy?: "probe" | "check" | "install";
  error?: string;
  installed?: string;
}

const providers: Provider[] = ["claude", "codex"];
// Keep operations alive across closing and reopening the settings popover.
const entries: Record<Provider, Entry> = { claude: {}, codex: {} };
export function cliStatus(provider: Provider): Readonly<Entry> {
  return entries[provider];
}

function updateLocal(provider: Provider, info: CliInfo): void {
  const entry = entries[provider];
  if (info.version !== entry.local?.version || info.path !== entry.local?.path) {
    entry.checked = undefined;
    entry.installed = undefined;
    entry.error = undefined;
  }
  entry.local = info;
  if (getProvider() === provider) {
    setCliStatus(info);
    if (!state.active) emit("active");
  }
}

export async function refreshCli(provider: Provider): Promise<void> {
  const entry = entries[provider];
  if (entry.busy) {
    if (entry.local) updateLocal(provider, entry.local);
    return;
  }
  entry.busy = "probe";
  emit("cli-status");
  try {
    updateLocal(provider, await api.cliInfo(provider));
  } catch (err) {
    updateLocal(provider, { found: false, version: "", path: "", probeFailed: true, error: String(err) });
  } finally {
    entry.busy = undefined;
    emit("cli-status");
  }
}

async function check(provider: Provider): Promise<void> {
  const entry = entries[provider];
  if (entry.busy) return;
  entry.busy = "check";
  entry.error = entry.installed = undefined;
  entry.checked = undefined;
  emit("cli-status");
  try {
    const result = await api.checkCliUpdate(provider);
    updateLocal(provider, result.local);
    entry.checked = result;
  } catch (err) {
    entry.error = "检查失败，" + String(err);
  } finally {
    entry.busy = undefined;
    emit("cli-status");
  }
}

export async function sleepIdleSessions(provider: Provider): Promise<void> {
  const matching = [...runtimes.values()].filter(rt => rt.provider === provider);
  if (matching.some(isRuntimeBusy)) {
    throw new Error("请等该助手的任务和审批结束后再更新");
  }
  await Promise.all(matching.filter(rt => rt.processAlive).map(async rt => {
    if (rt.sleepTimer) window.clearTimeout(rt.sleepTimer);
    rt.sleepTimer = undefined;
    await api.sessionStop(rt.tabId);
    rt.processAlive = rt.sendReady = false;
    rt.sleeping = true;
    rt.init = undefined;
    rt.cliMode = rt.modeReq = null;
    rt.suggestion = null;
  }));
  emit("session-meta");
}

async function install(provider: Provider): Promise<void> {
  const entry = entries[provider];
  const checked = entry.checked;
  if (!checked?.available || entry.busy || state.updatingCli) return;
  state.updatingCli = provider;
  entry.busy = "install";
  entry.error = undefined;
  emit("cli-status");
  try {
    await sleepIdleSessions(provider);
    const result = await api.installCliUpdate(provider, checked);
    updateLocal(provider, result.local);
    entry.checked = result;
    entry.installed = "已从 v" + checked.local.version + " 更新至 v" + result.local.version;
    toast(providerLabel(provider) + " " + entry.installed, "success");
  } catch (err) {
    // A failed updater can still have changed the executable. Discard stale offers.
    entry.checked = undefined;
    const info = await api.cliInfo(provider).catch(() => null);
    if (info) updateLocal(provider, info);
    entry.error = err instanceof Error ? err.message : String(err);
    toast(providerLabel(provider) + " 更新未完成，" + entry.error, "error", 5000);
  } finally {
    state.updatingCli = null;
    entry.busy = undefined;
    emit("cli-status");
  }
}

export function mountCliUpdates(group: HTMLElement, probe = true): () => void {
  let confirming: Provider | undefined;
  const rows = providers.map(provider => {
    const box = document.createElement("div");
    box.className = "settings-row is-stack cli-update";
    box.dataset.provider = provider;
    group.append(box);
    return () => {
      const entry = entries[provider];
      const { local, busy, checked, error } = entry;
      box.replaceChildren();
      const head = document.createElement("div");
      head.className = "settings-update-head";
      const label = document.createElement("span");
      label.className = "settings-label";
      label.textContent = providerLabel(provider);
      const version = document.createElement("span");
      version.className = "settings-update-ver";
      version.textContent = local?.found ? "v" + local.version : busy ? "检测中" : local?.path || local?.probeFailed ? "不可用" : "未检测到";
      version.title = local?.path || "";
      const actions = document.createElement("div");
      actions.className = "settings-update-actions";
      head.append(label, version, actions);
      const status = document.createElement("div");
      status.className = "settings-update-status";
      status.setAttribute("role", "status");
      box.append(head);
      const button = (text: string, fn: () => void, primary = false) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn " + (primary ? "btn-primary" : "btn-ghost");
        btn.textContent = text;
        btn.setAttribute("aria-label", label.textContent + " " + text);
        btn.disabled = !!busy || (primary && !!state.updatingCli);
        btn.onclick = fn;
        actions.append(btn);
      };
      const offer = checked?.available && !busy;
      if (busy === "install") {
        button("更新中…", () => {});
        status.textContent = "正在更新并验证版本，请勿退出应用。";
      } else if (offer && confirming === provider) {
        button("取消", () => { confirming = undefined; render(); });
        button("确认更新", () => { confirming = undefined; void install(provider); }, true);
        status.textContent = "将更新本机 CLI 至 v" + checked.latest +
          "，并关闭该助手的空闲进程。会话记录保留。" +
          (provider === "codex" ? "请先保存其他 Codex 客户端的工作。" : "");
        const path = document.createElement("div");
        path.className = "settings-update-notes";
        path.textContent = checked.local.path;
        box.append(path);
      } else {
        button(busy === "check" ? "检查中…" : checked || error ? "重新检查" : "检查更新", () => void check(provider));
        if (offer) button("更新", () => { confirming = provider; render(); }, true);
        if (error || (!busy && local?.error)) {
          status.classList.add("err");
          status.textContent = error || local?.error || "";
        } else if (!busy && checked) {
          status.classList.add(offer ? "avail" : "ok");
          status.textContent = offer ? "可更新至 v" + checked.latest
            : entry.installed || (checked.latest === local?.version ? "已是最新版本" : "无需更新，最新发布版 v" + checked.latest);
        }
      }
      if (status.textContent) box.append(status);
    };
  });
  const render = () => rows.forEach(draw => draw());
  const unmount = on("cli-status", render);
  render();
  if (probe) for (const provider of providers) void refreshCli(provider);
  return unmount;
}
