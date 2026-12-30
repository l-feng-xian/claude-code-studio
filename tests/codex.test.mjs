import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

async function modules(t) {
  const vite = await createServer({
    configFile: false, server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  globalThis.localStorage = { getItem: key => key === "ccs.setting.provider" ? "codex" : null };
  globalThis.window = { setTimeout: () => 1, clearTimeout() {} };
  globalThis.document = { hasFocus: () => true };
  const load = name => vite.ssrLoadModule("/src/" + name + ".ts");
  const { state, getRuntime } = await load("state");
  const { api } = await load("backend");
  const tab = { id: "t", projectId: "p", conversationId: "old", title: "Test", draft: "", attachments: [], contextFiles: [] };
  state.projects.push({ id: "p", path: "/repo" });
  state.sessionTabs.set(tab.id, tab);
  return { load, state, tab, api, rt: getRuntime(tab.id) };
}

test("Codex commands and parameterized Markdown prompts", async t => {
  const { load } = await modules(t);
  const { codexItems, expandMacro } = await load("codexCommands");
  const macro = { name: "prompts:demo", kind: "prompt", template: "---\ndescription: Example\n---\n$1 / $NAME / $ARGUMENTS / $$" };
  assert.equal(codexItems("demo", [macro])[0].desc, "Example");
  assert.equal(codexItems("compact", [])[0].label, "/compact");
  assert.equal(expandMacro(macro, 'one NAME="two words"'), 'one / two words / one NAME="two words" / $');
  assert.throws(() => expandMacro(macro, "one"), /NAME/);
  assert.equal(expandMacro({ kind: "skill", name: "lint" }, "src"), "$lint src");
});

test("an empty response is retryable, and restored messages, attachments and file references survive", async t => {
  const { load, api, state, tab, rt } = await modules(t);
  const { loadHistory, sendPrompt, applyCliMessage } = await load("session");
  const { collectReferences } = await load("chat");
  api.loadSession = async () => ({ events: [] });
  await loadHistory(tab);
  assert.ok(rt.historyError);
  assert.equal(rt.historyLoaded, false);
  api.loadSession = async () => ({ events: [
    { type: "user", message: { content: "question" } },
    { type: "assistant", provider: "codex", message: { id: "a", content: "answer" } },
  ] });
  await loadHistory(tab);
  assert.equal(rt.historyError, undefined);
  assert.equal(rt.steps.length, 2);
  let sent;
  api.sessionPrepare = async () => {};
  api.sessionSend = async (_, blocks) => { sent = blocks; };
  tab.attachments = [
    { kind: "pdf", name: "file.pdf", path: "/repo/file.pdf", data: "private", size: 10 },
    { kind: "text", name: "a.txt", data: "text", size: 4 },
    { kind: "image", name: "b.png", data: "YWJj", mediaType: "image/png", size: 3 },
  ];
  assert.equal(await sendPrompt(tab, "inspect"), true);
  assert.equal(sent[1].source.path, "/repo/file.pdf");
  assert.equal(sent[1].source.data, undefined);
  assert.equal(sent[2].source.data, "text");
  assert.equal(sent[3].source.data, "YWJj");
  const apply = e => applyCliMessage(rt, tab, e);
  for (const [id,name,input] of [
    ["a1","Bash",{command:"cat a", actions:[{type:"read",path:"a"}]}],
    ["a2","Codex 文件修改",{changes:[{path:"b",kind:{type:"add"},diff:"hello\nworld\n"}]}],
    ["a3","mcp__demo__fetch",{}],
    ["a4","Agent",{description:"Inspect"}],
  ]) {
    apply({type:"assistant",message:{id,content:[{type:"tool_use",id,name,input}]}});
    if (name === "Bash") assert.equal(rt.backgroundTasks.get(id).status, "running");
    apply({type:"user",message:{content:[{type:"tool_result",tool_use_id:id,content:"OK"}]}});
  }
  const refs = collectReferences(rt, tab, state.projects[0]);
  assert.equal(refs.context.length, 3);
  assert.deepEqual(refs.files.map(f=>f.path), ["/repo/a","/repo/b"]);
  assert.equal(refs.mcp.length, 1);
  assert.equal(refs.agents.length, 1);
  assert.equal(rt.backgroundTasks.get("a1").status, "done");
  assert.equal(rt.diffs.added, 2);
});

test("Codex HUD distinguishes context from cumulative usage and handles repeated updates", async t => {
  const { load, rt, tab } = await modules(t);
  const { applyCliMessage } = await load("session");
  const { hudSessionTokens, hudTurnTokens, hudTurnStart, hudTurnEnd } = await load("hudtrack");
  rt.provider = "codex";
  const apply = e => applyCliMessage(rt, tab, e);
  const usage = outputTokens => ({ type:"codex_usage",usage:{ modelContextWindow:500,
    total:{ inputTokens:100, cachedInputTokens:30, outputTokens },
    last:{inputTokens:12,outputTokens:3,totalTokens:15} } });
  apply(usage(20));
  hudTurnStart(rt);
  apply(usage(40));
  apply(usage(40));
  apply({type:"codex_plan",plan:[{step:"Check",status:"inProgress"}]});
  apply({type:"codex_limits",limits:{primary:{windowDurationMins:300,usedPercent:11,resetsAt:12345}}});
  assert.equal(rt.hud.codexLimits.fiveHour, 11);
  assert.equal(rt.hud.todos[0].status,"in_progress");
  assert.equal(rt.usage.contextUsed,15);
  assert.equal(rt.usage.contextWindow,500);
  assert.equal(hudSessionTokens(rt).input,70);
  assert.equal(hudTurnTokens(rt).output,20);
  hudTurnEnd(rt,{duration_ms:2000},true);
  assert.equal(rt.hud.speed,10);
});
