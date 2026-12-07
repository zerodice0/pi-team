import { createHash } from 'node:crypto';
import { Type, type Static } from 'typebox';
import { isRevivalNotice } from './step.ts';

export const mainQualityTool = 'team_record_quality';
export const qualityGuide = (tool: string) => `- When a delegated task is finished, use ${tool} to record its known quality outcomes.`;

export const qualityInput = Type.Array(Type.Object({
  member: Type.String({ description: 'Finished member key from team_peers; use the run that produced the first result for the task.' }),
  firstResultAccepted: Type.Optional(Type.Union([Type.Boolean(), Type.Null()], {
    description: 'Did you use the member’s first result without asking for changes? null means unknown.',
  })),
  reworkRounds: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }), Type.Null()], {
    description: 'Further rounds on this same task after a change request, whether resumed or newly delegated to the same role. null means unknown.',
  })),
  userRejectedOrReverted: Type.Optional(Type.Union([Type.Boolean(), Type.Null()], {
    description: 'Did the user reject or revert the result? State only what you know, not what a Git revert suggests. null means unknown.',
  })),
}, { additionalProperties: false }), { minItems: 1 });
export type QualityInput = Static<typeof qualityInput>;
type Source = 'team_report' | typeof mainQualityTool;
const fields = ['firstResultAccepted', 'reworkRounds', 'userRejectedOrReverted'] as const;
type Field = typeof fields[number];
type Evidence<T> = { value: T; at: number; source: Source };
export interface RunQuality {
  // First result accepted means the coordinator used the member's first result without asking for changes.
  // A rework round is a further round on the same task after a change request, on resume or in a fresh run of the same role.
  coordinator?: { [K in Field]?: Evidence<Exclude<QualityInput[number][K], undefined>> };
  automatic?: {
    resumeCount?: number;
    taskId?: string;
    firstResultAt?: number;
    candidateReworkCount?: 0 | 1;
    reviewerFindings?: { p0: number; p1: number; labels: string[]; source: 'final text' | 'acceptance-report' };
  };
}

export function coordinatorQuality(previous: RunQuality['coordinator'], input: QualityInput[number], source: Source, at: number) {
  const quality = { ...previous };
  const { firstResultAccepted, reworkRounds, userRejectedOrReverted } = input;
  if (firstResultAccepted !== undefined) quality.firstResultAccepted = { value: firstResultAccepted, source, at };
  if (reworkRounds !== undefined) quality.reworkRounds = { value: reworkRounds, source, at };
  if (userRejectedOrReverted !== undefined) quality.userRejectedOrReverted = { value: userRejectedOrReverted, source, at };
  return quality;
}
export const hasQualityInput = (input: QualityInput[number]) => fields.some(field => input[field] !== undefined);

// Match the complete brief, not its clipped stats display or the first line of a file reference.
export function qualityTaskId(task: string) {
  const normalized = task.replace(/\r\n/g, '\n').trim().replace(/^Task:[ \t]+/, '');
  if (!normalized || isRevivalNotice(task) || isRevivalNotice(normalized)) return;
  return createHash('sha256').update(normalized).digest('hex');
}

type CandidateRun = { team: string; teamKind?: 'main' | 'worktree'; role: string; sessionId: string; startedAt: number; quality?: RunQuality };
export function candidateRework(run: CandidateRun, earlier: CandidateRun[]): 0 | 1 | undefined {
  const id = run.quality?.automatic?.taskId;
  if (!id || run.role === 'orchestrator') return;
  // A match is only a candidate: a new independent pass may deliberately reuse the brief.
  return earlier.some(previous => {
    const evidence = previous.quality?.automatic;
    return previous.team === run.team && previous.teamKind === run.teamKind && previous.role === run.role &&
      previous.sessionId !== run.sessionId && previous.startedAt < run.startedAt &&
      evidence?.taskId === id && evidence.firstResultAt !== undefined && evidence.firstResultAt <= run.startedAt;
  }) ? 1 : 0;
}

const noFindings = /^(?:none|no (?:P0\s*[\/-]\s*P1\s+)?findings(?: found)?|(?:P0\s*[\/-]\s*P1|(?:review\s+)?findings)\s*:\s*none)[.!]?$/i;
const ambiguousLabel = /^\[?(?:P\d+|P\?|critical|blocker|high|medium|low)\s*(?:[\]:/–—-]|$)/i;
const findingSection = /^(?:review\s+)?findings\s*:?$/i;
const ignoredSection = /^(?:examples?|recommendations?|hypotheticals?)\b/i;
function findingLabel(text: string) {
  const line = text.replace(/\*\*|__/g, '').trim();
  if (noFindings.test(line)) return { line, level: 'none' } as const;
  const match = /^(?:\[(P[012])\]\s+|(P[012])\s*(?::|[–—]|-(?=\s))\s*)(\S.*)$/i.exec(line);
  if (!match) return;
  const level = (match[1] ?? match[2]).toLowerCase();
  if (/^(?:none|no (?:findings|issues)|0 findings)[.!]?$/i.test(match[3])) return { line, level: `no-${level}` };
  if (!/^(?:none\b|no\s+(?:findings|issues)\b|\d+\s*(?:findings?|$)|P\d(?:\b|\/))/i.test(match[3])) return { line, level };
}

type ReviewerFindings = NonNullable<NonNullable<RunQuality['automatic']>['reviewerFindings']>;
function countLabels(labels: NonNullable<ReturnType<typeof findingLabel>>[], source: ReviewerFindings['source']): ReviewerFindings | null | undefined {
  if (!labels.length) return;
  const levels = new Set(labels.map(l => l.level));
  if (['p0', 'p1'].some(level => levels.has(level) && (levels.has('none') || levels.has(`no-${level}`)))) return null;
  if (![...levels].some(level => /^(?:p[012]|none)$/.test(level)) && !(levels.has('no-p0') && levels.has('no-p1'))) return null;
  // Some reviewers repeat a bullet verbatim in their verdict and findings.
  const distinct = [...new Map(labels.map(l => [l.line, l])).values()];
  return { p0: distinct.filter(l => l.level === 'p0').length, p1: distinct.filter(l => l.level === 'p1').length,
    labels: distinct.map(l => l.line.slice(0, 240)), source };
}

// Count explicit finding labels in the standard reviewer role, not unlabelled severity or mentions in prose.
// Specialist reviewers use different conventions. Report references are never opened here.
export function reviewerFindings(role: string, result: string | undefined) {
  if (role !== 'reviewer' || !result || result.length >= 16_384) return; // Participant results may be clipped.
  const labels: NonNullable<ReturnType<typeof findingLabel>>[] = [];
  let structured: ReviewerFindings | null | undefined;
  let ambiguous = false;
  let section = '';
  let fence: { mark: string; acceptance: boolean; body: string[] } | undefined;
  for (const raw of result.split(/\r?\n/)) {
    const line = raw.trim();
    const marker = /^(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (!marker || !marker[1].startsWith(fence.mark) || marker[2].trim()) {
        if (fence.acceptance) fence.body.push(raw);
        continue;
      }
      if (fence.acceptance) {
        try {
          const findings: unknown = JSON.parse(fence.body.join('\n'))?.reviewFindings;
          if (findings !== undefined) {
            const parsed = Array.isArray(findings) ? findings.flatMap(f => {
              const label = typeof f === 'string' ? findingLabel(f) : undefined;
              return label ? [label] : [];
            }) : [];
            if (structured !== undefined || !Array.isArray(findings) || parsed.length !== findings.length) structured = null;
            else structured = parsed.length ? countLabels(parsed, 'acceptance-report') : { p0: 0, p1: 0, labels: [], source: 'acceptance-report' };
          }
        } catch { structured = null; }
      }
      fence = undefined;
      continue;
    }
    if (marker) { fence = { mark: marker[1], acceptance: marker[2].trim() === 'acceptance-report', body: [] }; continue; }
    if (!line || line.startsWith('>') || /^ {4}|^\t/.test(raw)) continue;
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    const bullet = /^(?:[-+*]|\d+[.)])\s+(.*)$/.exec(line);
    const text = (heading?.[1] ?? bullet?.[1] ?? line).replace(/\*\*|__/g, '');
    const label = findingLabel(text);
    if (!label && !ambiguousLabel.test(text) && (heading || (!bullet && (findingSection.test(text) || ignoredSection.test(text))))) section = text;
    if (ignoredSection.test(section)) continue;
    if (label) labels.push(label);
    else if (ambiguousLabel.test(text) || (bullet && findingSection.test(section))) ambiguous = true;
  }
  if (ambiguous || fence?.acceptance || structured === null) return;
  const prose = countLabels(labels, 'final text');
  if (prose === null || prose && structured && (prose.p0 !== structured.p0 || prose.p1 !== structured.p1)) return;
  return structured ?? prose;
}

type QualityRun = Pick<CandidateRun, 'teamKind' | 'quality' | 'role'>;
export function qualityLines(runs: QualityRun[]) {
  const kind = (run: QualityRun) => run.teamKind ?? 'unknown mode';
  const members = runs.filter(r => r.role !== 'orchestrator');
  return [...new Set(members.map(kind))].sort().flatMap(mode => {
    const group = members.filter(r => kind(r) === mode);
    const values = <K extends Field>(field: K) => group.flatMap(r => {
      const value = r.quality?.coordinator?.[field]?.value;
      return value == null ? [] : [value];
    });
    const bool = (field: 'firstResultAccepted' | 'userRejectedOrReverted') => {
      const known = values(field);
      return `${known.filter(v => v === true).length} yes, ${known.filter(v => v === false).length} no, ${group.length - known.length} unknown`;
    };
    const totals = (values: (number | undefined)[]) => {
      const known = values.filter(v => v !== undefined);
      return `${known.length ? known.reduce((a, b) => a + b, 0) : 'unknown'} (${known.length} recorded, ${group.length - known.length} unknown)`;
    };
    const review = group.filter(r => r.role === 'reviewer');
    const known = review.flatMap(r => r.quality?.automatic?.reviewerFindings ?? []);
    return [
      `- ${mode} (${group.length} member run${group.length === 1 ? '' : 's'}): first result accepted ${bool('firstResultAccepted')}; rework rounds ${totals(values('reworkRounds'))}; user rejected or reverted ${bool('userRejectedOrReverted')}.`,
      `  Automatic evidence: resumes ${totals(group.map(r => r.quality?.automatic?.resumeCount))}; candidate rework ${totals(group.map(r => r.quality?.automatic?.candidateReworkCount))}; reviewer P0/P1 ${known.length ? `${known.reduce((n, r) => n + r.p0, 0)}/${known.reduce((n, r) => n + r.p1, 0)}` : review.length ? 'unknown' : 'not applicable'} (${known.length} parsed, ${review.length - known.length} unknown).`,
    ];
  });
}
