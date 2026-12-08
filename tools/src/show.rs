//! `show`: numbered lines of a file in the work tree or at a commit.

use crate::args::{Args, Spec};
use crate::git::{clean_path, Repo};
use crate::output::{clip, Out, DEFAULT_MAX_BYTES, HARD_MAX_BYTES};
use crate::rules::{unquoted_values_file, Redactor};
use std::path::Path;

pub const SPEC: Spec = Spec { values: &["repo", "rev", "path", "start", "end", "max-bytes"], flags: &[] };
const MAX_FILE: usize = 8 * 1024 * 1024;
const MAX_LINES: usize = 2000;

fn read_worktree(repo: &Repo, path: &str) -> Result<Vec<u8>, String> {
    if path == ".git" || path.starts_with(".git/") {
        return Err("the .git directory is not readable through this command".into());
    }
    let full = repo.root.join(path);
    let real = full.canonicalize().map_err(|_| format!("{path}: no such file in the work tree"))?;
    if !real.starts_with(&repo.root) {
        return Err(format!("{path} resolves outside the repository"));
    }
    if real.starts_with(repo.root.join(".git")) {
        return Err("the .git directory is not readable through this command".into());
    }
    let meta = std::fs::metadata(&real).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err(format!("{path} is not a regular file"));
    }
    if meta.len() as usize > MAX_FILE {
        return Err(format!("{path} is larger than {} MB", MAX_FILE / 1_000_000));
    }
    std::fs::read(Path::new(&real)).map_err(|e| e.to_string())
}

fn read_rev(repo: &Repo, hash: &str, path: &str) -> Result<Vec<u8>, String> {
    let object = format!("{hash}:{path}");
    let kind = repo.run(&["cat-file", "-t", &object], 256)?;
    if kind.code != 0 {
        return Err(format!("{path}: not found at {}", repo.short(hash)));
    }
    if kind.text().trim() != "blob" {
        return Err(format!("{path} is not a file at {}", repo.short(hash)));
    }
    let size = repo.run_ok(&["cat-file", "-s", &object], 256)?;
    if size.text().trim().parse::<usize>().unwrap_or(usize::MAX) > MAX_FILE {
        return Err(format!("{path} is larger than {} MB", MAX_FILE / 1_000_000));
    }
    Ok(repo.run_ok(&["cat-file", "blob", &object], MAX_FILE + 1)?.stdout)
}

pub fn run(argv: &[String]) -> Result<String, String> {
    let args = Args::parse(&SPEC, argv)?;
    let repo = Repo::open(args.value("repo"))?;
    let raw = args.value("path").map(str::to_string).or_else(|| args.positional.first().cloned()).ok_or("show needs a path")?;
    let path = clean_path(&repo.root, &raw)?;
    let start = args.number("start", 1, 1, usize::MAX / 2)?;
    let end = args.number("end", start + 399, start, usize::MAX / 2)?;
    let end = end.min(start + MAX_LINES - 1);
    let cap = args.number("max-bytes", DEFAULT_MAX_BYTES, 1000, HARD_MAX_BYTES)?;
    let (label, bytes) = match args.value("rev") {
        Some(rev) => {
            let hash = repo.commit(rev)?;
            (format!("{path} at {rev} ({})", repo.short(&hash)), read_rev(&repo, &hash, &path)?)
        }
        None => (format!("{path} in the work tree"), read_worktree(&repo, &path)?),
    };
    if bytes.iter().take(8000).any(|b| *b == 0) {
        return Err(format!("{path} looks like a binary file"));
    }
    let text = String::from_utf8_lossy(&bytes);
    let lines: Vec<&str> = text.lines().collect();
    let mut out = Out::new(cap);
    if start > lines.len() {
        return Err(format!("{path} has only {} lines", lines.len()));
    }
    let last = end.min(lines.len());
    out.line(&format!("{label}, lines {start}-{last} of {}", lines.len()));
    let unquoted = unquoted_values_file(&path);
    // The lines before the range are read too, so a key that began above it is still recognised.
    let mut redactor = Redactor::default();
    let masked: Vec<String> = lines[..last].iter().map(|line| redactor.line(line, unquoted)).collect();
    for (offset, line) in masked[start - 1..].iter().enumerate() {
        let shown = clip(line, 2000);
        if !out.line(&format!("{:>6}\t{shown}", start + offset)) {
            break;
        }
    }
    if last < lines.len() {
        out.line(&format!("... {} more lines; continue with --start {}", lines.len() - last, last + 1));
    }
    Ok(out.finish())
}
