mod bridge;
mod fallback;
mod mcp_client;
mod owner_cli;

use std::process::ExitCode;

use bridge::{BridgeMode, run_stdio_bridge};
use fallback::{exec_real_t3, resolve_version_string};
use mcp_client::run_acp_mcp_call;
use owner_cli::{FastPathOutcome, try_owner_fast_path};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();

    if args.len() == 1 && matches!(args[0].as_str(), "--version" | "-V" | "-v") {
        if let Some(version) = resolve_version_string() {
            println!("t3 v{version}");
            return ExitCode::SUCCESS;
        }
        return ExitCode::from(exec_real_t3(&args) as u8);
    }

    match args.first().map(String::as_str) {
        Some("acp-mcp-bridge") => {
            let code = run_stdio_bridge(BridgeMode::Eager, &args[1..]);
            return ExitCode::from(code as u8);
        }
        Some("acp-mcp-lazy") => {
            let code = run_stdio_bridge(BridgeMode::Lazy, &args[1..]);
            return ExitCode::from(code as u8);
        }
        Some("acp-mcp-call") => {
            let code = run_acp_mcp_call(&args[1..]);
            return ExitCode::from(code as u8);
        }
        _ => {}
    }

    if let FastPathOutcome::Handled(code) = try_owner_fast_path(&args) {
        return ExitCode::from(code as u8);
    }

    ExitCode::from(exec_real_t3(&args) as u8)
}
