import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { leadActivity, leadCheckMayRunLong, workBash, type Coordination, type WorkBash } from './lead-bash.ts';
import { briefCheck, reportCheck } from './brief-report.ts';
import { countTool, hasAccess, recordAccess, recordBrief, recordListedSkills, recordReadPath, scoutReadPath, textOf, toolAccess, type ToolSample } from './run-record.ts';
import { isRevivalNotice } from './step.ts';
import { getTeam, locked, members, namePattern, readJson, root, teamDir, writeJson, type Participant, type Team } from './registry.ts';
import { presetCatalog, type Presets, type Role } from './presets.ts';
import { mainTeamId } from './main-team.ts';
import { inside } from './skills.ts';
import { maxSkillSearches, skillSearchFrom, type SkillSearchRecord } from './skill-hits.ts';
import { notifyCheckpoint, readCheckpointLimits, type CheckpointLimits, type CheckpointNotice } from './checkpoint.ts';
import { candidateRework, coordinatorQuality, hasQualityInput, qualityTaskId, reviewerFindings, type QualityInput, type RunQuality } from './quality.ts';
import { runSessionFile } from './runtime/index.ts';

// One record per participant session: which skills it was offered, read, or ran scripts from, and
// what the run cost. Records outlive their teams (teams are archived), so role and skill choices can be
// judged on what happened rather than guessed again for every team.
export const statsDir = join(root, 'stats');
export const runPath = (dir: string, team: string, key: string, sessionId: string) => join(dir, `${team}-${key}-${sessionId.slice(0, 13)}.json`);
// partial: a read tool call with a limit or an offset past the first line, or a shell command that
// does not print the file whole (wc, ls, grep, head, sed -n and the like).
// docs: how many documents the skill's folder held besides SKILL.md when it was read.
export interface SkillRead { name: string; turn: number; chars: number; kind?: 'full' | 'partial'; partial?: boolean; docs?: number }
// A document inside a skill's folder (references/…), which SKILL.md points to for part of the work.
export interface SkillDoc { name: string; file: string; turn: number; kind?: 'reference'; partial?: boolean }
export type SkillSource = 'role' | 'optional' | 'repository' | 'instructions' | 'other';
// One observation per distinct script named by an execution tool call, not proof of success.
export interface SkillScript { name: string; file: string; turn: number }
export interface RunStat {
  v: 1; team: string; teamKind?: 'main' | 'worktree'; preset: string; repo: string; role: string; key: string; sessionId: string;
  task?: string; startedAt: number; endedAt: number; state: string; resumed: boolean; models: string[];
  turns: number; tokens: { input: number; cacheRead: number; cacheWrite: number; output: number }; cost: number; maxContext: number;
  compactions?: number; lastOutputAt?: number; checkpoints?: CheckpointNotice[];
  // Tool calls by name, without skill reads. Older records lack it.
  tools?: Record<string, number>;
  watchBash?: number; // Shell calls that only inspect processes, time, or member notes, logs and artifacts.
  coordinationBash?: number; // Unsplit HAM/Git coordination in older records.
  coordination?: Partial<Record<Coordination, Partial<Record<'read' | 'bash', number>>>>;
  leadBash?: Partial<Record<WorkBash, number>>;
  // Leads only: each team_skills call, with the skills it showed in order. See skill-hits.ts.
  skillSearches?: SkillSearchRecord[];
  // Distinct files successfully opened with read by a scout, relative to its checkout when possible.
  readPaths?: string[];
  // skip: the member's reason when it declared that no listed skill fits (skill_skip).
  skills: { listed: string[]; listedChars: number; sources?: Record<string, SkillSource[]>; core?: string[]; extra?: string[]; read: SkillRead[]; skip?: string; docs?: SkillDoc[]; scripts?: SkillScript[] };
  // Members only: headings the lead's brief left out, and required content missing from the final report.
  brief?: { chars: number; missing: string[]; unchecked?: 'file reference' };
  // skills: listed skills the report's Checks section names, to compare with the reads on record.
  report?: { chars: number; missing: string[]; unchecked?: 'file reference'; skills?: string[]; structured?: { failed: number; notRun: number; unmet: number } };
  quality?: RunQuality;
}
// The real location of a path that may not exist yet: its nearest existing parent is resolved through
// symbolic links (macOS keeps /var -> /private/var) and the missing rest is appended. A path from a tool call
// and the team's worktree can name one place through different links, so they are compared in this form.
function realLocation(path: string): string {
  try { return realpathSync(path); }
  catch {
    const parent = dirname(path);
    return parent === path ? path : join(realLocation(parent), basename(path));
  }
}
export const ended = (state: string) => state === 'done' || state === 'failed' || state === 'stopped';

export function trackRun(pi: ExtensionAPI, team: Team, row: () => Participant | undefined, filesRequired = (_role: string) => true,
  options: { checkpoints?: boolean; role?: (role: string) => Role | undefined } = {}) {
  let stat: RunStat | undefined;
  let limits: CheckpointLimits | false = false;
  let lastFailedNoticeAt = -Infinity;
  let listed: { name: string; dir: string }[] = [];
  const pending = new Map<string, ToolSample>();
  const timedChecks = new Map<string, unknown>();
  const file = () => stat && runPath(statsDir, stat.team, stat.key, stat.sessionId);
  const save = () => {
    const p = row();
    const run = stat;
    if (!run || !p) return;
    run.key = p.key; run.state = p.state; run.endedAt = Date.now();
    if (run.resumed && !run.task) run.task = p.task;
    try {
      const path = file()!;
      if (run.role === 'orchestrator') { writeJson(path, run); return; }
      if (ended(p.state)) {
        const result = p.error ? undefined : p.result;
        run.report = reportCheck(result, run.skills.listed, filesRequired(p.role));
        if (p.state === 'done') {
          const automatic = (run.quality ??= {}).automatic ??= {};
          if (result?.trim() && automatic.firstResultAt === undefined) {
            automatic.firstResultAt = run.endedAt;
            if (automatic.taskId) automatic.candidateReworkCount = candidateRework(run, loadStats(statsDir, run.team));
            // A verification pass after a resume must not erase the initial findings or turn unknown into zero.
            automatic.reviewerFindings = reviewerFindings(p.role, result);
          }
        }
      }
      locked(`${path}.lock`, () => {
        // A coordinator can annotate the record while this process is still shutting down or after a resume.
        try {
          const current = readJson<RunStat>(path);
          if (current?.sessionId === run.sessionId && current.quality?.coordinator) (run.quality ??= {}).coordinator = current.quality.coordinator;
        } catch { /* Replace a damaged stats record with the live measurement. */ }
        writeJson(path, run);
      });
    } catch { /* statistics never block the team */ }
  };
  // Use the same child events that keep the member row live on the board.
  const checkpoint = () => {
    const p = row();
    if (!stat || !limits || p?.state !== 'working') return;
    const now = Date.now();
    if (now < lastFailedNoticeAt + 60_000) return; // Do not hammer an offline or full mailbox.
    try {
      const notice = notifyCheckpoint({ team: team.id, key: p.key }, p.role,
        { cost: stat.cost, turns: stat.turns, compactions: stat.compactions ?? 0, lastOutputAt: stat.lastOutputAt },
        limits, stat.checkpoints?.at(-1)?.level, now, undefined, stat.sessionId);
      if (!notice) return;
      (stat.checkpoints ??= []).push(notice);
      save();
    } catch { lastFailedNoticeAt = now; } // A notice must never block an active member.
  };
  pi.on('session_start', (event, ctx) => {
    const p = row();
    if (!p) return;
    const sessionId = ctx.sessionManager.getSessionId();
    const blank: RunStat = { v: 1, team: team.id, teamKind: team.kind ?? 'worktree', preset: team.preset, repo: basename(team.repo), role: p.role, key: p.key, sessionId,
      startedAt: Date.now(), endedAt: Date.now(), state: p.state, resumed: false, models: [], turns: 0,
      tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, cost: 0, maxContext: 0, skills: { listed: [], listedChars: 0, read: [] } };
    stat = blank;
    // A resumed member reopens its session: keep counting on the same record.
    let previous: RunStat | undefined;
    let unreadable = false;
    try {
      const stored = readJson<RunStat>(file()!);
      if (stored?.sessionId === sessionId) {
        previous = stored;
        stat = { ...stored, teamKind: blank.teamKind, resumed: true };
      }
    } catch { unreadable = true; /* Mail can still recover sent checkpoints. */ }
    if (stat.role !== 'orchestrator') {
      const automatic = (stat.quality ??= {}).automatic ??= {};
      if (automatic.resumeCount !== undefined) automatic.resumeCount++;
      else if (previous && !previous.resumed) automatic.resumeCount = 1;
      else if (!previous && !unreadable && event.reason !== 'resume' && event.reason !== 'reload') automatic.resumeCount = 0;
      // The lifetime count of a legacy resumed session is unknown.
    }
    stat.compactions = ctx.sessionManager.getEntries().filter(e => e.type === 'compaction').length;
    if (isRevivalNotice(stat.task)) { delete stat.brief; delete stat.task; }
    limits = false;
    lastFailedNoticeAt = -Infinity;
    if (options.checkpoints) try { limits = readCheckpointLimits(); }
    catch (e) {
      const warning = `pi-team: checkpoints disabled: ${e instanceof Error ? e.message : String(e)}.`;
      if (ctx.hasUI) ctx.ui.notify(warning, 'warning'); else process.stderr.write(`${warning}\n`);
    }
  });
  pi.on('before_agent_start', event => {
    if (!stat) return;
    listed = recordListedSkills(stat, event.systemPrompt, team.worktree, options.role?.(stat.role));
    if (event.messageType === 'user') {
      const automatic = stat.quality?.automatic;
      if (automatic && !stat.resumed && !stat.task) {
        if (isRevivalNotice(event.prompt)) delete automatic.resumeCount;
        else if (!briefCheck(event.prompt).unchecked) automatic.taskId = qualityTaskId(event.prompt);
      }
      recordBrief(stat, event.prompt);
    }
  });
  pi.on('turn_end', event => {
    if (!stat || event.message.role !== 'assistant') return;
    const m = event.message as AssistantMessage;
    const u = m.usage;
    if (!u) return;
    stat.turns++;
    stat.tokens.input += u.input ?? 0; stat.tokens.cacheRead += u.cacheRead ?? 0;
    stat.tokens.cacheWrite += u.cacheWrite ?? 0; stat.tokens.output += u.output ?? 0;
    stat.cost += u.cost?.total ?? 0;
    stat.maxContext = Math.max(stat.maxContext, (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0));
    if (m.provider !== 'team' && !stat.models.includes(`${m.provider}/${m.model}`)) stat.models.push(`${m.provider}/${m.model}`);
    checkpoint();
  });
  pi.on('session_compact', () => {
    if (!stat) return;
    stat.compactions = (stat.compactions ?? 0) + 1;
    checkpoint();
  });
  if (options.checkpoints) pi.on('tool_result', (e, ctx) => {
    if (!stat || e.isError) return;
    const path = e.input.path ?? e.input.filePath ?? e.input.saveDir;
    const artifacts = realLocation(join(team.worktree, 'artifacts'));
    const written = ['write', 'edit', 'codex_generate_image'].includes(e.toolName) && typeof path === 'string' ? realLocation(resolve(ctx.cwd, path)) : undefined;
    const artifact = written !== undefined && (inside(artifacts, written) || e.toolName === 'codex_generate_image' && written === artifacts);
    const report = (e.toolName === 'team_send' && (e.input.to === 'lead' || e.input.to === `lead@${team.id}`) &&
        e.content.some(c => c.type === 'text' && /"state":"sent"/.test(c.text)));
    if (artifact || report) stat.lastOutputAt = Date.now();
  });
  // The lead's team_skills output order, kept so the retro can compare it with the skills members then use.
  pi.on('tool_result', e => {
    if (!stat || stat.role !== 'orchestrator' || e.toolName !== 'team_skills' || e.isError) return;
    const call = skillSearchFrom(e.details, Date.now());
    if (!call) return;
    stat.skillSearches = [...(stat.skillSearches ?? []), call].slice(-maxSkillSearches);
    save();
  });
  pi.on('tool_execution_start', (e, ctx) => {
    if (stat) {
      countTool(stat, e.toolName, e.args);
      if (stat.role === 'orchestrator' && leadCheckMayRunLong(e.toolName, e.args)) timedChecks.set(e.toolCallId, e.args);
    }
    if (stat && e.toolName === 'skill_skip') stat.skills.skip = String((e.args as { reason?: unknown } | undefined)?.reason ?? '').slice(0, 300);
    if (!stat) return;
    const access = toolAccess(e.toolName, e.args, listed);
    const readPath = scoutReadPath(stat, e.toolName, e.args, access, ctx.cwd, team.worktree);
    if (readPath || hasAccess(access)) pending.set(e.toolCallId, { access, turn: stat.turns + 1, readPath });
  });
  pi.on('tool_execution_end', e => {
    if (timedChecks.has(e.toolCallId) && stat?.leadBash && e.durationMs !== undefined) {
      const kind = leadActivity('bash', timedChecks.get(e.toolCallId), e.durationMs);
      if (workBash(kind) && kind !== 'acceptance') {
        stat.leadBash.acceptance = (stat.leadBash.acceptance ?? 0) - 1;
        stat.leadBash[kind] = (stat.leadBash[kind] ?? 0) + 1;
      }
    }
    timedChecks.delete(e.toolCallId);
    const entry = pending.get(e.toolCallId);
    pending.delete(e.toolCallId);
    if (!stat || !entry) return;
    recordReadPath(stat, entry.readPath, e.isError);
    if (hasAccess(entry.access)) {
      recordAccess(stat, entry.access, entry.turn, textOf(e.result), e.isError);
      // Save now so skill activity also shows in /team stats while a long run is working.
      save();
    }
  });
  pi.on('agent_settled', save);
  pi.on('session_shutdown', save);
}

export function legacyMainLead(stat: RunStat) {
  if (stat.role !== 'orchestrator' || stat.key !== 'lead' || !namePattern.test(stat.team) || typeof stat.sessionId !== 'string') return false;
  if (stat.team !== mainTeamId(stat.sessionId)) return false;
  try {
    // A formerly imported lead record may outlive its main team. A worktree team with an
    // intentionally similar ID still counts as a worktree team while its registry record exists.
    const team = getTeam(stat.team) ?? readJson<Team>(join(root, 'archive', stat.team, 'team.json'));
    return !team || team.kind === 'main';
  } catch { return false; }
}
export function loadStats(dir = statsDir, team?: string) {
  let files: string[] = [];
  try { files = readdirSync(dir).filter(f => f.endsWith('.json') && (!team || f.startsWith(`${team}-`))); } catch { return []; }
  return files.flatMap(f => {
    try { const s = readJson<RunStat>(join(dir, f)); return s?.v === 1 && (!team || s.team === team) && !legacyMainLead(s) ? [s] : []; }
    catch { return []; }
  });
}

// The coordinator names a member by its key, but often by what it launched: the role (or the agent
// name pi-team.<role> / pi-team.<preset>-<role>) or a native run id. Resolve those to one finished
// member, and list the finished ones when that fails, so one retry is enough.
function qualityTarget(team: string, name: string, rows: readonly Participant[]) {
  const finished = rows.filter(row => row.role !== 'orchestrator' && row.state === 'done');
  const byKey = rows.find(row => row.key === name && row.role !== 'orchestrator');
  if (byKey?.state === 'done') return byKey;
  const sessionFile = byKey ? undefined : runSessionFile(teamDir(team), name);
  const matches = byKey ? [] : sessionFile ? finished.filter(row => row.sessionFile === sessionFile)
    : finished.filter(row => name === row.role || new RegExp(`^pi-team\\.(?:[\\w.]+-)?${row.role.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).test(name));
  if (matches.length === 1) return matches[0];
  const list = finished.map(row => `${row.key} (${row.role})`).join(', ') || 'none';
  throw new Error(`${matches.length > 1 ? `${name} matches more than one finished member` : `No finished member ${name} in this team`}. Finished members: ${list}.`);
}
export function recordMemberQuality(team: string, input: QualityInput, source: 'team_report' | 'team_record_quality',
  dir = statsDir, rows = members(team), at = Date.now()) {
  const seen = new Set<string>();
  const targets = input.map(item => {
    const member = qualityTarget(team, item.member, rows);
    if (seen.has(member.key)) throw new Error(`Duplicate quality entry for ${member.key}.`);
    if (!hasQualityInput(item)) throw new Error(`Provide a quality value for ${item.member}.`);
    seen.add(member.key);
    return { item, member, path: runPath(dir, team, member.key, member.sessionId) };
  });
  const read = ({ member, path }: typeof targets[number]) => {
    const stat = readJson<RunStat>(path);
    if (stat?.v !== 1 || stat.team !== team || stat.key !== member.key || stat.sessionId !== member.sessionId || stat.state !== 'done')
      throw new Error(`No finished run record for ${member.key}; wait for the member to finish saving its result.`);
    return stat;
  };
  const update = (target: typeof targets[number]) => {
    const stat = read(target);
    (stat.quality ??= {}).coordinator = coordinatorQuality(stat.quality.coordinator, target.item, source, at);
    return stat;
  };
  targets.forEach(update); // Reject invalid targets or values before writing any entry.
  for (const target of targets) locked(`${target.path}.lock`, () => writeJson(target.path, update(target)));
  return `Recorded quality for ${targets.map(t => t.member.key).join(', ')}.`;
}
export function reportPreset(team: Team, dir: string): Presets {
  try {
    const captured = readJson<Presets>(join(dir, 'preset.json'));
    if (captured) return captured;
    const cwd = team.worktree || (team.repo && isAbsolute(team.repo) && existsSync(team.repo) ? team.repo : undefined);
    return cwd ? presetCatalog(cwd).presets : {};
  } catch { return {}; }
}
