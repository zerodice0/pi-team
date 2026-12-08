//! `audit`: dependency advisories from `cargo audit` and `npm audit`, summarised in one format.
//!
//! Lock files are copied to a scratch directory first, so neither tool can write to the audited repository.

use crate::args::{Args, Spec};
use crate::git::{clean_path, Repo};
use crate::output::{clip, Out, DEFAULT_MAX_BYTES, HARD_MAX_BYTES};
use crate::proc::{available, run_limited};
use regex::Regex;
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
    /// ok, vulnerable, unavailable, skipped or error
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

/// What reading one tracked file gave.
pub enum Read {
    Found(Vec<u8>),
    Missing,
    /// Not read on purpose (a symbolic link, a path that leaves the repository, a file that is too large).
    Refused(String),
}

type Reader = Box<dyn Fn(&str) -> Read>;

const MAX_READ: u64 = 64 * 1024 * 1024;

/// Reads a work tree file the way `show` and `scan` do: a symbolic link is never followed, and the
/// file must lie inside the repository.
fn read_worktree(root: &std::path::Path, path: &str) -> Read {
    let full = root.join(path);
    let Ok(meta) = std::fs::symlink_metadata(&full) else { return Read::Missing };
    if meta.file_type().is_symlink() {
        return Read::Refused(format!("{path} is a symbolic link, which is not read"));
    }
    if !meta.is_file() {
        return Read::Refused(format!("{path} is not a regular file"));
    }
    if meta.len() > MAX_READ {
        return Read::Refused(format!("{path} is larger than {} MB", MAX_READ / 1_000_000));
    }
    match full.canonicalize() {
        Ok(real) if real.starts_with(root) => {}
        _ => return Read::Refused(format!("{path} resolves outside the repository")),
    }
    std::fs::read(&full).map_or(Read::Missing, Read::Found)
}

fn find_locks(repo: &Repo, rev: Option<&str>) -> Result<(Vec<String>, Reader), String> {
    let root = repo.root.clone();
    match rev {
        None => {
            let list = repo.run_ok(&["ls-files", "-z"], 32 * 1024 * 1024)?;
            let paths = String::from_utf8_lossy(&list.stdout).split('\0').map(str::to_string).collect::<Vec<_>>();
            Ok((paths, Box::new(move |p| read_worktree(&root, p))))
        }
        Some(hash) => {
            let list = repo.run_ok(&["ls-tree", "-r", "--name-only", "-z", "--end-of-options", hash], 32 * 1024 * 1024)?;
            let paths = String::from_utf8_lossy(&list.stdout).split('\0').map(str::to_string).collect::<Vec<_>>();
            let hash = hash.to_string();
            Ok((
                paths,
                Box::new(move |p| {
                    let probe = Repo { root: root.clone() };
                    match probe.run(&["cat-file", "blob", &format!("{hash}:{p}")], MAX_READ as usize) {
                        Ok(o) if o.code == 0 && !o.truncated => Read::Found(o.stdout),
                        Ok(o) if o.truncated => Read::Refused(format!("{p} is larger than {} MB", MAX_READ / 1_000_000)),
                        _ => Read::Missing,
                    }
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

/// Why `npm audit` would send package names to the wrong place, or `None` when it is safe to run.
///
/// The audit runs in a scratch directory, so the project's `.npmrc` (which maps a private scope to its own
/// registry) is not in effect there, and npm would send those package names to the default registry. A
/// project that has an `.npmrc`, or a lock file that resolves packages from another registry, is therefore
/// not audited by npm.
fn private_registry_reason(content: &[u8], npmrc: Option<&str>) -> Option<String> {
    if let Some(path) = npmrc {
        return Some(format!(
            "the project has {path}, which is not applied in the scratch copy, so package names could go to the default registry"
        ));
    }
    let text = String::from_utf8_lossy(content);
    let resolved = Regex::new(r#""resolved"\s*:\s*"(https?://[^"/]+)"#).unwrap();
    for caps in resolved.captures_iter(&text) {
        let host = caps[1].split("://").nth(1).unwrap_or("");
        if !matches!(host, "registry.npmjs.org" | "registry.yarnpkg.com") {
            return Some(format!("the lock file resolves packages from {host}, a registry that is not the default one"));
        }
    }
    None
}

fn audit_npm(lockfile: &str, content: &[u8], package_json: Read, npmrc: Option<&str>, timeout: Duration) -> Report {
    if !available("npm", &["--version"]) {
        return Report::new("npm audit", lockfile, "unavailable", "npm is not installed");
    }
    let package_json = match package_json {
        Read::Found(bytes) => bytes,
        Read::Missing => return Report::new("npm audit", lockfile, "error", "package.json next to the lock file is missing"),
        Read::Refused(why) => return Report::new("npm audit", lockfile, "error", why),
    };
    if let Some(reason) = private_registry_reason(content, npmrc) {
        return Report::new("npm audit", lockfile, "skipped", format!("npm audit not run: {reason}"));
    }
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
        let content = match read(path) {
            Read::Found(content) => content,
            other => {
                let why = match other {
                    Read::Refused(why) => why,
                    _ => "cannot read the lock file".to_string(),
                };
                reports.push(Report::new(if is_cargo { "cargo audit" } else { "npm audit" }, path, "error", why));
                continue;
            }
        };
        if is_cargo {
            reports.push(audit_cargo(path, &content, timeout));
        } else {
            let dir = path.strip_suffix("package-lock.json").unwrap_or("");
            // A `.npmrc` next to the lock file or at the top of the repository changes where npm talks to.
            let npmrc = [format!("{dir}.npmrc"), ".npmrc".to_string()].into_iter().find(|p| !matches!(read(p), Read::Missing));
            reports.push(audit_npm(path, &content, read(&format!("{dir}package.json")), npmrc.as_deref(), timeout));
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
    fn private_registries_and_npmrc_files_keep_npm_audit_from_running() {
        let public = br#"{"packages":{"node_modules/a":{"resolved":"https://registry.npmjs.org/a/-/a-1.0.0.tgz"},"":{}}}"#;
        assert!(private_registry_reason(public, None).is_none());
        let private = br#"{"packages":{"node_modules/@corp/a":{"resolved":"https://npm.corp.example/@corp/a/-/a-1.0.0.tgz"}}}"#;
        assert!(private_registry_reason(private, None).unwrap().contains("npm.corp.example"));
        assert!(private_registry_reason(public, Some("web/.npmrc")).unwrap().contains("web/.npmrc"));
    }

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
