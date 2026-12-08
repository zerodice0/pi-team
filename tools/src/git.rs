//! Running git without a shell and without writing to the repository.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;

pub struct Repo {
    pub root: PathBuf,
}

pub struct Output {
    pub stdout: Vec<u8>,
    pub stderr: String,
    pub code: i32,
    /// The command printed more than the cap allowed and was stopped.
    pub truncated: bool,
}

impl Output {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }

    /// The text without a final line that the cap cut in the middle (all of it when nothing was cut).
    pub fn text_whole_lines(&self) -> String {
        let text = self.text();
        if !self.truncated {
            return text;
        }
        match text.rfind('\n') {
            Some(end) => text[..=end].to_string(),
            None => String::new(),
        }
    }
}

/// A base git command: no shell, no pager, no optional locks (so `status`-like work never refreshes the
/// index), no repository-configured programs that git would otherwise run, and no lazy fetch from the
/// remote of a partial clone.
pub fn command(dir: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.arg("--no-optional-locks")
        .arg("--no-pager")
        .args(["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.quotepath=off"])
        .args(["-c", "core.pager=cat", "-c", "gc.auto=0", "-c", "maintenance.auto=false"])
        // Showing a signature would run the configured `gpg.program`.
        .args(["-c", "log.showSignature=false"])
        .current_dir(dir)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_PAGER", "cat")
        .env("GIT_ASKPASS", "true")
        // A partial clone must not reach the network (or write objects) to answer a read-only question.
        .env("GIT_NO_LAZY_FETCH", "1")
        .env_remove("GIT_EXTERNAL_DIFF")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_OBJECT_DIRECTORY")
        .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
        .stdin(Stdio::null());
    cmd
}

/// Runs a prepared command, keeping at most `cap` bytes of standard output.
pub fn run_capped(mut cmd: Command, cap: usize) -> Result<Output, String> {
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("cannot run {:?}: {e}", cmd.get_program()))?;
    let mut err_pipe = child.stderr.take().expect("piped stderr");
    let err_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = (&mut err_pipe).take(64 * 1024).read_to_end(&mut buf);
        // Drain the rest so the child never blocks on a full pipe.
        let _ = std::io::copy(&mut err_pipe, &mut std::io::sink());
        String::from_utf8_lossy(&buf).into_owned()
    });
    let mut out = child.stdout.take().expect("piped stdout");
    let mut stdout = Vec::new();
    let mut limited = (&mut out).take(cap as u64 + 1);
    limited.read_to_end(&mut stdout).map_err(|e| e.to_string())?;
    let truncated = stdout.len() > cap;
    if truncated {
        stdout.truncate(cap);
        let _ = child.kill();
    }
    drop(out);
    let status = child.wait().map_err(|e| e.to_string())?;
    let stderr = err_thread.join().unwrap_or_default();
    Ok(Output { stdout, stderr, code: status.code().unwrap_or(-1), truncated })
}

impl Repo {
    /// Finds the work tree that contains `dir` (default: the current directory).
    pub fn open(dir: Option<&str>) -> Result<Repo, String> {
        let dir = match dir {
            Some(d) => PathBuf::from(d),
            None => std::env::current_dir().map_err(|e| e.to_string())?,
        };
        if !dir.is_dir() {
            return Err(format!("{} is not a directory", dir.display()));
        }
        let out = run_capped(
            {
                let mut c = command(&dir);
                c.args(["rev-parse", "--show-toplevel"]);
                c
            },
            4096,
        )?;
        if out.code != 0 {
            return Err(format!("{} is not inside a git work tree", dir.display()));
        }
        let root = PathBuf::from(out.text().trim());
        let root = root.canonicalize().map_err(|e| e.to_string())?;
        Ok(Repo { root })
    }

    pub fn run(&self, args: &[&str], cap: usize) -> Result<Output, String> {
        let mut cmd = command(&self.root);
        cmd.args(args);
        run_capped(cmd, cap)
    }

    /// Like `run`, but a non-zero exit is an error carrying git's message. Output over the cap is an error
    /// too: callers that need the whole output (file lists, line numbers) must not work from a part of it.
    pub fn run_ok(&self, args: &[&str], cap: usize) -> Result<Output, String> {
        let out = self.run(args, cap)?;
        if out.truncated {
            return Err(format!("git {} printed more than {cap} bytes; narrow the query", args.first().unwrap_or(&"")));
        }
        if out.code != 0 {
            return Err(format!("git {} failed: {}", args.first().unwrap_or(&""), out.stderr.trim()));
        }
        Ok(out)
    }

    /// Like `run_ok`, but output over the cap is not an error: the first `cap` bytes come back with
    /// `truncated` set, for commands whose result is only displayed.
    pub fn run_partial(&self, args: &[&str], cap: usize) -> Result<Output, String> {
        let out = self.run(args, cap)?;
        // Stopping the child at the cap leaves no exit code, so a cut-short run is not a failure.
        if !out.truncated && out.code != 0 {
            return Err(format!("git {} failed: {}", args.first().unwrap_or(&""), out.stderr.trim()));
        }
        Ok(out)
    }

    /// Resolves a revision to a full commit hash. Names that could be read as options are refused.
    pub fn commit(&self, rev: &str) -> Result<String, String> {
        check_rev(rev)?;
        self.refuse_lazy_fetch()?;
        let spec = format!("{rev}^{{commit}}");
        let out = self.run(&["rev-parse", "--verify", "--quiet", "--end-of-options", &spec], 4096)?;
        if out.code != 0 {
            return Err(format!("unknown revision: {rev}"));
        }
        Ok(out.text().trim().to_string())
    }

    /// Reading objects in a partial clone could make an old git fetch them from the remote, so those
    /// reads are refused when this git cannot be told not to.
    fn refuse_lazy_fetch(&self) -> Result<(), String> {
        static VERSION: OnceLock<String> = OnceLock::new();
        let version = VERSION.get_or_init(|| {
            Command::new("git")
                .arg("--version")
                .stdin(Stdio::null())
                .output()
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                .unwrap_or_default()
        });
        if supports_no_lazy_fetch(version) {
            return Ok(());
        }
        let promisor = self.run(&["config", "--get", "extensions.partialclone"], 4096).is_ok_and(|o| o.code == 0);
        lazy_fetch_guard(version, promisor)
    }

    pub fn short(&self, hash: &str) -> String {
        hash.chars().take(10).collect()
    }
}

/// Parses `git version 2.45.1` (also `2.39.3 (Apple Git-145)` and `2.43.0.windows.1`) into numbers.
pub fn parse_git_version(text: &str) -> Option<(u32, u32, u32)> {
    let rest = text.trim().strip_prefix("git version ").unwrap_or(text.trim());
    let mut numbers = rest.split_whitespace().next()?.split('.').map(|part| part.parse::<u32>().ok());
    let major = numbers.next()??;
    let minor = numbers.next()??;
    let patch = numbers.next().flatten().unwrap_or(0);
    Some((major, minor, patch))
}

/// `GIT_NO_LAZY_FETCH` exists from git 2.45.0. Its release notes (Documentation/RelNotes/2.45.0.txt) list
/// `git --no-lazy-fetch cmd`, the option the variable mirrors, as new, and `Documentation/git.txt` has no
/// mention of either in v2.44.0 but documents both in v2.45.0. An older git ignores the variable and
/// fetches missing objects, so an unreadable version counts as too old.
pub fn supports_no_lazy_fetch(version_text: &str) -> bool {
    parse_git_version(version_text).is_some_and(|v| v >= (2, 45, 0))
}

/// Refuses object reads in a partial clone when git cannot be kept from fetching.
pub fn lazy_fetch_guard(version_text: &str, promisor_repo: bool) -> Result<(), String> {
    if promisor_repo && !supports_no_lazy_fetch(version_text) {
        return Err(format!(
            "this repository is a partial clone and {} cannot be told not to fetch missing objects (needs git 2.45 or newer), \
             so reading revisions is refused; update git or use the work tree commands",
            if version_text.is_empty() { "the installed git" } else { version_text }
        ));
    }
    Ok(())
}

pub fn check_rev(rev: &str) -> Result<(), String> {
    if rev.is_empty() || rev.starts_with('-') || rev.len() > 256 || rev.chars().any(|c| c.is_control() || c == ' ') {
        return Err(format!("invalid revision: {rev:?}"));
    }
    Ok(())
}

/// A path inside the repository, as git spells it: relative, forward slashes, no `..`.
pub fn clean_path(root: &Path, path: &str) -> Result<String, String> {
    if path.is_empty() || path.contains('\0') {
        return Err("empty or invalid path".into());
    }
    let candidate = Path::new(path);
    let relative = if candidate.is_absolute() {
        candidate.strip_prefix(root).map_err(|_| format!("{path} is outside the repository"))?.to_path_buf()
    } else {
        candidate.to_path_buf()
    };
    let mut parts = Vec::new();
    for part in relative.components() {
        match part {
            std::path::Component::Normal(p) => parts.push(p.to_string_lossy().into_owned()),
            std::path::Component::CurDir => {}
            _ => return Err(format!("{path} must stay inside the repository")),
        }
    }
    if parts.is_empty() {
        return Err("empty path".into());
    }
    Ok(parts.join("/"))
}

pub fn literal_pathspec(path: &str) -> String {
    format!(":(literal){path}")
}

pub fn glob_pathspec(glob: &str) -> String {
    format!(":(glob){glob}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_versions_from_the_usual_spellings() {
        assert_eq!(parse_git_version("git version 2.45.1"), Some((2, 45, 1)));
        assert_eq!(parse_git_version("git version 2.39.3 (Apple Git-145)"), Some((2, 39, 3)));
        assert_eq!(parse_git_version("git version 2.43.0.windows.1"), Some((2, 43, 0)));
        assert_eq!(parse_git_version("git version 2.50"), Some((2, 50, 0)));
        assert_eq!(parse_git_version("something else"), None);
        assert_eq!(parse_git_version(""), None);
    }

    #[test]
    fn no_lazy_fetch_starts_at_2_45() {
        assert!(!supports_no_lazy_fetch("git version 2.44.0"));
        assert!(!supports_no_lazy_fetch("git version 2.39.3 (Apple Git-145)"));
        assert!(!supports_no_lazy_fetch("git version 1.99.9"));
        assert!(supports_no_lazy_fetch("git version 2.45.0"));
        assert!(supports_no_lazy_fetch("git version 2.56.1"));
        assert!(supports_no_lazy_fetch("git version 3.0.0"));
        assert!(!supports_no_lazy_fetch("garbled"));
    }

    #[test]
    fn an_old_git_is_refused_only_for_a_partial_clone() {
        let err = lazy_fetch_guard("git version 2.44.0", true).unwrap_err();
        assert!(err.contains("partial clone") && err.contains("2.45") && err.contains("2.44.0"), "{err}");
        assert!(lazy_fetch_guard("git version 2.44.0", false).is_ok());
        assert!(lazy_fetch_guard("git version 2.45.0", true).is_ok());
        assert!(lazy_fetch_guard("", true).is_err());
    }
}
