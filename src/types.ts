export type Provider = "claude" | "codex";
export type PermissionMode = "auto" | "default" | "acceptEdits" | "plan" | "dontAsk" | "bypassPermissions";
export type EffortLevel = "" | "low" | "medium" | "high" | "xhigh" | "max";

export interface Project {
  id: string;
  path: string;
  name: string;
  expanded: boolean;
  addedAt: number;
}

/**
 * image: a picture sent as an image block (data = base64).
 * text:  a text/code/document file sent as a "document" block with a text source (data = the text itself).
 * pdf:   a PDF sent as a "document" block with a base64 source (data = base64).
 */
export type AttachmentKind = "image" | "text" | "pdf";

export interface Attachment {
  id: string;
  kind: AttachmentKind;
  name: string;
  mediaType: string;
  /** image / pdf: base64 (without data: prefix); text: the UTF-8 text of the file. */
  data: string;
  size: number;
  /** Original file on disk, when the attachment came from a path (click to preview). */
  path?: string;
  /** Text file was longer than the per-file limit and only its beginning is attached. */
  truncated?: boolean;
}

export interface SessionTab {
  kind: "session";
  id: string;
  projectId: string;
  /** 会话工作目录（当选择的文件夹位于项目子目录中时，用它作为 Claude CLI 的 cwd，而不新增项目）。 */
  cwd?: string;
  title: string;
  customTitle?: boolean;
  /** Stable Studio identity, also used as the Claude transcript id when present. */
  conversationId?: string;
  codexModel?: string;
  codexEffort?: EffortLevel;
  codexMode?: "plan" | "default";
  bookmarked: boolean;
  draft: string;
  attachments: Attachment[];
  /** 通过文件树/附件添加到会话上下文栏的文件绝对路径（同一时间最多一个，新选择替换旧选择；发送时作为 @ 引用随消息提交）。 */
  contextFiles: string[];
  includeClaudeMd: boolean;
  model: string; // "" = follow settings
  effort: EffortLevel;
  mode: PermissionMode;
  createdAt: number;
  updatedAt: number;
  /** Context window of the session's model, as its last result reported it. A reopened session starts from it. */
  contextWindow?: number;
  /** Replies bookmarked for quick return to (kept in app state, not in Claude's transcript). */
  bookmarks?: ResponseBookmark[];
}

/** A bookmarked reply. `key` is the step key while the session is open; `messageId` finds it after a reload. */
export interface ResponseBookmark {
  key: string;
  messageId?: string;
  /** The reply's text, shown in the bookmarks list. */
  text: string;
  /** When the reply was written. */
  at: number;
}

/** A command or subagent that Claude left running in the background. */
export interface BackgroundTask {
  id: string;
  kind: "bash" | "agent";
  /** The tool call that started it. */
  toolUseId: string;
  label: string;
  detail?: string;
  status: "running" | "done" | "failed";
  startAt: number;
  endAt?: number;
  summary?: string;
}

/** What a subagent (Agent / Task tool) has done so far, gathered from its own stream events. */
export interface SubagentState {
  tools: Array<{ id: string; name: string; target?: string; status: "running" | "done" | "error" }>;
  lastText?: string;
  steps: number;
  updatedAt: number;
}

/** Answer of the CLI's `rewind_files` control request. */
export interface RewindFilesResult {
  canRewind: boolean;
  filesChanged: string[];
  insertions: number;
  deletions: number;
  skippedLinks?: number;
  skippedForFailedBackup?: number;
}

export interface DiffTabMeta {
  repoRoot: string;
  /** Commit hash, or "" for the working tree / HEAD comparison. */
  base: string;
  /** Commit hash or "WORKING". */
  target: string;
  path: string;
  oldPath?: string;
  status?: string;
}

export interface FileTab {
  kind: "file";
  id: string;
  path: string;
  name: string;
  projectId?: string;
  line?: number;
  diff?: DiffTabMeta;
}

export type TabRef = { kind: "session" | "file" | "git"; id: string };

export interface PersistedState {
  version: number;
  projects: Project[];
  sidebar: { collapsed: boolean; width: number };
  sidebarMode?: "projects" | "sessions";
  theme: "dark" | "light";
  activeProjectId: string | null;
  sessionScopePath?: string | null;
  sessionManager?: SessionManagerState;
  sessionTabs: Array<Omit<SessionTab, "attachments" | "kind"> & { claudeSessionId?: string }>;
  fileTabs: Array<Omit<FileTab, "kind">>;
  tabOrder: TabRef[];
  active: TabRef | null;
  lastViewedAt?: Record<string, number>;
}

/* ------------------------- Claude Code: Sessions ------------------------- */

export interface SessionGroup {
  id: string;
  name: string;
  collapsed: boolean;
  sessionIds: string[];
}

export interface SessionManagerState {
  importedFromVscode: boolean;
  importedAt: number | null;
  /**
   * Imported and app-created sessions. Drafts use the tab id until the first CLI init.
   * null means legacy mode (all sessions of the scope are shown), used for state saved before scanning existed.
   */
  managedSessionIds: string[] | null;
  scannedAt?: number | null;
  vscodeUserDirs: string[];
  /** Session ids archived in VS Code (hiddenSessionIds) plus archives made here. */
  archivedIds: string[];
  /** Local renames made in Claude Code Studio (sessionId -> title). */
  titles: Record<string, string>;
  /** Session ids that were open as tabs in VS Code. */
  vscodeOpenIds: string[];
  /** Tab titles recorded by VS Code for open sessions. */
  vscodeTitles: Record<string, string>;
  unreadIds: string[];
  /** Custom groups keyed by workspace scope key. */
  groupsByScope: Record<string, SessionGroup[]>;
  /** Project path for each managed session (sessionId -> project path), used to keep imported sessions visible across scope/project switches. */
  sessionProjects: Record<string, string>;
  sessionProviders: Record<string, Provider>;
}

export interface VscodeWorkspaceImport {
  root: string;
  folders: string[];
  scopeKey: string;
  sessionCount: number;
  openIds: string[];
  openTitles: Record<string, string>;
  unreadIds: string[];
  groups: SessionGroup[];
}

export interface VscodeImportResult {
  found: boolean;
  userDirs: string[];
  workspaces: VscodeWorkspaceImport[];
  archivedIds: string[];
  scannedAt: number;
}

export interface ScannedSession {
  id: string;
  source: "claude" | "codex" | "mixed" | "studio";
  threadId?: string | null;
  nativeCodex?: boolean;
  codexArchived?: boolean;
  title: string;
  mtime: number;
  size: number;
  projectPath: string;
  projectName: string;
  gitBranch?: string | null;
  encodedProject: string;
}

export interface ScanSessionsResult {
  sessions: ScannedSession[];
  vscode: VscodeImportResult;
  scannedAt: number;
  totalFiles: number;
}

/* ----------------------------- runtime ----------------------------- */

export interface TextBlock {
  type: "text";
  text: string;
  done: boolean;
}

export interface ThinkingBlock {
  type: "thinking";
  text: string;
  done: boolean;
}

export interface ImageBlock {
  type: "image";
  mediaType: string;
  data: string; // base64 (without data: prefix); data: URLs are built on render
  name?: string;
}

/**
 * A non-image file the user attached (sent to Claude as a "document" content block).
 * Text files travel as a text document (their content never lives in the transcript view);
 * PDFs travel as a base64 PDF document. History keeps only what is needed to draw the chip.
 */
export interface DocumentBlock {
  type: "document";
  title: string;
  /** "text/plain" for text/code files, "application/pdf" for PDFs. */
  mediaType: string;
  size?: number;
  /** Original file on disk (for opening the preview from the bubble). */
  path?: string;
}

export type ToolStatus = "preparing" | "pending" | "done" | "error" | "denied";

export interface ToolBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: any;
  partial?: boolean;
  status: ToolStatus;
  result?: string;
  resultImages?: string[];
  isError?: boolean;
  expanded?: boolean;
  userToggled?: boolean;
  permissionId?: string;
  startedAt: number;
  durationMs?: number;
  statsCounted?: boolean;
}

export type StepBlock = TextBlock | ThinkingBlock | ImageBlock | DocumentBlock | ToolBlock;

export interface Step {
  provider?: Provider | "snapshot";
  key: string;
  kind: "user" | "assistant" | "notice";
  timestamp: number;
  blocks: StepBlock[];
  streaming?: boolean;
  messageId?: string;
  model?: string;
  thinkingDurationMs?: number;
  error?: boolean;
  synthetic?: boolean;
  fromHistory?: boolean;
  meta?: string;
  /* User steps only: the id the CLI knows this message by (command_lifecycle / replay). */
  uuid?: string;
  /** Sent while Claude was working and not yet picked up by it. */
  held?: boolean;
  /** Sent while Claude was working: shown with an "inserted" badge until the turn ends. */
  inserted?: boolean;
  /** The CLI acknowledged it is queued for the next turn. */
  queuedAck?: boolean;
}

export interface PermissionItem {
  requestId: string;
  toolName: string;
  input: any;
  suggestions: any[];
  reason?: string;
  decisionReasonType?: string;
  blockedPath?: string;
  toolUseId?: string;
  description?: string;
  displayName?: string;
  requestTitle?: string;
  state: "pending" | "submitting" | "resolved" | "cancelled";
  resolution?: "allowed" | "always" | "denied" | "answered" | "plan-accepted";
  createdAt: number;
}

export interface InitInfo {
  sessionId: string;
  model: string;
  permissionMode: string;
  tools: string[];
  slashCommands: string[];
  mcpServers: Array<{ name: string; status: string; source?: string }>;
  version: string;
  cwd: string;
  skills: string[];
  agents: string[];
  capabilities: string[];
}

export interface UsageStats {
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheCreation: number;
  contextWindow: number;
  /** Tokens the latest model response kept in the context window (not a running total). */
  contextUsed: number;
  costUsd: number;
  durationMs: number;
  turns: number;
}

/* ------------------------------- HUD ------------------------------- */
/* State behind the status HUD under the composer. Mirrors claude-hud's transcript parser,
   fed from the live stream instead of the transcript file. */

export type HudToolState = "running" | "done" | "error";

export interface HudTool {
  id: string;
  name: string;
  /** What the tool acts on: a file name, a pattern, a command line… */
  target?: string;
  status: HudToolState;
  start: number;
  end?: number;
}

export interface HudAgent {
  id: string;
  type: string;
  model?: string;
  description?: string;
  status: "running" | "done";
  start: number;
  end?: number;
}

export interface HudTodo {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheCreate: number;
  cacheRead: number;
}

/** Plan rate limits, as Claude Code reports them to its status line. */
export interface HudRateLimits {
  fiveHour: number | null;
  sevenDay: number | null;
  /** Epoch ms, or null when unknown. */
  fiveHourResetAt: number | null;
  sevenDayResetAt: number | null;
  /** Free text from an external usage snapshot, e.g. a relay's remaining balance. */
  balanceLabel?: string | null;
}

export interface HudState {
  codexTotal?: TokenUsage;
  codexBeforeTurn?: TokenUsage;
  codexLimits?: HudRateLimits;
  tools: HudTool[];
  agents: HudAgent[];
  skills: string[];
  mcp: string[];
  /** MCP servers whose latest result was an error. */
  mcpErrors: string[];
  todos: HudTodo[];
  compactions: number;
  /** Epoch ms when the current (or last) task started; 0 before the first task. */
  turnStartedAt: number;
  /** Epoch ms when the last task ended; 0 while a task is running. */
  turnEndedAt: number;
  turnCount: number;
  /** Wall-clock time spent in finished tasks. */
  totalRunMs: number;
  /** Output tokens per second over the latest finished task. */
  speed: number | null;
  rateLimits: HudRateLimits | null;
  /** Token usage of the latest model response. */
  lastUsage: TokenUsage | null;
  /* Bookkeeping: not rendered. */
  /** Per-message usage, maxed field by field: Claude logs one response once per block. */
  usageById: Map<string, TokenUsage>;
  settled: TokenUsage;
  turnIds: Set<string>;
  turnSettled: TokenUsage;
  turnPending: boolean;
  lastIdlessUsage?: string;
  toolIndex: Map<string, number>;
  agentIndex: Map<string, number>;
  /** Processed tool inputs by fingerprint, so a block parsed twice is counted once. */
  inputSeen: Map<string, string>;
  taskIndex: Map<string, number>;
  nextTaskId: number;
  agentIdToToolUse: Map<string, string>;
}

/** Brief repository state for the HUD's branch segment. */
export interface GitBriefStatus {
  root: string;
  branch: string;
  detached: boolean;
  dirty: boolean;
  ahead: number;
  behind: number;
}

export interface LiveState {
  msgId: string;
  model?: string;
  step: Step;
  blocks: Map<number, { type: string; block: TextBlock | ThinkingBlock | ToolBlock | null }>;
  toolBufs: Map<number, { id: string; name: string; json: string; block: ToolBlock }>;
}


export interface SessionRuntime {
  provider?: Provider;
  hasClaude?: boolean;
  historyError?: string;
  /** Retained until the CLI confirms the new turn, including async startup failures. */
  pendingLaunch?: { uuid: string; text: string; attachments: Attachment[]; contextFiles: string[] };
  tabId: string;
  steps: Step[];
  stepByMsgId: Map<string, Step>;
  toolById: Map<string, ToolBlock>;
  diffs: { added: number; removed: number };
  countedTools: Set<string>;
  running: boolean;
  processAlive: boolean;
  sleeping: boolean;
  init?: InitInfo;
  effectiveModel: string;
  live?: LiveState;
  permissions: PermissionItem[];
  error?: string;
  stderrTail: string[];
  stopRequested: boolean;
  usage: UsageStats;
  renderLimit: number;
  historyLoaded: boolean;
  historyLoading: boolean;
  historyTruncated: boolean;
  lastResultAt: number;
  sleepTimer?: number;
  interruptFallback?: number;
  selectingFiles: boolean;
  counter: number;
  statusText?: string;
  titleSource?: string;
  /** Next-prompt prediction from Claude Code (prompt_suggestion message), accepted with Tab. */
  suggestion: string | null;
  /** User steps by the id the CLI knows them by (`command_lifecycle`, replayed user messages). */
  byUuid: Map<string, Step>;
  /** The current process has taken its first message: further messages can be written to it directly. */
  sendReady: boolean;
  /** Messages typed while the first send of a turn is still starting; written once it is ready. */
  pendingInserts: Array<{ uuid: string; content: any[]; step: Step }>;
  /** This CLI reports `command_lifecycle` events (queueing and pickup of user messages). */
  lifecycleSeen: boolean;
  /** Files Claude edited or wrote in this session: path → line changes. */
  changedFiles: Map<string, { path: string; added: number; removed: number; edits: number; lastAt: number }>;
  /** Background commands and subagents, by their task id (or tool id until the CLI names it). */
  backgroundTasks: Map<string, BackgroundTask>;
  /** Subagent progress, keyed by the Agent / Task tool call id that launched it. */
  subagents: Map<string, SubagentState>;
  /** Pending `rewind_files` control requests: request id → resolver. */
  rewindWaiters: Map<string, (result: { ok: true; data: RewindFilesResult } | { ok: false; error: string }) => void>;
  /**
   * The permission mode the CLI last reported as in effect (init / system status). It can differ
   * from the tab's mode when the CLI refuses or adjusts a switch, so it is the source of truth.
   */
  cliMode?: PermissionMode | null;
  /** A `set_permission_mode` control request waiting for its control_response. */
  modeReq?: { id: string; mode: PermissionMode; prev: PermissionMode } | null;
  /** Counts mode picks, so an older rejected request cannot revert a newer choice. */
  modeSeq?: number;
  /**
   * A result that ended the current turn while inserted messages were still waiting to be taken
   * up by the CLI (the CLI may start their turn just after that result). Kept until they are
   * started, or until the grace timer shows the CLI never took them.
   */
  deferredResult?: { msg: any; success: boolean } | null;
  resultHoldTimer?: number;
  /** The user asked for /compact; the next compact_boundary is theirs, not an automatic one. */
  compactRequested: boolean;
  /** Live activity for the status HUD (tools, agents, todos, run time, tokens). */
  hud: HudState;
  /** Absolute paths Claude read or edited in this session, newest last: bases for relative links. */
  recentFiles: string[];
  /** True once the context window is known (reported by a result or saved with the tab), not assumed. */
  contextWindowReported?: boolean;
}

export interface CliInfo {
  found: boolean;
  probeFailed?: boolean;
  path: string;
  version: string;
  error: string | null;
}

export interface HistorySession {
  id: string;
  title: string;
  mtime: number;
  size: number;
  messages: number;
  gitBranch?: string | null;
  cwd?: string | null;
}

export interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
  isSymlink?: boolean;
}

export interface FilePreviewData {
  path: string;
  name: string;
  dir: string;
  ext: string;
  size: number;
  modified: number;
  kind: "markdown" | "code" | "text" | "html" | "image" | "pdf" | "audio" | "video" | "binary";
  mime: string;
  text?: string;
  lossy?: boolean;
  data?: string;
  truncated: boolean;
  lines?: number;
}


/* ------------------------------- Git Graph ------------------------------- */

export interface GitCommit {
  hash: string;
  parents: string[];
  author: string;
  email: string;
  authorTime: number;
  commitTime: number;
  subject: string;
}

export interface GitRef {
  name: string;
  fullName: string;
  target: string;
  current?: boolean;
  upstream?: string;
  track?: string;
  subject?: string;
  annotated?: boolean;
  taggerName?: string;
  taggerEmail?: string;
  taggerDate?: number;
  message?: string;
}

export interface GitStash {
  hash: string;
  ref: string;
  index: number;
  message: string;
}

export interface GitRemote {
  name: string;
  fetchUrl: string;
  pushUrl: string;
}

export interface GitGraphData {
  root: string;
  name: string;
  head: { branch: string | null; detached: boolean; hash: string | null };
  localBranches: GitRef[];
  remoteBranches: GitRef[];
  tags: GitRef[];
  stashes: GitStash[];
  remotes: GitRemote[];
  dirty: boolean;
  workingCount: number;
  ahead?: number;
  behind?: number;
  commits: GitCommit[];
  hasMore: boolean;
  skip: number;
}

export interface GitFileChange {
  status: string;
  rawStatus?: string;
  path: string;
  oldPath?: string;
  additions?: number;
  deletions?: number;
}

export interface GitRepoConfig {
  userName: string;
  userEmail: string;
  localUserName: string;
  localUserEmail: string;
}

export interface GitCommitDetails {
  commit: {
    hash: string;
    parents: string[];
    author: string;
    email: string;
    authorTime: number;
    committer: string;
    committerEmail: string;
    commitTime: number;
    subject: string;
    body: string;
  };
  files: GitFileChange[];
}

export interface GitRepoEntry {
  projectPath: string;
  root: string;
  name: string;
}

export interface GitFileDiff {
  patch: string;
  binary: boolean;
  path: string;
  oldPath?: string | null;
}
