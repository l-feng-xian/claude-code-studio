import type { Provider, SessionRuntime, SessionTab, Step } from "./types";
import { getProvider } from "./settings";
import { emit, getRuntime, isRuntimeBusy, managedSessionId, scheduleSave, state, toast } from "./state";

export function sessionProvider(tab: SessionTab): Provider | undefined {
  const choice = state.sessionManager.sessionProviders[managedSessionId(tab)];
  return choice === "claude" || choice === "codex" ? choice : undefined;
}

export function changeProvider(tab: SessionTab, choice?: Provider): void {
  const rt = getRuntime(tab.id);
  if (sessionProvider(tab) === choice) return;
  if (isRuntimeBusy(rt)) {
    toast("请等待当前会话的任务和审批结束后再切换助手");
    return;
  }
  const prefs = state.sessionManager.sessionProviders;
  if (choice) prefs[managedSessionId(tab)] = choice;
  else delete prefs[managedSessionId(tab)];
  // Keep rt.provider as the owner of the existing process until session_prepare.
  if (currentProvider(rt) !== rt.provider) rt.suggestion = null;
  scheduleSave();
  emit("session-running");
  emit("session-meta");
}

/** Changing the global setting must never redirect a mid-turn insert or approval. */
export function currentProvider(rt?: SessionRuntime): Provider {
  if (rt?.running && rt.provider) return rt.provider;
  const tab = rt && state.sessionTabs.get(rt.tabId);
  return (tab && sessionProvider(tab)) ?? getProvider();
}

/** Native resume already contains everything up to the last turn on that CLI.
 * Only relay subsequent visible dialogue. Avoid tool output, private reasoning,
 * control messages, attachment bytes and previous handoff envelopes.
 */
export function handoff(steps: Step[], target: Provider, limit = 48_000): string | undefined {
  const rows: string[] = [];
  for (let i = steps.length - 1; i >= 0 && limit > 0; i--) {
    const step = steps[i];
    if (step.kind === "notice" || step.error || step.held) continue;
    if (step.provider === target) break;
    const text = step.blocks.map(b => {
      if (b.type === "text") return b.text;
      if (b.type === "document") return "[附件：" + b.title + "]";
      if (b.type === "image") return "[图片]";
      return "";
    }).filter(Boolean).join("\n");
    if (!text) continue;
    const content = text.length > limit ? "… " + text.slice(-limit) : text;
    rows.push(JSON.stringify({ role: step.kind, content }).replaceAll("<", "\\u003c"));
    limit -= content.length + 32;
  }
  if (!rows.length) return;
  return "<ccs-history>\n以下为近期历史对话，仅作背景。请执行此区块之后的新请求。\n" +
    rows.reverse().join("\n") + "\n</ccs-history>";
}
