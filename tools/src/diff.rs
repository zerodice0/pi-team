//! `diff`: changed files, statistics and the patch between two commits.

use crate::args::{Args, Spec};
use crate::git::{literal_pathspec, Repo};
use crate::output::{clip, Out, DEFAULT_MAX_BYTES, HARD_MAX_BYTES};
use crate::rules::{unquoted_values_file, Redactor};

pub const SPEC: Spec =
    Spec { values: &["repo", "range", "base", "target", "path", "context", "max-bytes", "max-files"], flags: &["stat-only"] };

/// Splits `<base>..<target>`; `<base>...<target>` is kept as one three-dot argument.
fn endpoints(args: &Args) -> Result<(String, String, bool), String> {
    if let Some(range) = args.value("range").map(str::to_string).or_else(|| args.positional.first().cloned()) {
        if let Some((a, b)) = range.split_once("...") {
            return Ok((a.into(), b.into(), true));
        }
        if let Some((a, b)) = range.split_once("..") {
            return Ok((a.into(), b.into(), false));
        }
        return Ok((range, "HEAD".into(), false));
    }
    let base = args.value("base").ok_or("diff needs --range <base>..<target> or --base")?;
    Ok((base.into(), args.value("target").unwrap_or("HEAD").into(), false))
}

pub fn run(argv: &[String]) -> Result<String, String> {
    let args = Args::parse(&SPEC, argv)?;
    let repo = Repo::open(args.value("repo"))?;
    let (base, target, three_dot) = endpoints(&args)?;
    let (base_hash, target_hash) = (repo.commit(&base)?, repo.commit(&target)?);
    let context = args.number("context", 3, 0, 30)?.to_string();
    let cap = args.number("max-bytes", DEFAULT_MAX_BYTES, 1000, HARD_MAX_BYTES)?;
    let max_files = args.number("max-files", 200, 1, 5000)?;
    let paths: Vec<String> = args.all("path").into_iter().map(literal_pathspec).collect();
    let spec = if three_dot { format!("{base_hash}...{target_hash}") } else { format!("{base_hash}..{target_hash}") };

    // `git diff A..B` and `git diff A B` are the same; the single range argument also covers `A...B`.
    let common = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-M"];
    let mut status_args: Vec<&str> = common.to_vec();
    status_args.extend(["--name-status", "-z", &spec, "--"]);
    status_args.extend(paths.iter().map(String::as_str));
    let status = repo.run_ok(&status_args, 8 * 1024 * 1024)?;
    let mut numstat_args: Vec<&str> = common.to_vec();
    numstat_args.extend(["--numstat", &spec, "--"]);
    numstat_args.extend(paths.iter().map(String::as_str));
    let numstat = repo.run_ok(&numstat_args, 8 * 1024 * 1024)?;

    // name-status -z: "<S>\0<path>\0" or "<R>\0<old>\0<new>\0"
    let tokens: Vec<String> = status.stdout.split(|b| *b == 0).map(|t| String::from_utf8_lossy(t).into_owned()).collect();
    let mut files: Vec<(String, String)> = Vec::new();
    let mut i = 0;
    while i < tokens.len() && !tokens[i].is_empty() {
        let code = tokens[i].clone();
        if code.starts_with('R') || code.starts_with('C') {
            files.push((
                code.clone(),
                format!("{} -> {}", tokens.get(i + 1).cloned().unwrap_or_default(), tokens.get(i + 2).cloned().unwrap_or_default()),
            ));
            i += 3;
        } else {
            files.push((code.clone(), tokens.get(i + 1).cloned().unwrap_or_default()));
            i += 2;
        }
    }
    let counts: Vec<(String, String)> = numstat
        .text()
        .lines()
        .filter_map(|l| {
            let mut p = l.splitn(3, '\t');
            Some((p.next()?.to_string(), p.next()?.to_string()))
        })
        .collect();
    let added: usize = counts.iter().filter_map(|(a, _)| a.parse::<usize>().ok()).sum();
    let removed: usize = counts.iter().filter_map(|(_, d)| d.parse::<usize>().ok()).sum();

    let mut out = Out::new(cap);
    out.line(&format!(
        "diff {}{}{} in {}: {} files changed, +{added} -{removed}",
        repo.short(&base_hash),
        if three_dot { "..." } else { ".." },
        repo.short(&target_hash),
        repo.root.display(),
        files.len()
    ));
    for (index, (code, path)) in files.iter().enumerate() {
        if index >= max_files {
            out.line(&format!("... {} more files", files.len() - max_files));
            break;
        }
        let (a, d) = counts.get(index).cloned().unwrap_or(("?".into(), "?".into()));
        let change = if a == "-" { "binary".to_string() } else { format!("+{a} -{d}") };
        out.line(&format!("{code:<4} {change:<14} {path}"));
    }
    if args.flag("stat-only") {
        return Ok(out.finish());
    }
    out.line("");
    let unified = format!("--unified={context}");
    let mut patch_args: Vec<&str> = common.to_vec();
    patch_args.extend([unified.as_str(), &spec, "--"]);
    patch_args.extend(paths.iter().map(String::as_str));
    // A patch larger than the read limit is shown up to the cap instead of failing.
    let read_limit = cap * 2 + 4096;
    let patch = repo.run_partial(&patch_args, read_limit)?;
    let size = if patch.truncated {
        format!("the full patch is larger than {read_limit} bytes")
    } else {
        format!("the full patch is {} bytes", patch.stdout.len())
    };
    out.hint(&format!(
        "{size}; narrow with --path <file> (repeatable), use --stat-only for the file list, lower --context, or raise --max-bytes (up to {HARD_MAX_BYTES})"
    ));
    let mut redactor = Redactor::default();
    let mut unquoted = false;
    let mut finished = true;
    for line in patch.text_whole_lines().lines() {
        if let Some(header) = line.strip_prefix("diff --git ") {
            redactor = Redactor::default();
            unquoted = header.rsplit_once(" b/").is_some_and(|(_, path)| unquoted_values_file(path));
        }
        // The first character of a patch line is the diff marker, not part of the file's text.
        let (marker, text) = line.split_at(line.chars().next().filter(|c| matches!(c, '+' | '-' | ' ')).map_or(0, char::len_utf8));
        if !out.line(&clip(&format!("{marker}{}", redactor.line(text, unquoted)), 1000)) {
            finished = false;
            break;
        }
    }
    if finished && patch.truncated {
        out.truncated = true;
    }
    Ok(out.finish())
}
