use crate::codex::{Codex, Transport};
use crate::history::History;
use std::collections::HashMap;
use std::env;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, RwLock};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Clone, Debug)]
pub(crate) enum CliLaunch {
    Direct(PathBuf),
    Cmd(PathBuf),
}

impl CliLaunch {
    pub(crate) fn command(&self) -> Command {
        match self {
            CliLaunch::Direct(p) => {
                let mut c = Command::new(p);
                hide_console(&mut c);
                c
            }
            CliLaunch::Cmd(p) => {
                #[cfg(windows)]
                {
                    let mut c = Command::new("cmd.exe");
                    c.arg("/D").arg("/C").arg(p);
                    hide_console(&mut c);
                    c
                }
                #[cfg(not(windows))]
                {
                    Command::new(p)
                }
            }
        }
    }
    pub(crate) fn path_string(&self) -> String {
        match self {
            CliLaunch::Direct(p) => p.to_string_lossy().to_string(),
            CliLaunch::Cmd(p) => p.to_string_lossy().to_string(),
        }
    }
}

pub(crate) fn hide_console(cmd: &mut Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    #[default]
    Claude,
    Codex,
}

fn normalize_candidate(p: &Path, provider: Provider) -> Option<CliLaunch> {
    if !p.exists() {
        return None;
    }
    let s = p.to_string_lossy().to_lowercase();
    if s.ends_with(".exe") {
        if p.is_file() {
            return Some(CliLaunch::Direct(p.to_path_buf()));
        }
        return None;
    }
    if s.ends_with(".cmd") || s.ends_with(".bat") {
        if provider == Provider::Codex {
            // npm installs the native binary under its platform-specific dependency.
            #[cfg(windows)]
            if let Some(dir) = p.parent() {
                let (pkg, arch) = if cfg!(target_arch = "aarch64") {
                    ("arm64", "aarch64")
                } else {
                    ("x64", "x86_64")
                };
                let root = dir.join(format!("node_modules/@openai/codex/node_modules/@openai/codex-win32-{pkg}/vendor/{arch}-pc-windows-msvc"));
                for rel in ["bin/codex.exe", "codex/codex.exe"] {
                    let exe = root.join(rel);
                    if exe.is_file() {
                        return Some(CliLaunch::Direct(exe));
                    }
                }
            }
            return Some(CliLaunch::Cmd(p.to_path_buf()));
        }
        // Prefer the native executable shipped beside the npm launcher.
        if let Some(dir) = p.parent() {
            let candidates = [
                dir.join("node_modules")
                    .join("@anthropic-ai")
                    .join("claude-code")
                    .join("bin")
                    .join("claude.exe"),
                dir.join("..")
                    .join("node_modules")
                    .join("@anthropic-ai")
                    .join("claude-code")
                    .join("bin")
                    .join("claude.exe"),
            ];
            for exe in candidates {
                if exe.is_file() {
                    return Some(CliLaunch::Direct(exe));
                }
            }
        }
        return Some(CliLaunch::Cmd(p.to_path_buf()));
    }
    #[cfg(windows)]
    {
        let exe = p.with_extension("exe");
        if exe.is_file() {
            return Some(CliLaunch::Direct(exe));
        }
    }
    if p.is_file() {
        return Some(CliLaunch::Direct(p.to_path_buf()));
    }
    // A directory can be passed via CCS_CLAUDE_PATH: look inside it.
    if p.is_dir() {
        for name in if provider == Provider::Codex {
            ["codex.exe", "codex.cmd", "codex"]
        } else {
            ["claude.exe", "claude.cmd", "claude"]
        } {
            let inner = p.join(name);
            if inner.is_file() {
                return normalize_candidate(&inner, provider);
            }
        }
    }
    None
}

pub(crate) fn resolve_cli(provider: Provider) -> Result<CliLaunch, String> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    let codex = provider == Provider::Codex;
    for var in if codex {
        ["CCS_CODEX_PATH", "CODEX_CLI_PATH"]
    } else {
        ["CCS_CLAUDE_PATH", "CLAUDE_CODE_PATH"]
    } {
        if let Ok(v) = env::var(var) {
            let v = v.trim();
            if !v.is_empty() {
                candidates.push(PathBuf::from(v));
            }
        }
    }
    if let Some(paths) = env::var_os("PATH") {
        for dir in env::split_paths(&paths) {
            #[cfg(windows)]
            for name in if codex {
                ["codex.exe", "codex.cmd", "codex.bat", "codex"]
            } else {
                ["claude.exe", "claude.cmd", "claude.bat", "claude"]
            } {
                let p = dir.join(name);
                if p.is_file() {
                    candidates.push(p);
                }
            }
            #[cfg(not(windows))]
            {
                let p = dir.join(if codex { "codex" } else { "claude" });
                if p.is_file() {
                    candidates.push(p);
                }
            }
        }
    }
    if codex {
        if let Some(home) = env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }) {
            let home = PathBuf::from(home);
            for rel in [
                ".local/bin/codex",
                ".npm-global/bin/codex",
                "AppData/Roaming/npm/codex.cmd",
            ] {
                candidates.push(home.join(rel));
            }
        }
        return candidates.iter().find_map(|p| normalize_candidate(p, provider))
            .ok_or_else(|| "未找到 Codex CLI。请运行 npm install -g @openai/codex 和 codex login，或设置 CCS_CODEX_PATH。".into());
    }
    #[cfg(windows)]
    {
        if let Some(appdata) = env::var_os("APPDATA") {
            candidates.push(
                PathBuf::from(&appdata)
                    .join("npm")
                    .join("node_modules")
                    .join("@anthropic-ai")
                    .join("claude-code")
                    .join("bin")
                    .join("claude.exe"),
            );
        }
        if let Some(home) = env::var_os("USERPROFILE") {
            let home = PathBuf::from(home);
            candidates.push(home.join(".local").join("bin").join("claude.exe"));
            candidates.push(home.join(".claude").join("local").join("claude.exe"));
            candidates.push(
                home.join("AppData")
                    .join("Roaming")
                    .join("npm")
                    .join("node_modules")
                    .join("@anthropic-ai")
                    .join("claude-code")
                    .join("bin")
                    .join("claude.exe"),
            );
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(home) = env::var_os("HOME") {
            let home = PathBuf::from(home);
            candidates.push(home.join(".local").join("bin").join("claude"));
            candidates.push(home.join(".claude").join("local").join("claude"));
            candidates.push(home.join(".npm-global").join("bin").join("claude"));
        }
    }
    for c in candidates {
        if let Some(launch) = normalize_candidate(&c, provider) {
            return Ok(launch);
        }
    }
    Err("未找到 Claude Code CLI。请先安装并登录：npm install -g @anthropic-ai/claude-code && claude auth login，或设置环境变量 CCS_CLAUDE_PATH 指向 claude 可执行文件。".to_string())
}

/* ------------------------------------------------------------------ */
/* Session process manager                                             */
/* ------------------------------------------------------------------ */

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionConfig {
    pub tab_id: String,
    #[serde(default)]
    pub provider: Provider,
    pub project: Option<String>,
    pub title: Option<String>,
    pub conversation_id: Option<String>,
    pub handoff: Option<String>,
    pub cwd: String,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub resume_session_id: Option<String>,
    /// Resume the session as a fork: the CLI copies its history into a brand-new session id.
    #[serde(default)]
    pub fork: bool,
}

struct SessionHandle {
    codex: Option<Mutex<Codex>>,
    gen: u64,
    stdin: Mutex<Option<ChildStdin>>,
    child: Mutex<Option<Child>>,
}

impl Transport for SessionHandle {
    fn write_json(&self, value: &Value) -> Result<(), String> {
        let mut line = serde_json::to_string(value).map_err(|e| e.to_string())?;
        line.push('\n');
        let mut guard = self
            .stdin
            .lock()
            .map_err(|_| "stdin lock poisoned".to_string())?;
        let stdin = guard.as_mut().ok_or_else(|| "CLI 进程已结束".to_string())?;
        stdin
            .write_all(line.as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|e| format!("写入 CLI 进程失败：{e}"))
    }
}

pub struct ManagerInner {
    sessions: Mutex<HashMap<String, Arc<SessionHandle>>>,
    configs: Mutex<HashMap<String, SessionConfig>>,
    next_gen: AtomicU64,
    cli_access: [RwLock<()>; 2],
}

pub struct SessionManager(pub Arc<ManagerInner>);

impl ManagerInner {
    // Block new launches of this CLI while files are being replaced. Never kill
    // active sessions here: the UI explicitly sleeps only verified idle tabs.
    pub(crate) fn for_update<T>(
        &self,
        provider: Provider,
        install: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let _guard = self.cli_access[provider as usize]
            .try_write()
            .map_err(|_| "该助手正在使用或更新中")?;
        if self
            .sessions
            .lock()
            .map_err(|e| e.to_string())?
            .values()
            .any(|h| h.codex.is_some() == (provider == Provider::Codex))
        {
            return Err("该助手仍有进程在运行，请等待任务结束后重试".into());
        }
        install()
    }

    fn is_current(&self, tab_id: &str, gen: u64) -> bool {
        self.sessions
            .lock()
            .is_ok_and(|sessions| sessions.get(tab_id).is_some_and(|h| h.gen == gen))
    }
}

impl SessionManager {
    pub fn new() -> Self {
        SessionManager(Arc::new(ManagerInner {
            sessions: Mutex::new(HashMap::new()),
            configs: Mutex::new(HashMap::new()),
            next_gen: AtomicU64::new(1),
            cli_access: Default::default(),
        }))
    }

    pub fn kill_all(&self) {
        let handles: Vec<Arc<SessionHandle>> = {
            let mut map = self.0.sessions.lock().unwrap();
            map.drain().map(|(_, v)| v).collect()
        };
        for h in handles {
            kill_handle(&h);
        }
    }
}

fn kill_handle(handle: &SessionHandle) {
    // Close stdin first so the CLI can flush its transcript.
    if let Ok(mut guard) = handle.stdin.lock() {
        let _ = guard.take();
    }
    if let Ok(mut guard) = handle.child.lock() {
        if let Some(child) = guard.as_mut() {
            kill_tree(child);
        }
    }
}

pub(crate) fn kill_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        let pid = child.id().to_string();
        let mut cmd = Command::new("taskkill");
        cmd.args(["/PID", &pid, "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        hide_console(&mut cmd);
        let _ = cmd.status();
    }
    let _ = child.kill();
}

fn build_args(cfg: &SessionConfig) -> Vec<String> {
    if cfg.provider == Provider::Codex {
        return vec!["app-server".into()];
    }
    let mut args: Vec<String> = vec![
        "-p".into(),
        "--input-format".into(),
        "stream-json".into(),
        "--output-format".into(),
        "stream-json".into(),
        "--verbose".into(),
        "--include-partial-messages".into(),
        // Echo each user message back (isReplay, with its uuid) once the CLI has taken it:
        // that is how the app learns a message typed mid-turn was absorbed into the running task.
        "--replay-user-messages".into(),
        "--permission-prompt-tool=stdio".into(),
        "--allow-dangerously-skip-permissions".into(),
        "--prompt-suggestions".into(),
        "true".into(),
    ];
    let mode = if cfg.mode.trim().is_empty() {
        "auto"
    } else {
        cfg.mode.trim()
    };
    args.push("--permission-mode".into());
    args.push(mode.to_string());
    if let Some(model) = &cfg.model {
        let model = model.trim();
        if !model.is_empty() && model != "default" {
            args.push("--model".into());
            args.push(model.to_string());
        }
    }
    if let Some(effort) = &cfg.effort {
        let effort = effort.trim();
        if !effort.is_empty() {
            args.push("--effort".into());
            args.push(effort.to_string());
        }
    }
    let resume = cfg
        .resume_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(resume) = resume {
        args.push("--resume".into());
        args.push(resume.to_string());
        // A forked tab continues the conversation in a copy; the original session stays untouched.
        if cfg.fork {
            args.push("--fork-session".into());
        }
    } else if let Some(id) = &cfg.conversation_id {
        args.extend(["--session-id".into(), id.clone()]);
    }
    args
}

fn emit_event(app: &AppHandle, payload: Value) {
    let _ = app.emit("cc://session", payload);
}

fn flush_batch(app: &AppHandle, tab_id: &str, batch: &mut Vec<Value>) {
    if batch.is_empty() {
        return;
    }
    let items = std::mem::take(batch);
    emit_event(
        app,
        json!({ "tabId": tab_id, "kind": "batch", "items": items }),
    );
}

fn spawn_process(
    app: &AppHandle,
    inner: &Arc<ManagerInner>,
    cfg: &SessionConfig,
) -> Result<Arc<SessionHandle>, String> {
    let launch = resolve_cli(cfg.provider)?;
    let codex = if cfg.provider == Provider::Codex {
        Some(Mutex::new(Codex::new(History::open(app)?, cfg)?))
    } else {
        None
    };
    let cwd = Path::new(&cfg.cwd);
    if !cwd.is_dir() {
        return Err(format!("项目目录不存在：{}", cfg.cwd));
    }
    let args = build_args(cfg);
    let mut cmd = launch.command();
    // The SDK enables file checkpoints with this variable; they are what `rewind_files` restores.
    if codex.is_none() {
        cmd.env("CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING", "true");
    }
    cmd.args(&args)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("启动 CLI 进程失败：{e}"))?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "无法获取 stdin".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "无法获取 stdout".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "无法获取 stderr".to_string())?;

    let gen = inner.next_gen.fetch_add(1, Ordering::SeqCst);
    let handle = Arc::new(SessionHandle {
        gen,
        codex,
        stdin: Mutex::new(Some(stdin)),
        child: Mutex::new(Some(child)),
    });

    {
        let mut map = inner
            .sessions
            .lock()
            .map_err(|_| "sessions lock poisoned".to_string())?;
        if let Some(old) = map.insert(cfg.tab_id.clone(), handle.clone()) {
            kill_handle(&old);
        }
    }

    let (tx, rx) = mpsc::channel::<Value>();
    let tab_id = cfg.tab_id.clone();

    // stdout reader
    {
        let tx = tx.clone();
        let handle = handle.clone();
        thread::Builder::new()
            .name(format!("ccs-out-{tab_id}"))
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut buf: Vec<u8> = Vec::with_capacity(8192);
                loop {
                    buf.clear();
                    match reader.read_until(b'\n', &mut buf) {
                        Ok(0) => break,
                        Ok(_) => {
                            let slice = buf.strip_suffix(b"\n").unwrap_or(&buf);
                            if slice.is_empty() {
                                continue;
                            }
                            if let Ok(v) = serde_json::from_slice::<Value>(slice) {
                                if let Some(bridge) = &handle.codex {
                                    let result = bridge.lock().unwrap().receive(handle.as_ref(), v, &tx);
                                    if let Err(error) = result {
                                        let _ = tx.send(json!({"type":"result","subtype":"error","is_error":true,"result":error}));
                                        kill_handle(&handle);
                                        break;
                                    }
                                } else if tx.send(v).is_err() {
                                    break;
                                }
                            }
                        }
                        Err(_) => break,
                    }
                }
            })
            .map_err(|e| e.to_string())?;
    }

    // stderr reader
    let stderr_tail: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let stderr_thread = {
        let app = app.clone();
        let tab_id = tab_id.clone();
        let tail = stderr_tail.clone();
        let inner = inner.clone();
        thread::Builder::new()
            .name(format!("ccs-err-{tab_id}"))
            .spawn(move || {
                let reader = BufReader::new(stderr);
                for line in reader.lines().map_while(Result::ok) {
                    let line = line.trim().to_string();
                    if line.is_empty() {
                        continue;
                    }
                    if let Ok(mut t) = tail.lock() {
                        t.push(line.clone());
                        if t.len() > 20 {
                            let drop = t.len() - 20;
                            t.drain(0..drop);
                        }
                    }
                    if !inner.is_current(&tab_id, gen) {
                        continue;
                    }
                    emit_event(
                        &app,
                        json!({ "tabId": tab_id, "kind": "stderr", "line": line }),
                    );
                }
            })
            .ok()
    };

    // pump: batch partial stream events, forward everything else
    {
        let app = app.clone();
        let inner = inner.clone();
        let handle = handle.clone();
        let tab_id = tab_id.clone();
        let stderr_tail = stderr_tail.clone();
        thread::Builder::new()
            .name(format!("ccs-pump-{tab_id}"))
            .spawn(move || {
                let mut batch: Vec<Value> = Vec::new();
                let mut last_flush = Instant::now();
                let flush_now = |batch: &mut Vec<Value>, last_flush: &mut Instant| {
                    if inner.is_current(&tab_id, gen) { flush_batch(&app, &tab_id, batch); } else { batch.clear(); }
                    *last_flush = Instant::now();
                };
                loop {
                    let timeout = if batch.is_empty() {
                        Duration::from_millis(250)
                    } else {
                        Duration::from_millis(40)
                    };
                    match rx.recv_timeout(timeout) {
                        Ok(v) => {
                            if !inner.is_current(&tab_id, gen) {
                                batch.clear();
                                continue;
                            }
                            let ty = v.get("type").and_then(Value::as_str).unwrap_or("");
                            if ty == "stream_event" {
                                // Coalesce tiny deltas to cut IPC wakeups dramatically.
                                batch.push(v);
                                if batch.len() >= 80
                                    || last_flush.elapsed() >= Duration::from_millis(48)
                                {
                                    flush_now(&mut batch, &mut last_flush);
                                }
                                continue;
                            }
                            flush_now(&mut batch, &mut last_flush);

                            if handle.codex.is_none() && ty == "system"
                                && v.get("subtype").and_then(Value::as_str) == Some("init")
                            {
                                if let Some(sid) = v.get("session_id").and_then(Value::as_str) {
                                    if let Ok(mut configs) = inner.configs.lock() {
                                        if let Some(c) = configs.get_mut(&tab_id) {
                                            c.resume_session_id = Some(sid.to_string());
                                        }
                                    }
                                }
                            }

                            if ty == "control_request" {
                                let subtype = v
                                    .pointer("/request/subtype")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                let req_id = v
                                    .get("request_id")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                if subtype == "can_use_tool" {
                                    emit_event(
                                        &app,
                                        json!({ "tabId": tab_id, "kind": "message", "payload": v }),
                                    );
                                    continue;
                                }
                                if subtype == "control_cancel_request" {
                                    emit_event(
                                        &app,
                                        json!({ "tabId": tab_id, "kind": "message", "payload": v }),
                                    );
                                    continue;
                                }
                                // Answer control requests we do not implement so the CLI never stalls.
                                let reply = if subtype == "elicitation" {
                                    json!({
                                        "type": "control_response",
                                        "response": {
                                            "subtype": "success",
                                            "request_id": req_id,
                                            "response": { "action": "decline" }
                                        }
                                    })
                                } else {
                                    json!({
                                        "type": "control_response",
                                        "response": {
                                            "subtype": "error",
                                            "request_id": req_id,
                                            "error": format!("Unsupported control request by Claude Code Studio: {subtype}"),
                                            "error_code": "unsupported_request"
                                        }
                                    })
                                };
                                let _ = handle.write_json(&reply);
                                continue;
                            }

                            emit_event(
                                &app,
                                json!({ "tabId": tab_id, "kind": "message", "payload": v }),
                            );
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            if !batch.is_empty()
                                && last_flush.elapsed() >= Duration::from_millis(40)
                            {
                                flush_now(&mut batch, &mut last_flush);
                            }
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => {
                            flush_now(&mut batch, &mut last_flush);
                            break;
                        }
                    }
                }

                // Wait for the child to exit so we can report the exit status.
                let mut code: Option<i32> = None;
                let signal: Option<String> = None;
                {
                    if let Ok(mut guard) = handle.child.lock() {
                        if let Some(mut child) = guard.take() {
                            match child.wait() {
                                Ok(status) => {
                                    code = status.code();
                                    #[cfg(unix)]
                                    {
                                        use std::os::unix::process::ExitStatusExt;
                                        signal = status.signal().map(|s| s.to_string());
                                    }
                                }
                                Err(_) => {}
                            }
                        }
                    }
                }
                if let Ok(mut guard) = handle.stdin.lock() {
                    let _ = guard.take();
                }
                if let Some(t) = stderr_thread {
                    let _ = t.join();
                }
                {
                    if let Ok(mut map) = inner.sessions.lock() {
                        let same = map
                            .get(&tab_id)
                            .map(|h| h.gen == gen)
                            .unwrap_or(false);
                        if !same { return; }
                        map.remove(&tab_id);
                    }
                }
                let tail = stderr_tail
                    .lock()
                    .map(|t| t.clone())
                    .unwrap_or_default();
                emit_event(
                    &app,
                    json!({
                        "tabId": tab_id,
                        "kind": "exit",
                        "code": code,
                        "signal": signal,
                        "stderrTail": tail
                    }),
                );
            })
            .map_err(|e| e.to_string())?;
    }

    Ok(handle)
}

/* ------------------------------------------------------------------ */
/* Tauri commands                                                      */
/* ------------------------------------------------------------------ */

#[tauri::command]
pub fn session_prepare(
    state: tauri::State<'_, SessionManager>,
    config: SessionConfig,
) -> Result<(), String> {
    if let Some(id) = &config.conversation_id {
        if !valid_message_uuid(id) {
            return Err("无效的会话 ID".into());
        }
    }
    let old = {
        let mut sessions = state.0.sessions.lock().map_err(|e| e.to_string())?;
        if sessions
            .get(&config.tab_id)
            .is_some_and(|h| h.codex.is_some() != (config.provider == Provider::Codex))
        {
            sessions.remove(&config.tab_id)
        } else {
            None
        }
    };
    if let Some(h) = old {
        kill_handle(&h);
    }
    let mut configs = state
        .0
        .configs
        .lock()
        .map_err(|_| "configs lock poisoned".to_string())?;
    configs.insert(config.tab_id.clone(), config);
    Ok(())
}

/// Shape check for a client-chosen message id; it only ever travels back to the same CLI.
fn valid_message_uuid(s: &str) -> bool {
    let n = s.len();
    (1..=64).contains(&n)
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

#[tauri::command]
pub fn session_send(
    app: AppHandle,
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
    content: Vec<Value>,
    uuid: Option<String>,
) -> Result<(), String> {
    let inner = state.0.clone();
    let mut cfg = {
        let mut configs = inner.configs.lock().map_err(|e| e.to_string())?;
        let config = configs.get_mut(&tab_id).ok_or("会话尚未准备好，请重试")?;
        let cfg = config.clone();
        // Only the first send after prepare may carry context from another CLI.
        config.handoff = None;
        cfg
    };
    let _guard = inner.cli_access[cfg.provider as usize]
        .try_read()
        .map_err(|_| "该助手正在更新，请稍后重试")?;
    let existing = inner
        .sessions
        .lock()
        .map_err(|e| e.to_string())?
        .get(&tab_id)
        .cloned();
    let handle = match existing {
        Some(h) => h,
        None => spawn_process(&app, &inner, &cfg)?,
    };
    if let Some(bridge) = &handle.codex {
        return bridge.lock().unwrap().send(handle.as_ref(), content, uuid);
    }
    let mut content = content;
    if let Some(history) = cfg.handoff.take() {
        content.insert(0, json!({"type":"text","text":history}));
    }
    let mut line = json!({
        "type": "user",
        "message": { "role": "user", "content": content },
        "parent_tool_use_id": null,
        "session_id": ""
    });
    // The CLI reports a message's pickup under this id (command_lifecycle command_uuid,
    // replayed user message uuid), so the app can tell "queued" from "taken by Claude".
    if let Some(id) = uuid
        .as_deref()
        .map(str::trim)
        .filter(|s| valid_message_uuid(s))
    {
        line["uuid"] = json!(id);
    }
    handle.write_json(&line)
}

#[tauri::command]
pub fn session_stop(state: tauri::State<'_, SessionManager>, tab_id: String) -> Result<(), String> {
    let handle = state
        .0
        .sessions
        .lock()
        .map_err(|_| "sessions lock poisoned".to_string())?
        .remove(&tab_id);
    if let Some(h) = handle {
        kill_handle(&h);
    }
    Ok(())
}

#[tauri::command]
pub fn session_interrupt(
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
) -> Result<(), String> {
    let handle = state
        .0
        .sessions
        .lock()
        .map_err(|_| "sessions lock poisoned".to_string())?
        .get(&tab_id)
        .cloned()
        .ok_or_else(|| "会话未在运行".to_string())?;
    if let Some(bridge) = &handle.codex {
        return bridge.lock().unwrap().interrupt(handle.as_ref());
    }
    let req_id = format!("int-{}", state.0.next_gen.fetch_add(1, Ordering::SeqCst));
    handle.write_json(&json!({
        "type": "control_request",
        "request_id": req_id,
        "request": { "subtype": "interrupt" }
    }))
}

#[tauri::command]
pub fn session_set_mode(
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
    mode: String,
    request_id: Option<String>,
) -> Result<String, String> {
    {
        let mut configs = state
            .0
            .configs
            .lock()
            .map_err(|_| "configs lock poisoned".to_string())?;
        if let Some(c) = configs.get_mut(&tab_id) {
            c.mode = mode.clone();
        }
    }
    let handle = state
        .0
        .sessions
        .lock()
        .map_err(|_| "sessions lock poisoned".to_string())?
        .get(&tab_id)
        .cloned();
    if let Some(h) = handle {
        if h.codex.is_some() {
            return Ok(String::new());
        }
        // The frontend picks the request id so it can register the pending request before the
        // write (the CLI may answer before the command's own reply reaches the webview).
        let req_id = request_id
            .as_deref()
            .map(str::trim)
            .filter(|s| {
                !s.is_empty()
                    && s.len() <= 64
                    && s.chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            })
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("mode-{}", state.0.next_gen.fetch_add(1, Ordering::SeqCst)));
        h.write_json(&json!({
            "type": "control_request",
            "request_id": req_id,
            "request": { "subtype": "set_permission_mode", "mode": mode }
        }))?;
        // Returned so the frontend can match the CLI's control_response (it may answer with a
        // different mode, or refuse the switch).
        return Ok(req_id);
    }
    Ok(String::new())
}

#[tauri::command]
pub fn session_set_model(
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
    model: Option<String>,
) -> Result<(), String> {
    {
        let mut configs = state
            .0
            .configs
            .lock()
            .map_err(|_| "configs lock poisoned".to_string())?;
        if let Some(c) = configs.get_mut(&tab_id) {
            c.model = model.clone();
        }
    }
    let handle = state
        .0
        .sessions
        .lock()
        .map_err(|_| "sessions lock poisoned".to_string())?
        .get(&tab_id)
        .cloned();
    if let Some(h) = handle {
        if h.codex.is_some() {
            return Ok(());
        }
        let req_id = format!("model-{}", state.0.next_gen.fetch_add(1, Ordering::SeqCst));
        h.write_json(&json!({
            "type": "control_request",
            "request_id": req_id,
            "request": { "subtype": "set_model", "model": model.unwrap_or_else(|| "default".into()) }
        }))?;
    }
    Ok(())
}

#[tauri::command]
pub fn session_respond_permission(
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
    request_id: String,
    response: Value,
) -> Result<(), String> {
    let handle = state
        .0
        .sessions
        .lock()
        .map_err(|_| "sessions lock poisoned".to_string())?
        .get(&tab_id)
        .cloned()
        .ok_or_else(|| "CLI 进程已结束，无法提交授权结果".to_string())?;
    if let Some(bridge) = &handle.codex {
        return bridge.lock().unwrap().approve(
            handle.as_ref(),
            &request_id,
            response["behavior"] == "allow",
        );
    }
    handle.write_json(&json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": response
        }
    }))
}

/// Ask the CLI to restore (or, with `dry_run`, only report) the files Claude changed since the
/// user message `user_message_id`. The answer arrives as a `control_response` with `request_id`.
#[tauri::command]
pub fn session_rewind_files(
    state: tauri::State<'_, SessionManager>,
    tab_id: String,
    request_id: String,
    user_message_id: String,
    dry_run: bool,
) -> Result<(), String> {
    let rid = request_id.trim();
    let uid = user_message_id.trim();
    if rid.is_empty()
        || rid.len() > 64
        || !rid
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("无效的请求 ID".to_string());
    }
    if uid.is_empty() || uid.len() > 80 {
        return Err("这条消息没有代码检查点".to_string());
    }
    let handle = state
        .0
        .sessions
        .lock()
        .map_err(|_| "sessions lock poisoned".to_string())?
        .get(&tab_id)
        .cloned()
        .ok_or_else(|| "CLI 进程未在运行，无法回退文件（请先发送一条消息）".to_string())?;
    if handle.codex.is_some() {
        return Err("Codex 不支持 Claude 文件检查点".into());
    }
    handle.write_json(&json!({
        "type": "control_request",
        "request_id": rid,
        "request": { "subtype": "rewind_files", "user_message_id": uid, "dry_run": dry_run }
    }))
}
