import { createHash } from 'node:crypto';
import { Type, type Static } from 'typebox';
import { isRevivalNotice } from './step.ts';

export const mainQualityTool = 'team_record_quality';
// The cause of a rework round is the coordinator's statement and is kept apart from review severity (P0-P2).
export const reworkCauses = ['requirement-mismatch', 'implementation-defect', 'verification-gap', 'optional-improvement', 'requirement-change', 'environment', 'brief'] as const;
export type ReworkCause = typeof reworkCauses[number];
const causeGuide = '- For each rework round whose cause you know, add its main cause to reworkCauses (requirement-mismatch, implementation-defect, verification-gap, optional-improvement, requirement-change, environment, brief); rounds without an entry stay unknown. Never infer a cause from review severity or a resume.';
export const qualityGuide = (tool: string) => `- When a delegated task is finished, use ${tool} to record its known quality outcomes.\n${causeGuide}`;
export const reportQualityGuide = `- In your final team_report, include quality outcomes you know for delegated tasks.\n${causeGuide}`;

export const qualityInput = Type.Array(Type.Object({
  member: Type.String({ description: 'Finished member: key from team_peers, role, or run id.' }),
  followUp: Type.Optional(Type.Boolean({
    description: 'True only for a fresh run that continued the same task after its first result. Record task outcomes on the first run. False clears this designation.',
  })),
  firstResultAccepted: Type.Optional(Type.Union([Type.Boolean(), Type.Null()], {
    description: 'Did you use the member’s first result without asking for changes? null means unknown.',
  })),
  reworkRounds: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }), Type.Null()], {
    description: 'Further rounds on this same task after a change request, whether resumed or newly delegated to the same role. null means unknown.',
  })),
  userRejectedOrReverted: Type.Optional(Type.Union([Type.Boolean(), Type.Null()], {
    description: 'Did the user reject or revert the result? State only what you know, not what a Git revert suggests. null means unknown.',
  })),
  reworkCauses: Type.Optional(Type.Union([Type.Array(Type.Union(reworkCauses.map(cause => Type.Literal(cause)))), Type.Null()], {
    description: 'Main cause of each rework round whose cause you know, one entry per round, at most reworkRounds, in any order: requirement-mismatch (stated requirement not met), implementation-defect (bug or regression), verification-gap (required check or evidence missing), optional-improvement (acceptable result, non-required change), requirement-change (user changed or added a requirement), environment (tool, host, quota or model failure), brief (the instruction omitted, misstated or added a condition). Needs a known reworkRounds. null clears.',
  })),
}, { additionalProperties: false }), { minItems: 1 });
export type QualityInput = Static<typeof qualityInput>;
type Source = 'team_report' | typeof mainQualityTool;
const fields = ['firstResultAccepted', 'reworkRounds', 'userRejectedOrReverted'] as const;
type Field = typeof fields[number];
type CoordinatorField = Field | 'followUp' | 'reworkCauses';
type Evidence<T> = { value: T; at: number; source: Source };
export interface RunQuality {
  // First result accepted means the coordinator used the member's first result without asking for changes.
  // A rework round is a further round on the same task after a change request, on resume or in a fresh run of the same role.
  coordinator?: { [K in CoordinatorField]?: Evidence<Exclude<QualityInput[number][K], undefined>> };
  automatic?: {
    resumeCount?: number;
    taskId?: string;
    firstResultAt?: number;
    candidateReworkCount?: 0 | 1;
    reviewerFindings?: { p0: number; p1: number; labels: string[]; source: 'final text' | 'acceptance-report' | 'count line' };
  };
}

export function coordinatorQuality(previous: RunQuality['coordinator'], input: QualityInput[number], source: Source, at: number) {
  const quality = { ...previous };
  const { firstResultAccepted, reworkRounds, userRejectedOrReverted, followUp, reworkCauses: causes } = input;
  if (firstResultAccepted !== undefined) quality.firstResultAccepted = { value: firstResultAccepted, source, at };
  if (reworkRounds !== undefined) quality.reworkRounds = { value: reworkRounds, source, at };
  if (userRejectedOrReverted !== undefined) quality.userRejectedOrReverted = { value: userRejectedOrReverted, source, at };
  if (causes !== undefined) quality.reworkCauses = { value: causes, source, at };
  if (followUp !== undefined) quality.followUp = { value: followUp, source, at };
  const stated = quality.reworkCauses?.value?.length;
  if (quality.followUp?.value && (fields.some(field => quality[field]?.value != null) || stated))
    throw new Error(`Record task outcomes on the first run, not follow-up ${input.member}. Clear any previously entered outcomes with null.`);
  if (stated) {
    const rounds = quality.reworkRounds?.value;
    if (rounds == null) throw new Error(`Rework causes for ${input.member} need a known reworkRounds. Record reworkRounds, or clear reworkCauses with null.`);
    if (stated > rounds) throw new Error(`${input.member} has ${stated} rework causes for ${rounds} rework rounds. Record at most one cause per round, or correct reworkRounds.`);
  }
  return quality;
}
export const hasQualityInput = (input: QualityInput[number]) => input.followUp !== undefined || input.reworkCauses !== undefined || fields.some(field => input[field] !== undefined);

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

const emptyFinding = /^(?:none|no (?:findings|issues)(?: found)?|(?:(?:해당|지적(?: 사항)?|특이 사항)\s*)?(?:없음|없습니다|없었습니다))[.!]?$/i;
const explicitP0P1Empty = /^(?:no P0\s*[/·-]\s*P1 findings(?: found)?|P0\s*[/·-]\s*P1\s*:?\s*(?:none|(?:지적(?: 사항)?\s*)?(?:없음|없습니다)))[.!]?$/i;
// A whole-line absence sentence such as "P0·P1 결함은 없습니다"; any extra clause after it makes the line unknown.
const spokenP0P1Empty = /^(?:no P0(?:\s*[/·,]\s*|\s+(?:and|or)\s+)P1 (?:findings|issues|defects)(?: found)?|P0\s*[/·,]\s*P1\s*(?:결함|지적(?: 사항)?|문제)?\s*(?:은|는|이|가)?\s*(?:없음|없습니다|없었습니다))[.!]?$/i;
// The reviewer's one-line count, for example "Findings: P0 0, P1 2".
const countLine = /^findings\s*:\s*P0(?:\s*[:=]\s*|\s+)(\d{1,4})\s*[,;/]\s*P1(?:\s*[:=]\s*|\s+)(\d{1,4})(?:\s*[,;/]\s*P2(?:\s*[:=]\s*|\s+)\d{1,4})?\s*\.?$/i;
const ambiguousLabel = /^\[?(?:P[01]\b|P\d+\s*(?:[\]:/–—-]|$)|P\?|(?:critical|blocker|high|medium|low)\s*(?:[\]:/–—-]|$))/i;
const findingSection = /^(?:(?:review\s+)?findings(?: by severity)?|(?:새 |현재 )?지적(?: 사항)?)\s*:?$/i;
const ignoredSection = /^(?:(?:examples?|recommendations?|hypotheticals?|previous|resolved|fixed)\b|(?:이전|해결된|수정된|해결한)\s+지적|예시)/i;
const otherSection = /^(?:result|checks|open issues|changed files|artifacts|결과|판정|검증|남은 문제|변경 파일|산출물)\s*:?$/i;
function findingLabel(text: string, inFindings = false) {
  const line = text.replace(/\*\*|__/g, '').trim();
  if (explicitP0P1Empty.test(line) || spokenP0P1Empty.test(line) || (inFindings && emptyFinding.test(line))) return { line, level: 'none' } as const;
  // A numbered label such as "P1-2. Title" counts as one finding of that level.
  const match = /^(?:\[(P[012])\]\s+|(P[012])(?:-\d+\s*(?:[.:)]|[–—]|-(?=\s))|\s*(?::|[–—]|-(?=\s)))\s*)(\S.*)$/i.exec(line);
  if (!match) return;
  const level = (match[1] ?? match[2]).toLowerCase();
  const detail = match[3].replace(/^:\s*/, '');
  if (emptyFinding.test(detail)) return { line, level: `no-${level}` };
  // A count, severity reference, or absence claim is not a finding description.
  if (detail && !/^(?:\p{Nd}|none\b|no\s+(?:findings|issues)\b|(?:(?:해당|지적(?: 사항)?|특이 사항)\s*)?없|P\d(?:\b|\/))/iu.test(detail)) return { line, level };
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
  const counts: { p0: number; p1: number; line: string }[] = [];
  let section = '';
  let ignoredDepth: number | undefined;
  let parsedFindingSection = false;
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
              const label = typeof f === 'string' ? findingLabel(f, true) : undefined;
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
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const bullet = /^(?:[-+*]|\d+[.)])\s+(.*)$/.exec(line);
    const text = (heading?.[2] ?? bullet?.[1] ?? line).replace(/\*\*|__/g, '').trim();
    const depth = heading?.[1].length;
    if (ignoredDepth !== undefined && (depth === undefined || depth > ignoredDepth)) continue;
    if (depth !== undefined) ignoredDepth = undefined;
    const countText = text.replace(/^`([^`]+)`$/, '$1');
    const counted = countLine.exec(countText);
    const label = counted ? undefined : findingLabel(text, findingSection.test(section));
    if (!label && !ambiguousLabel.test(text) && (heading || (!bullet && (findingSection.test(text) || ignoredSection.test(text) || otherSection.test(text))))) {
      section = text;
      if (ignoredSection.test(section)) ignoredDepth = depth;
    }
    if (ignoredSection.test(section)) continue;
    // An inflected reference to an already listed finding is not another severity label.
    const ref = /^(P[01]-\d+)(?:의|은|는|을|를|에서|에)\s/i.exec(text);
    if (ref && labels.some(l => l.line.startsWith(ref[1]) && /^[.:)]/.test(l.line.slice(ref[1].length)))) continue;
    if (counted) counts.push({ p0: +counted[1], p1: +counted[2], line: text });
    else if (label) {
      labels.push(label);
      parsedFindingSection ||= findingSection.test(section);
    } else if (ambiguousLabel.test(text) || /^findings\s*:\s*P[01]/i.test(countText) || (bullet && findingSection.test(section))) ambiguous = true;
  }
  if (ambiguous || fence?.acceptance || structured === null) return;
  const prose = countLabels(labels, 'final text');
  // Without a count line, P2-only labels say nothing about P0 and P1.
  if (!counts.length && !structured && !parsedFindingSection && labels.every(label => label.level === 'p2' || label.level === 'no-p2')) return;
  if (prose === null || prose && structured && (prose.p0 !== structured.p0 || prose.p1 !== structured.p1)) return;
  const first = counts[0];
  if (!first) return structured ?? prose;
  // Count lines that disagree with each other, with the labels or with the acceptance report are unknown.
  const found = structured ?? (parsedFindingSection || labels.some(label => label.level !== 'p2' && label.level !== 'no-p2') ? prose : undefined);
  if (counts.some(c => c.p0 !== first.p0 || c.p1 !== first.p1) || found && (found.p0 !== first.p0 || found.p1 !== first.p1)) return;
  return found ?? { p0: first.p0, p1: first.p1, labels: [first.line.slice(0, 240)], source: 'count line' as const };
}

type QualityRun = Pick<CandidateRun, 'teamKind' | 'quality' | 'role'>;
export function qualityLines(runs: QualityRun[]) {
  const kind = (run: QualityRun) => run.teamKind ?? 'unknown mode';
  const members = runs.filter(r => r.role !== 'orchestrator');
  return [...new Set(members.map(kind))].sort().flatMap(mode => {
    const group = members.filter(r => kind(r) === mode);
    const eligible = group.filter(r => r.quality?.coordinator?.followUp?.value !== true);
    const notApplicable = group.length - eligible.length;
    const excluded = notApplicable ? `; ${notApplicable} confirmed follow-up ${notApplicable === 1 ? 'run' : 'runs'} not applicable to coordinator outcomes` : '';
    const values = <K extends Field>(field: K) => eligible.flatMap(r => {
      const value = r.quality?.coordinator?.[field]?.value;
      return value == null ? [] : [value];
    });
    const bool = (field: 'firstResultAccepted' | 'userRejectedOrReverted') => {
      const known = values(field);
      return `${known.filter(v => v === true).length} yes, ${known.filter(v => v === false).length} no, ${eligible.length - known.length} unknown`;
    };
    const totals = (values: (number | undefined)[], size = group.length) => {
      const known = values.filter(v => v !== undefined);
      return `${known.length ? known.reduce((a, b) => a + b, 0) : size ? 'unknown' : 'not applicable'} (${known.length} recorded, ${size - known.length} unknown)`;
    };
    const review = group.filter(r => r.role === 'reviewer');
    const known = review.flatMap(r => r.quality?.automatic?.reviewerFindings ?? []);
    // Only rounds the coordinator confirmed count. A run's causes beyond its rounds, a run without a confirmed round count
    // and identifiers this version does not know are left out, so a record from another version never inflates a total.
    const rounds = values('reworkRounds').reduce((a, b) => a + b, 0);
    const causes = reworkCauses.map(cause => [cause, eligible.reduce((n, r) => {
      const rows = r.quality?.coordinator?.reworkCauses?.value, limit = r.quality?.coordinator?.reworkRounds?.value;
      return n + (Array.isArray(rows) && typeof limit === 'number' ? rows.slice(0, limit).filter(row => row === cause).length : 0);
    }, 0)] as const).filter(([, n]) => n > 0);
    const stated = causes.reduce((n, [, count]) => n + count, 0);
    return [
      `- ${mode} (${group.length} member run${group.length === 1 ? '' : 's'}): first result accepted ${bool('firstResultAccepted')}; rework rounds ${totals(values('reworkRounds'), eligible.length)}; user rejected or reverted ${bool('userRejectedOrReverted')}${excluded}.`,
      `  Automatic evidence: resumes ${totals(group.map(r => r.quality?.automatic?.resumeCount))}; candidate rework ${totals(group.map(r => r.quality?.automatic?.candidateReworkCount))}; reviewer P0/P1 ${known.length ? `${known.reduce((n, r) => n + r.p0, 0)}/${known.reduce((n, r) => n + r.p1, 0)}` : review.length ? 'unknown' : 'not applicable'} (${known.length} parsed, ${review.length - known.length} unknown).`,
      // Shown only once a cause has been recorded, so a mode without any keeps the output it always had.
      ...stated > 0 ? [`  Rework causes (coordinator-stated): ${causes.map(([cause, n]) => `${cause} ${n}`).join(', ')}; unknown ${rounds - stated} of ${rounds} rounds.`] : [],
    ];
  });
}
