//! Scan and import native Codex rollouts read-only. Permanent deletion is explicit.
use crate::{fsops, history::History};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use tauri::AppHandle;

pub(crate) fn home() -> Option<PathBuf> {
    std::env::var_os("CODEX_HOME")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::home_dir().map(|p| p.join(".codex")))
}

/// Return local Markdown prompt templates and skill names, never execute their contents.
#[tauri::command]
pub async fn codex_macros(cwd: String) -> Result<Vec<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut items = Vec::new();
        let Some(root) = home() else { return items };
        let mut dirs = vec![Path::new(&cwd).join(".agents/skills"), root.join("skills")];
        if let Some(user) = std::env::home_dir() {
            dirs.push(user.join(".agents/skills"));
        }
        let mut seen = HashSet::new();
        for dir in dirs {
            let Ok(entries) = fs::read_dir(dir) else { continue };
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if !name.starts_with('.') && !name.contains(char::is_whitespace)
                    && entry.path().join("SKILL.md").is_file() && seen.insert(name.clone()) {
                    items.push(json!({"name":name, "kind":"skill"}));
                }
            }
        }
        if let Ok(entries) = fs::read_dir(root.join("prompts")) {
            for entry in entries.flatten() {
                let path = entry.path();
                if !entry.file_type().is_ok_and(|t|t.is_file()) || path.extension().is_none_or(|ext|ext!="md")
                    || !entry.metadata().is_ok_and(|m|m.len()<=128*1024) {continue}
                let Some(name) = path.file_stem().and_then(|s|s.to_str()) else {continue};
                if name.contains(char::is_whitespace) || name.starts_with('.') {continue}
                if let Ok(template) = fs::read_to_string(path.as_path()) {
                    items.push(json!({"name":format!("prompts:{name}"),"kind":"prompt","template":template}));
                }
            }
        }
        items
    }).await.map_err(|e|e.to_string())
}

// A rollout may contain multi-MB images and tool results. Bound each line even
// when a writer crashes partway through an attachment.
fn lines(reader: impl Read, mut visit: impl FnMut(&[u8]) -> bool) -> io::Result<()> {
    const MAX_LINE: u64 = 8 * 1024 * 1024;
    let mut reader = BufReader::new(reader);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let n = reader.by_ref().take(MAX_LINE).read_until(b'\n', &mut buf)?;
        if n == 0 {
            break;
        }
        if n as u64 == MAX_LINE && !buf.ends_with(b"\n") {
            reader.skip_until(b'\n')?;
            continue;
        }
        if !visit(&buf) {
            break;
        }
    }
    Ok(())
}

fn titles(home: &Path) -> HashMap<String, String> {
    let mut names = HashMap::new();
    if let Ok(file) = File::open(home.join("session_index.jsonl")) {
        let _ = lines(file, |line| {
            if let Ok(row) = serde_json::from_slice::<Value>(line) {
                if let (Some(id), Some(title)) = (row["id"].as_str(), row["thread_name"].as_str()) {
                    if !title.trim().is_empty() {
                        names.insert(id.to_owned(), fsops::clean_title_text(title, 120));
                    }
                }
            }
            true
        });
    }
    names
}

struct Rollout {
    path: PathBuf,
    id: String,
    project: String,
    title: String,
    size: u64,
    modified: i64,
    archived: bool,
}

fn summary(
    path: PathBuf,
    archived: bool,
    names: &HashMap<String, String>,
    only_id: Option<&str>,
) -> io::Result<Option<Rollout>> {
    let file = File::open(&path)?;
    let meta = file.metadata()?;
    let mut result: Option<Rollout> = None;
    // Only sample the start when the native title index has no entry.
    lines(file.take(512 * 1024), |line| {
        let Ok(v) = serde_json::from_slice::<Value>(line) else {
            return true;
        };
        if let Some(row) = &mut result {
            if let Some(("user", text, _)) = message(&v) {
                row.title = fsops::clean_title_text(&text, 120);
                return false;
            }
        } else if v["type"] == "session_meta" {
            let p = &v["payload"];
            let Some(id) = p["id"].as_str() else {
                return false;
            };
            if only_id.is_some_and(|wanted| wanted != id)
                || id.len() != 36
                || !id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
                || p["source"].get("subagent").is_some()
                || p["source"] == "subagent"
            {
                return false;
            }
            let cwd = Path::new(p["cwd"].as_str().unwrap_or_default());
            let project = if cwd.is_absolute() {
                fsops::canonical_dir_clean(cwd)
            } else {
                None
            };
            let title = names
                .get(id)
                .cloned()
                .unwrap_or_else(|| format!("Codex 会话 {}", &id[..8]));
            let need_title = only_id.is_none() && !names.contains_key(id);
            result = Some(Rollout {
                path: path.clone(),
                id: id.into(),
                project: project.unwrap_or_default(),
                title,
                size: meta.len(),
                modified: meta.modified().map(fsops::now_ms).unwrap_or_default(),
                archived,
            });
            return need_title;
        }
        true
    })?;
    Ok(result)
}

fn visit_rollouts(
    home: &Path,
    only_id: Option<&str>,
    mut visit: impl FnMut(Rollout),
) -> Result<(), String> {
    let names = if only_id.is_some() { HashMap::new() } else { titles(home) };
    for (dir, archived) in [("sessions", false), ("archived_sessions", true)] {
        let mut pending = vec![home.join(dir)];
        while let Some(dir) = pending.pop() {
            let entries = match fs::read_dir(&dir) {
                Ok(entries) => entries,
                Err(e) if only_id.is_some() && e.kind() != io::ErrorKind::NotFound => {
                    return Err(format!("无法读取 Codex 会话目录：{e}"));
                }
                Err(_) => continue,
            };
            for entry in entries.flatten() {
                let Ok(kind) = entry.file_type() else {
                    continue;
                };
                let path = entry.path();
                if kind.is_dir() {
                    pending.push(path);
                } else if kind.is_file() && path.extension().is_some_and(|ext| ext == "jsonl") {
                    match summary(path, archived, &names, only_id) {
                        Ok(Some(row)) => visit(row),
                        Err(e) if only_id.is_some() && e.kind() != io::ErrorKind::NotFound => {
                            return Err(format!("无法核对 Codex 会话记录：{e}"));
                        }
                        _ => {}
                    }
                }
            }
        }
    }
    Ok(())
}

fn discover(home: &Path) -> HashMap<String, Rollout> {
    let mut found = HashMap::new();
    let _ = visit_rollouts(home, None, |row| {
        found.entry(row.id.clone()).or_insert(row);
    });
    found
}

pub(crate) fn deletion_files(home: &Path, thread: &str, cwd: &str) -> Result<Vec<PathBuf>, String> {
    // The thread id comes from Studio's database, never from a client-supplied path.
    // A duplicate in archived_sessions must not reappear in a later scan.
    let mut matches = Vec::new();
    visit_rollouts(home, Some(thread), |row| matches.push(row))?;
    let mut files = Vec::new();
    for row in matches {
        let expected = fs::canonicalize(cwd).map_err(|e| format!("无法核对 Codex 工作目录：{e}"))?;
        if fs::canonicalize(&row.project).ok().as_ref() != Some(&expected) {
            return Err("Codex 线程的工作目录不匹配，已取消删除".into());
        }
        fsops::check_session_file(home, &row.path)?;
        files.push(row.path);
    }
    Ok(files)
}

pub fn scan(sessions: &mut Vec<Value>) -> usize {
    let Some(dir) = home() else { return 0 };
    add_to_scan(sessions, discover(&dir))
}

fn add_to_scan(sessions: &mut Vec<Value>, rows: HashMap<String, Rollout>) -> usize {
    // Studio-created threads use a separate Studio id. Match both identities.
    let known: HashSet<String> = sessions
        .iter()
        .flat_map(|s| [s["id"].as_str(), s["threadId"].as_str()])
        .flatten()
        .map(str::to_owned)
        .collect();
    let count = rows.len();
    for row in rows.into_values() {
        if known.contains(&row.id) {
            continue;
        }
        let project_name = Path::new(&row.project)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&row.project);
        sessions.push(json!({
            "source":"codex","nativeCodex":true,"codexArchived":row.archived,
            "id":row.id,"title":row.title,"mtime":row.modified,"size":row.size,
            "projectPath":row.project,"projectName":project_name,"encodedProject":"Codex",
        }));
    }
    count
}

// Prefer UI events over response_item mirrors, which also contain injected context.
fn message(v: &Value) -> Option<(&'static str, String, bool)> {
    let p = &v["payload"];
    let (role, content, explicit) = match (v["type"].as_str()?, p["type"].as_str()?) {
        ("event_msg", "user_message") => ("user", &p["message"], true),
        ("event_msg", "agent_message") => ("assistant", &p["message"], true),
        ("event_msg", "item_completed") => {
            let item = &p["item"];
            match item["type"].as_str()? {
                "UserMessage" | "userMessage" => ("user", &item["content"], true),
                "AgentMessage" | "agentMessage" => ("assistant", &item["content"], true),
                _ => return None,
            }
        }
        ("response_item", "message") => match p["role"].as_str()? {
            "user" => ("user", &p["content"], false),
            "assistant" => ("assistant", &p["content"], false),
            _ => return None,
        },
        _ => return None,
    };
    let keep = |s: &&str| {
        let text = s.trim_start();
        !text.is_empty()
            && (role != "user"
                || ![
                    "<environment_context>",
                    "<turn_aborted>",
                    "<ccs-history>",
                    "<permissions instructions>",
                    "<skills_instructions>",
                    "# AGENTS.md instructions for ",
                ]
                .iter()
                .any(|prefix| text.starts_with(prefix)))
    };
    let text = if let Some(items) = content.as_array() {
        items
            .iter()
            .filter_map(|b| match b["type"].as_str()? {
                "text" | "Text" | "input_text" | "output_text" => b["text"].as_str(),
                "image" | "input_image" | "local_image" => Some("[图片]"),
                _ => None,
            })
            .filter(keep)
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        content.as_str().filter(keep)?.to_owned()
    };
    (!text.is_empty()).then_some((role, text, explicit))
}

fn events(row: &Rollout) -> Result<Vec<Value>, String> {
    let file = File::open(&row.path).map_err(|e| e.to_string())?;
    let mut confirmed = false;
    let mut explicit_roles = HashSet::new();
    // Only response-item mirrors may be superseded by explicit message events.
    let mut tail = VecDeque::<(Value, bool)>::new();
    let mut seq = 0;
    lines(file, |line| {
        // Avoid deserializing command output, reasoning, and token usage.
        let head = String::from_utf8_lossy(&line[..line.len().min(512)]);
        if !["session_meta", "message", "Message", "imageGeneration", "ImageGeneration", "image_generation"]
            .iter().any(|s| head.contains(s)) {
            return true;
        }
        let Ok(v) = serde_json::from_slice::<Value>(line) else {
            return true;
        };
        if v["type"] == "session_meta" {
            if !confirmed {
                confirmed = v["payload"]["id"] == row.id;
            }
            return confirmed;
        }
        if !confirmed {
            return true;
        }
        let payload = &v["payload"];
        let image = match payload["type"].as_str() {
            Some("item_completed") if matches!(payload["item"]["type"].as_str(), Some("ImageGeneration" | "imageGeneration")) =>
                crate::codex::generated_image(&payload["item"]),
            Some("image_generation_end" | "image_generation_call") => crate::codex::generated_image(payload),
            _ => None,
        };
        let (role, text, mirror) = if let Some(image) = image {
            if tail.iter().any(|(e, _)| e["message"]["content"][0]["text"] == image) { return true; }
            ("assistant", image, false)
        } else if let Some((role, text, explicit)) = message(&v) {
            if explicit && explicit_roles.insert(role) {
                tail.retain(|(e, mirror)| !mirror || e["type"] != role);
            } else if !explicit && explicit_roles.contains(role) {
                return true;
            }
            (role, text, !explicit)
        } else {
            return true;
        };
        seq += 1;
        let event = json!({
            "type": role, "uuid": format!("{}-{seq}", row.id),
            "timestamp": fsops::line_time_ms(&v).or_else(||v["timestamp"].as_i64()).unwrap_or(row.modified),
            "message": {"role":role,"content":[{"type":"text","text":text}]}
        });
        if let Some(mut event) = fsops::trim_transcript_event(&event) {
            event["provider"] = json!("codex");
            if tail.len() == 451 {
                tail.pop_front();
            }
            tail.push_back((event, mirror));
        }
        true
    })
    .map_err(|e| e.to_string())?;
    if !confirmed || tail.is_empty() {
        return Err(format!(
            "Codex 会话 {} 没有可读取的消息，请重新扫描",
            row.id
        ));
    }
    Ok(tail.into_iter().map(|(event, _)| event).collect())
}

#[tauri::command]
pub async fn import_codex_sessions(
    app: AppHandle,
    selected: HashMap<String, String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = home().ok_or("找不到 Codex 目录")?;
        import(&mut History::open(&app)?, &dir, selected)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn import(db: &mut History, dir: &Path, selected: HashMap<String, String>) -> Result<(), String> {
    // Re-resolve ids under CODEX_HOME. Never open a file path supplied by the UI.
    let mut rows = discover(dir);
    for (id, project) in selected {
        let row = rows
            .remove(&id)
            .filter(|r| !r.project.is_empty() && r.project == project)
            .ok_or("Codex 会话或项目路径已变化，请重新扫描")?;
        let messages = events(&row)?;
        db.import_codex(&row.id, &row.project, &row.title, row.modified, &messages)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "019a0000-0000-7000-8000-000000000001";
    const OTHER: &str = "019a0000-0000-7000-8000-000000000002";

    #[test]
    fn selective_import_preserves_native_identity_and_deduplicates() {
        let dir = std::env::temp_dir().join(format!(
            "ccs-rollout-{}-{}",
            std::process::id(),
            crate::history::now()
        ));
        fs::create_dir(&dir).unwrap();
        let active = dir.join("sessions/2026/12/01");
        let archive = dir.join("archived_sessions");
        fs::create_dir_all(&active).unwrap();
        fs::create_dir(&archive).unwrap();
        let project = fsops::canonical_dir_clean(&dir).unwrap();
        let meta =
            |id: &str| json!({"type":"session_meta","payload":{"id":id,"cwd":dir,"source":"cli"}});
        let mut subagent = meta("019a0000-0000-7000-8000-000000000003");
        subagent["payload"]["source"] = json!({"subagent":{"thread_spawn":{}}});
        fs::write(active.join("agent.jsonl"), subagent.to_string()).unwrap();
        fs::write(
            dir.join("session_index.jsonl"),
            format!(
                "{}\nbad row\n{}",
                json!({"id":ID,"thread_name":"old"}),
                json!({"id":ID,"thread_name":"已改名"})
            ),
        )
        .unwrap();
        let transcript = [
            meta(ID),
            json!({"type":"response_item","payload":{"type":"message","role":"user",
                "content":[{"type":"input_text","text":"<environment_context>hidden"}]}}),
            json!({"type":"response_item","payload":{"type":"message","role":"user",
                "content":[{"type":"input_text","text":"duplicate"}]}}),
            json!({"type":"event_msg","timestamp":"2026-01-01T00:00:00Z","payload":{"type":"item_completed",
                "item":{"type":"UserMessage","content":[{"type":"text","text":"问题"}]}}}),
            json!({"type":"event_msg","payload":{"type":"item_completed",
                "item":{"type":"Reasoning","raw_content":"hidden"}}}),
            json!({"type":"event_msg","timestamp":"2026-01-01T00:00:00Z","payload":{"type":"item_completed",
                "item":{"type":"ImageGeneration","saved_path":"output.png"}}}),
            json!({"type":"event_msg","payload":{"type":"image_generation_end","saved_path":"output.png"}}),
            json!({"type":"event_msg","timestamp":"2026-01-01T00:00:01Z","payload":{"type":"item_completed",
                "item":{"type":"AgentMessage","content":[{"type":"Text","text":"回答"}]}}}),
            json!({"type":"response_item","payload":{"type":"message","role":"assistant",
                "content":[{"type":"output_text","text":"duplicate"}]}}),
        ].map(|v|v.to_string()).join("\n");
        fs::write(active.join("rollout.jsonl"), &transcript).unwrap();
        fs::write(archive.join("copy.jsonl"), &transcript).unwrap();
        fs::write(archive.join("other.jsonl"),format!("{}\n{}\n{}\n{{",meta(OTHER),
            json!({"type":"event_msg","payload":{"type":"user_message","message":"old prompt"}}),
            json!({"type":"event_msg","payload":{"type":"agent_message","message":"old answer"}}))).unwrap();

        let rows = discover(&dir);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[ID].title, "已改名");
        assert!(!rows[ID].archived);
        assert!(rows[OTHER].archived);
        assert_eq!(rows[OTHER].title, "old prompt");
        assert_eq!(events(&rows[OTHER]).unwrap().len(), 2);
        let mut db = History::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        let selected = HashMap::from([(ID.to_owned(), project.clone())]);
        assert!(import(
            &mut db,
            &dir,
            HashMap::from([(ID.to_owned(), "wrong".into())])
        )
        .is_err());
        import(&mut db, &dir, selected.clone()).unwrap();
        import(&mut db, &dir, selected).unwrap();
        assert!(db.metadata(OTHER, &project).unwrap().is_none());
        assert_eq!(
            db.metadata(ID, &project).unwrap().unwrap().1.as_deref(),
            Some(ID)
        );
        let result = db.merge(ID, None, &project).unwrap();
        let messages = result["events"].as_array().unwrap();
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0]["message"]["content"][0]["text"], "问题");
        assert_eq!(
            messages[1]["message"]["content"][0]["text"],
            "![Codex 生成的图片](<output.png>)"
        );
        assert_eq!(messages[2]["message"]["content"][0]["text"], "回答");
        assert_eq!(messages[1]["provider"], "codex");
        assert_eq!(messages[2]["timestamp"], 1767225601000_i64);
        db.begin("studio", &project, &project, "existing", Some(OTHER), &[])
            .unwrap();
        let mut scan = vec![json!({"id":"studio","messages":1})];
        db.list(None, &mut scan).unwrap();
        add_to_scan(&mut scan, rows);
        assert_eq!(scan.len(), 2);
        assert_eq!(scan[0]["source"], "mixed");
        assert_eq!(scan[1]["source"], "codex");
        assert!(scan.iter().all(|s| s["nativeCodex"].is_null()));
        fsops::delete_history(&db, &project, ID, &dir.join("claude"), Some(&dir)).unwrap();
        let mut rescanned = Vec::new();
        db.list(None, &mut rescanned).unwrap();
        add_to_scan(&mut rescanned, discover(&dir));
        assert_eq!(rescanned.len(), 1);
        assert_eq!(rescanned[0]["threadId"], OTHER);
        assert!(archive.join("other.jsonl").exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn response_only_messages_skip_system_context_and_attachments() {
        let user = json!({"type":"response_item","payload":{"type":"message","role":"user","content":[
            {"type":"input_text","text":"<ccs-history>\nprevious"},
            {"type":"input_text","text":"hello"},{"type":"input_image","image_url":"data:secret"}
        ]}});
        assert_eq!(
            message(&user),
            Some(("user", "hello\n[图片]".into(), false))
        );
        let answer = json!({"type":"response_item","payload":{"type":"message","role":"assistant",
            "content":[{"type":"output_text","text":"reply"}]}});
        assert_eq!(message(&answer), Some(("assistant", "reply".into(), false)));
    }

    #[test]
    #[ignore = "read local Codex rollouts without modifying the user's data"]
    fn local_rollouts() {
        let start = std::time::Instant::now();
        let rows = discover(&home().unwrap());
        println!(
            "{} threads, {} titled, {} with project, scanned in {:?}",
            rows.len(),
            rows.values().filter(|r| !r.title.is_empty()).count(),
            rows.values().filter(|r| !r.project.is_empty()).count(),
            start.elapsed()
        );
        let mut readable = 0;
        let mut with_user = 0;
        for row in rows.values() {
            if let Ok(messages) = events(row) {
                readable += 1;
                if messages.iter().any(|e| e["type"] == "user") {
                    with_user += 1;
                }
            }
        }
        println!("{readable} readable, {with_user} with user messages");
        assert!(readable > 0);
    }
}
