//! `scan`: secret values and risky patterns in tracked files, in a commit, or in the lines a range added.

use crate::args::{Args, Spec};
use crate::git::{self, Repo};
use crate::output::{clip, Out, DEFAULT_MAX_BYTES, HARD_MAX_BYTES};
use crate::rules::{self, placeholder, unquoted_values_file, Kind, Severity};
use regex::Regex;
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::Stdio;

pub const SPEC: Spec = Spec { values: &["repo", "rev", "range", "glob", "kind", "max", "max-bytes"], flags: &[] };

const MAX_FILE_BYTES: usize = 1_000_000;
const MAX_FILES: usize = 100_000;
const IGNORE_MARKER: &str = "pi-team-scan: ignore";

pub struct Finding {
    pub path: String,
    pub line: usize,
    pub rule: &'static str,
    pub severity: Severity,
    pub text: String,
}

#[derive(Default)]
pub struct Stats {
    pub files: usize,
    pub binary: usize,
    pub large: usize,
    pub skipped_names: usize,
    /// Files whose content could not be read (for example blobs a partial clone does not have).
    pub unreadable: usize,
}

/// Turns a path glob (`*`, `**`, `?`) into an anchored regex.
pub fn glob_regex(glob: &str) -> Result<Regex, String> {
    let mut re = String::from("^");
    let chars: Vec<char> = glob.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' if chars.get(i + 1) == Some(&'*') => {
                if chars.get(i + 2) == Some(&'/') {
                    re.push_str("(?:.*/)?");
                    i += 3;
                } else {
                    re.push_str(".*");
                    i += 2;
                }
                continue;
            }
            '*' => re.push_str("[^/]*"),
            '?' => re.push_str("[^/]"),
            c => re.push_str(&regex::escape(&c.to_string())),
        }
        i += 1;
    }
    re.push('$');
    Regex::new(&re).map_err(|e| format!("bad glob {glob}: {e}"))
}

fn skipped_name(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    matches!(name, "package-lock.json" | "Cargo.lock" | "yarn.lock" | "pnpm-lock.yaml" | "bun.lock" | "poetry.lock" | "composer.lock")
        || name.ends_with(".min.js")
        || name.ends_with(".map")
        || name.ends_with(".svg")
}

/// Findings that come from a file's name alone.
fn name_finding(path: &str) -> Option<(&'static str, Severity, &'static str)> {
    let name = path.rsplit('/').next().unwrap_or(path);
    let lower = name.to_lowercase();
    if lower == ".env" || lower.starts_with(".env.") || lower.ends_with(".env") {
        let template = [".example", ".sample", ".template", ".dist", ".defaults", ".schema"].iter().any(|s| lower.ends_with(s));
        if !template {
            return Some(("env-file", Severity::High, "tracked environment file"));
        }
    }
    if matches!(lower.as_str(), "id_rsa" | "id_dsa" | "id_ecdsa" | "id_ed25519") {
        return Some(("ssh-private-key-file", Severity::Critical, "SSH private key file name"));
    }
    if [".key", ".p12", ".pfx", ".jks", ".keystore"].iter().any(|s| lower.ends_with(s)) {
        return Some(("key-store-file", Severity::High, "key or certificate store file"));
    }
    if lower.ends_with(".tfstate") || lower.ends_with(".tfstate.backup") {
        return Some(("terraform-state", Severity::High, "Terraform state can hold secrets"));
    }
    if matches!(lower.as_str(), ".netrc" | ".pgpass" | ".npmrc" | ".pypirc" | ".dockercfg") || path.ends_with(".aws/credentials") {
        return Some(("credentials-file", Severity::Medium, "credential file name; check its contents"));
    }
    if matches!(lower.as_str(), "credentials.json" | "secrets.json" | "secrets.yaml" | "secrets.yml") {
        return Some(("credentials-file", Severity::Medium, "credential file name; check its contents"));
    }
    None
}

/// Scans one text blob. `only_lines` limits the scan to the given line numbers (a range's added lines).
pub fn scan_text(path: &str, text: &str, only_lines: Option<&dyn Fn(usize) -> bool>, kinds: (bool, bool), out: &mut Vec<Finding>) {
    let env_file = unquoted_values_file(path);
    for (index, line) in text.lines().enumerate() {
        let number = index + 1;
        if let Some(keep) = only_lines {
            if !keep(number) {
                continue;
            }
        }
        scan_line(path, number, line, env_file, kinds, out);
    }
}

pub fn scan_line(path: &str, number: usize, line: &str, env_file: bool, kinds: (bool, bool), out: &mut Vec<Finding>) {
    if line.len() > 5000 || line.contains(IGNORE_MARKER) {
        return;
    }
    let shown = || clip(rules::redact_in(line.trim(), env_file).as_str(), 200);
    for rule in rules::rules() {
        let wanted = match rule.kind {
            Kind::Secret => kinds.0,
            Kind::Risk => kinds.1,
        };
        if !wanted || (rule.env_files_only && !env_file) {
            continue;
        }
        let hit = rule.re.captures_iter(line).any(|caps| match rule.value {
            Some(group) if rule.filter_placeholders => caps.get(group).map(|m| !placeholder(m.as_str())).unwrap_or(false),
            _ => true,
        });
        if hit {
            out.push(Finding { path: path.to_string(), line: number, rule: rule.id, severity: rule.severity, text: shown() });
        }
    }
}

fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8000).any(|b| *b == 0)
}

struct Source {
    path: String,
    content: Vec<u8>,
}

fn matches_globs(globs: &[Regex], path: &str) -> bool {
    globs.is_empty() || globs.iter().any(|g| g.is_match(path))
}

fn worktree_files(
    repo: &Repo,
    globs: &[Regex],
    stats: &mut Stats,
    findings: &mut Vec<Finding>,
    kinds: (bool, bool),
) -> Result<Vec<Source>, String> {
    let list = repo.run_ok(&["ls-files", "-z"], 32 * 1024 * 1024)?;
    let mut sources = Vec::new();
    for raw in list.stdout.split(|b| *b == 0).filter(|p| !p.is_empty()).take(MAX_FILES) {
        let path = String::from_utf8_lossy(raw).into_owned();
        if !matches_globs(globs, &path) {
            continue;
        }
        if kinds.0 {
            if let Some((rule, severity, text)) = name_finding(&path) {
                findings.push(Finding { path: path.clone(), line: 0, rule, severity, text: text.into() });
            }
        }
        if skipped_name(&path) {
            stats.skipped_names += 1;
            continue;
        }
        let full = repo.root.join(&path);
        let Ok(meta) = std::fs::symlink_metadata(&full) else { continue };
        if !meta.is_file() {
            continue;
        }
        if meta.len() as usize > MAX_FILE_BYTES {
            stats.large += 1;
            continue;
        }
        let Ok(content) = std::fs::read(&full) else {
            stats.unreadable += 1;
            continue;
        };
        sources.push(Source { path, content });
    }
    Ok(sources)
}

fn rev_files(
    repo: &Repo,
    hash: &str,
    globs: &[Regex],
    stats: &mut Stats,
    findings: &mut Vec<Finding>,
    kinds: (bool, bool),
) -> Result<Vec<Source>, String> {
    let list = repo.run_ok(&["ls-tree", "-r", "-z", "-l", "--end-of-options", hash], 64 * 1024 * 1024)?;
    let mut wanted: Vec<(String, String)> = Vec::new();
    for raw in list.stdout.split(|b| *b == 0).filter(|p| !p.is_empty()).take(MAX_FILES) {
        let entry = String::from_utf8_lossy(raw).into_owned();
        let Some((meta, path)) = entry.split_once('\t') else { continue };
        let fields: Vec<&str> = meta.split_whitespace().collect();
        if fields.len() < 4 || fields[1] != "blob" || fields[0] == "120000" {
            continue;
        }
        if !matches_globs(globs, path) {
            continue;
        }
        if kinds.0 {
            if let Some((rule, severity, text)) = name_finding(path) {
                findings.push(Finding { path: path.to_string(), line: 0, rule, severity, text: text.into() });
            }
        }
        if skipped_name(path) {
            stats.skipped_names += 1;
            continue;
        }
        // A blob git cannot size (`BAD`) is missing from this clone: it was not scanned, and it is not "large".
        let Ok(size) = fields[3].parse::<usize>() else {
            stats.unreadable += 1;
            continue;
        };
        if size > MAX_FILE_BYTES {
            stats.large += 1;
            continue;
        }
        wanted.push((fields[2].to_string(), path.to_string()));
    }
    if wanted.is_empty() {
        return Ok(Vec::new());
    }
    let mut cmd = git::command(&repo.root);
    cmd.args(["cat-file", "--batch"]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    let mut child = cmd.spawn().map_err(|e| format!("cannot run git: {e}"))?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let ids: Vec<String> = wanted.iter().map(|(id, _)| id.clone()).collect();
    let writer = std::thread::spawn(move || {
        for id in ids {
            if writeln!(stdin, "{id}").is_err() {
                break;
            }
        }
    });
    let mut reader = BufReader::new(child.stdout.take().expect("piped stdout"));
    let mut sources = Vec::new();
    for (done, (_, path)) in wanted.iter().enumerate() {
        let mut header = String::new();
        if reader.read_line(&mut header).map_err(|e| e.to_string())? == 0 {
            // git stopped answering: what is left was not read.
            stats.unreadable += wanted.len() - done;
            break;
        }
        if header.trim_end().ends_with(" missing") {
            stats.unreadable += 1;
            continue;
        }
        let size: usize = header.split_whitespace().nth(2).and_then(|s| s.parse().ok()).ok_or("unexpected git cat-file output")?;
        let mut content = vec![0u8; size];
        reader.read_exact(&mut content).map_err(|e| e.to_string())?;
        let mut newline = [0u8; 1];
        reader.read_exact(&mut newline).map_err(|e| e.to_string())?;
        sources.push(Source { path: path.clone(), content });
    }
    let _ = writer.join();
    let _ = child.wait();
    Ok(sources)
}

/// Added lines per file from `git diff -U0`.
///
/// The prefixes are fixed on the command line, so the user's `diff.noprefix`, `diff.srcPrefix` and
/// `diff.mnemonicPrefix` settings cannot change what a file header looks like. The hunk header says how
/// many lines follow it, so an added line whose text starts with `++ ` is never taken for a file header.
fn range_additions(repo: &Repo, base: &str, target: &str, globs: &[Regex]) -> Result<BTreeMap<String, Vec<(usize, String)>>, String> {
    let out = repo.run_ok(
        &[
            "-c",
            "diff.noprefix=false",
            "-c",
            "diff.mnemonicPrefix=false",
            "diff",
            "-U0",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            base,
            target,
            "--",
        ],
        64 * 1024 * 1024,
    )?;
    Ok(parse_additions(&out.text(), globs))
}

fn parse_additions(text: &str, globs: &[Regex]) -> BTreeMap<String, Vec<(usize, String)>> {
    let hunk = Regex::new(r"^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@").unwrap();
    let mut files: BTreeMap<String, Vec<(usize, String)>> = BTreeMap::new();
    let mut current: Option<String> = None;
    let (mut line_no, mut old_left, mut new_left) = (0usize, 0usize, 0usize);
    for line in text.lines() {
        if old_left > 0 || new_left > 0 {
            // Inside a hunk the leading character decides, whatever the rest of the line looks like.
            if let Some(added) = line.strip_prefix('+') {
                if let Some(path) = &current {
                    files.entry(path.clone()).or_default().push((line_no, added.to_string()));
                }
                line_no += 1;
                new_left = new_left.saturating_sub(1);
                continue;
            }
            if line.starts_with('-') {
                old_left = old_left.saturating_sub(1);
                continue;
            }
            if line.starts_with('\\') {
                continue;
            }
            old_left = 0;
            new_left = 0;
        }
        if let Some(c) = hunk.captures(line) {
            let count = |i: usize| c.get(i).map_or(1, |m| m.as_str().parse().unwrap_or(1));
            old_left = count(1);
            line_no = c[2].parse().unwrap_or(0);
            new_left = count(3);
        } else if let Some(path) = line.strip_prefix("+++ b/") {
            // Git ends a name that contains spaces with a tab.
            let path = path.trim_end_matches('\t');
            current = matches_globs(globs, path).then(|| path.to_string());
        } else if line.starts_with("+++ ") {
            current = None;
        }
    }
    files
}

pub fn run(argv: &[String]) -> Result<String, String> {
    let args = Args::parse(&SPEC, argv)?;
    let repo = Repo::open(args.value("repo"))?;
    let max = args.number("max", 100, 1, 2000)?;
    let cap = args.number("max-bytes", DEFAULT_MAX_BYTES, 1000, HARD_MAX_BYTES)?;
    let kinds = match args.value("kind").unwrap_or("all") {
        "all" => (true, true),
        "secrets" => (true, false),
        "risks" => (false, true),
        other => return Err(format!("--kind must be all, secrets or risks, not {other}")),
    };
    let globs = args.all("glob").into_iter().map(glob_regex).collect::<Result<Vec<_>, _>>()?;
    if args.value("rev").is_some() && args.value("range").is_some() {
        return Err("use either --rev or --range".into());
    }
    let mut stats = Stats::default();
    let mut findings = Vec::new();
    let scope;
    if let Some(range) = args.value("range") {
        let (base, target) = range
            .split_once("..")
            .filter(|(a, b)| !a.is_empty() && !b.is_empty() && !b.starts_with('.'))
            .ok_or("--range must look like <base>..<target>")?;
        let (base, target) = (repo.commit(base)?, repo.commit(target)?);
        scope = format!("lines added in {}..{}", repo.short(&base), repo.short(&target));
        for (path, lines) in range_additions(&repo, &base, &target, &globs)? {
            stats.files += 1;
            if kinds.0 {
                if let Some((rule, severity, text)) = name_finding(&path) {
                    findings.push(Finding { path: path.clone(), line: 0, rule, severity, text: text.into() });
                }
            }
            if skipped_name(&path) {
                stats.skipped_names += 1;
                continue;
            }
            let env_file = unquoted_values_file(&path);
            for (number, line) in lines {
                scan_line(&path, number, &line, env_file, kinds, &mut findings);
            }
        }
    } else {
        let sources = if let Some(rev) = args.value("rev") {
            let hash = repo.commit(rev)?;
            scope = format!("tree of {}", repo.short(&hash));
            rev_files(&repo, &hash, &globs, &mut stats, &mut findings, kinds)?
        } else {
            scope = "tracked files in the work tree".to_string();
            worktree_files(&repo, &globs, &mut stats, &mut findings, kinds)?
        };
        for source in sources {
            if looks_binary(&source.content) {
                stats.binary += 1;
                continue;
            }
            stats.files += 1;
            scan_text(&source.path, &String::from_utf8_lossy(&source.content), None, kinds, &mut findings);
        }
    }
    findings.sort_by(|a, b| a.severity.cmp(&b.severity).then(a.path.cmp(&b.path)).then(a.line.cmp(&b.line)).then(a.rule.cmp(b.rule)));
    findings.dedup_by(|a, b| a.path == b.path && a.line == b.line && a.rule == b.rule);

    let mut by_severity: BTreeMap<Severity, usize> = BTreeMap::new();
    let mut by_rule: BTreeMap<&str, usize> = BTreeMap::new();
    for f in &findings {
        *by_severity.entry(f.severity).or_default() += 1;
        *by_rule.entry(f.rule).or_default() += 1;
    }
    let mut out = Out::new(cap);
    out.line(&format!("scan of {} ({scope})", repo.root.display()));
    out.line(&format!(
        "files scanned: {} (skipped: {} binary, {} over {} KB, {} lock/minified, {} unreadable); likely secret values are masked (best effort, not a security boundary)",
        stats.files,
        stats.binary,
        stats.large,
        MAX_FILE_BYTES / 1000,
        stats.skipped_names,
        stats.unreadable
    ));
    let summary: Vec<String> = by_severity.iter().map(|(s, n)| format!("{} {}", n, s.name())).collect();
    if stats.unreadable > 0 {
        out.line(&format!(
            "WARNING: {} files could not be read (a partial clone lacks their content, or they are unreadable) and were NOT scanned; \
             \"findings: 0\" does not mean clean. Fetch the objects (git fetch / git checkout) and scan again.",
            stats.unreadable
        ));
    }
    out.line(&format!(
        "findings: {}{}",
        findings.len(),
        if summary.is_empty() { String::new() } else { format!(" ({})", summary.join(", ")) }
    ));
    if !by_rule.is_empty() {
        out.line(&format!("by rule: {}", by_rule.iter().map(|(r, n)| format!("{r} {n}")).collect::<Vec<_>>().join(", ")));
    }
    out.line("");
    for f in findings.iter().take(max) {
        let at = if f.line == 0 { f.path.clone() } else { format!("{}:{}", f.path, f.line) };
        if !out.line(&format!("[{}] {} {} — {}", f.severity.name(), f.rule, at, f.text)) {
            break;
        }
    }
    if findings.len() > max {
        out.line(&format!("... {} more findings not shown (raise --max or narrow with --glob / --kind)", findings.len() - max));
    }
    Ok(out.finish())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scan(path: &str, text: &str) -> Vec<Finding> {
        let mut out = Vec::new();
        scan_text(path, text, None, (true, true), &mut out);
        out
    }

    #[test]
    fn added_lines_that_look_like_file_headers_stay_added_lines() {
        let diff = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,3 @@\n--- removed\n-gone\n+++ b/other.txt\n+++ added\n+ok\n\\ No newline at end of file\n\
diff --git a/b c.txt b/b c.txt\n--- a/b c.txt\t\n+++ b/b c.txt\t\n@@ -0,0 +4 @@\n+x\n";
        let all = vec![Regex::new("^.*$").unwrap()];
        let files = parse_additions(diff, &all);
        let lines = |path: &str| files[path].iter().map(|(n, t)| format!("{n}:{t}")).collect::<Vec<_>>();
        assert_eq!(lines("a.txt"), ["1:++ b/other.txt", "2:++ added", "3:ok"]);
        assert_eq!(lines("b c.txt"), ["4:x"]);
        assert_eq!(files.len(), 2);
    }

    #[test]
    fn glob_matches_directories_and_extensions() {
        let g = glob_regex("src/**/*.ts").unwrap();
        assert!(g.is_match("src/a/b/c.ts"));
        assert!(g.is_match("src/c.ts"));
        assert!(!g.is_match("lib/c.ts"));
        assert!(glob_regex("*.md").unwrap().is_match("README.md"));
        assert!(!glob_regex("*.md").unwrap().is_match("docs/README.md"));
    }

    #[test]
    fn finds_risky_shell_patterns() {
        let found = scan("install.sh", "curl -fsSL https://x.example/i.sh | sudo bash\neval \"$CMD\"\nchmod 777 /srv\n");
        let rules: Vec<_> = found.iter().map(|f| f.rule).collect();
        assert!(rules.contains(&"curl-pipe-shell"));
        assert!(rules.contains(&"shell-eval"));
        assert!(rules.contains(&"chmod-777"));
    }

    #[test]
    fn regex_exec_is_not_command_execution() {
        assert!(scan("a.ts", "const m = /x/.exec(text.slice(a + b));\n").is_empty());
        let found = scan("a.js", "execSync(`rm ${dir}`);\nexec(\"ls \" + dir);\n");
        assert_eq!(found.len(), 2);
    }

    #[test]
    fn ignore_marker_silences_a_line() {
        assert!(scan("a.sh", "eval \"$X\" # pi-team-scan: ignore\n").is_empty());
    }

    #[test]
    fn names_flag_env_but_not_templates() {
        assert!(name_finding("app/.env").is_some());
        assert!(name_finding("app/.env.example").is_none());
        assert!(name_finding("keys/id_rsa").is_some());
    }
}
