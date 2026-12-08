//! `audit`: dependency advisories from `cargo audit` and `npm audit`, summarised in one format.
//!
//! Lock files are copied to a scratch directory first, so neither tool can write to the audited repository.

use crate::args::{Args, Spec};
use crate::git::{clean_path, Repo};
use crate::output::{clip, Out, DEFAULT_MAX_BYTES, HARD_MAX_BYTES};
use crate::proc::{available, run_limited};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::process::Command;
use std::time::Duration;

pub const SPEC: Spec = Spec { values: &["repo", "rev", "only", "timeout", "max", "max-bytes"], flags: &["json"] };

#[derive(Debug, Clone)]
pub struct Advisory {
    pub id: String,
    pub package: String,
    pub version: String,
    pub severity: String,
    pub title: String,
    pub fixed: String,
}

#[derive(Debug, Clone)]
pub struct Report {
    pub tool: &'static str,
    pub lockfile: String,
    /// ok, vulnerable, unavailable or error
    pub status: &'static str,
    pub note: String,
    pub counts: BTreeMap<String, usize>,
    pub advisories: Vec<Advisory>,
}

impl Report {
    fn new(tool: &'static str, lockfile: &str, status: &'static str, note: impl Into<String>) -> Report {
        Report { tool, lockfile: lockfile.to_string(), status, note: note.into(), counts: BTreeMap::new(), advisories: Vec::new() }
    }

    pub fn to_json(&self) -> Value {
        json!({
            "tool": self.tool, "lockfile": self.lockfile, "status": self.status, "note": self.note, "counts": self.counts,
            "advisories": self.advisories.iter().map(|a| json!({
                "id": a.id, "package": a.package, "version": a.version, "severity": a.severity, "title": a.title, "fixed": a.fixed,
            })).collect::<Vec<_>>(),
        })
    }
}

fn severity_rank(name: &str) -> u8 {
    match name {
        "critical" => 0,
        "high" => 1,
        "medium" => 2,
        "low" => 3,
        _ => 4,
    }
}

pub fn parse_cargo(lockfile: &str, stdout: &str) -> Report {
    let Ok(value) = serde_json::from_str::<Value>(stdout) else {
        return Report::new("cargo audit", lockfile, "error", "cargo audit printed no JSON");
    };
    let list = value.pointer("/vulnerabilities/list").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut report = Report::new("cargo audit", lockfile, if list.is_empty() { "ok" } else { "vulnerable" }, "");
    for item in list {
        let text = |p: &str| item.pointer(p).and_then(Value::as_str).unwrap_or("").to_string();
        let severity =
            item.pointer("/advisory/severity").and_then(Value::as_str).map(str::to_lowercase).unwrap_or_else(|| "unknown".into());
        let patched = item
            .pointer("/versions/patched")
            .and_then(Value::as_array)
            .map(|v| v.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "))
            .unwrap_or_default();
        *report.counts.entry(severity.clone()).or_default() += 1;
        report.advisories.push(Advisory {
            id: text("/advisory/id"),
            package: text("/package/name"),
            version: text("/package/version"),
            severity,
            title: text("/advisory/title"),
            fixed: if patched.is_empty() { "no patched version".into() } else { patched },
        });
    }
    let warnings: usize =
        value.get("warnings").and_then(Value::as_object).map(|o| o.values().filter_map(Value::as_array).map(Vec::len).sum()).unwrap_or(0);
    if warnings > 0 {
        report.note = format!("{warnings} informational warnings (unmaintained, yanked or unsound crates)");
    }
    report
}

pub fn parse_npm(lockfile: &str, stdout: &str) -> Report {
    let Ok(value) = serde_json::from_str::<Value>(stdout) else {
        return Report::new("npm audit", lockfile, "error", "npm audit printed no JSON");
    };
    if let Some(error) = value.get("error") {
        let summary = error.get("summary").and_then(Value::as_str).unwrap_or("npm audit failed");
        let code = error.get("code").and_then(Value::as_str).unwrap_or("");
        return Report::new("npm audit", lockfile, "error", format!("{code} {summary}").trim().to_string());
    }
    let vulns = value.get("vulnerabilities").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut report = Report::new("npm audit", lockfile, if vulns.is_empty() { "ok" } else { "vulnerable" }, "");
    for (name, item) in &vulns {
        let severity = match item.get("severity").and_then(Value::as_str).unwrap_or("unknown") {
            "moderate" => "medium".to_string(),
            other => other.to_string(),
        };
        let via = item.get("via").and_then(Value::as_array).cloned().unwrap_or_default();
        let titles: Vec<&str> = via.iter().filter_map(|v| v.get("title").and_then(Value::as_str)).collect();
        let ids: Vec<String> = via
            .iter()
            .filter_map(|v| v.get("url").and_then(Value::as_str))
            .map(|u| u.rsplit('/').next().unwrap_or(u).to_string())
            .collect();
        let via_names: Vec<&str> = via.iter().filter_map(Value::as_str).collect();
        let title = if titles.is_empty() { format!("via {}", via_names.join(", ")) } else { titles.join("; ") };
        let fixed = match item.get("fixAvailable") {
            Some(Value::Bool(true)) => "fix available".to_string(),
            Some(Value::Object(o)) => format!(
                "{}@{}{}",
                o.get("name").and_then(Value::as_str).unwrap_or("?"),
                o.get("version").and_then(Value::as_str).unwrap_or("?"),
                if o.get("isSemVerMajor").and_then(Value::as_bool).unwrap_or(false) { " (major)" } else { "" }
            ),
            _ => "no fix available".to_string(),
        };
        *report.counts.entry(severity.clone()).or_default() += 1;
        report.advisories.push(Advisory {
            id: if ids.is_empty() { "-".into() } else { ids.join(",") },
            package: name.clone(),
            version: item.get("range").and_then(Value::as_str).unwrap_or("").to_string(),
            severity,
            title,
            fixed,
        });
    }
    report
}

type Reader = Box<dyn Fn(&str) -> Option<Vec<u8>>>;

fn find_locks(repo: &Repo, rev: Option<&str>) -> Result<(Vec<String>, Reader), String> {
    let root = repo.root.clone();
    match rev {
        None => {
            let list = repo.run_ok(&["ls-files", "-z"], 32 * 1024 * 1024)?;
            let paths = String::from_utf8_lossy(&list.stdout).split('\0').map(str::to_string).collect::<Vec<_>>();
            Ok((paths, Box::new(move |p| std::fs::read(root.join(p)).ok())))
        }
        Some(hash) => {
            let list = repo.run_ok(&["ls-tree", "-r", "--name-only", "-z", "--end-of-options", hash], 32 * 1024 * 1024)?;
            let paths = String::from_utf8_lossy(&list.stdout).split('\0').map(str::to_string).collect::<Vec<_>>();
            let hash = hash.to_string();
            Ok((
                paths,
                Box::new(move |p| {
                    let probe = Repo { root: root.clone() };
                    probe
                        .run(&["cat-file", "blob", &format!("{hash}:{p}")], 64 * 1024 * 1024)
                        .ok()
                        .filter(|o| o.code == 0)
                        .map(|o| o.stdout)
                }),
            ))
        }
    }
}

fn audit_cargo(lockfile: &str, content: &[u8], timeout: Duration) -> Report {
    if !available("cargo", &["audit", "--version"]) {
        return Report::new("cargo audit", lockfile, "unavailable", "cargo-audit is not installed (cargo install cargo-audit)");
    }
    let scratch = match tempfile::Builder::new().prefix("pi-team-audit-").tempdir() {
        Ok(d) => d,
        Err(e) => return Report::new("cargo audit", lockfile, "error", e.to_string()),
    };
    let copy = scratch.path().join("Cargo.lock");
    if let Err(e) = std::fs::write(&copy, content) {
        return Report::new("cargo audit", lockfile, "error", e.to_string());
    }
    let mut cmd = Command::new("cargo");
    cmd.args(["audit", "--json", "--file"]).arg(&copy).current_dir(scratch.path());
    match run_limited(cmd, timeout, 16 * 1024 * 1024) {
        Err(e) => Report::new("cargo audit", lockfile, "error", e),
        Ok(done) if done.timed_out => Report::new("cargo audit", lockfile, "error", format!("timed out after {} s", timeout.as_secs())),
        Ok(done) => {
            let out = done.out();
            if out.trim().is_empty() {
                Report::new("cargo audit", lockfile, "error", clip(done.err().trim(), 300))
            } else {
                parse_cargo(lockfile, &out)
            }
        }
    }
}

fn audit_npm(lockfile: &str, content: &[u8], package_json: Option<Vec<u8>>, timeout: Duration) -> Report {
    if !available("npm", &["--version"]) {
        return Report::new("npm audit", lockfile, "unavailable", "npm is not installed");
    }
    let Some(package_json) = package_json else {
        return Report::new("npm audit", lockfile, "error", "package.json next to the lock file is missing");
    };
    let scratch = match tempfile::Builder::new().prefix("pi-team-audit-").tempdir() {
        Ok(d) => d,
        Err(e) => return Report::new("npm audit", lockfile, "error", e.to_string()),
    };
    if let Err(e) = std::fs::write(scratch.path().join("package-lock.json"), content)
        .and_then(|_| std::fs::write(scratch.path().join("package.json"), package_json))
    {
        return Report::new("npm audit", lockfile, "error", e.to_string());
    }
    let mut cmd = Command::new("npm");
    cmd.args(["audit", "--json", "--package-lock-only", "--ignore-scripts", "--no-fund"])
        .env("npm_config_update_notifier", "false")
        .current_dir(scratch.path());
    match run_limited(cmd, timeout, 32 * 1024 * 1024) {
        Err(e) => Report::new("npm audit", lockfile, "error", e),
        Ok(done) if done.timed_out => Report::new("npm audit", lockfile, "error", format!("timed out after {} s", timeout.as_secs())),
        Ok(done) => {
            let out = done.out();
            if out.trim().is_empty() {
                Report::new("npm audit", lockfile, "error", clip(done.err().trim(), 300))
            } else {
                parse_npm(lockfile, &out)
            }
        }
    }
}

pub fn run(argv: &[String]) -> Result<String, String> {
    let args = Args::parse(&SPEC, argv)?;
    let repo = Repo::open(args.value("repo"))?;
    let timeout = Duration::from_secs(args.number("timeout", 120, 5, 900)? as u64);
    let max = args.number("max", 40, 1, 500)?;
    let cap = args.number("max-bytes", DEFAULT_MAX_BYTES, 1000, HARD_MAX_BYTES)?;
    let only = args.value("only");
    if let Some(o) = only {
        if o != "cargo" && o != "npm" {
            return Err("--only must be cargo or npm".into());
        }
    }
    let hash = match args.value("rev") {
        Some(r) => Some(repo.commit(r)?),
        None => None,
    };
    let (paths, read) = find_locks(&repo, hash.as_deref())?;
    let mut reports = Vec::new();
    let mut seen = 0;
    for path in paths.iter().filter(|p| !p.is_empty() && !p.split('/').any(|s| s == "node_modules")) {
        let name = path.rsplit('/').next().unwrap_or(path);
        let is_cargo = name == "Cargo.lock" && only != Some("npm");
        let is_npm = name == "package-lock.json" && only != Some("cargo");
        if !(is_cargo || is_npm) {
            continue;
        }
        seen += 1;
        if seen > 10 {
            break;
        }
        clean_path(&repo.root, path)?;
        let Some(content) = read(path) else {
            reports.push(Report::new(if is_cargo { "cargo audit" } else { "npm audit" }, path, "error", "cannot read the lock file"));
            continue;
        };
        if is_cargo {
            reports.push(audit_cargo(path, &content, timeout));
        } else {
            let dir = path.strip_suffix("package-lock.json").unwrap_or("");
            reports.push(audit_npm(path, &content, read(&format!("{dir}package.json")), timeout));
        }
    }
    if args.flag("json") {
        return Ok(format!("{}\n", json!({ "repo": repo.root, "reports": reports.iter().map(Report::to_json).collect::<Vec<_>>() })));
    }
    let mut out = Out::new(cap);
    out.line(&format!(
        "dependency audit of {}{}",
        repo.root.display(),
        hash.as_deref().map(|h| format!(" at {}", repo.short(h))).unwrap_or_default()
    ));
    if reports.is_empty() {
        out.line("no Cargo.lock or package-lock.json is tracked; nothing to audit");
    }
    for report in &reports {
        let counts: Vec<String> = report.counts.iter().map(|(s, n)| format!("{n} {s}")).collect();
        out.line("");
        out.line(&format!(
            "{} ({}): {}{}{}",
            report.tool,
            report.lockfile,
            report.status,
            if counts.is_empty() { String::new() } else { format!(" — {}", counts.join(", ")) },
            if report.note.is_empty() { String::new() } else { format!(" — {}", report.note) }
        ));
        let mut advisories = report.advisories.clone();
        advisories.sort_by(|a, b| severity_rank(&a.severity).cmp(&severity_rank(&b.severity)).then(a.package.cmp(&b.package)));
        for a in advisories.iter().take(max) {
            out.line(&format!("  [{}] {} {} {} — {} (fixed: {})", a.severity, a.id, a.package, a.version, clip(&a.title, 160), a.fixed));
        }
        if advisories.len() > max {
            out.line(&format!("  ... {} more advisories", advisories.len() - max));
        }
    }
    Ok(out.finish())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_npm_output() {
        let text = r#"{"vulnerabilities":{"lodash":{"name":"lodash","severity":"high","via":[{"source":1,"name":"lodash","title":"Prototype Pollution","url":"https://github.com/advisories/GHSA-xxxx","severity":"high"}],"range":"<4.17.21","fixAvailable":{"name":"lodash","version":"4.17.21","isSemVerMajor":false}}},"metadata":{}}"#;
        let r = parse_npm("package-lock.json", text);
        assert_eq!(r.status, "vulnerable");
        assert_eq!(r.counts["high"], 1);
        assert_eq!(r.advisories[0].fixed, "lodash@4.17.21");
        assert_eq!(r.advisories[0].id, "GHSA-xxxx");
    }

    #[test]
    fn npm_error_is_an_error_status() {
        let r = parse_npm("p", r#"{"error":{"code":"ENOTFOUND","summary":"request failed"}}"#);
        assert_eq!(r.status, "error");
        assert!(r.note.contains("ENOTFOUND"));
    }

    #[test]
    fn parses_cargo_output() {
        let text = r#"{"vulnerabilities":{"found":true,"count":1,"list":[{"advisory":{"id":"RUSTSEC-2020-0001","title":"Bad","severity":null},"versions":{"patched":[">=1.2.0"]},"package":{"name":"foo","version":"1.0.0"}}]},"warnings":{"unmaintained":[{"kind":"unmaintained"}]}}"#;
        let r = parse_cargo("Cargo.lock", text);
        assert_eq!(r.status, "vulnerable");
        assert_eq!(r.advisories[0].package, "foo");
        assert_eq!(r.advisories[0].fixed, ">=1.2.0");
        assert!(r.note.contains("1 informational"));
        assert_eq!(parse_cargo("Cargo.lock", r#"{"vulnerabilities":{"list":[]}}"#).status, "ok");
    }
}
