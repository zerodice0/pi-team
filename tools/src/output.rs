//! Bounded text output.

pub const DEFAULT_MAX_BYTES: usize = 60_000;
pub const HARD_MAX_BYTES: usize = 400_000;

pub struct Out {
    buf: String,
    cap: usize,
    pub truncated: bool,
}

impl Out {
    pub fn new(cap: usize) -> Out {
        Out { buf: String::new(), cap, truncated: false }
    }

    /// Adds a line. Returns false once the cap is reached, so callers can stop producing.
    pub fn line(&mut self, text: &str) -> bool {
        if self.truncated {
            return false;
        }
        if self.buf.len() + text.len() + 1 > self.cap {
            self.truncated = true;
            return false;
        }
        self.buf.push_str(text);
        self.buf.push('\n');
        true
    }

    pub fn finish(mut self) -> String {
        if self.truncated {
            self.buf.push_str(&format!("[output truncated at {} bytes; narrow the query or raise --max-bytes]\n", self.cap));
        }
        self.buf
    }
}

/// Cuts a line to `max` characters.
pub fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let cut: String = text.chars().take(max).collect();
    format!("{cut}…")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stops_at_the_cap_and_says_so() {
        let mut out = Out::new(10);
        assert!(out.line("12345"));
        assert!(!out.line("123456"));
        assert!(out.finish().contains("truncated"));
    }

    #[test]
    fn clips_by_characters() {
        assert_eq!(clip("가나다라", 2), "가나…");
        assert_eq!(clip("ab", 5), "ab");
    }
}
