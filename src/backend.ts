import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { TEXT_FILE_EXTS } from "./util";
import type {
  CliInfo,
  Provider,
  GitRepoConfig,
  DirEntry,
  FilePreviewData,
  GitCommitDetails,
  GitFileChange,
  GitFileDiff,
  GitGraphData,
  GitBriefStatus,
  GitRepoEntry,
  HistorySession,
  PermissionMode,
  PersistedState,
  ScanSessionsResult,
  VscodeImportResult,
} from "./types";

export interface ModelOption {
  value: string;
  label: string;
  desc: string;
}

export interface SessionEvent {
  tabId: string;
  kind: "message" | "batch" | "stderr" | "exit";
  payload?: any;
  items?: any[];
  line?: string;
  code?: number | null;
  signal?: string | null;
  stderrTail?: string[];
}

export type RuntimeTool = "node" | "npm" | "git" | "gitBash";

export interface CliUpdate {
  local: CliInfo;
  latest: string;
  available: boolean;
}

export interface UpdateAsset {
  name: string;
  /** GitHub REST asset URL (api.github.com…/releases/assets/{id}); follows a redirect to the CDN. */
  url: string;
  /** Browser download URL (github.com/…/releases/download/…). */
  browserUrl: string;
  size: number;
}

export interface UpdateCheckResult {
  current: string;
  latest: string;
  available: boolean;
  /** "release": latest GitHub release; "repo": no release yet, version from package.json on main. */
  kind: "release" | "repo";
  title: string;
  notes: string;
  htmlUrl: string;
  assets: UpdateAsset[];
}

export interface UpdatePullResult {
  ok: boolean;
  kind: "release" | "source-git" | "source-zip";
  path?: string;
  name?: string;
  root?: string;
  before?: string;
  after?: string;
  updated?: boolean;
  version?: string;
  output?: string;
  bytes?: number;
}

export interface PrepareConfig {
  provider: Provider;
  project: string;
  title: string;
  conversationId?: string;
  handoff?: string;
  tabId: string;
  cwd: string;
  mode: PermissionMode | string;
  model?: string | null;
  effort?: string | null;
  resumeSessionId?: string | null;
  /** Resume as a fork: the CLI continues the conversation under a brand-new session id. */
  fork?: boolean;
}

export const api = {
  runtimeInfo: (tool: RuntimeTool) => invoke<CliInfo | null>("get_runtime_info", { tool }),
  cliInfo: (provider: Provider) => invoke<CliInfo>("get_cli_info", { provider }),
  listModels: (provider: Provider, cwd: string) => invoke<ModelOption[]>("list_models", { provider, cwd }),
  checkCliUpdate: (provider: Provider) => invoke<CliUpdate>("check_cli_update", { provider }),
  installCliUpdate: (provider: Provider, checked: CliUpdate) => invoke<CliUpdate>("install_cli_update", {
    provider,
    expectedPath: checked.local.path,
    expectedCurrent: checked.local.version,
    expectedLatest: checked.latest,
  }),
  loadState: () => invoke<PersistedState | null>("load_app_state"),
  saveState: (state: PersistedState) => invoke<void>("save_app_state", { state }),
  defaultProjectDir: () => invoke<string | null>("default_project_dir"),

  listDir: (path: string) => invoke<{ path: string; entries: DirEntry[]; truncated: boolean }>("list_dir", { path }),
  searchFiles: (root: string, query: string, limit = 40) => invoke<string[]>("search_files", { root, query, limit }),
  listSessions: (projectPath: string, managedIds?: string[] | null) =>
    invoke<HistorySession[]>("list_sessions", { projectPath, managedIds: managedIds ?? null }),
  deleteSession: (projectPath: string, sessionId: string) =>
    invoke<void>("delete_session", { projectPath, sessionId }),
  importVscodeSessions: () => invoke<VscodeImportResult>("import_vscode_sessions"),
  scanLocalSessions: () => invoke<ScanSessionsResult>("scan_local_sessions"),
  importCodexSessions: (selected: Record<string, string>) => invoke<void>("import_codex_sessions", { selected }),
  codexMacros: (cwd: string) => invoke<import("./codexCommands").CodexMacro[]>("codex_macros", { cwd }),
  loadSession: (projectPath: string, sessionId: string) =>
    invoke<{ sessionId: string; hasClaude?: boolean; cwd?: string; events: any[]; total: number; truncated: boolean }>("load_session", { projectPath, sessionId }),
  readPreview: (path: string, maxBytes?: number) =>
    invoke<FilePreviewData>("read_file_preview", { path, maxBytes: maxBytes ?? null }),
  /** Raw bytes of an image / PDF / audio / video file (binary IPC, no base64). */
  readMediaBytes: (path: string) => invoke<ArrayBuffer>("read_media_bytes", { path }),
  writeTextFile: (path: string, content: string, original: string) =>
    invoke<{ path: string; size: number }>("write_text_file", { path, content, original }),
  fsDelete: (path: string) => invoke<void>("fs_delete", { path }),
  fsPaste: (source: string, destDir: string, cut: boolean) => invoke<string>("fs_paste", { source, destDir, cut }),
  fsRename: (path: string, newName: string) => invoke<string>("fs_rename", { path, newName }),
  /** Which of the paths exist, in the same order (one round trip for a batch of candidates). */
  pathsExist: (paths: string[]) => invoke<boolean[]>("paths_exist", { paths }),
  hudConfigCounts: (projectPath: string) =>
    invoke<{ claudeMd: number; rules: number; hooks: number }>("hud_config_counts", { projectPath }),

  sessionPrepare: (config: PrepareConfig) => invoke<void>("session_prepare", { config }),
  sessionSend: (tabId: string, content: any[], uuid?: string) =>
    invoke<void>("session_send", { tabId, content, uuid: uuid ?? null }),
  sessionStop: (tabId: string) => invoke<void>("session_stop", { tabId }),
  sessionInterrupt: (tabId: string) => invoke<void>("session_interrupt", { tabId }),
  /** Returns the control request id when a CLI process is running ("" when the next launch will use the mode). */
  sessionSetMode: (tabId: string, mode: PermissionMode, requestId?: string) =>
    invoke<string>("session_set_mode", { tabId, mode, requestId: requestId ?? null }),
  sessionSetModel: (tabId: string, model: string | null) => invoke<void>("session_set_model", { tabId, model }),
  sessionRespondPermission: (tabId: string, requestId: string, response: any) =>
    invoke<void>("session_respond_permission", { tabId, requestId, response }),
  /** Ask the CLI to restore (or only report) files changed since a user message. */
  sessionRewindFiles: (tabId: string, requestId: string, userMessageId: string, dryRun: boolean) =>
    invoke<void>("session_rewind_files", { tabId, requestId, userMessageId, dryRun }),
  /** Copy a session's transcript to a new session id, optionally cut at one of its user prompts. */
  forkTranscript: (
    projectPath: string,
    sessionId: string,
    newSessionId: string,
    target?: { uuid?: string; text?: string; timeMs?: number },
    allowPartial = false,
  ) =>
    invoke<{ sessionId: string; path: string; lines: number }>("fork_session_transcript", {
      projectPath,
      sessionId,
      newSessionId,
      targetUuid: target?.uuid ?? null,
      targetText: target?.text ?? null,
      targetTimeMs: target?.timeMs ?? null,
      allowPartial,
    }),

  notifyTaskDone: (tabId: string, title: string, body: string, requestId?: string) =>
    invoke<void>("notify_task_done", { tabId, title, body, requestId }),
  onNotificationClick: (handler: (p: { tabId: string; requestId?: string }) => void): Promise<UnlistenFn> =>
    listen<{ tabId: string; requestId?: string }>("cc://notification-click", e => handler(e.payload)),

  gitListRepos: (paths: string[]) => invoke<GitRepoEntry[]>("git_list_repos", { paths }),
  gitGraphLoad: (
    repo: string,
    skip: number,
    max: number,
    branches: string[],
    opts: { includeStashes: boolean; includeTags: boolean; includeReflog: boolean; firstParent: boolean; includeRemotes: boolean },
  ) =>
    invoke<GitGraphData>("git_graph_load", {
      repo,
      skip,
      max,
      branches,
      includeStashes: opts.includeStashes,
      includeTags: opts.includeTags,
      includeReflog: opts.includeReflog,
      firstParent: opts.firstParent,
      includeRemotes: opts.includeRemotes,
    }),
  gitRepoConfig: (repo: string) => invoke<GitRepoConfig>("git_repo_config", { repo }),
  /** Branch, dirty flag and ahead/behind counts for the HUD; null outside a repository. */
  gitBriefStatus: (cwd: string) => invoke<GitBriefStatus | null>("git_brief_status", { cwd }),
  gitCommitDetails: (repo: string, hash: string) => invoke<GitCommitDetails>("git_commit_details", { repo, hash }),
  gitWorkingDetails: (repo: string) => invoke<{ files: GitFileChange[]; count: number }>("git_working_details", { repo }),
  gitCompareFiles: (repo: string, base: string, target: string) =>
    invoke<{ files: GitFileChange[]; base: string; target: string }>("git_compare_files", { repo, base, target }),
  gitFileDiff: (repo: string, base: string | null, target: string, path: string, oldPath?: string | null) =>
    invoke<GitFileDiff>("git_file_diff", { repo, base, target, path, oldPath: oldPath ?? null }),
  gitAction: (repo: string, action: string, params: Record<string, any> = {}) =>
    invoke<{ ok: boolean; output: string }>("git_action", { repo, action, params }),

  /** Ask GitHub whether a newer version exists (latest release, or package.json on main). */
  updateCheck: () => invoke<UpdateCheckResult>("update_check"),
  /** Fetch the update: downloads a release asset, or pulls the source checkout / archive. */
  updatePull: (kind: string, version: string, assetName?: string | null, assetUrl?: string | null, assetBrowserUrl?: string | null) =>
    invoke<UpdatePullResult>("update_pull", {
      kind,
      version,
      assetName: assetName ?? null,
      assetUrl: assetUrl ?? null,
      assetBrowserUrl: assetBrowserUrl ?? null,
    }),

  onSessionEvent: (handler: (ev: SessionEvent) => void): Promise<UnlistenFn> =>
    listen<SessionEvent>("cc://session", (e) => handler(e.payload)),

  pickFolder: async (): Promise<string | null> => {
    const res = await open({ directory: true, multiple: false, title: "选择项目文件夹" });
    return typeof res === "string" ? res : null;
  },
  pickFiles: async (): Promise<string[]> => {
    const res = await open({
      multiple: true,
      title: "添加附件",
      filters: [
        { name: "图片", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif"] },
        { name: "文档与代码", extensions: TEXT_FILE_EXTS },
        { name: "PDF", extensions: ["pdf"] },
        { name: "所有文件", extensions: ["*"] },
      ],
    });
    if (!res) return [];
    return Array.isArray(res) ? res : [res];
  },
  openExternalUrl: (url: string) => openUrl(url),
  /**
   * Open a file or folder with the system default program (folders in Explorer, `.exe` by running
   * it, e.g. the downloaded update installer). Done in Rust: the opener plugin's `openPath` only
   * permits its capability scope, which is empty by default, so app-data paths were refused.
   */
  openExternalPath: (path: string) => invoke<void>("open_external_path", { path }),
  /** Show a folder in Explorer. */
  revealInExplorer: (path: string) => invoke<void>("reveal_in_explorer", { path }),
  /** Show a folder in Explorer, or a file selected inside its folder. */
  revealPath: (path: string) => invoke<void>("reveal_in_explorer", { path }),
};
