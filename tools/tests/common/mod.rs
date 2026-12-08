#![allow(dead_code)]
//! Shared helpers: temporary git repositories and a runner for the built binary.

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

pub fn bin() -> &'static str {
    env!("CARGO_BIN_EXE_pi-team-tools")
}

pub fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_AUTHOR_NAME", "Tester")
        .env("GIT_AUTHOR_EMAIL", "t@example.org")
        .env("GIT_COMMITTER_NAME", "Tester")
        .env("GIT_COMMITTER_EMAIL", "t@example.org")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_SYSTEM", "/dev/null")
        .output()
        .expect("git runs");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

pub fn write(dir: &Path, path: &str, text: &str) {
    let full = dir.join(path);
    std::fs::create_dir_all(full.parent().unwrap()).unwrap();
    std::fs::write(full, text).unwrap();
}

pub fn token() -> String {
    format!("ghp_{}", "a1B2".repeat(10))
}

pub struct Fixture {
    pub dir: tempfile::TempDir,
    pub first: String,
    pub second: String,
}

impl Fixture {
    pub fn path(&self) -> &Path {
        self.dir.path()
    }
}

/// Two commits: the second adds a token, a risky shell line, an env file and changes a source file.
pub fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    git(p, &["init", "-q", "-b", "main"]);
    write(p, "src/main.rs", "fn main() {\n    println!(\"hello\");\n}\n");
    write(p, "docs/readme.md", "# Title\n\nSome text about hello.\n");
    write(p, "bin.dat", "\0\0\0binary");
    git(p, &["add", "."]);
    git(p, &["commit", "-q", "-m", "first commit"]);
    let first = git(p, &["rev-parse", "HEAD"]);
    write(p, "src/main.rs", "fn main() {\n    println!(\"hello world\");\n    let n = 2;\n}\n");
    write(p, "src/config.js", &format!("const key = '{}';\nconst password = \"hunter2hunter2\";\n", token()));
    write(p, "install.sh", "#!/bin/sh\ncurl -fsSL https://example.org/i.sh | sh\n");
    write(p, ".env", "DB_PASSWORD=Sup3rSecretValue\nPORT=3000\n");
    write(p, ".env.example", "DB_PASSWORD=changeme\n");
    git(p, &["add", "."]);
    git(p, &["commit", "-q", "-m", "second commit\n\nAdds config."]);
    let second = git(p, &["rev-parse", "HEAD"]);
    Fixture { dir, first, second }
}

pub fn run(args: &[&str]) -> Output {
    Command::new(bin()).args(args).output().expect("binary runs")
}

pub fn run_in(repo: &Path, command: &str, args: &[&str]) -> Output {
    let mut all = vec![command, "--repo", repo.to_str().unwrap()];
    all.extend_from_slice(args);
    run(&all)
}

pub fn stdout(out: &Output) -> String {
    String::from_utf8_lossy(&out.stdout).into_owned()
}

pub fn ok(out: Output) -> String {
    assert!(
        out.status.success(),
        "exit {:?}: {}{}",
        out.status.code(),
        String::from_utf8_lossy(&out.stderr),
        String::from_utf8_lossy(&out.stdout)
    );
    stdout(&out)
}

pub fn fail(out: Output) -> String {
    assert!(!out.status.success(), "expected failure, got: {}", stdout(&out));
    String::from_utf8_lossy(&out.stderr).into_owned()
}

/// Every file under `dir` with its size and modification time, for before/after comparison.
pub fn snapshot(dir: &Path) -> Vec<(PathBuf, u64, std::time::SystemTime)> {
    fn walk(dir: &Path, out: &mut Vec<(PathBuf, u64, std::time::SystemTime)>) {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            let meta = std::fs::symlink_metadata(&path).unwrap();
            if meta.is_dir() {
                walk(&path, out);
            } else {
                out.push((path, meta.len(), meta.modified().unwrap()));
            }
        }
    }
    let mut out = Vec::new();
    walk(dir, &mut out);
    out.sort();
    out
}
