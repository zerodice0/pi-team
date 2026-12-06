import { createReadStream, lstatSync, readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { readJson, type Participant, type Snapshot, type Team } from './registry.ts';
import { briefCheck, reportCheck, sessionRunMeasurement, type RunStat } from './stats.ts';
import type { Role } from './presets.ts';
import { isRevivalNotice } from './step.ts';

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
  if (/^(?:subagent|subagents_|team_route)/.test(tool)) {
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
export type SessionSummary = {
  totals: Timing; active: boolean; malformed: number; malformedTimes: number;
  brief?: RunStat['brief']; report?: RunStat['report']; briefLine?: number; reportLine?: number;
  measured?: RunStat; path: string;
};

export async function summarizeSession(ref: SessionRef, since: number, until: number, filesRequired: boolean,
  stat: RunStat | undefined, onError: (kind: string, evidence: Evidence) => void, draft?: DraftCutoff): Promise<SessionSummary | undefined> {
  const p = ref.member;
  const path = p.sessionFile;
  if (!path || !isAbsolute(path) || !path.endsWith('.jsonl')) return;
  const beforeDraft = draft && p.at <= draft.until;
  // A later participant row cannot supply a final report or status for an older draft.
  const measured = draft && sessionRunMeasurement(draft.team, beforeDraft ? p : {
    ...p, result: undefined, error: undefined, state: 'working', at: draft.until,
  }, draft.role);
  const totals = timing();
  let active = false, malformed = 0, malformedTimes = 0, line = 0, briefLine: number | undefined, reportLine: number | undefined;
  let brief: RunStat['brief'], report: RunStat['report'];
  let revival = false;
  try {
    const file = lstatSync(path);
    if (!file.isFile()) return;
    const input = createReadStream(path, { encoding: 'utf8' });
    const reader = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const raw of reader) {
        line++;
        if (!raw.trim()) continue;
        let e: any;
        try { e = JSON.parse(raw); } catch { malformed++; continue; }
        if (!e || typeof e !== 'object') { malformed++; continue; }
        const m = e.type === 'message' ? e.message : undefined;
        if (!m && e.type !== 'compaction') continue;
        const outer = time(e.timestamp), when = Number.isFinite(outer) ? outer : time(m?.timestamp);
        if (!Number.isFinite(when)) { malformedTimes++; continue; }
        if (draft && when <= draft.until) measured!.observe(e);
        if (p.role !== 'orchestrator' && !brief && !revival && m?.role === 'user' && when <= until) {
          const text = contents(m.content);
          if (text) {
            revival = isRevivalNotice(text);
            if (!revival) { brief = briefCheck(text); briefLine = line; }
          }
        }
        if (m?.role === 'assistant' && terminalAssistant(m.stopReason) && p.role !== 'orchestrator' && when <= until) {
          const text = contents(m.content);
          if (text) { report = reportCheck(text, stat?.skills.listed, filesRequired); reportLine = line; }
        }
        if (when < since || when > until) continue;
        active = true;
        if (e.type === 'compaction') totals.compactions++;
        else if (m.role === 'assistant' && m.usage && m.provider !== 'team') {
          totals.turns++;
          if (typeof m.usage.cost?.total === 'number' && Number.isFinite(m.usage.cost.total)) totals.cost += m.usage.cost.total;
        } else if (m.role === 'toolResult' && m.isError === true) {
          const tool = typeof m.toolName === 'string' ? m.toolName : 'unknown';
          onError(toolErrorKind(tool, contents(m.content).slice(0, 4000)), { team: ref.team, member: p.key, role: p.role, path, line });
        }
      }
    } finally { reader.close(); input.destroy(); }
  } catch { return; }
  if (p.role !== 'orchestrator' && p.at <= until && finished(p.state) && (p.result || p.error)) {
    report = reportCheck(p.error ? undefined : p.result, stat?.skills.listed, filesRequired);
    // The participant result is authoritative but is not necessarily verbatim in the final assistant entry.
    if (p.error) reportLine = undefined;
  }
  if (!finished(p.state) || p.at > until) { report = undefined; reportLine = undefined; }
  return { totals, active, malformed, malformedTimes, brief, report, briefLine, reportLine, measured: measured ? measured.finish(filesRequired) : undefined, path };
}
