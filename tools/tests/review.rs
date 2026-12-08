mod common;
use common::*;

#[test]
fn search_finds_matches_with_globs_limits_and_revisions() {
    let f = fixture();
    let all = ok(run_in(f.path(), "search", &["hello"]));
    assert!(all.contains("src/main.rs:2:") && all.contains("docs/readme.md:3:"), "{all}");
    let rust = ok(run_in(f.path(), "search", &["hello", "--glob", "src/**/*.rs"]));
    assert!(rust.contains("src/main.rs") && !rust.contains("readme.md"), "{rust}");
    let limited = ok(run_in(f.path(), "search", &["hello", "--max", "1"]));
    assert!(limited.contains("more matches exist"), "{limited}");
    let old = ok(run_in(f.path(), "search", &["hello world", "--rev", &f.first]));
    assert!(old.contains("no matches"), "{old}");
    let new = ok(run_in(f.path(), "search", &["hello world", "--rev", "HEAD"]));
    assert!(new.contains("src/main.rs:2:"), "{new}");
    assert!(ok(run_in(f.path(), "search", &["nothing-like-this"])).contains("no matches"));
}

#[test]
fn search_treats_option_like_patterns_and_revisions_as_data() {
    let f = fixture();
    // A pattern that looks like an option is still a pattern.
    assert!(ok(run_in(f.path(), "search", &["--pattern", "-e"])).contains("search /-e/"));
    let err = fail(run_in(f.path(), "search", &["hello", "--rev", "--output=/tmp/pi-team-should-not-exist"]));
    assert!(err.contains("invalid revision"), "{err}");
    assert!(!std::path::Path::new("/tmp/pi-team-should-not-exist").exists());
}

#[test]
fn search_hides_secret_values() {
    let f = fixture();
    let out = ok(run_in(f.path(), "search", &["const key"]));
    assert!(out.contains("REDACTED:github-token") && !out.contains(&token()), "{out}");
}

const PEM_LINE: &str = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj";

fn secrets_fixture() -> Fixture {
    let f = fixture();
    let key = format!("-----BEGIN PRIVATE KEY-----\n{PEM_LINE}\nshortTailOfTheKey0123==\n-----END PRIVATE KEY-----\n");
    write(f.path(), "certs/server.pem", &key);
    write(f.path(), "deploy/app.yml", "db:\n  password: Sup3rYamlSecret99\n");
    write(f.path(), ".npmrc", "//registry.npmjs.org/:_authToken=abcDEF123456ghijk\n");
    git(f.path(), &["add", "."]);
    git(f.path(), &["commit", "-q", "-m", "ship password=\"hunter2Hunter2Hunter2\" to prod\n\nAdds keys."]);
    f
}

#[test]
fn output_hides_key_bodies_npmrc_tokens_yaml_values_and_commit_secrets() {
    let f = secrets_fixture();
    let leaks = [PEM_LINE, "shortTailOfTheKey0123", "Sup3rYamlSecret99", "abcDEF123456ghijk"];
    let outputs = [
        ok(run_in(f.path(), "show", &["certs/server.pem"])),
        // A range that starts inside the key still hides the body.
        ok(run_in(f.path(), "show", &["certs/server.pem", "--start", "3"])),
        ok(run_in(f.path(), "show", &["deploy/app.yml"])),
        ok(run_in(f.path(), "show", &[".npmrc"])),
        ok(run_in(f.path(), "search", &["Sup3rYaml|MIIEvQ|abcDEF|shortTail"])),
        ok(run_in(f.path(), "diff", &[&format!("{}..HEAD", f.second)])),
    ];
    for out in &outputs {
        for leak in leaks {
            assert!(!out.contains(leak), "{leak} leaked in {out}");
        }
    }
    assert!(outputs[0].contains("REDACTED:private-key body") && outputs[0].contains("-----END PRIVATE KEY-----"), "{}", outputs[0]);
    assert!(outputs[2].contains("REDACTED:yaml-secret") && outputs[3].contains("REDACTED:npmrc-auth"), "{} {}", outputs[2], outputs[3]);
    assert!(outputs[5].contains("REDACTED:yaml-secret") && outputs[5].contains("REDACTED:private-key body"), "{}", outputs[5]);
    let log = ok(run_in(f.path(), "log", &["--max", "1"]));
    assert!(log.contains("REDACTED:hardcoded-password"), "{log}");
    assert!(!log.contains("hunter2Hunter2Hunter2"), "{log}");
}

#[test]
fn show_prints_numbered_ranges_from_work_tree_and_commit() {
    let f = fixture();
    let tree = ok(run_in(f.path(), "show", &["src/main.rs", "--start", "2", "--end", "3"]));
    assert!(tree.contains("lines 2-3 of 4") && tree.contains("     2\t    println!(\"hello world\");"), "{tree}");
    let old = ok(run_in(f.path(), "show", &["src/main.rs", "--rev", &f.first]));
    assert!(old.contains("lines 1-3 of 3") && old.contains("println!(\"hello\")"), "{old}");
    let err = fail(run_in(f.path(), "show", &["nothing.rs"]));
    assert!(err.contains("no such file"), "{err}");
    assert!(fail(run_in(f.path(), "show", &["src/main.rs", "--rev", &f.first, "--start", "99"])).contains("only 3 lines"));
}

#[test]
fn show_refuses_paths_outside_the_work_tree_and_git_internals() {
    let f = fixture();
    assert!(fail(run_in(f.path(), "show", &["../outside.txt"])).contains("inside the repository"));
    assert!(fail(run_in(f.path(), "show", &["/etc/hosts"])).contains("outside the repository"));
    assert!(fail(run_in(f.path(), "show", &[".git/config"])).contains(".git"));
    let outside = tempfile::tempdir().unwrap();
    write(outside.path(), "secret.txt", "outside data\n");
    std::os::unix::fs::symlink(outside.path().join("secret.txt"), f.path().join("link.txt")).unwrap();
    assert!(fail(run_in(f.path(), "show", &["link.txt"])).contains("outside the repository"));
    assert!(fail(run_in(f.path(), "show", &["bin.dat"])).contains("binary"));
}

#[test]
fn diff_lists_files_statistics_and_patch() {
    let f = fixture();
    let range = format!("{}..{}", f.first, f.second);
    let stat = ok(run_in(f.path(), "diff", &[&range, "--stat-only"]));
    assert!(stat.contains("5 files changed") && stat.contains("M    ") && stat.contains("src/main.rs") && stat.contains("A    "), "{stat}");
    let full = ok(run_in(f.path(), "diff", &[&range]));
    assert!(full.contains("+    println!(\"hello world\");") && full.contains("-    println!(\"hello\");"), "{full}");
    assert!(!full.contains(&token()), "token must be redacted");
    let limited = ok(run_in(f.path(), "diff", &[&range, "--path", "src/main.rs"]));
    assert!(limited.contains("1 files changed") && !limited.contains("install.sh"), "{limited}");
    assert!(fail(run_in(f.path(), "diff", &["nope..HEAD"])).contains("unknown revision"));
    assert!(fail(run_in(f.path(), "diff", &["--base", "-oops"])).contains("invalid revision"));
}

#[test]
fn log_limits_by_count_and_path() {
    let f = fixture();
    let all = ok(run_in(f.path(), "log", &[]));
    assert!(all.contains("second commit") && all.contains("first commit"), "{all}");
    let one = ok(run_in(f.path(), "log", &["--max", "1"]));
    assert!(one.contains("second commit") && !one.contains("first commit"), "{one}");
    let by_path = ok(run_in(f.path(), "log", &["--path", "docs/readme.md", "--files"]));
    assert!(by_path.contains("first commit") && !by_path.contains("second commit") && by_path.contains("A\tdocs/readme.md"), "{by_path}");
}

#[test]
fn scan_reports_findings_without_revealing_values() {
    let f = fixture();
    let out = ok(run_in(f.path(), "scan", &[]));
    for expected in ["github-token", "hardcoded-password", "curl-pipe-shell", "env-file", "env-assignment"] {
        assert!(out.contains(expected), "{expected} missing in\n{out}");
    }
    assert!(!out.contains(&token()) && !out.contains("hunter2hunter2") && !out.contains("Sup3rSecretValue"), "{out}");
    assert!(!out.contains(".env.example"), "templates are not findings:\n{out}");
    let secrets = ok(run_in(f.path(), "scan", &["--kind", "secrets"]));
    assert!(!secrets.contains("curl-pipe-shell"), "{secrets}");
    let scoped = ok(run_in(f.path(), "scan", &["--glob", "**/*.sh"]));
    assert!(scoped.contains("install.sh") && !scoped.contains("config.js"), "{scoped}");
}

#[test]
fn scan_can_look_at_a_commit_or_only_the_lines_a_range_added() {
    let f = fixture();
    let old = ok(run_in(f.path(), "scan", &["--rev", &f.first]));
    assert!(old.contains("findings: 0"), "{old}");
    let new = ok(run_in(f.path(), "scan", &["--rev", &f.second]));
    assert!(new.contains("github-token"), "{new}");
    let range = ok(run_in(f.path(), "scan", &["--range", &format!("{}..{}", f.first, f.second)]));
    assert!(range.contains("github-token src/config.js:1") && range.contains("curl-pipe-shell install.sh:2"), "{range}");
    // Lines that exist but were not added by the range are not reported.
    let none = ok(run_in(f.path(), "scan", &["--range", &format!("{}..{}", f.second, f.second)]));
    assert!(none.contains("findings: 0"), "{none}");
    assert!(!range.contains(&token()));
}

#[test]
fn scan_range_ignores_the_users_diff_prefix_settings_and_plus_lookalikes() {
    let f = fixture();
    git(f.path(), &["config", "diff.noprefix", "true"]);
    git(f.path(), &["config", "diff.mnemonicPrefix", "true"]);
    write(f.path(), "notes.txt", &format!("++ b/ignored.txt\n+++ b/other.txt\n+ {}\n", token()));
    git(f.path(), &["add", "."]);
    git(f.path(), &["commit", "-q", "-m", "third"]);
    let third = git(f.path(), &["rev-parse", "HEAD"]);
    let range = ok(run_in(f.path(), "scan", &["--range", &format!("{}..{third}", f.second)]));
    assert!(range.contains("github-token notes.txt:3"), "{range}");
    assert!(!range.contains(&token()), "{range}");
}

#[test]
fn audit_without_lock_files_says_so() {
    let f = fixture();
    let out = ok(run_in(f.path(), "audit", &[]));
    assert!(out.contains("nothing to audit"), "{out}");
}

#[cfg(unix)]
fn stub_dir(scripts: &[(&str, &str)]) -> tempfile::TempDir {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    for (name, body) in scripts {
        let path = dir.path().join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let git = String::from_utf8(std::process::Command::new("sh").args(["-c", "command -v git"]).output().unwrap().stdout).unwrap();
    std::os::unix::fs::symlink(git.trim(), dir.path().join("git")).unwrap();
    dir
}

#[cfg(unix)]
#[test]
fn audit_runs_npm_on_a_copy_and_summarises_the_result() {
    let f = fixture();
    write(f.path(), "package.json", "{\"name\":\"x\",\"version\":\"1.0.0\"}\n");
    write(f.path(), "package-lock.json", "{\"lockfileVersion\":3}\n");
    git(f.path(), &["add", "."]);
    git(f.path(), &["commit", "-q", "-m", "add lock"]);
    let cwd_log = f.path().join("../npm-cwd.log");
    let json = r#"{"vulnerabilities":{"left-pad":{"name":"left-pad","severity":"moderate","via":[{"title":"Bad pad","url":"https://github.com/advisories/GHSA-aaaa-bbbb-cccc"}],"range":"<2.0.0","fixAvailable":true}}}"#;
    let stubs = stub_dir(&[(
        "npm",
        &format!(
            "[ \"$1\" = audit ] || exit 0\npwd > '{}'\necho '' >> package-lock.json\n/bin/cat <<'EOF'\n{json}\nEOF\nexit 1",
            cwd_log.display()
        ),
    )]);
    let before = std::fs::read(f.path().join("package-lock.json")).unwrap();
    let out =
        std::process::Command::new(bin()).args(["audit", "--repo", f.path().to_str().unwrap()]).env("PATH", stubs.path()).output().unwrap();
    let text = ok(out);
    assert!(
        text.contains("npm audit (package-lock.json): vulnerable — 1 medium")
            && text.contains("left-pad")
            && text.contains("GHSA-aaaa-bbbb-cccc"),
        "{text}"
    );
    assert!(text.contains("Bad pad"));
    // The tool ran in a scratch copy: it changed the copy and left the repository's lock file alone.
    let ran_in = std::fs::read_to_string(&cwd_log).unwrap();
    assert!(!ran_in.trim().starts_with(f.path().canonicalize().unwrap().to_str().unwrap()), "{ran_in}");
    assert_eq!(std::fs::read(f.path().join("package-lock.json")).unwrap(), before);
    assert_eq!(git(f.path(), &["--no-optional-locks", "status", "--porcelain"]), "");
    let _ = std::fs::remove_file(cwd_log);
}

#[cfg(unix)]
fn audit_with_stub_npm(dir: &std::path::Path) -> String {
    let marker = dir.join("../npm-ran.log");
    let _ = std::fs::remove_file(&marker);
    let stubs = stub_dir(&[("npm", &format!("[ \"$1\" = audit ] || exit 0\necho '{{}}' > '{}'\necho '{{}}'", marker.display()))]);
    let out =
        std::process::Command::new(bin()).args(["audit", "--repo", dir.to_str().unwrap()]).env("PATH", stubs.path()).output().unwrap();
    let text = ok(out);
    let ran = marker.exists();
    let _ = std::fs::remove_file(&marker);
    format!("{}\nnpm ran: {ran}", text)
}

#[cfg(unix)]
#[test]
fn audit_does_not_follow_lock_file_links_out_of_the_repository() {
    let f = fixture();
    let outside = tempfile::tempdir().unwrap();
    write(outside.path(), "package-lock.json", "{\"lockfileVersion\":3}\n");
    std::os::unix::fs::symlink(outside.path().join("package-lock.json"), f.path().join("package-lock.json")).unwrap();
    write(f.path(), "package.json", "{}\n");
    git(f.path(), &["add", "."]);
    git(f.path(), &["commit", "-q", "-m", "linked lock"]);
    let text = audit_with_stub_npm(f.path());
    assert!(text.contains("package-lock.json is a symbolic link") && text.contains("npm ran: false"), "{text}");
}

#[cfg(unix)]
#[test]
fn audit_skips_npm_when_a_private_registry_could_be_involved() {
    let f = fixture();
    write(f.path(), "package.json", "{}\n");
    write(
        f.path(),
        "package-lock.json",
        "{\"packages\":{\"node_modules/@corp/a\":{\"resolved\":\"https://npm.corp.example/@corp/a/-/a-1.0.0.tgz\"}}}\n",
    );
    git(f.path(), &["add", "."]);
    git(f.path(), &["commit", "-q", "-m", "private lock"]);
    let text = audit_with_stub_npm(f.path());
    assert!(text.contains("skipped") && text.contains("npm.corp.example") && text.contains("npm ran: false"), "{text}");

    write(
        f.path(),
        "package-lock.json",
        "{\"packages\":{\"node_modules/a\":{\"resolved\":\"https://registry.npmjs.org/a/-/a-1.0.0.tgz\"}}}\n",
    );
    git(f.path(), &["commit", "-q", "-am", "public lock"]);
    assert!(audit_with_stub_npm(f.path()).contains("npm ran: true"));
    write(f.path(), ".npmrc", "@corp:registry=https://npm.corp.example/\n");
    git(f.path(), &["add", "."]);
    git(f.path(), &["commit", "-q", "-m", "npmrc"]);
    let text = audit_with_stub_npm(f.path());
    assert!(text.contains("skipped") && text.contains(".npmrc") && text.contains("npm ran: false"), "{text}");
}

#[cfg(unix)]
#[test]
fn audit_reports_missing_tools_instead_of_failing() {
    let f = fixture();
    write(f.path(), "Cargo.lock", "# lock\nversion = 3\n");
    write(f.path(), "package.json", "{}\n");
    write(f.path(), "package-lock.json", "{}\n");
    git(f.path(), &["add", "."]);
    git(f.path(), &["commit", "-q", "-m", "locks"]);
    let stubs = stub_dir(&[]);
    let out =
        std::process::Command::new(bin()).args(["audit", "--repo", f.path().to_str().unwrap()]).env("PATH", stubs.path()).output().unwrap();
    let text = ok(out);
    assert!(text.contains("cargo audit (Cargo.lock): unavailable") && text.contains("cargo-audit is not installed"), "{text}");
    assert!(text.contains("npm audit (package-lock.json): unavailable") && text.contains("npm is not installed"), "{text}");
}

#[cfg(unix)]
#[test]
fn audit_parses_cargo_audit_output_from_the_scratch_copy() {
    let f = fixture();
    write(f.path(), "Cargo.lock", "version = 3\n");
    git(f.path(), &["add", "."]);
    git(f.path(), &["commit", "-q", "-m", "lock"]);
    let json = r#"{"vulnerabilities":{"count":1,"list":[{"advisory":{"id":"RUSTSEC-2099-0001","title":"Unsound thing"},"versions":{"patched":[">=2.0.0"]},"package":{"name":"foo","version":"1.0.0"}}]},"warnings":{}}"#;
    let body =
        format!("[ \"$2\" = --version ] && exit 0\ncase \"$*\" in *--file*) :;; *) exit 3;; esac\n/bin/cat <<'EOF'\n{json}\nEOF\nexit 1");
    let stubs = stub_dir(&[("cargo", &body)]);
    let out = std::process::Command::new(bin())
        .args(["audit", "--only", "cargo", "--repo", f.path().to_str().unwrap()])
        .env("PATH", stubs.path())
        .output()
        .unwrap();
    let text = ok(out);
    assert!(
        text.contains("cargo audit (Cargo.lock): vulnerable") && text.contains("RUSTSEC-2099-0001 foo 1.0.0") && text.contains(">=2.0.0"),
        "{text}"
    );
}

/// Dirty work tree, staged change, untracked file and a file whose stat data no longer matches the index:
/// exactly the state in which a refreshing `git status` would rewrite the index.
fn untidy(f: &Fixture) {
    write(f.path(), "staged.txt", "staged\n");
    git(f.path(), &["add", "staged.txt"]);
    write(f.path(), "untracked.txt", "not tracked\n");
    let main = std::fs::read(f.path().join("src/main.rs")).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(1100));
    std::fs::write(f.path().join("src/main.rs"), main).unwrap();
    write(f.path(), "docs/readme.md", "# Edited\n");
}

#[test]
fn review_commands_leave_the_repository_untouched() {
    let f = fixture();
    untidy(&f);
    let status = git(f.path(), &["--no-optional-locks", "status", "--porcelain"]);
    let before = snapshot(&f.path().join(".git"));
    let index_before = std::fs::read(f.path().join(".git/index")).unwrap();
    let index_time = std::fs::metadata(f.path().join(".git/index")).unwrap().modified().unwrap();
    let work_before = snapshot(f.path());
    let range = format!("{}..{}", f.first, f.second);
    let commands: Vec<Vec<&str>> = vec![
        vec!["search", "hello"],
        vec!["search", "hello", "--rev", "HEAD"],
        vec!["show", "src/main.rs"],
        vec!["show", "src/main.rs", "--rev", "HEAD"],
        vec!["diff", &range],
        vec!["log", "--files"],
        vec!["scan"],
        vec!["scan", "--rev", "HEAD"],
        vec!["scan", "--range", &range],
        vec!["audit"],
        vec!["audit", "--rev", "HEAD"],
    ];
    for command in commands {
        let (name, rest) = command.split_first().unwrap();
        let out = run_in(f.path(), name, rest);
        assert!(out.status.success(), "{command:?}: {}", String::from_utf8_lossy(&out.stderr));
    }
    assert_eq!(git(f.path(), &["--no-optional-locks", "status", "--porcelain"]), status);
    assert_eq!(std::fs::read(f.path().join(".git/index")).unwrap(), index_before, "index content changed");
    assert_eq!(std::fs::metadata(f.path().join(".git/index")).unwrap().modified().unwrap(), index_time, "index modification time changed");
    assert_eq!(snapshot(&f.path().join(".git")), before, "something under .git changed");
    assert_eq!(
        snapshot(f.path()).into_iter().filter(|(p, _, _)| !p.starts_with(f.path().join(".git"))).count(),
        work_before.iter().filter(|(p, _, _)| !p.starts_with(f.path().join(".git"))).count()
    );
}

#[test]
fn a_repository_configured_to_run_programs_does_not_run_them() {
    let f = fixture();
    let marker = tempfile::tempdir().unwrap().keep().join("ran");
    git(f.path(), &["config", "core.fsmonitor", &format!("touch {}; echo", marker.display())]);
    git(f.path(), &["config", "diff.external", &format!("touch {}; true", marker.display())]);
    git(f.path(), &["config", "core.pager", &format!("touch {}; cat", marker.display())]);
    let range = format!("{}..{}", f.first, f.second);
    ok(run_in(f.path(), "diff", &[&range]));
    ok(run_in(f.path(), "search", &["hello"]));
    ok(run_in(f.path(), "scan", &[]));
    ok(run_in(f.path(), "log", &[]));
    assert!(!marker.exists(), "a repository-configured program ran");
}

/// A copy of the newest commit that carries a signature header, which `git log` would verify with
/// `gpg.program` when `log.showSignature` is on.
fn sign_head(dir: &std::path::Path) {
    let commit = git(dir, &["cat-file", "commit", "HEAD"]);
    let (head, message) = commit.split_once("\n\n").unwrap();
    let signed = format!("{head}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----\n\n{message}\n");
    std::fs::write(dir.join("signed.txt"), signed).unwrap();
    let id = git(dir, &["hash-object", "-t", "commit", "-w", "signed.txt"]);
    std::fs::remove_file(dir.join("signed.txt")).unwrap();
    git(dir, &["update-ref", "refs/heads/main", &id]);
}

#[test]
fn a_repository_that_asks_for_signature_checks_does_not_run_gpg() {
    let f = fixture();
    sign_head(f.path());
    let marker = tempfile::tempdir().unwrap().keep().join("ran");
    let gpg = marker.parent().unwrap().join("gpg.sh");
    std::fs::write(&gpg, format!("#!/bin/sh\ntouch {}\nexit 1\n", marker.display())).unwrap();
    std::fs::set_permissions(&gpg, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    git(f.path(), &["config", "log.showSignature", "true"]);
    git(f.path(), &["config", "gpg.program", gpg.to_str().unwrap()]);
    let log = ok(run_in(f.path(), "log", &[]));
    assert!(log.contains("second commit"), "{log}");
    assert!(!marker.exists(), "gpg.program ran");
}

#[test]
fn a_partial_clone_is_read_without_fetching_missing_objects() {
    let f = fixture();
    git(f.path(), &["config", "uploadpack.allowFilter", "true"]);
    git(f.path(), &["config", "uploadpack.allowAnySHA1InWant", "true"]);
    let holder = tempfile::tempdir().unwrap();
    let clone = holder.path().join("clone");
    let url = format!("file://{}", f.path().display());
    git(holder.path(), &["clone", "-q", "--no-checkout", "--filter=blob:none", &url, "clone"]);
    let missing = |dir: &std::path::Path| {
        git(dir, &["rev-list", "--objects", "--missing=print", "HEAD"]).lines().filter(|l| l.starts_with('?')).count()
    };
    let before = missing(&clone);
    assert!(before > 0, "the clone should be missing blobs");
    let err = fail(run_in(&clone, "show", &["src/main.rs", "--rev", "HEAD"]));
    assert!(err.contains("not found"), "{err}");
    let _ = run_in(&clone, "search", &["hello", "--rev", "HEAD"]);
    assert_eq!(missing(&clone), before, "a read fetched objects from the remote");
}

#[test]
fn a_partial_clone_scan_counts_unread_files_and_warns() {
    let f = fixture();
    git(f.path(), &["config", "uploadpack.allowFilter", "true"]);
    git(f.path(), &["config", "uploadpack.allowAnySHA1InWant", "true"]);
    let holder = tempfile::tempdir().unwrap();
    let clone = holder.path().join("clone");
    let url = format!("file://{}", f.path().display());
    git(holder.path(), &["clone", "-q", "--no-checkout", "--filter=blob:none", &url, "clone"]);
    let out = ok(run_in(&clone, "scan", &["--rev", "HEAD"]));
    assert!(out.contains("WARNING") && out.contains("NOT scanned"), "{out}");
    assert!(out.contains("unreadable") && !out.contains(" 0 unreadable"), "{out}");
    assert!(out.contains(", 0 over "), "missing blobs must not be counted as large: {out}");
    // A complete repository has no warning.
    let whole = ok(run_in(f.path(), "scan", &["--rev", "HEAD"]));
    assert!(!whole.contains("WARNING") && whole.contains(" 0 unreadable"), "{whole}");
}

#[test]
fn a_patch_larger_than_the_read_limit_is_cut_with_advice_not_an_error() {
    let f = fixture();
    // About 600 KB of changed text: more than twice the default output cap plus slack.
    let big: String = (0..12_000).map(|i| format!("row {i} {}\n", "x".repeat(40))).collect();
    write(f.path(), "big/data.txt", &big);
    write(f.path(), "small.txt", "tiny\n");
    git(f.path(), &["add", "."]);
    git(f.path(), &["commit", "-q", "-m", "big change"]);
    let range = format!("{}..HEAD", f.second);
    let out = ok(run_in(f.path(), "diff", &[&range]));
    assert!(out.contains("big/data.txt") && out.contains("+row 0 "), "{}", &out[..300.min(out.len())]);
    assert!(out.contains("output truncated at 60000 bytes"), "{}", &out[out.len().saturating_sub(400)..]);
    assert!(
        out.contains("larger than") && out.contains("--path") && out.contains("--stat-only"),
        "{}",
        &out[out.len().saturating_sub(400)..]
    );
    assert!(out.len() < 61_000, "{}", out.len());
    assert!(out.ends_with("]\n"), "no partial last line before the notice");
    // The advice works: one path, or only the statistics.
    let small = ok(run_in(f.path(), "diff", &[&range, "--path", "small.txt"]));
    assert!(small.contains("+tiny") && !small.contains("truncated"), "{small}");
    let stat = ok(run_in(f.path(), "diff", &[&range, "--stat-only"]));
    assert!(stat.contains("big/data.txt") && !stat.contains("truncated"), "{stat}");
}

#[test]
fn a_patch_between_the_cap_and_the_read_limit_reports_its_size() {
    let f = fixture();
    let mid: String = (0..1500).map(|i| format!("row {i} {}\n", "y".repeat(40))).collect();
    write(f.path(), "mid.txt", &mid);
    git(f.path(), &["add", "."]);
    git(f.path(), &["commit", "-q", "-m", "mid"]);
    let range = format!("{}..HEAD", f.second);
    let out = ok(run_in(f.path(), "diff", &[&range, "--max-bytes", "5000"]));
    assert!(
        out.contains("output truncated at 5000 bytes") && out.contains("the full patch is "),
        "{}",
        &out[out.len().saturating_sub(300)..]
    );
}

#[test]
fn a_log_larger_than_the_read_limit_is_cut_with_advice_not_an_error() {
    let f = fixture();
    git(f.path(), &["commit", "-q", "--allow-empty", "-m", &"long subject ".repeat(15)]);
    let files: String = (0..3000).map(|i| format!("f{i}\n")).collect();
    for i in 0..3000 {
        write(f.path(), &format!("many/file{i:04}.txt"), &files[..1]);
    }
    git(f.path(), &["add", "."]);
    git(f.path(), &["commit", "-q", "-m", "many files"]);
    let out = ok(run_in(f.path(), "log", &["--files", "--max", "5", "--max-bytes", "1000"]));
    assert!(out.contains("many files") && out.contains("truncated"), "{out}");
    assert!(out.contains("git printed more than 6096 bytes") && out.contains("--path"), "{out}");
}

#[test]
fn commands_outside_a_repository_fail_clearly() {
    let dir = tempfile::tempdir().unwrap();
    let err = fail(run_in(dir.path(), "log", &[]));
    assert!(err.contains("not inside a git work tree"), "{err}");
    assert!(fail(run(&["bogus"])).contains("unknown command"));
}

#[test]
fn output_is_bounded() {
    let f = fixture();
    let big: String = (0..5000).map(|i| format!("needle line {i}\n")).collect();
    write(f.path(), "big.txt", &big);
    git(f.path(), &["add", "."]);
    git(f.path(), &["commit", "-q", "-m", "big"]);
    let out = ok(run_in(f.path(), "show", &["big.txt", "--end", "2000", "--max-bytes", "2000"]));
    assert!(out.len() < 2300 && out.contains("truncated"), "{}", out.len());
    let found = ok(run_in(f.path(), "search", &["needle", "--max", "1000", "--max-bytes", "3000"]));
    assert!(found.len() < 3300 && found.contains("truncated"), "{}", found.len());
}

#[test]
fn the_untidy_fixture_would_rewrite_the_index_under_a_plain_git_status() {
    // Control for the read-only test above: without the no-optional-locks flag, git itself refreshes the index.
    let f = fixture();
    untidy(&f);
    let index = f.path().join(".git/index");
    let before = std::fs::metadata(&index).unwrap().modified().unwrap();
    git(f.path(), &["status", "--porcelain"]);
    assert_ne!(std::fs::metadata(&index).unwrap().modified().unwrap(), before, "the fixture cannot detect index refreshes");
}
