//! `stats`: usage statistics from the run records pi-team writes under `teams/stats`. Read-only.

use crate::args::{Args, Spec};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;

pub const SPEC: Spec = Spec { values: &["dir", "since", "role"], flags: &["json"] };

fn default_dir() -> PathBuf {
    let agent = std::env::var_os("PI_CODING_AGENT_DIR")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".pi/agent")));
    agent.unwrap_or_else(|| PathBuf::from(".")).join("teams").join("stats")
}

/// Days since 1970-01-01 for a civil date (proleptic Gregorian).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// `YYYY-MM-DD` (UTC midnight) or epoch milliseconds.
pub fn parse_since(text: &str) -> Result<f64, String> {
    if let Ok(ms) = text.parse::<f64>() {
        if text.len() >= 10 && !text.contains('-') {
            return Ok(ms);
        }
    }
    let parts: Vec<&str> = text.split('-').collect();
    if parts.len() == 3 {
        if let (Ok(y), Ok(m), Ok(d)) = (parts[0].parse::<i64>(), parts[1].parse::<i64>(), parts[2].parse::<i64>()) {
            if (1..=12).contains(&m) && (1..=31).contains(&d) {
                return Ok((days_from_civil(y, m, d) * 86_400_000) as f64);
            }
        }
    }
    Err("--since must be YYYY-MM-DD (UTC) or epoch milliseconds".into())
}

#[derive(Default, Clone)]
pub struct RoleStat {
    pub runs: usize,
    pub resumed: usize,
    pub states: BTreeMap<String, usize>,
    pub fresh_ms: Vec<f64>,
    pub resumed_ms: Vec<f64>,
    pub cost: f64,
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
}

fn num(v: &Value, pointer: &str) -> f64 {
    v.pointer(pointer).and_then(Value::as_f64).unwrap_or(0.0)
}

pub fn mean(values: &[f64]) -> Option<f64> {
    (!values.is_empty()).then(|| values.iter().sum::<f64>() / values.len() as f64)
}

pub fn median(values: &[f64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let mid = sorted.len() / 2;
    Some(if sorted.len() % 2 == 1 { sorted[mid] } else { (sorted[mid - 1] + sorted[mid]) / 2.0 })
}

pub fn duration(ms: Option<f64>) -> String {
    let Some(ms) = ms else { return "-".into() };
    let s = (ms / 1000.0).round() as u64;
    if s >= 3600 {
        format!("{}h{:02}m", s / 3600, s % 3600 / 60)
    } else if s >= 60 {
        format!("{}m{:02}s", s / 60, s % 60)
    } else {
        format!("{s}s")
    }
}

fn compact(n: f64) -> String {
    if n >= 1e9 {
        format!("{:.2}B", n / 1e9)
    } else if n >= 1e6 {
        format!("{:.1}M", n / 1e6)
    } else if n >= 1e3 {
        format!("{:.0}k", n / 1e3)
    } else {
        format!("{n:.0}")
    }
}

fn pct(part: usize, whole: usize) -> String {
    if whole == 0 {
        "-".into()
    } else {
        format!("{:.0}%", part as f64 * 100.0 / whole as f64)
    }
}

/// A native run's session id is its run id, `r-<base36>-<6 hex>` (RUN_ID_PATTERN in runtime/config.ts); earlier
/// backends used pi's own ids. The records carry no runtime field, so the id is the only evidence.
fn is_run_id(id: &str) -> bool {
    let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
    id.strip_prefix("r-").and_then(|rest| rest.split_once('-')).is_some_and(|(time, tail)| {
        !time.is_empty() && time.bytes().all(|b| b.is_ascii_digit() || b.is_ascii_lowercase()) && tail.len() == 6 && tail.bytes().all(hex)
    })
}

/// The rework cause identifiers the lead can record (REWORK_CAUSES in quality.ts).
const REWORK_CAUSES: [&str; 7] = [
    "requirement-mismatch",
    "implementation-defect",
    "verification-gap",
    "optional-improvement",
    "requirement-change",
    "environment",
    "brief",
];

#[derive(Default)]
pub struct Quality {
    pub delegated: usize,
    pub with_record: usize,
    pub accepted: usize,
    pub not_accepted: usize,
    pub rework: BTreeMap<String, usize>,
    /// Rework rounds the lead confirmed (sum of reworkRounds) and how many of them have a stated cause.
    pub rework_rounds: usize,
    pub rework_causes: BTreeMap<String, usize>,
    /// Coordinator outcomes are counted only for runs that are not confirmed follow-ups; a follow-up is not applicable, not unknown.
    pub rejected: usize,
    pub not_rejected: usize,
    pub follow_up: usize,
    pub candidate_rework: usize,
    pub resumed_runs: usize,
    pub reviewer_p0: usize,
    pub reviewer_p1: usize,
    /// Reviewer runs whose finding counts were read, and all reviewer runs (the difference is unknown, not zero).
    pub reviewer_runs: usize,
    pub reviewer_total: usize,
}

impl Quality {
    /// Delegated runs that carry coordinator outcomes: everything except confirmed follow-ups.
    pub fn outcome_runs(&self) -> usize {
        self.delegated - self.follow_up.min(self.delegated)
    }
}

pub struct Summary {
    pub runs: usize,
    pub teams: usize,
    pub kinds: BTreeMap<String, usize>,
    pub states: BTreeMap<String, usize>,
    pub roles: BTreeMap<String, RoleStat>,
    pub total: RoleStat,
    /// Delegated runs only: the lead's own sessions stop for other reasons, so one ratio over both says little.
    pub members: RoleStat,
    /// Member runs whose session id is a native run id; the rest come from earlier backends.
    pub native_members: usize,
    pub quality: Quality,
    pub unreadable: usize,
}

pub fn summarize(records: &[Value], since: Option<f64>, only: Option<&str>) -> Summary {
    let mut s = Summary {
        runs: 0,
        teams: 0,
        kinds: BTreeMap::new(),
        states: BTreeMap::new(),
        roles: BTreeMap::new(),
        total: RoleStat::default(),
        members: RoleStat::default(),
        native_members: 0,
        quality: Quality::default(),
        unreadable: 0,
    };
    let mut team_kind: BTreeMap<String, String> = BTreeMap::new();
    for r in records {
        let role = r.get("role").and_then(Value::as_str).unwrap_or("?").to_string();
        if only.is_some_and(|o| o != role) || since.is_some_and(|t| num(r, "/startedAt") < t) {
            continue;
        }
        s.runs += 1;
        let team = r.get("team").and_then(Value::as_str).unwrap_or("?").to_string();
        let kind = r.get("teamKind").and_then(Value::as_str).unwrap_or("unrecorded").to_string();
        team_kind
            .entry(team)
            .and_modify(|k| {
                if k == "unrecorded" {
                    *k = kind.clone()
                }
            })
            .or_insert(kind);
        let state = r.get("state").and_then(Value::as_str).unwrap_or("?").to_string();
        let resumed = r.get("resumed").and_then(Value::as_bool).unwrap_or(false);
        let ms = num(r, "/endedAt") - num(r, "/startedAt");
        let mut counted = vec![s.roles.entry(role.clone()).or_default(), &mut s.total];
        if role != "orchestrator" {
            counted.push(&mut s.members);
        }
        for stat in counted {
            stat.runs += 1;
            *stat.states.entry(state.clone()).or_default() += 1;
            // A run still working has no final end time.
            if state != "working" && ms >= 0.0 {
                if resumed {
                    stat.resumed_ms.push(ms)
                } else {
                    stat.fresh_ms.push(ms)
                }
            }
            if resumed {
                stat.resumed += 1;
            }
            stat.cost += num(r, "/cost");
            stat.input += num(r, "/tokens/input");
            stat.output += num(r, "/tokens/output");
            stat.cache_read += num(r, "/tokens/cacheRead");
            stat.cache_write += num(r, "/tokens/cacheWrite");
        }
        *s.states.entry(state).or_default() += 1;
        if role != "orchestrator" {
            s.native_members += r.get("sessionId").and_then(Value::as_str).is_some_and(is_run_id) as usize;
            let q = &mut s.quality;
            q.delegated += 1;
            q.reviewer_total += (role == "reviewer") as usize;
            if let Some(quality) = r.get("quality") {
                q.with_record += 1;
                // A confirmed follow-up has no coordinator outcomes of its own; it is not applicable rather than unknown.
                if quality.pointer("/coordinator/followUp/value").and_then(Value::as_bool) == Some(true) {
                    q.follow_up += 1;
                } else {
                    match quality.pointer("/coordinator/firstResultAccepted/value").and_then(Value::as_bool) {
                        Some(true) => q.accepted += 1,
                        Some(false) => q.not_accepted += 1,
                        None => {}
                    }
                    if let Some(n) = quality.pointer("/coordinator/reworkRounds/value").and_then(Value::as_u64) {
                        *q.rework.entry(if n >= 2 { "2+".into() } else { n.to_string() }).or_default() += 1;
                        q.rework_rounds += n as usize;
                        // One main cause per round, in no particular order. Entries beyond the confirmed rounds and
                        // identifiers this version does not know are not counted; records without causes stay unknown.
                        if let Some(causes) = quality.pointer("/coordinator/reworkCauses/value").and_then(Value::as_array) {
                            for cause in causes.iter().take(n as usize).filter_map(Value::as_str).filter(|c| REWORK_CAUSES.contains(c)) {
                                *q.rework_causes.entry(cause.to_string()).or_default() += 1;
                            }
                        }
                    }
                    match quality.pointer("/coordinator/userRejectedOrReverted/value").and_then(Value::as_bool) {
                        Some(true) => q.rejected += 1,
                        Some(false) => q.not_rejected += 1,
                        None => {}
                    }
                }
                if quality.pointer("/automatic/candidateReworkCount").and_then(Value::as_u64) == Some(1) {
                    q.candidate_rework += 1;
                }
                if quality.pointer("/automatic/resumeCount").and_then(Value::as_u64).unwrap_or(0) > 0 {
                    q.resumed_runs += 1;
                }
                if role == "reviewer" && quality.pointer("/automatic/reviewerFindings").is_some_and(Value::is_object) {
                    q.reviewer_runs += 1;
                    q.reviewer_p0 += quality.pointer("/automatic/reviewerFindings/p0").and_then(Value::as_u64).unwrap_or(0) as usize;
                    q.reviewer_p1 += quality.pointer("/automatic/reviewerFindings/p1").and_then(Value::as_u64).unwrap_or(0) as usize;
                }
            }
        }
    }
    s.teams = team_kind.len();
    for kind in team_kind.values() {
        *s.kinds.entry(kind.clone()).or_default() += 1;
    }
    s
}

pub fn load(dir: &std::path::Path) -> Result<(Vec<Value>, usize), String> {
    let entries = std::fs::read_dir(dir).map_err(|e| format!("cannot read {}: {e}", dir.display()))?;
    let mut records = Vec::new();
    let mut unreadable = 0;
    for entry in entries.filter_map(|e| e.ok()) {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        match std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
            Some(v) if v.get("v").and_then(Value::as_u64) == Some(1) => records.push(v),
            _ => unreadable += 1,
        }
    }
    Ok((records, unreadable))
}

fn role_json(stat: &RoleStat) -> Value {
    let stopped = stat.states.get("stopped").copied().unwrap_or(0);
    json!({
        "runs": stat.runs, "resumed": stat.resumed, "states": stat.states, "stopped": stopped,
        "stoppedRatio": if stat.runs == 0 { Value::Null } else { json!(stopped as f64 / stat.runs as f64) },
        "freshRuns": stat.fresh_ms.len(), "freshMeanMs": mean(&stat.fresh_ms), "freshMedianMs": median(&stat.fresh_ms),
        "resumedRuns": stat.resumed_ms.len(), "resumedMeanMs": mean(&stat.resumed_ms), "resumedMedianMs": median(&stat.resumed_ms),
        "cost": stat.cost, "tokens": { "input": stat.input, "output": stat.output, "cacheRead": stat.cache_read, "cacheWrite": stat.cache_write },
    })
}

pub fn run(argv: &[String]) -> Result<String, String> {
    let args = Args::parse(&SPEC, argv)?;
    let dir = args.value("dir").map(PathBuf::from).unwrap_or_else(default_dir);
    let since = args.value("since").map(parse_since).transpose()?;
    let (records, unreadable) = load(&dir)?;
    let mut s = summarize(&records, since, args.value("role"));
    s.unreadable = unreadable;
    if args.flag("json") {
        let q = &s.quality;
        return Ok(format!(
            "{}\n",
            json!({
                "dir": dir, "since": since, "runs": s.runs, "teams": s.teams, "teamKinds": s.kinds, "states": s.states, "unreadable": s.unreadable,
                "total": role_json(&s.total),
                "members": role_json(&s.members), "nativeMemberRuns": s.native_members,
                "roles": s.roles.iter().map(|(k, v)| (k.clone(), role_json(v))).collect::<BTreeMap<_, _>>(),
                "quality": { "delegatedRuns": q.delegated, "withRecord": q.with_record, "outcomeRuns": q.outcome_runs(),
                    "firstResultAccepted": q.accepted, "firstResultNotAccepted": q.not_accepted, "firstResultUnconfirmed": q.outcome_runs() - q.accepted - q.not_accepted,
                    "reworkRounds": q.rework, "reworkUnconfirmedRuns": q.outcome_runs() - q.rework.values().sum::<usize>(),
                    "reworkRoundsConfirmed": q.rework_rounds, "reworkCauses": q.rework_causes,
                    "reworkCauseUnknown": q.rework_rounds - q.rework_causes.values().sum::<usize>(),
                    "userRejectedOrReverted": q.rejected, "userNotRejectedOrReverted": q.not_rejected,
                    "userRejectedOrRevertedUnconfirmed": q.outcome_runs() - q.rejected - q.not_rejected,
                    "followUp": q.follow_up, "candidateRework": q.candidate_rework,
                    "resumedRuns": q.resumed_runs, "reviewerRuns": q.reviewer_runs, "reviewerRunsTotal": q.reviewer_total,
                    "reviewerUnknown": q.reviewer_total - q.reviewer_runs, "reviewerP0": q.reviewer_p0, "reviewerP1": q.reviewer_p1 },
            })
        ));
    }
    let mut out = Vec::new();
    out.push(format!("pi-team usage from {}", dir.display()));
    if s.runs == 0 {
        out.push("no run records match".into());
        return Ok(out.join("\n") + "\n");
    }
    let kinds: Vec<String> = s.kinds.iter().map(|(k, n)| format!("{n} {k}")).collect();
    out.push(format!(
        "{} runs in {} teams ({}){}{}",
        s.runs,
        s.teams,
        kinds.join(", "),
        args.value("since").map(|v| format!("; started since {v}")).unwrap_or_default(),
        if s.unreadable > 0 { format!("; {} files unreadable or in another format", s.unreadable) } else { String::new() }
    ));
    let stopped = |r: &RoleStat| {
        let n = r.states.get("stopped").copied().unwrap_or(0);
        format!("{} ({n}/{})", pct(n, r.runs), r.runs)
    };
    let lead = s.roles.get("orchestrator").cloned().unwrap_or_default();
    out.push(format!(
        "states: {}; stopped ratio: members {}, lead {}",
        s.states.iter().map(|(k, n)| format!("{n} {k}")).collect::<Vec<_>>().join(", "),
        stopped(&s.members),
        stopped(&lead)
    ));
    if s.members.runs > 0 {
        out.push(format!("member runs by runtime: {} native, {} earlier backends", s.native_members, s.members.runs - s.native_members));
    }
    out.push(format!(
        "cost ${:.2}; tokens: input {}, output {}, cache read {}, cache write {}",
        s.total.cost,
        compact(s.total.input),
        compact(s.total.output),
        compact(s.total.cache_read),
        compact(s.total.cache_write)
    ));
    out.push(format!(
        "duration (finished runs): fresh {} runs avg {} median {}; resumed {} runs avg {} median {}",
        s.total.fresh_ms.len(),
        duration(mean(&s.total.fresh_ms)),
        duration(median(&s.total.fresh_ms)),
        s.total.resumed_ms.len(),
        duration(mean(&s.total.resumed_ms)),
        duration(median(&s.total.resumed_ms))
    ));
    out.push(String::new());
    out.push("by role (a run is one delegation or lead session; resumed runs reopen an earlier session):".into());
    out.push(format!(
        "{:<18} {:>5} {:>7} {:>8} {:>10} {:>10} {:>10} {:>9} {:>9} {:>8} {:>8}",
        "role", "runs", "resumed", "stopped", "fresh avg", "fresh med", "resumed avg", "cost", "avg cost", "tok in", "tok out"
    ));
    let mut roles: Vec<(&String, &RoleStat)> = s.roles.iter().collect();
    roles.sort_by(|a, b| b.1.runs.cmp(&a.1.runs).then(a.0.cmp(b.0)));
    for (name, r) in roles {
        let stopped = r.states.get("stopped").copied().unwrap_or(0);
        out.push(format!(
            "{:<18} {:>5} {:>7} {:>8} {:>10} {:>10} {:>10} {:>9} {:>9} {:>8} {:>8}",
            name,
            r.runs,
            r.resumed,
            format!("{stopped} ({})", pct(stopped, r.runs)),
            duration(mean(&r.fresh_ms)),
            duration(median(&r.fresh_ms)),
            duration(mean(&r.resumed_ms)),
            format!("${:.2}", r.cost),
            format!("${:.2}", r.cost / r.runs as f64),
            compact(r.input + r.cache_read + r.cache_write),
            compact(r.output)
        ));
    }
    out.push("(tok in = input + cache read + cache write)".into());
    let q = &s.quality;
    out.push(String::new());
    out.push(format!("quality records (delegated runs, not the lead): {} of {} have one", q.with_record, q.delegated));
    let outcomes = q.outcome_runs();
    if q.follow_up > 0 {
        out.push(format!(
            "  coordinator outcomes cover {outcomes} runs; {} confirmed follow-up {} not applicable",
            q.follow_up,
            if q.follow_up == 1 { "run is" } else { "runs are" }
        ));
    }
    out.push(format!(
        "  first result accepted: {} yes, {} no, {} unconfirmed",
        q.accepted,
        q.not_accepted,
        outcomes - q.accepted - q.not_accepted
    ));
    let mut rounds: Vec<String> = ["0", "1", "2+"].iter().map(|k| format!("{k}: {}", q.rework.get(*k).copied().unwrap_or(0))).collect();
    rounds.push(format!("unconfirmed: {}", outcomes - q.rework.values().sum::<usize>()));
    out.push(format!("  rework rounds reported by the lead: {}", rounds.join(", ")));
    // Shown only once a cause has been recorded, so data without any prints what it always did.
    let known: usize = q.rework_causes.values().sum();
    if known > 0 {
        let causes: Vec<String> = REWORK_CAUSES.iter().filter_map(|c| q.rework_causes.get(*c).map(|n| format!("{c} {n}"))).collect();
        out.push(format!(
            "  rework causes stated by the lead: {}; unknown {} of {} rounds",
            causes.join(", "),
            q.rework_rounds - known,
            q.rework_rounds
        ));
    }
    out.push(format!(
        "  rejected or reverted by the user: {} yes, {} no, {} unconfirmed; follow-up runs: {}",
        q.rejected,
        q.not_rejected,
        outcomes - q.rejected - q.not_rejected,
        q.follow_up
    ));
    out.push(format!("  automatic evidence: {} rework candidates, {} runs resumed at least once", q.candidate_rework, q.resumed_runs));
    out.push(format!(
        "  reviewer findings: {} runs with a count, {} unknown, {} P0, {} P1",
        q.reviewer_runs,
        q.reviewer_total - q.reviewer_runs,
        q.reviewer_p0,
        q.reviewer_p1
    ));
    Ok(out.join("\n") + "\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(role: &str, state: &str, resumed: bool, start: u64, end: u64, cost: f64) -> Value {
        json!({"v":1,"team":"t1","teamKind":"main","role":role,"state":state,"resumed":resumed,"startedAt":start,"endedAt":end,"cost":cost,
            "tokens":{"input":10,"output":5,"cacheRead":100,"cacheWrite":20}})
    }

    #[test]
    fn counts_roles_states_and_separates_resumed_durations() {
        let records = vec![
            rec("scout", "done", false, 0, 60_000, 1.0),
            rec("scout", "stopped", false, 0, 120_000, 0.5),
            rec("scout", "done", true, 0, 600_000, 2.0),
            rec("orchestrator", "working", false, 0, 1, 0.0),
        ];
        let s = summarize(&records, None, None);
        assert_eq!((s.runs, s.teams), (4, 1));
        let scout = &s.roles["scout"];
        assert_eq!((scout.runs, scout.resumed), (3, 1));
        assert_eq!(scout.fresh_ms, vec![60_000.0, 120_000.0]);
        assert_eq!(scout.resumed_ms, vec![600_000.0]);
        assert!((scout.cost - 3.5).abs() < 1e-9);
        assert_eq!(s.states["stopped"], 1);
        assert!(s.roles["orchestrator"].fresh_ms.is_empty());
        assert_eq!(s.quality.delegated, 3);
    }

    #[test]
    fn separates_lead_and_member_stops_and_runtimes() {
        let with_id = |role: &str, state: &str, id: &str| {
            let mut r = rec(role, state, false, 0, 1, 0.0);
            r["sessionId"] = json!(id);
            r
        };
        let records = vec![
            with_id("scout", "stopped", "r-mpq3k1x-a1b2c3"),
            with_id("scout", "done", "r-mpq3k1y-00ff00"),
            with_id("task", "done", "01a2b3c4-5d6e-7f80"),
            with_id("orchestrator", "stopped", "01a2b3c4-aaaa-bbbb"),
            with_id("orchestrator", "done", "r-mpq3k1x-a1b2c3"),
        ];
        let s = summarize(&records, None, None);
        assert_eq!((s.members.runs, s.members.states["stopped"]), (3, 1));
        assert_eq!((s.roles["orchestrator"].runs, s.roles["orchestrator"].states["stopped"]), (2, 1));
        assert_eq!((s.total.runs, s.native_members), (5, 2));
        for bad in ["", "r-", "r-abc", "r-abc-12345", "r-abc-1234567", "r-ABC-a1b2c3", "r--a1b2c3", "r-abc-a1b2cg", "01a2-r-abc-a1b2c3"] {
            assert!(!is_run_id(bad), "{bad}");
        }
    }

    #[test]
    fn quality_distribution() {
        let mut a = rec("reviewer", "done", false, 0, 1, 0.0);
        a["quality"] = json!({"coordinator":{"firstResultAccepted":{"value":true},"reworkRounds":{"value":2}},"automatic":{"reviewerFindings":{"p0":1,"p1":3}}});
        let mut b = rec("task", "done", false, 0, 1, 0.0);
        b["quality"] = json!({"coordinator":{"firstResultAccepted":{"value":false},"reworkRounds":{"value":0},"userRejectedOrReverted":{"value":true}}});
        let c = rec("task", "done", false, 0, 1, 0.0);
        let s = summarize(&[a, b, c], None, None);
        let q = s.quality;
        assert_eq!((q.delegated, q.with_record, q.accepted, q.not_accepted, q.rejected), (3, 2, 1, 1, 1));
        assert_eq!(q.rework["2+"], 1);
        assert_eq!((q.reviewer_p0, q.reviewer_p1), (1, 3));
    }

    #[test]
    fn follow_ups_leave_the_outcome_denominator_and_nulls_stay_unconfirmed() {
        let mut follow = rec("task", "done", false, 0, 1, 0.0);
        follow["quality"] =
            json!({"coordinator":{"followUp":{"value":true},"firstResultAccepted":{"value":true},"userRejectedOrReverted":{"value":true}}});
        let mut unknown = rec("task", "done", false, 0, 1, 0.0);
        unknown["quality"] = json!({"coordinator":{"firstResultAccepted":{"value":null},"userRejectedOrReverted":{"value":false}}});
        let mut reviewer = rec("reviewer", "done", false, 0, 1, 0.0);
        reviewer["quality"] = json!({"automatic":{"reviewerFindings":null}});
        let q = summarize(&[follow, unknown, reviewer], None, None).quality;
        assert_eq!((q.delegated, q.follow_up, q.outcome_runs()), (3, 1, 2));
        assert_eq!((q.accepted, q.not_accepted, q.rejected, q.not_rejected), (0, 0, 0, 1));
        assert_eq!((q.reviewer_total, q.reviewer_runs), (1, 0));
    }

    #[test]
    fn since_and_role_filters() {
        let records = vec![rec("scout", "done", false, 1_000, 2_000, 0.0), rec("task", "done", false, 9_000, 10_000, 0.0)];
        assert_eq!(summarize(&records, Some(5_000.0), None).runs, 1);
        assert_eq!(summarize(&records, None, Some("scout")).runs, 1);
        assert_eq!(parse_since("1970-01-02").unwrap(), 86_400_000.0);
        assert!(parse_since("yesterday").is_err());
    }

    #[test]
    fn leaves_out_the_runtime_line_without_members() {
        let teams = tempfile::tempdir().unwrap();
        let stats = teams.path().join("stats");
        std::fs::create_dir(&stats).unwrap();
        std::fs::write(stats.join("b.json"), rec("task", "done", false, 0, 1, 0.0).to_string()).unwrap();
        assert_eq!(load(&stats).unwrap().0.len(), 1);
        let none = run(&["--dir".into(), stats.to_string_lossy().into(), "--role".into(), "orchestrator".into()]).unwrap();
        assert!(!none.contains("member runs by runtime"), "{none}");
    }

    #[test]
    fn formats_durations() {
        assert_eq!(duration(Some(5_000.0)), "5s");
        assert_eq!(duration(Some(125_000.0)), "2m05s");
        assert_eq!(duration(Some(3_900_000.0)), "1h05m");
        assert_eq!(median(&[1.0, 3.0, 2.0, 10.0]), Some(2.5));
    }
}
