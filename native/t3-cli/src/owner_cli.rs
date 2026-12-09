use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use serde_json::{Value, json};

use crate::fallback::{default_base_dir, expand_home};
use crate::mcp_client::{McpError, McpToolSession};

const REFRESH_BEFORE_EXPIRY_MS: u64 = 5 * 60 * 1000;

pub enum FastPathOutcome {
    Handled(i32),
    Fallback,
}

#[derive(Deserialize)]
struct PersistedRuntimeState {
    origin: String,
    #[serde(default)]
    pid: Option<u32>,
}

#[derive(Deserialize)]
struct CachedCredential {
    token: String,
    #[serde(rename = "expiresAtMs")]
    expires_at_ms: u64,
}

struct OwnerSession {
    mcp: McpToolSession,
    origin: String,
}

enum ToolCallErr {
    Unauthorized,
    Unreachable(String),
    Failed(String),
}

impl OwnerSession {
    fn open(base_dir: &Path, command: &str) -> Result<Self, FastPathOutcome> {
        let state_path = base_dir.join("userdata/server-runtime.json");
        let raw_state = match fs::read_to_string(&state_path) {
            Ok(s) => s,
            Err(_) => return Err(FastPathOutcome::Fallback),
        };
        let state: PersistedRuntimeState = match serde_json::from_str(&raw_state) {
            Ok(s) => s,
            Err(_) => return Err(FastPathOutcome::Fallback),
        };
        if let Some(pid) = state.pid {
            #[cfg(unix)]
            {
                let proc_path = format!("/proc/{pid}");
                if Path::new("/proc").exists() && !Path::new(&proc_path).exists() {
                    return Err(FastPathOutcome::Fallback);
                }
            }
        }

        let endpoint = format!("{}/mcp", state.origin.trim_end_matches('/'));
        let client_name = format!("t3-{command}-cli");

        let cred_path = base_dir.join("userdata/secrets/owner-cli-session.json");
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        let cached_auth = fs::read_to_string(&cred_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<CachedCredential>(&raw).ok())
            .filter(|c| c.expires_at_ms > now_ms.saturating_add(REFRESH_BEFORE_EXPIRY_MS))
            .map(|c| format!("Bearer {}", c.token));

        if let Some(auth) = cached_auth {
            match McpToolSession::open(endpoint, auth, &client_name) {
                Ok(mcp) => {
                    return Ok(Self {
                        mcp,
                        origin: state.origin,
                    });
                }
                Err(McpError::Http { status: 401, .. }) => {}
                Err(McpError::Transport(msg)) => {
                    eprintln!("Could not reach the T3 Code server at {}. {msg}", state.origin);
                    return Err(FastPathOutcome::Handled(1));
                }
                Err(err) => {
                    eprintln!("{err}");
                    return Err(FastPathOutcome::Handled(1));
                }
            }
        }

        Err(FastPathOutcome::Fallback)
    }

    fn call_tool(&mut self, tool: &str, args: Value) -> Result<Value, ToolCallErr> {
        let raw = self.mcp.call(tool, args).map_err(|err| match err {
            McpError::Http { status: 401, .. } => ToolCallErr::Unauthorized,
            McpError::Transport(msg) => ToolCallErr::Unreachable(format!(
                "Could not reach the T3 Code server at {}. {msg}",
                self.origin
            )),
            other => ToolCallErr::Failed(other.to_string()),
        })?;

        let is_error = raw
            .get("isError")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if is_error {
            let text = raw
                .get("content")
                .and_then(Value::as_array)
                .and_then(|arr| arr.iter().find_map(|p| p.get("text").and_then(Value::as_str)))
                .unwrap_or("");
            let detail = serde_json::from_str::<Value>(text)
                .ok()
                .and_then(|v| {
                    let code = v.get("code")?.as_str()?;
                    let message = v.get("message")?.as_str()?;
                    Some(format!("{code}: {message}"))
                })
                .unwrap_or_else(|| {
                    if text.is_empty() {
                        "The tool call failed.".to_owned()
                    } else {
                        text.to_owned()
                    }
                });
            return Err(ToolCallErr::Failed(detail));
        }

        raw.get("structuredContent")
            .cloned()
            .ok_or_else(|| {
                ToolCallErr::Failed(format!(
                    "The server sent an unexpected {tool} result. Update the t3 CLI to match the server."
                ))
            })
    }
}

fn handle_tool_err(err: ToolCallErr) -> FastPathOutcome {
    match err {
        ToolCallErr::Unauthorized => FastPathOutcome::Fallback,
        ToolCallErr::Unreachable(msg) | ToolCallErr::Failed(msg) => {
            eprintln!("{msg}");
            FastPathOutcome::Handled(1)
        }
    }
}

fn resolve_base(opt: Option<String>) -> PathBuf {
    match opt {
        Some(raw) if !raw.trim().is_empty() => expand_home(raw.trim()),
        _ => default_base_dir(),
    }
}

pub fn try_owner_fast_path(args: &[String]) -> FastPathOutcome {
    if args.iter().any(|a| a == "--help" || a == "-h") {
        return FastPathOutcome::Fallback;
    }
    match args.first().map(String::as_str) {
        Some("agent") => match args.get(1).map(String::as_str) {
            Some("list") => run_agent_list(&args[2..]),
            _ => FastPathOutcome::Fallback,
        },
        Some("thread") => match args.get(1).map(String::as_str) {
            Some("list") => run_thread_list(&args[2..]),
            Some("show") => run_thread_show(&args[2..]),
            Some("send") => run_thread_send(&args[2..]),
            Some("interrupt") => run_thread_interrupt(&args[2..]),
            _ => FastPathOutcome::Fallback,
        },
        Some("schedule") => match args.get(1).map(String::as_str) {
            Some("list") => run_schedule_list(&args[2..]),
            Some("enable") => run_schedule_set_enabled(&args[2..], true),
            Some("disable") => run_schedule_set_enabled(&args[2..], false),
            _ => FastPathOutcome::Fallback,
        },
        _ => FastPathOutcome::Fallback,
    }
}

fn run_agent_list(args: &[String]) -> FastPathOutcome {
    let mut base_dir: Option<String> = None;
    let mut as_json = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                as_json = true;
                i += 1;
            }
            "--base-dir" if i + 1 < args.len() => {
                base_dir = Some(args[i + 1].clone());
                i += 2;
            }
            arg if arg.starts_with("--base-dir=") => {
                base_dir = Some(arg["--base-dir=".len()..].to_owned());
                i += 1;
            }
            _ => return FastPathOutcome::Fallback,
        }
    }

    let mut session = match OwnerSession::open(&resolve_base(base_dir), "agent") {
        Ok(s) => s,
        Err(outcome) => return outcome,
    };

    let result = match session.call_tool("t3_agent_list", json!({})) {
        Ok(v) => v,
        Err(e) => return handle_tool_err(e),
    };

    if as_json {
        println!("{}", serde_json::to_string(&result).unwrap_or_else(|_| "{}".to_owned()));
        return FastPathOutcome::Handled(0);
    }

    if let Some(homes) = result.get("homes").and_then(Value::as_array) {
        let mut lines = Vec::with_capacity(homes.len());
        for home in homes {
            let handle = home.get("handle").and_then(Value::as_str).unwrap_or("");
            let display = home
                .get("displayName")
                .and_then(Value::as_str)
                .unwrap_or(handle);
            let thread_id = home
                .get("binding")
                .and_then(|b| b.get("threadId"))
                .and_then(Value::as_str)
                .unwrap_or("unbound");
            lines.push(format!("{handle}\t{display}\t{thread_id}"));
        }
        println!("{}", lines.join("\n"));
    }
    FastPathOutcome::Handled(0)
}

fn run_thread_list(args: &[String]) -> FastPathOutcome {
    let mut base_dir: Option<String> = None;
    let mut project_arg = ".".to_owned();
    let mut subagents = "exclude".to_owned();
    let mut status_arg: Option<String> = None;
    let mut as_json = false;
    let mut i = 0;

    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                as_json = true;
                i += 1;
            }
            "--base-dir" if i + 1 < args.len() => {
                base_dir = Some(args[i + 1].clone());
                i += 2;
            }
            arg if arg.starts_with("--base-dir=") => {
                base_dir = Some(arg["--base-dir=".len()..].to_owned());
                i += 1;
            }
            "--project" if i + 1 < args.len() => {
                project_arg = args[i + 1].clone();
                i += 2;
            }
            arg if arg.starts_with("--project=") => {
                project_arg = arg["--project=".len()..].to_owned();
                i += 1;
            }
            "--subagents" if i + 1 < args.len() => {
                subagents = args[i + 1].clone();
                i += 2;
            }
            arg if arg.starts_with("--subagents=") => {
                subagents = arg["--subagents=".len()..].to_owned();
                i += 1;
            }
            "--status" if i + 1 < args.len() => {
                status_arg = Some(args[i + 1].clone());
                i += 2;
            }
            arg if arg.starts_with("--status=") => {
                status_arg = Some(arg["--status=".len()..].to_owned());
                i += 1;
            }
            _ => return FastPathOutcome::Fallback,
        }
    }

    if !matches!(subagents.as_str(), "exclude" | "include" | "only") {
        return FastPathOutcome::Fallback;
    }

    let mut session = match OwnerSession::open(&resolve_base(base_dir), "thread") {
        Ok(s) => s,
        Err(outcome) => return outcome,
    };

    // Resolve project id via t3_project_list.
    let mut projects: Vec<Value> = Vec::new();
    let mut cursor: Option<i64> = Some(0);
    while let Some(c) = cursor {
        let page = match session.call_tool("t3_project_list", json!({ "cursor": c, "limit": 100 }))
        {
            Ok(v) => v,
            Err(e) => return handle_tool_err(e),
        };
        if let Some(arr) = page.get("projects").and_then(Value::as_array) {
            projects.extend(arr.iter().cloned());
        }
        cursor = page.get("nextCursor").and_then(Value::as_i64);
    }

    let resolved_project_id = projects
        .iter()
        .find(|p| p.get("id").and_then(Value::as_str) == Some(project_arg.as_str()))
        .and_then(|p| p.get("id").and_then(Value::as_str))
        .map(ToOwned::to_owned)
        .or_else(|| {
            let abs = fs::canonicalize(&project_arg).ok()?;
            let mut best: Option<(usize, String)> = None;
            for p in &projects {
                let root = p.get("workspaceRoot").and_then(Value::as_str)?;
                let id = p.get("id").and_then(Value::as_str)?;
                let root_abs = fs::canonicalize(root).unwrap_or_else(|_| PathBuf::from(root));
                if abs.starts_with(&root_abs) {
                    let len = root_abs.as_os_str().len();
                    if best.as_ref().is_none_or(|(b, _)| len > *b) {
                        best = Some((len, id.to_owned()));
                    }
                }
            }
            best.map(|(_, id)| id)
        });

    let Some(project_id) = resolved_project_id else {
        return FastPathOutcome::Fallback;
    };

    let statuses: Option<Vec<String>> = status_arg.map(|raw| {
        raw.split(',')
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .collect()
    });

    let mut threads: Vec<Value> = Vec::new();
    let mut next_cursor: Option<i64> = Some(0);
    while let Some(c) = next_cursor {
        let mut payload = json!({
            "projectId": project_id,
            "includeSubagents": subagents == "include",
            "onlySubagents": subagents == "only",
            "limit": 100,
            "cursor": c,
        });
        if let Some(ref st) = statuses {
            payload["statuses"] = json!(st);
        }
        let page = match session.call_tool("t3_thread_list", payload) {
            Ok(v) => v,
            Err(e) => return handle_tool_err(e),
        };
        if let Some(arr) = page.get("threads").and_then(Value::as_array) {
            threads.extend(arr.iter().cloned());
        }
        next_cursor = page.get("nextCursor").and_then(Value::as_i64);
    }

    if as_json {
        println!("{}", serde_json::to_string(&threads).unwrap_or_else(|_| "[]".to_owned()));
        return FastPathOutcome::Handled(0);
    }

    for thread in &threads {
        let tid = thread.get("threadId").and_then(Value::as_str).unwrap_or("");
        let status = thread.get("status").and_then(Value::as_str).unwrap_or("");
        let title = thread.get("title").and_then(Value::as_str).unwrap_or("");
        let child = if thread.get("relationshipToParent").and_then(Value::as_str) == Some("subagent")
        {
            "  (subagent)"
        } else {
            ""
        };
        println!("{tid}  {status:<11}  {title}{child}");
    }
    FastPathOutcome::Handled(0)
}

fn run_thread_show(args: &[String]) -> FastPathOutcome {
    let mut base_dir: Option<String> = None;
    let mut messages_limit: usize = 10;
    let mut as_json = false;
    let mut thread_id: Option<String> = None;
    let mut i = 0;

    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                as_json = true;
                i += 1;
            }
            "--base-dir" if i + 1 < args.len() => {
                base_dir = Some(args[i + 1].clone());
                i += 2;
            }
            arg if arg.starts_with("--base-dir=") => {
                base_dir = Some(arg["--base-dir=".len()..].to_owned());
                i += 1;
            }
            "--messages" if i + 1 < args.len() => {
                match args[i + 1].parse::<usize>() {
                    Ok(n) => messages_limit = n,
                    Err(_) => return FastPathOutcome::Fallback,
                }
                i += 2;
            }
            arg if arg.starts_with("--messages=") => {
                match arg["--messages=".len()..].parse::<usize>() {
                    Ok(n) => messages_limit = n,
                    Err(_) => return FastPathOutcome::Fallback,
                }
                i += 1;
            }
            arg if arg.starts_with('-') => return FastPathOutcome::Fallback,
            pos => {
                if thread_id.is_some() {
                    return FastPathOutcome::Fallback;
                }
                thread_id = Some(pos.trim().to_owned());
                i += 1;
            }
        }
    }

    let Some(tid) = thread_id.filter(|s| !s.is_empty()) else {
        return FastPathOutcome::Fallback;
    };

    let mut session = match OwnerSession::open(&resolve_base(base_dir), "thread") {
        Ok(s) => s,
        Err(outcome) => return outcome,
    };

    let (thread, items) = if messages_limit == 0 {
        let page = match session.call_tool(
            "t3_thread_read",
            json!({ "threadId": tid, "view": "messages", "limit": 1, "runLimit": 1 }),
        ) {
            Ok(v) => v,
            Err(e) => return handle_tool_err(e),
        };
        (page.get("thread").cloned().unwrap_or(Value::Null), Vec::new())
    } else {
        let mut all_items: Vec<Value> = Vec::new();
        let mut after_position: Option<Value> = None;
        let mut last_thread;
        loop {
            let mut payload = json!({
                "threadId": tid,
                "view": "messages",
                "limit": 100,
                "runLimit": 1,
            });
            if let Some(pos) = after_position.take() {
                payload["afterPosition"] = pos;
            }
            let page = match session.call_tool("t3_thread_read", payload) {
                Ok(v) => v,
                Err(e) => return handle_tool_err(e),
            };
            last_thread = page.get("thread").cloned().unwrap_or(Value::Null);
            if let Some(arr) = page.get("items").and_then(Value::as_array) {
                all_items.extend(arr.iter().cloned());
            }
            let has_more = page
                .get("hasMore")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let next_pos = page.get("nextPosition").filter(|v| !v.is_null()).cloned();
            if has_more && next_pos.is_some() {
                after_position = next_pos;
            } else {
                break;
            }
        }
        (last_thread, all_items)
    };

    let conv: Vec<&Value> = items
        .iter()
        .filter(|it| {
            matches!(
                it.get("type").and_then(Value::as_str),
                Some("user_message" | "assistant_message")
            )
        })
        .collect();
    let start = conv.len().saturating_sub(messages_limit);
    let mut rendered_messages: Vec<Value> = Vec::new();

    for item in &conv[start..] {
        let mut text = item
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let mut next_offset = if item
            .get("textTruncated")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            item.get("nextTextOffset").filter(|v| !v.is_null()).cloned()
        } else {
            None
        };
        let item_id = item.get("itemId").cloned().unwrap_or(Value::Null);
        while let Some(offset) = next_offset {
            let page = match session.call_tool(
                "t3_thread_read",
                json!({
                    "threadId": tid,
                    "itemId": item_id,
                    "textOffset": offset,
                    "runLimit": 1,
                }),
            ) {
                Ok(v) => v,
                Err(e) => return handle_tool_err(e),
            };
            let chunk = page
                .get("items")
                .and_then(Value::as_array)
                .and_then(|a| a.first());
            match chunk {
                Some(c) => {
                    if let Some(more) = c.get("text").and_then(Value::as_str) {
                        text.push_str(more);
                    }
                    next_offset = if c
                        .get("textTruncated")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                    {
                        c.get("nextTextOffset").filter(|v| !v.is_null()).cloned()
                    } else {
                        None
                    };
                }
                None => break,
            }
        }
        let role = if item.get("type").and_then(Value::as_str) == Some("user_message") {
            "user"
        } else {
            "assistant"
        };
        rendered_messages.push(json!({
            "role": role,
            "runId": item.get("runId").cloned().unwrap_or(Value::Null),
            "text": text,
        }));
    }

    if as_json {
        println!(
            "{}",
            serde_json::to_string(&json!({ "thread": thread, "messages": rendered_messages }))
                .unwrap_or_else(|_| "{}".to_owned())
        );
        return FastPathOutcome::Handled(0);
    }

    println!(
        "{}",
        thread.get("title").and_then(Value::as_str).unwrap_or("")
    );
    println!(
        "{}  {}  {}/{}",
        thread.get("threadId").and_then(Value::as_str).unwrap_or(""),
        thread.get("status").and_then(Value::as_str).unwrap_or(""),
        thread
            .get("providerInstanceId")
            .and_then(Value::as_str)
            .unwrap_or(""),
        thread.get("model").and_then(Value::as_str).unwrap_or(""),
    );
    if let Some(wt) = thread.get("worktreePath").and_then(Value::as_str) {
        let branch = thread
            .get("branch")
            .and_then(Value::as_str)
            .unwrap_or("(no branch)");
        println!("{branch}  {wt}");
    }
    if let Some(pending) = thread.get("pendingRequestCount").and_then(Value::as_u64) {
        if pending > 0 {
            println!("Waiting for {pending} answer(s).");
        }
    }
    for entry in &rendered_messages {
        let role = entry.get("role").and_then(Value::as_str).unwrap_or("");
        let text = entry.get("text").and_then(Value::as_str).unwrap_or("");
        println!("\n[{role}]\n{text}");
    }
    FastPathOutcome::Handled(0)
}

fn generate_uuid_v4() -> String {
    let mut bytes = [0u8; 16];
    if let Ok(mut f) = fs::File::open("/dev/urandom") {
        let _ = f.read_exact(&mut bytes);
    } else {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        bytes.copy_from_slice(&nanos.to_le_bytes());
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3],
        bytes[4], bytes[5],
        bytes[6], bytes[7],
        bytes[8], bytes[9],
        bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    )
}

fn run_thread_send(args: &[String]) -> FastPathOutcome {
    let mut base_dir: Option<String> = None;
    let mut mode = "queue".to_owned();
    let mut request_id: Option<String> = None;
    let mut as_json = false;
    let mut positionals: Vec<String> = Vec::new();
    let mut i = 0;

    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                as_json = true;
                i += 1;
            }
            "--wait" => return FastPathOutcome::Fallback,
            "--base-dir" if i + 1 < args.len() => {
                base_dir = Some(args[i + 1].clone());
                i += 2;
            }
            arg if arg.starts_with("--base-dir=") => {
                base_dir = Some(arg["--base-dir=".len()..].to_owned());
                i += 1;
            }
            "--mode" if i + 1 < args.len() => {
                mode = args[i + 1].clone();
                i += 2;
            }
            arg if arg.starts_with("--mode=") => {
                mode = arg["--mode=".len()..].to_owned();
                i += 1;
            }
            "--request-id" if i + 1 < args.len() => {
                request_id = Some(args[i + 1].clone());
                i += 2;
            }
            arg if arg.starts_with("--request-id=") => {
                request_id = Some(arg["--request-id=".len()..].to_owned());
                i += 1;
            }
            "-" => {
                positionals.push("-".to_owned());
                i += 1;
            }
            arg if arg.starts_with('-') => return FastPathOutcome::Fallback,
            pos => {
                positionals.push(pos.to_owned());
                i += 1;
            }
        }
    }

    if positionals.len() != 2 || !matches!(mode.as_str(), "auto" | "queue" | "steer" | "restart") {
        return FastPathOutcome::Fallback;
    }

    let thread_id = positionals[0].trim().to_owned();
    let message = if positionals[1] == "-" {
        let mut buf = String::new();
        if io::stdin().read_to_string(&mut buf).is_err() {
            return FastPathOutcome::Fallback;
        }
        buf
    } else {
        positionals[1].clone()
    };

    if thread_id.is_empty() || message.trim().is_empty() {
        return FastPathOutcome::Fallback;
    }

    let mut session = match OwnerSession::open(&resolve_base(base_dir), "thread") {
        Ok(s) => s,
        Err(outcome) => return outcome,
    };

    let client_request_id = match request_id {
        Some(id) => id,
        None => {
            let generated = generate_uuid_v4();
            eprintln!(
                "Request id {generated}. If this times out, rerun with --request-id {generated} to deliver once."
            );
            generated
        }
    };

    let sent = match session.call_tool(
        "t3_thread_send",
        json!({
            "threadId": thread_id,
            "message": message,
            "mode": mode,
            "clientRequestId": client_request_id,
        }),
    ) {
        Ok(v) => v,
        Err(e) => return handle_tool_err(e),
    };

    if as_json {
        println!("{}", serde_json::to_string(&sent).unwrap_or_else(|_| "{}".to_owned()));
        return FastPathOutcome::Handled(0);
    }

    let receipt = sent.get("receipt").and_then(Value::as_object).map(|r| {
        let cmd_id = r.get("commandId").and_then(Value::as_str).unwrap_or("");
        let seq = r.get("sequence").and_then(Value::as_i64).unwrap_or(0);
        let replayed = if r.get("replayed").and_then(Value::as_bool).unwrap_or(false) {
            ", already delivered"
        } else {
            ""
        };
        format!(" Receipt {cmd_id} (sequence {seq}){replayed}.")
    }).unwrap_or_default();

    let delivery = sent.get("delivery").and_then(Value::as_str).unwrap_or("");
    if delivery == "held" {
        let reason = sent.get("holdReason").and_then(Value::as_str).unwrap_or("manual");
        let next = sent
            .get("next")
            .and_then(Value::as_str)
            .unwrap_or("Send with mode auto to start now.");
        println!("Held ({reason}).{receipt} {next}");
    } else {
        let verb = if delivery == "queued" { "Queued" } else { "Sent" };
        println!("{verb}.{receipt}");
    }
    FastPathOutcome::Handled(0)
}

fn run_thread_interrupt(args: &[String]) -> FastPathOutcome {
    let mut base_dir: Option<String> = None;
    let mut as_json = false;
    let mut thread_id: Option<String> = None;
    let mut i = 0;

    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                as_json = true;
                i += 1;
            }
            "--base-dir" if i + 1 < args.len() => {
                base_dir = Some(args[i + 1].clone());
                i += 2;
            }
            arg if arg.starts_with("--base-dir=") => {
                base_dir = Some(arg["--base-dir=".len()..].to_owned());
                i += 1;
            }
            arg if arg.starts_with('-') => return FastPathOutcome::Fallback,
            pos => {
                if thread_id.is_some() {
                    return FastPathOutcome::Fallback;
                }
                thread_id = Some(pos.trim().to_owned());
                i += 1;
            }
        }
    }

    let Some(tid) = thread_id.filter(|s| !s.is_empty()) else {
        return FastPathOutcome::Fallback;
    };

    let mut session = match OwnerSession::open(&resolve_base(base_dir), "thread") {
        Ok(s) => s,
        Err(outcome) => return outcome,
    };

    let res = match session.call_tool("t3_thread_interrupt", json!({ "threadId": tid })) {
        Ok(v) => v,
        Err(e) => return handle_tool_err(e),
    };

    if as_json {
        println!("{}", serde_json::to_string(&res).unwrap_or_else(|_| "{}".to_owned()));
    } else {
        println!("Interrupted.");
    }
    FastPathOutcome::Handled(0)
}

fn task_view(task: &Value) -> Value {
    json!({
        "id": task.get("scheduledTaskId").cloned().unwrap_or(Value::Null),
        "title": task.get("title").cloned().unwrap_or(Value::Null),
        "enabled": task.get("enabled").cloned().unwrap_or(Value::Null),
        "schedule": task.get("schedule").cloned().unwrap_or(Value::Null),
        "projectId": task.get("projectId").cloned().unwrap_or(Value::Null),
        "boundThreadId": task.get("boundThreadId").cloned().unwrap_or(Value::Null),
        "lastRunAt": task.get("lastRunAt").cloned().unwrap_or(Value::Null),
        "lastRunStatus": task.get("lastRunStatus").cloned().unwrap_or(Value::Null),
        "runCount": task.get("runCount").cloned().unwrap_or(Value::Null),
        "nextRunAt": task.get("nextRunAt").cloned().unwrap_or(Value::Null),
    })
}

fn run_schedule_list(args: &[String]) -> FastPathOutcome {
    let mut base_dir: Option<String> = None;
    let mut project_id: Option<String> = None;
    let mut as_json = false;
    let mut i = 0;

    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                as_json = true;
                i += 1;
            }
            "--base-dir" if i + 1 < args.len() => {
                base_dir = Some(args[i + 1].clone());
                i += 2;
            }
            arg if arg.starts_with("--base-dir=") => {
                base_dir = Some(arg["--base-dir=".len()..].to_owned());
                i += 1;
            }
            "--project" if i + 1 < args.len() => {
                project_id = Some(args[i + 1].trim().to_owned());
                i += 2;
            }
            arg if arg.starts_with("--project=") => {
                project_id = Some(arg["--project=".len()..].trim().to_owned());
                i += 1;
            }
            _ => return FastPathOutcome::Fallback,
        }
    }

    let mut session = match OwnerSession::open(&resolve_base(base_dir), "schedule") {
        Ok(s) => s,
        Err(outcome) => return outcome,
    };

    let payload = match project_id {
        Some(pid) => json!({ "projectId": pid }),
        None => json!({}),
    };

    let result = match session.call_tool("list_scheduled_tasks", payload) {
        Ok(v) => v,
        Err(e) => return handle_tool_err(e),
    };

    let tasks = result
        .get("tasks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    if as_json {
        let views: Vec<Value> = tasks.iter().map(task_view).collect();
        println!("{}", serde_json::to_string(&views).unwrap_or_else(|_| "[]".to_owned()));
        return FastPathOutcome::Handled(0);
    }

    for task in &tasks {
        let id = task.get("scheduledTaskId").and_then(Value::as_str).unwrap_or("");
        let state = if task.get("enabled").and_then(Value::as_bool).unwrap_or(false) {
            "enabled"
        } else {
            "disabled"
        };
        let next = task.get("nextRunAt").and_then(Value::as_str).unwrap_or("-");
        let title = task.get("title").and_then(Value::as_str).unwrap_or("");
        println!("{id}  {state:<8}  {next}  {title}");
    }
    FastPathOutcome::Handled(0)
}

fn run_schedule_set_enabled(args: &[String], enabled: bool) -> FastPathOutcome {
    let mut base_dir: Option<String> = None;
    let mut as_json = false;
    let mut task_id: Option<String> = None;
    let mut i = 0;

    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                as_json = true;
                i += 1;
            }
            "--base-dir" if i + 1 < args.len() => {
                base_dir = Some(args[i + 1].clone());
                i += 2;
            }
            arg if arg.starts_with("--base-dir=") => {
                base_dir = Some(arg["--base-dir=".len()..].to_owned());
                i += 1;
            }
            arg if arg.starts_with('-') => return FastPathOutcome::Fallback,
            pos => {
                if task_id.is_some() {
                    return FastPathOutcome::Fallback;
                }
                task_id = Some(pos.trim().to_owned());
                i += 1;
            }
        }
    }

    let Some(id) = task_id.filter(|s| !s.is_empty()) else {
        return FastPathOutcome::Fallback;
    };

    let mut session = match OwnerSession::open(&resolve_base(base_dir), "schedule") {
        Ok(s) => s,
        Err(outcome) => return outcome,
    };

    let task = match session.call_tool(
        "update_scheduled_task",
        json!({ "scheduledTaskId": id, "enabled": enabled }),
    ) {
        Ok(v) => v,
        Err(e) => return handle_tool_err(e),
    };

    if as_json {
        println!(
            "{}",
            serde_json::to_string(&task_view(&task)).unwrap_or_else(|_| "{}".to_owned())
        );
    } else {
        println!("{}", if enabled { "Enabled." } else { "Disabled." });
    }
    FastPathOutcome::Handled(0)
}
