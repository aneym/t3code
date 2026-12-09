use std::io::{self, BufRead, BufWriter, Write};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use ureq::Agent;

use crate::mcp_client::{make_agent, protocol_version_of, stream_response_payloads};

const T3_TOOL_EXPOSURE_HEADER: &str = "t3-tool-exposure";

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum BridgeMode {
    Eager,
    Lazy,
}

struct SessionState {
    session_id: Option<String>,
    protocol_version: Option<String>,
}

struct HandshakeBarrier {
    next_ticket: u64,
    completed_ticket: u64,
}

struct BridgeShared {
    agent: Agent,
    endpoint: String,
    authorization: String,
    tool_exposure: Option<String>,
    session: Mutex<SessionState>,
    barrier: (Mutex<HandshakeBarrier>, Condvar),
    stdout: Mutex<BufWriter<io::Stdout>>,
}

impl BridgeShared {
    fn write_json(&self, value: &Value) {
        if let Ok(line) = serde_json::to_string(value) {
            if let Ok(mut out) = self.stdout.lock() {
                let _ = out.write_all(line.as_bytes());
                let _ = out.write_all(b"\n");
                let _ = out.flush();
            }
        }
    }

    fn respond_error(&self, request_id: Option<&Value>, message: &str, code: i64) {
        let id_val = request_id.cloned().unwrap_or(Value::Null);
        self.write_json(&json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "error": { "code": code, "message": message }
        }));
    }

    fn handle_payload(&self, payload: Value) {
        match payload {
            Value::Array(items) => {
                for item in items {
                    self.handle_single_payload(item);
                }
            }
            other => self.handle_single_payload(other),
        }
    }

    fn handle_single_payload(&self, entry: Value) {
        if let Some(pv) = protocol_version_of(&entry) {
            if let Ok(mut state) = self.session.lock() {
                state.protocol_version = Some(pv);
            }
        }
        self.write_json(&entry);
    }

    fn wait_barrier(&self, target_ticket: u64) {
        let (lock, cvar) = &self.barrier;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        while guard.completed_ticket < target_ticket {
            guard = cvar.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
    }

    fn finish_handshake(&self, ticket: u64) {
        let (lock, cvar) = &self.barrier;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        if guard.completed_ticket < ticket {
            guard.completed_ticket = ticket;
        }
        cvar.notify_all();
    }

    fn forward(&self, line: String, request_id: Option<Value>) {
        let (session_id, protocol_version) = {
            let state = self.session.lock().unwrap_or_else(|e| e.into_inner());
            (state.session_id.clone(), state.protocol_version.clone())
        };

        let mut req = self
            .agent
            .post(&self.endpoint)
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("authorization", &self.authorization);

        if let Some(ref exposure) = self.tool_exposure {
            req = req.header(T3_TOOL_EXPOSURE_HEADER, exposure);
        }
        if let Some(ref sid) = session_id {
            req = req.header("mcp-session-id", sid);
        }
        if let Some(ref pv) = protocol_version {
            req = req.header("mcp-protocol-version", pv);
        }

        let response = match req.send(line) {
            Ok(resp) => resp,
            Err(err) => {
                if let Some(ref id) = request_id {
                    self.respond_error(
                        Some(id),
                        &format!("T3 Code MCP bridge request failed: {err}"),
                        -32603,
                    );
                }
                return;
            }
        };

        if let Some(sid) = response
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .filter(|s| !s.is_empty())
        {
            if let Ok(mut state) = self.session.lock() {
                state.session_id = Some(sid.to_owned());
            }
        }

        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            if let Some(ref id) = request_id {
                self.respond_error(
                    Some(id),
                    &format!("T3 Code MCP endpoint responded with HTTP {status}."),
                    -32603,
                );
            }
            return;
        }

        if let Err(err) = stream_response_payloads(response, |payload| {
            self.handle_payload(payload);
            Ok(())
        }) {
            if let Some(ref id) = request_id {
                self.respond_error(
                    Some(id),
                    &format!("T3 Code MCP bridge request failed: {err}"),
                    -32603,
                );
            }
        }
    }
}

fn parse_tool_exposure(mode: BridgeMode) -> Option<String> {
    if let Ok(val) = std::env::var("T3_ACP_MCP_TOOL_EXPOSURE") {
        let trimmed = val.trim();
        if trimmed == "deferred" || trimmed == "deferred-proxy" {
            return Some(trimmed.to_owned());
        }
    }
    if mode == BridgeMode::Lazy {
        return Some("deferred".to_owned());
    }
    None
}

fn run_empty_server(name: &str) -> i32 {
    let stdin = io::stdin();
    let mut stdout = BufWriter::new(io::stdout());
    for line_res in stdin.lock().lines() {
        let line = match line_res {
            Ok(l) => l,
            Err(_) => break,
        };
        if line.trim().is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let Some(id) = req.get("id").filter(|v| !v.is_null()) else {
            continue;
        };
        let method = req.get("method").and_then(Value::as_str).unwrap_or("");
        let resp = match method {
            "initialize" => {
                let pv = req
                    .get("params")
                    .and_then(|p| p.get("protocolVersion"))
                    .and_then(Value::as_str)
                    .unwrap_or("2025-06-18");
                json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "protocolVersion": pv,
                        "capabilities": { "tools": {} },
                        "serverInfo": { "name": name, "version": "0" }
                    }
                })
            }
            "tools/list" => json!({ "jsonrpc": "2.0", "id": id, "result": { "tools": [] } }),
            "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
            other => json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("{name} serves no {other} in this session") }
            }),
        };
        if let Ok(out) = serde_json::to_string(&resp) {
            if stdout.write_all(out.as_bytes()).is_err()
                || stdout.write_all(b"\n").is_err()
                || stdout.flush().is_err()
            {
                break;
            }
        }
    }
    0
}

pub fn run_stdio_bridge(mode: BridgeMode, args: &[String]) -> i32 {
    let empty_on_missing = args.iter().any(|a| a == "--empty-on-missing");
    let cmd_name = match mode {
        BridgeMode::Eager => "acp-mcp-bridge",
        BridgeMode::Lazy => "acp-mcp-lazy",
    };

    let endpoint = std::env::var("T3_ACP_MCP_ENDPOINT")
        .ok()
        .filter(|v| !v.is_empty());
    let authorization = std::env::var("T3_ACP_MCP_AUTHORIZATION")
        .ok()
        .filter(|v| !v.is_empty());

    let (endpoint, authorization) = match (endpoint, authorization) {
        (Some(e), Some(a)) => (e, a),
        _ => {
            if empty_on_missing {
                return run_empty_server("t3");
            }
            eprintln!("{cmd_name} requires T3_ACP_MCP_ENDPOINT and T3_ACP_MCP_AUTHORIZATION.");
            return 2;
        }
    };

    let shared = Arc::new(BridgeShared {
        agent: make_agent(),
        endpoint,
        authorization,
        tool_exposure: parse_tool_exposure(mode),
        session: Mutex::new(SessionState {
            session_id: None,
            protocol_version: None,
        }),
        barrier: (
            Mutex::new(HandshakeBarrier {
                next_ticket: 0,
                completed_ticket: 0,
            }),
            Condvar::new(),
        ),
        stdout: Mutex::new(BufWriter::new(io::stdout())),
    });

    let active_count = Arc::new((Mutex::new(0usize), Condvar::new()));
    let stdin = io::stdin();
    let mut reader = stdin.lock();
    let mut raw_line = String::new();

    loop {
        raw_line.clear();
        match reader.read_line(&mut raw_line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let line = raw_line.trim_end_matches(&['\r', '\n'][..]);
        if line.trim().is_empty() {
            continue;
        }
        let parsed: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => {
                shared.respond_error(None, "Parse error", -32700);
                continue;
            }
        };
        let Some(obj) = parsed.as_object() else {
            continue;
        };

        let request_id = obj.get("id").cloned();
        let method = obj.get("method").and_then(Value::as_str);

        if mode == BridgeMode::Lazy && method == Some("ping") {
            let has_session = shared
                .session
                .lock()
                .map(|s| s.session_id.is_some())
                .unwrap_or(false);
            if !has_session {
                if let Some(id) = request_id {
                    shared.write_json(&json!({ "jsonrpc": "2.0", "id": id, "result": {} }));
                }
                continue;
            }
        }

        let is_response =
            request_id.is_some() && (obj.contains_key("result") || obj.contains_key("error"));
        let is_session_handshake =
            matches!(method, Some("initialize" | "notifications/initialized"));

        let line_owned = line.to_owned();
        let shared_ref = Arc::clone(&shared);
        let active_ref = Arc::clone(&active_count);

        {
            let mut count = active_ref.0.lock().unwrap_or_else(|e| e.into_inner());
            *count += 1;
        }

        if is_response {
            thread::spawn(move || {
                shared_ref.forward(line_owned, request_id);
                let mut count = active_ref.0.lock().unwrap_or_else(|e| e.into_inner());
                *count = count.saturating_sub(1);
                if *count == 0 {
                    active_ref.1.notify_all();
                }
            });
        } else if is_session_handshake {
            let (prior_ticket, my_ticket) = {
                let mut guard = shared.barrier.0.lock().unwrap_or_else(|e| e.into_inner());
                let prior = guard.next_ticket;
                guard.next_ticket += 1;
                (prior, guard.next_ticket)
            };
            thread::spawn(move || {
                if prior_ticket > 0 {
                    shared_ref.wait_barrier(prior_ticket);
                }
                shared_ref.forward(line_owned, request_id);
                shared_ref.finish_handshake(my_ticket);
                let mut count = active_ref.0.lock().unwrap_or_else(|e| e.into_inner());
                *count = count.saturating_sub(1);
                if *count == 0 {
                    active_ref.1.notify_all();
                }
            });
        } else {
            let wait_ticket = {
                let guard = shared.barrier.0.lock().unwrap_or_else(|e| e.into_inner());
                guard.next_ticket
            };
            thread::spawn(move || {
                if wait_ticket > 0 {
                    shared_ref.wait_barrier(wait_ticket);
                }
                shared_ref.forward(line_owned, request_id);
                let mut count = active_ref.0.lock().unwrap_or_else(|e| e.into_inner());
                *count = count.saturating_sub(1);
                if *count == 0 {
                    active_ref.1.notify_all();
                }
            });
        }
    }

    // Wait up to 5 seconds for in-flight requests to drain on stdin EOF.
    let deadline = Instant::now() + Duration::from_secs(5);
    let (lock, cvar) = &*active_count;
    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    while *guard > 0 {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let remaining = deadline - now;
        let (next_guard, timeout) = cvar
            .wait_timeout(guard, remaining)
            .unwrap_or_else(|e| e.into_inner());
        guard = next_guard;
        if timeout.timed_out() {
            break;
        }
    }

    0
}
