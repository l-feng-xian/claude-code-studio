// In-app update check and pull.
//
// - `update_check` asks GitHub (or a mirror given by CCS_UPDATE_API_BASE for tests):
//   first the latest release; when the repository has no releases yet, the `version`
//   field of package.json on `main`.
// - `update_pull` fetches the update: a release's installer / portable asset is downloaded
//   into the app's local data dir; a source-only repository is updated with `git pull
//   --ff-only` when the running app lives in a checkout (or the source archive is
//   downloaded otherwise).
//
// HTTP goes through WinHTTP (part of Windows, honours the system proxy and TLS setup), so
// the app needs no HTTP client crate.
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::Manager;

const DEFAULT_API_BASE: &str = "https://api.github.com/repos/l-feng-xian/claude-code-studio";
const REPO_HTML_URL: &str = "https://github.com/l-feng-xian/claude-code-studio";

fn api_base() -> String {
    std::env::var("CCS_UPDATE_API_BASE")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_API_BASE.to_string())
}

/* ----------------------------- HTTP (WinHTTP) ----------------------------- */

#[cfg(windows)]
pub(crate) mod http {
    use std::ffi::c_void;
    use std::ptr;

    type Handle = *mut c_void;

    const ACCESS_TYPE_AUTOMATIC_PROXY: u32 = 4;
    const ACCESS_TYPE_DEFAULT_PROXY: u32 = 0;
    const FLAG_SECURE: u32 = 0x0080_0000;
    const QUERY_STATUS_CODE: u32 = 19;
    const QUERY_FLAG_NUMBER: u32 = 0x2000_0000;
    const OPTION_REDIRECT_POLICY: u32 = 88;
    // Follow redirects, but never from https down to http.
    const REDIRECT_DISALLOW_HTTPS_TO_HTTP: u32 = 1;

    #[link(name = "winhttp")]
    extern "system" {
        fn WinHttpOpen(
            agent: *const u16,
            access_type: u32,
            proxy: *const u16,
            proxy_bypass: *const u16,
            flags: u32,
        ) -> Handle;
        fn WinHttpConnect(session: Handle, server: *const u16, port: u16, reserved: u32) -> Handle;
        fn WinHttpOpenRequest(
            connect: Handle,
            verb: *const u16,
            object: *const u16,
            version: *const u16,
            referrer: *const u16,
            accept_types: *const *const u16,
            flags: u32,
        ) -> Handle;
        fn WinHttpSetTimeouts(h: Handle, resolve: i32, connect: i32, send: i32, receive: i32) -> i32;
        fn WinHttpSetOption(h: Handle, option: u32, buffer: *mut c_void, len: u32) -> i32;
        fn WinHttpSendRequest(
            request: Handle,
            headers: *const u16,
            headers_len: u32,
            optional: *mut c_void,
            optional_len: u32,
            total_len: u32,
            context: usize,
        ) -> i32;
        fn WinHttpReceiveResponse(request: Handle, reserved: *mut c_void) -> i32;
        fn WinHttpQueryHeaders(
            request: Handle,
            info_level: u32,
            name: *const u16,
            buffer: *mut c_void,
            buffer_len: *mut u32,
            index: *mut u32,
        ) -> i32;
        fn WinHttpReadData(request: Handle, buffer: *mut c_void, to_read: u32, read: *mut u32) -> i32;
        fn WinHttpCloseHandle(h: Handle) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetLastError() -> u32;
    }

    struct Guard(Handle);
    impl Drop for Guard {
        fn drop(&mut self) {
            unsafe {
                WinHttpCloseHandle(self.0);
            }
        }
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    struct Url {
        secure: bool,
        host: String,
        port: u16,
        path: String,
    }

    fn parse_url(raw: &str) -> Result<Url, String> {
        let (scheme, rest) = raw.split_once("://").ok_or_else(|| "无效的地址".to_string())?;
        let secure = match scheme.to_ascii_lowercase().as_str() {
            "https" => true,
            "http" => false,
            _ => return Err("不支持的地址协议".to_string()),
        };
        let (host_port, path) = match rest.find('/') {
            Some(i) => (&rest[..i], &rest[i..]),
            None => (rest, "/"),
        };
        let (host, port) = match host_port.rsplit_once(':') {
            Some((h, p)) if !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()) => {
                (h.to_string(), p.parse::<u16>().map_err(|_| "无效的端口".to_string())?)
            }
            _ => (host_port.to_string(), if secure { 443 } else { 80 }),
        };
        if host.is_empty() {
            return Err("无效的地址".to_string());
        }
        Ok(Url { secure, host, port, path: path.to_string() })
    }

    /// GET `url`; every response body chunk is handed to `sink`. Returns the HTTP status code.
    pub fn get(
        url: &str,
        headers: &[(&str, &str)],
        max_bytes: usize,
        sink: &mut dyn FnMut(&[u8]) -> Result<(), String>,
    ) -> Result<u16, String> {
        let u = parse_url(url)?;
        unsafe {
            let agent = wide("ClaudeCodeStudio");
            let mut session = WinHttpOpen(agent.as_ptr(), ACCESS_TYPE_AUTOMATIC_PROXY, ptr::null(), ptr::null(), 0);
            if session.is_null() {
                session = WinHttpOpen(agent.as_ptr(), ACCESS_TYPE_DEFAULT_PROXY, ptr::null(), ptr::null(), 0);
            }
            if session.is_null() {
                return Err(format!("无法初始化 HTTP 会话（错误 {}）", GetLastError()));
            }
            let session = Guard(session);
            WinHttpSetTimeouts(session.0, 8000, 10000, 20000, 30000);

            let host = wide(&u.host);
            let connect = WinHttpConnect(session.0, host.as_ptr(), u.port, 0);
            if connect.is_null() {
                return Err(format!("无法连接 {}（错误 {}）", u.host, GetLastError()));
            }
            let connect = Guard(connect);

            let verb = wide("GET");
            let object = wide(&u.path);
            let flags = if u.secure { FLAG_SECURE } else { 0 };
            let req = WinHttpOpenRequest(connect.0, verb.as_ptr(), object.as_ptr(), ptr::null(), ptr::null(), ptr::null(), flags);
            if req.is_null() {
                return Err(format!("无法创建 HTTP 请求（错误 {}）", GetLastError()));
            }
            let req = Guard(req);
            let mut policy = REDIRECT_DISALLOW_HTTPS_TO_HTTP;
            WinHttpSetOption(req.0, OPTION_REDIRECT_POLICY, &mut policy as *mut u32 as *mut c_void, 4);

            let mut header_text = String::new();
            for (k, v) in headers {
                header_text.push_str(k);
                header_text.push_str(": ");
                header_text.push_str(v);
                header_text.push_str("\r\n");
            }
            let header_wide = wide(&header_text);
            let (h_ptr, h_len): (*const u16, u32) = if header_text.is_empty() {
                (ptr::null(), 0)
            } else {
                (header_wide.as_ptr(), u32::MAX)
            };
            if WinHttpSendRequest(req.0, h_ptr, h_len, ptr::null_mut(), 0, 0, 0) == 0 {
                return Err(format!("发送请求失败（错误 {}）", GetLastError()));
            }
            if WinHttpReceiveResponse(req.0, ptr::null_mut()) == 0 {
                return Err(format!("读取响应失败（错误 {}）", GetLastError()));
            }
            let mut status: u32 = 0;
            let mut status_len: u32 = 4;
            if WinHttpQueryHeaders(
                req.0,
                QUERY_STATUS_CODE | QUERY_FLAG_NUMBER,
                ptr::null(),
                &mut status as *mut u32 as *mut c_void,
                &mut status_len,
                ptr::null_mut(),
            ) == 0
            {
                return Err(format!("无法读取响应状态（错误 {}）", GetLastError()));
            }
            let mut buf = vec![0u8; 32 * 1024];
            let mut total = 0usize;
            loop {
                let mut read: u32 = 0;
                if WinHttpReadData(req.0, buf.as_mut_ptr() as *mut c_void, buf.len() as u32, &mut read) == 0 {
                    return Err(format!("读取响应内容失败（错误 {}）", GetLastError()));
                }
                if read == 0 {
                    break;
                }
                total += read as usize;
                if total > max_bytes {
                    return Err("响应内容过大".to_string());
                }
                sink(&buf[..read as usize])?;
            }
            Ok(status as u16)
        }
    }
}

#[cfg(not(windows))]
pub(crate) mod http {
    pub fn get(
        _url: &str,
        _headers: &[(&str, &str)],
        _max_bytes: usize,
        _sink: &mut dyn FnMut(&[u8]) -> Result<(), String>,
    ) -> Result<u16, String> {
        Err("自动更新暂只支持 Windows".to_string())
    }
}

fn http_get(url: &str, accept: &str, ua: &str) -> Result<(u16, Vec<u8>), String> {
    let mut out: Vec<u8> = Vec::new();
    let status = http::get(
        url,
        &[
            ("User-Agent", ua),
            ("Accept", accept),
            ("X-GitHub-Api-Version", "2022-11-28"),
        ],
        8 * 1024 * 1024,
        &mut |chunk| {
            out.extend_from_slice(chunk);
            Ok(())
        },
    )?;
    Ok((status, out))
}

fn http_download(url: &str, dest: &Path, ua: &str, api_binary: bool, max_bytes: u64) -> Result<u64, String> {
    let mut file = File::create(dest).map_err(|e| format!("无法创建文件：{e}"))?;
    let mut total: u64 = 0;
    let headers: Vec<(&str, &str)> = if api_binary {
        // The REST asset endpoint answers 302 to the CDN; winhttp follows it.
        vec![
            ("User-Agent", ua),
            ("Accept", "application/octet-stream"),
            ("X-GitHub-Api-Version", "2022-11-28"),
        ]
    } else {
        vec![("User-Agent", ua)]
    };
    let result = http::get(url, &headers, 512 * 1024 * 1024, &mut |chunk| {
        total += chunk.len() as u64;
        if total > max_bytes {
            return Err("更新包过大".to_string());
        }
        file.write_all(chunk).map_err(|e| format!("写入文件失败：{e}"))
    });
    match result {
        Ok(200) => Ok(total),
        Ok(code) => {
            drop(file);
            let _ = fs::remove_file(dest);
            Err(format!("下载失败（HTTP {code}）"))
        }
        Err(e) => {
            drop(file);
            let _ = fs::remove_file(dest);
            Err(e)
        }
    }
}

/* ----------------------------- versions ----------------------------- */

fn ver_parts(v: &str) -> Vec<u64> {
    let core = v
        .trim()
        .trim_start_matches(|c| c == 'v' || c == 'V')
        .split(['-', '+'])
        .next()
        .unwrap_or("");
    core.split('.')
        .map(|p| {
            p.chars()
                .take_while(|c| c.is_ascii_digit())
                .collect::<String>()
                .parse::<u64>()
                .unwrap_or(0)
        })
        .collect()
}

fn version_cmp(a: &str, b: &str) -> i32 {
    let pa = ver_parts(a);
    let pb = ver_parts(b);
    for i in 0..3 {
        let x = pa.get(i).copied().unwrap_or(0);
        let y = pb.get(i).copied().unwrap_or(0);
        if x != y {
            return if x > y { 1 } else { -1 };
        }
    }
    0
}

fn sanitize_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ' ') { c } else { '_' })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.').to_string();
    if trimmed.is_empty() {
        "update.bin".to_string()
    } else if trimmed.len() > 120 {
        trimmed[trimmed.len() - 120..].to_string()
    } else {
        trimmed
    }
}

/* ----------------------------- check ----------------------------- */

#[tauri::command]
pub fn update_check(app: tauri::AppHandle) -> Result<Value, String> {
    let current = app.package_info().version.to_string();
    let base = api_base();
    let ua = format!("ClaudeCodeStudio/{current}");
    let mut kind = "release";
    let latest: String;
    let mut title = String::new();
    let mut notes = String::new();
    let html_url: String;
    let mut assets: Vec<Value> = Vec::new();

    let (status, body) = http_get(&format!("{base}/releases/latest"), "application/vnd.github+json", &ua)?;
    if status == 200 {
        let v: Value = serde_json::from_slice(&body).map_err(|e| format!("解析更新信息失败：{e}"))?;
        latest = v
            .get("tag_name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .trim_start_matches(|c| c == 'v' || c == 'V')
            .to_string();
        title = v.get("name").and_then(Value::as_str).unwrap_or("").to_string();
        notes = v.get("body").and_then(Value::as_str).unwrap_or("").to_string();
        html_url = v.get("html_url").and_then(Value::as_str).unwrap_or("").to_string();
        if let Some(arr) = v.get("assets").and_then(Value::as_array) {
            for a in arr {
                let name = a.get("name").and_then(Value::as_str).unwrap_or("");
                let browser = a.get("browser_download_url").and_then(Value::as_str).unwrap_or("");
                // The REST asset URL (api.github.com) redirects to the CDN: downloadable even where
                // github.com itself is unreachable, as long as the API host is.
                let api = a.get("url").and_then(Value::as_str).unwrap_or(browser);
                if !name.is_empty() && !browser.is_empty() {
                    assets.push(json!({
                        "name": name,
                        "url": api,
                        "browserUrl": browser,
                        "size": a.get("size").and_then(Value::as_u64).unwrap_or(0)
                    }));
                }
            }
        }
    } else if status == 404 {
        // No releases published yet: the repository's package.json version is the latest version.
        kind = "repo";
        let (s2, b2) = http_get(&format!("{base}/contents/package.json?ref=main"), "application/vnd.github.raw+json", &ua)?;
        if s2 != 200 {
            return Err(format!("检查更新失败（HTTP {s2}）"));
        }
        let v: Value = serde_json::from_slice(&b2).map_err(|e| format!("解析版本信息失败：{e}"))?;
        latest = v.get("version").and_then(Value::as_str).unwrap_or("").trim().to_string();
        html_url = REPO_HTML_URL.to_string();
    } else {
        return Err(format!("检查更新失败（HTTP {status}）"));
    }
    if latest.is_empty() {
        return Err("远端没有可用的版本号".to_string());
    }
    let available = version_cmp(&latest, &current) > 0;
    Ok(json!({
        "current": current,
        "latest": latest,
        "available": available,
        "kind": kind,
        "title": title,
        "notes": notes,
        "htmlUrl": html_url,
        "assets": assets
    }))
}

/* ----------------------------- pull ----------------------------- */

fn find_repo_root() -> Option<PathBuf> {
    if let Some(root) = std::env::var_os("CCS_UPDATE_REPO_ROOT") {
        let p = PathBuf::from(root);
        if p.join(".git").exists() {
            return Some(p);
        }
    }
    let mut starts: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            starts.push(dir.to_path_buf());
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        starts.push(cwd);
    }
    for start in starts {
        let mut cur = Some(start.as_path());
        for _ in 0..9 {
            let dir = match cur {
                Some(d) => d,
                None => break,
            };
            if dir.join(".git").exists() && dir.join("package.json").is_file() {
                return Some(dir.to_path_buf());
            }
            cur = dir.parent();
        }
    }
    None
}

fn git_command(root: &Path, args: &[&str]) -> Result<std::process::Output, String> {
    let mut cmd = std::process::Command::new("git");
    cmd.arg("-C").arg(root).args(args);
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd.output().map_err(|e| format!("无法运行 git：{e}"))
}

fn tail_lines(text: &str, n: usize) -> String {
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    lines[lines.len().saturating_sub(n)..].join("\n")
}

#[tauri::command]
pub fn update_pull(
    app: tauri::AppHandle,
    kind: String,
    version: String,
    asset_name: Option<String>,
    asset_url: Option<String>,
    asset_browser_url: Option<String>,
) -> Result<Value, String> {
    let current = app.package_info().version.to_string();
    let ua = format!("ClaudeCodeStudio/{current}");

    if kind == "release" {
        let url = asset_url.ok_or_else(|| "该版本没有可下载的安装包".to_string())?;
        let name = sanitize_file_name(asset_name.as_deref().unwrap_or("update.bin"));
        let dir = app
            .path()
            .app_local_data_dir()
            .map_err(|e| e.to_string())?
            .join("updates");
        fs::create_dir_all(&dir).map_err(|e| format!("无法创建更新目录：{e}"))?;
        let dest = dir.join(&name);
        let api_url = url.contains("api.github.com") || url.contains("/releases/assets/");
        let first = http_download(&url, &dest, &ua, api_url, 400 * 1024 * 1024);
        let bytes = match first {
            Ok(b) => b,
            Err(api_err) => {
                // Fall back to the browser download URL (github.com) when the API route failed.
                match asset_browser_url.as_deref().filter(|u| !u.is_empty() && *u != url) {
                    Some(browser) => http_download(browser, &dest, &ua, false, 400 * 1024 * 1024)
                        .map_err(|browser_err| format!("{api_err}；{browser_err}"))?,
                    None => return Err(api_err),
                }
            }
        };
        return Ok(json!({
            "ok": true,
            "kind": "release",
            "path": dest.to_string_lossy(),
            "name": name,
            "version": version,
            "bytes": bytes
        }));
    }

    // Source-only repository: update the local checkout with git when the app lives in one.
    if let Some(root) = find_repo_root() {
        let before = git_command(&root, &["rev-parse", "--short", "HEAD"])
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default();
        let out = git_command(&root, &["pull", "--ff-only"])?;
        if !out.status.success() {
            let err = tail_lines(
                &format!("{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)),
                4,
            );
            return Err(format!("git pull 失败：{}", if err.is_empty() { "未知错误".to_string() } else { err }));
        }
        let after = git_command(&root, &["rev-parse", "--short", "HEAD"])
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default();
        let pkg_version = fs::read_to_string(root.join("package.json"))
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| v.get("version").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_default();
        let output = tail_lines(
            &format!("{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)),
            6,
        );
        return Ok(json!({
            "ok": true,
            "kind": "source-git",
            "root": root.to_string_lossy(),
            "before": before,
            "after": after,
            "updated": !before.is_empty() && before != after,
            "version": pkg_version,
            "output": output
        }));
    }

    // Portable copy outside a checkout: fetch the source archive.
    let base = api_base();
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("updates");
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建更新目录：{e}"))?;
    let name = format!("claude-code-studio-source-v{}.zip", sanitize_file_name(&version));
    let dest = dir.join(&name);
    let bytes = http_download(&format!("{base}/zipball/main"), &dest, &ua, false, 200 * 1024 * 1024)?;
    Ok(json!({
        "ok": true,
        "kind": "source-zip",
        "path": dest.to_string_lossy(),
        "name": name,
        "version": version,
        "bytes": bytes
    }))
}
