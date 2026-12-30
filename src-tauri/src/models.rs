//! Probe the same CLI and project configuration used for a turn. Neither
//! handshake creates a thread or sends user content.
use crate::claude::{kill_tree, resolve_cli, Provider};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    process::Stdio,
    sync::mpsc,
    thread,
    time::Duration,
};

#[derive(Debug, Serialize)]
pub struct Model {
    value: String,
    label: String,
    desc: String,
}

fn append_models(out: &mut Vec<Model>, rows: &Value, provider: Provider) -> Result<(), String> {
    for row in rows.as_array().ok_or("当前 CLI 未返回模型列表")? {
        let id = match provider {
            Provider::Codex => row["model"].as_str().or_else(|| row["id"].as_str()),
            Provider::Claude => row["value"].as_str(),
        };
        let Some(value) = id.map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        if row["hidden"] == true
            || out.iter().any(|m| m.value == value)
            || (provider == Provider::Claude && value == "default")
        {
            continue;
        }
        out.push(Model {
            value: value.into(),
            label: row["displayName"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(value)
                .into(),
            desc: row["description"].as_str().unwrap_or("").into(),
        });
    }
    Ok(())
}

fn exchange(
    provider: Provider,
    mut stdin: impl Write,
    stdout: impl Read,
) -> Result<Vec<Model>, String> {
    let mut send = |v: Value| {
        writeln!(stdin, "{v}")
            .and_then(|_| stdin.flush())
            .map_err(|_| "无法写入 CLI".to_string())
    };
    match provider {
        Provider::Claude => send(
            json!({"type":"control_request","request_id":"models","request":{"subtype":"initialize"}}),
        )?,
        Provider::Codex => send(
            json!({"method":"initialize","id":"init","params":{"clientInfo":{
                "name":"claude_code_studio","title":"Claude Code Studio","version":env!("CARGO_PKG_VERSION")
            }}}),
        )?,
    }
    let mut models = Vec::new();
    for line in BufReader::new(stdout.take(8 * 1024 * 1024)).lines() {
        let line = line.map_err(|_| "无法读取 CLI 响应")?;
        let Ok(v) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        match provider {
            Provider::Claude
                if v["type"] == "control_response" && v["response"]["request_id"] == "models" =>
            {
                append_models(&mut models, &v["response"]["response"]["models"], provider)?;
            }
            Provider::Codex if v["id"] == "init" && v["error"].is_null() => {
                send(json!({"method":"initialized","params":{}}))?;
                send(json!({"method":"model/list","id":"models","params":{}}))?;
                continue;
            }
            Provider::Codex if v["id"] == "models" => {
                append_models(&mut models, &v["result"]["data"], provider)?;
                if let Some(cursor) = v["result"]["nextCursor"].as_str().filter(|s| !s.is_empty()) {
                    send(json!({"method":"model/list","id":"models","params":{"cursor":cursor}}))?;
                    continue;
                }
            }
            _ => continue,
        }
        return if models.is_empty() {
            Err("CLI 没有列出可选模型".into())
        } else {
            Ok(models)
        };
    }
    Err("未收到模型列表，请检查 CLI 版本与登录状态".into())
}

fn probe(provider: Provider, cwd: &str) -> Result<Vec<Model>, String> {
    let mut cmd = resolve_cli(provider)?.command();
    match provider {
        Provider::Claude => cmd.args([
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--no-session-persistence",
        ]),
        Provider::Codex => cmd.arg("app-server"),
    };
    let mut child = cmd
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("无法启动 CLI：{e}"))?;
    let stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(exchange(provider, stdin, stdout));
    });
    let result = rx.recv_timeout(Duration::from_secs(18));
    if !matches!(child.try_wait(), Ok(Some(_))) {
        kill_tree(&mut child);
    }
    let _ = child.wait();
    result.map_err(|_| "读取模型列表超时，请重试")?
}

#[tauri::command]
pub async fn list_models(provider: Provider, cwd: String) -> Result<Vec<Model>, String> {
    tauri::async_runtime::spawn_blocking(move || probe(provider, &cwd))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_protocols_list_models_without_opening_a_session() {
        let mut requests = Vec::new();
        let answer = r#"{"id":"init","result":{}}
{"method":"account/updated"}
{"id":"models","result":{"data":[{"model":"one","displayName":"First"},{"model":"two","hidden":true}],"nextCursor":"next"}}
{"id":"models","result":{"data":[{"model":"one"},{"id":"three"}]}}"#;
        let models = exchange(Provider::Codex, &mut requests, answer.as_bytes()).unwrap();
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].label, "First");
        assert_eq!(models[1].value, "three");
        let sent = String::from_utf8(requests).unwrap();
        assert!(sent.contains("next"));
        assert!(!sent.contains("thread/start"));
        let answer = r#"{"type":"control_response","response":{"request_id":"models","response":{"models":[{"value":"default"},{"value":"sonnet","displayName":"Sonnet"}]}}}"#;
        let models = exchange(Provider::Claude, Vec::new(), answer.as_bytes()).unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].value, "sonnet");
    }

    #[test]
    #[ignore = "requires installed CLIs"]
    fn installed_models() {
        for provider in [Provider::Codex, Provider::Claude] {
            let result = probe(provider, ".");
            println!(
                "{provider:?} model count: {:?}",
                result.as_ref().map(Vec::len)
            );
            assert!(result.is_ok());
        }
    }
}
