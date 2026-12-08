//! `test`: the repository's Node tests in an isolated HOME and Pi agent directory, plus the RPC script.

use crate::args::{Args, Spec};
use crate::git::Repo;
use crate::output::{clip, Out, DEFAULT_MAX_BYTES, HARD_MAX_BYTES};
use crate::proc::run_limited;
use serde_json::json;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

pub const SPEC: Spec = Spec { values: &["repo", "suite", "file", "name", "cli", "case", "timeout", "max-bytes"], flags: &["json"] };

#[derive(Default, Debug, PartialEq)]
pub struct Tap {
    pub tests: Option<u64>,
    pub suites: Option<u64>,
    pub pass: Option<u64>,
    pub fail: Option<u64>,
    pub cancelled: Option<u64>,
    pub skipped: Option<u64>,
    pub todo: Option<u64>,
    pub duration_ms: Option<f64>,
    pub failures: Vec<Failure>,
}

#[derive(Debug, PartialEq, Clone)]
pub struct Failure {
    pub name: String,
    pub location: String,
    pub error: String,
}

fn yaml_value(line: &str, key: &str) -> Option<String> {
    let rest = line.trim().strip_prefix(key)?.strip_prefix(':')?;
    Some(rest.trim().trim_matches(|c| c == '\'' || c == '"').to_string())
}

/// Reads node's TAP report: the closing totals and every failing test (suites that only failed because
/// a child did are left out).
pub fn parse_tap(text: &str) -> Tap {
    let mut tap = Tap::default();
    let mut pending: Option<(String, Option<Failure>)> = None;
    let mut in_yaml = false;
    let mut failure_type = String::new();
    let mut location = String::new();
    let mut error = String::new();
    let flush =
        |pending: &mut Option<(String, Option<Failure>)>, failure_type: &str, location: &str, error: &str, failures: &mut Vec<Failure>| {
            if let Some((name, _)) = pending.take() {
                if failure_type != "subtestsFailed" {
                    failures.push(Failure { name, location: location.to_string(), error: error.to_string() });
                }
            }
        };
    for line in text.lines() {
        let trimmed = line.trim_start();
        if let Some(rest) = trimmed.strip_prefix("not ok ") {
            flush(&mut pending, &failure_type, &location, &error, &mut tap.failures);
            let name = rest.split_once(" - ").map(|(_, n)| n).unwrap_or(rest);
            let name = name.split(" # ").next().unwrap_or(name).to_string();
            pending = Some((name, None));
            in_yaml = false;
            failure_type.clear();
            location.clear();
            error.clear();
            continue;
        }
        if trimmed.starts_with("ok ") || trimmed.starts_with("# Subtest") {
            flush(&mut pending, &failure_type, &location, &error, &mut tap.failures);
            in_yaml = false;
        }
        if pending.is_some() {
            if trimmed == "---" {
                in_yaml = true;
            } else if trimmed == "..." {
                in_yaml = false;
                flush(&mut pending, &failure_type, &location, &error, &mut tap.failures);
            } else if in_yaml {
                if let Some(v) = yaml_value(line, "failureType") {
                    failure_type = v;
                } else if let Some(v) = yaml_value(line, "location") {
                    location = v;
                } else if let Some(v) = yaml_value(line, "error") {
                    if error.is_empty() && v != "|-" && v != "|" {
                        error = v;
                    }
                } else if error.is_empty() && !trimmed.is_empty() && !trimmed.contains(':') {
                    error = trimmed.to_string();
                }
            }
        }
        if let Some(rest) = line.strip_prefix("# ") {
            let mut parts = rest.splitn(2, ' ');
            let (key, value) = (parts.next().unwrap_or(""), parts.next().unwrap_or("").trim());
            let number = value.parse::<u64>().ok();
            match key {
                "tests" => tap.tests = number,
                "suites" => tap.suites = number,
                "pass" => tap.pass = number,
                "fail" => tap.fail = number,
                "cancelled" => tap.cancelled = number,
                "skipped" => tap.skipped = number,
                "todo" => tap.todo = number,
                "duration_ms" => tap.duration_ms = value.parse().ok(),
                _ => {}
            }
        }
    }
    flush(&mut pending, &failure_type, &location, &error, &mut tap.failures);
    tap
}

fn tail(text: &str, lines: usize) -> String {
    let all: Vec<&str> = text.lines().collect();
    all[all.len().saturating_sub(lines)..].iter().map(|l| clip(l, 300)).collect::<Vec<_>>().join("\n")
}

fn clean_env(cmd: &mut Command) {
    for (name, _) in std::env::vars() {
        if name.starts_with("HERDR_") || matches!(name.as_str(), "PI_SUBAGENT_CHILD" | "PI_TEAM_ROLE" | "PI_TEAM_ID") {
            cmd.env_remove(name);
        }
    }
}

struct Suite {
    name: &'static str,
    ok: bool,
    lines: Vec<String>,
    json: serde_json::Value,
}

fn run_node(root: &Path, args: &Args, timeout: Duration) -> Result<Suite, String> {
    if !root.join("test-preload.ts").exists() {
        return Err(format!("{} has no test-preload.ts; run this from the pi-team checkout or pass --repo", root.display()));
    }
    let mut files: Vec<String> = args.all("file").into_iter().map(str::to_string).collect();
    for f in &files {
        if f.contains('/') || !f.ends_with(".test.ts") || !root.join(f).is_file() {
            return Err(format!("--file must name a *.test.ts file in the repository root: {f}"));
        }
    }
    if files.is_empty() {
        files = std::fs::read_dir(root)
            .map_err(|e| e.to_string())?
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".test.ts"))
            .collect();
        files.sort();
    }
    let tmp = std::env::temp_dir().canonicalize().map_err(|e| e.to_string())?;
    // Dropped (and deleted) on every return path below.
    let scratch = tempfile::Builder::new().prefix("pi-team-test-").tempdir_in(tmp).map_err(|e| e.to_string())?;
    let home = scratch.path().join("home");
    let agent = scratch.path().join("agent");
    std::fs::create_dir(&home).and_then(|_| std::fs::create_dir(&agent)).map_err(|e| e.to_string())?;
    let mut cmd = Command::new("node");
    cmd.args(["--import", "./test-preload.ts", "--test", "--test-reporter=tap"]);
    if let Some(name) = args.value("name") {
        cmd.arg(format!("--test-name-pattern={name}"));
    }
    cmd.args(&files).current_dir(root).env("HOME", &home).env("USERPROFILE", &home).env("PI_CODING_AGENT_DIR", &agent);
    clean_env(&mut cmd);
    let started = std::time::Instant::now();
    let done = run_limited(cmd, timeout, 64 * 1024 * 1024)?;
    let wall = started.elapsed().as_secs_f64();
    let text = done.out();
    let tap = parse_tap(&text);
    let mut lines = Vec::new();
    let ok = !done.timed_out && done.code == Some(0) && tap.fail.unwrap_or(0) == 0 && tap.tests.is_some();
    let count = |v: Option<u64>| v.map(|n| n.to_string()).unwrap_or_else(|| "?".into());
    if done.timed_out {
        lines.push(format!("TIMED OUT after {} s; the run was killed", timeout.as_secs()));
    }
    lines.push(format!(
        "{} — tests {}, pass {}, fail {}, cancelled {}, skipped {}, todo {}, suites {}; node reported {:.1} s, wall {:.1} s",
        if ok { "PASS" } else { "FAIL" },
        count(tap.tests),
        count(tap.pass),
        count(tap.fail),
        count(tap.cancelled),
        count(tap.skipped),
        count(tap.todo),
        count(tap.suites),
        tap.duration_ms.unwrap_or(0.0) / 1000.0,
        wall
    ));
    lines.push(format!(
        "{} test files{}; exit code {}",
        files.len(),
        args.value("name").map(|n| format!(", name filter {n:?}")).unwrap_or_default(),
        done.code.map(|c| c.to_string()).unwrap_or_else(|| "none (signal)".into())
    ));
    if !tap.failures.is_empty() {
        lines.push("failing tests:".into());
        for f in tap.failures.iter().take(60) {
            lines.push(format!(
                "  - {}{}",
                f.name,
                if f.location.is_empty() {
                    String::new()
                } else {
                    format!(" ({})", f.location.replace(&format!("{}/", root.display()), ""))
                }
            ));
            if !f.error.is_empty() {
                lines.push(format!("      {}", clip(&f.error, 240)));
            }
        }
        if tap.failures.len() > 60 {
            lines.push(format!("  ... {} more", tap.failures.len() - 60));
        }
    }
    if done.clipped {
        lines.push("note: the test output exceeded the capture limit and was clipped".into());
    }
    if tap.tests.is_none() {
        lines.push("no TAP summary was printed; last lines of output:".into());
        lines.push(tail(&text, 25));
        let err = done.err();
        if !err.trim().is_empty() {
            lines.push("standard error:".into());
            lines.push(tail(&err, 15));
        }
    }
    let json = json!({
        "suite": "node", "ok": ok, "timedOut": done.timed_out, "exitCode": done.code, "files": files.len(),
        "tests": tap.tests, "pass": tap.pass, "fail": tap.fail, "cancelled": tap.cancelled, "skipped": tap.skipped, "todo": tap.todo,
        "failures": tap.failures.iter().map(|f| json!({"name": f.name, "location": f.location, "error": f.error})).collect::<Vec<_>>(),
    });
    drop(scratch);
    Ok(Suite { name: "node tests", ok, lines, json })
}

fn run_rpc(root: &Path, args: &Args, timeout: Duration) -> Result<Suite, String> {
    let script = root.join("tests/handoff-rpc.py");
    if !script.is_file() {
        return Err(format!("{} not found", script.display()));
    }
    let mut cmd = Command::new("python3");
    cmd.arg(&script);
    if let Some(cli) = args.value("cli") {
        cmd.arg("--cli").arg(cli);
    }
    for case in args.all("case") {
        if !case.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            return Err(format!("invalid RPC case name: {case}"));
        }
        cmd.arg(case);
    }
    cmd.current_dir(root);
    clean_env(&mut cmd);
    let done = run_limited(cmd, timeout, 16 * 1024 * 1024)?;
    let text = format!("{}{}", done.out(), done.err());
    let passed: Vec<&str> = text.lines().filter_map(|l| l.strip_suffix(": PASS")).collect();
    let pi_line = text.lines().find(|l| l.starts_with("Pi ")).unwrap_or("").to_string();
    let ok = !done.timed_out && done.code == Some(0) && !passed.is_empty();
    let mut lines = vec![format!(
        "{} — {} RPC cases passed{}{}",
        if ok { "PASS" } else { "FAIL" },
        passed.len(),
        if pi_line.is_empty() { String::new() } else { format!(" ({pi_line})") },
        if done.timed_out { format!("; TIMED OUT after {} s", timeout.as_secs()) } else { String::new() }
    )];
    if !passed.is_empty() {
        lines.push(format!("passed: {}", passed.join(", ")));
    }
    if !ok {
        lines.push(format!(
            "exit code {}; last lines of output:",
            done.code.map(|c| c.to_string()).unwrap_or_else(|| "none (signal)".into())
        ));
        lines.push(tail(&text, 30));
    }
    let json = json!({ "suite": "rpc", "ok": ok, "timedOut": done.timed_out, "exitCode": done.code, "passed": passed });
    Ok(Suite { name: "handoff RPC script", ok, lines, json })
}

/// Returns the report and whether everything passed.
pub fn run(argv: &[String]) -> Result<(String, bool), String> {
    let args = Args::parse(&SPEC, argv)?;
    let repo = Repo::open(args.value("repo")).map(|r| r.root).or_else(|_| {
        // A plain directory with the test files (not a git checkout) is fine too.
        let dir = std::path::PathBuf::from(args.value("repo").unwrap_or("."));
        if dir.join("test-preload.ts").exists() {
            dir.canonicalize().map_err(|e| e.to_string())
        } else {
            Err("not a pi-team checkout".to_string())
        }
    })?;
    let timeout = Duration::from_secs(args.number("timeout", 1800, 10, 7200)? as u64);
    let cap = args.number("max-bytes", DEFAULT_MAX_BYTES, 1000, HARD_MAX_BYTES)?;
    let suite = args.value("suite").unwrap_or("node");
    let mut suites = Vec::new();
    match suite {
        "node" => suites.push(run_node(&repo, &args, timeout)?),
        "rpc" => suites.push(run_rpc(&repo, &args, timeout)?),
        "all" => {
            suites.push(run_node(&repo, &args, timeout)?);
            suites.push(run_rpc(&repo, &args, timeout)?);
        }
        other => return Err(format!("--suite must be node, rpc or all, not {other}")),
    }
    let ok = suites.iter().all(|s| s.ok);
    if args.flag("json") {
        return Ok((format!("{}\n", json!({ "ok": ok, "suites": suites.iter().map(|s| s.json.clone()).collect::<Vec<_>>() })), ok));
    }
    let mut out = Out::new(cap);
    for s in &suites {
        out.line(&format!("{} in {}", s.name, repo.display()));
        for l in &s.lines {
            out.line(l);
        }
        out.line("");
    }
    Ok((out.finish(), ok))
}

#[cfg(test)]
mod tests {
    use super::*;

    const TAP: &str = "TAP version 13\n# Subtest: suite a\n    # Subtest: works\n    ok 1 - works\n      ---\n      duration_ms: 1\n      ...\n    # Subtest: breaks\n    not ok 2 - breaks\n      ---\n      duration_ms: 2\n      location: '/repo/a.test.ts:10:3'\n      failureType: 'testCodeFailure'\n      error: 'boom'\n      code: 'ERR_ASSERTION'\n      ...\n    1..2\nnot ok 1 - suite a\n  ---\n  duration_ms: 5\n  type: 'suite'\n  location: '/repo/a.test.ts:1:1'\n  failureType: 'subtestsFailed'\n  error: '1 subtest failed'\n  ...\n1..1\n# tests 2\n# suites 1\n# pass 1\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 123.5\n";

    #[test]
    fn reads_totals_and_leaf_failures() {
        let tap = parse_tap(TAP);
        assert_eq!((tap.tests, tap.pass, tap.fail, tap.suites), (Some(2), Some(1), Some(1), Some(1)));
        assert_eq!(tap.duration_ms, Some(123.5));
        assert_eq!(tap.failures.len(), 1);
        assert_eq!(tap.failures[0].name, "breaks");
        assert_eq!(tap.failures[0].location, "/repo/a.test.ts:10:3");
        assert_eq!(tap.failures[0].error, "boom");
    }

    #[test]
    fn empty_output_has_no_summary() {
        assert_eq!(parse_tap("").tests, None);
    }
}
