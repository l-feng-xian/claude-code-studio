mod claude;
mod cli_update;
mod codex;
mod codex_sessions;
mod models;
mod history;
mod fsops;
mod git;
mod update;

use tauri::{Emitter, Manager};

/// 为未打包桌面应用注册 AUMID 显示名称与图标，让 Windows 通知主体显示当前应用而不是 Windows PowerShell。
fn ensure_toast_identity() {
    #[cfg(windows)]
    {
        use std::sync::Once;
        static ONCE: Once = Once::new();
        ONCE.call_once(|| {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let icon_bytes: &[u8] = include_bytes!("../icons/128x128@2x.png");
            let icon_path = std::env::var_os("APPDATA")
                .map(|a| {
                    let dir = std::path::PathBuf::from(a).join("com.claudecodestudio.app");
                    let _ = std::fs::create_dir_all(&dir);
                    let p = dir.join("notification-icon.png");
                    if std::fs::read(&p).map(|b| b != icon_bytes).unwrap_or(true) {
                        let _ = std::fs::write(&p, icon_bytes);
                    }
                    p
                })
                .filter(|p| p.is_file());
            let reg = |args: &[&str]| {
                let _ = std::process::Command::new("reg")
                    .args(args)
                    .creation_flags(CREATE_NO_WINDOW)
                    .output();
            };
            let key = r"HKCU\Software\Classes\AppUserModelId\com.claudecodestudio.app";
            reg(&["add", key, "/v", "DisplayName", "/t", "REG_SZ", "/d", "Claude Code Studio", "/f"]);
            if let Some(p) = &icon_path {
                let s = p.to_string_lossy().to_string();
                reg(&["add", key, "/v", "IconUri", "/t", "REG_EXPAND_SZ", "/d", &s, "/f"]);
            }
            reg(&["add", key, "/v", "IconBackgroundColor", "/t", "REG_SZ", "/d", "FF1C1C20", "/f"]);
            reg(&["add", key, "/v", "ShowInSettings", "/t", "REG_DWORD", "/d", "1", "/f"]);
        });
    }
}

/// Bind the target to this notification, independent of the currently selected tab.
#[tauri::command]
async fn notify_task_done(
    app: tauri::AppHandle,
    tab_id: String,
    title: String,
    body: String,
    request_id: Option<String>,
) -> Result<(), String> {
    let interactive = request_id.is_some();
    let activate = move || {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
            let _ = app.emit("cc://notification-click", serde_json::json!({
                "tabId": tab_id, "requestId": request_id
            }));
        }
    };
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        {
            use tauri_winrt_notification::{Duration, Toast};
            // Keep activation independent of banner dismissal. A timeout is not
            // a click, and we don't need a waiting thread for every open toast.
            let toast = Toast::new("com.claudecodestudio.app").title(&title).text1(&body);
            let toast = if interactive {
                toast.duration(Duration::Long).add_button("查看会话", "open")
            } else {
                toast.sound(None)
            };
            toast.on_activated(move |_| {
                activate();
                Ok(())
            }).show().map_err(|e| e.to_string())
        }
        #[cfg(not(windows))]
        {
            use notify_rust::NotificationResponse;
            let mut n = notify_rust::Notification::new();
            n.summary(&title).body(&body).appname("Claude Code Studio");
            if interactive {
                n.action("open", "查看会话");
            }
            let handle = n.show().map_err(|e| e.to_string())?;
            handle.wait_for_response(|resp: &NotificationResponse| {
                if matches!(resp, NotificationResponse::Default | NotificationResponse::Action(_)) {
                    activate();
                }
            }).map_err(|e| e.to_string())
        }
    }).await.map_err(|e| e.to_string())?
}

/// Trim WebView2's baseline footprint (mostly its GPU/compositor process) for
/// this text-heavy UI. An explicit WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS value
/// always wins so power users can override it.
fn configure_webview2_low_memory() {
    #[cfg(windows)]
    {
        let existing = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
        if existing.trim().is_empty() {
            std::env::set_var(
                "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
                "--in-process-gpu --disable-gpu --disable-gpu-compositing \
                 --disable-spell-checking \
                 --disable-features=Translate,msWebOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion,AutofillServerCommunication,OptimizationHints,MediaRouter,SpellCheck,BackForwardCache \
                 --disable-background-networking --disable-sync --disable-extensions \
                 --disable-component-update --disable-application-cache --disable-gpu-shader-disk-cache \
                 --disk-cache-size=1048576 --media-cache-size=1048576 --no-first-run",
            );
        }
    }
}

pub fn run() {
    configure_webview2_low_memory();
    let mut context = tauri::generate_context!();
    // Optional isolation hook: run a test / second copy with its own config, state.json and
    // WebView2 profile, so it does not touch a running installed copy.
    if let Some(dir) = std::env::var_os("CCS_APP_DIR") {
        if !dir.is_empty() {
            context.config_mut().app.app_directories_override = Some(
                tauri::utils::config::AppDirectoriesOverride::Root(std::path::PathBuf::from(dir)),
            );
        }
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|_| {
            ensure_toast_identity();
            Ok(())
        })
        .manage(claude::SessionManager::new())
        .invoke_handler(tauri::generate_handler![
            cli_update::get_cli_info,
            models::list_models,
            cli_update::get_runtime_info,
            cli_update::check_cli_update,
            cli_update::install_cli_update,
            notify_task_done,
            fsops::load_app_state,
            fsops::save_app_state,
            fsops::default_project_dir,
            fsops::list_dir,
            fsops::search_files,
            fsops::list_sessions,
            fsops::delete_session,
            fsops::import_vscode_sessions,
            fsops::scan_local_sessions,
            codex_sessions::import_codex_sessions,
            codex_sessions::codex_macros,
            fsops::load_session,
            fsops::read_file_preview,
            fsops::read_media_bytes,
            fsops::fs_delete,
            fsops::fs_paste,
            fsops::fs_rename,
            fsops::write_text_file,
            fsops::reveal_in_explorer,
            fsops::open_external_path,
            fsops::fork_session_transcript,
            fsops::paths_exist,
            fsops::hud_config_counts,
            claude::session_prepare,
            claude::session_send,
            claude::session_stop,
            claude::session_interrupt,
            claude::session_set_mode,
            claude::session_set_model,
            claude::session_respond_permission,
            claude::session_rewind_files,
            git::git_list_repos,
            git::git_graph_load,
            git::git_commit_details,
            git::git_working_details,
            git::git_compare_files,
            git::git_file_diff,
            git::git_action,
            git::git_repo_config,
            git::git_brief_status,
            update::update_check,
            update::update_pull,
        ])
        .build(context)
        .expect("error while building Claude Code Studio")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(mgr) = app_handle.try_state::<claude::SessionManager>() {
                    mgr.kill_all();
                }
            }
        });
}
