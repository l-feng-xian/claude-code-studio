# Claude Code Studio 示例文档

这是一份用来测试 **Markdown 预览** 的示例文件。你可以从对话中点击 `docs/demo.md` 或左侧文件树打开它。

![架构示意图](demo.png)

## 为什么选择这个方案

- **原生性能**：Rust 后端直接管理 Claude Code 进程，空闲 5 分钟后自动休眠，下一次发言时无缝 `resume`。
- **功能对齐 VS Code 插件**：流式回复、工具调用、思考过程、权限确认、Plan 审阅、历史会话。
- **文件可点击**：Markdown、图片、代码、PDF 等都能直接预览。

## 快速对照

| 能力 | VS Code 插件 | Claude Code Studio |
| --- | --- | --- |
| 流式输出 | ✅ | ✅ |
| 权限确认 | ✅ | ✅ |
| 多项目 | 多窗口 | 单窗口多项目 ✅ |
| 文件预览 | 编辑器 | 内置标签页预览 ✅ |

> 提示：Shift + Enter 换行，Alt + Y 聚焦或取消聚焦输入框。

## 代码高亮

```ts
export async function sendPrompt(tab: SessionTab, text: string) {
  const rt = getRuntime(tab.id);
  if (rt.running) return false;
  return api.sessionSend(tab.id, [{ type: "text", text }]);
}
```

查看 [项目说明](../CLAUDE.md) 或阅读 `src/session.ts` 了解实现细节。

- [x] 左侧项目文件树
- [x] 会话标签页
- [x] 文件预览
