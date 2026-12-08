//! Secret and risky-pattern rules shared by `scan` and by the redaction applied to every command's output.

use regex::Regex;
use std::sync::OnceLock;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Secret,
    Risk,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub enum Severity {
    Critical,
    High,
    Medium,
    Low,
}

impl Severity {
    pub fn name(self) -> &'static str {
        match self {
            Severity::Critical => "critical",
            Severity::High => "high",
            Severity::Medium => "medium",
            Severity::Low => "low",
        }
    }
}

pub struct Rule {
    pub id: &'static str,
    pub kind: Kind,
    pub severity: Severity,
    pub re: Regex,
    /// Capture group holding the secret value; 0 is the whole match. `None` means nothing to hide.
    pub value: Option<usize>,
    /// Skip matches whose value looks like a placeholder or a reference to a variable.
    pub filter_placeholders: bool,
    /// Only for files such as `.env` where values are unquoted.
    pub env_files_only: bool,
}

fn rule(id: &'static str, kind: Kind, severity: Severity, pattern: &str, value: Option<usize>, filter_placeholders: bool) -> Rule {
    Rule {
        id,
        kind,
        severity,
        re: Regex::new(pattern).unwrap_or_else(|e| panic!("bad pattern for {id}: {e}")),
        value,
        filter_placeholders,
        env_files_only: false,
    }
}

pub fn rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        use Kind::*;
        use Severity::*;
        let mut env = rule(
            "env-assignment",
            Secret,
            High,
            r#"(?i)^\s*(?:export\s+)?[A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY)[A-Z0-9_]*\s*=\s*([^\s"'#$][^\s#]{7,})\s*$"#,
            Some(1),
            true,
        );
        env.env_files_only = true;
        vec![
            rule("private-key", Secret, Critical, r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----", None, false),
            rule("aws-access-key-id", Secret, High, r"\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[0-9A-Z]{16}\b", Some(0), false),
            rule(
                "aws-secret-key",
                Secret,
                Critical,
                r#"(?i)aws.{0,20}(?:secret|private).{0,20}['"]?\s*[:=]\s*['"]([A-Za-z0-9/+=]{40})['"]"#,
                Some(1),
                false,
            ),
            rule("github-token", Secret, Critical, r"\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b", Some(0), false),
            rule("gitlab-token", Secret, Critical, r"\bglpat-[A-Za-z0-9_-]{20,}", Some(0), false),
            rule("slack-token", Secret, High, r"\bxox[abprs]-[A-Za-z0-9-]{10,}", Some(0), false),
            rule("google-api-key", Secret, High, r"\bAIza[0-9A-Za-z_-]{35}\b", Some(0), false),
            rule("stripe-live-key", Secret, Critical, r"\b[sr]k_live_[0-9A-Za-z]{16,}\b", Some(0), false),
            rule("anthropic-api-key", Secret, Critical, r"\bsk-ant-[A-Za-z0-9_-]{20,}", Some(0), false),
            rule("openai-api-key", Secret, Critical, r"\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}", Some(0), false),
            rule("sendgrid-key", Secret, High, r"\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}", Some(0), false),
            rule("npm-token", Secret, Critical, r"\bnpm_[A-Za-z0-9]{36}\b", Some(0), false),
            rule("jwt", Secret, Medium, r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}", Some(0), false),
            rule(
                "url-credentials",
                Secret,
                High,
                r#"\b[a-zA-Z][a-zA-Z0-9+.-]*://[^\s:/@'"]+:([^\s:/@'"]{3,})@[^\s/'"]+"#,
                Some(1),
                true,
            ),
            rule(
                "hardcoded-password",
                Secret,
                High,
                r#"(?i)\b[\w.-]*(?:password|passwd|pwd|secret|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|private[_-]?key)[\w.-]*["']?\s*(?:[:=]|=>)\s*["']([^"'\s]{8,})["']"#,
                Some(1),
                true,
            ),
            env,
            rule("curl-pipe-shell", Risk, High, r"(?i)\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da|k|fi)?sh\b", None, false),
            rule("base64-pipe-shell", Risk, High, r"(?i)\bbase64\s+(?:-d|--decode)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da|k|fi)?sh\b", None, false),
            rule("shell-eval", Risk, Medium, r#"(?:^|[;&|({\s])eval\s+["'$\x60(]"#, None, false),
            rule("code-eval", Risk, Medium, r"\beval\s*\(", None, false),
            rule("chmod-777", Risk, Medium, r"\bchmod\s+(?:-[A-Za-z]+\s+)*0?777\b", None, false),
            rule("rm-rf-root", Risk, High, r"\brm\s+-[a-zA-Z]+\s+(?:--no-preserve-root\s+)?(?:/|~/?|\$HOME/?)(?:\s|$|\*)", None, false),
            rule(
                "tls-verification-off",
                Risk,
                Medium,
                r"(?i)NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['\x22]?0|rejectUnauthorized\s*:\s*false|\bverify\s*=\s*False\b|InsecureSkipVerify\s*:\s*true|\bcurl\s[^\n]*\s(?:-k|--insecure)\b|--no-check-certificate",
                None,
                false,
            ),
            rule(
                "shell-command-injection",
                Risk,
                Medium,
                r"\bshell\s*=\s*True\b|\bos\.system\s*\(|(?:^|[^\w.]|child_process\.|\bcp\.)(?:exec|execSync)\s*\(\s*(?:\x60[^\x60]*\$\{|[\x22'][^\x22']*[\x22']\s*\+)",
                None,
                false,
            ),
            rule("raw-html-injection", Risk, Low, r"\bdangerouslySetInnerHTML\b|\.innerHTML\s*=", None, false),
        ]
    })
}

/// True when a captured value is clearly not a real secret: a variable reference, a template slot or an
/// obvious stand-in.
pub fn placeholder(value: &str) -> bool {
    let lower = value.to_lowercase();
    if value.starts_with(['$', '{', '<', '%', '[', '('])
        || value.contains("${")
        || value.contains("{{")
        || value.contains('<')
        || value.contains('|')
    {
        return true;
    }
    const WORDS: &[&str] = &[
        "example",
        "changeme",
        "change-me",
        "change_me",
        "your_",
        "your-",
        "yourpassword",
        "xxxx",
        "placeholder",
        "redacted",
        "dummy",
        "process.env",
        "os.environ",
        "getenv",
        "****",
        "....",
        "todo",
        "fixme",
        "undefined",
        "null",
    ];
    if WORDS.iter().any(|w| lower.contains(w)) {
        return true;
    }
    let first = value.chars().next().unwrap_or(' ');
    value.chars().all(|c| c == first)
}

pub fn is_env_file(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    name == ".env" || name.starts_with(".env.") || name.ends_with(".env")
}

/// A matched secret value inside a line: byte range and rule id.
pub struct Span {
    pub start: usize,
    pub end: usize,
    pub rule: &'static str,
}

/// Byte ranges of the secret values in one line.
pub fn secret_spans(line: &str, env_file: bool) -> Vec<Span> {
    let mut spans = Vec::new();
    for rule in rules().iter().filter(|r| r.kind == Kind::Secret) {
        let Some(group) = rule.value else { continue };
        if rule.env_files_only && !env_file {
            continue;
        }
        for caps in rule.re.captures_iter(line) {
            let Some(m) = caps.get(group) else { continue };
            if rule.filter_placeholders && placeholder(m.as_str()) {
                continue;
            }
            spans.push(Span { start: m.start(), end: m.end(), rule: rule.id });
        }
    }
    spans.sort_by_key(|s| (s.start, std::cmp::Reverse(s.end)));
    spans
}

/// Replaces secret values in `line` with a marker that keeps only the rule and the length.
pub fn redact(line: &str) -> String {
    redact_in(line, false)
}

pub fn redact_in(line: &str, env_file: bool) -> String {
    let spans = secret_spans(line, env_file);
    if spans.is_empty() {
        return line.to_string();
    }
    let mut out = String::new();
    let mut at = 0;
    for span in spans {
        if span.start < at {
            continue;
        }
        out.push_str(&line[at..span.start]);
        out.push_str(&format!("[REDACTED:{} {} chars]", span.rule, line[span.start..span.end].chars().count()));
        at = span.end;
    }
    out.push_str(&line[at..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_tokens_and_keeps_the_rest() {
        let token = format!("ghp_{}", "a1B2".repeat(10));
        let masked = redact(&format!("TOKEN is {token} here"));
        assert!(!masked.contains(&token));
        assert!(masked.contains("[REDACTED:github-token 44 chars]"));
        assert!(masked.starts_with("TOKEN is "));
    }

    #[test]
    fn placeholders_are_not_secrets() {
        assert_eq!(redact(r#"password = "${DB_PASSWORD}""#), r#"password = "${DB_PASSWORD}""#);
        assert_eq!(redact(r#"api_key: "your_api_key_here""#), r#"api_key: "your_api_key_here""#);
        assert!(redact(r#"password = "hunter2hunter2""#).contains("REDACTED:hardcoded-password"));
    }

    #[test]
    fn url_password_is_hidden_user_is_not() {
        let masked = redact("postgres://admin:s3cretpass@db.example.org:5432/app");
        assert!(masked.contains("admin:[REDACTED:url-credentials 10 chars]@db"));
    }

    #[test]
    fn env_assignment_only_in_env_files() {
        let line = "DB_PASSWORD=Sup3rSecretValue";
        assert_eq!(redact_in(line, false), line);
        assert!(redact_in(line, true).contains("REDACTED:env-assignment"));
        assert!(is_env_file("config/.env.production"));
        assert!(!is_env_file("src/environment.ts"));
    }
}
