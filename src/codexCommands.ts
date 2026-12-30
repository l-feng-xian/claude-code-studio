export interface CodexMacro {
  name: string;
  kind: "skill" | "prompt";
  template?: string;
}

export const codexCommands: Record<string, string> = {
  model: "选择模型，或输入 /model 模型 ID",
  effort: "设置推理强度，如 /effort high",
  permissions: "切换只读或工作区写入",
  status: "查看模型、权限、上下文和用量",
  compact: "请求 Codex 压缩当前线程上下文",
  plan: "切换到只读模式，可附加规划任务",
  review: "请 Codex 审查工作区改动，可附加关注点",
  init: "请 Codex 检查项目并创建或完善 AGENTS.md",
  diff: "查看本次会话的文件改动",
  refs: "查看引用的文件、工具与子代理",
  tasks: "查看命令和子代理活动",
  bookmarks: "查看回复书签",
  mention: "选择项目文件",
  fork: "分叉当前对话",
  resume: "查看当前项目的历史会话",
  new: "在当前项目新建会话",
  context: "查看上下文占用",
  usage: "查看词元及套餐用量",
  skills: "查看可用技能",
  help: "列出 Studio 支持的 Codex 命令",
};

export function parseTemplate(template: string) {
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(template);
  return {
    description: header?.[1].match(/^description:[ \t]*(.*)$/m)?.[1].replace(/^["']|["']$/g, ""),
    body: template.slice(header?.[0].length || 0).trim(),
  };
}

export function codexItems(query: string, macros: CodexMacro[]) {
  const names = new Map(Object.entries(codexCommands));
  for (const macro of macros) {
    if (!names.has(macro.name)) names.set(macro.name, macro.kind === "skill"
      ? "调用 Codex 技能" : parseTemplate(macro.template || "").description || "自定义提示词");
  }
  return [...names].filter(([name]) => name.toLowerCase().includes(query.toLowerCase()))
    .map(([value, desc]) => ({ value, label: "/" + value, desc }));
}

// Substitution is deliberately text-only. A prompt cannot run local shell commands.
export function expandMacro(macro: CodexMacro, args: string): string {
  if (macro.kind === "skill") return ("$" + macro.name + " " + args).trim();
  const { body } = parseTemplate(macro.template || "");
  const words = (args.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || []).map(s => s.replace(/["']/g, ""));
  const named = new Map(words.filter(s => s.includes("=")).map(s => [s.slice(0, s.indexOf("=")), s.slice(s.indexOf("=") + 1)]));
  let substituted = false;
  const text = body.replace(/\$(\$|[1-9]|[A-Z][A-Z0-9_]*)/g, (_, key: string) => {
    if (key === "$") return "$";
    substituted = true;
    const value = key === "ARGUMENTS" ? args : /^\d$/.test(key) ? words[Number(key) - 1] : named.get(key);
    if (!value) throw new Error("请补充提示词参数 $" + key);
    return value;
  });
  return !substituted && args ? text + "\n\n" + args : text;
}
