use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::{json, Value};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const SEP: char = '\u{1f}';

fn run_git(repo: &str, args: &[String]) -> Result<(bool, String, String), String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(repo)
        .arg("-c")
        .arg("core.quotepath=false")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_PAGER", "cat");
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd
        .output()
        .map_err(|e| format!("无法运行 git：{e}（请确认已安装 Git 并在 PATH 中）"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    Ok((out.status.success(), stdout, stderr))
}

fn git_ok(repo: &str, args: &[&str]) -> Result<String, String> {
    let owned: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    let (ok, stdout, stderr) = run_git(repo, &owned)?;
    if ok {
        Ok(stdout)
    } else {
        let msg = if stderr.trim().is_empty() { stdout } else { stderr };
        Err(msg.trim().to_string())
    }
}

fn git_try(repo: &str, args: &[&str]) -> Option<String> {
    git_ok(repo, args).ok()
}

fn err_text(stdout: &str, stderr: &str) -> String {
    let s = format!("{}\n{}", stderr.trim(), stdout.trim());
    let s = s.trim().to_string();
    if s.is_empty() {
        "git 命令执行失败".to_string()
    } else {
        s
    }
}

fn is_hex(s: &str) -> bool {
    let n = s.len();
    (4..=64).contains(&n) && s.chars().all(|c| c.is_ascii_hexdigit())
}

fn check_hash(s: &str) -> Result<String, String> {
    if is_hex(s) {
        Ok(s.to_string())
    } else {
        Err(format!("无效的提交哈希：{s}"))
    }
}

/// Reject option-like or dangerous ref names before passing them to git.
fn check_ref(s: &str) -> Result<String, String> {
    let t = s.trim();
    if t.is_empty() {
        return Err("名称不能为空".to_string());
    }
    if t.len() > 200 || t.starts_with('-') || t.starts_with('/') || t.ends_with('/') || t.ends_with(".lock") {
        return Err(format!("无效的名称：{s}"));
    }
    if t.contains("..")
        || t.contains("@{")
        || t.chars().any(|c| c.is_control() || c.is_whitespace())
        || t.chars().any(|c| matches!(c, '~' | '^' | ':' | '?' | '*' | '[' | '\\'))
    {
        return Err(format!("名称包含不允许的字符：{s}"));
    }
    Ok(t.to_string())
}

fn param_str(params: &Value, key: &str) -> Option<String> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn param_bool(params: &Value, key: &str) -> bool {
    params.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn clean_path(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        if let Some(unc) = stripped.strip_prefix("UNC\\") {
            return format!("\\\\{}", unc);
        }
        return stripped.to_string();
    }
    s
}

fn repo_root(repo: &str) -> Result<String, String> {
    let top = git_ok(repo, &["rev-parse", "--show-toplevel"])?;
    let trimmed = top.trim();
    if trimmed.is_empty() {
        return Err("不是 Git 仓库".to_string());
    }
    let p = Path::new(trimmed);
    if let Ok(c) = std::fs::canonicalize(p) {
        Ok(clean_path(&c))
    } else {
        Ok(trimmed.to_string())
    }
}

const SCAN_MAX_DEPTH: usize = 4;
const SCAN_MAX_DIRS: usize = 3000;
const SCAN_MAX_ENTRIES: usize = 500;

fn skip_scan_dir(name: &str) -> bool {
    if name.starts_with('.') {
        return true;
    }
    matches!(
        name.to_ascii_lowercase().as_str(),
        "node_modules"
            | "target"
            | "dist"
            | "build"
            | "out"
            | "vendor"
            | "venv"
            | "env"
            | "__pycache__"
            | "coverage"
            | "tmp"
            | "temp"
            | "obj"
            | "bin"
            | "pods"
            | "deriveddata"
            | "library"
            | "appdata"
            | "windows"
            | "$recycle.bin"
            | "system volume information"
    )
}

fn is_reparse_point(entry: &std::fs::DirEntry) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if let Ok(md) = entry.metadata() {
            if md.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return true;
            }
        }
    }
    let _ = entry;
    false
}

fn has_git_marker(dir: &Path) -> bool {
    dir.join(".git").exists()
}

/// 递归查找目录下的 Git 仓库（遇到仓库根目录即停止向下深入）。
fn discover_repos(dir: &Path, depth: usize, out: &mut Vec<PathBuf>, budget: &mut usize) {
    if depth >= SCAN_MAX_DEPTH || *budget == 0 {
        return;
    }
    let rd = match std::fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(_) => return,
    };
    *budget = budget.saturating_sub(1);
    let mut children: Vec<PathBuf> = Vec::new();
    for entry in rd.take(SCAN_MAX_ENTRIES) {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let ft = match entry.file_type() {
            Ok(t) => t,
            Err(_) => continue,
        };
        if ft.is_symlink() || is_reparse_point(&entry) || !ft.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if skip_scan_dir(&name) {
            continue;
        }
        children.push(entry.path());
    }
    children.sort_by(|a, b| a.to_string_lossy().to_lowercase().cmp(&b.to_string_lossy().to_lowercase()));
    for child in children {
        if *budget == 0 {
            return;
        }
        if has_git_marker(&child) {
            out.push(child);
        } else {
            discover_repos(&child, depth + 1, out, budget);
        }
    }
}

#[tauri::command]
pub async fn git_list_repos(paths: Vec<String>) -> Result<Value, String> {
    let mut out: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for raw in paths {
        let p = raw.trim();
        if p.is_empty() || !Path::new(p).is_dir() {
            continue;
        }
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Ok(root) = repo_root(p) {
            candidates.push(PathBuf::from(root));
        } else {
            let base = Path::new(p);
            // 避免对磁盘根目录（如 D:\）做递归扫描
            if base.parent().is_some() {
                let mut budget = SCAN_MAX_DIRS;
                discover_repos(base, 0, &mut candidates, &mut budget);
            }
        }
        for cand in candidates {
            let cand_str = clean_path(&cand);
            let root = match repo_root(&cand_str) {
                Ok(r) => r,
                Err(_) => continue,
            };
            let key = root.to_lowercase();
            if seen.contains(&key) {
                continue;
            }
            seen.push(key);
            let name = Path::new(&root)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&root)
                .to_string();
            out.push(json!({ "projectPath": p, "root": root, "name": name }));
        }
    }
    Ok(Value::Array(out))
}

fn parse_name_status(text: &str) -> Vec<Value> {
    let mut files: Vec<Value> = Vec::new();
    for line in text.lines() {
        let line = line.trim_end_matches('\r');
        if line.trim().is_empty() {
            continue;
        }
        let mut parts = line.split('\t');
        let status_raw = parts.next().unwrap_or("").trim().to_string();
        let first = parts.next().unwrap_or("").trim().to_string();
        if first.is_empty() {
            continue;
        }
        if status_raw.starts_with('R') || status_raw.starts_with('C') {
            let new_path = parts.next().unwrap_or("").trim().to_string();
            files.push(json!({
                "status": status_raw.chars().next().unwrap_or('R').to_string(),
                "rawStatus": status_raw,
                "path": if new_path.is_empty() { first.clone() } else { new_path },
                "oldPath": first
            }));
        } else {
            files.push(json!({
                "status": status_raw.chars().next().unwrap_or('M').to_string(),
                "rawStatus": status_raw,
                "path": first
            }));
        }
    }
    files
}

fn build_refs(repo: &str) -> Result<Value, String> {
    let fmt = format!(
        "%(objectname){s}%(*objectname){s}%(refname){s}%(refname:short){s}%(objecttype){s}%(HEAD){s}%(upstream:short){s}%(upstream:track){s}%(contents:subject){s}%(taggername){s}%(taggeremail){s}%(taggerdate:unix)",
        s = SEP
    );
    let out = git_try(
        repo,
        &[
            "for-each-ref",
            &format!("--format={fmt}"),
            "refs/heads",
            "refs/remotes",
            "refs/tags",
        ],
    )
    .unwrap_or_default();
    let mut local: Vec<Value> = Vec::new();
    let mut remote: Vec<Value> = Vec::new();
    let mut tags: Vec<Value> = Vec::new();
    for line in out.lines() {
        let parts: Vec<&str> = line.splitn(12, SEP).collect();
        if parts.len() < 9 {
            continue;
        }
        let obj = parts[0];
        let peeled = parts[1];
        let full = parts[2];
        let short = parts[3];
        let _otype = parts[4];
        let head_mark = parts[5].trim().to_string();
        let upstream = parts[6].trim().to_string();
        let track = parts[7].trim().to_string();
        let subject = parts[8].trim().to_string();
        let tagger_name = parts.get(9).map(|s| s.trim().to_string()).unwrap_or_default();
        let tagger_email = parts.get(10).map(|s| s.trim().to_string()).unwrap_or_default();
        let tagger_date: i64 = parts.get(11).and_then(|s| s.trim().parse::<i64>().ok()).unwrap_or(0);
        if full.starts_with("refs/heads/") {
            local.push(json!({
                "name": short,
                "fullName": full,
                "target": obj,
                "current": head_mark == "*",
                "upstream": upstream,
                "track": track,
                "subject": subject
            }));
        } else if full.starts_with("refs/remotes/") {
            if short.ends_with("/HEAD") || full.ends_with("/HEAD") {
                continue;
            }
            remote.push(json!({
                "name": short,
                "fullName": full,
                "target": obj
            }));
        } else if full.starts_with("refs/tags/") {
            let target = if peeled.is_empty() { obj } else { peeled };
            tags.push(json!({
                "name": short,
                "fullName": full,
                "target": target,
                "annotated": !peeled.is_empty(),
                "taggerName": tagger_name,
                "taggerEmail": tagger_email,
                "taggerDate": tagger_date,
                "message": subject
            }));
        }
    }
    Ok(json!({ "localBranches": local, "remoteBranches": remote, "tags": tags }))
}

fn build_stashes(repo: &str) -> Vec<Value> {
    let out = git_try(repo, &["stash", "list", "--format=%H%x1f%gd%x1f%gs"]).unwrap_or_default();
    let mut stashes: Vec<Value> = Vec::new();
    for (i, line) in out.lines().enumerate() {
        let parts: Vec<&str> = line.splitn(3, SEP).collect();
        if parts.len() < 3 {
            continue;
        }
        stashes.push(json!({
            "hash": parts[0].trim(),
            "ref": parts[1].trim(),
            "index": i,
            "message": parts[2].trim()
        }));
    }
    stashes
}

fn build_remotes(repo: &str) -> Vec<Value> {
    let out = git_try(repo, &["remote", "-v"]).unwrap_or_default();
    let mut order: Vec<String> = Vec::new();
    let mut map: std::collections::HashMap<String, (String, String)> = std::collections::HashMap::new();
    for line in out.lines() {
        let mut it = line.split_whitespace();
        let name = it.next().unwrap_or("");
        let url = it.next().unwrap_or("");
        let kind = it.next().unwrap_or("");
        if name.is_empty() || url.is_empty() {
            continue;
        }
        if !order.contains(&name.to_string()) {
            order.push(name.to_string());
        }
        let entry = map.entry(name.to_string()).or_insert_with(|| (String::new(), String::new()));
        if kind.contains("(fetch)") {
            entry.0 = url.to_string();
        } else if kind.contains("(push)") {
            entry.1 = url.to_string();
        }
    }
    order
        .into_iter()
        .map(|name| {
            let (fetch_url, push_url) = map.remove(&name).unwrap_or_default();
            let push_final = if push_url.is_empty() { fetch_url.clone() } else { push_url };
            json!({
                "name": name,
                "fetchUrl": fetch_url,
                "pushUrl": push_final
            })
        })
        .collect()
}

fn build_snapshot(repo: &str) -> Result<Value, String> {
    let root = repo_root(repo)?;
    let name = Path::new(&root)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&root)
        .to_string();
    let branch = git_try(&root, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let head_hash = git_try(&root, &["rev-parse", "--verify", "HEAD^{commit}"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let refs = build_refs(&root)?;
    let stashes = build_stashes(&root);
    // Fix push URLs that were missing by reading the map once with fetch fallback.
    let remotes = build_remotes(&root);
    let status = git_try(&root, &["status", "--porcelain=v1"]).unwrap_or_default();
    let working_count = status.lines().filter(|l| !l.trim().is_empty()).count();
    // 当前分支相对上游（或其他用户推送到远程的跟踪分支）领先/落后提交数。
    let mut ahead: u64 = 0;
    let mut behind: u64 = 0;
    if let Some(br) = &branch {
        let upstream = refs["localBranches"]
            .as_array()
            .and_then(|arr| arr.iter().find(|b| b.get("current").and_then(Value::as_bool) == Some(true)))
            .and_then(|b| b.get("upstream").and_then(Value::as_str))
            .map(|s| s.to_string())
            .or_else(|| {
                let candidate = format!("origin/{br}");
                let exists = refs["remoteBranches"]
                    .as_array()
                    .map(|arr| arr.iter().any(|r| r.get("name").and_then(Value::as_str) == Some(candidate.as_str())))
                    .unwrap_or(false);
                if exists { Some(candidate) } else { None }
            });
        if let Some(up) = upstream {
            if let Some(n) = git_try(&root, &["rev-list", "--count", &format!("HEAD..{up}")]) {
                behind = n.trim().parse::<u64>().unwrap_or(0);
            }
            if let Some(n) = git_try(&root, &["rev-list", "--count", &format!("{up}..HEAD")]) {
                ahead = n.trim().parse::<u64>().unwrap_or(0);
            }
        }
    }
    Ok(json!({
        "root": root,
        "name": name,
        "head": {
            "branch": branch,
            "detached": branch.is_none() && head_hash.is_some(),
            "hash": head_hash,
        },
        "localBranches": refs["localBranches"],
        "remoteBranches": refs["remoteBranches"],
        "tags": refs["tags"],
        "stashes": stashes,
        "remotes": remotes,
        "dirty": working_count > 0,
        "workingCount": working_count,
        "ahead": ahead,
        "behind": behind
    }))
}

#[tauri::command]
pub async fn git_graph_load(
    repo: String,
    skip: usize,
    max: usize,
    branches: Vec<String>,
    include_stashes: bool,
    include_tags: bool,
    include_reflog: bool,
    first_parent: bool,
    include_remotes: bool,
) -> Result<Value, String> {
    let root = repo_root(&repo)?;
    let mut snapshot = build_snapshot(&root)?;
    let max = max.clamp(1, 500);
    let mut args: Vec<String> = vec![
        "log".into(),
        "--date-order".into(),
        "--no-color".into(),
        "-z".into(),
        format!("--format=%H{SEP}%P{SEP}%an{SEP}%ae{SEP}%at{SEP}%ct{SEP}%s"),
        format!("--max-count={max}"),
    ];
    if skip > 0 {
        args.push(format!("--skip={skip}"));
    }
    if include_reflog {
        args.push("--reflog".into());
    }
    if first_parent {
        args.push("--first-parent".into());
    }
    if branches.is_empty() {
        args.push("--branches".into());
        if include_remotes {
            args.push("--remotes".into());
        }
        if include_tags {
            args.push("--tags".into());
        }
        if let Some(head) = snapshot.pointer("/head/hash").and_then(Value::as_str) {
            if snapshot.pointer("/head/detached").and_then(Value::as_bool) == Some(true) {
                args.push(head.to_string());
            }
        }
        if include_stashes {
            if let Some(stashes) = snapshot.get("stashes").and_then(Value::as_array) {
                for st in stashes {
                    if let Some(h) = st.get("hash").and_then(Value::as_str) {
                        args.push(h.to_string());
                    }
                }
            }
        }
    } else {
        let mut added_ref = false;
        for b in &branches {
            if !include_remotes && b.starts_with("refs/remotes/") {
                continue;
            }
            let refname = check_ref(b)?;
            args.push(refname);
            added_ref = true;
        }
        if !added_ref {
            // Every filtered branch was hidden; fall back to all local branches.
            args.push("--branches".into());
        }
    }
    if !include_tags {
        if let Some(obj) = snapshot.as_object_mut() {
            obj.insert("tags".into(), json!([]));
        }
    }
    if !include_stashes {
        if let Some(obj) = snapshot.as_object_mut() {
            obj.insert("stashes".into(), json!([]));
        }
    }
    if !include_remotes {
        if let Some(obj) = snapshot.as_object_mut() {
            obj.insert("remoteBranches".into(), json!([]));
        }
    }
    let (ok, stdout, stderr) = run_git(&root, &args)?;
    let mut commits: Vec<Value> = Vec::new();
    if ok {
        for rec in stdout.split('\0') {
            let rec = rec.trim_matches('\n');
            if rec.is_empty() {
                continue;
            }
            let parts: Vec<&str> = rec.splitn(7, SEP).collect();
            if parts.len() < 7 {
                continue;
            }
            let parents: Vec<Value> = parts[1]
                .split_whitespace()
                .map(|p| Value::String(p.to_string()))
                .collect();
            commits.push(json!({
                "hash": parts[0].trim(),
                "parents": parents,
                "author": parts[2],
                "email": parts[3],
                "authorTime": parts[4].trim().parse::<i64>().unwrap_or(0),
                "commitTime": parts[5].trim().parse::<i64>().unwrap_or(0),
                "subject": parts[6].trim_end_matches('\n')
            }));
        }
    } else {
        // An unborn branch with no commits yet is not an error for the graph view.
        let msg = stderr.trim().to_string();
        if !(msg.contains("does not have any commits yet") || msg.contains("unknown revision") || msg.contains("bad default revision")) {
            if snapshot.get("head").and_then(|h| h.get("hash")).and_then(Value::as_str).is_some() {
                return Err(if msg.is_empty() { err_text(&stdout, &stderr) } else { msg });
            }
        }
    }
    // Hide the internal index/untracked parents that git creates for stash commits,
    // and let a stash node connect only to its base commit.
    let stash_hashes: HashSet<String> = snapshot
        .get("stashes")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|s| s.get("hash").and_then(Value::as_str).map(|h| h.to_string()))
                .collect()
        })
        .unwrap_or_default();
    if !stash_hashes.is_empty() {
        let mut internal: HashSet<String> = HashSet::new();
        for c in &commits {
            if let Some(h) = c.get("hash").and_then(Value::as_str) {
                if stash_hashes.contains(h) {
                    if let Some(parents) = c.get("parents").and_then(Value::as_array) {
                        for p in parents.iter().skip(1) {
                            if let Some(ps) = p.as_str() {
                                internal.insert(ps.to_string());
                            }
                        }
                    }
                }
            }
        }
        if !internal.is_empty() {
            let mut filtered: Vec<Value> = Vec::with_capacity(commits.len());
            for mut c in commits {
                let h = c.get("hash").and_then(Value::as_str).unwrap_or("").to_string();
                let is_stash = stash_hashes.contains(&h);
                if is_stash {
                    if let Some(arr) = c.get_mut("parents").and_then(Value::as_array_mut) {
                        arr.truncate(1);
                    }
                }
                if internal.contains(&h) && !is_stash {
                    continue;
                }
                filtered.push(c);
            }
            commits = filtered;
        }
    }
    let has_more = commits.len() >= max;
    if let Some(obj) = snapshot.as_object_mut() {
        obj.insert("commits".into(), Value::Array(commits));
        obj.insert("hasMore".into(), Value::Bool(has_more));
        obj.insert("skip".into(), json!(skip));
    }
    Ok(snapshot)
}

fn parse_numstat_z(text: &str) -> std::collections::HashMap<String, (i64, i64)> {
    let mut map = std::collections::HashMap::new();
    let tokens: Vec<&str> = text.split('\0').collect();
    let mut i = 0usize;
    while i < tokens.len() {
        let rec = tokens[i];
        i += 1;
        if rec.is_empty() {
            continue;
        }
        let mut parts = rec.splitn(3, '\t');
        let add = parts.next().unwrap_or("");
        let del = parts.next().unwrap_or("");
        let rest = parts.next().unwrap_or("");
        let path = if rest.is_empty() {
            if i + 1 < tokens.len() {
                let newp = tokens[i + 1].to_string();
                i += 2;
                newp
            } else {
                break;
            }
        } else {
            rest.to_string()
        };
        if let (Ok(a), Ok(d)) = (add.parse::<i64>(), del.parse::<i64>()) {
            map.insert(path, (a, d));
        }
    }
    map
}

fn numstat_map(root: &str, extra: &[&str]) -> std::collections::HashMap<String, (i64, i64)> {
    let mut args: Vec<&str> = vec!["diff", "--numstat", "-M", "-z", "--no-ext-diff", "--no-color"];
    args.extend_from_slice(extra);
    git_try(root, &args).map(|s| parse_numstat_z(&s)).unwrap_or_default()
}

fn attach_numstat(files: &mut [Value], stats: &std::collections::HashMap<String, (i64, i64)>) {
    for f in files.iter_mut() {
        let path = f.get("path").and_then(Value::as_str).unwrap_or("").to_string();
        if let Some((a, d)) = stats.get(&path) {
            f["additions"] = json!(a);
            f["deletions"] = json!(d);
        }
    }
}

fn untracked_additions(root: &str, path: &str) -> i64 {
    let full = Path::new(root).join(path);
    let bytes = match std::fs::read(&full) {
        Ok(b) if b.len() <= 400_000 && !b.contains(&0) => b,
        _ => return 0,
    };
    String::from_utf8_lossy(&bytes).lines().count() as i64
}

fn commit_diff_files(root: &str, hash: &str, parents: &str) -> Result<Vec<Value>, String> {
    let first_parent = parents.split_whitespace().next();
    let text = match first_parent {
        Some(parent) => git_ok(root, &["diff", "--name-status", "-M", parent, hash])?,
        None => git_ok(root, &["show", "--name-status", "--format=", "-M", hash])?,
    };
    Ok(parse_name_status(&text))
}

#[tauri::command]
pub async fn git_commit_details(repo: String, hash: String) -> Result<Value, String> {
    let root = repo_root(&repo)?;
    let hash = check_hash(&hash)?;
    let fmt = format!(
        "%H{SEP}%P{SEP}%an{SEP}%ae{SEP}%at{SEP}%cn{SEP}%ce{SEP}%ct{SEP}%s{SEP}%B"
    );
    let out = git_ok(&root, &["show", "-s", "--no-color", &format!("--format={fmt}"), &hash])?;
    let parts: Vec<&str> = out.splitn(10, SEP).collect();
    if parts.len() < 10 {
        return Err("无法解析提交信息".to_string());
    }
    let parents = parts[1].to_string();
    let mut files = commit_diff_files(&root, &hash, &parents)?;
    let stats = match parents.split_whitespace().next() {
        Some(parent) => numstat_map(&root, &[parent, &hash]),
        None => {
            let empty_tree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
            numstat_map(&root, &[empty_tree, &hash])
        }
    };
    attach_numstat(&mut files, &stats);
    let parent_values: Vec<Value> = parents.split_whitespace().map(|p| Value::String(p.to_string())).collect();
    Ok(json!({
        "commit": {
            "hash": parts[0].trim(),
            "parents": parent_values,
            "author": parts[2],
            "email": parts[3],
            "authorTime": parts[4].trim().parse::<i64>().unwrap_or(0),
            "committer": parts[5],
            "committerEmail": parts[6],
            "commitTime": parts[7].trim().parse::<i64>().unwrap_or(0),
            "subject": parts[8],
            "body": parts[9].trim_end_matches(['\r', '\n'])
        },
        "files": files
    }))
}

fn parse_status_z(text: &str) -> Vec<Value> {
    let mut files: Vec<Value> = Vec::new();
    let chunks: Vec<&str> = text.split('\0').collect();
    let mut i = 0usize;
    while i < chunks.len() {
        let chunk = chunks[i];
        i += 1;
        if chunk.len() < 4 {
            continue;
        }
        let x = chunk.as_bytes()[0] as char;
        let y = chunk.as_bytes()[1] as char;
        let path = chunk[3..].to_string();
        let mut old_path: Option<String> = None;
        if x == 'R' || x == 'C' || y == 'R' || y == 'C' {
            if i < chunks.len() {
                old_path = Some(chunks[i].to_string());
                i += 1;
            }
        }
        let status = if x == '?' && y == '?' {
            "U".to_string()
        } else if x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D') {
            "U".to_string()
        } else if x == 'R' || y == 'R' {
            "R".to_string()
        } else if x == 'D' || y == 'D' {
            "D".to_string()
        } else if x == 'A' || y == 'A' {
            "A".to_string()
        } else if x == 'C' || y == 'C' {
            "C".to_string()
        } else {
            "M".to_string()
        };
        let mut item = json!({
            "status": status,
            "rawStatus": format!("{x}{y}"),
            "path": path
        });
        if let Some(old) = old_path {
            item["oldPath"] = json!(old);
        }
        files.push(item);
    }
    files
}

#[tauri::command]
pub async fn git_working_details(repo: String) -> Result<Value, String> {
    let root = repo_root(&repo)?;
    let out = git_ok(&root, &["status", "--porcelain=v1", "-z"])?;
    let mut files = parse_status_z(&out);
    let stats = if git_try(&root, &["rev-parse", "--verify", "HEAD^{commit}"]).is_some() {
        numstat_map(&root, &["HEAD"])
    } else {
        std::collections::HashMap::new()
    };
    attach_numstat(&mut files, &stats);
    for f in files.iter_mut() {
        let is_untracked = f.get("rawStatus").and_then(Value::as_str) == Some("??");
        if is_untracked {
            let path = f.get("path").and_then(Value::as_str).unwrap_or("").to_string();
            f["additions"] = json!(untracked_additions(&root, &path));
            f["deletions"] = json!(0);
        }
    }
    Ok(json!({ "files": files, "count": files.len() }))
}

#[tauri::command]
pub async fn git_compare_files(repo: String, base: String, target: String) -> Result<Value, String> {
    let root = repo_root(&repo)?;
    let base_hash = check_hash(&base)?;
    if target == "WORKING" {
        let text = git_ok(&root, &["diff", "--name-status", "-M", &base_hash])?;
        let mut files = parse_name_status(&text);
        let stats = numstat_map(&root, &[&base_hash]);
        attach_numstat(&mut files, &stats);
        let seen: Vec<String> = files
            .iter()
            .filter_map(|f| f.get("path").and_then(Value::as_str).map(|s| s.to_string()))
            .collect();
        if let Ok(st) = git_ok(&root, &["status", "--porcelain=v1", "-z"]) {
            for f in parse_status_z(&st) {
                if f.get("status").and_then(Value::as_str) == Some("U") {
                    if let Some(p) = f.get("path").and_then(Value::as_str) {
                        if !seen.contains(&p.to_string()) {
                            let adds = untracked_additions(&root, p);
                            files.push(json!({ "status": "A", "rawStatus": "??", "path": p, "additions": adds, "deletions": 0 }));
                        }
                    }
                }
            }
        }
        return Ok(json!({ "files": files, "base": base_hash, "target": "WORKING" }));
    }
    let target_hash = check_hash(&target)?;
    let text = git_ok(&root, &["diff", "--name-status", "-M", &base_hash, &target_hash])?;
    let mut files = parse_name_status(&text);
    let stats = numstat_map(&root, &[&base_hash, &target_hash]);
    attach_numstat(&mut files, &stats);
    Ok(json!({ "files": files, "base": base_hash, "target": target_hash }))
}

fn synthesize_added_patch(root: &str, path: &str) -> Option<String> {
    let full = Path::new(root).join(path);
    let bytes = std::fs::read(&full).ok()?;
    if bytes.len() > 1_500_000 || bytes.contains(&0) {
        return None;
    }
    let text = String::from_utf8_lossy(&bytes);
    let lines: Vec<&str> = text.lines().collect();
    let mut patch = format!(
        "diff --git a/{path} b/{path}\nnew file mode 100644\n--- /dev/null\n+++ b/{path}\n@@ -0,0 +1,{} @@\n",
        lines.len()
    );
    for l in lines {
        patch.push('+');
        patch.push_str(l);
        patch.push('\n');
    }
    Some(patch)
}

#[tauri::command]
pub async fn git_file_diff(
    repo: String,
    base: Option<String>,
    target: String,
    path: String,
    old_path: Option<String>,
) -> Result<Value, String> {
    let root = repo_root(&repo)?;
    let mut paths: Vec<String> = vec![path.clone()];
    if let Some(op) = old_path.as_ref() {
        if !op.is_empty() && op != &path {
            paths.push(op.clone());
        }
    }
    let mut args: Vec<String> = vec!["diff".into(), "--no-color".into(), "--no-ext-diff".into(), "-M".into()];
    if target == "WORKING" {
        match base.as_deref().filter(|s| !s.is_empty()) {
            Some(b) => {
                args.push(check_hash(b)?);
            }
            None => {
                if git_try(&root, &["rev-parse", "--verify", "HEAD^{commit}"]).is_some() {
                    args.push("HEAD".into());
                }
            }
        }
        args.push("--".into());
        for p in &paths {
            args.push(p.clone());
        }
        let (ok, stdout, stderr) = run_git(&root, &args)?;
        if !ok {
            return Err(err_text(&stdout, &stderr));
        }
        let mut patch = stdout;
        if patch.trim().is_empty() {
            if let Some(syn) = synthesize_added_patch(&root, &path) {
                patch = syn;
            }
        }
        let binary = patch.contains("Binary files");
        return Ok(json!({ "patch": patch, "binary": binary, "path": path, "oldPath": old_path }));
    }
    let target_hash = check_hash(&target)?;
    match base.as_deref().filter(|s| !s.is_empty()) {
        Some(b) => {
            args.push(check_hash(b)?);
            args.push(target_hash);
        }
        None => {
            let parents = git_try(&root, &["rev-list", "--parents", "-n", "1", &target_hash]).unwrap_or_default();
            let first_parent = parents.split_whitespace().nth(1);
            match first_parent {
                Some(p) => {
                    args.push(p.to_string());
                    args.push(target_hash);
                }
                None => {
                    // Root commit: diff against the empty tree.
                    let empty_tree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
                    args.push(empty_tree.to_string());
                    args.push(target_hash);
                }
            }
        }
    }
    args.push("--".into());
    for p in &paths {
        args.push(p.clone());
    }
    let (ok, stdout, stderr) = run_git(&root, &args)?;
    if !ok {
        return Err(err_text(&stdout, &stderr));
    }
    let binary = stdout.contains("Binary files");
    Ok(json!({ "patch": stdout, "binary": binary, "path": path, "oldPath": old_path }))
}

fn run_step(root: &str, args: &[String], out: &mut String) -> Result<(), String> {
    let (ok, stdout, stderr) = run_git(root, args)?;
    if !stdout.trim().is_empty() {
        out.push_str(stdout.trim());
        out.push('\n');
    }
    if !ok {
        return Err(err_text(&stdout, &stderr));
    }
    Ok(())
}

#[tauri::command]
pub async fn git_action(repo: String, action: String, params: Value) -> Result<Value, String> {
    let root = repo_root(&repo)?;
    let mut out = String::new();
    let mut args: Vec<String> = Vec::new();
    match action.as_str() {
        "checkout_branch" => {
            let name = check_ref(&param_str(&params, "name").ok_or("缺少分支名称")?)?;
            args.extend(["checkout".into(), name]);
        }
        "checkout_remote" => {
            let name = check_ref(&param_str(&params, "name").ok_or("缺少远程分支名称")?)?;
            args.extend(["checkout".into(), "--track".into(), name]);
        }
        "checkout_commit" => {
            let hash = check_hash(&param_str(&params, "hash").ok_or("缺少提交哈希")?)?;
            args.extend(["checkout".into(), "--detach".into(), hash]);
        }
        "create_branch" => {
            let name = check_ref(&param_str(&params, "name").ok_or("缺少分支名称")?)?;
            let hash = check_hash(&param_str(&params, "hash").ok_or("缺少提交哈希")?)?;
            if param_bool(&params, "checkout") {
                args.extend(["checkout".into(), "-b".into(), name, hash]);
            } else {
                args.extend(["branch".into(), name, hash]);
            }
        }
        "delete_branch" => {
            let name = check_ref(&param_str(&params, "name").ok_or("缺少分支名称")?)?;
            if param_bool(&params, "remote") {
                let (remote, branch) = name.split_once('/').ok_or("无效的远程分支名称")?;
                let remote = check_ref(remote)?;
                let branch = check_ref(branch)?;
                args.extend(["push".into(), remote, "--delete".into(), branch]);
            } else {
                args.push("branch".into());
                args.push(if param_bool(&params, "force") { "-D".into() } else { "-d".into() });
                args.push(name);
            }
        }
        "rename_branch" => {
            let old = check_ref(&param_str(&params, "oldName").ok_or("缺少原分支名称")?)?;
            let new = check_ref(&param_str(&params, "newName").ok_or("缺少新分支名称")?)?;
            args.extend(["branch".into(), "-m".into(), old, new]);
        }
        "merge" => {
            let target = check_ref(&param_str(&params, "target").ok_or("缺少合并目标")?)?;
            args.push("merge".into());
            if param_bool(&params, "noFf") {
                args.push("--no-ff".into());
            }
            if param_bool(&params, "noCommit") {
                args.push("--no-commit".into());
            }
            if param_bool(&params, "squash") {
                args.push("--squash".into());
            }
            args.push("--no-edit".into());
            args.push(target);
        }
        "rebase" => {
            let onto = check_ref(&param_str(&params, "onto").ok_or("缺少变基目标")?)?;
            args.push("rebase".into());
            if param_bool(&params, "ignoreDate") {
                args.push("--ignore-date".into());
            }
            args.push(onto);
        }
        "pull" => {
            let remote = check_ref(&param_str(&params, "remote").ok_or("缺少远程名称")?)?;
            args.push("pull".into());
            if param_bool(&params, "noFf") {
                args.push("--no-ff".into());
            }
            if param_bool(&params, "squash") {
                args.push("--squash".into());
            }
            args.push("--no-edit".into());
            args.push(remote);
            if let Some(branch) = param_str(&params, "branch") {
                args.push(check_ref(&branch)?);
            }
        }
        "push" => {
            args.push("push".into());
            if param_bool(&params, "setUpstream") {
                args.push("-u".into());
            }
            if param_bool(&params, "force") {
                args.push("--force-with-lease".into());
            }
            if let Some(remote) = param_str(&params, "remote") {
                args.push(check_ref(&remote)?);
            }
            if let Some(branch) = param_str(&params, "branch") {
                args.push(check_ref(&branch)?);
            }
            if args.len() <= 2 && !param_bool(&params, "setUpstream") && !param_bool(&params, "force") {
                // plain `git push` uses configured upstream
            }
        }
        "fetch" => {
            args.push("fetch".into());
            let remote = param_str(&params, "remote");
            if remote.is_none() || remote.as_deref() == Some("all") {
                args.push("--all".into());
            }
            if param_bool(&params, "prune") {
                args.push("--prune".into());
            }
            if param_bool(&params, "pruneTags") {
                args.push("--prune-tags".into());
            }
            if let Some(r) = remote {
                if r != "all" {
                    args.push(check_ref(&r)?);
                }
            }
        }
        "fetch_into_local_branch" => {
            let remote = check_ref(&param_str(&params, "remote").ok_or("缺少远程名称")?)?;
            let remote_branch = check_ref(&param_str(&params, "remoteBranch").ok_or("缺少远程分支")?)?;
            let local = check_ref(&param_str(&params, "localBranch").ok_or("缺少本地分支名称")?)?;
            args.push("fetch".into());
            if param_bool(&params, "force") {
                args.push("--force".into());
            }
            args.push(remote);
            args.push(format!("{remote_branch}:refs/heads/{local}"));
        }
        "reset_branch" => {
            let target = check_hash(&param_str(&params, "target").ok_or("缺少目标提交")?)?;
            let mode = param_str(&params, "mode").unwrap_or_else(|| "mixed".to_string());
            if !matches!(mode.as_str(), "soft" | "mixed" | "hard") {
                return Err("无效的重置模式".to_string());
            }
            args.extend(["reset".into(), format!("--{mode}"), target]);
        }
        "reset_uncommitted" => {
            let mode = param_str(&params, "mode").unwrap_or_else(|| "mixed".to_string());
            if !matches!(mode.as_str(), "mixed" | "hard") {
                return Err("无效的重置模式".to_string());
            }
            args.extend(["reset".into(), format!("--{mode}"), "HEAD".into()]);
        }
        "clean_untracked" => {
            args.extend(["clean".into(), "-fd".into()]);
        }
        "stash" => {
            args.extend(["stash".into(), "push".into()]);
            if param_bool(&params, "includeUntracked") {
                args.push("-u".into());
            }
            if let Some(msg) = param_str(&params, "message") {
                args.push("-m".into());
                args.push(msg);
            }
        }
        "apply_stash" | "pop_stash" | "drop_stash" => {
            let stash_ref = check_stash_ref(&param_str(&params, "ref").ok_or("缺少 stash 引用")?)?;
            args.push("stash".into());
            match action.as_str() {
                "apply_stash" => {
                    args.push("apply".into());
                    if param_bool(&params, "reinstateIndex") {
                        args.push("--index".into());
                    }
                }
                "pop_stash" => {
                    args.push("pop".into());
                    if param_bool(&params, "reinstateIndex") {
                        args.push("--index".into());
                    }
                }
                _ => args.push("drop".into()),
            }
            args.push(stash_ref);
        }
        "cherry_pick" => {
            let hash = check_hash(&param_str(&params, "hash").ok_or("缺少提交哈希")?)?;
            args.push("cherry-pick".into());
            if param_bool(&params, "noCommit") {
                args.push("--no-commit".into());
            }
            if param_bool(&params, "recordOrigin") {
                args.push("-x".into());
            }
            args.push(hash);
        }
        "revert" => {
            let hash = check_hash(&param_str(&params, "hash").ok_or("缺少提交哈希")?)?;
            args.extend(["revert".into(), "--no-edit".into(), hash]);
        }
        "add_tag" => {
            let name = check_ref(&param_str(&params, "name").ok_or("缺少标签名称")?)?;
            let hash = check_hash(&param_str(&params, "hash").ok_or("缺少提交哈希")?)?;
            let mut tag_args: Vec<String> = vec!["tag".into()];
            if let Some(msg) = param_str(&params, "message") {
                tag_args.extend(["-a".into(), "-m".into(), msg]);
            }
            tag_args.push(name.clone());
            tag_args.push(hash);
            run_step(&root, &tag_args, &mut out)?;
            if param_bool(&params, "push") {
                let remote = check_ref(&param_str(&params, "remote").unwrap_or_else(|| "origin".into()))?;
                let push_args: Vec<String> = vec!["push".into(), remote, format!("refs/tags/{name}")];
                run_step(&root, &push_args, &mut out)?;
            }
            return Ok(json!({ "ok": true, "output": out.trim() }));
        }
        "delete_tag" => {
            let name = check_ref(&param_str(&params, "name").ok_or("缺少标签名称")?)?;
            let del_args: Vec<String> = vec!["tag".into(), "-d".into(), name.clone()];
            run_step(&root, &del_args, &mut out)?;
            if param_bool(&params, "push") {
                let remote = check_ref(&param_str(&params, "remote").unwrap_or_else(|| "origin".into()))?;
                let push_args: Vec<String> = vec!["push".into(), remote, format!(":refs/tags/{name}")];
                run_step(&root, &push_args, &mut out)?;
            }
            return Ok(json!({ "ok": true, "output": out.trim() }));
        }
        "push_tag" => {
            let name = check_ref(&param_str(&params, "name").ok_or("缺少标签名称")?)?;
            let remote = check_ref(&param_str(&params, "remote").unwrap_or_else(|| "origin".into()))?;
            args.extend(["push".into(), remote, format!("refs/tags/{name}")]);
        }
        "remote_add" => {
            let name = check_ref(&param_str(&params, "name").ok_or("缺少远程名称")?)?;
            let url = param_str(&params, "url").ok_or("缺少远程地址")?;
            args.extend(["remote".into(), "add".into(), name, url]);
        }
        "remote_set_url" => {
            let name = check_ref(&param_str(&params, "name").ok_or("缺少远程名称")?)?;
            let url = param_str(&params, "url").ok_or("缺少远程地址")?;
            args.extend(["remote".into(), "set-url".into()]);
            if param_bool(&params, "push") {
                args.push("--push".into());
            }
            args.push(name);
            args.push(url);
        }
        "remote_remove" => {
            let name = check_ref(&param_str(&params, "name").ok_or("缺少远程名称")?)?;
            args.extend(["remote".into(), "remove".into(), name]);
        }
        "remote_prune" => {
            let name = check_ref(&param_str(&params, "name").ok_or("缺少远程名称")?)?;
            args.extend(["remote".into(), "prune".into(), name]);
        }
        "stage" => {
            args.extend(["add".into(), "-A".into()]);
            if let Some(path) = param_str(&params, "path").filter(|p| !p.is_empty()) {
                args.push("--".into());
                args.push(path);
            }
        }
        "unstage" => {
            let path = param_str(&params, "path").filter(|p| !p.is_empty());
            let mut uargs: Vec<String> = vec!["reset".into(), "-q".into(), "HEAD".into()];
            if let Some(p) = &path {
                uargs.push("--".into());
                uargs.push(p.clone());
            }
            if run_step(&root, &uargs, &mut out).is_err() {
                // Unborn branch (no HEAD yet): remove the entry from the index instead.
                let mut rargs: Vec<String> = vec!["rm".into(), "--cached".into(), "-r".into(), "-q".into(), "--".into()];
                rargs.push(path.unwrap_or_else(|| ".".into()));
                out.clear();
                run_step(&root, &rargs, &mut out)?;
            }
            return Ok(json!({ "ok": true, "output": out.trim() }));
        }
        "discard_changes" => {
            let path = param_str(&params, "path").filter(|p| !p.is_empty()).ok_or("缺少文件路径")?;
            if param_bool(&params, "untracked") {
                let base = std::fs::canonicalize(&root).map_err(|e| format!("无法定位仓库：{e}"))?;
                let full = Path::new(&root).join(&path);
                let canon = std::fs::canonicalize(&full).map_err(|e| format!("无法定位文件 {path}：{e}"))?;
                if !canon.starts_with(&base) {
                    return Err("拒绝删除仓库之外的文件".to_string());
                }
                if canon.is_dir() {
                    std::fs::remove_dir_all(&canon).map_err(|e| format!("删除目录失败：{e}"))?;
                } else {
                    std::fs::remove_file(&canon).map_err(|e| format!("删除文件失败：{e}"))?;
                }
                return Ok(json!({ "ok": true, "output": format!("已删除未跟踪文件 {path}") }));
            }
            let cargs: Vec<String> = vec!["checkout".into(), "--".into(), path.clone()];
            if run_step(&root, &cargs, &mut out).is_err() {
                out.clear();
                let rargs: Vec<String> = vec!["reset".into(), "-q".into(), "HEAD".into(), "--".into(), path.clone()];
                let _ = run_step(&root, &rargs, &mut out);
                out.clear();
                run_step(&root, &cargs, &mut out)?;
            }
            return Ok(json!({ "ok": true, "output": out.trim() }));
        }
        "commit" => {
            let msg = param_str(&params, "message").unwrap_or_default();
            if msg.trim().is_empty() {
                return Err("提交说明不能为空".to_string());
            }
            args.push("commit".into());
            if param_bool(&params, "amend") {
                args.push("--amend".into());
            }
            args.push("-m".into());
            args.push(msg);
        }
        "sync" => {
            let branch = git_try(&root, &["symbolic-ref", "--quiet", "--short", "HEAD"])
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .ok_or("当前处于分离 HEAD 状态，无法同步")?;
            let _ = branch;
            let upstream = git_try(&root, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .ok_or("当前分支尚未设置上游分支，请先推送（Push）发布分支")?;
            let _ = upstream;
            let pull_args: Vec<String> = vec!["pull".into(), "--no-edit".into()];
            run_step(&root, &pull_args, &mut out)?;
            let push_args: Vec<String> = vec!["push".into()];
            run_step(&root, &push_args, &mut out)?;
            return Ok(json!({ "ok": true, "output": out.trim() }));
        }
        "pull_current" => {
            args.extend(["pull".into(), "--no-edit".into()]);
        }
        "push_current" => {
            args.push("push".into());
        }
        "set_config" => {
            let key = param_str(&params, "key").ok_or("缺少配置项")?;
            if !matches!(key.as_str(), "user.name" | "user.email") {
                return Err(format!("不支持的配置项：{key}"));
            }
            let value = param_str(&params, "value").unwrap_or_default();
            if value.trim().is_empty() {
                return Err("配置值不能为空".to_string());
            }
            args.extend(["config".into(), "--local".into(), key, value]);
        }
        "unset_config" => {
            let key = param_str(&params, "key").ok_or("缺少配置项")?;
            if !matches!(key.as_str(), "user.name" | "user.email") {
                return Err(format!("不支持的配置项：{key}"));
            }
            if git_try(&root, &["config", "--local", "--get", &key]).is_none() {
                return Ok(json!({ "ok": true, "output": "" }));
            }
            args.extend(["config".into(), "--local".into(), "--unset-all".into(), key]);
        }
        other => return Err(format!("不支持的 Git 操作：{other}")),
    }
    run_step(&root, &args, &mut out)?;
    Ok(json!({ "ok": true, "output": out.trim() }))
}

fn check_stash_ref(s: &str) -> Result<String, String> {
    let t = s.trim();
    if t == "stash" || (t.starts_with("stash@{") && t.ends_with('}') && t.len() > 8 && t[7..t.len() - 1].chars().all(|c| c.is_ascii_digit())) {
        Ok(t.to_string())
    } else {
        Err(format!("无效的 stash 引用：{s}"))
    }
}

#[tauri::command]
pub async fn git_repo_config(repo: String) -> Result<Value, String> {
    let root = repo_root(&repo)?;
    let get = |args: &[&str]| -> String {
        git_try(&root, args).map(|s| s.trim().to_string()).unwrap_or_default()
    };
    Ok(json!({
        "userName": get(&["config", "--get", "user.name"]),
        "userEmail": get(&["config", "--get", "user.email"]),
        "localUserName": get(&["config", "--local", "--get", "user.name"]),
        "localUserEmail": get(&["config", "--local", "--get", "user.email"]),
    }))
}

/// HUD：会话目录所在仓库的简要状态（分支、未提交改动、领先/落后上游的提交数）。
/// 只读且纯本地：不触发 hooks / fsmonitor，不写索引，不联网。
#[tauri::command]
pub async fn git_brief_status(cwd: String) -> Result<Value, String> {
    let dir = cwd.trim().to_string();
    if dir.is_empty() || !Path::new(&dir).is_dir() {
        return Ok(Value::Null);
    }
    let inside = git_try(&dir, &["rev-parse", "--is-inside-work-tree"])
        .map(|s| s.trim() == "true")
        .unwrap_or(false);
    if !inside {
        return Ok(Value::Null);
    }
    let root = repo_root(&dir)?;
    let head = git_try(&root, &["rev-parse", "--abbrev-ref", "HEAD"])
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let detached = head.is_empty() || head == "HEAD";
    let branch = if detached {
        git_try(&root, &["rev-parse", "--short", "HEAD"])
            .map(|s| s.trim().to_string())
            .unwrap_or_default()
    } else {
        head
    };
    let dirty = git_ok(
        &root,
        &["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain"],
    )
    .map(|s| !s.trim().is_empty())
    .unwrap_or(false);
    let mut ahead: u64 = 0;
    let mut behind: u64 = 0;
    if let Some(up) = git_try(&root, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]) {
        let up = up.trim().to_string();
        if !up.is_empty() {
            if let Some(counts) = git_try(&root, &["rev-list", "--left-right", "--count", &format!("{up}...HEAD")]) {
                // "left" = commits only on the upstream (behind), "right" = only on HEAD (ahead).
                let mut it = counts.split_whitespace();
                if let Some(b) = it.next().and_then(|n| n.parse::<u64>().ok()) {
                    behind = b;
                }
                if let Some(a) = it.next().and_then(|n| n.parse::<u64>().ok()) {
                    ahead = a;
                }
            }
        }
    }
    Ok(json!({
        "root": root,
        "branch": branch,
        "detached": detached,
        "dirty": dirty,
        "ahead": ahead,
        "behind": behind
    }))
}
