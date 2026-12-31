use std::collections::{HashMap, HashSet, VecDeque};
use std::env;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager};

const IGNORED_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    "target",
    ".next",
    ".nuxt",
    ".output",
    ".venv",
    "venv",
    "__pycache__",
    ".turbo",
    ".cache",
    ".parcel-cache",
    ".svelte-kit",
    ".angular",
    "bower_components",
    ".pytest_cache",
    ".mypy_cache",
    ".gradle",
    ".terraform",
    "coverage",
];

fn is_ignored_dir(name: &str) -> bool {
    IGNORED_DIRS.iter().any(|d| d.eq_ignore_ascii_case(name))
}

pub(crate) fn now_ms(t: SystemTime) -> i64 {
    t.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn ext_lower(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default()
}

fn stem_name(path: &Path) -> String {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| "file".to_string())
}

fn cap_str(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n… [内容过长，已截断]", &s[..end])
}

fn cap_json_strings(v: &mut Value, max_bytes: usize) {
    match v {
        Value::String(s) => {
            if s.len() > max_bytes {
                *s = cap_str(s, max_bytes);
            }
        }
        Value::Array(items) => {
            for item in items {
                cap_json_strings(item, max_bytes);
            }
        }
        Value::Object(map) => {
            for (_, val) in map.iter_mut() {
                cap_json_strings(val, max_bytes);
            }
        }
        _ => {}
    }
}

/* ------------------------------------------------------------------ */
/* App state                                                           */
/* ------------------------------------------------------------------ */

fn state_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("无法定位配置目录：{e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建配置目录：{e}"))?;
    Ok(dir.join("state.json"))
}

#[tauri::command]
pub fn load_app_state(app: AppHandle) -> Value {
    match state_path(&app).and_then(|p| {
        if !p.exists() {
            return Ok(Value::Null);
        }
        let bytes = fs::read(&p).map_err(|e| e.to_string())?;
        serde_json::from_slice::<Value>(&bytes).map_err(|e| e.to_string())
    }) {
        Ok(v) => v,
        Err(_) => Value::Null,
    }
}

#[tauri::command]
pub fn save_app_state(app: AppHandle, state: Value) -> Result<(), String> {
    let path = state_path(&app)?;
    let bytes = serde_json::to_vec(&state).map_err(|e| e.to_string())?;
    if bytes.len() > 8 * 1024 * 1024 {
        return Err("状态文件过大，已跳过保存".to_string());
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, &bytes).map_err(|e| format!("保存状态失败：{e}"))?;
    if fs::rename(&tmp, &path).is_err() {
        let _ = fs::remove_file(&path);
        fs::rename(&tmp, &path).map_err(|e| format!("保存状态失败：{e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub fn default_project_dir() -> Option<String> {
    let cwd = env::current_dir().ok()?;
    let mut candidates = vec![cwd.clone()];
    if let Some(parent) = cwd.parent() {
        candidates.push(parent.to_path_buf());
    }
    for c in candidates {
        if c.join("package.json").is_file() || c.join(".git").exists() || c.join("CLAUDE.md").is_file() {
            return Some(c.to_string_lossy().to_string());
        }
    }
    None
}

/* ------------------------------------------------------------------ */
/* Directory listing                                                   */
/* ------------------------------------------------------------------ */

#[tauri::command]
pub fn list_dir(path: String) -> Result<Value, String> {
    let root = Path::new(&path);
    let meta = fs::metadata(root).map_err(|e| format!("无法读取目录：{e}"))?;
    if !meta.is_dir() {
        return Err("目标不是文件夹".to_string());
    }
    let mut entries: Vec<(bool, String, String, bool)> = Vec::new();
    let mut truncated = false;
    let rd = fs::read_dir(root).map_err(|e| format!("无法读取目录：{e}"))?;
    for item in rd.flatten() {
        if entries.len() >= 3000 {
            truncated = true;
            break;
        }
        let name = item.file_name().to_string_lossy().to_string();
        if name == "Thumbs.db" || name == "desktop.ini" || name == "$RECYCLE.BIN" {
            continue;
        }
        let ft = match item.file_type() {
            Ok(t) => t,
            Err(_) => continue,
        };
        let is_symlink = ft.is_symlink();
        let is_dir = if is_symlink {
            fs::metadata(item.path()).map(|m| m.is_dir()).unwrap_or(false)
        } else {
            ft.is_dir()
        };
        if is_dir && is_ignored_dir(&name) {
            continue;
        }
        entries.push((
            is_dir,
            name.to_lowercase(),
            name,
            is_symlink,
        ));
    }
    // Directories first, then case-insensitive name order.
    entries.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.cmp(&b.1))
    });
    let list: Vec<Value> = entries
        .into_iter()
        .map(|(is_dir, _, name, is_symlink)| {
            let full = root.join(&name);
            json!({
                "name": name,
                "path": full.to_string_lossy(),
                "isDir": is_dir,
                "isSymlink": is_symlink
            })
        })
        .collect();
    Ok(json!({
        "path": path,
        "entries": list,
        "truncated": truncated
    }))
}

/* ------------------------------------------------------------------ */
/* Fast file search for @-mentions                                     */
/* ------------------------------------------------------------------ */

static FILE_INDEX: OnceLock<Mutex<HashMap<String, (Instant, Arc<Vec<String>>)>>> = OnceLock::new();

fn index_key(root: &str) -> String {
    #[cfg(windows)]
    {
        root.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        root.to_string()
    }
}

fn collect_files(root: &Path) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
    let max_depth = 9usize;
    let max_files = 30_000usize;
    while let Some((dir, depth)) = stack.pop() {
        if depth > max_depth || out.len() >= max_files {
            continue;
        }
        let rd = match fs::read_dir(&dir) {
            Ok(r) => r,
            Err(_) => continue,
        };
        for item in rd.flatten() {
            if out.len() >= max_files {
                break;
            }
            let name = item.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let ft = match item.file_type() {
                Ok(t) => t,
                Err(_) => continue,
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                if is_ignored_dir(&name) {
                    continue;
                }
                stack.push((item.path(), depth + 1));
            } else if ft.is_file() {
                if let Ok(rel) = item.path().strip_prefix(root) {
                    let rel_str = rel.to_string_lossy().replace('\\', "/");
                    if rel_str.len() < 400 {
                        out.push(rel_str);
                    }
                }
            }
        }
    }
    out
}

/// The file list of a project, shared behind an `Arc` so that typing in the `@` picker
/// does not copy every path (tens of thousands of strings) on each keystroke.
fn get_file_index(root: &str) -> Arc<Vec<String>> {
    let lock = FILE_INDEX.get_or_init(|| Mutex::new(HashMap::new()));
    let key = index_key(root);
    if let Ok(map) = lock.lock() {
        if let Some((at, files)) = map.get(&key) {
            if at.elapsed() < Duration::from_secs(20) {
                return files.clone();
            }
        }
    }
    let files = Arc::new(collect_files(Path::new(root)));
    if let Ok(mut map) = lock.lock() {
        if map.len() > 40 {
            map.clear();
        }
        map.insert(key, (Instant::now(), files.clone()));
    }
    files
}

fn fuzzy_subsequence(haystack: &str, needle: &str) -> bool {
    let mut chars = haystack.chars();
    for n in needle.chars() {
        loop {
            match chars.next() {
                Some(c) if c == n => break,
                Some(_) => continue,
                None => return false,
            }
        }
    }
    true
}

fn match_score(query: &str, rel: &str) -> Option<i32> {
    let lower = rel.to_lowercase();
    let base = lower.rsplit('/').next().unwrap_or(&lower);
    let depth = rel.matches('/').count() as i32;
    let score = if lower == query {
        1200
    } else if base == query {
        1100
    } else if base.starts_with(query) {
        950 - (base.len().min(300) as i32 - query.len() as i32)
    } else if let Some(pos) = base.find(query) {
        850 - pos as i32
    } else if let Some(pos) = lower.find(query) {
        650 - pos.min(200) as i32
    } else if fuzzy_subsequence(base, query) {
        480 - (base.len().min(200) as i32 - query.len() as i32)
    } else if fuzzy_subsequence(&lower, query) {
        280 - (lower.len().min(300) as i32 - query.len() as i32)
    } else {
        return None;
    };
    Some(score - depth * 18)
}

#[tauri::command]
pub fn search_files(root: String, query: String, limit: Option<usize>) -> Value {
    let root_path = Path::new(&root);
    if !root_path.is_dir() {
        return json!([]);
    }
    let limit = limit.unwrap_or(40).clamp(1, 80);
    let files = get_file_index(&root);
    let q = query.trim().to_lowercase();
    let mut results: Vec<(i32, usize, String)> = Vec::new();
    if q.is_empty() {
        for f in files.iter() {
            let depth = f.matches('/').count();
            results.push((1000 - depth as i32 * 20, f.len(), f.clone()));
        }
    } else {
        for f in files.iter() {
            if let Some(score) = match_score(&q, f) {
                results.push((score, f.len(), f.clone()));
            }
        }
    }
    results.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)).then_with(|| a.2.cmp(&b.2)));
    results.truncate(limit);
    json!(results.into_iter().map(|(_, _, f)| f).collect::<Vec<_>>())
}

/* ------------------------------------------------------------------ */
/* Claude session transcripts                                          */
/* ------------------------------------------------------------------ */

fn claude_config_dir() -> Option<PathBuf> {
    if let Some(dir) = env::var_os("CLAUDE_CONFIG_DIR") {
        let p = PathBuf::from(dir);
        if !p.as_os_str().is_empty() {
            return Some(p);
        }
    }
    #[cfg(windows)]
    {
        env::var_os("USERPROFILE").map(|h| PathBuf::from(h).join(".claude"))
    }
    #[cfg(not(windows))]
    {
        env::var_os("HOME").map(|h| PathBuf::from(h).join(".claude"))
    }
}

fn encode_project_path(project: &str) -> String {
    project
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

fn project_session_dirs(project: &str) -> Vec<PathBuf> {
    claude_config_dir().map(|dir| project_session_dirs_in(&dir, project)).unwrap_or_default()
}

fn project_session_dirs_in(config_dir: &Path, project: &str) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let projects = config_dir.join("projects");
    let trimmed = project.trim_end_matches(['/', '\\']).to_string();
    let mut variants = vec![trimmed.clone()];
    #[cfg(windows)]
    {
        // Drive letter casing varies between how the CLI was started and the shell.
        if trimmed.chars().count() > 2 && trimmed.as_bytes()[1] == b':' {
            let mut alt = trimmed.clone();
            let first = alt.chars().next().unwrap();
            let swapped = if first.is_ascii_uppercase() {
                first.to_ascii_lowercase()
            } else {
                first.to_ascii_uppercase()
            };
            alt.replace_range(0..first.len_utf8(), &swapped.to_string());
            variants.push(alt);
        }
    }
    let mut seen: Vec<String> = Vec::new();
    let mut prefixes: Vec<String> = Vec::new();
    for v in &variants {
        let dir = projects.join(encode_project_path(v));
        // Windows paths are case-insensitive, so the two drive-letter variants can
        // resolve to the same folder; never list it twice.
        let key = dir.to_string_lossy().to_lowercase();
        if !seen.contains(&key) && dir.is_dir() {
            seen.push(key);
            out.push(dir);
        }
        prefixes.push(format!("{}-", encode_project_path(v).to_lowercase()));
    }
    // 会话工作目录若选择了项目的子目录，Claude CLI 会把记录写到对应的嵌套编码目录
    // （如 D:\work\foundry\sk-mes → D--work-foundry-sk-mes），这里一并纳入扫描与查找。
    if let Ok(rd) = fs::read_dir(&projects) {
        let mut nested: Vec<PathBuf> = Vec::new();
        for item in rd.flatten() {
            let path = item.path();
            if !path.is_dir() {
                continue;
            }
            let name = item.file_name().to_string_lossy().to_lowercase();
            if !prefixes.iter().any(|p| name.starts_with(p)) {
                continue;
            }
            let key = path.to_string_lossy().to_lowercase();
            if !seen.contains(&key) {
                seen.push(key);
                nested.push(path);
            }
        }
        nested.sort();
        out.extend(nested);
    }
    out
}

fn find_session_file(project: &str, session_id: &str) -> Option<PathBuf> {
    for dir in project_session_dirs(project) {
        let direct = dir.join(format!("{session_id}.jsonl"));
        if direct.is_file() {
            return Some(direct);
        }
        // Sub-agent transcripts live in nested folders; leave those alone.
    }
    None
}

fn clean_prompt_text(s: &str) -> Option<String> {
    let collapsed = s.split_whitespace().collect::<Vec<_>>().join(" ");
    let t = collapsed.trim();
    if t.len() < 2 {
        return None;
    }
    let lower = t.to_ascii_lowercase();
    let synthetic = t.starts_with('<')
        || lower.starts_with("caveat:")
        || lower.starts_with("[request interrupted")
        || lower.starts_with("[tool call")
        || lower.starts_with("base directory for this skill")
        || lower.starts_with("# agents.md")
        || t.starts_with("{\"");
    if synthetic {
        return None;
    }
    Some(truncate_chars(t, 96))
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max_chars).collect();
    out.push('…');
    out
}

fn extract_user_text(message: &Value) -> Option<String> {
    let content = message.get("content")?;
    match content {
        Value::String(s) => clean_prompt_text(s),
        Value::Array(blocks) => {
            let mut parts: Vec<String> = Vec::new();
            for b in blocks {
                match b.get("type").and_then(Value::as_str) {
                    Some("tool_result") => return None,
                    Some("text") => {
                        if let Some(t) = b.get("text").and_then(Value::as_str) {
                            parts.push(t.to_string());
                        }
                    }
                    _ => {}
                }
            }
            if parts.is_empty() {
                None
            } else {
                clean_prompt_text(&parts.join(" "))
            }
        }
        _ => None,
    }
}

/// Substring test over a raw transcript line. Called for every line of (possibly very
/// large) transcripts, so it skips by the first byte before comparing the full needle.
fn line_has(line: &[u8], needle: &[u8]) -> bool {
    let n = needle.len();
    if n == 0 {
        return true;
    }
    if n > line.len() {
        return false;
    }
    let first = needle[0];
    let last = line.len() - n;
    let mut i = 0;
    while i <= last {
        if line[i] == first && &line[i..i + n] == needle {
            return true;
        }
        i += 1;
    }
    false
}

#[derive(Default)]
struct SummaryAcc {
    first_user: Option<String>,
    summary_title: Option<String>,
    custom_title: Option<String>,
    ai_title: Option<String>,
    git_branch: Option<String>,
    cwd: Option<String>,
    message_count: u32,
}

pub(crate) fn clean_title_text(s: &str, max_chars: usize) -> String {
    let collapsed = s.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(&collapsed, max_chars)
}

fn consume_summary_line(raw: &[u8], acc: &mut SummaryAcc) {
    let mut line = raw;
    if line.last() == Some(&b'\r') {
        line = &line[..line.len() - 1];
    }
    if line.len() < 12 || line.len() > 2_500_000 {
        return;
    }
    let relevant = line_has(line, b"\"type\":\"user\"")
        || line_has(line, b"\"type\":\"assistant\"")
        || line_has(line, b"\"type\":\"summary\"")
        || line_has(line, b"\"type\":\"custom-title\"")
        || line_has(line, b"\"type\":\"ai-title\"");
    if !relevant {
        return;
    }
    let v: Value = match serde_json::from_slice(line) {
        Ok(v) => v,
        Err(_) => return,
    };
    if acc.cwd.is_none() {
        if let Some(cwd) = v.get("cwd").and_then(Value::as_str).filter(|c| !c.is_empty()) {
            acc.cwd = Some(cwd.to_string());
        }
    }
    match v.get("type").and_then(Value::as_str).unwrap_or("") {
        "ai-title" => {
            if let Some(s) = v.get("aiTitle").and_then(Value::as_str) {
                let s = clean_title_text(s, 120);
                if !s.is_empty() {
                    acc.ai_title = Some(s);
                }
            }
        }
        "summary" => {
            if let Some(s) = v.get("summary").and_then(Value::as_str) {
                let s = clean_title_text(s, 96);
                if !s.is_empty() {
                    acc.summary_title = Some(s);
                }
            }
        }
        "custom-title" => {
            if let Some(s) = v.get("customTitle").and_then(Value::as_str) {
                let s = clean_title_text(s, 120);
                if !s.is_empty() {
                    acc.custom_title = Some(s);
                }
            }
        }
        "user" => {
            if v.get("isSidechain").and_then(Value::as_bool) == Some(true) {
                return;
            }
            let msg = match v.get("message") {
                Some(m) => m,
                None => return,
            };
            let content = msg.get("content");
            let has_tool_result = content
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .any(|b| b.get("type").and_then(Value::as_str) == Some("tool_result"))
                })
                .unwrap_or(false);
            acc.message_count += 1;
            if has_tool_result {
                return;
            }
            if acc.first_user.is_none() && v.get("isMeta").and_then(Value::as_bool) != Some(true) {
                if let Some(text) = extract_user_text(msg) {
                    if acc.git_branch.is_none() {
                        acc.git_branch = v
                            .get("gitBranch")
                            .and_then(Value::as_str)
                            .filter(|b| !b.is_empty())
                            .map(|b| b.to_string());
                    }
                    acc.first_user = Some(text);
                }
            }
        }
        "assistant" => {
            if v.get("isSidechain").and_then(Value::as_bool) != Some(true) {
                acc.message_count += 1;
            }
        }
        _ => {}
    }
}

fn scan_lines(bytes: &[u8], acc: &mut SummaryAcc, skip_first_partial: bool, skip_last_partial: bool) {
    let mut parts: Vec<&[u8]> = bytes.split(|b| *b == b'\n').collect();
    if skip_first_partial && !parts.is_empty() {
        parts.remove(0);
    }
    if skip_last_partial && !parts.is_empty() {
        parts.pop();
    }
    for part in parts {
        if !part.is_empty() {
            consume_summary_line(part, acc);
        }
    }
}

/// Summarize a Claude Code transcript quickly. Large transcripts (tens or hundreds
/// of MB) are sampled from the head (first prompt, cwd) and tail (latest ai-title,
/// custom-title, summary), so listing dozens of sessions stays fast and uses
/// constant memory.
fn summarize_session_file(path: &Path) -> Value {
    let meta = match fs::metadata(path) {
        Ok(m) => m,
        Err(_) => return Value::Null,
    };
    let size = meta.len();
    let mut acc = SummaryAcc::default();
    const FULL_LIMIT: u64 = 1_500_000;
    const HEAD_BYTES: u64 = 196_608;
    const TAIL_BYTES: u64 = 786_432;
    if size <= FULL_LIMIT {
        if let Ok(file) = File::open(path) {
            let mut reader = BufReader::with_capacity(64 * 1024, file);
            let mut buf: Vec<u8> = Vec::with_capacity(8192);
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf) {
                    Ok(0) => break,
                    Ok(_) => consume_summary_line(&buf, &mut acc),
                    Err(_) => break,
                }
            }
        }
    } else {
        // Head chunk: complete lines only.
        if let Ok(mut file) = File::open(path) {
            let mut head: Vec<u8> = Vec::with_capacity(HEAD_BYTES as usize);
            if (&mut file).take(HEAD_BYTES).read_to_end(&mut head).is_ok() {
                scan_lines(&head, &mut acc, false, true);
            }
            // Tail chunk: drop the first partial line, keep the rest.
            let tail_start = size.saturating_sub(TAIL_BYTES);
            if file.seek(SeekFrom::Start(tail_start)).is_ok() {
                let mut tail: Vec<u8> = Vec::with_capacity(TAIL_BYTES as usize);
                if file.read_to_end(&mut tail).is_ok() {
                    scan_lines(&tail, &mut acc, tail_start > 0, false);
                }
            }
        }
    }

    let id = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    // A user-renamed title lives in <project>/<session-id>/custom-title.json
    if let (Some(dir), false) = (path.parent(), id.is_empty()) {
        let title_file = dir.join(&id).join("custom-title.json");
        if let Ok(bytes) = fs::read(&title_file) {
            if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
                if let Some(s) = v.get("customTitle").and_then(Value::as_str) {
                    let s = clean_title_text(s, 120);
                    if !s.is_empty() {
                        acc.custom_title = Some(s);
                    }
                }
            }
        }
    }
    let title = acc
        .custom_title
        .or(acc.ai_title)
        .or(acc.summary_title)
        .or(acc.first_user)
        .unwrap_or_else(|| "新会话".to_string());
    json!({
        "id": id,
        "title": title,
        "mtime": meta.modified().map(now_ms).unwrap_or(0),
        "size": size,
        "messages": acc.message_count,
        "gitBranch": acc.git_branch,
        "cwd": acc.cwd
    })
}

#[tauri::command]
pub fn list_sessions(app: AppHandle, project_path: String, managed_ids: Option<Vec<String>>) -> Value {
    let managed = managed_ids.map(|ids| ids.into_iter().collect::<HashSet<_>>());
    let mut sessions: Vec<Value> = Vec::new();
    for dir in project_session_dirs(&project_path) {
        let rd = match fs::read_dir(&dir) {
            Ok(r) => r,
            Err(_) => continue,
        };
        for item in rd.flatten() {
            let path = item.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            if managed.as_ref().is_some_and(|ids| !ids.contains(&stem_name(&path))) {
                continue;
            }
            let summary = summarize_session_file(&path);
            if !summary.is_null() {
                sessions.push(summary);
            }
        }
    }
    if let Ok(db) = crate::history::History::open(&app) {
        let _ = db.list(Some(&project_path), &mut sessions);
    }
    sessions.sort_by(|a, b| {
        b.get("mtime")
            .and_then(Value::as_i64)
            .unwrap_or(0)
            .cmp(&a.get("mtime").and_then(Value::as_i64).unwrap_or(0))
    });
    if let Some(ids) = managed {
        sessions.retain(|s| s["id"].as_str().is_some_and(|id| ids.contains(id)));
    } else {
        sessions.truncate(120);
    }
    Value::Array(sessions)
}

/// Only regular files under the configured CLI home. Reject redirected project
/// directories (including Windows junctions) and never remove a whole directory.
pub(crate) fn check_session_file(root: &Path, path: &Path) -> Result<(), String> {
    let relative = path.strip_prefix(root).map_err(|_| "无效的会话路径")?;
    let expected = fs::canonicalize(root).map_err(|e| e.to_string())?.join(relative);
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() || fs::canonicalize(path).map_err(|e| e.to_string())? != expected {
        return Err("会话路径被重定向，已取消删除".into());
    }
    if meta.permissions().readonly() {
        return Err("会话记录为只读，已取消删除".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn delete_session(app: AppHandle, project_path: String, session_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let db = crate::history::History::open(&app)?;
        let claude = claude_config_dir().ok_or("无法定位 Claude Code 配置目录")?;
        delete_history(&db, &project_path, &session_id, &claude, crate::codex_sessions::home().as_deref())
    }).await.map_err(|e| e.to_string())?
}

pub(crate) fn delete_history(
    db: &crate::history::History,
    project: &str,
    id: &str,
    claude: &Path,
    codex: Option<&Path>,
) -> Result<(), String> {
    if !Path::new(project).is_absolute() || !valid_history_id(id) {
        return Err("无效的项目或会话 ID".into());
    }
    let binding = db.metadata(id, project)?;
    let mut files = Vec::new();
    for dir in project_session_dirs_in(claude, project) {
        let file = dir.join(format!("{id}.jsonl"));
        if !file.try_exists().map_err(|e| e.to_string())? {
            continue;
        }
        if !files.is_empty() {
            return Err("找到多份同名 Claude Code 会话，请选择更具体的项目".into());
        }
        check_session_file(claude, &file)?;
        // Encoded directory prefixes are also used for subprojects. A sibling
        // like "work-old" can share the prefix of "work" without being inside it.
        if let Some(cwd) = summarize_session_file(&file)["cwd"].as_str() {
            let root = fs::canonicalize(project).unwrap_or_else(|_| PathBuf::from(project));
            let actual = fs::canonicalize(cwd).unwrap_or_else(|_| PathBuf::from(cwd));
            if !actual.starts_with(root) {
                return Err("Claude Code 会话与当前项目不匹配，请在所属项目下删除".into());
            }
        }
        let title = dir.join(id).join("custom-title.json");
        if title.try_exists().map_err(|e| e.to_string())? {
            check_session_file(claude, &title)?;
            files.push(title);
        }
        files.push(file);
    }
    if let Some((cwd, Some(thread))) = &binding {
        let home = codex.ok_or("无法定位 Codex 配置目录")?;
        files.extend(crate::codex_sessions::deletion_files(home, thread, cwd)?);
    }
    if binding.is_none() && files.is_empty() {
        return Err("找不到该项目下的会话记录，请刷新后重试".into());
    }
    db.delete(id, project, binding, || {
        for file in files {
            fs::remove_file(file).map_err(|e| format!("未能删除全部本地记录，请关闭占用会话的程序后重试：{e}"))?;
        }
        Ok(())
    })
}

#[test]
fn delete_only_bound_session_transcripts() {
    let home = env::temp_dir().join(format!("ccs-delete-{}-{}", std::process::id(), crate::history::now()));
    fs::create_dir(&home).unwrap();
    let project = canonical_dir_clean(&home).unwrap();
    let claude = home.join("claude");
    let codex = home.join("codex");
    let dir = claude.join("projects").join(encode_project_path(&project));
    let id = "aaaabbbb";
    let thread = "019a0000-0000-7000-8000-000000000001";
    let transcript = dir.join(format!("{id}.jsonl"));
    let title = dir.join(id).join("custom-title.json");
    fs::create_dir_all(dir.join(id)).unwrap();
    fs::write(&transcript, json!({"type":"user","cwd":project}).to_string()).unwrap();
    fs::write(&title, "{}").unwrap();
    fs::write(dir.join("ccccdddd.jsonl"), "{}").unwrap();
    let rollout = json!({"type":"session_meta","payload":{"id":thread,"cwd":project}});
    for folder in ["sessions/2026/12", "archived_sessions"] {
        let folder = codex.join(folder);
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("selected.jsonl"), rollout.to_string()).unwrap();
        fs::write(folder.join("unrelated.jsonl"), "{}").unwrap();
    }
    let mut db = crate::history::History::init(Connection::open_in_memory().unwrap()).unwrap();
    db.begin(id, &project, &project, "test", Some(thread), &[json!({"uuid":"test"})]).unwrap();
    let delete = |path: &str, sid: &str| delete_history(&db, path, sid, &claude, Some(&codex));
    assert!(delete(&project, "../aaaabbbb").is_err());
    assert!(delete(&format!("{project}-wrong"), id).is_err());
    assert!(db.delete(id, &project, db.metadata(id, &project).unwrap(), || Err("locked".into())).is_err());
    assert!(transcript.exists());
    assert_eq!(db.merge(id, None, &project).unwrap()["events"].as_array().unwrap().len(), 1);
    delete(&project, id).unwrap();
    assert!(!transcript.exists() && !title.exists());
    assert!(db.metadata(id, &project).unwrap().is_none());
    db.append(id, &json!({"uuid":"late"})).unwrap();
    assert!(db.merge(id, None, &project).unwrap()["events"].as_array().unwrap().is_empty());
    for folder in ["sessions/2026/12", "archived_sessions"] {
        assert!(!codex.join(folder).join("selected.jsonl").exists());
        assert!(codex.join(folder).join("unrelated.jsonl").exists());
    }
    assert!(dir.join("ccccdddd.jsonl").exists());
    delete(&project, "ccccdddd").unwrap();
    assert!(!dir.join("ccccdddd.jsonl").exists());
    fs::remove_dir_all(home).unwrap();
}

fn trim_image_block(block: &Value, max_data: usize) -> Option<Value> {
    let src = block.get("source")?;
    let data = src.get("data").and_then(Value::as_str).unwrap_or("");
    if data.len() > max_data {
        return Some(json!({ "type": "text", "text": "[图片过大，已省略预览]" }));
    }
    Some(json!({
        "type": "image",
        "source": {
            "type": "base64",
            "media_type": src.get("media_type").and_then(Value::as_str).unwrap_or("image/png"),
            "data": data
        }
    }))
}

fn trim_tool_result_block(block: &Value) -> Value {
    let mut out = Map::new();
    out.insert("type".into(), json!("tool_result"));
    if let Some(id) = block.get("tool_use_id") {
        out.insert("tool_use_id".into(), id.clone());
    }
    if let Some(err) = block.get("is_error") {
        out.insert("is_error".into(), err.clone());
    }
    let content = block.get("content");
    let trimmed = match content {
        Some(Value::String(s)) => json!(cap_str(s, 20_000)),
        Some(Value::Array(items)) => {
            let mut kept: Vec<Value> = Vec::new();
            for item in items {
                match item.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        let t = item.get("text").and_then(Value::as_str).unwrap_or("");
                        kept.push(json!({ "type": "text", "text": cap_str(t, 16_000) }));
                    }
                    Some("image") => {
                        if let Some(img) = trim_image_block(item, 420_000) {
                            kept.push(img);
                        }
                    }
                    _ => {}
                }
            }
            Value::Array(kept)
        }
        Some(other) => json!(cap_str(&other.to_string(), 20_000)),
        None => json!(""),
    };
    out.insert("content".into(), trimmed);
    Value::Object(out)
}

pub(crate) fn trim_transcript_event(v: &Value) -> Option<Value> {
    if v.get("isSidechain").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let ty = v.get("type").and_then(Value::as_str)?;
    match ty {
        "summary" => Some(json!({
            "type": "summary",
            "summary": v.get("summary").cloned().unwrap_or(Value::Null)
        })),
        "assistant" => {
            let msg = v.get("message")?;
            let mut blocks: Vec<Value> = Vec::new();
            if let Some(text) = msg["content"].as_str().filter(|s| !s.is_empty()) {
                blocks.push(json!({"type":"text","text":cap_str(text,48_000)}));
            }
            if let Some(arr) = msg.get("content").and_then(Value::as_array) {
                for b in arr {
                    match b.get("type").and_then(Value::as_str) {
                        Some("thinking") => {
                            let t = b.get("thinking").and_then(Value::as_str).unwrap_or("");
                            if !t.trim().is_empty() {
                                blocks.push(json!({ "type": "thinking", "thinking": cap_str(t, 6_000) }));
                            }
                        }
                        Some("text") => {
                            let t = b.get("text").and_then(Value::as_str).unwrap_or("");
                            if !t.is_empty() {
                                blocks.push(json!({ "type": "text", "text": cap_str(t, 48_000) }));
                            }
                        }
                        Some("tool_use") => {
                            let mut input = b.get("input").cloned().unwrap_or(json!({}));
                            cap_json_strings(&mut input, 60_000);
                            blocks.push(json!({
                                "type": "tool_use",
                                "id": b.get("id").cloned().unwrap_or(Value::Null),
                                "name": b.get("name").cloned().unwrap_or(json!("tool")),
                                "input": input
                            }));
                        }
                        _ => {}
                    }
                }
            }
            if blocks.is_empty() {
                return None;
            }
            let mut out = Map::new();
            out.insert("type".into(), json!("assistant"));
            out.insert("uuid".into(), v.get("uuid").cloned().unwrap_or(Value::Null));
            out.insert("timestamp".into(), v.get("timestamp").cloned().unwrap_or(Value::Null));
            if let Some(d) = v.get("thinking_duration_ms").or_else(|| v.get("thinkingDurationMs")) {
                out.insert("thinking_duration_ms".into(), d.clone());
            }
            // Token usage rides along so a reopened session can restore its context usage.
            let mut message = json!({
                "id": msg.get("id"),
                "role": "assistant",
                "model": msg.get("model"),
                "usage": msg.get("usage")
            });
            message["content"] = Value::Array(blocks);
            out.insert("message".into(), message);
            Some(Value::Object(out))
        }
        "user" => {
            let msg = v.get("message")?;
            let content = msg.get("content")?;
            let has_tool_result = content
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .any(|b| b.get("type").and_then(Value::as_str) == Some("tool_result"))
                })
                .unwrap_or(false);
            if !has_tool_result && v.get("isMeta").and_then(Value::as_bool) == Some(true) {
                return None;
            }
            let blocks: Vec<Value> = match content {
                Value::String(s) => {
                    if has_tool_result {
                        return None;
                    }
                    if s.starts_with("<ccs-history>") || s.starts_with("Caveat:") || s.starts_with("[Request interrupted") {
                        return None;
                    }
                    vec![json!({ "type": "text", "text": cap_str(s, 32_000) })]
                }
                Value::Array(arr) => {
                    let mut kept: Vec<Value> = Vec::new();
                    for b in arr {
                        match b.get("type").and_then(Value::as_str) {
                            Some("tool_result") => kept.push(trim_tool_result_block(b)),
                            Some("text") => {
                                let t = b.get("text").and_then(Value::as_str).unwrap_or("");
                                if !t.is_empty() && !t.starts_with("<ccs-history>\n") {
                                    kept.push(json!({ "type": "text", "text": cap_str(t, 32_000) }));
                                }
                            }
                            Some("image") => {
                                if let Some(img) = trim_image_block(b, 420_000) {
                                    kept.push(img);
                                }
                            }
                            Some("document") => {
                                // Attachments (text/code files and PDFs) travel as "document" blocks.
                                // History only needs what the chip shows: title, type and size.
                                let src = b.get("source");
                                let stype = src
                                    .and_then(|s| s.get("type"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                let media = src
                                    .and_then(|s| s.get("media_type"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                let data_len = src
                                    .and_then(|s| s.get("data"))
                                    .and_then(Value::as_str)
                                    .map(|d| d.len())
                                    .unwrap_or(0);
                                let is_text = stype == "text" && media == "text/plain";
                                let is_pdf = matches!(stype, "base64" | "file") && media == "application/pdf";
                                if is_text || is_pdf {
                                    let title = b
                                        .get("title")
                                        .and_then(Value::as_str)
                                        .map(|t| cap_str(t.trim(), 160))
                                        .filter(|t| !t.is_empty())
                                        .unwrap_or_else(|| {
                                            if is_pdf { "document.pdf".to_string() } else { "text.txt".to_string() }
                                        });
                                    kept.push(json!({
                                        "type": "document",
                                        "title": title,
                                        "media_type": media,
                                        "size": if is_text { data_len } else if stype == "file" {
                                            b["source"]["size"].as_u64().unwrap_or_default() as usize
                                        } else { (data_len / 4) * 3 }
                                    }));
                                }
                            }
                            _ => {}
                        }
                    }
                    kept
                }
                _ => return None,
            };
            if blocks.is_empty() {
                return None;
            }
            let mut event = json!({
                "type": "user",
                "uuid": v.get("uuid"),
                "timestamp": v.get("timestamp"),
                "message": { "role": "user" }
            });
            event["message"]["content"] = Value::Array(blocks);
            Some(event)
        }
        _ => None,
    }
}

#[tauri::command]
pub async fn load_session(app: AppHandle, project_path: String, session_id: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        load_history(&crate::history::History::open(&app)?, &project_path, &session_id)
    }).await.map_err(|e| e.to_string())?
}

fn valid_history_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 80 && id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-' || c == b'_')
}

fn load_history(db: &crate::history::History, project_path: &str, session_id: &str) -> Result<Value, String> {
    if !valid_history_id(session_id) {
        return Err("无效的会话 ID".to_string());
    }
    if let Some((cwd, _)) = db.metadata(session_id, project_path)? {
        let native = find_session_file(&cwd, session_id)
            .map(|path| read_transcript(path, session_id)).transpose()?;
        return db.merge(session_id, native, &cwd);
    }
    let path = find_session_file(project_path, session_id)
        .ok_or_else(|| "找不到该会话的本地记录（可能已被清理）".to_string())?;
    read_transcript(path, session_id)
}

#[cfg(all(test, windows))]
#[test]
#[ignore = "check local Studio tabs without printing private data"]
fn saved_tab_history() {
    let dir = PathBuf::from(env::var_os("APPDATA").unwrap()).join("com.claudecodestudio.app");
    let state: Value = serde_json::from_slice(&fs::read(dir.join("state.json")).unwrap()).unwrap();
    let conn = Connection::open_with_flags(dir.join("conversations.sqlite"), OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let db = crate::history::History::init(conn).unwrap();
    for t in state["sessionTabs"].as_array().unwrap() {
        let Some(id) = t["conversationId"].as_str().or(t["claudeSessionId"].as_str()) else { continue };
        let p = state["projects"].as_array().unwrap().iter().find(|p|p["id"]==t["projectId"]).unwrap();
        let cwd = t["cwd"].as_str().unwrap_or(p["path"].as_str().unwrap());
        let res = load_history(&db,cwd,id).unwrap();
        let events = res["events"].as_array().unwrap();
        println!("{} events, {} bytes, {} user messages, {} assistant messages",events.len(),
            serde_json::to_vec(&res).unwrap().len(),
            events.iter().filter(|e| e["type"]=="user" && e["message"]["content"][0]["type"]=="text").count(),
            events.iter().filter(|e| e["type"]=="assistant").count());
        assert!(!events.is_empty());
    }
}

fn read_transcript(path: PathBuf, session_id: &str) -> Result<Value, String> {
    let file = File::open(path).map_err(|e| format!("读取会话记录失败：{e}"))?;
    read_transcript_data(file, session_id)
}

fn read_transcript_data(file: impl Read + Seek, session_id: &str) -> Result<Value, String> {
    // A transcript can be tens or hundreds of MB. Only the most recent MAX_EVENTS events are
    // shown, so pass 1 just scans the raw bytes for candidate lines (no JSON parsing) and
    // remembers where the last few hundred start; pass 2 parses only those lines.
    const MAX_EVENTS: usize = 450;
    const TAIL_CANDIDATES: usize = 1600;
    let mut reader = BufReader::with_capacity(256 * 1024, file);
    let mut tail: VecDeque<(u64, usize)> = VecDeque::with_capacity(TAIL_CANDIDATES + 1);
    let mut candidates: usize = 0;
    let mut offset: u64 = 0;
    let mut buf: Vec<u8> = Vec::with_capacity(16384);
    loop {
        buf.clear();
        let n = reader.read_until(b'\n', &mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        let start = offset;
        offset += n as u64;
        // File attachments (PDFs, large text documents) are stored inline in user messages,
        // so allow lines up to 24 MB; only absurdly large lines are skipped.
        if buf.len() > 24_000_000 {
            continue;
        }
        let mut slice = buf.strip_suffix(b"\n").unwrap_or(&buf);
        if let Some(s) = slice.strip_suffix(b"\r") {
            slice = s;
        }
        // Older clients can insert whitespace around the JSON colon. Match
        // values cheaply here, then verify the top-level type in pass two.
        if !(line_has(slice, b"\"user\"")
            || line_has(slice, b"\"assistant\"")
            || line_has(slice, b"\"summary\""))
        {
            continue;
        }
        candidates += 1;
        if tail.len() == TAIL_CANDIDATES {
            tail.pop_front();
        }
        tail.push_back((start, slice.len()));
    }
    // Parse the remembered tail from newest to oldest and stop once the window is full:
    // typically only ~450 lines are deserialised, even for an 81 MB session.
    let mut events: VecDeque<Value> = VecDeque::with_capacity(MAX_EVENTS + 1);
    let mut kept: usize = 0;
    let mut full = false;
    if !tail.is_empty() {
        // Seek to absolute offsets in the same file and reuse the scan buffer. A single
        // large attachment can otherwise keep two multi-megabyte buffers alive.
        let mut file = reader.into_inner();
        let mut line = buf;
        for (start, len) in tail.into_iter().rev() {
            line.resize(len, 0);
            if file.seek(SeekFrom::Start(start)).is_err() || file.read_exact(&mut line).is_err() {
                continue;
            }
            let v: Value = match serde_json::from_slice(&line) {
                Ok(v) => v,
                Err(_) => continue,
            };
            let ty = v.get("type").and_then(Value::as_str).unwrap_or("");
            if !matches!(ty, "user" | "assistant" | "summary") {
                continue;
            }
            if let Some(trimmed) = trim_transcript_event(&v) {
                events.push_front(trimmed);
                kept += 1;
                // One past the window proves that older events exist; that oldest one is dropped below.
                if kept > MAX_EVENTS {
                    full = true;
                    break;
                }
            }
        }
    }
    if full {
        events.pop_front();
    }
    // Older events were dropped when the window filled up, or the ring no longer held every candidate line.
    let truncated = full || candidates > TAIL_CANDIDATES;
    let mut result = json!({
        "sessionId": session_id,
        "total": candidates,
        "truncated": truncated
    });
    // Move the parsed event trees directly into the IPC response.
    result["events"] = Value::Array(events.into());
    Ok(result)
}

#[test]
fn transcript_accepts_legacy_string_messages_and_json_spacing() {
    let data = br#"{"type" : "user", "message": {"content":"<div>test</div>"}}
{"type": "assistant","message": {"content": "hello"}}"#;
    let history = read_transcript_data(std::io::Cursor::new(data), "old").unwrap();
    assert_eq!(history["events"][0]["message"]["content"][0]["text"],"<div>test</div>");
    assert_eq!(history["events"][1]["message"]["content"][0]["text"],"hello");
}

#[test]
fn transcript_keeps_recent_events_in_order_across_buffer_boundaries() {
    let mut text = String::new();
    for i in 0..452 {
        let event = json!({
            "type": "user", "uuid": i.to_string(), "message": {"content": "你好".repeat(150)}
        });
        text.push_str(&event.to_string());
        text.push_str("\r\n");
    }
    text.push_str(r#"{"type":"assistant","message":{"content":[{"type":"text","text":"done"}]}}"#);
    let result = read_transcript_data(std::io::Cursor::new(text), "abc").unwrap();
    assert_eq!(result["sessionId"], "abc");
    assert_eq!(result["total"], 453);
    assert_eq!(result["truncated"], true);
    let events = result["events"].as_array().unwrap();
    assert_eq!(events.len(), 450);
    assert_eq!(events[0]["uuid"], "3");
    assert_eq!(events[448]["uuid"], "451");
    assert_eq!(events[449]["message"]["content"][0]["text"], "done");
}

/* ------------------------------------------------------------------ */
/* File preview                                                        */
/* ------------------------------------------------------------------ */

fn mime_for(ext: &str) -> &'static str {
    match ext {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "aac" => "audio/aac",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "m4v" => "video/x-m4v",
        "ogv" => "video/ogg",
        _ => "application/octet-stream",
    }
}

#[derive(PartialEq)]
enum FileFamily {
    Markdown,
    Image,
    Pdf,
    Audio,
    Video,
    Html,
    Text,
    Binary,
}

fn family_for(ext: &str) -> FileFamily {
    match ext {
        "md" | "mdx" | "markdown" | "mdown" | "mkd" => FileFamily::Markdown,
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico" | "avif" | "svg" => {
            FileFamily::Image
        }
        "pdf" => FileFamily::Pdf,
        "mp3" | "wav" | "ogg" | "m4a" | "flac" | "aac" => FileFamily::Audio,
        "mp4" | "webm" | "mov" | "m4v" | "ogv" => FileFamily::Video,
        "html" | "htm" => FileFamily::Html,
        "txt" | "log" | "csv" | "tsv" | "rtf" | "srt" | "vtt" => FileFamily::Text,
        "ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs" | "json" | "jsonc"
        | "json5" | "css" | "scss" | "sass" | "less" | "vue" | "svelte" | "astro" | "rs"
        | "py" | "pyi" | "pyw" | "rb" | "php" | "go" | "java" | "kt" | "kts" | "scala"
        | "c" | "h" | "cc" | "cpp" | "cxx" | "hpp" | "hh" | "cs" | "swift" | "m" | "mm"
        | "lua" | "r" | "pl" | "dart" | "ex" | "exs" | "erl" | "hs" | "clj" | "zig" | "nim"
        | "sh" | "bash" | "zsh" | "fish" | "ps1" | "psm1" | "bat" | "cmd" | "sql" | "graphql"
        | "gql" | "yml" | "yaml" | "toml" | "ini" | "cfg" | "conf" | "env" | "properties"
        | "xml" | "xsl" | "plist" | "lock" | "diff" | "patch" | "dockerfile" | "makefile"
        | "cmake" | "gradle" | "tf" | "tfvars" | "hcl" | "prisma" | "proto" | "tex"
        | "gitignore" | "gitattributes" | "editorconfig" | "npmrc" | "nvmrc" | "sln"
        | "csproj" | "fsproj" | "vbproj" | "xaml" | "razor" | "cshtml" | "ejs" | "hbs"
        | "pug" | "jade" | "twig" | "liquid" | "wasm" | "wat" => FileFamily::Text,
        _ => FileFamily::Binary,
    }
}

fn looks_like_text(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return true;
    }
    let sample = &bytes[..bytes.len().min(8192)];
    if sample.contains(&0) {
        return false;
    }
    match std::str::from_utf8(sample) {
        Ok(_) => true,
        Err(e) => {
            // A truncated multi-byte sequence at the sample boundary is fine.
            e.valid_up_to() + 4 >= sample.len() && e.error_len().is_none()
        }
    }
}

#[tauri::command]
pub fn read_file_preview(path: String, max_bytes: Option<usize>) -> Result<Value, String> {
    let p = Path::new(&path);
    let meta = fs::metadata(p).map_err(|e| format!("无法读取文件：{e}"))?;
    if !meta.is_file() {
        return Err("目标不是文件".to_string());
    }
    let size = meta.len();
    let modified = meta.modified().map(now_ms).unwrap_or(0);
    let ext = ext_lower(p);
    let name = stem_name(p);
    let dir = p
        .parent()
        .map(|d| d.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut family = family_for(&ext);
    // Files like Dockerfile / Makefile have no extension: treat known names as text.
    if family == FileFamily::Binary {
        let lower = name.to_lowercase();
        if matches!(
            lower.as_str(),
            "dockerfile" | "makefile" | "cmakelists.txt" | ".gitignore" | ".env" | ".npmrc"
                | ".editorconfig" | ".prettierrc" | ".eslintrc" | "license" | "readme" | "cargo.lock"
        ) {
            family = FileFamily::Text;
        }
    }
    let limit = max_bytes.unwrap_or(420_000).clamp(16_384, 4_000_000);

    if family == FileFamily::Image
        || family == FileFamily::Pdf
        || family == FileFamily::Audio
        || family == FileFamily::Video
    {
        if size > 32 * 1024 * 1024 {
            return Err(format!("文件过大（{:.1} MB），暂不支持内嵌预览", size as f64 / 1_048_576.0));
        }
        let kind = match family {
            FileFamily::Image => "image",
            FileFamily::Pdf => "pdf",
            FileFamily::Audio => "audio",
            FileFamily::Video => "video",
            _ => "binary",
        };
        // max_bytes = 0 asks for the facts only: media bytes are streamed separately
        // (read_media_bytes) so large images / PDFs / videos never pass through the
        // JSON IPC as base64 strings.
        if max_bytes == Some(0) {
            return Ok(json!({
                "path": path,
                "name": name,
                "dir": dir,
                "ext": ext,
                "size": size,
                "modified": modified,
                "kind": kind,
                "mime": mime_for(&ext),
                "truncated": false
            }));
        }
        let bytes = fs::read(p).map_err(|e| format!("读取文件失败：{e}"))?;
        return Ok(json!({
            "path": path,
            "name": name,
            "dir": dir,
            "ext": ext,
            "size": size,
            "modified": modified,
            "kind": kind,
            "mime": mime_for(&ext),
            "data": base64::engine::general_purpose::STANDARD.encode(bytes),
            "truncated": false
        }));
    }

    if family == FileFamily::Binary {
        // Peek at the bytes to decide whether unknown files are plain text.
        let mut f = File::open(p).map_err(|e| format!("读取文件失败：{e}"))?;
        let mut probe = vec![0u8; 8192.min(size as usize)];
        let n = f.read(&mut probe).unwrap_or(0);
        probe.truncate(n);
        if !looks_like_text(&probe) {
            return Ok(json!({
                "path": path,
                "name": name,
                "dir": dir,
                "ext": ext,
                "size": size,
                "modified": modified,
                "kind": "binary",
                "mime": "application/octet-stream",
                "truncated": false
            }));
        }
        family = FileFamily::Text;
    }

    let mut f = File::open(p).map_err(|e| format!("读取文件失败：{e}"))?;
    let mut bytes: Vec<u8> = Vec::new();
    let mut handle = (&mut f).take(limit as u64 + 1);
    handle
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读取文件失败：{e}"))?;
    let mut truncated = false;
    if bytes.len() > limit {
        truncated = true;
        bytes.truncate(limit);
        while !bytes.is_empty() {
            match std::str::from_utf8(&bytes) {
                Ok(_) => break,
                Err(e) => {
                    if e.error_len().is_none() {
                        let valid = e.valid_up_to();
                        bytes.truncate(valid);
                    } else {
                        break;
                    }
                }
            }
        }
    }
    let decoded = String::from_utf8_lossy(&bytes);
    let lossy = matches!(decoded, std::borrow::Cow::Owned(_));
    let mut text = decoded.into_owned();
    let (kind, mime) = match family {
        FileFamily::Markdown => ("markdown", "text/markdown"),
        FileFamily::Html => ("html", "text/html"),
        FileFamily::Text => ("code", "text/plain"),
        _ => ("binary", "application/octet-stream"),
    };
    if ext == "json" && !truncated && !name.to_ascii_lowercase().starts_with(".env.") {
        if let Ok(v) = serde_json::from_str::<Value>(&text) {
            if let Ok(pretty) = serde_json::to_string_pretty(&v) {
                text = pretty;
            }
        }
    }
    Ok(json!({
        "path": path,
        "name": name,
        "dir": dir,
        "ext": ext,
        "size": size,
        "modified": modified,
        "kind": kind,
        "mime": mime,
        "text": text,
        "lossy": lossy,
        "truncated": truncated,
        "lines": text.lines().count()
    }))
}

/// Raw bytes of a previewable media file (image / PDF / audio / video). The IPC response
/// is binary, so the webview receives an ArrayBuffer: no base64 encoding and no JSON copy.
#[tauri::command]
pub fn read_media_bytes(path: String) -> Result<tauri::ipc::Response, String> {
    let p = Path::new(&path);
    let meta = fs::metadata(p).map_err(|e| format!("无法读取文件：{e}"))?;
    if !meta.is_file() {
        return Err("目标不是文件".to_string());
    }
    let ext = ext_lower(p);
    let family = family_for(&ext);
    if !matches!(
        family,
        FileFamily::Image | FileFamily::Pdf | FileFamily::Audio | FileFamily::Video
    ) {
        return Err("不是可预览的媒体文件".to_string());
    }
    if meta.len() > 32 * 1024 * 1024 {
        return Err(format!(
            "文件过大（{:.1} MB），暂不支持内嵌预览",
            meta.len() as f64 / 1_048_576.0
        ));
    }
    let bytes = fs::read(p).map_err(|e| format!("读取文件失败：{e}"))?;
    Ok(tauri::ipc::Response::new(bytes))
}

/* ------------------------------------------------------------------ */
/* Import Claude Code: Sessions metadata from local VS Code            */
/* ------------------------------------------------------------------ */

#[derive(Default)]
struct VsGlobalMeta {
    archived: Vec<String>,
    open_ids: Vec<String>,
    open_titles: Map<String, Value>,
    groups: HashMap<String, Vec<Value>>,
    unread: HashMap<String, Vec<String>>,
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn file_uri_to_path(uri: &str) -> Option<PathBuf> {
    let rest = uri.strip_prefix("file://")?;
    let decoded = percent_decode(rest);
    #[cfg(windows)]
    {
        let raw = decoded.replace('/', "\\");
        if let Some(unc) = raw.strip_prefix("\\\\") {
            return Some(PathBuf::from(format!("\\\\{}", unc)));
        }
        if let Some(stripped) = raw.strip_prefix('\\') {
            // "/C:/Users/..." -> "C:/Users/..."
            if stripped.len() >= 2 && stripped.as_bytes()[1] == b':' {
                return Some(PathBuf::from(stripped));
            }
        }
        Some(PathBuf::from(raw))
    }
    #[cfg(not(windows))]
    {
        let _ = rest;
        Some(PathBuf::from(decoded))
    }
}

fn clean_fs_path(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        if let Some(unc) = stripped.strip_prefix("UNC\\") {
            return format!("\\\\{}", unc);
        }
        return stripped.to_string();
    }
    s
}

pub(crate) fn canonical_dir_clean(p: &Path) -> Option<String> {
    match fs::canonicalize(p) {
        Ok(c) if c.is_dir() => Some(clean_fs_path(&c)),
        _ => None,
    }
}

fn normalize_candidate_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    canonical_dir_clean(Path::new(trimmed))
}

fn open_sqlite_ro(path: &Path) -> Option<Connection> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY
        | OpenFlags::SQLITE_OPEN_NO_MUTEX
        | OpenFlags::SQLITE_OPEN_URI;
    let conn = Connection::open_with_flags(path, flags).ok()?;
    let _ = conn.busy_timeout(Duration::from_millis(450));
    Some(conn)
}

fn sqlite_get(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row(
        "SELECT value FROM ItemTable WHERE lower(key) = lower(?1) LIMIT 1",
        [key],
        |row| {
            let v: SqlValue = row.get(0)?;
            Ok(match v {
                SqlValue::Text(s) => s,
                SqlValue::Blob(b) => String::from_utf8_lossy(&b).to_string(),
                _ => String::new(),
            })
        },
    )
    .optional()
    .ok()
    .flatten()
    .filter(|s| !s.is_empty())
}

fn read_claude_ext_state(conn: &Connection) -> Option<Value> {
    sqlite_get(conn, "Anthropic.claude-code").and_then(|s| serde_json::from_str(&s).ok())
}

fn valid_session_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 90
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == ' ')
}

fn sanitize_groups(v: &Value) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut seen_groups: Vec<String> = Vec::new();
    let mut seen_sessions: Vec<String> = Vec::new();
    let arr = match v.as_array() {
        Some(a) => a,
        None => return out,
    };
    for g in arr.iter().take(30) {
        let id = match g.get("id").and_then(Value::as_str).filter(|s| valid_session_id(s)) {
            Some(s) => s.to_string(),
            None => continue,
        };
        if seen_groups.contains(&id) {
            continue;
        }
        let raw_name = g.get("name").and_then(Value::as_str).unwrap_or("New group");
        let name = truncate_chars(raw_name.trim(), 80);
        let name = if name.is_empty() { "New group".to_string() } else { name };
        let collapsed = g.get("collapsed").and_then(Value::as_bool).unwrap_or(false);
        let mut ids: Vec<Value> = Vec::new();
        if let Some(arr_ids) = g.get("sessionIds").and_then(Value::as_array) {
            for sid in arr_ids {
                if let Some(s) = sid.as_str() {
                    if valid_session_id(s) && !seen_sessions.contains(&s.to_string()) && ids.len() < 500 {
                        seen_sessions.push(s.to_string());
                        ids.push(json!(s));
                    }
                }
            }
        }
        seen_groups.push(id.clone());
        out.push(json!({ "id": id, "name": name, "collapsed": collapsed, "sessionIds": ids }));
    }
    out
}

fn sanitize_id_list(v: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(arr) = v.as_array() {
        for item in arr {
            if let Some(s) = item.as_str() {
                if valid_session_id(s) && !out.contains(&s.to_string()) {
                    out.push(s.to_string());
                }
            }
        }
    }
    out
}

fn read_global_meta(conn: &Connection, gv: &Value, meta: &mut VsGlobalMeta) {
    if let Some(ids) = gv.get("hiddenSessionIds").and_then(Value::as_array) {
        for id in ids {
            if let Some(s) = id.as_str() {
                if valid_session_id(s) && !meta.archived.contains(&s.to_string()) {
                    meta.archived.push(s.to_string());
                }
            }
        }
    }
    if let Some(obj) = gv.as_object() {
        for (k, v) in obj {
            let lower = k.to_lowercase();
            if lower.starts_with("sessiongroups:") {
                meta.groups.insert(lower, sanitize_groups(v));
            } else if lower.starts_with("sessionunread:") {
                meta.unread.insert(lower, sanitize_id_list(v));
            }
        }
    }
    // Some VS Code builds persist extension memento keys as separate rows.
    if let Ok(mut stmt) = conn.prepare(
        "SELECT key, value FROM ItemTable WHERE key LIKE 'sessionGroups:%' OR key LIKE 'sessionUnread:%'",
    ) {
        if let Ok(rows) = stmt.query_map([], |row| {
            let k: String = row.get(0)?;
            let v: SqlValue = row.get(1)?;
            let text = match v {
                SqlValue::Text(s) => s,
                SqlValue::Blob(b) => String::from_utf8_lossy(&b).to_string(),
                _ => String::new(),
            };
            Ok((k, text))
        }) {
            for row in rows.flatten() {
                let (k, text) = row;
                let parsed: Value = match serde_json::from_str(&text) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                let lower = k.to_lowercase();
                if lower.starts_with("sessiongroups:") {
                    meta.groups.insert(lower, sanitize_groups(&parsed));
                } else if lower.starts_with("sessionunread:") {
                    meta.unread.insert(lower, sanitize_id_list(&parsed));
                }
            }
        }
    }
}

fn workspace_file_folders(ws_json_path: &Path) -> Vec<String> {
    let bytes = match fs::read(ws_json_path) {
        Ok(b) if b.len() < 2_000_000 => b,
        _ => return Vec::new(),
    };
    let v: Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let base = ws_json_path.parent().unwrap_or_else(|| Path::new("."));
    let mut out: Vec<String> = Vec::new();
    if let Some(folders) = v.get("folders").and_then(Value::as_array) {
        for folder in folders {
            let cand: Option<PathBuf> = if let Some(uri) = folder.get("uri").and_then(Value::as_str) {
                file_uri_to_path(uri)
            } else if let Some(p) = folder.get("path").and_then(Value::as_str) {
                let pb = PathBuf::from(p);
                Some(if pb.is_absolute() { pb } else { base.join(pb) })
            } else {
                None
            };
            if let Some(c) = cand {
                if let Some(clean) = canonical_dir_clean(&c) {
                    if !out.contains(&clean) {
                        out.push(clean);
                    }
                }
            }
        }
    }
    out
}

fn workspace_dir_candidates(ws_dir: &Path) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let bytes = match fs::read(ws_dir.join("workspace.json")) {
        Ok(b) if b.len() < 512_000 => b,
        _ => return out,
    };
    let v: Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(_) => return out,
    };
    if let Some(folder) = v.get("folder").and_then(Value::as_str) {
        if let Some(p) = file_uri_to_path(folder) {
            if let Some(clean) = canonical_dir_clean(&p) {
                out.push(clean);
            }
        }
    }
    if let Some(ws_file) = v.get("workspace").and_then(Value::as_str) {
        if let Some(p) = file_uri_to_path(ws_file) {
            for f in workspace_file_folders(&p) {
                if !out.contains(&f) {
                    out.push(f);
                }
            }
        }
    }
    out
}

fn count_jsonl_sessions(project_path: &str) -> usize {
    let mut n = 0usize;
    for dir in project_session_dirs(project_path) {
        if let Ok(rd) = fs::read_dir(&dir) {
            for item in rd.flatten() {
                if item.path().extension().and_then(|e| e.to_str()) == Some("jsonl") {
                    n += 1;
                }
            }
        }
    }
    n
}

fn vscode_user_dirs() -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    if let Ok(custom) = env::var("CCS_VSCODE_USER_DIR") {
        let p = PathBuf::from(custom.trim());
        if p.is_dir() {
            out.push(p);
        }
    }
    #[cfg(windows)]
    {
        if let Some(appdata) = env::var_os("APPDATA") {
            let base = PathBuf::from(appdata);
            for name in ["Code", "Code - Insiders", "VSCodium", "Cursor", "Windsurf", "Trae"] {
                let p = base.join(name).join("User");
                if p.join("globalStorage").is_dir() || p.join("workspaceStorage").is_dir() {
                    if !out.iter().any(|x| x == &p) {
                        out.push(p);
                    }
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = env::var_os("HOME") {
            let base = PathBuf::from(home).join("Library").join("Application Support");
            for name in ["Code", "Code - Insiders", "VSCodium", "Cursor"] {
                let p = base.join(name).join("User");
                if p.is_dir() && !out.iter().any(|x| x == &p) {
                    out.push(p);
                }
            }
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(home) = env::var_os("HOME") {
            let base = PathBuf::from(home).join(".config");
            for name in ["Code", "Code - Insiders", "VSCodium", "Cursor"] {
                let p = base.join(name).join("User");
                if p.is_dir() && !out.iter().any(|x| x == &p) {
                    out.push(p);
                }
            }
        }
    }
    out
}

#[tauri::command]
pub fn import_vscode_sessions() -> Value {
    let user_dirs = vscode_user_dirs();
    let mut workspaces: Vec<Value> = Vec::new();
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut user_dir_names: Vec<String> = Vec::new();

    for user_dir in &user_dirs {
        user_dir_names.push(user_dir.to_string_lossy().to_string());
        let gs_dir = user_dir.join("globalStorage");
        let mut meta = VsGlobalMeta::default();

        if let Some(conn) = open_sqlite_ro(&gs_dir.join("state.vscdb")) {
            if let Some(gv) = read_claude_ext_state(&conn) {
                read_global_meta(&conn, &gv, &mut meta);
            }
        }
        // Tabs open at the last VS Code exit (extension-owned JSON file).
        if let Ok(bytes) = fs::read(gs_dir.join("anthropic.claude-code").join("tabs-at-exit.json")) {
            if bytes.len() < 2_000_000 {
                if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
                    if let Some(tabs) = v.get("tabs").and_then(Value::as_array) {
                        for t in tabs {
                            if let Some(sid) = t.get("sessionId").and_then(Value::as_str) {
                                if valid_session_id(sid) {
                                    if !meta.open_ids.contains(&sid.to_string()) {
                                        meta.open_ids.push(sid.to_string());
                                    }
                                    if let Some(title) = t.get("title").and_then(Value::as_str) {
                                        if !title.trim().is_empty() {
                                            meta.open_titles.insert(sid.to_string(), json!(title.trim()));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        let ws_root = user_dir.join("workspaceStorage");
        let rd = match fs::read_dir(&ws_root) {
            Ok(r) => r,
            Err(_) => continue,
        };
        for entry in rd.flatten() {
            let ws_dir = entry.path();
            if !ws_dir.is_dir() {
                continue;
            }
            let conn = match open_sqlite_ro(&ws_dir.join("state.vscdb")) {
                Some(c) => c,
                None => continue,
            };
            let wv = match read_claude_ext_state(&conn) {
                Some(v) => v,
                None => continue,
            };

            // Workspace folders: from workspace.json / .code-workspace first, then
            // the extension's own trustedFolder / startup cwd as fallbacks.
            let mut candidates: Vec<String> = workspace_dir_candidates(&ws_dir);
            let mut raw_variants: Vec<String> = Vec::new();
            for key in ["trustedFolder"] {
                if let Some(s) = wv.get(key).and_then(Value::as_str) {
                    raw_variants.push(s.to_string());
                }
            }
            if let Some(s) = wv.pointer("/storedStartupConfig/cwd").and_then(Value::as_str) {
                raw_variants.push(s.to_string());
            }
            for raw in &raw_variants {
                if let Some(clean) = normalize_candidate_path(raw) {
                    if !candidates.contains(&clean) {
                        candidates.push(clean);
                    }
                }
            }
            if candidates.is_empty() {
                continue;
            }
            let root = candidates[0].clone();
            let scope_key = root.replace('\\', "/").to_lowercase();

            // Open tabs recorded in this workspace's state.
            let mut open_ids: Vec<String> = meta.open_ids.clone();
            let mut open_titles: Map<String, Value> = meta.open_titles.clone();
            if let Some(ids) = wv.get("panelSessionIds").and_then(Value::as_array) {
                for id in ids {
                    if let Some(s) = id.as_str() {
                        if valid_session_id(s) && !open_ids.contains(&s.to_string()) {
                            open_ids.push(s.to_string());
                        }
                    }
                }
            }
            if let Some(tabs) = wv.get("panelTabSessions").and_then(Value::as_array) {
                for t in tabs {
                    if let Some(sid) = t.get("sessionId").and_then(Value::as_str) {
                        if valid_session_id(sid) {
                            if !open_ids.contains(&sid.to_string()) {
                                open_ids.push(sid.to_string());
                            }
                            if let Some(title) = t.get("title").and_then(Value::as_str) {
                                if !title.trim().is_empty() {
                                    open_titles.insert(sid.to_string(), json!(title.trim()));
                                }
                            }
                        }
                    }
                }
            }

            // Groups & unread lists are keyed by the extension's session-list scope
            // root (usually the first workspace folder, in whichever casing the
            // extension saw it).
            let mut root_variants: Vec<String> = Vec::new();
            for raw in raw_variants.iter().map(|s| s.as_str()).chain(std::iter::once(root.as_str())) {
                let t = raw.trim().trim_end_matches(['/', '\\']).to_string();
                if t.is_empty() {
                    continue;
                }
                for v in [
                    t.clone(),
                    t.to_lowercase(),
                    t.replace('\\', "/").to_lowercase(),
                ] {
                    if !root_variants.contains(&v) {
                        root_variants.push(v);
                    }
                }
            }
            let mut groups: Vec<Value> = Vec::new();
            let mut unread: Vec<String> = Vec::new();
            for v in &root_variants {
                if groups.is_empty() {
                    if let Some(g) = meta.groups.get(&format!("sessiongroups:{}", v.to_lowercase())) {
                        groups = g.clone();
                    }
                }
                if unread.is_empty() {
                    if let Some(u) = meta.unread.get(&format!("sessionunread:{}", v.to_lowercase())) {
                        unread = u.clone();
                    }
                }
            }

            let record = json!({
                "root": root,
                "folders": candidates,
                "scopeKey": scope_key,
                "sessionCount": count_jsonl_sessions(&root),
                "openIds": open_ids,
                "openTitles": open_titles,
                "unreadIds": unread,
                "groups": groups
            });
            if let Some(&idx) = seen.get(&scope_key) {
                // Merge duplicate workspace records (same folder seen via different VS Code profiles).
                if let Some(existing) = workspaces.get_mut(idx) {
                    if let Some(arr) = record.get("openIds").and_then(Value::as_array) {
                        let mut merged = existing.get("openIds").and_then(Value::as_array).cloned().unwrap_or_default();
                        for id in arr {
                            if !merged.contains(id) {
                                merged.push(id.clone());
                            }
                        }
                        existing["openIds"] = Value::Array(merged);
                    }
                    if let Some(obj) = record.get("openTitles").and_then(Value::as_object) {
                        if let Some(target) = existing.get_mut("openTitles").and_then(Value::as_object_mut) {
                            for (k, v) in obj {
                                target.entry(k.clone()).or_insert_with(|| v.clone());
                            }
                        }
                    }
                    if existing.get("groups").and_then(Value::as_array).map(|a| a.is_empty()).unwrap_or(true) {
                        existing["groups"] = record["groups"].clone();
                    }
                    let prev_count = existing.get("sessionCount").and_then(Value::as_u64).unwrap_or(0);
                    let new_count = record.get("sessionCount").and_then(Value::as_u64).unwrap_or(0);
                    if new_count > prev_count {
                        existing["sessionCount"] = json!(new_count);
                    }
                }
            } else {
                seen.insert(scope_key, workspaces.len());
                workspaces.push(record);
            }
        }
    }

    // archived ids are global to the extension (one list across all workspaces)
    let mut archived: Vec<String> = Vec::new();
    for user_dir in &user_dirs {
        let gs_dir = user_dir.join("globalStorage");
        if let Some(conn) = open_sqlite_ro(&gs_dir.join("state.vscdb")) {
            if let Some(gv) = read_claude_ext_state(&conn) {
                if let Some(ids) = gv.get("hiddenSessionIds").and_then(Value::as_array) {
                    for id in ids {
                        if let Some(s) = id.as_str() {
                            if valid_session_id(s) && !archived.contains(&s.to_string()) {
                                archived.push(s.to_string());
                            }
                        }
                    }
                }
            }
        }
    }

    // Sort workspaces by session count so the caller can pick the richest one first.
    workspaces.sort_by(|a, b| {
        b.get("sessionCount")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            .cmp(&a.get("sessionCount").and_then(Value::as_u64).unwrap_or(0))
    });

    json!({
        "found": !workspaces.is_empty(),
        "userDirs": user_dir_names,
        "workspaces": workspaces,
        "archivedIds": archived,
        "scannedAt": SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
    })
}

/* ------------------------------------------------------------------ */
/* Scan local sessions for selective import                            */
/* ------------------------------------------------------------------ */

#[tauri::command]
pub async fn scan_local_sessions(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || scan_local(&app))
        .await.map_err(|e| e.to_string())
}

fn scan_local(app: &AppHandle) -> Value {
    // VS Code metadata (archived / open / unread / groups / tab titles) comes along
    // so that importing a scanned session can carry those hints over as well.
    let vscode = import_vscode_sessions();
    let mut root_by_encoded: HashMap<String, String> = HashMap::new();
    if let Some(workspaces) = vscode.get("workspaces").and_then(Value::as_array) {
        for ws in workspaces {
            let root = match ws.get("root").and_then(Value::as_str) {
                Some(r) if !r.is_empty() => r.to_string(),
                _ => continue,
            };
            let mut roots = vec![root.clone()];
            if let Some(folders) = ws.get("folders").and_then(Value::as_array) {
                for f in folders {
                    if let Some(s) = f.as_str() {
                        if !s.is_empty() {
                            roots.push(s.to_string());
                        }
                    }
                }
            }
            for r in roots {
                for dir in project_session_dirs(&r) {
                    if let Some(name) = dir.file_name().and_then(|n| n.to_str()) {
                        root_by_encoded.entry(name.to_lowercase()).or_insert_with(|| root.clone());
                    }
                }
            }
        }
    }

    let mut sessions: Vec<Value> = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut total_files: usize = 0;

    if let Some(config_dir) = claude_config_dir() {
        let projects = config_dir.join("projects");
        let mut project_dirs: Vec<PathBuf> = Vec::new();
        if let Ok(rd) = fs::read_dir(&projects) {
            for entry in rd.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    project_dirs.push(p);
                }
            }
        }
        project_dirs.sort();
        for dir in project_dirs {
            let encoded = match dir.file_name().and_then(|n| n.to_str()) {
                Some(n) => n.to_string(),
                None => continue,
            };
            let rd = match fs::read_dir(&dir) {
                Ok(r) => r,
                Err(_) => continue,
            };
            let mut files: Vec<PathBuf> = rd
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("jsonl"))
                .collect();
            files.sort();
            for path in files {
                total_files += 1;
                let summary = summarize_session_file(&path);
                if summary.is_null() {
                    continue;
                }
                let id = match summary.get("id").and_then(Value::as_str) {
                    Some(s) if !s.is_empty() && valid_session_id(s) => s.to_string(),
                    _ => continue,
                };
                if !seen_ids.insert(id.clone()) {
                    continue;
                }
                let cwd_clean = summary
                    .get("cwd")
                    .and_then(Value::as_str)
                    .and_then(|raw| canonical_dir_clean(Path::new(raw)));
                let project_path = cwd_clean
                    .clone()
                    .or_else(|| root_by_encoded.get(&encoded.to_lowercase()).cloned())
                    .unwrap_or_default();
                let project_name = if project_path.is_empty() {
                    encoded.clone()
                } else {
                    Path::new(&project_path)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or(&project_path)
                        .to_string()
                };
                sessions.push(json!({
                    "id": id,
                    "source": "claude",
                    "title": summary.get("title").cloned().unwrap_or(json!("新会话")),
                    "mtime": summary.get("mtime").cloned().unwrap_or(json!(0)),
                    "size": summary.get("size").cloned().unwrap_or(json!(0)),
                    "gitBranch": summary.get("gitBranch").cloned().unwrap_or(Value::Null),
                    "projectPath": project_path,
                    "projectName": project_name,
                    "encodedProject": encoded,
                }));
            }
        }
    }

    if let Ok(db) = crate::history::History::open(app) {
        let before = sessions.len();
        let _ = db.list(None, &mut sessions);
        total_files += sessions.len() - before;
    }
    total_files += crate::codex_sessions::scan(&mut sessions);
    sessions.sort_by_key(|s| std::cmp::Reverse(s["mtime"].as_i64()));
    // Keep payload bounded for very large histories on disk.
    if sessions.len() > 4000 {
        sessions.truncate(4000);
    }

    json!({
        "sessions": sessions,
        "vscode": vscode,
        "scannedAt": SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0),
        "totalFiles": total_files
    })
}

/* ------------------------------------------------------------------ */
/* File tree operations (delete / copy / paste / rename) + md editing  */
/* ------------------------------------------------------------------ */

fn fs_op_clean(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        if let Some(unc) = stripped.strip_prefix("UNC\\") {
            return format!("\\\\{}", unc);
        }
        return stripped.to_string();
    }
    s
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("创建目录失败：{e}"))?;
    let rd = fs::read_dir(src).map_err(|e| format!("读取目录失败：{e}"))?;
    for item in rd {
        let item = item.map_err(|e| e.to_string())?;
        let name = item.file_name();
        let from = item.path();
        let to = dst.join(&name);
        let ft = item.file_type().map_err(|e| e.to_string())?;
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else {
            fs::copy(&from, &to).map_err(|e| format!("复制文件 {} 失败：{e}", name.to_string_lossy()))?;
        }
    }
    Ok(())
}

fn unique_dest_path(dest_dir: &Path, name: &std::ffi::OsStr, is_dir: bool) -> PathBuf {
    let candidate = dest_dir.join(name);
    if !candidate.exists() {
        return candidate;
    }
    let name_str = name.to_string_lossy().to_string();
    let (stem, ext) = if is_dir {
        (name_str.clone(), String::new())
    } else if let Some(pos) = name_str.rfind('.') {
        if pos > 0 {
            (name_str[..pos].to_string(), name_str[pos..].to_string())
        } else {
            (name_str.clone(), String::new())
        }
    } else {
        (name_str.clone(), String::new())
    };
    for i in 1..1000 {
        let candidate_name = if ext.is_empty() {
            format!("{stem} ({i})")
        } else {
            format!("{stem} ({i}){ext}")
        };
        let cand = dest_dir.join(&candidate_name);
        if !cand.exists() {
            return cand;
        }
    }
    dest_dir.join(format!("{stem} ({})", std::process::id()))
}

#[tauri::command]
pub fn fs_delete(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    let meta = fs::symlink_metadata(p).map_err(|e| format!("无法访问目标：{e}"))?;
    if p.parent().is_none() {
        return Err("拒绝删除根目录".to_string());
    }
    if meta.file_type().is_symlink() || meta.is_file() {
        fs::remove_file(p).map_err(|e| format!("删除失败：{e}"))?;
    } else if meta.is_dir() {
        fs::remove_dir_all(p).map_err(|e| format!("删除文件夹失败：{e}"))?;
    } else {
        return Err("不支持的文件类型".to_string());
    }
    Ok(())
}

#[tauri::command]
pub fn fs_paste(source: String, dest_dir: String, cut: bool) -> Result<String, String> {
    let src = Path::new(&source);
    let src_meta = fs::symlink_metadata(src).map_err(|e| format!("无法访问源文件：{e}"))?;
    let dest = Path::new(&dest_dir);
    if !dest.is_dir() {
        return Err("粘贴目标不是文件夹".to_string());
    }
    let src_canon = fs::canonicalize(src).map_err(|e| format!("无法定位源路径：{e}"))?;
    let dest_canon = fs::canonicalize(dest).map_err(|e| format!("无法定位目标目录：{e}"))?;
    if src_meta.is_dir() && dest_canon.starts_with(&src_canon) {
        return Err("不能将文件夹复制或移动到其自身内部".to_string());
    }
    let is_dir = src_meta.is_dir();
    let name = src
        .file_name()
        .ok_or_else(|| "无法获取源名称".to_string())?
        .to_os_string();
    if cut && src_canon.parent() == Some(dest_canon.as_path()) {
        // 剪切到原目录：不做任何事
        return Ok(fs_op_clean(src));
    }
    let target = unique_dest_path(dest, &name, is_dir);
    if cut {
        if fs::rename(src, &target).is_err() {
            if is_dir {
                copy_dir_recursive(src, &target)?;
                fs::remove_dir_all(src).map_err(|e| format!("移动后删除源目录失败：{e}"))?;
            } else {
                fs::copy(src, &target).map_err(|e| format!("移动文件失败：{e}"))?;
                fs::remove_file(src).map_err(|e| format!("移动后删除源文件失败：{e}"))?;
            }
        }
    } else if is_dir {
        copy_dir_recursive(src, &target)?;
    } else {
        fs::copy(src, &target).map_err(|e| format!("复制文件失败：{e}"))?;
    }
    Ok(fs_op_clean(&target))
}

#[tauri::command]
pub fn fs_rename(path: String, new_name: String) -> Result<String, String> {
    let src = Path::new(&path);
    let name = new_name.trim();
    if name.is_empty() {
        return Err("名称不能为空".to_string());
    }
    if name == "." || name == ".." || name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|']) || name.ends_with('.') || name.ends_with(' ') {
        return Err("名称包含不允许的字符".to_string());
    }
    let parent = src.parent().ok_or_else(|| "无法重命名根目录".to_string())?;
    let target = parent.join(name);
    if target == src {
        return Ok(fs_op_clean(src));
    }
    if target.exists() {
        return Err(format!("同目录下已存在“{name}”"));
    }
    fs::rename(src, &target).map_err(|e| format!("重命名失败：{e}"))?;
    Ok(fs_op_clean(&target))
}

#[tauri::command]
pub fn write_text_file(path: String, content: String, original: String) -> Result<Value, String> {
    // Replace the target of a symlink, leaving the link itself intact.
    let p = fs::canonicalize(&path).map_err(|e| format!("无法访问文件：{e}"))?;
    let meta = fs::metadata(&p).map_err(|e| format!("无法访问文件：{e}"))?;
    if !meta.is_file() {
        return Err("目标不是文件".to_string());
    }
    if meta.permissions().readonly() {
        return Err("文件为只读，无法保存".to_string());
    }
    if content.len() > 8 * 1024 * 1024 {
        return Err("文件过大（超过 8 MB），暂不支持在应用内编辑".to_string());
    }
    // Never truncate an existing sibling or fall back to a partial in-place write.
    let mut tmp = tempfile::NamedTempFile::new_in(p.parent().ok_or("无效文件路径")?)
        .map_err(|e| format!("创建临时文件失败：{e}"))?;
    tmp.write_all(content.as_bytes()).map_err(|e| format!("写入文件失败：{e}"))?;
    #[cfg(unix)]
    tmp.as_file().set_permissions(meta.permissions()).map_err(|e| format!("保留权限失败：{e}"))?;
    let mut current = Vec::new();
    File::open(&p)
        .and_then(|f| f.take(original.len() as u64 + 1).read_to_end(&mut current))
        .map_err(|e| format!("核对原文件失败：{e}"))?;
    if current != original.as_bytes() {
        return Err("磁盘内容与预览不一致，请先保留修改并重新读取文件".into());
    }
    tmp.persist(&p).map_err(|e| format!("替换文件失败：{e}"))?;
    Ok(json!({ "path": path, "size": content.len() }))
}

#[test]
fn dotenv_edits_preserve_bytes_and_reject_stale_previews() {
    let dir = tempfile::tempdir().unwrap();
    let sibling = dir.path().join(".env.txt.tmp");
    fs::write(&sibling, "unrelated").unwrap();
    for name in [".env", ".env.local", ".env.production.local", ".env.example"] {
        let path = dir.path().join(name).to_string_lossy().into_owned();
        let original = "\u{feff}# 配置\r\nKEY=\"a=b # c\"\r\nEMPTY=\r\n";
        fs::write(&path, original).unwrap();
        let data = read_file_preview(path.clone(), None).unwrap();
        assert_eq!(data["kind"], "code");
        assert_eq!(data["text"], original);
        let changed = original.replace("EMPTY=", "EMPTY=中文");
        let saved = write_text_file(path.clone(), changed.clone(), original.into()).unwrap();
        assert_eq!(saved["size"], changed.len());
        assert_eq!(fs::read(&path).unwrap(), changed.as_bytes());
        assert!(write_text_file(path.clone(), "stale".into(), original.into()).is_err());
        assert_eq!(fs::read(&path).unwrap(), changed.as_bytes());
    }
    assert_eq!(fs::read_to_string(sibling).unwrap(), "unrelated");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 5);
}

/// Opens Windows Explorer at `path`: a folder is opened itself; a file is shown selected in its folder.
#[tauri::command]
pub fn reveal_in_explorer(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    let meta = fs::metadata(p).map_err(|e| format!("路径不存在：{e}"))?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = std::process::Command::new("explorer.exe");
        if meta.is_dir() {
            cmd.arg(p);
        } else {
            // explorer takes the path to select as one quoted argument after `/select,`.
            cmd.raw_arg(format!("/select,\"{}\"", p.display()));
        }
        cmd.spawn()
            .map_err(|e| format!("无法打开文件资源管理器：{e}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (meta, p);
        Err("仅在 Windows 上支持在文件资源管理器中显示".to_string())
    }
}

/// Opens a file or folder with the system default program: a folder in Explorer, an `.exe` by
/// running it (e.g. the downloaded update installer), anything else with its associated app.
///
/// Done in Rust rather than through the opener plugin's `open_path` IPC: that command only allows
/// paths inside its capability scope, which by default is empty, so the downloaded installer under
/// the app's local data folder (`…\AppData\Local\com.claudecodestudio.app\updates\…`) was refused
/// with "Not allowed to open path". The path has to exist; no other restriction applies.
#[tauri::command]
pub fn open_external_path(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    fs::metadata(p).map_err(|e| format!("路径不存在：{e}"))?;
    tauri_plugin_opener::open_path(p, None::<&str>).map_err(|e| format!("无法打开：{e}"))
}

/* ------------------------------------------------------------------ */
/* File-reference lookup + HUD environment counts                      */
/* ------------------------------------------------------------------ */

/// 一次 IPC 批量判断路径是否存在（会话里的相对链接解析时用来筛选候选位置）。
#[tauri::command]
pub fn paths_exist(paths: Vec<String>) -> Vec<bool> {
    paths
        .iter()
        .take(64)
        .map(|p| !p.is_empty() && Path::new(p).exists())
        .collect()
}

const MAX_RULE_ENTRIES: usize = 10_000;
const MAX_RULE_DIRS: usize = 1_000;

/// 递归统计目录下的 `.md` 规则文件数量，对符号链接和目录数量设上限，避免规则目录过大时卡住。
fn count_rule_files(dir: &Path, entries: &mut usize, dirs: &mut usize) -> usize {
    let rd = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(_) => return 0,
    };
    *dirs += 1;
    let mut count = 0usize;
    let mut children: Vec<PathBuf> = Vec::new();
    for entry in rd.flatten() {
        *entries += 1;
        if *entries > MAX_RULE_ENTRIES {
            break;
        }
        let ft = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => continue,
        };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            children.push(entry.path());
        } else if ft.is_file()
            && entry.file_name().to_string_lossy().to_ascii_lowercase().ends_with(".md")
        {
            count += 1;
        }
    }
    for child in children {
        if *dirs >= MAX_RULE_DIRS {
            break;
        }
        count += count_rule_files(&child, entries, dirs);
    }
    count
}

/// 只统计 `hooks` 下的事件名数量；其它配置内容（可能含密钥）既不解析也不返回。
fn count_hook_events(path: &Path) -> usize {
    let Ok(text) = fs::read_to_string(path) else {
        return 0;
    };
    if text.len() > 1_000_000 {
        return 0;
    }
    match serde_json::from_str::<Value>(&text) {
        Ok(v) => v
            .get("hooks")
            .and_then(Value::as_object)
            .map(|m| m.len())
            .unwrap_or(0),
        Err(_) => 0,
    }
}

/// HUD「环境」段的数据：当前项目加载了多少 CLAUDE.md、规则与钩子。只返回计数。
#[tauri::command]
pub fn hud_config_counts(project_path: String) -> Result<Value, String> {
    let raw = project_path.trim();
    let project = Path::new(raw);
    if raw.is_empty() || !project.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let claude = claude_config_dir();
    let claude_md = usize::from(
        claude
            .as_ref()
            .is_some_and(|d| d.join("CLAUDE.md").is_file()),
    ) + [
            project.join("CLAUDE.md"),
            project.join("CLAUDE.local.md"),
            project.join(".claude").join("CLAUDE.md"),
            project.join(".claude").join("CLAUDE.local.md"),
        ]
        .iter()
        .filter(|p| p.is_file())
        .count();
    let mut entries = 0usize;
    let mut dirs = 0usize;
    let mut rules = 0usize;
    if let Some(d) = claude.as_ref().map(|d| d.join("rules")) {
        rules += count_rule_files(&d, &mut entries, &mut dirs);
    }
    rules += count_rule_files(&project.join(".claude").join("rules"), &mut entries, &mut dirs);
    let hooks = claude
        .as_ref()
        .map(|d| count_hook_events(&d.join("settings.json")))
        .unwrap_or(0)
        + count_hook_events(&project.join(".claude").join("settings.json"))
        + count_hook_events(&project.join(".claude").join("settings.local.json"));
    Ok(json!({
        "claudeMd": claude_md,
        "rules": rules,
        "hooks": hooks
    }))
}

/* ------------------------------------------------------------------ */
/* Forking a session transcript (rewind / fork)                        */
/* ------------------------------------------------------------------ */

fn valid_fork_id(s: &str) -> bool {
    let n = s.len();
    (8..=64).contains(&n) && s.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

/// Text of a transcript line that is a real user prompt (not a tool result, meta note or sidechain).
fn prompt_line_text(v: &Value) -> Option<String> {
    if v.get("type").and_then(Value::as_str) != Some("user") {
        return None;
    }
    if v.get("isSidechain").and_then(Value::as_bool) == Some(true)
        || v.get("isMeta").and_then(Value::as_bool) == Some(true)
    {
        return None;
    }
    if v.get("origin").and_then(|o| o.get("kind")).and_then(Value::as_str) == Some("task-notification") {
        return None;
    }
    let content = v.get("message")?.get("content")?;
    match content {
        Value::String(s) => Some(s.clone()),
        Value::Array(arr) => {
            if arr.iter().any(|b| b.get("type").and_then(Value::as_str) == Some("tool_result")) {
                return None;
            }
            let text: Vec<&str> = arr
                .iter()
                .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .collect();
            if text.is_empty() {
                None
            } else {
                Some(text.join("\n"))
            }
        }
        _ => None,
    }
}

pub(crate) fn line_time_ms(v: &Value) -> Option<i64> {
    let s = v.get("timestamp").and_then(Value::as_str)?;
    chrono_parse_ms(s)
}

/// Parse an ISO-8601 UTC timestamp such as `2026-12-25T03:39:39.702Z` into epoch milliseconds.
fn chrono_parse_ms(s: &str) -> Option<i64> {
    // YYYY-MM-DDTHH:MM:SS(.fff)?Z
    let b = s.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let num = |a: usize, len: usize| -> Option<i64> { s.get(a..a + len)?.parse::<i64>().ok() };
    let (y, mo, d) = (num(0, 4)?, num(5, 2)?, num(8, 2)?);
    let (h, mi, se) = (num(11, 2)?, num(14, 2)?, num(17, 2)?);
    // Days since 1970-01-01 (civil algorithm).
    let y2 = if mo <= 2 { y - 1 } else { y };
    let era = if y2 >= 0 { y2 } else { y2 - 399 } / 400;
    let yoe = y2 - era * 400;
    let doy = (153 * (if mo > 2 { mo - 3 } else { mo + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    let mut ms = ((days * 24 + h) * 60 + mi) * 60_000 + se * 1000;
    if b.get(19) == Some(&b'.') {
        let mut frac = 0i64;
        let mut mul = 100i64;
        for &c in &b[20..] {
            if c.is_ascii_digit() && mul > 0 {
                frac += (c - b'0') as i64 * mul;
                mul /= 10;
            } else {
                break;
            }
        }
        ms += frac;
    }
    Some(ms)
}

/// Copy a session's transcript into a new session id, optionally cut at one of its user prompts.
/// Lines are kept from the start through the chosen prompt, so the fork reopens the conversation
/// as it stood when that message was sent; the original transcript is not touched.
#[tauri::command]
pub fn fork_session_transcript(
    app: AppHandle,
    project_path: String,
    session_id: String,
    new_session_id: String,
    target_uuid: Option<String>,
    target_text: Option<String>,
    target_time_ms: Option<i64>,
    allow_partial: Option<bool>,
) -> Result<Value, String> {
    if session_id.is_empty() || session_id.len() > 80 || !session_id.chars().all(|c| c.is_ascii_hexdigit() || c == '-' || c == '_') {
        return Err("无效的会话 ID".to_string());
    }
    if !valid_fork_id(&new_session_id) {
        return Err("无效的新会话 ID".to_string());
    }
    let mut db = crate::history::History::open(&app)?;
    if let Some((cwd, _)) = db.metadata(&session_id, &project_path)? {
        // A fork must never resume or mutate the source thread.
        let mut history = load_history(&db, &project_path, &session_id)?;
        if history["truncated"] == true && allow_partial != Some(true) {
            return Err("HISTORY_WINDOW_EXCEEDED".into());
        }
        let events = history["events"].as_array_mut().ok_or("无法读取会话")?;
        if let Some(id) = target_uuid {
            let index = events.iter().position(|e| e["uuid"] == id).ok_or("找不到要回退的消息")?;
            events.truncate(index + 1);
        } else if target_text.is_some() || target_time_ms.is_some() {
            return Err("无法定位要回退的消息".into());
        }
        events.retain(|e| e["type"] != "codex_usage");
        for event in events.iter_mut() { event["provider"] = json!("snapshot"); }
        db.begin(&new_session_id, &project_path, &cwd, "分叉会话", None, events)?;
        return Ok(json!({"sessionId":new_session_id,"lines":events.len()}));
    }
    let src = find_session_file(&project_path, &session_id)
        .ok_or_else(|| "找不到该会话的本地记录，无法分叉（会话需至少完成一轮对话）".to_string())?;
    let text = fs::read_to_string(&src).map_err(|e| format!("读取会话记录失败：{e}"))?;
    let mut lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    let target_uuid = target_uuid.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let target_text = target_text.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let had_target = target_uuid.is_some() || target_text.is_some();

    // Decide where to cut: by uuid when given, otherwise the prompt with the same text nearest in time.
    let mut cut: Option<usize> = None;
    if let Some(uuid) = target_uuid {
        for (i, line) in lines.iter().enumerate() {
            if let Ok(v) = serde_json::from_str::<Value>(line) {
                let is_user = v.get("type").and_then(Value::as_str) == Some("user");
                let side = v.get("isSidechain").and_then(Value::as_bool) == Some(true);
                if is_user && !side && v.get("uuid").and_then(Value::as_str) == Some(uuid) {
                    cut = Some(i);
                }
            }
        }
    }
    if cut.is_none() {
        if let Some(want) = target_text {
            let mut best: Option<(i64, usize)> = None;
            for (i, line) in lines.iter().enumerate() {
                let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
                let Some(prompt) = prompt_line_text(&v) else { continue };
                if prompt.trim() != want {
                    continue;
                }
                let diff = match (line_time_ms(&v), target_time_ms) {
                    (Some(a), Some(b)) => (a - b).abs(),
                    _ => i64::MAX / 2,
                };
                if best.map_or(true, |(d, _)| diff < d) {
                    best = Some((diff, i));
                }
            }
            cut = best.map(|(_, i)| i);
        }
    }
    if had_target && cut.is_none() {
        return Err("在会话记录里找不到这条消息（可能还没有写入记录），无法回退到它".to_string());
    }
    if let Some(i) = cut {
        lines.truncate(i + 1);
    }
    if lines.is_empty() {
        return Err("该会话还没有可保留的对话内容".to_string());
    }
    let old_field = format!("\"sessionId\":\"{}\"", session_id);
    let new_field = format!("\"sessionId\":\"{}\"", new_session_id);
    let mut out = String::with_capacity(text.len().min(4 * 1024 * 1024));
    for line in &lines {
        out.push_str(&line.replace(&old_field, &new_field));
        out.push('\n');
    }
    let dest = src.with_file_name(format!("{new_session_id}.jsonl"));
    if dest.exists() {
        return Err("目标会话文件已存在".to_string());
    }
    let tmp = src.with_file_name(format!("{new_session_id}.jsonl.tmp"));
    fs::write(&tmp, out.as_bytes()).map_err(|e| format!("写入分叉会话失败：{e}"))?;
    fs::rename(&tmp, &dest).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("写入分叉会话失败：{e}")
    })?;
    Ok(json!({ "sessionId": new_session_id, "path": dest.to_string_lossy(), "lines": lines.len() }))
}
