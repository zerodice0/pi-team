import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { countTool, hasAccess, recordAccess, recordBrief, recordListedSkills, recordReadPath, scoutReadPath, textOf, toolAccess, type ToolSample } from './run-record.ts';
import { leadTrackDuration } from './lead-bash.ts';
import { reportCheck } from './brief-report.ts';
import { isRevivalNotice } from './step.ts';
import { mkdir, readJson, root, writeJson, type Participant, type Snapshot, type Team } from './registry.ts';
import { reportFilesRequired, type Role } from './presets.ts';
import { ended, reportPreset, runPath, statsDir, type RunStat } from './stats.ts';

export function sessionRunMeasurement(team: Team, p: Participant, role?: Role) {
  const stat: RunStat = { v: 1, team: team.id, teamKind: team.kind ?? 'worktree', preset: team.preset, repo: basename(team.repo), role: p.role, key: p.key, sessionId: p.sessionId,
    startedAt: p.startedAt ?? p.at, endedAt: p.at, state: p.state, resumed: false, models: [], turns: 0,
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, cost: 0, maxContext: 0, skills: { listed: [], listedChars: 0, read: [] } };
  let listed: { name: string; dir: string }[] = [];
  const calls = new Map<string, ToolSample & { tool: string; args: unknown; line?: number; timed: boolean }>();
  const observe = (e: any, line?: number) => {
    if (e.type === 'compaction') stat.compactions = (stat.compactions ?? 0) + 1;
    if (e.type !== 'message' || !e.message) return;
    const m = e.message;
    if (m.role === 'system') {
      const prompt = typeof m.content === 'string' && m.content ? m.content : Object.values(m.sections ?? {}).join('\n');
      listed = recordListedSkills(stat, prompt, team.worktree, role);
    } else if (m.role === 'user') {
      const text = typeof m.content === 'string' ? m.content : (m.content ?? []).map((c: any) => c.text ?? '').join('\n');
      recordBrief(stat, text);
    } else if (m.role === 'assistant' && m.usage) {
      const u = m.usage;
      stat.turns++;
      stat.tokens.input += u.input ?? 0; stat.tokens.cacheRead += u.cacheRead ?? 0; stat.tokens.cacheWrite += u.cacheWrite ?? 0; stat.tokens.output += u.output ?? 0;
      stat.cost += u.cost?.total ?? 0;
      stat.maxContext = Math.max(stat.maxContext, (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0));
      const model = `${m.provider}/${m.model}`;
      if (m.provider !== 'team' && !stat.models.includes(model)) stat.models.push(model);
      for (const c of m.content ?? []) {
        if (c.type !== 'toolCall' || typeof c.name !== 'string') continue;
        const timed = leadTrackDuration(c.name, c.arguments) && p.role === 'orchestrator';
        if (!timed) countTool(stat, c.name, c.arguments, Infinity, { turn: stat.turns, line, callId: c.id });
        const access = toolAccess(c.name, c.arguments, listed);
        const readPath = scoutReadPath(stat, c.name, c.arguments, access, team.worktree, team.worktree);
        if (timed || readPath || hasAccess(access)) calls.set(c.id, { access, turn: stat.turns, readPath, tool: c.name, args: c.arguments, line, timed });
      }
    } else if (m.role === 'toolResult') {
      const entry = calls.get(m.toolCallId);
      calls.delete(m.toolCallId);
      if (entry) {
        if (entry.timed) countTool(stat, entry.tool, entry.args, m.durationMs ?? Infinity, { turn: entry.turn, line: entry.line, callId: m.toolCallId });
        recordReadPath(stat, entry.readPath, m.isError === true);
        if (hasAccess(entry.access)) recordAccess(stat, entry.access, entry.turn, textOf(m), m.isError === true);
      }
    }
  };
  const finish = (filesRequired: boolean, result = p.error ? undefined : p.result) => {
    // A timed check without a result cannot be assumed to have been short.
    for (const [callId, entry] of calls) if (entry.timed) countTool(stat, entry.tool, entry.args, Infinity, { turn: entry.turn, line: entry.line, callId });
    if (stat.resumed && !stat.task && !isRevivalNotice(p.task)) stat.task = p.task;
    if (p.role !== 'orchestrator' && ended(p.state)) stat.report = reportCheck(result, stat.skills.listed, filesRequired);
    return stat.turns ? stat : undefined;
  };
  return { observe, finish };
}
function fromSession(team: Team, p: Participant, filesRequired: boolean, role?: Role): RunStat | undefined {
  if (!p.sessionFile || !existsSync(p.sessionFile)) return;
  const measurement = sessionRunMeasurement(team, p, role);
  for (const line of readFileSync(p.sessionFile, 'utf8').split('\n')) {
    let entry: unknown;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry) measurement.observe(entry);
  }
  return measurement.finish(filesRequired);
}
// Rebuild records from the session files of current and archived teams, for runs that finished
// before pi-team recorded them itself. Existing records are left alone.
export function backfillStats(dry = false) {
  const out: string[] = [];
  const dirs = [...readdirSync(root).map(n => join(root, n)), ...(existsSync(join(root, 'archive')) ? readdirSync(join(root, 'archive')).map(n => join(root, 'archive', n)) : [])]
    .filter(d => existsSync(join(d, 'team.json')));
  let written = 0;
  let kept = 0;
  for (const dir of dirs) {
    let team: Team | undefined;
    try { team = readJson<Team>(join(dir, 'team.json')); } catch { continue; }
    if (!team) continue;
    const presets = reportPreset(team, dir);
    const people = new Map<string, Participant>();
    if (team.kind !== 'main') {
      const lead = readJson<Participant>(join(dir, 'lead.json'));
      if (lead) people.set('lead', lead);
    }
    for (const m of readJson<Snapshot>(join(dir, 'members.json'))?.members ?? []) people.set(m.key, m);
    if (existsSync(join(dir, 'members'))) for (const f of readdirSync(join(dir, 'members'))) {
      const m = readJson<Participant>(join(dir, 'members', f));
      if (m && (!people.get(m.key) || m.at >= people.get(m.key)!.at)) people.set(m.key, m);
    }
    for (const p of people.values()) {
      if (team.kind === 'main' && p.role === 'orchestrator') continue;
      const file = runPath(statsDir, team.id, p.key, p.sessionId);
      if (existsSync(file)) { kept++; continue; }
      const role = presets[team.preset]?.[p.role];
      const stat = fromSession(team, p, reportFilesRequired(p.role, role), role);
      if (!stat) continue;
      out.push(`${team.id} ${p.key}: ${stat.turns} turns, listed ${stat.skills.listed.length}, read ${[...new Set(stat.skills.read.map(r => r.name))].join(', ') || 'none'}`);
      if (!dry) { mkdir(statsDir); writeJson(file, stat); }
      written++;
    }
  }
  out.push(`${dry ? 'would write' : 'wrote'} ${written} records, kept ${kept} existing, from ${dirs.length} team directories`);
  return out.join('\n');
}
