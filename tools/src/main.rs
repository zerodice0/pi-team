//! pi-team-tools: read-only repository review commands and pi-team operations commands.

mod args;
mod audit;
mod diff;
mod git;
mod hosts;
mod log;
mod output;
mod proc;
mod rules;
mod scan;
mod search;
mod show;
mod stats;
mod test_run;

const USAGE: &str = "usage: pi-team-tools <command> [options]

Review commands (read-only; never write to the repository):
  search <regex> [--rev R] [--glob G]... [--path P]... [--max N] [--ignore-case] [--fixed]
  show   <path> [--rev R] [--start N] [--end N]
  diff   <base>..<target> [--path P]... [--stat-only] [--context N]
  log    [--rev R] [--path P]... [--max N] [--files] [--author A] [--grep G]
  scan   [--rev R | --range base..target] [--glob G]... [--kind all|secrets|risks] [--max N]
  audit  [--rev R] [--only cargo|npm] [--json]
  Every review command takes --repo DIR (default: the current directory) and --max-bytes N.

Operations commands:
  test   [--suite node|rpc|all] [--file F]... [--name PATTERN] [--cli PATH] [--case C]... [--timeout S] [--json]
  stats  [--dir D] [--since YYYY-MM-DD] [--role R] [--json]
  hosts  [HOST...] [--no-local] [--timeout S] [--json]";

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let Some((command, rest)) = argv.split_first() else {
        eprintln!("{USAGE}");
        std::process::exit(2);
    };
    let result: Result<(String, bool), String> = match command.as_str() {
        "search" => search::run(rest).map(|t| (t, true)),
        "show" => show::run(rest).map(|t| (t, true)),
        "diff" => diff::run(rest).map(|t| (t, true)),
        "log" => log::run(rest).map(|t| (t, true)),
        "scan" => scan::run(rest).map(|t| (t, true)),
        "audit" => audit::run(rest).map(|t| (t, true)),
        "test" => test_run::run(rest),
        "stats" => stats::run(rest).map(|t| (t, true)),
        "hosts" => hosts::run(rest).map(|t| (t, true)),
        "help" | "--help" | "-h" => {
            println!("{USAGE}");
            return;
        }
        other => Err(format!("unknown command {other:?}\n{USAGE}")),
    };
    match result {
        Ok((text, ok)) => {
            print!("{text}");
            std::process::exit(if ok { 0 } else { 1 });
        }
        Err(message) => {
            eprintln!("error: {message}");
            std::process::exit(2);
        }
    }
}
