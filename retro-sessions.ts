import { closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, readdirSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { readJson, type Participant, type Snapshot, type Team } from './registry.ts';
import { briefCheck, reportCheck } from './brief-report.ts';
import { sessionRunMeasurement } from './stats-import.ts';
import type { RunStat } from './stats.ts';
import type { Role } from './presets.ts';
import { isRevivalNotice } from './step.ts';
import { requestTracker, type RequestScan } from './retro-requests.ts';

export type SessionRef = { team: string; member: Participant };
export type Evidence = { team: string; member: string; role: string; path: string; line: number };
export type Timing = { turns: number; cost: number; compactions: number };
export const finished = (state: string) => ['done', 'failed', 'stopped'].includes(state);
export const identity = (team: string, sessionId: string) => `${team}/${sessionId}`;
export const timing = (): Timing => ({ turns: 0, cost: 0, compactions: 0 });
export function addTiming(total: Timing, run: { turns: number; cost: number; compactions?: number }) {
  total.turns += run.turns; total.cost += run.cost; total.compactions += run.compactions ?? 0;
}

export function participantSessions(team: string, path: string) {
  const rows = new Map<string, SessionRef>();
  let unreadable = 0;
  const add = (member?: Participant) => {
    if (!member || typeof member.sessionId !== 'string' || typeof member.key !== 'string' || typeof member.role !== 'string') return;
    const replaced = rows.get(member.sessionId)?.member;
    if (!replaced || member.at >= replaced.at) rows.set(member.sessionId, { team, member: { ...member, sessionFile: member.sessionFile ?? replaced?.sessionFile } });
  };
  const read = <T>(file: string) => {
    try { return readJson<T>(file); } catch { unreadable++; }
  };
  add(read<Participant>(join(path, 'lead.json')));
  const snapshot = read<Snapshot>(join(path, 'members.json'))?.members;
  if (Array.isArray(snapshot)) snapshot.forEach(add);
  try {
    for (const file of readdirSync(join(path, 'members'), { withFileTypes: true })) {
      if (file.isFile() && file.name.endsWith('.json')) add(read<Participant>(join(path, 'members', file.name)));
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unreadable++; }
  return { rows: [...rows.values()], unreadable };
}

const time = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' ? Date.parse(value) : NaN;
const contents = (value: unknown): string => typeof value === 'string' ? value : Array.isArray(value)
  ? value.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n') : '';
const terminalAssistant = (reason: unknown) => reason === 'stop' || reason === 'end_turn';
export function toolErrorKind(tool: string, message: string) {
  // Bucket known failures without exporting their messages, command arguments or tool output.
  if (/^(?:member_|subagent|subagents_|team_route)/.test(tool)) {
    if (/unknown team agent\b/i.test(message)) return 'delegation:unknown-agent';
    if (/workflow.{0,100}(?:not allowed|not supported|forbidden|team role)/i.test(message)) return 'delegation:workflow';
    if (/already running|still running|cannot resume.*running/i.test(message)) return 'delegation:already-running';
    if (/no (?:active )?foreground|foreground.*(?:not found|not running)/i.test(message)) return 'delegation:no-foreground';
    if (/unknown run|run (?:id )?not found|could not find.*run|no run found/i.test(message)) return 'delegation:unknown-run';
  }
  if (tool === 'team_send') {
    if (/4[,.]?096|exceeds?.*bytes|body.*too (?:large|long)/i.test(message)) return 'mail:too-large';
    if (/replyTo|reply to.*(?:unknown|invalid)/i.test(message)) return 'mail:invalid-reply';
  }
  return /^[\w.-]{1,80}$/.test(tool) ? `${tool}:error` : 'other-tool:error';
}

type DraftCutoff = { team: Team; until: number; role?: Role };
export type SessionFailure = 'no-reference' | 'not-found' | 'read-error';
type ArchiveRef = { root: string; team: string };
export const reviewRole = (role: unknown) => typeof role === 'string' && /^(?:reviewer|[a-z\w-]+-reviewer)$/.test(role);
export type SessionSummary = {
  reviewDelegation: { attempts: number; errors: number; opaque: boolean };
  finalResult: boolean;
  source: 'recorded' | 'archive';
  totals: Timing; active: boolean; malformed: number; malformedTimes: number;
  brief?: RunStat['brief']; report?: RunStat['report']; briefLine?: number; reportLine?: number;
  measured?: RunStat; path: string;
  // Orchestrator sessions only, when the caller asked for delegated requests.
  requests?: RequestScan;
};

// A missing recorded path can only map to the exact session name under a registered archive.
// Use canonical root aliases (/var vs /private/var), but never normalize the recorded path itself.
function archivedSession(recorded: string, archive: ArchiveRef) {
  const name = basename(recorded);
  if (!/^[\w.-]+\.jsonl$/.test(name)) return;
  const root = realpathSync(archive.root);
  const relative = [archive.team, 'sessions', name];
  if (recorded !== join(resolve(archive.root), ...relative) && recorded !== join(root, ...relative)) return;
  const parent = join(root, 'archive');
  const team = join(parent, archive.team);
  const sessions = join(team, 'sessions');
  const path = join(sessions, name);
  for (const dir of [parent, team, sessions]) if (!lstatSync(dir).isDirectory()) throw new Error('Invalid archive directory');
  if (realpathSync(sessions) !== sessions) throw new Error('Archive directory moved');
  return path;
}
const failure = (error: unknown): SessionFailure => (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not-found' : 'read-error';
function sessionInput(path: string, requireCanonical = false) {
  const before = lstatSync(path);
  if (!before.isFile()) throw new Error('Not a regular session file');
  // Do not follow a replacement link or read from a different inode after the path check.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || before.dev !== opened.dev || before.ino !== opened.ino || requireCanonical && realpathSync(path) !== path) {
      throw new Error('Session file moved');
    }
    return createReadStream(path, { fd, encoding: 'utf8' });
  } catch (error) { closeSync(fd); throw error; }
}

export async function summarizeSession(ref: SessionRef, since: number, until: number, filesRequired: boolean,
  stat: RunStat | undefined, onError: (kind: string, evidence: Evidence) => void, draft?: DraftCutoff, archive?: ArchiveRef, requestOptions?: { teamGoalFirst: boolean }): Promise<SessionSummary | SessionFailure> {
  const p = ref.member;
  let path = p.sessionFile;
  if (typeof path !== 'string' || !isAbsolute(path) || !path.endsWith('.jsonl')) return 'no-reference';
  let source: SessionSummary['source'] = 'recorded';
  let input: ReturnType<typeof sessionInput>;
  try { input = sessionInput(path); }
  catch (error) {
    if (failure(error) !== 'not-found' || !archive) return failure(error);
    try {
      const resolved = archivedSession(path, archive);
      if (!resolved) return 'not-found';
      path = resolved;
      input = sessionInput(path, true);
      source = 'archive';
    } catch (archiveError) { return failure(archiveError); }
  }
  const beforeDraft = draft && p.at <= draft.until;
  // A later participant row cannot supply a final report or status for an older draft.
  const measured = draft && sessionRunMeasurement(draft.team, beforeDraft ? p : {
    ...p, result: undefined, error: undefined, state: 'working', at: draft.until,
  }, draft.role);
  const totals = timing();
  let active = false, malformed = 0, malformedTimes = 0, line = 0, briefLine: number | undefined, reportLine: number | undefined;
  let brief: RunStat['brief'], report: RunStat['report'], lastReport: string | undefined;
  const finalRow = p.role !== 'orchestrator' && p.at <= until && finished(p.state);
  const cutoff = Math.max(until, draft?.until ?? -Infinity);
  let revival = false;
  const reviewCalls = new Set<string>();
  const reviewDelegation = { attempts: 0, errors: 0, opaque: false };
  const requests = p.role === 'orchestrator' && requestOptions ? requestTracker(since, until, requestOptions.teamGoalFirst) : undefined;
  try {
    const reader = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const raw of reader) {
        line++;
        if (!raw.trim()) continue;
        let e: any;
        try { e = JSON.parse(raw); } catch { malformed++; continue; }
        if (!e || typeof e !== 'object') { malformed++; continue; }
        const outer = time(e.timestamp);
        // Pi appends entries in file order with a fresh outer timestamp, including when
        // resuming or branching. Only use that timestamp to stop; legacy messages may
        // only have the inner timestamp, which is not the time of the append.
        if (outer > cutoff) break;
        const m = e.type === 'message' ? e.message : undefined;
        const when = Number.isFinite(outer) ? outer : time(m?.timestamp);
        // Every entry, including custom ones, carries the parent link that assigns later entries to a request.
        const request = requests?.enter(e, when, line);
        if (!m && e.type !== 'compaction') continue;
        if (!Number.isFinite(when)) { malformedTimes++; continue; }
        if (draft && when <= draft.until) measured!.observe(e, line);
        if (p.role !== 'orchestrator' && !brief && !revival && m?.role === 'user' && when <= until) {
          const text = contents(m.content);
          if (text) {
            revival = isRevivalNotice(text);
            if (!revival) { brief = briefCheck(text); briefLine = line; }
          }
        }
        if (finalRow && !p.error && m?.role === 'assistant' && terminalAssistant(m.stopReason) && when <= until) {
          const text = contents(m.content);
          if (text) { if (!p.result) lastReport = text; reportLine = line; }
        }
        if (when < since || when > until) continue;
        active = true;
        if (p.role === 'orchestrator' && m?.role === 'assistant' && Array.isArray(m.content)) {
          for (const call of m.content) {
            if (call?.type !== 'toolCall') continue;
            if (call.name === 'member_run' && reviewRole(call.arguments?.role)) {
              reviewDelegation.attempts++;
              if (typeof call.id === 'string') reviewCalls.add(call.id);
            } else if ((call.name === 'member_run' && typeof call.arguments?.role !== 'string') ||
              /^(?:subagent|subagents_|member_resume$)/.test(call.name ?? '')) reviewDelegation.opaque = true;
          }
        }
        if (p.role === 'orchestrator' && m?.role === 'toolResult' && m.toolName === 'member_run' && reviewCalls.delete(m.toolCallId) && m.isError === true && !m.details?.runId) {
          reviewDelegation.errors++;
        }
        if (m) requests?.message(request, m, when);
        if (m?.role === 'assistant' && !m.usage && m.provider !== 'team') requests?.unmeasured(request);
        if (e.type === 'compaction') { totals.compactions++; requests?.compaction(request); }
        else if (m.role === 'assistant' && m.usage && m.provider !== 'team') {
          totals.turns++;
          const cost = typeof m.usage.cost?.total === 'number' && Number.isFinite(m.usage.cost.total) ? m.usage.cost.total : undefined;
          if (cost !== undefined) totals.cost += cost;
          requests?.turn(request, cost);
        } else if (m.role === 'toolResult' && m.isError === true) {
          const tool = typeof m.toolName === 'string' ? m.toolName : 'unknown';
          onError(toolErrorKind(tool, contents(m.content).slice(0, 4000)), { team: ref.team, member: p.key, role: p.role, path, line });
        }
      }
    } finally { reader.close(); input.destroy(); }
  } catch { return 'read-error'; }
  // Only classify the final result, not every terminal assistant message in a long session.
  if (finalRow && (p.error || p.result || lastReport)) {
    report = reportCheck(p.error ? undefined : p.result || lastReport, stat?.skills.listed, filesRequired);
  }
  return { source, reviewDelegation, finalResult: finalRow && !p.error && !!(p.result || lastReport)?.trim(), totals, active, malformed, malformedTimes, brief, report, briefLine, reportLine, measured: measured ? measured.finish(filesRequired) : undefined, path, requests: requests?.finish() };
}
