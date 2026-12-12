mod common;
use common::*;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;

fn script(dir: &Path, name: &str, body: &str) {
    let path = dir.join(name);
    std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

fn record(team: &str, role: &str, state: &str, resumed: bool, ms: u64, cost: f64, quality: Option<&str>) -> String {
    format!(
        "{{\"v\":1,\"team\":\"{team}\",\"teamKind\":\"main\",\"role\":\"{role}\",\"state\":\"{state}\",\"resumed\":{resumed},\"startedAt\":1000000,\"endedAt\":{},\"cost\":{cost},\"tokens\":{{\"input\":10,\"output\":5,\"cacheRead\":100,\"cacheWrite\":20}}{}}}",
        1_000_000 + ms,
        quality.map(|q| format!(",\"quality\":{q}")).unwrap_or_default()
    )
}

#[test]
fn stats_summarise_records_and_do_not_write() {
    let dir = tempfile::tempdir().unwrap();
    let files = [
        record("a", "scout", "done", false, 60_000, 1.0, None),
        record("a", "scout", "stopped", false, 120_000, 0.5, None),
        record(
            "b",
            "scout",
            "done",
            true,
            600_000,
            2.0,
            Some("{\"coordinator\":{\"firstResultAccepted\":{\"value\":true},\"reworkRounds\":{\"value\":1}}}"),
        ),
        record("b", "reviewer", "done", false, 30_000, 0.25, Some("{\"automatic\":{\"reviewerFindings\":{\"p0\":0,\"p1\":2}}}")),
    ];
    for (i, text) in files.iter().enumerate() {
        std::fs::write(dir.path().join(format!("r{i}.json")), text).unwrap();
    }
    std::fs::write(dir.path().join("broken.json"), "{not json").unwrap();
    let before = snapshot(dir.path());
    let text = ok(run(&["stats", "--dir", dir.path().to_str().unwrap()]));
    assert!(text.contains("4 runs in 2 teams (2 main)"), "{text}");
    assert!(text.contains("stopped ratio: members 25% (1/4), lead - (0/0)"), "{text}");
    assert!(text.contains("member runs by runtime: 0 native, 4 earlier backends"), "{text}");
    assert!(text.contains("1 files unreadable"), "{text}");
    assert!(text.lines().any(|l| l.starts_with("scout") && l.contains(" 3 ") && l.contains("1 (33%)")), "{text}");
    assert!(text.contains("first result accepted: 1 yes, 0 no, 3 unconfirmed"), "{text}");
    assert!(text.contains("0 P0, 2 P1"), "{text}");
    let json: serde_json::Value =
        serde_json::from_str(&ok(run(&["stats", "--dir", dir.path().to_str().unwrap(), "--json", "--role", "scout"]))).unwrap();
    assert_eq!(json["runs"], 3);
    assert_eq!(json["roles"]["scout"]["resumedRuns"], 1);
    assert_eq!(json["roles"]["scout"]["freshMeanMs"], 90_000.0);
    assert_eq!(json["roles"]["scout"]["resumedMeanMs"], 600_000.0);
    assert_eq!(snapshot(dir.path()), before);
    assert!(fail(run(&["stats", "--dir", "/nonexistent/pi-team"])).contains("cannot read"));
}

fn ssh_stub(dir: &Path, log: &Path, answer: &str) {
    script(dir, "ssh", &format!("echo \"$*\" >> '{}'; echo 'last login banner'; /bin/cat <<'EOF'\n{answer}\nEOF", log.display()));
}

fn report(pi: &str, head: &str) -> String {
    format!("\nPI_TEAM_HOSTS_V1\nhostname=box\npi={pi}\nhead={head} 2026-12-01 Subject line\ndirty=0\nPI_TEAM_SETTINGS_BEGIN\n{{\"packages\":[\"git:github.com/zerodice0/pi-team\"]}}\nPI_TEAM_SETTINGS_END")
}

#[test]
fn hosts_compare_remote_hosts_with_a_fixed_command() {
    let stubs = tempfile::tempdir().unwrap();
    let log = stubs.path().join("ssh.log");
    ssh_stub(stubs.path(), &log, &report("1.8.0", "abcdef1234567890"));
    let path = format!("{}:/usr/bin:/bin", stubs.path().display());
    let out = Command::new(bin()).args(["hosts", "--no-local", "alpha", "dev@beta.example.org"]).env("PATH", &path).output().unwrap();
    let text = ok(out);
    assert!(text.contains("alpha") && text.contains("dev@beta.example.org") && text.contains("abcdef123"), "{text}");
    assert!(text.contains("all reachable hosts match"), "{text}");
    let args = std::fs::read_to_string(&log).unwrap();
    assert!(args.contains("BatchMode=yes") && args.contains("-- alpha exec /bin/sh -c '"), "{args}");
    // The two hosts append concurrently and a long line may be written in pieces, so count occurrences.
    assert_eq!(args.matches("exec /bin/sh -c '").count(), 2);
    assert!(!args.contains("dev@beta.example.org;"), "the host never enters the command");
}

#[test]
fn hosts_refuse_unsafe_names_before_running_anything() {
    let stubs = tempfile::tempdir().unwrap();
    let log = stubs.path().join("ssh.log");
    ssh_stub(stubs.path(), &log, "");
    let path = format!("{}:/usr/bin:/bin", stubs.path().display());
    for bad in ["-oProxyCommand=touch /tmp/x", "a;b", "host:22", "$(id)"] {
        let out = Command::new(bin()).args(["hosts", "--no-local", bad]).env("PATH", &path).output().unwrap();
        assert!(fail(out).contains("must be an SSH alias"), "{bad}");
    }
    assert!(!log.exists(), "ssh must not run for an invalid name");
}

#[test]
fn hosts_use_retro_hosts_from_main_json_and_flag_differences() {
    let stubs = tempfile::tempdir().unwrap();
    let log = stubs.path().join("ssh.log");
    // The stub answers differently per host; any other host fails like an unreachable machine.
    script(
        stubs.path(),
        "ssh",
        &format!(
            "echo \"$*\" >> '{}'\nfor a in \"$@\"; do case \"$a\" in\n two) /bin/cat <<'EOF'\n{}\nEOF\nexit 0;;\n one) /bin/cat <<'EOF'\n{}\nEOF\nexit 0;;\nesac; done\necho 'Permission denied' >&2; exit 255",
            log.display(),
            report("1.9.0", "bbbbbbbbbbbbbbbb"),
            report("1.8.0", "aaaaaaaaaaaaaaaa")
        ),
    );
    let config = stubs.path().join("main.json");
    std::fs::write(&config, "{\"retroHosts\":[\"one\",\"two\",\"down\"]}").unwrap();
    let path = format!("{}:/usr/bin:/bin", stubs.path().display());
    let out = Command::new(bin()).args(["hosts", "--no-local", "--config", config.to_str().unwrap()]).env("PATH", &path).output().unwrap();
    let text = ok(out);
    assert!(text.contains("pi version differs: one=1.8.0, two=1.9.0"), "{text}");
    assert!(text.contains("pi-team commit differs: one=aaaaaaaaa, two=bbbbbbbbb"), "{text}");
    assert!(text.contains("down") && text.contains("ERROR: ssh failed (exit 255): Permission denied"), "{text}");
    let json: serde_json::Value =
        serde_json::from_str(&ok(Command::new(bin()).args(["hosts", "--no-local", "--json", "one"]).env("PATH", &path).output().unwrap()))
            .unwrap();
    assert_eq!(json["hosts"][0]["pi"], "1.8.0");
}

fn hosts_local_with_settings(settings: &str, prepare: impl Fn(&Path, &Path)) -> (String, String) {
    let home = tempfile::tempdir().unwrap();
    let agent = home.path().join("agent");
    std::fs::create_dir_all(&agent).unwrap();
    let checkout = home.path().join("work/pi-team");
    std::fs::create_dir_all(&checkout).unwrap();
    git(&checkout, &["init", "-q", "-b", "main"]);
    write(&checkout, "a.txt", "a\n");
    git(&checkout, &["add", "."]);
    git(&checkout, &["commit", "-q", "-m", "Local checkout"]);
    write(&checkout, "dirty.txt", "x\n");
    prepare(home.path(), &agent);
    let head = git(&checkout, &["rev-parse", "HEAD"]);
    std::fs::write(agent.join("settings.json"), settings).unwrap();
    let bindir = tempfile::tempdir().unwrap();
    script(bindir.path(), "pi", "echo 'pi 9.9.9'");
    let path = format!("{}:/usr/bin:/bin:/opt/homebrew/bin", bindir.path().display());
    let before = snapshot(&checkout);
    let out = Command::new(bin())
        .args(["hosts"])
        .env("PATH", &path)
        .env("HOME", home.path())
        .env("PI_CODING_AGENT_DIR", &agent)
        .output()
        .unwrap();
    let text = ok(out);
    assert_eq!(snapshot(&checkout), before, "reading the checkout must not change it");
    (text, head)
}

#[test]
fn hosts_show_a_local_path_package_instead_of_not_installed() {
    // Relative to the agent directory, as a plain string.
    let (text, head) = hosts_local_with_settings("{\"packages\":[\"../work/pi-team\",\"npm:other\"]}", |_, _| {});
    assert!(text.contains(&format!("{} (local path)", &head[..9])) && !text.contains("not installed"), "{text}");
    assert!(text.contains("[local path ") && text.contains("work/pi-team") && text.contains("Local checkout"), "{text}");
    // An object entry with a source key, and a path given with ~/.
    let (text, head) = hosts_local_with_settings("{\"packages\":[{\"source\":\"~/work/pi-team\",\"extensions\":[\"x\"]}]}", |_, _| {});
    assert!(text.contains(&format!("{} (local path)", &head[..9])), "{text}");
    // A local path package that is not a git checkout is still not "not installed".
    let (text, _) = hosts_local_with_settings("{\"packages\":[\"../plain/pi-team\"]}", |home, _| {
        std::fs::create_dir_all(home.join("plain/pi-team")).unwrap();
    });
    assert!(text.contains("local path (no git commit)") && !text.contains("not installed"), "{text}");
    // No pi-team entry at all stays "not installed".
    let (text, _) = hosts_local_with_settings("{\"packages\":[\"npm:other\"]}", |_, _| {});
    assert!(text.contains("not installed"), "{text}");
}

#[test]
fn hosts_local_row_reads_the_installed_checkout_and_settings() {
    let home = tempfile::tempdir().unwrap();
    let agent = home.path().join("agent");
    let install = agent.join("git/github.com/zerodice0/pi-team");
    std::fs::create_dir_all(&install).unwrap();
    git(&install, &["init", "-q", "-b", "main"]);
    write(&install, "a.txt", "a\n");
    git(&install, &["add", "."]);
    git(&install, &["commit", "-q", "-m", "Install me"]);
    let head = git(&install, &["rev-parse", "HEAD"]);
    std::fs::write(
        agent.join("settings.json"),
        "{\"packages\":[\"git:github.com/zerodice0/pi-team\",\"npm:other\"],\"apiKey\":\"must-not-appear\"}",
    )
    .unwrap();
    let bindir = tempfile::tempdir().unwrap();
    script(bindir.path(), "pi", "echo 'pi 9.9.9'");
    let path = format!("{}:/usr/bin:/bin:/opt/homebrew/bin", bindir.path().display());
    let status_before = snapshot(&install);
    let out = Command::new(bin())
        .args(["hosts"])
        .env("PATH", &path)
        .env("HOME", home.path())
        .env("PI_CODING_AGENT_DIR", &agent)
        .output()
        .unwrap();
    let text = ok(out);
    assert!(
        text.contains("local")
            && text.contains("pi 9.9.9")
            && text.contains(&head[..9])
            && text.contains("git:github.com/zerodice0/pi-team"),
        "{text}"
    );
    assert!(text.contains("Install me") && !text.contains("must-not-appear") && !text.contains("npm:other"), "{text}");
    assert_eq!(snapshot(&install), status_before, "the installed checkout must not change");
}

fn node_available() -> bool {
    Command::new("node").arg("--version").output().map(|o| o.status.success()).unwrap_or(false)
}

fn test_fixture(passing: bool) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "test-preload.ts", "// preload for the fixture\n");
    let failing = if passing { "" } else { "test('breaks', () => { assert.equal(1, 2); });\n" };
    write(
        dir.path(),
        "a.test.ts",
        &format!(
            "import test from 'node:test';\nimport assert from 'node:assert';\nimport {{ writeFileSync }} from 'node:fs';\ntest('isolated environment', () => {{\n  assert.equal(process.env.HERDR_PANE_ID, undefined);\n  assert.equal(process.env.PI_TEAM_ROLE, undefined);\n  assert.ok(process.env.PI_CODING_AGENT_DIR.includes('pi-team-test-'));\n  assert.equal(process.env.HOME, process.env.USERPROFILE);\n  writeFileSync('scratch-path.txt', process.env.PI_CODING_AGENT_DIR);\n}});\ntest('second', () => {{}});\n{failing}"
        ),
    );
    dir
}

#[test]
fn test_command_runs_node_tests_in_an_isolated_scratch_and_cleans_up() {
    if !node_available() {
        return;
    }
    let dir = test_fixture(true);
    let out = Command::new(bin())
        .args(["test", "--repo", dir.path().to_str().unwrap()])
        .env("HERDR_PANE_ID", "pane-1")
        .env("PI_TEAM_ROLE", "lead")
        .output()
        .unwrap();
    let text = ok(out);
    assert!(text.contains("PASS — tests 2, pass 2, fail 0"), "{text}");
    let scratch = std::fs::read_to_string(dir.path().join("scratch-path.txt")).unwrap();
    assert!(!Path::new(&scratch).exists(), "scratch {scratch} was not removed");
    assert!(!Path::new(&scratch).parent().unwrap().exists());
}

#[test]
fn test_command_reports_failures_and_exits_non_zero() {
    if !node_available() {
        return;
    }
    let dir = test_fixture(false);
    let out = run(&["test", "--repo", dir.path().to_str().unwrap()]);
    assert_eq!(out.status.code(), Some(1));
    let text = stdout(&out);
    assert!(text.contains("FAIL — tests 3, pass 2, fail 1"), "{text}");
    assert!(text.contains("failing tests:") && text.contains("breaks") && text.contains("a.test.ts:"), "{text}");
    let json: serde_json::Value =
        serde_json::from_str(&stdout(&run(&["test", "--repo", dir.path().to_str().unwrap(), "--json", "--name", "second"]))).unwrap();
    assert_eq!(json["suites"][0]["tests"], 1);
    assert_eq!(json["ok"], true);
}

#[test]
fn test_command_kills_a_run_that_exceeds_the_time_limit() {
    if !node_available() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "test-preload.ts", "");
    write(
        dir.path(),
        "slow.test.ts",
        "import test from 'node:test';\ntest('hangs', async () => { await new Promise(() => setInterval(() => {}, 1000)); });\n",
    );
    let start = std::time::Instant::now();
    let out = run(&["test", "--repo", dir.path().to_str().unwrap(), "--timeout", "10"]);
    assert!(start.elapsed().as_secs() < 40);
    let text = stdout(&out);
    assert!(text.contains("TIMED OUT after 10 s") && out.status.code() == Some(1), "{text}");
}

#[test]
fn test_command_runs_the_rpc_script_when_asked() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "test-preload.ts", "");
    write(
        dir.path(),
        "tests/handoff-rpc.py",
        "import sys\nprint('Pi 1.0 (' + ' '.join(sys.argv[1:]) + ')')\nfor c in sys.argv[3:] or ['settled']:\n    print(c + ': PASS')\n",
    );
    let out = ok(run(&[
        "test",
        "--repo",
        dir.path().to_str().unwrap(),
        "--suite",
        "rpc",
        "--cli",
        "/x/cli.js",
        "--case",
        "repeat",
        "--case",
        "veto",
    ]));
    assert!(out.contains("PASS — 2 RPC cases passed") && out.contains("passed: repeat, veto") && out.contains("/x/cli.js"), "{out}");
    assert!(fail(run(&["test", "--repo", dir.path().to_str().unwrap(), "--suite", "rpc", "--case", "a b"])).contains("invalid RPC case"));
}

#[test]
fn stats_count_rework_causes_only_for_confirmed_rounds() {
    let dir = tempfile::tempdir().unwrap();
    let quality = |rounds: &str, causes: Option<&str>| {
        let causes = causes.map(|c| format!(",\"reworkCauses\":{{\"value\":{c}}}")).unwrap_or_default();
        format!("{{\"coordinator\":{{\"reworkRounds\":{{\"value\":{rounds}}}{causes}}}}}")
    };
    let files = [
        record(
            "a",
            "task",
            "done",
            false,
            1000,
            1.0,
            Some(&quality("3", Some("[\"implementation-defect\",\"implementation-defect\",\"verification-gap\"]"))),
        ),
        record("a", "task", "done", false, 1000, 1.0, Some(&quality("2", None))),
        // Entries past the rounds, an unknown identifier and causes without a confirmed round count are not counted.
        record("a", "task", "done", false, 1000, 1.0, Some(&quality("2", Some("[\"brief\",\"made-up\",\"environment\"]")))),
        record("a", "task", "done", false, 1000, 1.0, Some("{\"coordinator\":{\"reworkCauses\":{\"value\":[\"brief\"]}}}")),
    ];
    for (i, text) in files.iter().enumerate() {
        std::fs::write(dir.path().join(format!("r{i}.json")), text).unwrap();
    }
    let d = dir.path().to_str().unwrap();
    let text = ok(run(&["stats", "--dir", d]));
    assert!(
        text.contains("rework causes stated by the lead: implementation-defect 2, verification-gap 1, brief 1; unknown 3 of 7 rounds"),
        "{text}"
    );
    let json: serde_json::Value = serde_json::from_str(&ok(run(&["stats", "--dir", d, "--json"]))).unwrap();
    assert_eq!(json["quality"]["reworkRoundsConfirmed"], 7);
    assert_eq!(json["quality"]["reworkCauses"]["implementation-defect"], 2);
    assert_eq!(json["quality"]["reworkCauses"]["brief"], 1);
    assert_eq!(json["quality"]["reworkCauses"].get("made-up"), None);
    assert_eq!(json["quality"]["reworkCauseUnknown"], 3);
    // Records without any cause print what they always did.
    let plain = tempfile::tempdir().unwrap();
    std::fs::write(plain.path().join("r.json"), record("a", "task", "done", false, 1000, 1.0, Some(&quality("2", None)))).unwrap();
    let text = ok(run(&["stats", "--dir", plain.path().to_str().unwrap()]));
    assert!(!text.contains("rework causes"), "{text}");
}

#[test]
fn stats_separate_follow_ups_and_unconfirmed_quality_from_confirmed_zero() {
    let dir = tempfile::tempdir().unwrap();
    let coordinator = |fields: &str| format!("{{\"coordinator\":{{{fields}}}}}");
    let files = [
        // Confirmed: accepted, no rework, not rejected.
        record("a", "task", "done", false, 1000, 1.0, Some(&coordinator("\"firstResultAccepted\":{\"value\":true},\"reworkRounds\":{\"value\":0},\"userRejectedOrReverted\":{\"value\":false}"))),
        // Confirmed adverse: rejected by the user after one rework round.
        record("a", "task", "done", false, 1000, 1.0, Some(&coordinator("\"firstResultAccepted\":{\"value\":false},\"reworkRounds\":{\"value\":1},\"userRejectedOrReverted\":{\"value\":true}"))),
        // Explicit nulls and a record without a coordinator section are unconfirmed, not zero.
        record("a", "task", "done", false, 1000, 1.0, Some(&coordinator("\"firstResultAccepted\":{\"value\":null},\"reworkRounds\":{\"value\":null},\"userRejectedOrReverted\":{\"value\":null}"))),
        record("a", "task", "done", false, 1000, 1.0, None),
        // A confirmed follow-up is not applicable: its outcomes are not counted either way.
        record("a", "task", "done", false, 1000, 1.0, Some(&coordinator("\"followUp\":{\"value\":true},\"firstResultAccepted\":{\"value\":true},\"reworkRounds\":{\"value\":3},\"userRejectedOrReverted\":{\"value\":true}"))),
        // Reviewers: one parsed count, one null count, one without automatic evidence.
        record("a", "reviewer", "done", false, 1000, 1.0, Some("{\"automatic\":{\"reviewerFindings\":{\"p0\":0,\"p1\":0}}}")),
        record("a", "reviewer", "done", false, 1000, 1.0, Some("{\"automatic\":{\"reviewerFindings\":null}}")),
        record("a", "reviewer", "done", false, 1000, 1.0, None),
    ];
    for (i, text) in files.iter().enumerate() {
        std::fs::write(dir.path().join(format!("r{i}.json")), text).unwrap();
    }
    let d = dir.path().to_str().unwrap();
    let text = ok(run(&["stats", "--dir", d]));
    assert!(text.contains("coordinator outcomes cover 7 runs; 1 confirmed follow-up run is not applicable"), "{text}");
    assert!(text.contains("first result accepted: 1 yes, 1 no, 5 unconfirmed"), "{text}");
    assert!(text.contains("rework rounds reported by the lead: 0: 1, 1: 1, 2+: 0, unconfirmed: 5"), "{text}");
    assert!(text.contains("rejected or reverted by the user: 1 yes, 1 no, 5 unconfirmed; follow-up runs: 1"), "{text}");
    assert!(text.contains("reviewer findings: 1 runs with a count, 2 unknown, 0 P0, 0 P1"), "{text}");
    let json: serde_json::Value = serde_json::from_str(&ok(run(&["stats", "--dir", d, "--json"]))).unwrap();
    let q = &json["quality"];
    assert_eq!((&q["outcomeRuns"], &q["followUp"]), (&serde_json::json!(7), &serde_json::json!(1)));
    assert_eq!(q["firstResultAccepted"], 1);
    assert_eq!(q["firstResultUnconfirmed"], 5);
    assert_eq!(q["reworkRoundsConfirmed"], 1);
    assert_eq!(q["reworkUnconfirmedRuns"], 5);
    assert_eq!(q["userRejectedOrReverted"], 1);
    assert_eq!(q["userNotRejectedOrReverted"], 1);
    assert_eq!(q["userRejectedOrRevertedUnconfirmed"], 5);
    assert_eq!(
        (&q["reviewerRuns"], &q["reviewerRunsTotal"], &q["reviewerUnknown"]),
        (&serde_json::json!(1), &serde_json::json!(3), &serde_json::json!(2))
    );
    // Without any follow-up the extra line does not appear.
    let plain = tempfile::tempdir().unwrap();
    std::fs::write(plain.path().join("r.json"), &files[0]).unwrap();
    assert!(!ok(run(&["stats", "--dir", plain.path().to_str().unwrap()])).contains("coordinator outcomes cover"));
}
