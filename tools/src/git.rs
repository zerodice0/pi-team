//! Running git without a shell and without writing to the repository.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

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

    /// Like `run`, but a non-zero exit is an error carrying git's message.
    pub fn run_ok(&self, args: &[&str], cap: usize) -> Result<Output, String> {
        let out = self.run(args, cap)?;
        if out.code != 0 {
            return Err(format!("git {} failed: {}", args.first().unwrap_or(&""), out.stderr.trim()));
        }
        Ok(out)
    }

    /// Resolves a revision to a full commit hash. Names that could be read as options are refused.
    pub fn commit(&self, rev: &str) -> Result<String, String> {
        check_rev(rev)?;
        let spec = format!("{rev}^{{commit}}");
        let out = self.run(&["rev-parse", "--verify", "--quiet", "--end-of-options", &spec], 4096)?;
        if out.code != 0 {
            return Err(format!("unknown revision: {rev}"));
        }
        Ok(out.text().trim().to_string())
    }

    pub fn short(&self, hash: &str) -> String {
        hash.chars().take(10).collect()
    }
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
