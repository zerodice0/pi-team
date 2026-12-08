//! `log`: commit history, optionally limited to paths.

use crate::args::{Args, Spec};
use crate::git::{literal_pathspec, Repo};
use crate::output::{clip, Out, DEFAULT_MAX_BYTES, HARD_MAX_BYTES};
use crate::rules::redact;

pub const SPEC: Spec = Spec { values: &["repo", "rev", "path", "max", "max-bytes", "author", "grep"], flags: &["files"] };

pub fn run(argv: &[String]) -> Result<String, String> {
    let args = Args::parse(&SPEC, argv)?;
    let repo = Repo::open(args.value("repo"))?;
    let max = args.number("max", 20, 1, 500)?;
    let cap = args.number("max-bytes", DEFAULT_MAX_BYTES, 1000, HARD_MAX_BYTES)?;
    let rev = repo.commit(args.value("rev").unwrap_or("HEAD"))?;
    let limit = format!("--max-count={max}");
    let mut git: Vec<String> =
        ["log", "--no-color", "--no-ext-diff", "--no-textconv", "-M", "--date=short", "--format=%x1e%h%x1f%ad%x1f%an%x1f%s"]
            .iter()
            .map(|s| s.to_string())
            .collect();
    git.push(limit);
    if args.flag("files") {
        git.push("--name-status".into());
    }
    if let Some(author) = args.value("author") {
        git.push(format!("--author={author}"));
    }
    if let Some(grep) = args.value("grep") {
        git.push(format!("--grep={grep}"));
        git.push("--regexp-ignore-case".into());
    }
    git.push(rev.clone());
    git.push("--".into());
    for path in args.all("path") {
        git.push(literal_pathspec(path));
    }
    let refs: Vec<&str> = git.iter().map(String::as_str).collect();
    let read_limit = cap * 2 + 4096;
    let result = repo.run_partial(&refs, read_limit)?;
    let text = result.text_whole_lines();
    let mut out = Out::new(cap);
    if result.truncated {
        out.hint(&format!(
            "git printed more than {read_limit} bytes; lower --max, add --path/--author/--grep, drop --files, or raise --max-bytes (up to {HARD_MAX_BYTES})"
        ));
    }
    let paths = args.all("path");
    out.line(&format!(
        "log from {}{}",
        repo.short(&rev),
        if paths.is_empty() { String::new() } else { format!(" for {}", paths.join(", ")) }
    ));
    let mut count = 0;
    for record in text.split('\u{1e}').filter(|r| !r.trim().is_empty()) {
        let mut lines = record.lines();
        let head = lines.next().unwrap_or("");
        let parts: Vec<&str> = head.splitn(4, '\u{1f}').collect();
        if parts.len() < 4 {
            continue;
        }
        count += 1;
        if !out.line(&format!("{} {} {} {}", parts[0], parts[1], clip(parts[2], 30), clip(&redact(parts[3]), 200))) {
            break;
        }
        for file in lines.filter(|l| !l.trim().is_empty()) {
            if !out.line(&format!("    {file}")) {
                break;
            }
        }
    }
    if result.truncated {
        out.truncated = true;
    }
    if count == 0 && !result.truncated {
        out.line("no commits");
    } else if count >= max {
        out.line(&format!("(showing the newest {max}; raise --max for more)"));
    }
    Ok(out.finish())
}
