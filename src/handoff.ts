import type { Provider, SessionRuntime, Step } from "./types";
import { getProvider } from "./settings";

/** Changing the global setting must never redirect a mid-turn insert or approval. */
export function currentProvider(rt?: SessionRuntime): Provider {
  return rt?.running && rt.provider ? rt.provider : getProvider();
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
