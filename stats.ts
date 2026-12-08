import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { commandStart, shellStatements, shellWords } from './shell.ts';
import { classifyLeadBash, leadTeamPath, memberReportPath, type Coordination, type LeadBash } from './lead-bash.ts';
import { isRevivalNotice } from './step.ts';
import { getTeam, locked, members, mkdir, namePattern, readJson, root, teamDir, writeJson, type Participant, type Snapshot, type Team } from './registry.ts';
import { presetCatalog, reportFilesRequired, type Presets, type Role } from './presets.ts';
import { mainTeamId } from './main-team.ts';
import { inside, isRepoSkill } from './skills.ts';
import { maxSkillSearches, skillHitLines, skillHitSummary, skillSearchFrom, usedSkills, wholeReads, type SkillSearchRecord } from './skill-hits.ts';
import { notifyCheckpoint, readCheckpointLimits, type CheckpointLimits, type CheckpointNotice } from './checkpoint.ts';
import { candidateRework, coordinatorQuality, hasQualityInput, qualityLines, qualityTaskId, reviewerFindings, type QualityInput, type RunQuality } from './quality.ts';
import { ASK_TOOL, runSessionFile } from './runtime/index.ts';

// One record per participant session: which skills it was offered, read, or ran scripts from, and
// what the run cost. Records outlive their teams (teams are archived), so role and skill choices can be
// judged on what happened rather than guessed again for every team.
export const statsDir = join(root, 'stats');
const runPath = (dir: string, team: string, key: string, sessionId: string) => join(dir, `${team}-${key}-${sessionId.slice(0, 13)}.json`);
// partial: a read tool call with a limit or an offset past the first line, or a shell command that
// does not print the file whole (wc, ls, grep, head, sed -n and the like).
// docs: how many documents the skill's folder held besides SKILL.md when it was read.
export interface SkillRead { name: string; turn: number; chars: number; kind?: 'full' | 'partial'; partial?: boolean; docs?: number }
// A document inside a skill's folder (references/…), which SKILL.md points to for part of the work.
export interface SkillDoc { name: string; file: string; turn: number; kind?: 'reference'; partial?: boolean }
export type SkillSource = 'role' | 'optional' | 'repository' | 'instructions' | 'other';
// One observation per distinct script named by an execution tool call, not proof of success.
export interface SkillScript { name: string; file: string; turn: number }
// Documents of a skill besides SKILL.md, as paths inside its folder.
export function skillDocs(dir: string, depth = 3): string[] {
  const walk = (at: string, left: number): string[] => {
    let names: string[] = [];
    try { names = readdirSync(at); } catch { return []; }
    return names.flatMap(n => {
      const path = join(at, n);
      let folder = false;
      try { folder = statSync(path).isDirectory(); } catch { return []; }
      return folder ? (left > 0 && !n.startsWith('.') ? walk(path, left - 1) : []) : /\.md$/i.test(n) && n !== 'SKILL.md' ? [path] : [];
    });
  };
  return walk(dir, depth).map(p => p.slice(dir.length + 1)).sort();
}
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
export const briefHeadings = ['Goal', 'Background', 'Read first', 'Do', 'Do not', 'Done when', 'Limits', 'Report'];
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
export const briefCheck = (task: string): NonNullable<RunStat['brief']> => {
  const brief = task.trim().replace(/^Task:[ \\t]*/i, '');
  if (pointerOnly.some(pattern => pattern.test(brief))) return { chars: task.length, missing: [], unchecked: 'file reference' };
  return { chars: task.length, missing: briefHeadings.filter((_, i) => !briefPatterns[i].test(task)) };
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
  let evidence: Acceptance | undefined;
  const text = (result ?? '').replace(/^[ \t]*(`{3,}|~{3,})([^\r\n]*)\r?\n([\s\S]*?)^[ \t]*\1[ \t]*\r?$/gm, (_block, _fence, label: string, json: string) => {
    if (label.trim() === 'acceptance-report') evidence = acceptanceReport(json);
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
  let structured: NonNullable<RunStat['report']>['structured'];
  if (evidence) {
    const commands = evidence.commandsRun ?? [];
    sections[0].push(...[evidence.diffSummary, ...(evidence.criteriaSatisfied ?? []).map(c => c.evidence)].filter(nonblank));
    sections[1].push(...(evidence.validationOutput ?? []).filter(nonblank), ...commands.map(c => `${c.command}: ${c.result} (${c.summary})`));
    if (evidence.residualRisks || evidence.reviewFindings) sections[2].push('Structured risks or review findings reported');
    if (evidence.changedFiles) sections[3].push('Structured changed files reported');
    structured = { failed: commands.filter(c => c.result === 'failed').length, notRun: commands.filter(c => c.result === 'not-run').length,
      unmet: (evidence.criteriaSatisfied ?? []).filter(c => c.status === 'not-satisfied').length };
  }
  // Names match as whole words, so blender-export is not found in blender-export-pipeline.
  const reference = reportReference.test(text);
  const checks = sections[1].length ? sections[1].join('\n') : reference ? '' : text;
  const skills = skillNames.filter(n => new RegExp(`(?<![\\w-])${escape(n)}(?![\\w-])`).test(checks));
  return { chars: result?.length ?? 0, missing: reference ? [] : reportHeadings.filter((_, i) => (filesRequired || i < 3) && !sections[i].length),
    ...(reference ? { unchecked: 'file reference' } : {}), ...(skills.length ? { skills } : {}), ...(structured ? { structured } : {}) };
};
const ended = (state: string) => state === 'done' || state === 'failed' || state === 'stopped';
// Briefs written before the standard form use other headings; judge missing headings only on briefs
// that follow the form at all. A report is silent when the member left almost no final text.
const inForm = (b?: RunStat['brief']) => !!b && !b.unchecked && b.missing.length < briefHeadings.length;
const recordedBrief = (r: Pick<RunStat, 'task' | 'brief'>) => isRevivalNotice(r.task) ? undefined : r.brief;
const silentReport = (r?: { chars: number; missing: string[] }) => !!r && r.chars < 80 && r.missing.length > 0;
const formalReport = (r?: RunStat['report']) => !!r && !r.unchecked && !silentReport(r) && r.missing.length === 0;
// pi-subagents and pi both list skills as <skill><name/><description/><location/></skill>.
export function listedSkills(prompt: string) {
  const block = /<available_skills>[\s\S]*?<\/available_skills>/.exec(prompt)?.[0] ?? '';
  const entries = [...block.matchAll(/<skill>[\s\S]*?<name>([^<]+)<\/name>[\s\S]*?<location>([^<]+)<\/location>[\s\S]*?<\/skill>/g)];
  const skills = new Map(entries.map(m => [m[1].trim(), { name: m[1].trim(), dir: dirname(m[2].trim()) }]));
  const add = (name: string, dir: string) => {
    const home = process.env.HOME;
    const resolved = home ? dir.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, home) : dir;
    if (!skills.has(name)) skills.set(name, { name, dir: resolved });
  };
  const instructed = new Set<string>();
  for (const instructions of prompt.matchAll(/<project_instructions\s+path="([^"]+)"\s*>([\s\S]*?)<\/project_instructions>/g)) {
    if (!/^(?:AGENTS(?:\.override)?|CLAUDE)\.md$/i.test(basename(instructions[1]))) continue;
    // Quoted paths can contain spaces. Unquoted paths end at whitespace or markdown punctuation.
    const paths = /`([^`\r\n]+\/SKILL\.md)`|"([^"\r\n]+\/SKILL\.md)"|'([^'\r\n]+\/SKILL\.md)'|([^\s"'`()<>]+\/SKILL\.md)\b/g;
    for (const path of instructions[2].matchAll(paths)) {
      const dir = dirname(path[1] ?? path[2] ?? path[3] ?? path[4]);
      const name = [...skills.values()].find(s => basename(s.dir) === basename(dir))?.name ?? basename(dir);
      const skillDir = isAbsolute(dir) || /^(?:~|\$HOME|\$\{HOME\})(?=\/)/.test(dir) ? dir : resolve(dirname(instructions[1]), dir);
      instructed.add(name);
      add(name, skillDir);
    }
  }
  const core: string[] = [];
  for (const m of prompt.matchAll(/^Core skill (\S+): this is how you work in this role, so follow it\. Its whole text is below; do not read its SKILL\.md again\. Its other files are in (.+); resolve its relative paths there\.$/gm)) {
    core.push(m[1]);
    add(m[1], m[2]);
  }
  return { chars: block.length, skills: [...skills.values()], core, instructed };
}
export function recordListedSkills(stat: RunStat, prompt: string, checkout: string, role?: Pick<Role, 'skills' | 'core' | 'optionalSkills'>) {
  const found = listedSkills(prompt);
  stat.skills.listed = [...new Set([...stat.skills.listed, ...found.skills.map(s => s.name)])];
  for (const { name, dir } of found.skills) {
    const sources: SkillSource[] = [];
    if (role?.skills?.includes(name) || role?.core?.includes(name) || found.core.includes(name)) sources.push('role');
    else if (role?.optionalSkills?.includes(name)) sources.push('optional');
    if (isRepoSkill(checkout, dir)) sources.push('repository');
    if (found.instructed.has(name)) sources.push('instructions');
    if (!sources.length) sources.push('other');
    const previous = stat.skills.sources && Object.hasOwn(stat.skills.sources, name) ? stat.skills.sources[name] : [];
    (stat.skills.sources ??= Object.create(null))[name] = [...new Set([...previous, ...sources])];
  }
  stat.skills.listedChars = Math.max(stat.skills.listedChars, found.chars);
  if (found.core.length) stat.skills.core = [...new Set([...(stat.skills.core ?? []), ...found.core])];
  if (stat.skills.extra) stat.skills.extra = stat.skills.extra.filter(name => !stat.skills.listed.includes(name));
  return found.skills;
}
function recordBrief(stat: RunStat, text: string) {
  if (stat.role !== 'orchestrator' && isRevivalNotice(text)) { stat.resumed = true; return; }
  if (stat.task || (stat.role !== 'orchestrator' && stat.resumed)) return;
  stat.task = text.replace(/\s+/g, ' ').trim().slice(0, 240);
  if (stat.role !== 'orchestrator') stat.brief = briefCheck(text);
}
// The folder name before SKILL.md names the skill, wherever it lives (skills/, managed-skills.archived-*/)
// and however the path is written ($S/<name>/SKILL.md in a shell command counts too).
const skillPath = /(\$\{?)?([^\s"'`/${}]+)\}?\/SKILL\.md/g;
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
type ListedSkill = { name: string; dir: string };
type ScriptAccess = Omit<SkillScript, 'turn'>;

// This is attribution from tool arguments, not a shell or Python interpreter. Use named paths or
// a literal sys.path entry plus an import; don't infer what an arbitrary wrapper ran internally.
export function skillScriptAccess(tool: string, args: unknown, listed: ListedSkill[]): ScriptAccess[] {
  const a = args as { command?: unknown; code?: unknown } | undefined;
  const found = new Map<string, ScriptAccess>();
  const slash = (p: string) => p.replace(/\\/g, '/');
  const dirName = (p: string) => basename(slash(p));
  const skillDir = (dir: string) => {
    const folder = dirName(dir);
    if (!/^[\w.-]+$/.test(folder) || folder === '.' || folder === '..') return;
    const expanded = dir.replace(/^~\//, `${process.env.HOME ?? '~'}/`);
    const known = listed.find(s => slash(s.dir) === expanded) ?? listed.find(s => dirName(s.dir) === folder);
    const exists = existsSync(join(expanded, 'SKILL.md'));
    if (known) return exists ? { name: known.name, dir: expanded } : known;
    if (exists || /(?:^|\/)(?:role-skills|skills)\//.test(dir)) return { name: folder, dir: expanded };
  };
  const add = (name: string, file: string) => found.set(`${name}/${file}`, { name, file });
  const namedPath = (raw: string) => {
    const m = /^(?:.*\/)?([^/]+)\/scripts\/([\w.-]+\.py)$/.exec(slash(raw));
    if (!m) return;
    const skill = skillDir(dirname(dirname(slash(raw))));
    if (skill) add(skill.name, m[2]);
  };
  const python = (code: string) => {
    const scripts: ListedSkill[] = [];
    const variables = new Map<string, string>();
    // Only literal and simple variable paths are resolvable without executing the code.
    const literal = (raw: string) => {
      const token = raw.trim();
      const str = /^(?:[rRfF]{1,2})?(['"])(.*)\1$/.exec(token)?.[2];
      return str === undefined ? variables.get(token) : str.replace(/\{(\w+)\}/g, (full, name: string) => variables.get(name) ?? full);
    };
    const importModule = (module: string) => {
      const file = `${module}.py`;
      const from = scripts.find(s => existsSync(join(s.dir, 'scripts', file)));
      if (from) add(from.name, file);
    };
    for (const { text } of shellStatements(code)) {
      for (const m of text.matchAll(/(['"])([^'"\r\n]+)\1/g)) namedPath(literal(m[0]) ?? m[2]);
      const assign = /^([A-Za-z_]\w*)\s*=\s*(.+)$/.exec(text);
      const value = assign ? literal(assign[2]) : undefined;
      if (assign && value !== undefined) variables.set(assign[1], value);
      const set = /\bsys\.path\.(insert|append)\(\s*(?:(\d+)\s*,\s*)?([\s\S]+?)\s*\)\s*$/.exec(text);
      const path = set && literal(set[3]);
      if (set && path && /\/scripts\/?$/.test(slash(path))) {
        const dir = dirname(slash(path).replace(/\/$/, ''));
        const skill = skillDir(dir);
        if (skill) scripts.splice(set[1] === 'insert' ? Number(set[2] ?? 0) : scripts.length, 0, skill);
      }
      const imports = /^import\s+(.+)$/.exec(text)?.[1];
      if (imports) for (const entry of imports.split(',')) {
        const module = /^\s*([A-Za-z_]\w*)(?:\s+as\s+\w+)?\s*$/.exec(entry)?.[1];
        if (module) importModule(module);
      }
      const from = /^from\s+([A-Za-z_]\w*)\s+import\b/.exec(text)?.[1];
      if (from) importModule(from);
      for (const m of text.matchAll(/\bimportlib\.import_module\(\s*(['"])([A-Za-z_]\w*)\1\s*\)/g)) importModule(m[2]);
    }
  };
  if (tool.startsWith('mcp__') && typeof a?.code === 'string') python(a.code);
  if (tool === 'bash' && typeof a?.command === 'string') {
    const vars = new Map<string, string>();
    const expand = (text: string) => text.replace(/\$\{(\w+)\}|\$(\w+)/g, (full, a: string, b: string) => vars.get(a ?? b) ?? full);
    for (const { text } of shellStatements(a.command.replace(/\\\r?\n/g, ''))) {
      const words = shellWords(text);
      const start = commandStart(words);
      for (const { value } of words.slice(0, start)) {
        const m = /^(\w+)=(.*)$/.exec(value);
        if (m) vars.set(m[1], expand(m[2].replace(/^(['"])(.*)\1$/, '$2')));
      }
      const program = expand(words[start]?.value ?? '');
      namedPath(program);
      if (!/^(?:blender(?:[\d.-]+)?|python(?:[\d.]+)?|uv|uvx|xvfb-run|timeout|run_in_blender\.py)$/.test(dirName(program))) continue;
      const argv = words.slice(start + 1).map(w => w.raw.startsWith("'") ? w.value : expand(w.value));
      for (const [i, word] of argv.entries()) {
        if (['-c', '--expr', '--python-expr'].includes(argv[i - 1])) python(word);
        else {
          const option = /^(--python|-P|--python-expr|--expr)=(.*)$/.exec(word);
          const value = option ? option[2].replace(/^(['"])([\s\S]*)\1$/, '$2') : word;
          if (option?.[1].endsWith('expr')) python(value);
          else namedPath(value);
        }
      }
    }
  }
  return [...found.values()];
}

// A shell command prints a file whole when the simple command that names it is a cat without a pipe.
const printedWhole = (command: string, file: string) => command.split(/&&|\|\||;|\n/).some(part => part.includes(file) && /^\s*cat\s/.test(part) && !part.includes('|'));
// What one read or bash call opened: skills by their SKILL.md, and documents inside a skill's folder.
// One command can open several (`cat a/SKILL.md; cat b/SKILL.md b/references/x.md`); each is recorded.
// `S=/…/toolkit; grep … $S/SKILL.md` names the skill in the variable's value, not in its name: a run
// was recorded as reading a skill called "S".
export const skillAccess = (tool: string, args: unknown, listed: { name: string; dir: string }[]) => {
  const a = args as { path?: unknown; command?: unknown; offset?: unknown; limit?: unknown } | undefined;
  const bash = tool === 'bash';
  const text = String(bash ? a?.command ?? '' : a?.path ?? '');
  const ranged = !bash && ((a?.limit !== undefined && a.limit !== null) || Number(a?.offset ?? 1) > 1);
  const partial = (file: string) => bash ? !printedWhole(text, file) : ranged;
  const skills = new Map<string, { partial: boolean; dir?: string }>();
  const docs = new Map<string, { name: string; file: string; partial: boolean }>();
  const add = (name: string, file: string, dir?: string) => {
    const now = partial(file);
    const had = skills.get(name);
    skills.set(name, { partial: had ? had.partial && now : now, dir: dir ?? had?.dir });
  };
  for (const m of text.matchAll(skillPath)) {
    if (!m[1]) {
      const known = listed.find(s => basename(s.dir) === m[2]);
      add(known?.name ?? m[2], `${m[2]}/SKILL.md`, known?.dir);
      continue;
    }
    if (!/^[A-Za-z_]\w*$/.test(m[2])) continue;
    const value = new RegExp(`(?:^|[\\s;&(])${m[2]}=["']?([^\\s"';&)]+)`).exec(text)?.[1];
    const folder = value?.replace(/\/+$/, '').split('/').pop();
    if (folder) add(listed.find(s => basename(s.dir) === folder)?.name ?? folder, m[0]);
  }
  // Documents are matched by a listed skill's folder name, so a relative path after `cd skills` counts.
  // Markdown can be anywhere in the skill; files under references need not be Markdown.
  for (const s of listed) for (const m of text.matchAll(new RegExp(`(?:^|[\\s/"'\`=])${escape(basename(s.dir))}/(references/[\\w./-]+|[\\w./-]+\\.md)(?=$|[^\\w./-])`, 'g'))) {
    if (basename(m[1]) === 'SKILL.md' || m[1].endsWith('/') || m[1].split('/').includes('..')) continue;
    docs.set(`${s.name}/${m[1]}`, { name: s.name, file: m[1], partial: partial(`${basename(s.dir)}/${m[1]}`) });
  }
  return { skills: [...skills].map(([name, v]) => ({ name, partial: v.partial, dir: v.dir })), docs: [...docs.values()] };
};
const toolAccess = (tool: string, args: unknown, listed: ListedSkill[]) => ({
  ...(tool === 'read' || tool === 'bash' ? skillAccess(tool, args, listed) : { skills: [], docs: [] }),
  scripts: skillScriptAccess(tool, args, listed),
});
type Access = ReturnType<typeof toolAccess>;
const hasAccess = (access: Access) => access.skills.length || access.docs.length || access.scripts.length;
const recordAccess = (stat: RunStat, access: Access, turn: number, chars: number, isError: boolean) => {
  const extra = (name: string) => {
    if (!stat.skills.listed.includes(name)) stat.skills.extra = [...new Set([...(stat.skills.extra ?? []), name])];
  };
  // A script can run and exit nonzero (e.g. a delivery audit found failures). Retain the attempt.
  if (access.scripts.length) {
    stat.skills.scripts ??= [];
    for (const script of access.scripts) { stat.skills.scripts.push({ ...script, turn }); extra(script.name); }
  }
  if (isError) return;
  const share = Math.round(chars / Math.max(1, access.skills.length + access.docs.length));
  for (const r of access.skills) {
    const docs = r.dir ? skillDocs(r.dir).length : 0;
    stat.skills.read.push({ name: r.name, turn, chars: share, kind: r.partial ? 'partial' : 'full', ...(r.partial ? { partial: true } : {}), ...(docs ? { docs } : {}) });
    extra(r.name);
  }
  if (access.docs.length) stat.skills.docs = [...(stat.skills.docs ?? []), ...access.docs.map(d => ({ name: d.name, file: d.file, turn, kind: 'reference' as const, ...(d.partial ? { partial: true } : {}) }))];
};
// Work a lead should hand to members: built-in tools that read, search, run or edit. Team, subagent,
// mailbox and lesson tools are coordination; reading a SKILL.md is how a skill is used.
const workTools = new Set(['bash', 'read', 'edit', 'write', 'grep', 'find', 'ls']);
type WorkBash = 'acceptance' | 'build' | 'test' | 'mixed-work' | 'mixed-activity';
const workBash = (kind: LeadBash | undefined): kind is WorkBash => kind === 'acceptance' || kind === 'build' || kind === 'test' || kind === 'mixed-work' || kind === 'mixed-activity';
const leadActivity = (tool: 'read' | 'bash', args: unknown, durationMs?: number): LeadBash | undefined => {
  const a = args as { path?: string; command?: string } | undefined;
  if (tool === 'bash') return classifyLeadBash(String(a?.command ?? ''), durationMs);
  if (typeof a?.path === 'string') {
    if (memberReportPath(a.path)) return 'reports';
    if (leadTeamPath(a.path)) return 'team';
    if (/(?:^|\/)SKILL\.md$/.test(a.path)) return 'skill';
  }
};
export const leadCheckMayRunLong = (tool: string, args: unknown) => tool === 'bash' &&
  leadActivity('bash', args) === 'acceptance' && leadActivity('bash', args, Infinity) !== 'acceptance';
const leadTool = (tool: string): tool is 'read' | 'bash' => tool === 'read' || tool === 'bash';
// Watching still uses the lead's context, so it counts for the live warning. The retrospective
// subtracts it separately so repeated polling does not look like work done in place of a member.
export const directWork = (tool: string, args: unknown, durationMs?: number) => {
  if (!workTools.has(tool)) return false;
  const activity = leadTool(tool) ? leadActivity(tool, args, durationMs) : undefined;
  return activity === undefined || ['watch', 'build', 'test', 'mixed-work'].includes(activity);
};
type WorkCounts = Pick<RunStat, 'tools' | 'coordinationBash' | 'coordination' | 'watchBash' | 'leadBash'>;
const directCalls = (r: WorkCounts) => Object.entries(r.tools ?? {}).flatMap(([tool, count]): [string, number][] => {
  const coordination = (tool === 'bash' ? (r.coordinationBash ?? 0) + (r.watchBash ?? 0) + (r.leadBash?.acceptance ?? 0) +
    (r.leadBash?.['mixed-work'] ?? 0) + (r.leadBash?.['mixed-activity'] ?? 0) : 0) + (leadTool(tool)
    ? Object.values(r.coordination ?? {}).reduce((n, byTool) => n + (byTool[tool] ?? 0), 0) : 0);
  const direct = count - coordination;
  return workTools.has(tool) && direct > 0 ? [[tool, direct]] : [];
});
export const directCount = (r: WorkCounts) => directCalls(r).reduce((n, [, c]) => n + c, 0);
const directList = (r: WorkCounts) => directCalls(r).sort((a, b) => b[1] - a[1]).map(([t, c]) => `${t} ${c}`).join(', ');
const coordinationList = (r: WorkCounts) => {
  const labels: [Coordination, string][] = [['reports', 'member report reads'], ['ham', 'HAM'], ['git', 'Git'], ['team', 'team records'], ['mixed', 'mixed']];
  const parts = labels.flatMap(([kind, label]) => {
    const counts = r.coordination?.[kind];
    const total = (counts?.read ?? 0) + (counts?.bash ?? 0);
    return total ? [`${label} ${total}`] : [];
  });
  if (r.coordinationBash) parts.push(`legacy HAM/Git ${r.coordinationBash}`);
  return parts.join(', ');
};
const countTool = (stat: RunStat, tool: string, args: unknown, durationMs?: number) => {
  const kind = leadTool(tool) ? leadActivity(tool, args, durationMs) : undefined;
  if (kind === 'skill') return;
  stat.tools ??= {};
  stat.tools[tool] = (stat.tools[tool] ?? 0) + 1;
  if (stat.role !== 'orchestrator' || !leadTool(tool)) return;
  if (kind === 'watch') { stat.watchBash = (stat.watchBash ?? 0) + 1; return; }
  if (workBash(kind)) {
    stat.leadBash ??= {};
    stat.leadBash[kind] = (stat.leadBash[kind] ?? 0) + 1;
    return;
  }
  if (kind) {
    stat.coordination ??= {};
    const counts = stat.coordination[kind] ??= {};
    counts[tool] = (counts[tool] ?? 0) + 1;
  }
};
const scoutReadPath = (stat: RunStat, tool: string, args: unknown, access: Access, cwd: string, checkout: string) => {
  if (stat.role !== 'scout' || stat.resumed || tool !== 'read' || hasAccess(access)) return;
  const input = (args as { path?: unknown } | undefined)?.path;
  if (typeof input !== 'string' || !input.trim() || memberReportPath(input)) return;
  const path = resolve(cwd, input.replace(/^@/, '').replace(/^~(?=\/)/, process.env.HOME ?? '~'));
  const local = relative(checkout, path);
  return local && local !== '..' && !local.startsWith('../') ? local : path;
};
type ToolSample = { access: Access; turn: number; readPath?: string };
const recordReadPath = (stat: RunStat, path: string | undefined, isError: boolean) => {
  if (!path || isError) return;
  const paths = stat.readPaths ??= [];
  if (!paths.includes(path)) paths.push(path);
};
const textOf = (result: unknown) => {
  const content = (result as { content?: { type: string; text?: string }[] } | undefined)?.content;
  return Array.isArray(content) ? content.reduce((n, c) => n + (c.type === 'text' ? c.text?.length ?? 0 : 0), 0) : 0;
};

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
  // Use the same child events that keep the member row live on the board. The parent's
  // pi-subagents status projection has no cost or compactions and is only read for display.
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
    const report = (e.toolName === ASK_TOOL && e.input.reason === 'progress_update') ||
      (e.toolName === 'team_send' && (e.input.to === 'lead' || e.input.to === `lead@${team.id}`) &&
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

function legacyMainLead(stat: RunStat) {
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
const scriptSummary = (runs: RunStat[]) => {
  const counts = new Map<string, number>();
  for (const r of runs) for (const s of r.skills.scripts ?? []) {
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
    for (const name of r.skills.listed) use(name).listed++;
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
export function statsReport(stats: RunStat[], only?: string) {
  const roles = [...new Set(stats.map(s => s.role))].filter(r => !only || r === only).sort();
  if (!roles.length) return only ? `No recorded runs for role ${only}.` : 'No recorded runs yet. Runs are recorded from now on.';
  const lines: string[] = [`pi-team run statistics: ${stats.length} runs in ${new Set(stats.map(s => s.team)).size} teams (judgements need ${MIN_RUNS}+ runs)`];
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

// Rebuild records from the session files of current and archived teams, for runs that finished
// before pi-team recorded them itself. Existing records are left alone.
export function reportPreset(team: Team, dir: string): Presets {
  try {
    const captured = readJson<Presets>(join(dir, 'preset.json'));
    if (captured) return captured;
    const cwd = team.worktree || (team.repo && isAbsolute(team.repo) && existsSync(team.repo) ? team.repo : undefined);
    return cwd ? presetCatalog(cwd).presets : {};
  } catch { return {}; }
}
export function sessionRunMeasurement(team: Team, p: Participant, role?: Role) {
  const stat: RunStat = { v: 1, team: team.id, teamKind: team.kind ?? 'worktree', preset: team.preset, repo: basename(team.repo), role: p.role, key: p.key, sessionId: p.sessionId,
    startedAt: p.startedAt ?? p.at, endedAt: p.at, state: p.state, resumed: false, models: [], turns: 0,
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, cost: 0, maxContext: 0, skills: { listed: [], listedChars: 0, read: [] } };
  let listed: { name: string; dir: string }[] = [];
  const calls = new Map<string, ToolSample & { tool: string; args: unknown }>();
  const observe = (e: any) => {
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
        const timed = leadCheckMayRunLong(c.name, c.arguments) && p.role === 'orchestrator';
        if (!timed) countTool(stat, c.name, c.arguments, Infinity);
        const access = toolAccess(c.name, c.arguments, listed);
        const readPath = scoutReadPath(stat, c.name, c.arguments, access, team.worktree, team.worktree);
        if (timed || readPath || hasAccess(access)) calls.set(c.id, { access, turn: stat.turns, readPath, tool: c.name, args: c.arguments });
      }
    } else if (m.role === 'toolResult') {
      const entry = calls.get(m.toolCallId);
      calls.delete(m.toolCallId);
      if (entry) {
        if (p.role === 'orchestrator' && leadCheckMayRunLong(entry.tool, entry.args)) countTool(stat, entry.tool, entry.args, m.durationMs ?? Infinity);
        recordReadPath(stat, entry.readPath, m.isError === true);
        if (hasAccess(entry.access)) recordAccess(stat, entry.access, entry.turn, textOf(m), m.isError === true);
      }
    }
  };
  const finish = (filesRequired: boolean, result = p.error ? undefined : p.result) => {
    // A timed check without a result cannot be assumed to have been short.
    for (const entry of calls.values()) if (p.role === 'orchestrator' && leadCheckMayRunLong(entry.tool, entry.args)) countTool(stat, entry.tool, entry.args, Infinity);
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
      if (!sources.includes('repository')) continue;
      const sessions = presented.get(name) ?? new Set<string>();
      sessions.add(r.sessionId);
      presented.set(name, sessions);
    }
    for (const name of [...(r.skills?.core ?? []), ...(r.skills?.read ?? []).map(x => x.name), ...(r.skills?.docs ?? []).map(x => x.name)]) read.add(name);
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
  const runs = all.filter(s => s.team === teamId && !legacyMainLead(s));
  if (!runs.length) return { text: `No run records for team ${teamId}.`, hasSignals: false };
  const reportOf = reportForSignals(teamId, runs, teamsDir);
  const total = runs.reduce((n, r) => n + r.cost, 0);
  const lines = [`# Retrospective draft: ${teamId}`, '',
    `${runs.length} runs · $${total.toFixed(2)} · ${runs.reduce((n, r) => n + r.turns, 0)} turns · cache read ${k(runs.reduce((n, r) => n + r.tokens.cacheRead, 0))}`, '', '## Runs'];
  for (const r of [...runs].sort((a, b) => a.startedAt - b.startedAt)) {
    const read = [...new Set(r.skills.read.map(x => x.name))];
    const used = usedSkills(r);
    const unused = r.skills.listed.filter(n => !used.has(n) && !r.skills.core?.includes(n)).length;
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
    const flags = [
      brief ? brief.unchecked ? `brief unchecked (${brief.unchecked})` : !inForm(brief) ? 'brief not in the standard form' : brief.missing.length ? `brief missing ${brief.missing.join(', ')}` : '' : '',
      report ? report.unchecked ? `report unchecked (${report.unchecked})` : silentReport(report) ? 'no report' : !formalReport(report) ? 'report not in the standard form' : '' : '',
      report?.structured ? `structured acceptance evidence (${report.structured.failed} failed checks, ${report.structured.notRun} checks not run, ${report.structured.unmet} unmet criteria)` : '',
      r.skills.extra?.length ? `read or ran scripts from unlisted skills: ${r.skills.extra.join(', ')}` : '',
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
export function retroSignals(teamId: string, runs: RunStat[], others: RunStat[], teamsDir = root) {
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
    const listed = [...new Set(mine.flatMap(r => r.skills.listed))];
    const used = new Set(mine.flatMap(r => [...(r.skills.core ?? []), ...usedSkills(r)]));
    const never = listed.filter(n => !used.has(n));
    if (never.length >= 5) notes.push(`${role} carried ${never.length} skills it never used (${never.slice(0, 5).join(', ')}, …): see /team stats ${role} before trimming the role.`);
  }
  // A lead's own reads, searches and commands each re-read its whole context. Small work is its own;
  // this many calls means jobs grew inside the lead instead of moving to a member.
  for (const r of runs.filter(r => r.role === 'orchestrator' && directCount(r) + (r.leadBash?.['mixed-work'] ?? 0) >= 20)) {
    const mixed = r.leadBash?.['mixed-work'];
    notes.push(`The lead (${r.key}) ran ${directCount(r)} direct work calls${directCount(r) ? ` (${directList(r)})` : ''}${mixed ? ` and ${mixed} mixed calls containing work` : ''} over ${r.turns} turns with up to ${k(r.maxContext)} context: past small work, hand the job to the member whose field fits (or resume one) with what you found so far; builds, long-running tests and long logs always go to a member.`);
  }
  for (const r of runs.filter(r => r.role === 'orchestrator' && (r.watchBash ?? 0) >= 10)) {
    notes.push(`The lead (${r.key}) watched processes or logs in ${r.watchBash} shell calls: wait for the member's completion notice, or check status once instead of polling.`);
  }
  const silent = runs.filter(r => silentReport(reportOf(r)));
  if (silent.length) notes.push(`Ended without a report: ${silent.map(r => `${r.key} (${r.state}${inForm(recordedBrief(r)) && r.brief!.missing.includes('Limits') ? ', brief had no Limits' : ''})`).join(', ')}.`);
  const briefed = runs.filter(r => recordedBrief(r) && !r.brief?.unchecked);
  const outside = briefed.filter(r => !inForm(r.brief));
  if (outside.length) notes.push(`${outside.length} of ${briefed.length} briefs were not in the standard form.`);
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
  const extra = runs.flatMap(r => (r.skills.extra ?? []).map(n => `${n} (${r.role})`));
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
