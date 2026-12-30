import { api, type RuntimeTool } from "./backend";
import { cliStatus, refreshCli } from "./cliUpdates";
import { ico } from "./icons";
import { getProvider, providerLabel } from "./settings";
import { on, toast } from "./state";
import type { CliInfo, Provider } from "./types";

type Tool = Provider | RuntimeTool;
const nodeGuide = "https://nodejs.org/en/download";
const gitGuide = "https://git-scm.com/downloads";
const tools: Record<Tool, { name: string; guide: string; hint: string }> = {
  claude: {
    name: "Claude Code", guide: "https://code.claude.com/docs/en/setup",
    hint: "安装 Claude Code，或设置 CCS_CLAUDE_PATH 指向可执行文件。",
  },
  codex: {
    name: "Codex", guide: "https://developers.openai.com/codex/cli/",
    hint: "安装 Codex CLI，或设置 CCS_CODEX_PATH 指向可执行文件。",
  },
  node: { name: "Node.js", guide: nodeGuide, hint: "通过 Node.js 启动的 CLI 需要此运行时。安装后将 node 加入 PATH。" },
  npm: { name: "npm", guide: nodeGuide, hint: "通过 npm 安装或更新助手时需要。请检查 Node.js 安装和 PATH。" },
  git: { name: "Git", guide: gitGuide, hint: "Git 图谱、提交和差异比较需要 Git。安装后将 git 加入 PATH。" },
  gitBash: { name: "Git Bash", guide: gitGuide, hint: "可选。安装 Git for Windows 或设置 CLAUDE_CODE_GIT_BASH_PATH。" },
};

type Status = "busy" | "ready" | "missing" | "failed";
export function toolStatus(info?: CliInfo, busy?: string): Status {
  if (busy || !info) return "busy";
  if (info.found) return "ready";
  return info.path || info.probeFailed ? "failed" : "missing";
}

// Reopening settings while a probe is running must not start a second process.
const pending = new Map<RuntimeTool, Promise<CliInfo | null>>();
export function probeRuntime(tool: RuntimeTool): Promise<CliInfo | null> {
  const existing = pending.get(tool);
  if (existing) return existing;
  const request = api.runtimeInfo(tool)
    .catch((err): CliInfo => ({ found: false, path: "", version: "", error: String(err), probeFailed: true }))
    .finally(() => pending.delete(tool));
  pending.set(tool, request);
  return request;
}

export function mountEnvironment(page: HTMLElement): () => void {
  page.innerHTML = `
    <div class="env-header">
      <div role="status"><strong></strong><div class="env-summary"></div></div>
      <button type="button" class="btn btn-ghost env-recheck">${ico("refresh")}重新检查</button>
    </div>
    <section class="settings-group env-list" aria-label="本机运行环境"></section>
    <p class="env-note">只检查本机命令和版本，不验证登录状态。修改 PATH 后请完全退出并重新打开应用。</p>`;
  const title = page.querySelector("strong")!;
  const summary = page.querySelector<HTMLElement>(".env-summary")!;
  const button = page.querySelector<HTMLButtonElement>(".env-recheck")!;
  const list = page.querySelector<HTMLElement>(".env-list")!;
  const results = new Map<RuntimeTool, CliInfo | null>();
  const rows = new Map<Tool, HTMLElement>();
  let disposed = false;
  for (const key of Object.keys(tools) as Tool[]) {
    const row = document.createElement("div");
    row.className = "env-row";
    row.dataset.tool = key;
    row.innerHTML = `
      <div class="env-line">
        <span class="env-name">${tools[key].name}</span>
        <span class="env-selected">当前助手</span>
        <span class="env-version"></span>
        <span class="env-state"></span>
      </div>
      <div class="env-path"></div>
      <div class="env-error"></div>
      <div class="env-help"><span>${tools[key].hint}</span>
        <button type="button">安装指南 ${ico("external")}</button>
      </div>`;
    const help = row.querySelector("button")!;
    help.setAttribute("aria-label", tools[key].name + " 安装指南");
    help.onclick = () => void api.openExternalUrl(tools[key].guide)
      .catch(err => toast("无法打开安装指南，" + String(err), "error"));
    rows.set(key, row);
    list.append(row);
  }

  function render(): void {
    if (disposed) return;
    const selected = getProvider();
    let checking = 0, ready = 0, missing = 0, failed = 0;
    for (const [key, row] of rows) {
      const cli = key === "claude" || key === "codex" ? cliStatus(key) : undefined;
      const info = key === "claude" || key === "codex" ? cli?.local : results.get(key);
      // Git Bash is Windows-specific. The backend omits it on other platforms.
      row.hidden = info === null;
      if (info === null) continue;
      const status = toolStatus(info, cli?.busy);
      row.dataset.status = status;
      row.toggleAttribute("data-current", key === selected);
      const label = row.querySelector<HTMLElement>(".env-state")!;
      if (status === "busy") {
        checking++;
        label.textContent = cli?.busy === "install" ? "更新中" : "检查中…";
      } else if (status === "ready") {
        ready++;
        label.textContent = "可运行";
      } else if (status === "missing") {
        missing++;
        label.textContent = "未找到";
      } else {
        failed++;
        label.textContent = info?.probeFailed ? "检查失败" : "运行异常";
      }
      const badge = row.querySelector<HTMLElement>(".env-selected")!;
      badge.hidden = key !== selected && !(cli && status === "missing");
      badge.textContent = key === selected ? "当前助手" : "按需安装";
      row.querySelector<HTMLElement>(".env-version")!.textContent = info?.version || "";
      const path = row.querySelector<HTMLElement>(".env-path")!;
      path.title = path.textContent = info?.path || "";
      row.querySelector<HTMLElement>(".env-error")!.textContent = status === "failed" ? info?.error || "" : "";
      row.querySelector<HTMLElement>(".env-help")!.hidden = status !== "missing" && status !== "failed";
    }
    const current = cliStatus(selected);
    const status = toolStatus(current.local, current.busy);
    title.textContent = status === "busy" ? "正在检查本机环境…" :
      providerLabel(selected) + (status === "ready" ? " 可运行" : status === "missing" ? " 未找到" : " 需要检查");
    summary.textContent = checking ? `还有 ${checking} 项正在检查` :
      [`${ready} 项可运行`, missing && `${missing} 项未找到`, failed && `${failed} 项异常`].filter(Boolean).join(" · ");
    button.disabled = checking > 0;
  }

  function check(): void {
    results.clear();
    void refreshCli("claude");
    void refreshCli("codex");
    for (const tool of ["node", "npm", "git", "gitBash"] as const) {
      void probeRuntime(tool).then(info => {
        results.set(tool, info);
        render();
      });
    }
    render();
  }
  const unsubscribe = on("cli-status", render);
  button.onclick = check;
  check();
  return () => {
    disposed = true;
    unsubscribe();
  };
}
