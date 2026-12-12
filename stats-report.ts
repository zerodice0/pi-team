import { skillName } from './skill-list.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { coordinationList, directCount, directList, leadWorkSummary } from './lead-bash.ts';
import { formalReport, formMode, formVerdict, inForm, recordedBrief, silentReport } from './brief-report.ts';
import { RUN_ID_PATTERN } from './runtime/index.ts';
import { isRevivalNotice } from './step.ts';
import { namePattern, readJson, root, type Team } from './registry.ts';
import { reportFilesRequired, type Presets } from './presets.ts';
import { skillHitLines, skillHitSummary, usedSkills, wholeReads } from './skill-hits.ts';
import { qualityLines } from './quality.ts';
import { ended, loadStats, reportPreset, type RunStat } from './stats.ts';

const scriptSummary = (runs: RunStat[]) => {
  const counts = new Map<string, number>();
  for (const r of runs) for (const s of r.skills.scripts ?? []) {
    if (!skillName(s.name)) continue;
    const key = `${s.name}/${s.file}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([path, count]) => `${path} ×${count}`).join(', ');
};
export interface SkillUse { name: string; listed: number; read: number; used: number; readChars: number; unlisted: number }
export function roleSkills(stats: RunStat[], role: string) {
  const runs = stats.filter(s => s.role === role);
  const uses = new Map<string, SkillUse>();
  const use = (name: string) => uses.get(name) ?? uses.set(name, { name, listed: 0, read: 0, used: 0, readChars: 0, unlisted: 0 }).get(name)!;
  for (const r of runs) {
    for (const name of r.skills.listed.filter(skillName)) use(name).listed++;
    // Read and use are separate: a whole read or a script counts as use, a partial read alone does not.
    const read = wholeReads(r);
    for (const name of usedSkills(r, read)) {
      const u = use(name);
      u.used++;
      if (read.has(name)) {
        u.read++;
        u.readChars += r.skills.read.filter(x => x.name === name).reduce((n, x) => n + x.chars, 0);
      }
      if (!r.skills.listed.includes(name)) u.unlisted++;
    }
  }
  return { runs, uses: [...uses.values()] };
}
const MIN_RUNS = 5;
const avg = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
const k = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n));
// A skill listed in many runs and never used is only prompt weight; one members use without
// having it listed may belong on the role.
// Records written before teamKind was stored have no mode. Fill it from the current or archived team record
// (never from the ID shape); a team whose record is gone stays unknown. Saved records are not changed.
export function withModes(runs: RunStat[], teamsDir = root): RunStat[] {
  const kinds = new Map<string, 'main' | 'worktree' | undefined>();
  const kindOf = (id: string) => {
    if (!namePattern.test(id)) return undefined;
    for (const parent of [teamsDir, join(teamsDir, 'archive')]) {
      try {
        const team = readJson<Team>(join(parent, id, 'team.json'));
        if (team?.id === id) return team.kind ?? 'worktree';
      } catch { /* an inaccessible team stays unknown */ }
    }
  };
  return runs.map(r => {
    if (r.teamKind) return r;
    if (!kinds.has(r.team)) kinds.set(r.team, kindOf(r.team));
    const teamKind = kinds.get(r.team);
    return teamKind ? { ...r, teamKind } : r;
  });
}
export function statsReport(input: RunStat[], only?: string, teamsDir = root) {
  const stats = withModes(input, teamsDir);
  const roles = [...new Set(stats.map(s => s.role))].filter(r => !only || r === only).sort();
  if (!roles.length) return only ? `No recorded runs for role ${only}.` : 'No recorded runs yet. Runs are recorded from now on.';
  const lines: string[] = [`pi-team run statistics: ${stats.length} runs in ${new Set(stats.map(s => s.team)).size} teams (judgements need ${MIN_RUNS}+ runs)`];
  // The records carry no runtime field: a native run's session id is its run id, earlier backends used pi's own.
  const members = stats.filter(s => s.role !== 'orchestrator' && roles.includes(s.role));
  if (members.length) lines.push(`member runs by runtime: ${members.filter(s => RUN_ID_PATTERN.test(s.sessionId)).length} native, ${members.filter(s => !RUN_ID_PATTERN.test(s.sessionId)).length} earlier backends`);
  for (const role of roles) {
    const { runs, uses } = roleSkills(stats, role);
    const states = runs.reduce<Record<string, number>>((m, r) => (m[r.state] = (m[r.state] ?? 0) + 1, m), {});
    lines.push('', `${role}: ${runs.length} runs (${Object.entries(states).map(([s, n]) => `${n} ${s}`).join(', ')}) · avg ${Math.round(avg(runs.map(r => r.turns)))} turns · max context ${k(avg(runs.map(r => r.maxContext)))} · cache read ${k(avg(runs.map(r => r.tokens.cacheRead)))} · $${avg(runs.map(r => r.cost)).toFixed(2)}/run · skill list ${k(avg(runs.map(r => r.skills.listedChars)))} chars${role === 'orchestrator' && runs.some(r => r.tools) ? ` · direct work ${Math.round(avg(runs.filter(r => r.tools).map(directCount)))}/run` : ''}`);
    const listed = uses.filter(u => u.listed).sort((a, b) => b.used / b.listed - a.used / a.listed || a.name.localeCompare(b.name));
    const read = listed.filter(u => u.read);
    const core = new Set(runs.flatMap(r => r.skills.core ?? []));
    const unused = listed.filter(u => !u.used && !core.has(u.name)).map(u => u.name);
    if (read.length) lines.push(`  read (runs read/listed): ${read.map(u => `${u.name} ${u.read}/${u.listed}`).join(', ')}`);
    const scripts = scriptSummary(runs);
    if (scripts) lines.push(`  scripts run: ${scripts}`);
    if (unused.length) lines.push(`  never used: ${unused.length} of ${listed.length} listed skills (${unused.slice(0, 6).join(', ')}${unused.length > 6 ? ', …' : ''})`);
    const retire = listed.filter(u => u.listed >= MIN_RUNS && u.used === 0 && !core.has(u.name)).map(u => u.name);
    const adopted = listed.filter(u => u.listed >= MIN_RUNS && u.used / u.listed >= 0.5).map(u => u.name);
    const assign = uses.filter(u => u.unlisted > 0).map(u => `${u.name} (${u.unlisted} runs, ${k(u.readChars / Math.max(1, u.read))} chars)`);
    const briefed = runs.filter(recordedBrief);
    const checked = briefed.filter(r => !r.brief?.unchecked);
    const formed = checked.filter(r => inForm(r.brief));
    const gaps = formed.flatMap(r => r.brief!.missing).reduce<Record<string, number>>((m, h) => (m[h] = (m[h] ?? 0) + 1, m), {});
    if (checked.length) lines.push(`  briefs in the standard form: ${formed.length}/${checked.length}${Object.keys(gaps).length ? `; missing ${Object.entries(gaps).map(([h, n]) => `${h} ${n}/${formed.length}`).join(', ')}` : ''}`);
    if (briefed.length > checked.length) lines.push(`  briefs unchecked (file reference): ${briefed.length - checked.length}`);
    const excluded = (verdict: 'main' | 'unknown') => runs.filter(r => r.brief && !isRevivalNotice(r.task) && formVerdict(formMode(r), r.brief) === verdict).length;
    if (excluded('main')) lines.push(`  briefs of main-mode runs, not checked against the standard form: ${excluded('main')}`);
    if (excluded('unknown')) lines.push(`  briefs with an unknown mode that lack standard headings, not counted as failures (older records without a team record): ${excluded('unknown')}`);
    const finished = runs.filter(r => r.report && !r.report.unchecked);
    const silent = finished.filter(r => silentReport(r.report));
    if (finished.length) lines.push(`  reports in the standard form: ${finished.filter(r => formalReport(r.report)).length}/${finished.length}${silent.length ? `; ended without a report: ${silent.map(r => `${r.team}/${r.key} ${r.state}`).join(', ')}` : ''}`);
    const referenced = runs.filter(r => r.report?.unchecked);
    if (referenced.length) lines.push(`  reports unchecked (file reference): ${referenced.length}`);
    if (adopted.length) lines.push(`  adopted (used in half or more): ${adopted.join(', ')}`);
    if (retire.length) lines.push(`  retire candidates (listed ${MIN_RUNS}+ runs, never used): ${retire.length > 12 ? `${retire.slice(0, 12).join(', ')}, … (${retire.length})` : retire.join(', ')}`);
    if (assign.length) lines.push(`  assign candidates (used without being listed): ${assign.join(', ')}`);
  }
  const quality = qualityLines(only ? stats.filter(r => r.role === only) : stats);
  if (quality.length) lines.push('', 'Quality:', ...quality);
  return lines.join('\n');
}

function knownReportPreset(teamId: string, teamsDir: string): Presets {
  if (!namePattern.test(teamId)) return {};
  for (const parent of [teamsDir, join(teamsDir, 'archive')]) {
    const dir = join(parent, teamId);
    try {
      const team = readJson<Team>(join(dir, 'team.json'));
      if (team) return reportPreset(team, dir);
    } catch { /* an inaccessible team does not prevent inspecting its stats */ }
  }
  return {};
}

// A retrospective draft for one team, computed from its run records and compared with the same
// roles in other teams. It costs no model tokens; the lead decides what, if anything, becomes a lesson.
export function memberRunSignals(runs: RunStat[]) {
  const members = runs.filter(r => r.role !== 'orchestrator');
  const presented = new Map<string, Set<string>>();
  const read = new Set<string>();
  const notes: string[] = [];
  for (const r of members) {
    for (const [name, sources] of Object.entries(r.skills?.sources ?? {})) {
      if (!skillName(name) || !sources.includes('repository')) continue;
      const sessions = presented.get(name) ?? new Set<string>();
      sessions.add(r.sessionId);
      presented.set(name, sessions);
    }
    for (const name of [...(r.skills?.core ?? []), ...(r.skills?.read ?? []).map(x => x.name), ...(r.skills?.docs ?? []).map(x => x.name)]) if (skillName(name)) read.add(name);
    const checkpoints = r.checkpoints ?? [];
    if (checkpoints.length) notes.push(`${r.key} (${r.role}) sent ${checkpoints.length} checkpoint notice${checkpoints.length === 1 ? '' : 's'}: ${checkpoints.map(n => `level ${n.level} at $${n.cost.toFixed(2)}, ${n.turns} turns, ${n.compactions} compactions`).join('; ')}.`);
  }
  for (const [name, sessions] of presented) {
    if (sessions.size >= 5 && !read.has(name)) notes.push(`Repository skill ${name} was listed to ${sessions.size} members and never read: consider assigning it to the roles that need it in .pi/teams/presets.json.`);
  }
  return notes;
}

function reportForSignals(teamId: string, runs: RunStat[], teamsDir: string) {
  // Old records required five sections. Optional file/artifact gaps need not be counted again.
  const presets = runs.some(r => r.report?.missing.some(m => m === 'Changed files' || m === 'Artifacts')) ? knownReportPreset(teamId, teamsDir) : {};
  return (r: RunStat) => r.report && (reportFilesRequired(r.role, presets[r.preset]?.[r.role]) ? r.report : {
    ...r.report, missing: r.report.missing.filter(m => m !== 'Changed files' && m !== 'Artifacts'),
  });
}
export function* sequentialReadOverlap(runs: RunStat[]) {
  const sized = runs.filter(r => r.role !== 'orchestrator' && ended(r.state) && !isRevivalNotice(r.task) && (!r.resumed || r.brief))
    .map(run => ({ run, reads: new Set(run.readPaths) })).filter(r => r.reads.size).sort((a, b) => a.run.startedAt - b.run.startedAt);
  for (const [i, a] of sized.entries()) for (let j = i + 1; j < sized.length; j++) {
    const b = sized[j];
    if (a.run.team !== b.run.team || a.run.role !== b.run.role || b.run.startedAt < a.run.endedAt) continue;
    const smaller = Math.min(a.reads.size, b.reads.size);
    const shared = [...a.reads].filter(path => b.reads.has(path)).length;
    if (shared / smaller >= 0.5) yield { first: a.run, next: b.run, shared, smaller };
  }
}
export function retroDraft(teamId: string, all = loadStats(), teamsDir = root) {
  const runs = withModes(all.filter(s => s.team === teamId), teamsDir);
  if (!runs.length) return { text: `No run records for team ${teamId}.`, hasSignals: false };
  const reportOf = reportForSignals(teamId, runs, teamsDir);
  const total = runs.reduce((n, r) => n + r.cost, 0);
  const lines = [`# Retrospective draft: ${teamId}`, '',
    `${runs.length} runs · $${total.toFixed(2)} · ${runs.reduce((n, r) => n + r.turns, 0)} turns · cache read ${k(runs.reduce((n, r) => n + r.tokens.cacheRead, 0))}`, '', '## Runs'];
  for (const r of [...runs].sort((a, b) => a.startedAt - b.startedAt)) {
    const read = [...new Set(r.skills.read.map(x => x.name).filter(skillName))];
    const used = usedSkills(r);
    const unused = r.skills.listed.filter(n => skillName(n) && !used.has(n) && !r.skills.core?.includes(n)).length;
    const scripts = scriptSummary([r]);
    const brief = recordedBrief(r);
    // Skills the run only ever read in part: the rest of the file, and what it points to, went unseen.
    const partly = read.filter(n => r.skills.read.filter(x => x.name === n).every(x => x.partial));
    // A signal to check, not a verdict: the report may name a skill to say it did not apply.
    const unbacked = (r.report?.skills ?? []).filter(n => !r.skills.core?.includes(n) && !used.has(n));
    // Skills read whole whose folder holds documents, none of which the run opened whole. A signal:
    // SKILL.md decides which documents a task needs, and some tasks need none.
    const undocumented = read.filter(n => !partly.includes(n) && !(r.skills.docs ?? []).some(d => d.name === n && !d.partial))
      .map(n => ({ n, docs: Math.max(0, ...r.skills.read.filter(x => x.name === n).map(x => x.docs ?? 0)) })).filter(x => x.docs > 0);
    const coordination = r.role === 'orchestrator' ? coordinationList(r) : '';
    const report = reportOf(r);
    const reread = [...r.skills.read, ...(r.skills.docs ?? [])].filter(a => a.afterResume && skillName(a.name)).length;
    const extra = (r.skills.extra ?? []).filter(skillName);
    const flags = [
      brief ? brief.unchecked ? `brief unchecked (${brief.unchecked})` : !inForm(brief) ? 'brief not in the standard form' : brief.missing.length ? `brief missing ${brief.missing.join(', ')}` : '' : '',
      report ? report.unchecked ? `report unchecked (${report.unchecked})` : silentReport(report) ? 'no report' : !formalReport(report) ? 'report not in the standard form' : '' : '',
      report?.structured ? `structured acceptance evidence (${report.structured.failed} failed checks, ${report.structured.notRun} checks not run, ${report.structured.unmet} unmet criteria)` : '',
      extra.length ? `read or ran scripts from unlisted skills: ${extra.join(', ')}` : '',
      reread ? `reopened after resume: ${reread}` : '',
      r.skills.skip ? `declared no skill fits: ${r.skills.skip}` : '',
      partly.length ? `read only partly: ${partly.join(', ')}` : '',
      unbacked.length ? `report names skills with no whole read or script run on record: ${unbacked.join(', ')}` : '',
      undocumented.length ? `opened none of the skill's own documents: ${undocumented.map(x => `${x.n} (${x.docs})`).join(', ')}` : '',
      r.role === 'orchestrator' && directCount(r) ? `direct work ${directCount(r)} (${directList(r)})` : '',
      r.leadBash?.build || r.leadBash?.test ? `of direct work: builds ${r.leadBash.build ?? 0}, tests ${r.leadBash.test ?? 0}, other work ${Math.max(0, directCount(r) - (r.leadBash.build ?? 0) - (r.leadBash.test ?? 0))}` : '',
      r.leadBash?.acceptance ? `acceptance checks ${r.leadBash.acceptance}` : '',
      r.leadBash?.['mixed-work'] || r.leadBash?.['mixed-activity'] ? `mixed shell calls ${r.leadBash['mixed-work'] ?? 0} with work, ${r.leadBash['mixed-activity'] ?? 0} without work` : '',
      coordination ? `coordination (${coordination})` : '',
      r.role === 'orchestrator' && r.watchBash ? `watch calls ${r.watchBash}` : '',
    ].filter(Boolean);
    lines.push(`- ${r.key} (${r.role}, ${r.state}${r.resumed ? ', resumed' : ''}): ${r.turns} turns, max context ${k(r.maxContext)}, $${r.cost.toFixed(2)}; skills read ${read.join(', ') || 'none'}${r.skills.docs?.length ? ` and ${new Set(r.skills.docs.filter(d => !d.partial).map(d => `${d.name}/${d.file}`)).size} of their documents` : ''}${scripts ? `; scripts run: ${scripts}` : ''}${unused ? `; ${unused} listed never used` : ''}${flags.length ? `; ${flags.join('; ')}` : ''}`);
  }
  const quality = qualityLines(runs);
  if (quality.length) lines.push('', '## Quality', ...quality);
  const notes = retroSignals(teamId, runs, all.filter(r => r.team !== teamId), teamsDir);
  const hasSignals = notes.length > 0;
  lines.push('', '## Signals', ...(hasSignals ? notes.map(n => `- ${n}`) : ['- Nothing stands out.']));
  const searches = skillHitSummary(runs);
  if (searches.calls || searches.uses || searches.unsearched) lines.push('', '## team_skills hits', ...skillHitLines(searches));
  return { text: lines.join('\n'), hasSignals };
}
export function retroSignals(teamId: string, input: RunStat[], others: RunStat[], teamsDir = root) {
  const runs = withModes(input, teamsDir);
  const reportOf = reportForSignals(teamId, runs, teamsDir);
  const notes = memberRunSignals(runs);
  const roles = [...new Set(runs.map(r => r.role))];
  for (const role of roles) {
    const mine = runs.filter(r => r.role === role);
    const past = others.filter(r => r.role === role);
    if (role === 'orchestrator' && mine.length > 1) notes.push(`The lead used ${mine.length} sessions in this team.`);
    // Concurrent runs or runs without recorded paths do not give this signal.
    for (const { first, next, shared, smaller } of sequentialReadOverlap(mine)) {
      notes.push(`${role} runs ${first.key} and ${next.key} overlapped on ${shared} of ${smaller} distinct read paths in the smaller set (threshold ≥50%), the second starting after the first ended: check whether resuming one would have avoided rereading.`);
    }
    if (past.length >= 3) {
      const ratio = avg(mine.map(r => r.cost)) / Math.max(1e-9, avg(past.map(r => r.cost)));
      if (ratio >= 2) notes.push(`${role} cost ${ratio.toFixed(1)}x its average over ${past.length} runs in other teams.`);
    }
    const listed = [...new Set(mine.flatMap(r => r.skills.listed).filter(skillName))];
    const used = new Set(mine.flatMap(r => [...(r.skills.core ?? []), ...usedSkills(r)]));
    const never = listed.filter(n => !used.has(n));
    if (never.length >= 5) notes.push(`${role} carried ${never.length} skills it never used (${never.slice(0, 5).join(', ')}, …): see /team stats ${role} before trimming the role.`);
  }
  // Keep the direct-work threshold inclusive of investigation and mixed calls containing work.
  for (const r of runs.filter(r => r.role === 'orchestrator' && directCount(r) + (r.leadBash?.['mixed-work'] ?? 0) >= 20)) {
    const work = leadWorkSummary(r);
    const mixed = Object.entries(r.leadMixedParts ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([part, n]) => `${part} ${n}`);
    const samples = (r.leadWorkSamples ?? []).slice(0, 3).map(sample => `${sample.kind} ${sample.line ? `line ${sample.line}` : sample.callId ? `call ${sample.callId}` : `turn ${sample.turn}`}`);
    notes.push(`The lead (${r.key}) ran ${directCount(r)} direct work calls (research ${work.research}, edits ${work.edits}, shell ${work.shell}, builds ${work.build}, tests ${work.test}), ${work.mixedWork} mixed calls containing work, ${work.acceptance} acceptance calls and ${work.git} Git coordination calls.${r.leadChecks ? ` Including mixed calls: ${r.leadChecks.merge} merges, ${r.leadChecks.shortTest} short tests.` : ''}${samples.length ? ` Evidence: ${samples.join(', ')}.` : ''}${mixed.length ? ` Mixed parts: ${mixed.join(', ')}.` : ''} Max context ${k(r.maxContext)}.`);
  }
  for (const r of runs.filter(r => r.role === 'orchestrator' && (r.watchBash ?? 0) >= 10)) {
    notes.push(`The lead (${r.key}) watched processes or logs in ${r.watchBash} shell calls: wait for the member's completion notice, or check status once instead of polling.`);
  }
  const silent = runs.filter(r => silentReport(reportOf(r)));
  if (silent.length) notes.push(`Ended without a report: ${silent.map(r => `${r.key} (${r.state}${inForm(recordedBrief(r)) && r.brief!.missing.includes('Limits') ? ', brief had no Limits' : ''})`).join(', ')}.`);
  const briefed = runs.filter(r => recordedBrief(r) && !r.brief?.unchecked);
  const outside = briefed.filter(r => !inForm(r.brief));
  if (outside.length) notes.push(`${outside.length} of ${briefed.length} briefs were not in the standard form.`);
  const outsideForm = (verdict: 'main' | 'unknown') => runs.filter(r => r.brief && !isRevivalNotice(r.task) && formVerdict(formMode(r), r.brief) === verdict).length;
  if (outsideForm('main')) notes.push(`${outsideForm('main')} briefs of main-mode runs were not checked against the standard form.`);
  if (outsideForm('unknown')) notes.push(`${outsideForm('unknown')} briefs lacking standard headings come from runs of unknown mode (older records without a team record) and are not counted as failures.`);
  const gaps = [...new Set(briefed.filter(r => inForm(r.brief)).flatMap(r => r.brief!.missing))];
  if (gaps.length) notes.push(`Standard-form briefs left out: ${gaps.join(', ')}.`);
  const reported = runs.filter(r => r.report && !r.report.unchecked && !silentReport(reportOf(r)));
  const loose = reported.filter(r => !formalReport(reportOf(r)));
  if (loose.length) notes.push(`${loose.length} of ${reported.length} reports were not in the standard form.`);
  for (const [field, label] of [['failed', 'Failed checks'], ['notRun', 'Checks not run'], ['unmet', 'Unmet criteria']] as const) {
    const flagged = runs.flatMap(r => {
      const count = r.report?.structured?.[field];
      return count ? [`${r.key} (${count})`] : [];
    });
    if (flagged.length) notes.push(`${label} in structured reports: ${flagged.join(', ')}.`);
  }
  const extra = runs.flatMap(r => (r.skills.extra ?? []).filter(skillName).map(n => `${n} (${r.role})`));
  if (extra.length) notes.push(`Members read or ran scripts from skills their role does not list: ${[...new Set(extra)].join(', ')}.`);
  return notes;
}
export function retroReport(teamId: string, all = loadStats(), teamsDir = root) {
  return retroDraft(teamId, all, teamsDir).text;
}
export const retroAsk = [
  'Review this retrospective draft before you finish:',
  '- Record a lesson with lesson_record only for a pattern that should change how future teams are set up or briefed (topic team-roles for any repository, or the repository\'s proj- topic). One-off events are not lessons. If lesson_record is unavailable, list the lesson candidates in your reply instead.',
  '- If members lacked knowledge that no installed skill covers, run `npx skills find <keywords>` and add the best candidates (name, installs, link) to the team summary as candidates for the user. Do not install anything.',
  '- Tell the user in two or three lines what the draft shows.',
].join('\n');
// Saved beside summary.md so it is archived with the team; stats records stay in teams/stats.
export function writeRetro(teamId: string, retro: string, dir = join(root, teamId)) {
  const path = join(dir, 'retro.md');
  try { writeFileSync(path, `${retro}\n`); return path; } catch { /* the draft is a convenience */ }
}
