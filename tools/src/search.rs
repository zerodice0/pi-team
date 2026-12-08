//! `search`: regex search over tracked files, optionally at a given commit.

use crate::args::{Args, Spec};
use crate::git::{glob_pathspec, literal_pathspec, Repo};
use crate::output::{clip, Out, DEFAULT_MAX_BYTES, HARD_MAX_BYTES};
use crate::rules::redact;

pub const SPEC: Spec = Spec { values: &["repo", "rev", "glob", "path", "max", "max-bytes", "pattern"], flags: &["ignore-case", "fixed"] };

pub fn run(argv: &[String]) -> Result<String, String> {
    let args = Args::parse(&SPEC, argv)?;
    let repo = Repo::open(args.value("repo"))?;
    let pattern = args.value("pattern").map(str::to_string).or_else(|| args.positional.first().cloned()).ok_or("search needs a pattern")?;
    if pattern.is_empty() || pattern.contains('\0') {
        return Err("empty or invalid pattern".into());
    }
    let max = args.number("max", 50, 1, 1000)?;
    let cap = args.number("max-bytes", DEFAULT_MAX_BYTES, 1000, HARD_MAX_BYTES)?;
    let rev = match args.value("rev") {
        Some(r) => Some((r.to_string(), repo.commit(r)?)),
        None => None,
    };
    let mut git: Vec<String> =
        vec!["grep".into(), "-n".into(), "-I".into(), "--no-color".into(), "--no-recurse-submodules".into(), "--no-column".into()];
    git.push(if args.flag("fixed") { "-F" } else { "-E" }.into());
    if args.flag("ignore-case") {
        git.push("-i".into());
    }
    git.extend(["-e".into(), pattern.clone()]);
    if let Some((_, hash)) = &rev {
        git.push(hash.clone());
    }
    git.push("--".into());
    for glob in args.all("glob") {
        git.push(glob_pathspec(glob));
    }
    for path in args.all("path") {
        git.push(literal_pathspec(path));
    }
    let refs: Vec<&str> = git.iter().map(String::as_str).collect();
    let out = repo.run(&refs, max * 1200 + 4096)?;
    if out.code > 1 {
        return Err(format!("git grep failed: {}", out.stderr.trim()));
    }
    let prefix = rev.as_ref().map(|(_, h)| format!("{h}:"));
    let lines: Vec<String> =
        out.text().lines().map(|l| prefix.as_deref().and_then(|p| l.strip_prefix(p)).unwrap_or(l).to_string()).collect();
    let total_known = !out.truncated;
    let mut text = Out::new(cap);
    let at = rev.as_ref().map(|(r, h)| format!("{r} ({})", repo.short(h))).unwrap_or_else(|| "work tree".into());
    text.line(&format!("search /{pattern}/ in tracked files at {at}"));
    if lines.is_empty() {
        text.line("no matches");
        return Ok(text.finish());
    }
    for line in lines.iter().take(max) {
        if !text.line(&clip(&redact(line), 300)) {
            break;
        }
    }
    if lines.len() > max || !total_known {
        text.line(&format!("... more matches exist than the {max} shown; narrow with --glob/--path or raise --max"));
    } else {
        text.line(&format!("{} matches", lines.len()));
    }
    Ok(text.finish())
}
