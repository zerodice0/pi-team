import { isRevivalNotice } from './step.ts';
import { escape } from './skill-list.ts';
import type { RunStat } from './stats.ts';

export const briefHeadings = ['Goal', 'Background', 'Read first', 'Do', 'Do not', 'Done when', 'Limits', 'Report'];
/** What follows the role's task in brief.md when a run carries shared criteria; the same words for every run of a request. */
export const criteriaHeading = [
  '## Shared criteria',
  'The goal, approved scope, behavior to keep and done-when checks for this whole request, word for word the same in every run of it. The task above says what to do in this run; judge against these. If they look wrong or incomplete, say so in your report instead of changing them.',
].join('\n');
export const briefWithCriteria = (task: string, criteria: string) => `${task}\n\n${criteriaHeading}\n\n${criteria}\n`;
// The role's own task: the form and file-reference checks must not read the criteria block that member_run appends.
const roleTask = (brief: string) => {
  const at = brief.indexOf(`\n\n${criteriaHeading}\n\n`);
  return at < 0 ? brief : brief.slice(0, at);
};
export const reportHeadings = ['Result', 'Checks', 'Open issues', 'Changed files', 'Artifacts'];
const briefAliases = [
  ['목표', '작업 목표', '목적'], ['배경', '작업 배경', '맥락'], ['먼저 읽을 것', '먼저 읽을 자료', '필독', '사전 확인'],
  ['할 일', '할 작업', '작업 범위', '해야 할 일', '수행할 작업'], ['하지 말 것', '금지 사항', '제외 범위', '범위 밖'],
  ['완료 조건', '완료 기준', '합격 기준', '인수 기준'], ['제한', '제한 사항', '한도', '제약', '제약 사항'],
  ['보고', '보고 형식', '보고할 내용', '결과 보고'],
];
// pi-subagents prefixes the task with "Task: ", which puts the first heading mid-line.
const briefPatterns = briefHeadings.map((name, i) => new RegExp(`^[ \\t]*(?:Task:[ \\t]*)?(?:#{1,6}[ \\t]*|\\*\\*)(?:${
  [name, ...briefAliases[i]].map(label => label.replaceAll(' ', '[ \\t]+')).join('|')})[ \\t]*(?:\\*\\*|:|-|—|–|\\(|$)`, 'im'));
const briefPath = String.raw`(?:\x60[^\x60\r\n]+\.(?:md|txt)\x60|"[^"\r\n]+\.(?:md|txt)"|'[^'\r\n]+\.(?:md|txt)'|\/?(?:[^\s\x60"'<>/]+\/)*[^\s\x60"'<>/]+\.(?:md|txt))`;
const pointerOnly = [
  `^${briefPath}$`,
  `^(?:please\\s+)?(?:read|follow|see|use) (?:the )?(?:(?:full |complete )?(?:task )?(?:brief|instructions)(?: file)? (?:at |in |from )?)?${briefPath}(?: in full)?(?: and (?:do the work it describes|follow it|follow its instructions))?\\.?(?: It is the complete scope\\.)?$`,
  `^(?:작업 )?(?:지시서|안내서|브리프)(?:는|:)?[ \\t]*${briefPath}(?:[을를])?(?: (?:참조|참고|확인)(?:하세요|해 주세요))?\\.?$`,
].map(pattern => new RegExp(pattern, 'i'));
export const briefCheck = (prompt: string): NonNullable<RunStat['brief']> => {
  const task = roleTask(prompt), brief = task.trim().replace(/^Task:[ \t]*/i, '');
  if (pointerOnly.some(pattern => pattern.test(brief))) return { chars: prompt.length, missing: [], unchecked: 'file reference' };
  return { chars: prompt.length, missing: briefHeadings.filter((_, i) => !briefPatterns[i].test(task)) };
};
// Accept role-specific labels and explicit statements of absence, but not a passing mention
// (for instance, files inspected are not files changed, and evidence paths are not artifacts).
const reportLabels = [
  /^(?:(?:(?:final|review)\s+)?verdict|(?:review\s+)?result|outcome|conclusion|answer|summary|결과|판정(?:표)?|요약|결론)/i,
  /^(?:checks?(?:\s+(?:run|performed|and evidence))?|verification|validation|tests?(?:\s+(?:run|results))?|not run|what (?:I checked|was checked)|검증(?:\s*결과)?|검사(?:\s*결과)?|확인\s*결과|확인(?:한\s*것과\s*하지\s*않은\s*것|한\s*(?:항목|것)|하지\s*못한\s*(?:항목|것))?|미확인|못\s*본\s*(?:것|항목|캡처)|테스트)/i,
  /^(?:open issues|(?:remaining|known|unresolved) issues|risks|residual risks|(?:(?:review|P0\s*[-–—~]\s*P2)\s+)?findings|blockers|limitations|follow[- ]?ups|remaining work|남은 문제|남(?:은|는) 위험|미해결\s*(?:사항|문제)|발견\s*(?:사항|목록)|지적(?:\s*목록)?|제약|위험)/i,
  /^(?:changed files|files (?:changed|modified|touched)|changes(?: made)?|edits|변경 파일|변경한 파일|수정한 파일|바(?:꾼|뀐)\s*파일)/i,
  /^(?:artifacts?(?:\s+paths?)?|deliverables|output files|saved (?:outputs|reports)|산출물|결과 파일)/i,
];
const absentReportContent: [number, RegExp][] = [
  [1, /^(?:no (?:checks|tests) (?:run|were run)|(?:checks|tests) (?:not run|were not run))\b/i],
  [2, /^no (?:(?:open|remaining|unresolved|known) )?(?:issues|risks|blockers|findings)\b/i],
  [3, /^(?:no (?:files? (?:changed|modified|edited)|changes|edits)|(?:i |we )?(?:did not|didn't) (?:change|modify|edit) (?:any )?files)\b/i],
  [4, /^no (?:artifacts|deliverables|output files)\b/i],
];
type Acceptance = {
  criteriaSatisfied?: { id?: string; status: 'satisfied' | 'not-satisfied' | 'not-applicable'; evidence: string }[];
  commandsRun?: { command: string; result: 'passed' | 'failed' | 'not-run'; summary: string }[];
  changedFiles?: string[]; testsAddedOrUpdated?: string[]; validationOutput?: string[]; residualRisks?: string[];
  reviewFindings?: string[]; noStagedFiles?: boolean; diffSummary?: string; manualNotes?: string; notes?: string;
};
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const nonblank = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
function acceptanceReport(json: string): Acceptance | undefined {
  let data: unknown;
  try { data = JSON.parse(json); } catch { return; }
  if (!object(data)) return;
  const strings = (arr: unknown) => Array.isArray(arr) && arr.every(value => typeof value === 'string');
  const ids = new Set<string>();
  const fields: Record<keyof Acceptance, (value: unknown) => boolean> = {
    criteriaSatisfied: value => Array.isArray(value) && value.every(c => {
      if (!object(c) || !nonblank(c.evidence) || !['satisfied', 'not-satisfied', 'not-applicable'].some(status => c.status === status)) return false;
      if (c.id === undefined) return true;
      if (!nonblank(c.id) || ids.has(c.id)) return false;
      ids.add(c.id);
      return true;
    }),
    commandsRun: value => Array.isArray(value) && value.every(c => object(c) && nonblank(c.command) && nonblank(c.summary) &&
      ['passed', 'failed', 'not-run'].some(result => c.result === result)),
    changedFiles: strings, testsAddedOrUpdated: strings, validationOutput: strings, residualRisks: strings, reviewFindings: strings,
    noStagedFiles: value => typeof value === 'boolean', diffSummary: nonblank,
    manualNotes: value => typeof value === 'string', notes: value => typeof value === 'string',
  };
  const keys = Object.keys(data);
  if (keys.length && keys.every(key => Object.hasOwn(fields, key) && fields[key as keyof Acceptance](data[key]))) return data as Acceptance;
}

// A file reference is not evidence of the report's contents. Never open paths supplied by a member here.
const reportReference = new RegExp(String.raw`^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?(?:Full report|전체 보고서)(?:\*\*)?[ \t]*:(?:\*\*)?[ \t]*${briefPath}[ \t]*$`, 'im');
export const reportCheck = (result: string | undefined, skillNames: string[] = [], filesRequired = true): NonNullable<RunStat['report']> => {
  const sections = reportHeadings.map((): string[] => []);
  const evidence: Acceptance[] = [];
  let structuredInvalid = false;
  const openings = (result ?? '').match(/^[ \t]*(?:`{3,}|~{3,})[ \t]*acceptance-report[ \t]*\r?$/gm)?.length ?? 0;
  let closed = 0;
  const text = (result ?? '').replace(/^[ \t]*(`{3,}|~{3,})([^\r\n]*)\r?\n([\s\S]*?)^[ \t]*\1[ \t]*\r?$/gm, (_block, _fence, label: string, json: string) => {
    if (label.trim() === 'acceptance-report') {
      closed++;
      const block = acceptanceReport(json);
      if (block) evidence.push(block);
      else structuredInvalid = true;
    }
    return '';
  });
  let section = -1;
  let sectionLevel = 6;
  for (const raw of text.split('\n')) {
    const level = /^\s*(#{1,6})\s/.exec(raw)?.[1].length;
    const line = raw.trim().replace(/^(?:#{1,6}|[-+*]|\d+\.)\s+/, '').replace(/\*\*|__/g, '');
    let label = false;
    for (const [i, pattern] of reportLabels.entries()) {
      const match = pattern.exec(line);
      if (!match) continue;
      const rest = line.slice(match[0].length);
      const tail = /^\s*(?:\(([^)]*)\)\s*)?(?:[:–—-]\s*(.*)|$)/.exec(rest);
      if (!tail) continue;
      section = i;
      sectionLevel = level ?? 6;
      const value = tail[2]?.trim() || (/^(?:none|not run|없음)$/i.test(tail[1]?.trim() ?? '') ? tail[1] : undefined);
      if (value) sections[i].push(value);
      label = true;
      break;
    }
    if (label) continue;
    if (level !== undefined && level <= sectionLevel) { section = -1; continue; }
    const absence = absentReportContent.find(([, pattern]) => pattern.test(line));
    if (absence) sections[absence[0]].push(line);
    else if (section >= 0 && line) sections[section].push(line);
  }
  const missing = () => reportHeadings.filter((_, i) => (filesRequired || i < 3) && !sections[i].length);
  const proseMissing = missing();
  // A repeated block can restate an earlier outcome without reporting another run.
  // Deduplicate by command and outcome, without letting a later pass erase a failure.
  const failed = new Set<string>(), notRun = new Set<string>(), unmet = new Set<string>();
  for (const block of evidence) {
    const commands = block.commandsRun ?? [];
    sections[0].push(...[block.diffSummary, ...(block.criteriaSatisfied ?? []).map(c => c.evidence)].filter(nonblank));
    sections[1].push(...(block.validationOutput ?? []).filter(nonblank), ...commands.map(c => `${c.command}: ${c.result} (${c.summary})`));
    if (block.residualRisks || block.reviewFindings) sections[2].push('Structured risks or review findings reported');
    if (block.changedFiles) sections[3].push('Structured changed files reported');
    for (const command of commands) {
      if (command.result === 'failed') failed.add(command.command.trim());
      if (command.result === 'not-run') notRun.add(command.command.trim());
    }
    for (const criterion of block.criteriaSatisfied ?? []) if (criterion.status === 'not-satisfied') {
      unmet.add(criterion.id ? `id:${criterion.id.trim()}` : `evidence:${criterion.evidence.trim()}`);
    }
  }
  const structured = evidence.length ? { failed: failed.size, notRun: notRun.size, unmet: unmet.size } : undefined;
  // Names match as whole words, so blender-export is not found in blender-export-pipeline.
  const reference = reportReference.test(text);
  const checks = sections[1].length ? sections[1].join('\n') : reference ? '' : text;
  const skills = skillNames.filter(n => new RegExp(`(?<![\\w-])${escape(n)}(?![\\w-])`).test(checks));
  return { chars: result?.length ?? 0, missing: reference ? [] : missing(),
    ...(reference ? { unchecked: 'file reference' } : { proseMissing }), ...(skills.length ? { skills } : {}),
    ...(structured ? { structured } : {}), ...(structuredInvalid || openings > closed ? { structuredInvalid: true } : {}) };
};
// Briefs written before the standard form use other headings; judge missing headings only on briefs
// that follow the form at all. A report is silent when the member left almost no final text.
export const inForm = (b?: RunStat['brief']) => !!b && !b.unchecked && b.missing.length < briefHeadings.length;
export type FormMode = 'main' | 'worktree' | 'unknown';
export const formMode = (r: Pick<RunStat, 'teamKind'>): FormMode => r.teamKind ?? 'unknown';
/**
 * Whether the eight-heading form can fairly be held against a brief. Only worktree leads are given the form; main mode gets short role guidance.
 * Main teams were recorded before teamKind was stored, so an older record has a mode only if a team record supplies one.
 * A brief of unknown mode that lacks headings could be a main-mode brief, so it counts as neither a pass nor a failure; a complete brief,
 * a file reference or a missing brief is treated as usual.
 */
export const formVerdict = (mode: FormMode, brief?: RunStat['brief']): 'judged' | 'main' | 'unknown' =>
  mode === 'main' ? 'main' : mode === 'unknown' && brief && !brief.unchecked && brief.missing.length ? 'unknown' : 'judged';
export const recordedBrief = (r: Pick<RunStat, 'task' | 'brief' | 'teamKind'>) =>
  isRevivalNotice(r.task) || formVerdict(formMode(r), r.brief) !== 'judged' ? undefined : r.brief;
export const silentReport = (r?: { chars: number; missing: string[] }) => !!r && r.chars < 80 && r.missing.length > 0;
export const formalReport = (r?: RunStat['report']) => !!r && !r.unchecked && !silentReport(r) && r.missing.length === 0;
