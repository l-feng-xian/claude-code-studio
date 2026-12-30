//! Version discovery never invokes an updater. Only an explicit install command
//! can write to the CLI installation, after checking the path and both versions.
use crate::claude::{hide_console, kill_tree, resolve_cli, CliLaunch, Provider, SessionManager};
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::env;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

type Result<T> = std::result::Result<T, String>;

fn package(provider: Provider) -> &'static str {
    match provider {
        Provider::Claude => "@anthropic-ai/claude-code",
        Provider::Codex => "@openai/codex",
    }
}

// Drain both pipes while the command runs. npm may write progress to stderr.
fn capture(mut pipe: impl Read + Send + 'static) -> thread::JoinHandle<String> {
    thread::spawn(move || {
        let mut buf = [0; 4096];
        let mut bytes = Vec::new();
        while let Ok(n) = pipe.read(&mut buf) {
            if n == 0 {
                break;
            }
            bytes.extend_from_slice(&buf[..n]);
            if bytes.len() > 65536 {
                bytes.drain(..32768);
            }
        }
        String::from_utf8_lossy(&bytes).trim().to_owned()
    })
}

fn run(mut cmd: Command, args: &[&str], seconds: u64) -> Result<String> {
    hide_console(&mut cmd);
    if let Some(home) = env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }) {
        if Path::new(&home).is_dir() {
            cmd.current_dir(home);
        }
    }
    let mut child = cmd
        .args(args)
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法启动命令：{e}"))?;
    let stdout = capture(child.stdout.take().unwrap());
    let stderr = capture(child.stderr.take().unwrap());
    let start = Instant::now();
    let status = loop {
        if let Some(s) = child.try_wait().map_err(|e| e.to_string())? {
            break s;
        }
        if start.elapsed() > Duration::from_secs(seconds) {
            kill_tree(&mut child);
            let _ = child.wait();
            if args == ["--version"] {
                return Err("读取本地版本超时，请检查命令能否正常启动".into());
            }
            return Err("操作超时，请检查网络和安装状态后重试".into());
        }
        thread::sleep(Duration::from_millis(60));
    };
    let out = stdout.join().unwrap_or_default();
    let err = stderr.join().unwrap_or_default();
    if status.success() {
        return Ok(out);
    }
    let detail = if err.is_empty() { out } else { err };
    if args != ["--version"] && (detail.contains("EPERM") || detail.contains("EACCES")) {
        return Err("无法写入安装目录。请关闭其他正在使用此 CLI 的程序，并检查目录权限。".into());
    }
    Err(format!(
        "命令失败（{status}） {}",
        detail.chars().take(420).collect::<String>()
    ))
}

fn parse_version(raw: &str) -> Result<Version> {
    raw.split_whitespace()
        .find_map(|v| Version::parse(v.trim_start_matches('v')).ok())
        .ok_or_else(|| "无法识别 CLI 的版本号".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_versions_and_command_allowlist() {
        assert_eq!(RuntimeTool::Node.version("v22.12.0").unwrap(), "22.12.0");
        assert_eq!(RuntimeTool::Npm.version("10.9.2").unwrap(), "10.9.2");
        assert_eq!(
            RuntimeTool::Git
                .version("git version 2.49.0.windows.1")
                .unwrap(),
            "2.49.0.windows.1"
        );
        assert_eq!(
            RuntimeTool::GitBash
                .version("GNU bash, version 5.2.37(1)-release (x86_64-pc-msys)")
                .unwrap(),
            "5.2.37(1)-release"
        );
        assert!(RuntimeTool::Node.version("not installed").is_err());
        assert!(serde_json::from_str::<RuntimeTool>(r#""gitBash""#).is_ok());
        assert!(serde_json::from_str::<RuntimeTool>(r#""other.exe""#).is_err());
    }

    #[test]
    fn missing_and_broken_executables_are_distinct() {
        let missing = probe_version(Err("missing".into()), |_| unreachable!());
        assert!(!missing.found && missing.path.is_empty());
        let broken = probe_version(Ok(CliLaunch::Direct(env::temp_dir())), |_| unreachable!());
        assert!(!broken.found && !broken.path.is_empty() && broken.error.is_some());
    }

    #[test]
    #[ignore = "read local executable versions on the host"]
    fn live_environment() {
        for provider in [Provider::Claude, Provider::Codex] {
            let info = local(provider);
            println!("{provider:?}: {} {:?}", info.version, info.error);
        }
        for (name, tool) in [
            ("Node", RuntimeTool::Node),
            ("npm", RuntimeTool::Npm),
            ("Git", RuntimeTool::Git),
            ("Git Bash", RuntimeTool::GitBash),
        ] {
            if let Some(info) = tool.inspect() {
                println!("{name}: {} {:?}", info.version, info.error);
            }
        }
    }

    #[test]
    fn cli_versions_and_release_order() {
        let claude = parse_version("2.1.9 (Claude Code)").unwrap();
        let codex = parse_version("codex-cli 0.180.0").unwrap();
        assert_eq!(claude.to_string(), "2.1.9");
        assert_eq!(codex.to_string(), "0.180.0");
        assert!(parse_version("v2.1.10").unwrap() > claude);
        assert!(parse_version("0.180.0-alpha.2").unwrap() < codex);
        assert!(parse_version("not installed").is_err());
        assert!(parse_version("1.0.0+local")
            .unwrap()
            .cmp_precedence(&Version::new(1, 0, 0))
            .is_eq());
    }

    #[test]
    fn releases_must_be_stable_and_match_the_requested_package() {
        let release = br#"{"name":"@openai/codex","version":"1.2.3"}"#;
        assert_eq!(
            registry_version(Provider::Codex, release)
                .unwrap()
                .to_string(),
            "1.2.3"
        );
        assert!(registry_version(Provider::Claude, release).is_err());
        for name in [
            "",
            "latest",
            "1.0.0-beta.1",
            "1.0.0+build",
            "1.0.0 && other",
        ] {
            let raw = serde_json::json!({"name":"@openai/codex","version":name}).to_string();
            assert!(registry_version(Provider::Codex, raw.as_bytes()).is_err());
        }
    }

    #[test]
    fn update_lock_is_exclusive_per_provider_and_released_on_error() {
        let manager = SessionManager::new();
        let result: Result<()> = manager.0.for_update(Provider::Claude, || {
            assert!(manager.0.for_update(Provider::Claude, || Ok(())).is_err());
            assert!(manager.0.for_update(Provider::Codex, || Ok(())).is_ok());
            Err("failed".into())
        });
        assert!(result.is_err());
        assert!(manager.0.for_update(Provider::Claude, || Ok(())).is_ok());
    }

    #[test]
    #[cfg(windows)]
    fn simulated_global_install_uses_only_matching_package() {
        let base = env::temp_dir().join(format!("ccs npm mock {}", std::process::id()));
        std::fs::create_dir(&base).unwrap();
        let npm = base.join("npm.cmd");
        let modules = base.join("node_modules");
        std::fs::write(
            &npm,
            concat!(
                "@echo off\r\n",
                "if \"%~1\"==\"root\" (echo %~dp0node_modules& exit /b 0)\r\n",
                "if not \"%~1\"==\"install\" exit /b 1\r\n",
                "if not \"%~2\"==\"--global\" exit /b 1\r\n",
                "echo %~5>\"%~dp0target.txt\"\r\n",
            ),
        )
        .unwrap();
        for provider in [Provider::Claude, Provider::Codex] {
            let dir = modules.join(package(provider));
            std::fs::create_dir_all(&dir).unwrap();
            let exe = dir.join("mock.exe");
            std::fs::write(&exe, b"").unwrap();
            upgrade(
                provider,
                &CliLaunch::Direct(exe.clone()),
                &Version::new(3, 4, 5),
                Some(npm.clone()),
            )
            .unwrap();
            let target = std::fs::read_to_string(base.join("target.txt")).unwrap();
            assert_eq!(target.trim(), format!("{}@3.4.5", package(provider)));
            std::fs::remove_file(exe).unwrap();
        }
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    #[ignore = "requires installed CLIs and registry access, read-only"]
    fn live_version_check() {
        let root = run(Command::new(npm_path().unwrap()), &["root", "--global"], 15).unwrap();
        for provider in [Provider::Claude, Provider::Codex] {
            let info = local(provider);
            assert!(info.found, "{:?}", info.error);
            let global = npm_installation(Path::new(&info.path), Path::new(&root), provider);
            println!("{provider:?} local={} global_npm={global}", info.version);
            let result = check(provider).unwrap();
            println!(
                "{provider:?} latest={} available={}",
                result.latest, result.available
            );
        }
    }
}

#[derive(Serialize)]
pub struct CliInfo {
    found: bool,
    path: String,
    version: String,
    error: Option<String>,
}

fn local(provider: Provider) -> CliInfo {
    probe_version(resolve_cli(provider), |text| {
        parse_version(text).map(|v| v.to_string())
    })
}

fn probe_version(launch: Result<CliLaunch>, parse: impl FnOnce(&str) -> Result<String>) -> CliInfo {
    let path = launch
        .as_ref()
        .map(CliLaunch::path_string)
        .unwrap_or_default();
    let version = launch
        .and_then(|launch| run(launch.command(), &["--version"], 12))
        .and_then(|text| parse(&text));
    match version {
        Ok(version) => CliInfo {
            found: true,
            path,
            version,
            error: None,
        },
        Err(error) => CliInfo {
            found: false,
            path,
            version: String::new(),
            error: Some(error),
        },
    }
}

fn registry_version(provider: Provider, bytes: &[u8]) -> Result<Version> {
    let info: Value = serde_json::from_slice(bytes).map_err(|_| "npm 返回了无效数据")?;
    if info["name"] != package(provider) {
        return Err("npm 返回的包名不匹配".into());
    }
    let version =
        Version::parse(info["version"].as_str().unwrap_or("")).map_err(|_| "npm 版本号无效")?;
    if !version.pre.is_empty() || !version.build.is_empty() {
        return Err("未找到正式发布的版本".into());
    }
    Ok(version)
}

fn latest(provider: Provider) -> Result<Version> {
    let url = format!(
        "https://registry.npmjs.org/{}/latest",
        package(provider).replace('/', "%2f")
    );
    let mut bytes = Vec::new();
    let status = crate::update::http::get(
        &url,
        &[
            ("User-Agent", "ClaudeCodeStudio"),
            ("Accept", "application/json"),
        ],
        512 * 1024,
        &mut |chunk| {
            bytes.extend_from_slice(chunk);
            Ok(())
        },
    )?;
    if status != 200 {
        return Err(format!("npm 版本查询失败（HTTP {status}）"));
    }
    registry_version(provider, &bytes)
}

#[derive(Serialize)]
pub struct Check {
    local: CliInfo,
    latest: String,
    available: bool,
}

fn check(provider: Provider) -> Result<Check> {
    let local = local(provider);
    let latest = latest(provider)?;
    let available = local.found
        && latest
            .cmp_precedence(&parse_version(&local.version)?)
            .is_gt();
    Ok(Check {
        local,
        latest: latest.to_string(),
        available,
    })
}

fn on_path(name: &str) -> Option<PathBuf> {
    let paths = env::var_os("PATH")?;
    env::split_paths(&paths)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|path| path.is_file())
}

fn npm_path() -> Option<PathBuf> {
    on_path(if cfg!(windows) { "npm.cmd" } else { "npm" })
}

fn git_path() -> Option<PathBuf> {
    on_path(if cfg!(windows) { "git.exe" } else { "git" })
}

// Do not mistake Windows' WSL bash.exe launcher for Git Bash.
fn git_bash_path() -> Option<PathBuf> {
    if let Some(path) = env::var_os("CLAUDE_CODE_GIT_BASH_PATH").map(PathBuf::from) {
        if path.is_absolute() && path.is_file() {
            return Some(path);
        }
    }
    let mut roots = Vec::new();
    if let Some(git) = git_path() {
        // Git for Windows exposes git.exe in cmd, bin or mingw64/bin.
        if let Some(root) = git.parent().and_then(Path::parent) {
            roots.push(root.to_path_buf());
            if root.ends_with("mingw64")
                || root.ends_with("mingw32")
                || root.ends_with("clangarm64")
            {
                if let Some(parent) = root.parent() {
                    roots.push(parent.to_path_buf());
                }
            }
        }
    }
    if let Some(dir) = env::var_os("ProgramFiles") {
        roots.push(PathBuf::from(dir).join("Git"));
    }
    if let Some(dir) = env::var_os("LOCALAPPDATA") {
        roots.push(PathBuf::from(dir).join("Programs/Git"));
    }
    roots
        .into_iter()
        .flat_map(|root| [root.join("bin/bash.exe"), root.join("usr/bin/bash.exe")])
        .find(|path| path.is_file())
}

// Only these local version probes are accessible to the WebView.
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RuntimeTool {
    Node,
    Npm,
    Git,
    GitBash,
}

impl RuntimeTool {
    fn version(self, text: &str) -> Result<String> {
        match self {
            Self::Node | Self::Npm => parse_version(text).map(|v| v.to_string()),
            // Keep vendor suffixes such as 2.49.0.windows.1.
            Self::Git | Self::GitBash => text
                .split_whitespace()
                .find(|part| part.starts_with(|c: char| c.is_ascii_digit()) && part.contains('.'))
                .map(|part| part.chars().take(80).collect())
                .ok_or_else(|| "无法识别版本号".into()),
        }
    }

    fn inspect(self) -> Option<CliInfo> {
        let path = match self {
            Self::Node => on_path(if cfg!(windows) { "node.exe" } else { "node" }),
            Self::Npm => npm_path(),
            Self::Git => git_path(),
            Self::GitBash if cfg!(windows) => git_bash_path(),
            Self::GitBash => return None,
        };
        let launch = path
            .map(CliLaunch::Direct)
            .ok_or_else(|| "未找到可执行文件".to_owned());
        Some(probe_version(launch, |s| self.version(s)))
    }
}

#[tauri::command]
pub async fn get_runtime_info(tool: RuntimeTool) -> Result<Option<CliInfo>> {
    tauri::async_runtime::spawn_blocking(move || tool.inspect())
        .await
        .map_err(|e| e.to_string())
}

fn npm_installation(path: &Path, root: &Path, provider: Provider) -> bool {
    let pkg = root.join(package(provider));
    let (Ok(exe), Ok(dir)) = (path.canonicalize(), pkg.canonicalize()) else {
        return false;
    };
    if exe.starts_with(&dir) {
        return true;
    }
    // Older npm installations may run the .cmd shim directly.
    #[cfg(windows)]
    if let Some(prefix) = root.parent() {
        let shim = prefix.join(if provider == Provider::Codex {
            "codex.cmd"
        } else {
            "claude.cmd"
        });
        return shim.canonicalize().is_ok_and(|p| p == exe);
    }
    false
}

fn upgrade(
    provider: Provider,
    launch: &CliLaunch,
    version: &Version,
    npm: Option<PathBuf>,
) -> Result<()> {
    if provider == Provider::Claude
        && env::var_os("DISABLE_UPDATES").is_some_and(|v| v != "0" && !v.is_empty())
    {
        return Err("当前环境已设置 DISABLE_UPDATES，无法更新 Claude Code".into());
    }
    let path = PathBuf::from(launch.path_string());
    if let Some(npm) = npm {
        if let Ok(root) = run(Command::new(&npm), &["root", "--global"], 15) {
            if npm_installation(&path, Path::new(root.trim()), provider) {
                // Versions come only from the checked registry response, never from the webview.
                let spec = format!("{}@{version}", package(provider));
                run(
                    Command::new(npm),
                    &["install", "--global", "--no-audit", "--no-fund", &spec],
                    240,
                )?;
                return Ok(());
            }
        }
    }
    if path
        .components()
        .any(|p| p.as_os_str().eq_ignore_ascii_case("node_modules"))
    {
        return Err("此 CLI 不在当前 npm 的全局目录中，请使用原安装环境更新".into());
    }
    // An older Codex may interpret "update" as a prompt. Require a real subcommand.
    let help = run(launch.command(), &["--help"], 15)?;
    if !help.lines().any(|line| {
        matches!(
            line.split_whitespace().next(),
            Some("update" | "update|upgrade")
        )
    }) {
        return Err("当前安装不支持内置更新，请用原安装工具升级后重新检查".into());
    }
    run(launch.command(), &["update"], 240)?;
    Ok(())
}

#[tauri::command]
pub async fn get_cli_info(provider: Provider) -> Result<CliInfo> {
    tauri::async_runtime::spawn_blocking(move || local(provider))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn check_cli_update(provider: Provider) -> Result<Check> {
    tauri::async_runtime::spawn_blocking(move || check(provider))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn install_cli_update(
    state: tauri::State<'_, SessionManager>,
    provider: Provider,
    expected_path: String,
    expected_current: String,
    expected_latest: String,
) -> Result<Check> {
    let manager = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        manager.for_update(provider, || {
            let before = check(provider)?;
            let launch = resolve_cli(provider)?;
            if !before.available
                || before.local.path != expected_path
                || launch.path_string() != expected_path
                || before.local.version != expected_current
                || before.latest != expected_latest
            {
                return Err("安装位置或版本已变化，请重新检查后确认".into());
            }
            let target = parse_version(&before.latest)?;
            upgrade(provider, &launch, &target, npm_path())?;
            let after = local(provider);
            if !after.found {
                return Err(after
                    .error
                    .unwrap_or_else(|| "更新后无法读取版本，请重新检查".into()));
            }
            let actual = parse_version(&after.version)?;
            if !actual
                .cmp_precedence(&parse_version(&expected_current)?)
                .is_gt()
            {
                return Err(format!(
                    "更新后仍检测到 v{}，请检查安装路径、发布通道或包管理器限制",
                    after.version
                ));
            }
            Ok(Check {
                local: after,
                latest: before.latest,
                available: actual.cmp_precedence(&target).is_lt(),
            })
        })
    })
    .await
    .map_err(|e| e.to_string())?
}
