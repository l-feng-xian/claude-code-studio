//! Studio stores Codex events beside (never inside) Claude's native transcript.
//! A Studio id can have both a Claude transcript of that name and a Codex thread id.
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::path::Path;
use tauri::{AppHandle, Manager};

type Result<T> = std::result::Result<T, String>;

pub struct History(Connection);

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn key(path: &str) -> String {
    if cfg!(windows) {
        path.replace('/', "\\").to_lowercase()
    } else {
        path.into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_identity_with_independent_threads_and_interleaved_events() {
        let mut db = History::init(Connection::open_in_memory().unwrap()).unwrap();
        let legacy = json!({"sessionId":"abc","events":[
            {"timestamp":"2026-01-01T00:00:00.000Z","uuid":"first"},
            {"timestamp":"2026-01-01T00:00:03.000Z","uuid":"last"}
        ]});
        let prompt = json!({"timestamp":1767225601000i64,"uuid":"prompt","provider":"codex"});
        db.begin(
            "abc",
            "project",
            "project/sub",
            "Hello",
            Some("codex-native"),
            &[prompt],
        )
        .unwrap();
        db.append(
            "abc",
            &json!({"timestamp":1767225602000i64,"uuid":"answer","provider":"codex"}),
        )
        .unwrap();
        assert!(db.metadata("abc", "unrelated").is_err());
        assert_eq!(
            db.metadata("abc", "project/sub")
                .unwrap()
                .unwrap()
                .1
                .as_deref(),
            Some("codex-native")
        );
        let result = db.merge("abc", Some(legacy), "project/sub").unwrap();
        assert_eq!(result["hasClaude"], true);
        let events = result["events"].as_array().unwrap();
        assert_eq!(
            events
                .iter()
                .map(|e| e["uuid"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["first", "prompt", "answer", "last"]
        );
        db.begin("other", "elsewhere", "elsewhere", "other", None, &[])
            .unwrap();
        let mut list = vec![json!({"id":"abc","messages":2,"size":42})];
        db.list(Some("project"), &mut list).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["messages"], 4);
        assert_eq!(list[0]["title"], "Hello");
        db.begin("def", "project", "project/sub", "fork", None, &events[..2])
            .unwrap();
        assert_eq!(db.metadata("def", "project").unwrap().unwrap().1, None);
        assert_eq!(
            db.merge("def", None, "project/sub").unwrap()["hasClaude"],
            false
        );
    }

    #[test]
    fn history_envelope_is_not_replayed_as_a_user_message() {
        let event =
            crate::fsops::trim_transcript_event(&json!({"type":"user","message":{"content":[
                {"type":"text","text":"<ccs-history>\nprevious\n</ccs-history>"},
                {"type":"text","text":"actual question"}
            ]}}))
            .unwrap();
        assert_eq!(
            event["message"]["content"],
            json!([{"type":"text","text":"actual question"}])
        );
    }
}

impl History {
    pub fn open(app: &AppHandle) -> Result<Self> {
        let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Self::init(Connection::open(dir.join("conversations.sqlite")).map_err(|e| e.to_string())?)
    }

    pub(crate) fn init(conn: Connection) -> Result<Self> {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY, project TEXT NOT NULL, cwd TEXT NOT NULL,
            title TEXT NOT NULL, thread TEXT, modified INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS events (
            seq INTEGER PRIMARY KEY, conversation TEXT NOT NULL, data TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS event_order ON events(conversation, seq);",
        )
        .map_err(|e| e.to_string())?;
        Ok(Self(conn))
    }

    pub fn metadata(&self, id: &str, project: &str) -> Result<Option<(String, Option<String>)>> {
        let row = self
            .0
            .query_row(
                "SELECT project,cwd,thread FROM conversations WHERE id=?1",
                [id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| e.to_string())?;
        match row {
            None => Ok(None),
            Some((root, cwd, thread))
                if key(&root) == key(project) || key(&cwd) == key(project) =>
            {
                Ok(Some((cwd, thread)))
            }
            _ => Err("会话与当前项目不匹配".into()),
        }
    }

    pub fn begin(
        &mut self,
        id: &str,
        project: &str,
        cwd: &str,
        title: &str,
        thread: Option<&str>,
        events: &[Value],
    ) -> Result<()> {
        let tx = self.0.transaction().map_err(|e| e.to_string())?;
        let sql = if thread.is_some() {
            "INSERT INTO conversations VALUES (?1,?2,?3,?4,?5,?6)
             ON CONFLICT(id) DO UPDATE SET thread=excluded.thread,modified=excluded.modified"
        } else {
            "INSERT INTO conversations VALUES (?1,?2,?3,?4,?5,?6)"
        };
        tx.execute(sql, params![id, project, cwd, title, thread, now()])
            .map_err(|e| e.to_string())?;
        if !events.is_empty() {
            let mut insert = tx
                .prepare("INSERT INTO events(conversation,data) VALUES (?1,?2)")
                .map_err(|e| e.to_string())?;
            for event in events {
                insert
                    .execute(params![id, event.to_string()])
                    .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())
    }

    pub fn append(&self, id: &str, event: &Value) -> Result<()> {
        self.0
            .execute(
                "INSERT INTO events(conversation,data) VALUES (?1,?2)",
                params![id, event.to_string()],
            )
            .map_err(|e| e.to_string())?;
        self.0
            .execute(
                "UPDATE conversations SET modified=?2 WHERE id=?1",
                params![id, now()],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn merge(&self, id: &str, native: Option<Value>, cwd: &str) -> Result<Value> {
        let mut query = self
            .0
            .prepare("SELECT data FROM events WHERE conversation=?1 ORDER BY seq DESC LIMIT 451")
            .map_err(|e| e.to_string())?;
        let mut rows = query.query([id]).map_err(|e| e.to_string())?;
        let mut events = Vec::new();
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            // Parse directly from SQLite's row buffer before advancing the cursor.
            let data = row
                .get_ref(0)
                .map_err(|e| e.to_string())?
                .as_str()
                .map_err(|e| e.to_string())?;
            let event: Value = serde_json::from_str(data).map_err(|e| e.to_string())?;
            events.push(event);
        }
        events.reverse();
        let has_claude = native.is_some();
        let mut res = native.unwrap_or_else(|| json!({"sessionId":id}));
        if let Some(claude) = res["events"].as_array_mut() {
            events.append(claude);
        }
        events.sort_by_cached_key(|v| {
            v["timestamp"]
                .as_i64()
                .or_else(|| crate::fsops::line_time_ms(v))
                .unwrap_or(0)
        });
        res["truncated"] = json!(res["truncated"] == true || events.len() > 450);
        res["total"] = json!(events.len());
        events.drain(..events.len().saturating_sub(450));
        res["events"] = Value::Array(events);
        res["hasClaude"] = json!(has_claude);
        res["cwd"] = json!(cwd);
        Ok(res)
    }

    pub fn list(&self, project: Option<&str>, sessions: &mut Vec<Value>) -> Result<()> {
        let mut query = self
            .0
            .prepare(
                "SELECT id,project,cwd,title,modified,
          (SELECT count(*) FROM events WHERE conversation=id)
          FROM conversations ORDER BY modified DESC",
            )
            .map_err(|e| e.to_string())?;
        let scope = project.map(key);
        let rows = query
            .query_map([], |r| {
                let root: String = r.get(1)?;
                if scope.as_ref().is_some_and(|p| *p != key(&root)) {
                    return Ok(None);
                }
                let name = Path::new(&root)
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy();
                Ok(Some(
                    json!({"id":r.get::<_,String>(0)?, "projectPath":root,"projectName":name,
                "encodedProject":root,"cwd":r.get::<_,String>(2)?,"title":r.get::<_,String>(3)?,
                "mtime":r.get::<_,i64>(4)?,"messages":r.get::<_,i64>(5)?,"size":0}),
                ))
            })
            .map_err(|e| e.to_string())?;
        let index: std::collections::HashMap<String, usize> = sessions
            .iter()
            .enumerate()
            .filter_map(|(i, v)| Some((v["id"].as_str()?.to_owned(), i)))
            .collect();
        for row in rows {
            let Some(mut item) = row.map_err(|e| e.to_string())? else {
                continue;
            };
            if let Some(&i) = index.get(item["id"].as_str().unwrap_or_default()) {
                let old = &sessions[i];
                item["mtime"] = json!(old["mtime"].as_i64().max(item["mtime"].as_i64()));
                item["size"] = old["size"].clone();
                item["gitBranch"] = old["gitBranch"].clone();
                item["messages"] = json!(
                    old["messages"].as_i64().unwrap_or(0) + item["messages"].as_i64().unwrap_or(0)
                );
                sessions[i] = item;
            } else {
                sessions.push(item);
            }
        }
        Ok(())
    }
}
