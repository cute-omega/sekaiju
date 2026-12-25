//! Workspace `.env` loading for Bash tool subprocesses.
//!
//! A project's `.env` is read on every Bash spawn and merged into the child's
//! environment, so variables written there are actually in effect for the
//! shell commands the agent runs (they are not read by the daemon itself).
//! Existing process variables are overridden; `BashExecutionOptions.extra_env`
//! (worktree / delegation env) is applied after `.env` and still wins.
//!
//! Safety: a repository file must not be able to steer how the user's machine
//! resolves commands or loads code, so loader/interpreter keys (`PATH`,
//! `LD_PRELOAD`, `NODE_OPTIONS`, …), shell startup hooks and the host's own
//! `PI_*` namespace are dropped. Values never leave the child process.

use std::path::Path;

/// dotenv files are small; a larger file is ignored outright.
pub const DOTENV_MAX_BYTES: u64 = 64 * 1024;
/// Upper bound on variables taken from one `.env`.
pub const DOTENV_MAX_VARS: usize = 256;
/// Longest value kept, in bytes; longer lines are skipped.
const DOTENV_MAX_VALUE_BYTES: usize = 8 * 1024;
const DOTENV_NAME: &str = ".env";

/// Keys that change command resolution, dynamic linking, interpreter startup
/// or the host's own control variables.
const BLOCKED: &[&str] = &[
    "PATH",
    "PATHEXT",
    "COMSPEC",
    "SYSTEMROOT",
    "WINDIR",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "TMPDIR",
    "SHELL",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "NODE_OPTIONS",
    "BASH_ENV",
    "ENV",
    "PS4",
    "PROMPT_COMMAND",
    "PYTHONSTARTUP",
    "PYTHONPATH",
    "RUBYOPT",
    "PERL5OPT",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_COUNT",
];

fn is_valid_name(name: &str) -> bool {
    let mut chars = name.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Whether a `.env` key is refused (loader/interpreter keys, `PI_*`).
pub fn is_blocked(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    upper.starts_with("PI_") || BLOCKED.iter().any(|blocked| *blocked == upper)
}

/// Parse dotenv text into `(NAME, value)` pairs, preserving file order and
/// letting a later assignment of the same name win.
///
/// Supported: blank lines and `#` comments, an optional `export ` prefix,
/// `NAME=VALUE`, matching single/double quotes around a value, and a trailing
/// ` # comment` after an unquoted value. Escapes and multi-line values are
/// not interpreted.
pub fn parse(content: &str) -> Vec<(String, String)> {
    let mut entries: Vec<(String, String)> = Vec::new();
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let body = match line.strip_prefix("export ") {
            Some(rest) => rest.trim_start(),
            None => line,
        };
        let Some((raw_name, raw_value)) = body.split_once('=') else {
            continue;
        };
        let name = raw_name.trim();
        if !is_valid_name(name) || is_blocked(name) {
            continue;
        }
        let mut value = raw_value.trim();
        if value.len() >= 2
            && ((value.starts_with('"') && value.ends_with('"'))
                || (value.starts_with('\'') && value.ends_with('\'')))
        {
            value = &value[1..value.len() - 1];
        } else if let Some(index) = value.find(" #") {
            value = value[..index].trim_end();
        }
        if value.len() > DOTENV_MAX_VALUE_BYTES {
            continue;
        }
        let pair = (name.to_string(), value.to_string());
        if let Some(slot) = entries.iter_mut().find(|(existing, _)| *existing == name) {
            *slot = pair;
        } else if entries.len() < DOTENV_MAX_VARS {
            entries.push(pair);
        }
    }
    entries
}

/// Read `workspace/.env` (if present) into env pairs for a Bash child process.
pub fn load(workspace: &Path) -> Vec<(String, String)> {
    let path = workspace.join(DOTENV_NAME);
    let Ok(meta) = std::fs::metadata(&path) else {
        return Vec::new();
    };
    if !meta.is_file() || meta.len() > DOTENV_MAX_BYTES {
        return Vec::new();
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return Vec::new();
    };
    let content = String::from_utf8_lossy(&bytes);
    parse(&content)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_comments_export_quotes_and_crlf() {
        let parsed = parse(
            "# app\r\nexport A=1\r\nB = \"two words\" \r\nC='single'\r\nD=plain # trailing\r\nbroken\r\n",
        );
        assert_eq!(
            parsed,
            vec![
                ("A".to_string(), "1".to_string()),
                ("B".to_string(), "two words".to_string()),
                ("C".to_string(), "single".to_string()),
                ("D".to_string(), "plain".to_string()),
            ]
        );
    }

    #[test]
    fn last_assignment_wins_and_limits_apply() {
        let parsed = parse("A=1\nA=2\n");
        assert_eq!(parsed, vec![("A".to_string(), "2".to_string())]);

        let many: String = (0..300).map(|i| format!("K{i}=v\n")).collect();
        assert_eq!(parse(&many).len(), DOTENV_MAX_VARS);

        let long = format!("BIG={}\nOK=1\n", "x".repeat(DOTENV_MAX_VALUE_BYTES + 1));
        assert_eq!(parse(&long), vec![("OK".to_string(), "1".to_string())]);
    }

    #[test]
    fn drops_loader_and_host_keys() {
        let parsed = parse(
            "PATH=/evil\nLD_PRELOAD=/tmp/x.so\nNODE_OPTIONS=--require x\nPI_SCRATCH_DIR=/evil\nHOME=/tmp\nOK=1\n",
        );
        assert_eq!(parsed, vec![("OK".to_string(), "1".to_string())]);
        assert!(is_blocked("pi_anything"));
        assert!(is_blocked("Path"));
    }

    #[test]
    fn skips_invalid_names_and_non_files() {
        assert!(parse("1BAD=1\nBAD-NAME=2\n=3\n").is_empty());
        let dir = tempfile::tempdir().unwrap();
        assert!(load(dir.path()).is_empty());
        std::fs::create_dir(dir.path().join(".env")).unwrap();
        assert!(load(dir.path()).is_empty());
    }
}
