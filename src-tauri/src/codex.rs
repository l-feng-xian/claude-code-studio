//! One stdio app-server per active Codex tab. Translate v2 JSON-RPC into the
//! same UI events as the Claude transport. Never send Studio ids as thread ids.
use crate::claude::SessionConfig;
use crate::history::{now, History};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::mpsc::Sender;
// Keep protocol handling independent of the child process and Tauri.
pub(crate) trait Transport {
    fn write_json(&self, value: &Value) -> Result<()>;
}

type Result<T> = std::result::Result<T, String>;

enum RequestKind {
    Decision,
    Questions,
    Permissions(Value),
}

pub struct Codex {
    db: History,
    cfg: SessionConfig,
    id: String,
    thread: Option<String>,
    ready: bool,
    turn: Option<String>,
    model: String,
    pending: HashMap<String, Value>,
    approvals: HashMap<String, (Value, RequestKind)>,
    last_text: String,
    compacting: bool,
    usage: Option<Value>,
    started: i64,
}

fn input(content: &[Value], history: Option<&str>) -> Result<Vec<Value>> {
    let mut items = Vec::new();
    if let Some(text) = history {
        items.push(json!({"type":"text","text":text}));
    }
    for block in content {
        let src = &block["source"];
        items.push(match block["type"].as_str() {
            Some("text") => json!({"type":"text","text":block["text"]}),
            Some("document") if src["type"]=="file" && src["media_type"]=="application/pdf" => {
                let path = std::path::Path::new(src["path"].as_str().unwrap_or_default());
                if !path.is_absolute() || !path.is_file() {
                    return Err("PDF 路径无效或文件已移动，请重新选择".into());
                }
                json!({"type":"text","text":format!("PDF 本地文件路径为 {}，请使用本地工具读取。",src["path"])})
            }
            Some("document") if src["type"]=="text" => json!({"type":"text","text":format!("附件 {}\n{}", block["title"].as_str().unwrap_or("file"),src["data"].as_str().unwrap_or_default())}),
            Some("image") => json!({"type":"image","url":format!("data:{};base64,{}",src["media_type"].as_str().unwrap_or("image/png"),src["data"].as_str().unwrap_or_default())}),
            _ => return Err("Codex 支持文本和图片附件，请移除 PDF 后重试".into())
        });
    }
    Ok(items)
}

fn thread_request(cfg: &SessionConfig, thread: Option<&str>) -> Value {
    let read = cfg.mode == "plan";
    let mut params = json!({"cwd":cfg.cwd, "sandbox": if read {"read-only"} else {"workspace-write"},
        "approvalPolicy":if read {"never"} else {"on-request"}});
    if let Some(model) = &cfg.model {
        params["model"] = json!(model);
    }
    if let Some(id) = thread {
        params["threadId"] = json!(id);
    }
    json!({"method":if thread.is_some() {"thread/resume"} else {"thread/start"},"id":"thread","params":params})
}

fn stream(event: Value) -> Value {
    json!({"type":"stream_event","event":event})
}

// Keep the file reference in history. Escape Markdown delimiters and URL
// fragments without embedding the generated image bytes in every replay.
pub(crate) fn generated_image(item: &Value) -> Option<String> {
    let path = item["savedPath"]
        .as_str()
        .or_else(|| item["saved_path"].as_str())?;
    if path.is_empty() || path.contains(['\r', '\n']) {
        return None;
    }
    let path = path
        .replace('\\', "/")
        .replace('%', "%25")
        .replace('#', "%23")
        .replace('?', "%3F")
        .replace('<', "%3C")
        .replace('>', "%3E")
        .replace('&', "%26");
    Some(format!("![Codex 生成的图片](<{path}>)"))
}

fn tool_content(output: &Value) -> Value {
    if let Some(items) = output["content"]
        .as_array()
        .filter(|items| items.iter().any(|i| i["type"] == "image"))
    {
        return Value::Array(
            items
                .iter()
                .map(|item| {
                    if item["type"] == "image" {
                        json!({"type":"image","source":{"type":"base64","data":item["data"],
                    "media_type":item["mimeType"].as_str().unwrap_or("image/png")}})
                    } else if item["type"] == "text" {
                        item.clone()
                    } else {
                        json!({"type":"text","text":item.to_string()})
                    }
                })
                .collect(),
        );
    }
    output
        .as_str()
        .map(|s| json!(s))
        .unwrap_or_else(|| json!(output.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    impl Transport for std::cell::RefCell<Vec<Value>> {
        fn write_json(&self, value: &Value) -> Result<()> {
            self.borrow_mut().push(value.clone());
            Ok(())
        }
    }

    #[test]
    fn app_server_round_trip() {
        let sent = std::cell::RefCell::new(Vec::new());
        let cfg: SessionConfig = serde_json::from_value(json!({
            "provider":"codex","tabId":"tab","cwd":"project","conversationId":"studio",
            "handoff":"previous"
        }))
        .unwrap();
        let db = History::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        let mut bridge = Codex::new(db, &cfg).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        bridge
            .send(
                &sent,
                vec![json!({"type":"text","text":"hello"})],
                Some("user".into()),
            )
            .unwrap();
        for message in [
            json!({"id":"init","result":{}}),
            json!({"id":"thread","result":{"thread":{"id":"native"},"model":"test"}}),
            json!({"id":"turn","result":{"turn":{"id":"one"}}}),
            json!({"id":0,"method":"item/commandExecution/requestApproval","params":{"threadId":"native","command":"test"}}),
        ] {
            bridge.receive(&sent, message, &tx).unwrap();
        }
        let init = rx.try_recv().unwrap();
        assert_eq!(init["session_id"], "studio");
        let ask = rx.try_recv().unwrap();
        bridge
            .respond(&sent, ask["request_id"].as_str().unwrap(), &json!({"behavior":"deny"}))
            .unwrap();
        let messages = sent.borrow();
        let start = messages
            .iter()
            .find(|v| v["method"] == "turn/start")
            .unwrap();
        assert_eq!(start["params"]["input"][0]["text"], "previous");
        assert_eq!(
            *messages.last().unwrap(),
            json!({"id":0,"result":{"decision":"decline"}})
        );
        drop(messages);
        for message in [
            json!({"method":"item/started","params":{"item":{"id":"m","type":"agentMessage"}}}),
            json!({"method":"item/agentMessage/delta","params":{"delta":"ok"}}),
            json!({"method":"item/completed","params":{"item":{"id":"m","type":"agentMessage","text":"ok"}}}),
            json!({"method":"item/completed","params":{"item":{"id":"img","type":"imageGeneration","savedPath":"C:\\out\\test #1.png"}}}),
            json!({"method":"turn/completed","params":{"turn":{"id":"one","status":"completed"}}}),
        ] {
            bridge.receive(&sent, message, &tx).unwrap();
        }
        let events: Vec<_> = rx.try_iter().collect();
        assert_eq!(events[2]["event"]["delta"]["text"], "ok");
        assert_eq!(events.last().unwrap()["subtype"], "success");
        let history = bridge.db.merge("studio", None, "project").unwrap();
        assert_eq!(history["events"].as_array().unwrap().len(), 3);
        assert_eq!(
            history["events"][2]["message"]["content"][0]["text"],
            "![Codex 生成的图片](<C:/out/test %231.png>)"
        );
        assert!(!history.to_string().contains("previous"));
        assert_eq!(
            bridge
                .db
                .metadata("studio", "project")
                .unwrap()
                .unwrap()
                .1
                .as_deref(),
            Some("native")
        );
        bridge
            .send(
                &sent,
                vec![json!({"type":"text","text":"next"})],
                Some("user2".into()),
            )
            .unwrap();
        assert_eq!(
            sent.borrow().last().unwrap()["params"]["input"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn interactive_requests_route_by_id_and_resolve_once() {
        let sent = std::cell::RefCell::new(Vec::new());
        let cfg = serde_json::from_value(json!({
            "provider":"codex","tabId":"tab","cwd":"project","conversationId":"studio"
        })).unwrap();
        let db = History::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        let mut bridge = Codex::new(db, &cfg).unwrap();
        bridge.thread = Some("native".into());
        let (tx, rx) = std::sync::mpsc::channel();
        let ask = json!({"method":"item/tool/requestUserInput","id":1,"params":{
            "threadId":"native","questions":[{"id":"q","question":"Which?"}]
        }});
        bridge.receive(&sent, ask.clone(), &tx).unwrap();
        let card = rx.try_recv().unwrap();
        assert_eq!(card["request"]["tool_name"], "AskUserQuestion");
        let key = card["request_id"].as_str().unwrap();
        let answer = json!({"behavior":"allow","updatedInput":{"answers":{"q":"A"}}});
        bridge.respond(&sent, key, &answer).unwrap();
        assert_eq!(sent.borrow()[0], json!({"id":1,"result":{"answers":{"q":{"answers":["A"]}}}}));
        assert!(bridge.respond(&sent, key, &answer).is_err());
        bridge.receive(&sent, ask, &tx).unwrap();
        let _ = rx.try_recv().unwrap();
        bridge.receive(&sent, json!({"method":"serverRequest/resolved",
            "params":{"threadId":"native","requestId":1}}), &tx).unwrap();
        assert_eq!(rx.try_recv().unwrap()["type"], "control_cancel_request");
        assert!(bridge.respond(&sent, key, &answer).is_err());
        for allowed in [false, true] {
            let profile = json!({"network":{"enabled":true}});
            bridge.receive(&sent, json!({"method":"item/permissions/requestApproval","id":2,
                "params":{"threadId":"native","permissions":profile}}), &tx).unwrap();
            let card = rx.try_recv().unwrap();
            bridge.respond(&sent, card["request_id"].as_str().unwrap(),
                &json!({"behavior":if allowed {"allow"} else {"deny"}})).unwrap();
            let sent = sent.borrow();
            let result = &sent.last().unwrap()["result"];
            assert_eq!(result["permissions"], if allowed {profile} else {json!({})});
            assert_eq!(result["scope"], "turn");
        }
    }

    #[test]
    fn tool_images_survive_replay() {
        let content = tool_content(&json!({"content":[{"type":"text","text":"ok"},
            {"type":"image","data":"YWJj","mimeType":"image/webp"}]}));
        let saved =
            crate::fsops::trim_transcript_event(&json!({"type":"user","message":{"content":[
                {"type":"tool_result","tool_use_id":"tool","content":content}
            ]}}))
            .unwrap();
        let blocks = &saved["message"]["content"][0]["content"];
        assert_eq!(blocks[0]["text"], "ok");
        assert_eq!(blocks[1]["source"]["media_type"], "image/webp");
        assert_eq!(blocks[1]["source"]["data"], "YWJj");
    }

    #[test]
    fn compact_resumes_native_thread_and_routes_status_without_sending_chat() {
        let sent = std::cell::RefCell::new(Vec::new());
        let cfg: SessionConfig = serde_json::from_value(json!({
            "provider":"codex","tabId":"tab","cwd":"project","conversationId":"studio"
        }))
        .unwrap();
        let mut db = History::init(rusqlite::Connection::open_in_memory().unwrap()).unwrap();
        db.begin("studio", "project", "project", "test", Some("native"), &[])
            .unwrap();
        let mut bridge = Codex::new(db, &cfg).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        bridge
            .send(
                &sent,
                vec![json!({"type":"codex_compact"})],
                Some("client".into()),
            )
            .unwrap();
        for event in [
            json!({"id":"init","result":{}}),
            json!({"id":"thread","result":{"thread":{"id":"native"}}}),
            json!({"id":"compact","result":{}}),
            json!({"method":"turn/started","params":{"threadId":"native","turn":{"id":"tc"}}}),
            json!({"method":"turn/plan/updated","params":{"threadId":"other","plan":[]}}),
            json!({"method":"account/rateLimits/updated","params":{"rateLimits":{"primary":{"usedPercent":17}}}}),
            json!({"method":"turn/plan/updated","params":{"threadId":"native","plan":[{"step":"check","status":"inProgress"}]}}),
            json!({"method":"thread/tokenUsage/updated","params":{"threadId":"native","turnId":"tc","tokenUsage":{"last":{"totalTokens":23}}}}),
            json!({"method":"item/completed","params":{"item":{"type":"contextCompaction"}}}),
            json!({"method":"turn/completed","params":{"turn":{"id":"tc","status":"completed"}}}),
        ] {
            bridge.receive(&sent, event, &tx).unwrap();
        }
        let written = sent.borrow();
        assert_eq!(written.last().unwrap()["method"], "thread/compact/start");
        assert_eq!(written.last().unwrap()["params"]["threadId"], "native");
        assert!(!written.iter().any(|e| e["method"] == "turn/start"));
        let events: Vec<_> = rx.try_iter().collect();
        assert_eq!(events[0]["type"], "codex_limits");
        assert_eq!(events[1]["type"], "codex_plan");
        assert_eq!(events[2]["type"], "codex_usage");
        assert_eq!(events[3]["subtype"], "compact_boundary");
        assert_eq!(events[4]["subtype"], "success");
        assert_eq!(
            bridge.db.merge("studio", None, "project").unwrap()["events"][0]["type"],
            "codex_usage"
        );
    }

    #[test]
    fn native_resume_and_permissions() {
        let mut cfg: SessionConfig = serde_json::from_value(json!({
            "provider":"codex","tabId":"tab","cwd":"project","conversationId":"studio",
            "mode":"plan","model":"custom"
        }))
        .unwrap();
        let start = thread_request(&cfg, None);
        assert_eq!(start["method"], "thread/start");
        assert!(start["params"]["threadId"].is_null());
        assert_eq!(start["params"]["sandbox"], "read-only");
        assert_eq!(start["params"]["approvalPolicy"], "never");
        cfg.mode = "default".into();
        let resume = thread_request(&cfg, Some("native"));
        assert_eq!(resume["method"], "thread/resume");
        assert_eq!(resume["params"]["threadId"], "native");
        assert_eq!(resume["params"]["sandbox"], "workspace-write");
        assert_eq!(resume["params"]["approvalPolicy"], "on-request");
    }

    #[test]
    fn handoff_and_attachments() {
        let items=input(&[
            json!({"type":"text","text":"question"}),
            json!({"type":"document","title":"file","source":{"type":"text","data":"contents"}}),
            json!({"type":"image","source":{"media_type":"image/png","data":"YWJj"}})
        ],Some("prior")).unwrap();
        assert_eq!(items[0]["text"], "prior");
        assert_eq!(items[1]["text"], "question");
        assert!(items[2]["text"].as_str().unwrap().contains("contents"));
        assert_eq!(items[3]["url"], "data:image/png;base64,YWJj");
        assert!(input(
            &[json!({"type":"document","source":{"media_type":"application/pdf"}})],
            None
        )
        .is_err());
    }
}

impl Codex {
    pub fn new(db: History, cfg: &SessionConfig) -> Result<Self> {
        let id = cfg.conversation_id.clone().ok_or("缺少会话 ID")?;
        let thread = db.metadata(&id, &cfg.cwd)?.and_then(|(_, t)| t);
        Ok(Self {
            db,
            id,
            cfg: cfg.clone(),
            thread,
            ready: false,
            turn: None,
            model: String::new(),
            pending: HashMap::new(),
            approvals: HashMap::new(),
            last_text: String::new(),
            compacting: false,
            usage: None,
            started: 0,
        })
    }

    pub fn send(
        &mut self,
        h: &impl Transport,
        content: Vec<Value>,
        uuid: Option<String>,
    ) -> Result<()> {
        let uuid = uuid.ok_or("缺少消息 ID")?;
        let compact = content.len() == 1 && content[0]["type"] == "codex_compact";
        if self.compacting || (compact && (self.turn.is_some() || self.thread.is_none())) {
            return Err("请在已有且空闲的 Codex 线程中压缩上下文".into());
        }
        let key = if self.turn.is_some() {
            format!("steer-{uuid}")
        } else {
            "turn".into()
        };
        if self.pending.contains_key(&key) {
            return Err("Codex 正在启动，请稍后再插入消息".into());
        }
        let message = json!({"type":"user","uuid":uuid,"timestamp":now(),"message":{"role":"user","content":content}});
        let request = if !self.ready {
            json!({"method":"initialize","id":"init","params":{"clientInfo":{"name":"claude_code_studio","title":"Claude Code Studio","version":env!("CARGO_PKG_VERSION")}}})
        } else if compact {
            self.compact_request()
        } else if let Some(turn) = &self.turn {
            json!({"method":"turn/steer","id":key,"params":{"threadId":self.thread,"expectedTurnId":turn,"input":input(&content,None)?}})
        } else {
            self.turn_request(&content)?
        };
        h.write_json(&request)?;
        if compact {
            self.compacting = true;
            self.started = now();
            self.last_text.clear();
        } else {
            self.pending.insert(key, message);
        }
        Ok(())
    }

    fn compact_request(&self) -> Value {
        json!({"method":"thread/compact/start","id":"compact","params":{"threadId":self.thread}})
    }

    fn turn_request(&self, content: &[Value]) -> Result<Value> {
        let mut params =
            json!({"threadId":self.thread,"input":input(content,self.cfg.handoff.as_deref())?});
        if let Some(effort) = &self.cfg.effort {
            params["effort"] = json!(effort);
        }
        Ok(json!({"method":"turn/start","id":"turn","params":params}))
    }

    pub fn interrupt(&self, h: &impl Transport) -> Result<()> {
        let turn = self.turn.as_ref().ok_or("Codex 尚未启动")?;
        h.write_json(&json!({"method":"turn/interrupt","id":"stop","params":{"threadId":self.thread,"turnId":turn}}))
    }

    pub fn respond(&mut self, h: &impl Transport, key: &str, response: &Value) -> Result<()> {
        let (id, kind) = self.approvals.get(key).ok_or("请求已结束")?;
        let allow = response["behavior"] == "allow";
        let result = match kind {
            RequestKind::Decision => json!({"decision":if allow {"accept"} else {"decline"}}),
            RequestKind::Questions => {
                let mut answers = serde_json::Map::new();
                if allow {
                    let values = response["updatedInput"]["answers"].as_object().ok_or("缺少回答")?;
                    for (key, answer) in values {
                        answers.insert(key.clone(), json!({"answers":[answer]}));
                    }
                }
                json!({"answers":answers})
            }
            // Only grant the profile shown in this request, limited to this turn.
            RequestKind::Permissions(profile) => {
                if allow {
                    json!({"permissions":profile,"scope":"turn"})
                } else {
                    json!({"permissions":{},"scope":"turn"})
                }
            }
        };
        h.write_json(&json!({"id":id,"result":result}))?;
        self.approvals.remove(key);
        Ok(())
    }

    fn accept(&mut self, key: &str, tx: &Sender<Value>) -> Result<()> {
        let msg = self.pending.remove(key).ok_or("未知的消息 ID")?;
        let mut event = crate::fsops::trim_transcript_event(&msg).ok_or("无法保存输入消息")?;
        event["provider"] = json!("codex");
        if key == "turn" {
            let title = self.cfg.title.as_deref().unwrap_or("新会话");
            self.db.begin(
                &self.id,
                self.cfg.project.as_deref().unwrap_or(&self.cfg.cwd),
                &self.cfg.cwd,
                title,
                self.thread.as_deref(),
                &[event],
            )?;
            self.cfg.handoff = None;
            self.started = now();
            self.last_text.clear();
            let _=tx.send(json!({"type":"system","subtype":"init","session_id":self.id,"model":self.model,"cwd":self.cfg.cwd}));
        } else {
            self.db.append(&self.id, &event)?;
            let _ = tx.send(
                json!({"type":"command_lifecycle","command_uuid":msg["uuid"],"state":"started"}),
            );
        }
        Ok(())
    }

    pub fn receive(&mut self, h: &impl Transport, v: Value, tx: &Sender<Value>) -> Result<()> {
        let emit = |event| {
            let _ = tx.send(event);
        };
        let method = v["method"].as_str().unwrap_or("");
        let p = &v["params"];
        let id = &v["id"];
        if method.is_empty() {
            let key = id.as_str().unwrap_or("");
            let res = &v["result"];
            if let Some(err) = v.get("error") {
                if key.starts_with("steer-") {
                    if let Some(msg) = self.pending.remove(key) {
                        emit(
                            json!({"type":"command_lifecycle","command_uuid":msg["uuid"],"state":"refused"}),
                        );
                    }
                    return Ok(());
                }
                return Err(format!(
                    "Codex：{}",
                    err["message"].as_str().unwrap_or("请求失败")
                ));
            }
            match key {
                "init" => {
                    h.write_json(&json!({"method":"initialized","params":{}}))?;
                    h.write_json(&thread_request(&self.cfg, self.thread.as_deref()))?;
                }
                "thread" => {
                    self.thread = Some(
                        res["thread"]["id"]
                            .as_str()
                            .ok_or("Codex 未返回线程 ID")?
                            .into(),
                    );
                    self.model = res["model"].as_str().unwrap_or("Codex").into();
                    self.ready = true;
                    if self.compacting {
                        return h.write_json(&self.compact_request());
                    }
                    let content = self.pending["turn"]["message"]["content"]
                        .as_array()
                        .ok_or("消息为空")?;
                    h.write_json(&self.turn_request(content)?)?;
                }
                "turn" => {
                    self.turn = Some(
                        res["turn"]["id"]
                            .as_str()
                            .ok_or("Codex 未返回轮次 ID")?
                            .into(),
                    );
                    self.accept(key, tx)?;
                }
                _ if key.starts_with("steer-") => self.accept(key, tx)?,
                _ => {}
            }
            return Ok(());
        }

        let foreign = p["threadId"]
            .as_str()
            .is_some_and(|tid| Some(tid) != self.thread.as_deref());
        if !id.is_null() {
            let (tool, input, kind) = match method {
                "item/commandExecution/requestApproval" if !foreign => (
                    "Bash", json!({"command":p["command"],"cwd":p["cwd"],"network":p["networkApprovalContext"]}),
                    RequestKind::Decision,
                ),
                "item/fileChange/requestApproval" if !foreign => (
                    "Codex 文件修改", json!({"grantRoot":p["grantRoot"],"reason":p["reason"]}),
                    RequestKind::Decision,
                ),
                "item/tool/requestUserInput" if !foreign && p["questions"].as_array().is_some_and(|q| !q.is_empty()) => (
                    "AskUserQuestion", json!({"questions":p["questions"]}), RequestKind::Questions,
                ),
                "item/permissions/requestApproval" if !foreign && p["permissions"].is_object() => (
                    "Codex 本轮额外权限", json!({"permissions":p["permissions"],"cwd":p["cwd"]}),
                    RequestKind::Permissions(p["permissions"].clone()),
                ),
                _ => return h.write_json(
                    &json!({"id":id,"error":{"code":-32601,"message":"Unsupported request"}}),
                ),
            };
            let request = format!("codex-{}-{id}", self.id);
            self.approvals.insert(request.clone(), (id.clone(), kind));
            emit(json!({"type":"control_request","request_id":request,"request":{"subtype":"can_use_tool",
                "tool_name":tool,"input":input,"tool_use_id":p["itemId"],"description":p["reason"]}}));
            return Ok(());
        }
        if foreign {
            return Ok(());
        }
        match method {
            "serverRequest/resolved" => {
                let request = format!("codex-{}-{}", self.id, p["requestId"]);
                if self.approvals.remove(&request).is_some() {
                    emit(json!({"type":"control_cancel_request","request_id":request}));
                }
            }
            "turn/started" if self.compacting => {
                self.turn = p["turn"]["id"].as_str().map(str::to_owned);
            }
            "turn/plan/updated" => emit(json!({"type":"codex_plan","plan":p["plan"]})),
            "account/rateLimits/updated" => {
                emit(json!({"type":"codex_limits","limits":p["rateLimits"]}))
            }
            "item/started" | "item/completed" => {
                let item = &p["item"];
                let done = method == "item/completed";
                let id = item["id"].as_str().unwrap_or("");
                let kind = item["type"].as_str().unwrap_or("");
                let mut result = None;
                let block = match kind {
                    "agentMessage" if !done => {
                        emit(stream(
                            json!({"type":"message_start","message":{"id":id,"model":self.model}}),
                        ));
                        emit(stream(
                            json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
                        ));
                        return Ok(());
                    }
                    "agentMessage" => {
                        self.last_text = item["text"].as_str().unwrap_or("").into();
                        json!({"type":"text","text":self.last_text})
                    }
                    "contextCompaction" if done => {
                        emit(json!({"type":"system","subtype":"compact_boundary"}));
                        return Ok(());
                    }
                    "plan" if done => json!({"type":"text","text":item["text"]}),
                    "imageGeneration" if done => {
                        let Some(text) = generated_image(item) else {
                            return Ok(());
                        };
                        json!({"type":"text","text":text})
                    }
                    "commandExecution"
                    | "fileChange"
                    | "mcpToolCall"
                    | "webSearch"
                    | "collabAgentToolCall"
                    | "imageView" => {
                        let mcp;
                        let (name, input, output) = match kind {
                            "commandExecution" => (
                                "Bash",
                                json!({"command":item["command"],"cwd":item["cwd"],"actions":item["commandActions"]}),
                                item["aggregatedOutput"].clone(),
                            ),
                            "fileChange" => (
                                "Codex 文件修改",
                                json!({"changes":item["changes"]}),
                                item["status"].clone(),
                            ),
                            "mcpToolCall" => {
                                mcp = format!(
                                    "mcp__{}__{}",
                                    item["server"].as_str().unwrap_or("server"),
                                    item["tool"].as_str().unwrap_or("tool")
                                );
                                (
                                    mcp.as_str(),
                                    item["arguments"].clone(),
                                    item.get("error")
                                        .filter(|v| !v.is_null())
                                        .unwrap_or(&item["result"])
                                        .clone(),
                                )
                            }
                            "collabAgentToolCall" => (
                                "Agent",
                                json!({"subagent_type":item["tool"],"description":item["prompt"],"model":item["model"]}),
                                item["agentsStates"].clone(),
                            ),
                            "imageView" => (
                                "Read",
                                json!({"file_path":item["path"]}),
                                json!("已查看图片"),
                            ),
                            _ => (
                                "WebSearch",
                                json!({"query":item["query"]}),
                                item["action"].clone(),
                            ),
                        };
                        if done {
                            let failed = matches!(
                                item["status"].as_str(),
                                Some("declined" | "failed" | "interrupted")
                            ) || item["exitCode"].as_i64().is_some_and(|n| n != 0)
                                || !item["error"].is_null();
                            let content = tool_content(&output);
                            result = Some(
                                json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":id,"content":content,"is_error":failed}]}}),
                            );
                        }
                        json!({"type":"tool_use","id":id,"name":name,"input":input})
                    }
                    _ => return Ok(()),
                };
                let event = json!({"type":"assistant","message":{"role":"assistant","model":self.model,"id":id,"content":[block]}});
                if !done {
                    emit(event);
                    return Ok(());
                }
                for mut event in std::iter::once(event).chain(result) {
                    event["timestamp"] = json!(now());
                    if let Some(mut saved) = crate::fsops::trim_transcript_event(&event) {
                        saved["provider"] = json!("codex");
                        self.db.append(&self.id, &saved)?;
                    }
                    emit(event);
                }
                if kind == "agentMessage" {
                    emit(stream(json!({"type":"message_stop"})));
                }
            }
            "item/agentMessage/delta" => emit(stream(
                json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":p["delta"]}}),
            )),
            "thread/tokenUsage/updated" => {
                let usage = json!({"type":"codex_usage","provider":"codex","timestamp":now(),"id":p["turnId"],"usage":p["tokenUsage"]});
                self.usage = Some(usage.clone());
                emit(usage)
            }
            "turn/completed" => {
                let turn = &p["turn"];
                if turn["id"].as_str() != self.turn.as_deref() && !self.compacting {
                    return Ok(());
                }
                self.turn = None;
                self.compacting = false;
                if let Some(usage) = self.usage.take() {
                    self.db.append(&self.id, &usage)?;
                }
                self.approvals.clear();
                let ok = turn["status"] == "completed";
                let text = if ok {
                    self.last_text.as_str()
                } else {
                    turn["error"]["message"]
                        .as_str()
                        .unwrap_or("Codex 任务已中断")
                };
                emit(
                    json!({"type":"result","subtype":if ok {"success"} else {"error"},"is_error":!ok,"duration_ms":now()-self.started,"result":text}),
                );
            }
            _ => {}
        }
        Ok(())
    }
}
