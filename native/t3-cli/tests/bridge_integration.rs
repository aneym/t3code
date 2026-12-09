use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::process::{Command, Stdio};
use std::thread;

use serde_json::{Value, json};

fn bin_path() -> &'static str {
    env!("CARGO_BIN_EXE_t3-cli")
}

fn read_http_request(stream: &mut std::net::TcpStream) -> (String, Vec<(String, String)>, String) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut req_line = String::new();
    reader.read_line(&mut req_line).unwrap();
    let mut headers = Vec::new();
    let mut content_len = 0usize;
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let kl = k.trim().to_ascii_lowercase();
            let vv = v.trim().to_owned();
            if kl == "content-length" {
                content_len = vv.parse().unwrap_or(0);
            }
            headers.push((kl, vv));
        }
    }
    let mut body = vec![0u8; content_len];
    if content_len > 0 {
        reader.read_exact(&mut body).unwrap();
    }
    (req_line, headers, String::from_utf8_lossy(&body).into_owned())
}

#[test]
fn bridge_forwards_session_and_protocol_version_and_handles_parse_error() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();

    let server = thread::spawn(move || {
        let mut seen_headers = Vec::new();
        for idx in 0..2 {
            let (mut stream, _) = listener.accept().unwrap();
            let (_line, headers, body) = read_http_request(&mut stream);
            seen_headers.push(headers);
            let parsed: Value = serde_json::from_str(&body).unwrap();
            let id = parsed.get("id").cloned().unwrap_or(Value::Null);
            let resp_body = if idx == 0 {
                json!({ "jsonrpc": "2.0", "id": id, "result": { "protocolVersion": "2025-06-18" } })
            } else {
                json!({ "jsonrpc": "2.0", "id": id, "result": { "ok": true } })
            };
            let resp_str = serde_json::to_string(&resp_body).unwrap();
            let http = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: sess-42\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_str.len(),
                resp_str
            );
            stream.write_all(http.as_bytes()).unwrap();
        }
        seen_headers
    });

    let mut child = Command::new(bin_path())
        .arg("acp-mcp-bridge")
        .env("T3_ACP_MCP_ENDPOINT", format!("http://{addr}/mcp"))
        .env("T3_ACP_MCP_AUTHORIZATION", "Bearer test-token")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    {
        let stdin = child.stdin.as_mut().unwrap();
        writeln!(stdin, "{{bad-json}}").unwrap();
        writeln!(stdin, r#"{{"jsonrpc":"2.0","id":1,"method":"initialize"}}"#).unwrap();
        writeln!(stdin, r#"{{"jsonrpc":"2.0","id":2,"method":"tools/list"}}"#).unwrap();
    }

    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).unwrap();
    let lines: Vec<Value> = stdout
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 3);
    assert_eq!(lines[0]["error"]["code"], -32700);
    assert_eq!(lines[1]["id"], 1);
    assert_eq!(lines[2]["id"], 2);
    assert_eq!(lines[2]["result"]["ok"], true);

    let seen = server.join().unwrap();
    assert!(
        seen[0]
            .iter()
            .any(|(k, v)| k == "authorization" && v == "Bearer test-token")
    );
    assert!(
        seen[1]
            .iter()
            .any(|(k, v)| k == "mcp-session-id" && v == "sess-42")
    );
    assert!(
        seen[1]
            .iter()
            .any(|(k, v)| k == "mcp-protocol-version" && v == "2025-06-18")
    );
}

#[test]
fn bridge_streams_sse_events() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();

    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let _ = read_http_request(&mut stream);
        let sse = concat!(
            "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{}}\n\n",
            "data: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"done\":true}}\n\n"
        );
        let http = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            sse.len(),
            sse
        );
        stream.write_all(http.as_bytes()).unwrap();
    });

    let mut child = Command::new(bin_path())
        .arg("acp-mcp-bridge")
        .env("T3_ACP_MCP_ENDPOINT", format!("http://{addr}/mcp"))
        .env("T3_ACP_MCP_AUTHORIZATION", "Bearer test-token")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();

    {
        let stdin = child.stdin.as_mut().unwrap();
        writeln!(stdin, r#"{{"jsonrpc":"2.0","id":7,"method":"tools/call"}}"#).unwrap();
    }

    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    server.join().unwrap();
    let stdout = String::from_utf8(output.stdout).unwrap();
    let lines: Vec<Value> = stdout
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["method"], "notifications/progress");
    assert_eq!(lines[1]["id"], 7);
    assert_eq!(lines[1]["result"]["done"], true);
}

#[test]
fn acp_mcp_call_runs_initialize_call_and_delete() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();

    let server = thread::spawn(move || {
        let mut methods = Vec::new();
        for _ in 0..4 {
            let (mut stream, _) = listener.accept().unwrap();
            let (req_line, _headers, body) = read_http_request(&mut stream);
            if req_line.starts_with("DELETE ") {
                methods.push("DELETE".to_owned());
                stream
                    .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                    .unwrap();
                continue;
            }
            let parsed: Value = serde_json::from_str(&body).unwrap();
            let method = parsed["method"].as_str().unwrap_or("").to_owned();
            methods.push(method.clone());
            let id = parsed.get("id").cloned();
            let resp = match method.as_str() {
                "initialize" => {
                    let s = serde_json::to_string(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "protocolVersion": "2025-06-18" }
                    }))
                    .unwrap();
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: s1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        s.len(),
                        s
                    )
                }
                "notifications/initialized" => {
                    "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_owned()
                }
                "tools/call" => {
                    let s = serde_json::to_string(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "content": [{ "type": "text", "text": "ok" }] }
                    }))
                    .unwrap();
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        s.len(),
                        s
                    )
                }
                _ => unreachable!(),
            };
            stream.write_all(resp.as_bytes()).unwrap();
        }
        methods
    });

    let output = Command::new(bin_path())
        .args(["acp-mcp-call", "orchestrator_capabilities", "{}"])
        .env("T3_ACP_MCP_ENDPOINT", format!("http://{addr}/mcp"))
        .env("T3_ACP_MCP_AUTHORIZATION", "Bearer test-token")
        .output()
        .unwrap();

    assert!(
        output.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    let val: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(val["content"][0]["text"], "ok");
    let methods = server.join().unwrap();
    assert_eq!(
        methods,
        vec!["initialize", "notifications/initialized", "tools/call", "DELETE"]
    );
}

#[test]
fn lazy_bridge_answers_ping_locally_and_sets_deferred_header() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();

    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let (_line, headers, body) = read_http_request(&mut stream);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        let id = parsed.get("id").cloned().unwrap_or(Value::Null);
        let s = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "protocolVersion": "2025-06-18" }
        }))
        .unwrap();
        let http = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: lazy-1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            s.len(),
            s
        );
        stream.write_all(http.as_bytes()).unwrap();
        headers
    });

    let mut child = Command::new(bin_path())
        .arg("acp-mcp-lazy")
        .env("T3_ACP_MCP_ENDPOINT", format!("http://{addr}/mcp"))
        .env("T3_ACP_MCP_AUTHORIZATION", "Bearer test-token")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();

    {
        let stdin = child.stdin.as_mut().unwrap();
        writeln!(stdin, r#"{{"jsonrpc":"2.0","id":10,"method":"ping"}}"#).unwrap();
        writeln!(stdin, r#"{{"jsonrpc":"2.0","id":11,"method":"initialize"}}"#).unwrap();
    }

    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).unwrap();
    let lines: Vec<Value> = stdout
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["id"], 10);
    assert_eq!(lines[0]["result"], json!({}));
    assert_eq!(lines[1]["id"], 11);

    let headers = server.join().unwrap();
    assert!(
        headers
            .iter()
            .any(|(k, v)| k == "t3-tool-exposure" && v == "deferred")
    );
}
