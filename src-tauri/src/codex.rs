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

pub struct Codex {
    db: History,
    cfg: SessionConfig,
    id: String,
    thread: Option<String>,
    ready: bool,
    turn: Option<String>,
    model: String,
    pending: HashMap<String, Value>,
    approvals: HashMap<String, Value>,
    last_text: String,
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
            Some("document") if src["type"]=="text" => json!({"type":"text","text":format!("附件 {}\n{}", block["title"],src["data"].as_str().unwrap_or_default())}),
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
            .approve(&sent, ask["request_id"].as_str().unwrap(), false)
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
            json!({"method":"turn/completed","params":{"turn":{"id":"one","status":"completed"}}}),
        ] {
            bridge.receive(&sent, message, &tx).unwrap();
        }
        let events: Vec<_> = rx.try_iter().collect();
        assert_eq!(events[2]["event"]["delta"]["text"], "ok");
        assert_eq!(events.last().unwrap()["subtype"], "success");
        let history = bridge.db.merge("studio", None, "project").unwrap();
        assert_eq!(history["events"].as_array().unwrap().len(), 2);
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
        } else if let Some(turn) = &self.turn {
            json!({"method":"turn/steer","id":key,"params":{"threadId":self.thread,"expectedTurnId":turn,"input":input(&content,None)?}})
        } else {
            self.turn_request(&content)?
        };
        h.write_json(&request)?;
        self.pending.insert(key, message);
        Ok(())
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

    pub fn approve(&mut self, h: &impl Transport, key: &str, allow: bool) -> Result<()> {
        let id = self.approvals.remove(key).ok_or("审批请求已结束")?;
        h.write_json(&json!({"id":id,"result":{"decision":if allow {"accept"} else {"decline"}}}))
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
            let file = method == "item/fileChange/requestApproval";
            if !foreign && (file || method == "item/commandExecution/requestApproval") {
                let request = format!("codex-{}-{id}", self.id);
                self.approvals.insert(request.clone(), id.clone());
                let input = if file {
                    json!({"grantRoot":p["grantRoot"],"reason":p["reason"]})
                } else {
                    json!({"command":p["command"],"cwd":p["cwd"],"network":p["networkApprovalContext"]})
                };
                emit(
                    json!({"type":"control_request","request_id":request,"request":{"subtype":"can_use_tool",
                    "tool_name":if file {"Codex 文件修改"} else {"Bash"},"input":input,
                    "tool_use_id":p["itemId"],"description":p["reason"]}}),
                );
                return Ok(());
            }
            // Unsupported server requests fail closed, without leaving the turn blocked.
            return h.write_json(
                &json!({"id":id,"error":{"code":-32601,"message":"Unsupported request"}}),
            );
        }
        if foreign {
            return Ok(());
        }
        match method {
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
                    "commandExecution" | "fileChange" | "mcpToolCall" | "webSearch" => {
                        let (name, input, output) = match kind {
                            "commandExecution" => (
                                "Bash",
                                json!({"command":item["command"]}),
                                item["aggregatedOutput"].clone(),
                            ),
                            "fileChange" => (
                                "Codex 文件修改",
                                json!({"changes":item["changes"]}),
                                item["status"].clone(),
                            ),
                            "mcpToolCall" => (
                                "MCP",
                                json!({"server":item["server"],"tool":item["tool"],"arguments":item["arguments"]}),
                                item["result"].clone(),
                            ),
                            _ => (
                                "WebSearch",
                                json!({"query":item["query"]}),
                                item["action"].clone(),
                            ),
                        };
                        if done {
                            let failed =
                                matches!(item["status"].as_str(), Some("declined" | "failed"));
                            let content = output
                                .as_str()
                                .map(str::to_owned)
                                .unwrap_or_else(|| output.to_string());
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
                emit(json!({"type":"codex_usage","id":p["turnId"],"usage":p["tokenUsage"]}))
            }
            "turn/completed" => {
                let turn = &p["turn"];
                if turn["id"].as_str() != self.turn.as_deref() {
                    return Ok(());
                }
                self.turn = None;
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
