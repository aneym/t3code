use std::io::{BufRead, BufReader};
use std::time::Duration;

use serde_json::{Value, json};
use ureq::Agent;
use ureq::http::Response;

pub const MCP_PROTOCOL_VERSION: &str = "2025-06-18";

pub fn make_agent() -> Agent {
    let config = Agent::config_builder()
        .http_status_as_error(false)
        .timeout_connect(Some(Duration::from_secs(10)))
        .build();
    Agent::new_with_config(config)
}

pub fn protocol_version_of(entry: &Value) -> Option<String> {
    entry
        .as_object()?
        .get("result")?
        .as_object()?
        .get("protocolVersion")?
        .as_str()
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

pub fn stream_response_payloads<F>(
    response: Response<ureq::Body>,
    mut on_payload: F,
) -> Result<(), String>
where
    F: FnMut(Value) -> Result<(), String>,
{
    let status = response.status().as_u16();
    if status == 202 || status == 204 {
        return Ok(());
    }
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    if content_type.contains("text/event-stream") {
        let mut reader = BufReader::new(response.into_body().into_reader());
        let mut line = String::new();
        let mut data_lines: Vec<String> = Vec::new();
        loop {
            line.clear();
            let n = reader.read_line(&mut line).map_err(|e| e.to_string())?;
            if n == 0 {
                if !data_lines.is_empty() {
                    let joined = data_lines.join("\n");
                    if !joined.is_empty() {
                        let parsed: Value =
                            serde_json::from_str(&joined).map_err(|e| e.to_string())?;
                        on_payload(parsed)?;
                    }
                }
                break;
            }
            let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
            if trimmed.is_empty() {
                if !data_lines.is_empty() {
                    let joined = data_lines.join("\n");
                    data_lines.clear();
                    if !joined.is_empty() {
                        let parsed: Value =
                            serde_json::from_str(&joined).map_err(|e| e.to_string())?;
                        on_payload(parsed)?;
                    }
                }
                continue;
            }
            if let Some(rest) = trimmed.strip_prefix("data:") {
                data_lines.push(rest.trim_start().to_owned());
            }
        }
        return Ok(());
    }

    let text = response
        .into_body()
        .read_to_string()
        .map_err(|e| e.to_string())?;
    if text.trim().is_empty() {
        return Ok(());
    }
    let parsed: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    on_payload(parsed)
}

#[derive(Debug)]
pub enum McpError {
    Transport(String),
    Http { status: u16, message: String },
    Protocol(String),
}

impl std::fmt::Display for McpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Transport(msg) | Self::Protocol(msg) => write!(f, "{msg}"),
            Self::Http { message, .. } => write!(f, "{message}"),
        }
    }
}

pub struct McpToolSession {
    agent: Agent,
    endpoint: String,
    authorization: String,
    session_id: Option<String>,
    protocol_version: Option<String>,
    next_id: u64,
}

impl McpToolSession {
    pub fn open(
        endpoint: String,
        authorization: String,
        client_name: &str,
    ) -> Result<Self, McpError> {
        let mut session = Self {
            agent: make_agent(),
            endpoint,
            authorization,
            session_id: None,
            protocol_version: None,
            next_id: 0,
        };
        session.request(
            "initialize",
            json!({
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": client_name, "version": "0.0.0" }
            }),
        )?;
        session.send(&json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }))?;
        Ok(session)
    }

    fn send(&mut self, message: &Value) -> Result<Vec<Value>, McpError> {
        let body = serde_json::to_string(message).map_err(|e| McpError::Protocol(e.to_string()))?;
        let mut req = self
            .agent
            .post(&self.endpoint)
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("authorization", &self.authorization);
        if let Some(ref sid) = self.session_id {
            req = req.header("mcp-session-id", sid);
        }
        if let Some(ref pv) = self.protocol_version {
            req = req.header("mcp-protocol-version", pv);
        }

        let response = req
            .send(body)
            .map_err(|e| McpError::Transport(e.to_string()))?;

        if let Some(sid) = response
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .filter(|s| !s.is_empty())
        {
            self.session_id = Some(sid.to_owned());
        }

        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            return Err(McpError::Http {
                status,
                message: format!("T3 Code MCP endpoint responded with HTTP {status}."),
            });
        }

        let mut payloads = Vec::new();
        stream_response_payloads(response, |payload| {
            match payload {
                Value::Array(items) => {
                    for item in items {
                        if let Some(pv) = protocol_version_of(&item) {
                            self.protocol_version = Some(pv);
                        }
                        payloads.push(item);
                    }
                }
                other => {
                    if let Some(pv) = protocol_version_of(&other) {
                        self.protocol_version = Some(pv);
                    }
                    payloads.push(other);
                }
            }
            Ok(())
        })
        .map_err(McpError::Protocol)?;

        Ok(payloads)
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, McpError> {
        let id = format!("t3-cli-{}", self.next_id);
        self.next_id += 1;
        let responses = self.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))?;
        let envelope = responses
            .into_iter()
            .find(|entry| entry.get("id").and_then(Value::as_str) == Some(id.as_str()));
        match envelope {
            None => Err(McpError::Protocol(format!("T3 Code MCP {method} failed."))),
            Some(env) => {
                if let Some(err) = env.get("error") {
                    return Err(McpError::Protocol(format!(
                        "T3 Code MCP {method} failed: {}",
                        serde_json::to_string(err).unwrap_or_default()
                    )));
                }
                Ok(env)
            }
        }
    }

    pub fn call(&mut self, tool: &str, arguments: Value) -> Result<Value, McpError> {
        let envelope = self.request(
            "tools/call",
            json!({
                "name": tool,
                "arguments": arguments,
            }),
        )?;
        Ok(envelope.get("result").cloned().unwrap_or(Value::Null))
    }
}

impl Drop for McpToolSession {
    fn drop(&mut self) {
        if let Some(ref sid) = self.session_id {
            let mut req = self
                .agent
                .delete(&self.endpoint)
                .header("accept", "application/json, text/event-stream")
                .header("authorization", &self.authorization)
                .header("mcp-session-id", sid);
            if let Some(ref pv) = self.protocol_version {
                req = req.header("mcp-protocol-version", pv);
            }
            let _ = req.call();
        }
    }
}

pub fn run_acp_mcp_call(args: &[String]) -> i32 {
    let endpoint = match std::env::var("T3_ACP_MCP_ENDPOINT") {
        Ok(v) if !v.is_empty() => v,
        _ => {
            eprintln!("acp-mcp-call requires T3_ACP_MCP_ENDPOINT and T3_ACP_MCP_AUTHORIZATION.");
            return 2;
        }
    };
    let authorization = match std::env::var("T3_ACP_MCP_AUTHORIZATION") {
        Ok(v) if !v.is_empty() => v,
        _ => {
            eprintln!("acp-mcp-call requires T3_ACP_MCP_ENDPOINT and T3_ACP_MCP_AUTHORIZATION.");
            return 2;
        }
    };
    let (tool, arguments_json) = match (args.first(), args.get(1)) {
        (Some(t), Some(a)) => (t.as_str(), a.as_str()),
        _ => {
            eprintln!("acp-mcp-call requires <tool> and <arguments-json>.");
            return 2;
        }
    };

    let parsed: Value = match serde_json::from_str(arguments_json) {
        Ok(v) => v,
        Err(_) => {
            eprintln!("acp-mcp-call arguments must be valid JSON.");
            return 2;
        }
    };
    if !parsed.is_object() {
        eprintln!("acp-mcp-call arguments must be a JSON object.");
        return 2;
    }

    let mut session = match McpToolSession::open(endpoint, authorization, "t3-code-acp-cli") {
        Ok(s) => s,
        Err(err) => {
            eprintln!("{err}");
            return 1;
        }
    };

    match session.call(tool, parsed) {
        Ok(result) => {
            println!("{}", serde_json::to_string(&result).unwrap_or_else(|_| "null".to_owned()));
            0
        }
        Err(err) => {
            eprintln!("{err}");
            1
        }
    }
}
