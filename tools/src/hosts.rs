//! `hosts`: pi and pi-team versions installed on this machine and on SSH hosts, side by side. Read-only.

use crate::args::{Args, Spec};
use crate::proc::run_limited;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::net::Ipv6Addr;
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

pub const SPEC: Spec = Spec { values: &["host", "timeout", "config"], flags: &["json", "no-local"] };
const MAX_HOSTS: usize = 16;
const FRAME: &str = "PI_TEAM_HOSTS_V1";

/// Same rule as the extension's retroHosts: an SSH alias, host name or user@host, no flags or ports.
pub fn valid_destination(value: &str) -> bool {
    if value.len() > 254 || value.is_empty() {
        return false;
    }
    let host = match value.split_once('@') {
        Some((user, host)) => {
            let ok = !user.is_empty()
                && user.len() <= 64
                && user.chars().next().is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
                && user.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
            if !ok {
                return false;
            }
            host
        }
        None => value,
    };
    if host.parse::<Ipv6Addr>().is_ok() {
        return true;
    }
    if let Some(inner) = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')) {
        return inner.parse::<Ipv6Addr>().is_ok();
    }
    host.chars().next().is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
        && host.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

fn config_path(args: &Args) -> PathBuf {
    if let Some(p) = args.value("config") {
        return PathBuf::from(p);
    }
    let agent = std::env::var_os("PI_CODING_AGENT_DIR")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".pi/agent")));
    agent.unwrap_or_else(|| PathBuf::from(".")).join("teams").join("main.json")
}

fn configured_hosts(path: &std::path::Path) -> Result<Vec<String>, String> {
    let Ok(text) = std::fs::read_to_string(path) else { return Ok(Vec::new()) };
    let value: Value = serde_json::from_str(&text).map_err(|e| format!("{} is not valid JSON: {e}", path.display()))?;
    match value.get("retroHosts") {
        None => Ok(Vec::new()),
        Some(Value::Array(items)) => {
            items.iter().map(|v| v.as_str().map(str::to_string).ok_or_else(|| "retroHosts must hold strings".to_string())).collect()
        }
        Some(_) => Err("retroHosts must be an array".into()),
    }
}

/// The script every host runs. It has no single quotes or backslashes, so the login shell (POSIX, fish
/// or csh) passes it through `exec /bin/sh -c '...'` unchanged, and it only reads.
pub fn script() -> String {
    [
        "echo; echo PI_TEAM_HOSTS_V1",
        "PATH=\"$HOME/.pi/agent/bin:$HOME/.local/bin:$HOME/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\"; export PATH",
        "a=\"${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}\"",
        "d=\"$a/git/github.com/zerodice0/pi-team\"",
        "echo \"hostname=$(hostname 2>/dev/null)\"",
        "if command -v pi >/dev/null 2>&1; then echo \"pi=$(pi --version 2>&1 </dev/null | tail -n 1)\"; else echo pi=missing; fi",
        "if [ -d \"$d\" ]; then echo \"head=$(git --no-optional-locks -C \"$d\" log -1 --format=%H%x20%cs%x20%s 2>/dev/null)\"; echo \"dirty=$(git --no-optional-locks -C \"$d\" status --porcelain 2>/dev/null | wc -l)\"; else echo head=missing; fi",
        "echo PI_TEAM_SETTINGS_BEGIN; head -c 65536 \"$a/settings.json\" 2>/dev/null; echo; echo PI_TEAM_SETTINGS_END",
    ]
    .join("; ")
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Host {
    pub name: String,
    pub error: Option<String>,
    pub hostname: String,
    pub pi: String,
    pub commit: String,
    pub date: String,
    pub subject: String,
    pub dirty: String,
    pub sources: Vec<String>,
}

pub fn parse_report(name: &str, stdout: &str) -> Host {
    let mut host = Host { name: name.to_string(), ..Host::default() };
    let marker = format!("\n{FRAME}\n");
    let Some(at) = stdout.rfind(&marker) else {
        host.error = Some("no report in the output (is pi-team's host command available?)".into());
        return host;
    };
    let body = &stdout[at + marker.len()..];
    let mut settings = String::new();
    let mut in_settings = false;
    for line in body.lines() {
        match line {
            "PI_TEAM_SETTINGS_BEGIN" => in_settings = true,
            "PI_TEAM_SETTINGS_END" => in_settings = false,
            _ if in_settings => {
                settings.push_str(line);
                settings.push('\n');
            }
            _ => {
                if let Some((key, value)) = line.split_once('=') {
                    let value = value.trim();
                    match key {
                        "hostname" => host.hostname = value.to_string(),
                        "pi" => host.pi = value.to_string(),
                        "dirty" => host.dirty = value.to_string(),
                        "head" => {
                            let mut parts = value.splitn(3, ' ');
                            host.commit = parts.next().unwrap_or("").to_string();
                            host.date = parts.next().unwrap_or("").to_string();
                            host.subject = parts.next().unwrap_or("").to_string();
                        }
                        _ => {}
                    }
                }
            }
        }
    }
    host.sources = match serde_json::from_str::<Value>(&settings) {
        Ok(v) => v
            .get("packages")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|p| p.as_str().map(str::to_string).or_else(|| p.get("source").and_then(Value::as_str).map(str::to_string)))
                    .filter(|s| s.to_lowercase().contains("pi-team"))
                    .collect()
            })
            .unwrap_or_default(),
        Err(_) => vec!["(settings.json missing or unreadable)".into()],
    };
    host
}

fn query(name: &str, local: bool, timeout: Duration) -> Host {
    let script = script();
    let mut cmd;
    if local {
        cmd = Command::new("/bin/sh");
        cmd.args(["-c", &script]);
    } else {
        cmd = Command::new("ssh");
        cmd.args([
            "-T",
            "-n",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=8",
            "-o",
            "ClearAllForwardings=yes",
            "-o",
            "ForwardAgent=no",
            "-o",
            "ForwardX11=no",
            "--",
            name,
        ]);
        cmd.arg(format!("exec /bin/sh -c '{script}'"));
    }
    match run_limited(cmd, timeout, 2 * 1024 * 1024) {
        Err(e) => Host { name: name.into(), error: Some(e), ..Host::default() },
        Ok(done) if done.timed_out => {
            Host { name: name.into(), error: Some(format!("timed out after {} s", timeout.as_secs())), ..Host::default() }
        }
        Ok(done) if done.code != Some(0) => Host {
            name: name.into(),
            error: Some(format!(
                "ssh failed (exit {}): {}",
                done.code.map(|c| c.to_string()).unwrap_or_else(|| "signal".into()),
                done.err().lines().next().unwrap_or("").trim()
            )),
            ..Host::default()
        },
        Ok(done) => parse_report(name, &done.out()),
    }
}

fn short(commit: &str) -> String {
    commit.chars().take(9).collect()
}

/// Differences worth a line: which fields are not the same on every reachable host.
pub fn differences(hosts: &[Host]) -> Vec<String> {
    let ok: Vec<&Host> = hosts.iter().filter(|h| h.error.is_none()).collect();
    let mut lines = Vec::new();
    let mut field = |label: &str, get: &dyn Fn(&Host) -> String| {
        let values: BTreeSet<String> = ok.iter().map(|h| get(h)).collect();
        if values.len() > 1 {
            let detail: Vec<String> = ok.iter().map(|h| format!("{}={}", h.name, get(h))).collect();
            lines.push(format!("{label} differs: {}", detail.join(", ")));
        }
    };
    field("pi version", &|h| h.pi.clone());
    field("pi-team commit", &|h| short(&h.commit));
    field("pi-team package source", &|h| if h.sources.is_empty() { "none".into() } else { h.sources.join("+") });
    lines
}

pub fn run(argv: &[String]) -> Result<String, String> {
    let args = Args::parse(&SPEC, argv)?;
    let timeout = Duration::from_secs(args.number("timeout", 60, 5, 600)? as u64);
    let mut names: Vec<String> = args.positional.iter().cloned().chain(args.all("host").into_iter().map(str::to_string)).collect();
    let from_config = names.is_empty();
    if from_config {
        names = configured_hosts(&config_path(&args))?;
    }
    let mut seen = BTreeSet::new();
    names.retain(|n| seen.insert(n.clone()));
    if names.len() > MAX_HOSTS {
        return Err(format!("at most {MAX_HOSTS} hosts"));
    }
    for n in &names {
        if !valid_destination(n) {
            return Err(format!("{n:?} must be an SSH alias, host, or user@host (no flags or port; use SSH config)"));
        }
    }
    if names.is_empty() && args.flag("no-local") {
        return Err("no hosts given and no retroHosts in main.json".into());
    }
    let mut jobs = Vec::new();
    if !args.flag("no-local") {
        jobs.push(("local".to_string(), true));
    }
    jobs.extend(names.iter().map(|n| (n.clone(), false)));
    let handles: Vec<_> = jobs.into_iter().map(|(name, local)| std::thread::spawn(move || query(&name, local, timeout))).collect();
    let hosts: Vec<Host> = handles.into_iter().map(|h| h.join().unwrap_or_default()).collect();
    if args.flag("json") {
        return Ok(format!(
            "{}\n",
            json!({ "hosts": hosts.iter().map(|h| json!({
                "name": h.name, "error": h.error, "hostname": h.hostname, "pi": h.pi, "piTeamCommit": h.commit, "commitDate": h.date,
                "commitSubject": h.subject, "dirtyFiles": h.dirty, "packageSources": h.sources })).collect::<Vec<_>>(),
                "differences": differences(&hosts) })
        ));
    }
    let mut rows = vec![vec![
        "host".to_string(),
        "pi".into(),
        "pi-team commit".into(),
        "date".into(),
        "dirty".into(),
        "settings package source".into(),
    ]];
    for h in &hosts {
        match &h.error {
            Some(e) => rows.push(vec![h.name.clone(), format!("ERROR: {e}"), String::new(), String::new(), String::new(), String::new()]),
            None => rows.push(vec![
                h.name.clone(),
                h.pi.clone(),
                if h.commit == "missing" || h.commit.is_empty() { "not installed".into() } else { short(&h.commit) },
                h.date.clone(),
                h.dirty.clone(),
                if h.sources.is_empty() { "none".into() } else { h.sources.join(", ") },
            ]),
        }
    }
    let widths: Vec<usize> =
        (0..6).map(|c| rows.iter().filter(|r| r[c].chars().count() < 70).map(|r| r[c].chars().count()).max().unwrap_or(0)).collect();
    let mut out = String::new();
    for row in &rows {
        let cells: Vec<String> = row.iter().enumerate().map(|(i, c)| format!("{c:<w$}", w = widths[i])).collect();
        out.push_str(cells.join("  ").trim_end());
        out.push('\n');
    }
    out.push('\n');
    for h in hosts.iter().filter(|h| h.error.is_none() && !h.subject.is_empty()) {
        out.push_str(&format!("{}: {} — {}\n", h.name, short(&h.commit), h.subject));
    }
    let diffs = differences(&hosts);
    out.push('\n');
    if diffs.is_empty() {
        out.push_str(if hosts.iter().filter(|h| h.error.is_none()).count() > 1 {
            "all reachable hosts match on pi version, pi-team commit and package source\n"
        } else {
            "fewer than two reachable hosts to compare\n"
        });
    } else {
        for d in diffs {
            out.push_str(&format!("{d}\n"));
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_destinations_like_retro_hosts() {
        for ok in ["build-box", "me@box.example.org", "::1", "user@[2001:db8::1]", "a_b-c.d"] {
            assert!(valid_destination(ok), "{ok}");
        }
        for bad in ["", "-oProxyCommand=x", "a b", "host;rm", "$(x)", "user@", "@host", "host:22", "a/b", "-x@host"] {
            assert!(!valid_destination(bad), "{bad}");
        }
    }

    #[test]
    fn script_is_safe_for_any_login_shell() {
        let s = script();
        assert!(!s.contains('\'') && !s.contains('\\'));
    }

    #[test]
    fn parses_a_report_after_shell_noise() {
        let text = "Welcome to fish\n\nPI_TEAM_HOSTS_V1\nhostname=box\npi=1.8.0\nhead=abcdef1234567890 2026-12-01 Fix things\ndirty=       0\nPI_TEAM_SETTINGS_BEGIN\n{\"packages\":[\"git:github.com/zerodice0/pi-team\",{\"source\":\"npm:other\"}]}\n\nPI_TEAM_SETTINGS_END\n";
        let h = parse_report("box", text);
        assert_eq!(
            (h.pi.as_str(), h.commit.as_str(), h.date.as_str(), h.subject.as_str(), h.dirty.as_str()),
            ("1.8.0", "abcdef1234567890", "2026-12-01", "Fix things", "0")
        );
        assert_eq!(h.sources, vec!["git:github.com/zerodice0/pi-team"]);
        assert!(parse_report("x", "nothing").error.is_some());
    }

    #[test]
    fn reports_differences() {
        let mut a = parse_report(
            "a",
            &format!("\n{FRAME}\npi=1.8.0\nhead=aaaaaaaaaaaa 2026-01-01 x\nPI_TEAM_SETTINGS_BEGIN\n{{}}\nPI_TEAM_SETTINGS_END\n"),
        );
        let mut b = a.clone();
        b.name = "b".into();
        b.pi = "1.9.0".into();
        a.name = "a".into();
        let lines = differences(&[a, b]);
        assert_eq!(lines.len(), 1);
        assert!(lines[0].starts_with("pi version differs"));
    }
}
