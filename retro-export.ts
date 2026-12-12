import { hostname } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { maskSecrets } from './step.ts';
import { reportFilesRequired, type Presets } from './presets.ts';
import { namePattern, root, type Team } from './registry.ts';
import { loadStats, reportPreset, type RunStat } from './stats.ts';
import { briefHeadings, formVerdict, reportHeadings } from './brief-report.ts';
import { directCount, leadWorkSampleLimit, leadWorkSummary } from './lead-bash.ts';
import { retroSignals, sequentialReadOverlap } from './stats-report.ts';
import { addTiming, finished, identity, participantSessions, reviewRole, summarizeSession, timing, type Evidence, type SessionFailure, type SessionRef, type SessionSummary } from './retro-sessions.ts';
import { retroInventory } from './weekly-retro.ts';
import { skillName } from './skill-list.ts';
import { skillHitSummary } from './skill-hits.ts';
import { delegatedRequests, type RequestSource } from './retro-requests.ts';

export const retroSchemaVersion = 1;
export const retroLimits = { default: 10, all: 100, signals: 20, evidence: 5, rounds: 20 };
const { default: defaultLimit, all: allLimit, signals: signalsLimit, evidence: evidenceLimit, rounds: roundsLimit } = retroLimits;
const capped = <T>(items: T[], limit: number) => ({ total: items.length, omitted: Math.max(0, items.length - limit), items: items.slice(0, limit) });
const shortSignal = (s: string) => {
  const clean = maskSecrets(s).trim();
  return clean.length > 400 ? `${clean.slice(0, 399)}…` : clean;
};
const time = (ms: number) => new Date(ms).toISOString();
const byCount = <T extends { count: number; kind: string }>(a: T, b: T) => b.count - a.count || a.kind.localeCompare(b.kind);
const numericTotals = (runs: { turns: number; cost: number; compactions?: number }[]) => {
  const result = { ...timing(), runs: runs.length, runsWithCompactionCount: 0 };
  for (const run of runs) {
    addTiming(result, run);
    if (run.compactions !== undefined) result.runsWithCompactionCount++;
  }
  return result;
};
const kindOf = (r: RunStat, kinds: Map<string, 'main' | 'worktree'>) => r.teamKind ?? kinds.get(r.team) ?? 'unknown';
const recordId = (r: RunStat) => identity(r.team, r.sessionId);
const valid = (r: RunStat) => namePattern.test(r.team) && typeof r.role === 'string' && typeof r.sessionId === 'string' && typeof r.key === 'string' &&
  Number.isFinite(r.startedAt) && Number.isFinite(r.endedAt) && Number.isFinite(r.cost) && Number.isFinite(r.turns);
// Stats written by old versions may only have the mandatory fields. Keep the records usable without
// inventing skill observations or converting unmeasured compactions into an observed zero.
function complete(run: RunStat): RunStat {
  return { ...run, skills: { ...run.skills, listed: run.skills?.listed ?? [], listedChars: run.skills?.listedChars ?? 0, read: run.skills?.read ?? [] },
    tokens: run.tokens ?? { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } };
}

function checks(runs: RunStat[], sessions: Map<string, SessionSummary>, kinds: Map<string, 'main' | 'worktree'>, limit: number) {
  // mainMode: runs whose brief was measured but is not held to the eight-heading form, which only worktree leads are given.
  // modeUnknown: runs of undetermined mode (older records without a team record) whose brief lacks headings. They could be main-mode briefs,
  // so they are counted here and not in partial, notStandard or missing. A complete brief of unknown mode is still counted as complete.
  const brief = { complete: 0, partial: 0, notStandard: 0, fileReference: 0, unavailable: 0, remeasured: 0, mainMode: 0, modeUnknown: 0,
    missing: Object.fromEntries(briefHeadings.map(name => [name, 0])),
    content: { notAssessed: 0, externalUnverified: 0, unavailable: 0 } };
  const report = { complete: 0, incomplete: 0, silent: 0, unfinished: 0, unavailable: 0, remeasured: 0,
    structured: 0, failed: 0, notRun: 0, unmet: 0, missing: Object.fromEntries(reportHeadings.map(name => [name, 0])),
    format: { proseComplete: 0, proseIncomplete: 0, proseUnknown: 0, structuredValid: 0, structuredInvalid: 0, structuredOpen: 0 } };
  const examples: (Evidence & { kind: string; missing: string[]; briefContent?: keyof typeof brief.content; proseMissing?: string[] })[] = [];
  for (const r of runs.filter(run => run.role !== 'orchestrator')) {
    const id = recordId(r), s = sessions.get(id);
    const b = s?.brief ?? r.brief, f = s?.report ?? r.report;
    // A remeasured or clipped final answer must not turn a saved failure into a pass.
    // These are two observations of the same report, so don't add their counts.
    const reported = f?.structured, saved = r.report?.structured;
    const structured = reported && saved ? {
      failed: Math.max(reported.failed, saved.failed), notRun: Math.max(reported.notRun, saved.notRun), unmet: Math.max(reported.unmet, saved.unmet),
    } : reported ?? saved;
    if (s?.brief) brief.remeasured++;
    if (s?.report) report.remeasured++;
    const mode = kindOf(r, kinds);
    const measured = b?.unchecked ? 'fileReference' : !b ? 'unavailable' : !b.missing.length ? 'complete' : b.missing.length === briefHeadings.length ? 'notStandard' : 'partial';
    const verdict = measured === 'fileReference' || measured === 'unavailable' ? 'judged' : formVerdict(mode, b);
    const bKind = verdict === 'main' ? 'mainMode' : verdict === 'unknown' ? 'modeUnknown' : measured;
    brief[bKind]++;
    const briefContent = bKind === 'fileReference' ? 'externalUnverified' : bKind === 'unavailable' ? 'unavailable' : 'notAssessed';
    brief.content[briefContent]++;
    const briefMissing = bKind === 'partial' ? b!.missing : [];
    for (const section of briefMissing) if (Object.hasOwn(brief.missing, section)) brief.missing[section]++;
    const fKind = !finished(r.state) ? 'unfinished' : !f || f.unchecked ? 'unavailable' : !f.missing.length ? 'complete' : f.chars < 80 ? 'silent' : 'incomplete';
    report[fKind]++;
    const structuredOpen = !!structured && !!(structured.failed || structured.notRun || structured.unmet);
    if (fKind !== 'unfinished') {
      report.format[f?.proseMissing ? f.proseMissing.length ? 'proseIncomplete' : 'proseComplete' : 'proseUnknown']++;
      if (f?.structuredInvalid) report.format.structuredInvalid++;
      if (structuredOpen) report.format.structuredOpen++;
    }
    if (f && fKind !== 'unfinished') {
      for (const section of f.missing) if (Object.hasOwn(report.missing, section)) report.missing[section]++;
      if (structured) {
        report.format.structuredValid++;
        report.structured++; report.failed += structured.failed; report.notRun += structured.notRun; report.unmet += structured.unmet;
      }
    }
    if (!s) continue;
    const point = { team: r.team, role: r.role, member: r.key, path: s.path };
    if (s.briefLine && bKind !== 'complete' && bKind !== 'mainMode' && bKind !== 'modeUnknown') examples.push({ ...point, line: s.briefLine, kind: `brief:${bKind}`, missing: briefMissing, briefContent });
    if (s.reportLine && fKind !== 'unfinished') {
      const example = { ...point, line: s.reportLine, missing: f?.missing ?? [], proseMissing: f?.proseMissing };
      if (fKind !== 'complete' || f?.proseMissing?.length) examples.push({ ...example, kind: `report:${f?.unchecked ? 'fileReference' : fKind === 'complete' ? 'prose-incomplete' : fKind}` });
      if (structuredOpen) examples.push({ ...example, kind: 'report:structured-open' });
      if (f?.structuredInvalid) examples.push({ ...example, kind: 'report:structured-invalid' });
    }
  }
  return { brief: { ...brief, missingInForm: brief.missing }, report, examples: capped(examples, limit) };
}

function skillUse(runs: RunStat[], limit: number) {
  const rows = new Map<string, { role: string; name: string; listedRuns: number; unlistedUseRuns: number; coreRuns: number;
    sources: Record<string, number>; reads: { full: number; partial: number; reference: number; partialReference: number; scripts: number; rereadAfterResume: number }; fullReadRuns: number }>();
  let unresolvedNames = 0;
  for (const r of runs) {
    const { skills } = r;
    const accesses = new Set<string>();
    const get = (name: string) => {
      const key = JSON.stringify([r.role, name]);
      const current = rows.get(key) ?? { role: r.role, name, listedRuns: 0, unlistedUseRuns: 0, coreRuns: 0, sources: {},
        reads: { full: 0, partial: 0, reference: 0, partialReference: 0, scripts: 0, rereadAfterResume: 0 }, fullReadRuns: 0 };
      rows.set(key, current);
      return current;
    };
    const resolved = (name: string) => { if (skillName(name)) return true; unresolvedNames++; return false; };
    for (const name of new Set(skills.listed)) {
      if (!resolved(name)) continue;
      const row = get(name);
      row.listedRuns++;
      for (const source of new Set(skills.sources?.[name] ?? ['unknown'])) {
        if (['role', 'optional', 'repository', 'instructions', 'other', 'unknown'].includes(source)) row.sources[source] = (row.sources[source] ?? 0) + 1;
      }
    }
    for (const name of new Set(skills.core)) if (resolved(name)) get(name).coreRuns++;
    const fullyRead = new Set<string>();
    for (const read of skills.read) {
      if (!resolved(read.name)) continue;
      accesses.add(read.name);
      const kind = read.kind === 'partial' || read.partial ? 'partial' : 'full';
      const reads = get(read.name).reads;
      reads[kind]++;
      if (read.afterResume) reads.rereadAfterResume++;
      if (kind === 'full') fullyRead.add(read.name);
    }
    for (const name of fullyRead) get(name).fullReadRuns++;
    for (const doc of skills.docs ?? []) {
      if (!resolved(doc.name)) continue;
      accesses.add(doc.name);
      const reads = get(doc.name).reads;
      reads.reference++;
      if (doc.afterResume) reads.rereadAfterResume++;
      if (doc.partial) reads.partialReference++;
    }
    for (const script of skills.scripts ?? []) if (resolved(script.name)) { accesses.add(script.name); get(script.name).reads.scripts++; }
    for (const name of accesses) if (!skills.listed.includes(name)) get(name).unlistedUseRuns++;
  }
  return { ...capped([...rows.values()].sort((a, b) => b.listedRuns - a.listedRuns || b.unlistedUseRuns - a.unlistedUseRuns || a.name.localeCompare(b.name)), limit), unresolvedNames };
}

function leadWork(runs: RunStat[], sessions: Map<string, SessionSummary>) {
  const leads = runs.filter(r => r.role === 'orchestrator');
  const counts = leadWorkSummary({});
  const mixedParts = {} as NonNullable<RunStat['leadMixedParts']>;
  let checks: RunStat['leadChecks'];
  for (const run of leads) {
    const one = leadWorkSummary(run);
    for (const key of Object.keys(counts) as (keyof typeof counts)[]) counts[key] += one[key];
    if (run.leadChecks) {
      checks ??= { merge: 0, shortTest: 0, acceptance: 0 };
      for (const key of Object.keys(checks) as (keyof typeof checks)[]) checks[key] += run.leadChecks[key];
    }
    for (const key of Object.keys(run.leadMixedParts ?? {}) as (keyof typeof mixedParts)[]) {
      mixedParts[key] = (mixedParts[key] ?? 0) + (run.leadMixedParts?.[key] ?? 0);
    }
  }
  const samples = leads.flatMap(r => (r.leadWorkSamples ?? []).map(sample => ({ ...sample, member: r.key,
    path: sample.line ? sessions.get(recordId(r))?.path : undefined })));
  return { ...counts, checks, mixedParts, evidence: capped(samples, leadWorkSampleLimit) };
}

export const reviewStates = ['notRequested', 'startFailed', 'completed', 'intentionallySkipped', 'unknown'] as const;
type ReviewState = typeof reviewStates[number];
function reviewStatesFor(teamIds: Set<string>, kinds: Map<string, 'main' | 'worktree'>, refs: Map<string, SessionRef>,
  sessions: Map<string, SessionSummary>, runs: RunStat[], start: number, until: number, limit: number) {
  const teams = new Map<string, { mode: 'main' | 'worktree' | 'unknown'; lead: number; incompleteLead: boolean;
    completedRuns: number; endedWithoutReport: number; inProgress: number; attempts: number; failedStarts: number }>();
  const get = (id: string) => {
    let team = teams.get(id);
    if (!team) teams.set(id, team = { mode: kinds.get(id) ?? 'unknown', lead: 0, incompleteLead: false,
      completedRuns: 0, endedWithoutReport: 0, inProgress: 0, attempts: 0, failedStarts: 0 });
    return team;
  };
  for (const id of teamIds) get(id);
  const relevant = new Map(runs.map(r => [recordId(r), r]));
  const reviewed = new Set<string>();
  const addReview = (id: string, state: string, hasResult: boolean) => {
    const team = get(id);
    if (!finished(state)) team.inProgress++;
    else if (state === 'done' && hasResult) team.completedRuns++;
    else if (!hasResult) team.endedWithoutReport++;
    else team.incompleteLead = true;
  };
  for (const [key, { team: id, member: p }] of refs) {
    const s = sessions.get(key);
    if (!s?.active && !relevant.has(key) && (p.at < start || (p.startedAt ?? p.at) > until)) continue;
    const team = get(id);
    if (p.role === 'orchestrator') {
      if (s?.active) team.lead++;
      if (!s || s.malformed || s.malformedTimes || s.reviewDelegation.opaque) team.incompleteLead = true;
      team.attempts += s?.reviewDelegation.attempts ?? 0;
      team.failedStarts += s?.reviewDelegation.errors ?? 0;
    } else if (reviewRole(p.role)) {
      const stat = relevant.get(key);
      const atCutoff = p.at <= until;
      addReview(id, atCutoff ? p.state : stat && stat.endedAt <= until ? stat.state : 'working',
        !!(atCutoff && !p.error && (p.result?.trim() || s?.finalResult) || stat && stat.endedAt <= until && stat.report?.chars));
      reviewed.add(key);
    }
  }
  for (const r of runs) {
    const key = recordId(r), team = get(r.team);
    if (team.mode === 'unknown') team.mode = kindOf(r, kinds);
    if (r.role === 'orchestrator' && !sessions.has(key)) team.incompleteLead = true;
    if (reviewRole(r.role) && !reviewed.has(key)) addReview(r.team, r.endedAt <= until ? r.state : 'working', !!r.report?.chars);
  }
  const counts = Object.fromEntries(reviewStates.map(state => [state, 0])) as Record<ReviewState, number>;
  const rows = [...teams].sort(([a], [b]) => a.localeCompare(b)).map(([team, { lead, incompleteLead, ...row }]) => {
    const noRuns = !row.inProgress && !row.endedWithoutReport;
    const state: ReviewState = row.completedRuns ? 'completed' : row.failedStarts && row.attempts === row.failedStarts && noRuns && !incompleteLead ? 'startFailed'
      : lead && !incompleteLead && !row.attempts && noRuns ? 'notRequested' : 'unknown';
    counts[state]++;
    return { team, ...row, state };
  });
  return { ...capped(rows, limit), counts };
}

export async function retroExport(since: Date, all: boolean, dir = root, now = new Date(), host = hostname()) {
  const start = since.getTime(), until = now.getTime();
  const limit = all ? allLimit : defaultLimit;
  const { drafts, kinds, folders, unreadableDirectories } = retroInventory(dir, start, until);
  const selected = drafts.slice(0, limit);
  const draftFor = new Map(selected.map(d => [d.team, d]));
  const allStats = loadStats(join(dir, 'stats')).filter(valid).map(complete);
  const runRecords = new Map<string, RunStat>();
  for (const r of allStats) if ((runRecords.get(recordId(r))?.endedAt ?? -Infinity) < r.endedAt) runRecords.set(recordId(r), r);
  const inWindow = [...runRecords.values()].filter(r => r.startedAt <= until && (r.startedAt >= start || r.endedAt >= start));
  const inWindowIds = new Set(inWindow.map(recordId));
  const teamIds = new Set([...inWindow.map(r => r.team), ...drafts.map(d => d.team)]);
  const mainIds = new Set([...kinds].filter(([, kind]) => kind === 'main').map(([id]) => id));
  const registeredMainTeams = mainIds.size;
  for (const r of inWindow) if (kindOf(r, kinds) === 'main') mainIds.add(r.team);
  const configs = new Map<string, Presets>();
  const refs = new Map<string, SessionRef>();
  let unreadableParticipantRecords = 0;
  for (const [id, folder] of folders) {
    // Scan leads of extant worktree teams even when no draft has been saved yet.
    const draftPath = draftFor.get(id)?.path;
    for (const path of new Set([folder.path, ...(draftPath ? [dirname(draftPath)] : [])])) {
      const { rows, unreadable } = participantSessions(id, path);
      unreadableParticipantRecords += unreadable;
      for (const ref of rows) {
        const key = identity(id, ref.member.sessionId);
        const previous = refs.get(key)?.member;
        if (!previous || (ref.member.at >= previous.at && (ref.member.sessionFile || !previous.sessionFile))) refs.set(key, ref);
      }
    }
    if (folder.team) configs.set(id, reportPreset(folder.team, draftPath ? dirname(draftPath) : folder.path));
  }

  const sessions = new Map<string, SessionSummary>();
  const errors = new Map<string, { kind: string; count: number; bySide: { lead: number; member: number }; examples: Evidence[] }>();
  const toolErrorsBySide = { lead: 0, member: 0 };
  let sessionsUnreadable = 0, malformedLines = 0, untimedEntries = 0, toolErrorCount = 0;
  const missingSessions: { team: string; member: string; role: string; path?: string; reason: SessionFailure }[] = [];
  let sessionsResolvedViaArchive = 0;
  const missingCounts = { 'not-found': 0, 'read-error': 0, 'no-reference': 0 };
  const sessionTotals = { lead: timing(), member: timing(), sessionsWithActivity: 0, leadSessions: 0, memberSessions: 0 };
  const windowRuns: { team: string; member: string; role: string; path: string; cost: number; turns: number; compactions: number }[] = [];
  const activeMain = new Set<string>();
  const observedDraftRuns = new Map<string, RunStat[]>();
  const evidenceWithoutSessions = new Map(inWindow.map(r => [recordId(r), r]));
  for (const [key, ref] of refs) {
    const p = ref.member, saved = runRecords.get(key), folder = folders.get(ref.team);
    const side = p.role === 'orchestrator' ? 'lead' : 'member';
    const draft = draftFor.get(ref.team);
    const team = folder?.team;
    const role = team && configs.get(ref.team)?.[team.preset]?.[p.role];
    const measure = draft && team && (saved?.startedAt ?? p.startedAt ?? p.at) <= draft.written
      ? { team: { ...team, repo: team.repo || '', worktree: team.worktree || process.cwd() } satisfies Team, until: draft.written, role } : undefined;
    if (!measure && !inWindowIds.has(key) && p.at < start) continue;
    evidenceWithoutSessions.delete(key);
    const summary = await summarizeSession(ref, start, until, reportFilesRequired(p.role, role), saved, (kind, ev) => {
      const item = errors.get(kind) ?? { kind, count: 0, bySide: { lead: 0, member: 0 }, examples: [] };
      item.count++; item.bySide[side]++; toolErrorCount++; toolErrorsBySide[side]++;
      if (item.bySide[side] <= evidenceLimit) item.examples.push(ev);
      errors.set(kind, item);
    }, measure, folder?.archived ? { root: dir, team: ref.team } : undefined, { teamGoalFirst: kinds.get(ref.team) === 'worktree' });
    if (typeof summary === 'string') {
      sessionsUnreadable++;
      missingCounts[summary]++;
      missingSessions.push({ team: ref.team, member: p.key, role: p.role, path: p.sessionFile, reason: summary });
      continue;
    }
    if (summary.source === 'archive') sessionsResolvedViaArchive++;
    sessions.set(key, summary);
    malformedLines += summary.malformed;
    untimedEntries += summary.malformedTimes;
    if (summary.active) {
      sessionTotals.sessionsWithActivity++;
      if (side === 'lead') sessionTotals.leadSessions++;
      else sessionTotals.memberSessions++;
      addTiming(sessionTotals[side], summary.totals);
      if (summary.totals.turns || summary.totals.cost || summary.totals.compactions) windowRuns.push({ team: ref.team, member: p.key, role: p.role, path: summary.path, ...summary.totals });
      if (mainIds.has(ref.team)) activeMain.add(ref.team);
    }
    if (summary.measured && draft) {
      const r = summary.measured;
      r.startedAt = saved?.startedAt ?? r.startedAt;
      r.endedAt = Math.min(saved?.endedAt ?? r.endedAt, draft.written);
      if (saved) {
        const notices = saved.checkpoints?.filter(n => n.at <= draft.written);
        if (notices?.length) r.checkpoints = notices;
        // Prompt/skill metadata from live tracking can be more complete than what the session persisted.
        if (saved.endedAt <= draft.written) {
          if (!r.skills.listed.length) r.skills = saved.skills;
          r.skills.sources = saved.skills.sources ?? r.skills.sources;
          r.brief ??= saved.brief;
          r.report ??= saved.report;
        }
      }
      const items = observedDraftRuns.get(ref.team) ?? [];
      items.push(r);
      observedDraftRuns.set(ref.team, items);
    }
  }

  // Run folders of an archive reached through a link are not followed, as for lost sessions.
  const archiveRoot = join(dir, 'archive') + sep;
  const requestSources: RequestSource[] = [...sessions].flatMap(([key, summary]) => {
    const ref = refs.get(key);
    if (!summary.requests || !ref) return [];
    const folder = folders.get(ref.team);
    const linkedArchive = !!folder && folder.path.startsWith(archiveRoot) && !folder.archived;
    return [{ team: ref.team, member: ref.member.key, role: ref.member.role, path: summary.path, scan: summary.requests, session: ref.member.sessionId,
      ...(folder && !linkedArchive ? { teamPath: folder.path } : {}) }];
  });
  const requests = delegatedRequests(requestSources, runRecords, identity, limit, roundsLimit, until);

  const draftDetails = selected.map(draft => {
    const measured = observedDraftRuns.get(draft.team) ?? [];
    const observed = new Set(measured.map(recordId));
    const savedOnly = [...runRecords.values()].filter(r => r.team === draft.team && r.endedAt <= draft.written && !observed.has(recordId(r)));
    const inputs = [...measured, ...savedOnly];
    const peers = [...runRecords.values()].filter(r => r.team !== draft.team && r.endedAt <= draft.written);
    const currentSignals = retroSignals(draft.team, inputs, peers, dir);
    const measuredSignals = new Set(measured.length ? retroSignals(draft.team, measured, peers, dir) : []);
    const savedSignals = new Set(savedOnly.length ? retroSignals(draft.team, savedOnly, peers, dir) : []);
    const basis = currentSignals.slice(0, signalsLimit).map(signal => measuredSignals.has(signal)
      ? savedSignals.has(signal) ? 'mixed' as const : 'measured' as const
      : savedSignals.has(signal) ? 'saved' as const : 'mixed' as const);
    const signalLines = draft.signals.split(/\r?\n/).map(line => line.replace(/^\s*[-*]\s+/, '').trim()).filter(line => line && line !== 'Nothing stands out.');
    return { team: draft.team, path: draft.path, savedAt: time(draft.written), saved: { runs: draft.runs, turns: draft.turns, cost: draft.cents / 100,
      signals: capped(signalLines.map(shortSignal), signalsLimit) }, current: {
      ...numericTotals(inputs), measuredSessions: measured.length, savedStatsFallback: savedOnly.length,
      leadWork: leadWork(inputs, sessions),
      directLeadCalls: inputs.filter(r => r.role === 'orchestrator').reduce((n, r) => n + directCount(r), 0),
      signals: { ...capped(currentSignals.map(shortSignal), signalsLimit), basis },
    } };
  });

  const mainMembers = inWindow.filter(r => kindOf(r, kinds) === 'main' && r.role !== 'orchestrator');
  const mainStarted = mainMembers.filter(r => r.startedAt >= start);
  const runMainIds = new Set(mainMembers.map(r => r.team));
  for (const id of runMainIds) activeMain.add(id);
  const runRow = (r: RunStat) => ({ team: r.team, member: r.key, role: r.role, mode: kindOf(r, kinds), path: sessions.get(recordId(r))?.path,
    startedAt: time(r.startedAt), endedAt: time(r.endedAt), cost: r.cost, turns: r.turns, compactions: r.compactions, state: r.state });
  const roles = new Map<string, RunStat[]>();
  for (const r of inWindow) {
    const group = roles.get(r.role) ?? [];
    group.push(r);
    roles.set(r.role, group);
  }
  const checkpoints = inWindow.flatMap(r => (r.checkpoints ?? []).filter(n => n.at >= start && n.at <= until)
    .map(({ at, level, mailId, cost, turns, compactions, lastOutputAt }) => ({ team: r.team, member: r.key, role: r.role,
      path: sessions.get(recordId(r))?.path, at: time(at), level, mailId, cost, turns, compactions, lastOutputAt })))
    .sort((a, b) => b.cost - a.cost || a.at.localeCompare(b.at));
  const overlap = [];
  let overlaps = 0;
  const overlapGroups = new Map<string, RunStat[]>();
  for (const r of inWindow) {
    if (!r.readPaths?.length) continue;
    const id = `${r.team}/${r.role}`;
    const group = overlapGroups.get(id) ?? [];
    group.push(r);
    overlapGroups.set(id, group);
  }
  for (const group of overlapGroups.values()) for (const { first, next, shared, smaller } of sequentialReadOverlap(group)) {
    overlaps++;
    if (overlap.length < limit) overlap.push({ team: first.team, role: first.role, first: first.key, next: next.key, shared, smaller,
      firstPath: sessions.get(recordId(first))?.path, nextPath: sessions.get(recordId(next))?.path });
  }
  const kindsWithSamples = [...errors.values()].sort(byCount).map(({ kind, count, bySide, examples }) => ({ kind, count, bySide,
    examples: { total: count, omitted: count - examples.length, items: examples } }));

  return { schemaVersion: retroSchemaVersion, host, window: { since: since.toISOString(), until: now.toISOString(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    bases: { drafts: 'retro.md mtime; current signals measured through draft save time',
      runs: 'latest whole-run stat snapshots whose lifetime overlaps window, including usage outside either boundary; main also shows starts only',
      sessions: 'timestamped JSONL entries in window, including responses from runs started earlier' } },
    coverage: { registeredMainTeams, knownMainTeams: mainIds.size, teamsWithRunsOrDrafts: teamIds.size, sessionsRead: sessions.size,
      unreadableDirectories, unreadableParticipantRecords, sessionsUnreadable, malformedLines, untimedEntries,
      sessionsResolvedViaArchive, sessionsNotFound: missingCounts['not-found'], sessionReadErrors: missingCounts['read-error'],
      sessionsWithoutReference: missingCounts['no-reference'], missingSessions: capped(missingSessions, limit), runStatsWithoutSessionRef: evidenceWithoutSessions.size },
    worktreeDrafts: { total: drafts.length, omitted: drafts.length - draftDetails.length, items: draftDetails,
      savedTotals: { runs: drafts.reduce((n, d) => n + d.runs, 0), cost: drafts.reduce((n, d) => n + d.cents, 0) / 100 } },
    mainActivity: { memberStatsOnly: true, activeTeams: activeMain.size, teamsWithRuns: runMainIds.size,
      inProgress: mainMembers.filter(r => !finished(r.state)).length, startedInWindow: numericTotals(mainStarted),
      overlappingWindow: numericTotals(mainMembers), teams: capped([...runMainIds].sort().map(team => ({ team, ...numericTotals(mainMembers.filter(r => r.team === team)) })), limit) },
    runTotals: numericTotals(inWindow), roleTotals: capped([...roles].map(([role, runs]) => ({ role, ...numericTotals(runs) })).sort((a, b) => b.cost - a.cost || a.role.localeCompare(b.role)), limit),
    sessionTotals, expensiveRuns: capped([...inWindow].sort((a, b) => b.cost - a.cost || a.startedAt - b.startedAt).map(runRow), limit),
    expensiveSessionWindows: capped(windowRuns.sort((a, b) => b.cost - a.cost || b.turns - a.turns), limit),
    checkpointNotices: capped(checkpoints, limit), toolErrors: { count: toolErrorCount, bySide: toolErrorsBySide, kinds: capped(kindsWithSamples, limit) },
    checks: checks(inWindow, sessions, kinds, limit), skillUse: skillUse(inWindow, limit),
    // Calls and member starts inside the window; the earlier call that decides a rank may be older.
    skillSearch: skillHitSummary([...runRecords.values()].filter(r => kindOf(r, kinds) !== 'main'), { since: start, until }),
    reviews: reviewStatesFor(teamIds, kinds, refs, sessions, inWindow, start, until, limit),
    requests,
    sequentialReadOverlap: { total: overlaps, omitted: overlaps - overlap.length, items: overlap } };
}
export type RetroExport = Awaited<ReturnType<typeof retroExport>>;