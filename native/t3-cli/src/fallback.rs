use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
#[cfg(unix)]
use std::os::unix::process::CommandExt;

pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

pub fn default_base_dir() -> PathBuf {
    if let Ok(home) = std::env::var("T3CODE_HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return expand_home(trimmed);
        }
    }
    home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".t3")
}

pub fn expand_home(raw: &str) -> PathBuf {
    if raw == "~" {
        return home_dir().unwrap_or_else(|| PathBuf::from(raw));
    }
    if let Some(rest) = raw.strip_prefix("~/") {
        if let Some(home) = home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(raw)
}

fn is_same_file(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        if let (Ok(ma), Ok(mb)) = (fs::metadata(a), fs::metadata(b)) {
            return ma.dev() == mb.dev() && ma.ino() == mb.ino();
        }
    }
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => a == b,
    }
}

fn is_usable_binary(candidate: &Path, self_exe: Option<&Path>) -> bool {
    if !candidate.is_file() {
        return false;
    }
    if let Some(me) = self_exe {
        if is_same_file(candidate, me) {
            return false;
        }
    }
    true
}

pub fn resolve_real_t3_binary() -> Option<PathBuf> {
    let self_exe = std::env::current_exe().ok();
    let self_ref = self_exe.as_deref();

    if let Ok(explicit) = std::env::var("T3_REAL_BINARY") {
        let p = PathBuf::from(explicit.trim());
        if is_usable_binary(&p, self_ref) {
            return Some(p);
        }
    }

    if let Some(me) = self_ref {
        if let Some(parent) = me.parent() {
            for name in ["t3-node", "t3.real", "t3-sea"] {
                let candidate = parent.join(name);
                if is_usable_binary(&candidate, self_ref) {
                    return Some(candidate);
                }
            }
        }
    }

    let base_dir = default_base_dir();
    let current = base_dir.join("runtime/current/t3");
    if is_usable_binary(&current, self_ref) {
        return Some(current);
    }

    // Prefer the exact serverVersion from server-runtime.json when available.
    let runtime_json = base_dir.join("userdata/server-runtime.json");
    if let Ok(raw) = fs::read_to_string(&runtime_json) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(ver) = val.get("serverVersion").and_then(|v| v.as_str()) {
                let candidate = base_dir.join("runtime/versions").join(ver).join("t3");
                if is_usable_binary(&candidate, self_ref) {
                    return Some(candidate);
                }
            }
        }
    }

    // Otherwise choose the newest version directory under runtime/versions/.
    let versions_dir = base_dir.join("runtime/versions");
    if let Ok(entries) = fs::read_dir(&versions_dir) {
        let mut candidates: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name.to_string_lossy().starts_with('.') {
                continue;
            }
            let bin = entry.path().join("t3");
            if is_usable_binary(&bin, self_ref) {
                let mtime = fs::metadata(&bin)
                    .and_then(|m| m.modified())
                    .unwrap_or(std::time::UNIX_EPOCH);
                candidates.push((mtime, bin));
            }
        }
        candidates.sort_by(|a, b| b.0.cmp(&a.0));
        if let Some((_, newest)) = candidates.into_iter().next() {
            return Some(newest);
        }
    }

    None
}

pub fn resolve_version_string() -> Option<String> {
    if let Ok(v) = std::env::var("T3_VERSION") {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }

    let base_dir = default_base_dir();
    let runtime_json = base_dir.join("userdata/server-runtime.json");
    if let Ok(raw) = fs::read_to_string(&runtime_json) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(ver) = val
                .get("serverVersion")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                return Some(ver.to_owned());
            }
        }
    }

    if let Some(real_bin) = resolve_real_t3_binary() {
        if let Some(parent_name) = real_bin
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str())
        {
            if parent_name.chars().next().is_some_and(|c| c.is_ascii_digit()) {
                return Some(parent_name.to_owned());
            }
        }
    }

    None
}

pub fn exec_real_t3(args: &[String]) -> i32 {
    let Some(real_bin) = resolve_real_t3_binary() else {
        eprintln!("t3-cli: could not locate the T3 Code runtime binary (set T3_REAL_BINARY).");
        return 127;
    };

    #[cfg(unix)]
    {
        let err = Command::new(&real_bin).args(args).exec();
        eprintln!(
            "t3-cli: failed to exec {}: {err}",
            real_bin.display()
        );
        127
    }

    #[cfg(not(unix))]
    {
        match Command::new(&real_bin).args(args).status() {
            Ok(status) => status.code().unwrap_or(1),
            Err(err) => {
                eprintln!("t3-cli: failed to run {}: {err}", real_bin.display());
                127
            }
        }
    }
}
