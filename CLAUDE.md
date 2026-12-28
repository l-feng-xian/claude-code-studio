# Claude Code Studio

这是本项目的 CLAUDE.md，供 Claude Code 在协作时了解仓库约定。

## 开发约定

- 前端使用 Vite + 原生 TypeScript，不引入重型 UI 框架。
- 后端使用 Rust + Tauri 2，Claude Code CLI 通过 `stream-json` 协议交互。
- 提交前运行 `npm run build` 与 `cargo check`。
