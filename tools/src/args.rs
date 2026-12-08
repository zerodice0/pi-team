//! A small option parser: `--name value`, `--name=value`, repeatable values and boolean flags.

use std::collections::{HashMap, HashSet};

pub struct Spec {
    pub values: &'static [&'static str],
    pub flags: &'static [&'static str],
}

#[derive(Default, Debug)]
pub struct Args {
    values: HashMap<String, Vec<String>>,
    flags: HashSet<String>,
    pub positional: Vec<String>,
}

impl Args {
    pub fn parse(spec: &Spec, input: &[String]) -> Result<Args, String> {
        let mut args = Args::default();
        let mut index = 0;
        while index < input.len() {
            let item = &input[index];
            index += 1;
            if item == "--" {
                args.positional.extend(input[index..].iter().cloned());
                break;
            }
            let Some(name) = item.strip_prefix("--") else {
                args.positional.push(item.clone());
                continue;
            };
            let (name, inline) = match name.split_once('=') {
                Some((n, v)) => (n, Some(v.to_string())),
                None => (name, None),
            };
            if spec.flags.contains(&name) {
                if inline.is_some() {
                    return Err(format!("--{name} does not take a value"));
                }
                args.flags.insert(name.to_string());
            } else if spec.values.contains(&name) {
                let value = match inline {
                    Some(v) => v,
                    None => {
                        let next = input.get(index).ok_or_else(|| format!("--{name} needs a value"))?;
                        index += 1;
                        next.clone()
                    }
                };
                args.values.entry(name.to_string()).or_default().push(value);
            } else {
                return Err(format!("unknown option --{name}"));
            }
        }
        Ok(args)
    }

    pub fn value(&self, name: &str) -> Option<&str> {
        self.values.get(name).and_then(|v| v.last()).map(String::as_str)
    }

    pub fn all(&self, name: &str) -> Vec<&str> {
        self.values.get(name).map(|v| v.iter().map(String::as_str).collect()).unwrap_or_default()
    }

    pub fn flag(&self, name: &str) -> bool {
        self.flags.contains(name)
    }

    pub fn number(&self, name: &str, default: usize, min: usize, max: usize) -> Result<usize, String> {
        match self.value(name) {
            None => Ok(default),
            Some(text) => {
                let n: usize = text.parse().map_err(|_| format!("--{name} must be a whole number"))?;
                if n < min || n > max {
                    return Err(format!("--{name} must be between {min} and {max}"));
                }
                Ok(n)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SPEC: Spec = Spec { values: &["path", "max"], flags: &["json"] };
    fn parse(items: &[&str]) -> Result<Args, String> {
        Args::parse(&SPEC, &items.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn parses_values_flags_and_positionals() {
        let a = parse(&["--path", "a", "--path=b", "--json", "rest", "--", "--max"]).unwrap();
        assert_eq!(a.all("path"), vec!["a", "b"]);
        assert!(a.flag("json"));
        assert_eq!(a.positional, vec!["rest", "--max"]);
    }

    #[test]
    fn rejects_unknown_and_missing_values() {
        assert!(parse(&["--nope"]).is_err());
        assert!(parse(&["--path"]).is_err());
        assert!(parse(&["--json=1"]).is_err());
    }

    #[test]
    fn numbers_are_bounded() {
        let a = parse(&["--max", "500"]).unwrap();
        assert!(a.number("max", 10, 1, 100).is_err());
        assert_eq!(a.number("max", 10, 1, 1000).unwrap(), 500);
        assert_eq!(parse(&[]).unwrap().number("max", 10, 1, 100).unwrap(), 10);
    }
}
