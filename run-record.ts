import { existsSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { commandStart, shellStatements, shellWords } from './shell.ts';
import { leadActivity, leadBashBreakdown, leadTool, leadWorkSampleLimit, memberReportPath, researchTool, workBash, type LeadWorkSample } from './lead-bash.ts';
import { briefCheck } from './brief-report.ts';
import { isRevivalNotice } from './step.ts';
import { isRepoSkill } from './skills.ts';
import { listedSkills, skillCollection, skillDocs, skillName } from './skill-list.ts';
import type { Role } from './presets.ts';
import type { RunStat, SkillScript, SkillSource } from './stats.ts';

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
export function recordBrief(stat: RunStat, text: string) {
  if (stat.role !== 'orchestrator' && isRevivalNotice(text)) { stat.resumed = true; stat.resumeAfterTurn = stat.turns; return; }
  if (stat.task || (stat.role !== 'orchestrator' && stat.resumed)) return;
  stat.task = text.replace(/\s+/g, ' ').trim().slice(0, 240);
  if (stat.role !== 'orchestrator') stat.brief = briefCheck(text);
}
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
    if (!literalSkillPath(dir) || !skillName(folder)) return;
    const expanded = dir.replace(/^~\//, `${process.env.HOME ?? '~'}/`);
    const known = listed.find(s => skillName(s.name) && slash(s.dir) === expanded) ?? listed.find(s => skillName(s.name) && dirName(s.dir) === folder);
    const exists = existsSync(join(expanded, 'SKILL.md'));
    if (known) return exists ? { name: known.name, dir: expanded } : known;
    if (exists || skillCollection(dirName(dirname(slash(dir))))) return { name: folder, dir: expanded };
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

// Keep only literal paths, including paths under an archived skill collection. Never expand a glob.
const literalSkillPath = (path: string) => !/[*?<>[\]{}$`\\]/.test(path) && !path.split('/').includes('..');
const readers = new Set(['cat', 'sed', 'grep', 'rg', 'head', 'tail', 'wc', 'ls', 'less', 'more', 'bat', 'awk', 'stat', 'nl']);
export const skillAccess = (tool: string, args: unknown, listed: ListedSkill[]) => {
  const a = args as { path?: unknown; command?: unknown; offset?: unknown; limit?: unknown } | undefined;
  const skills = new Map<string, { partial: boolean; dir?: string }>();
  const docs = new Map<string, { name: string; file: string; partial: boolean }>();
  const named = new Map(listed.filter(s => skillName(s.name)).map(s => [basename(s.dir), s]));
  const add = (path: string, partial: boolean) => {
    if (!literalSkillPath(path)) return;
    const parts = path.replace(/^@/, '').split('/');
    const file = parts.at(-1);
    if (file === 'SKILL.md') {
      const folder = parts.at(-2) ?? '';
      const known = named.get(folder);
      if (!known && !(skillName(folder) && skillCollection(parts.at(-3) ?? ''))) return;
      const name = known?.name ?? folder;
      skills.set(name, { partial: (skills.get(name)?.partial ?? true) && partial, dir: known?.dir });
      return;
    }
    // References can be non-Markdown files, while other documents require a Markdown extension.
    for (let i = parts.length - 2; i >= 0; i--) {
      const folder = parts[i];
      const known = named.get(folder);
      if (!known && !(skillName(folder) && skillCollection(parts[i - 1] ?? ''))) continue;
      const file = parts.slice(i + 1).join('/');
      if (!/^(?:references\/[\w./-]+|[\w./-]+\.md)$/.test(file) || file.endsWith('/')) continue;
      const name = known?.name ?? folder;
      const key = `${name}/${file}`;
      docs.set(key, { name, file, partial: (docs.get(key)?.partial ?? true) && partial });
      return;
    }
  };
  if (tool === 'read' && typeof a?.path === 'string') add(a.path, a.limit != null || Number(a.offset ?? 1) > 1);
  if (tool === 'bash' && typeof a?.command === 'string') {
    const vars = new Map<string, string>();
    const expand = (text: string) => text.replace(/\$\{(\w+)\}|\$(\w+)/g, (full, a: string, b: string) =>
      vars.get(a ?? b) ?? ((a ?? b) === 'HOME' ? '~' : full));
    for (const { text, after } of shellStatements(a.command.replace(/\\\r?\n/g, ''))) {
      const words = shellWords(text);
      const start = commandStart(words);
      for (const { value } of words.slice(0, start)) {
        const m = /^([A-Za-z_]\w*)=(.*)$/.exec(value);
        if (m) vars.set(m[1], expand(m[2].replace(/^(['"])(.*)\1$/, '$2')));
      }
      const program = basename(words[start]?.value ?? '');
      if (/^python(?:[\d.]+)?$/.test(program)) {
        const argv = words.slice(start + 1);
        const code = argv.find((_, i) => argv[i - 1]?.value === '-c');
        if (code) {
          const text = code.raw.startsWith("'") ? code.value : expand(code.value);
          // Recognize literal Python file reads, not arbitrary strings that mention a skill path.
          const readOnly = String.raw`(?=\)|,\s*(?:mode\s*=\s*)?['"]r[bt]?['"]\s*[,)]|,\s*(?:encoding|errors|newline)\s*=)`;
          const open = String.raw`\b(?:io\.)?open\(\s*(?<openQuote>['"])(?<opened>[^'"\r\n]+)\k<openQuote>\s*${readOnly}`;
          const path = String.raw`\bPath\(\s*(?<pathQuote>['"])(?<read>[^'"\r\n]+)\k<pathQuote>\s*\)\.read_(?:text|bytes)\s*\(`;
          const skip = String.raw`#[^\r\n]*|(?<quote>['"])(?:\\[\s\S]|(?!\k<quote>)[^\\\r\n])*\k<quote>`;
          for (const match of text.matchAll(new RegExp(`${open}|${path}|${skip}`, 'g'))) {
            const path = match.groups?.opened ?? match.groups?.read;
            if (path) add(path, true);
          }
        }
      }
      if (!readers.has(program)) continue;
      for (const word of words.slice(start + 1)) {
        if (/^[<>]/.test(word.raw)) break;
        if (!word.value.startsWith('-')) add(word.raw.startsWith("'") ? word.value : expand(word.value), program !== 'cat' || after === '|');
      }
    }
  }
  return { skills: [...skills].map(([name, v]) => ({ name, ...v })), docs: [...docs.values()] };
};
export const toolAccess = (tool: string, args: unknown, listed: ListedSkill[]) => ({
  ...(tool === 'read' || tool === 'bash' ? skillAccess(tool, args, listed) : { skills: [], docs: [] }),
  scripts: skillScriptAccess(tool, args, listed),
});
type Access = ReturnType<typeof toolAccess>;
export const hasAccess = (access: Access) => access.skills.length || access.docs.length || access.scripts.length;
export const recordAccess = (stat: RunStat, access: Access, turn: number, chars: number, isError: boolean) => {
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
  const beforeResume = (t: number) => stat.resumeAfterTurn !== undefined && t <= stat.resumeAfterTurn && turn > stat.resumeAfterTurn;
  for (const r of access.skills) {
    const docs = r.dir ? skillDocs(r.dir).length : 0;
    const afterResume = stat.skills.read.some(prior => prior.name === r.name && beforeResume(prior.turn));
    stat.skills.read.push({ name: r.name, turn, chars: share, kind: r.partial ? 'partial' : 'full', ...(r.partial ? { partial: true } : {}), ...(docs ? { docs } : {}), ...(afterResume ? { afterResume: true } : {}) });
    extra(r.name);
  }
  if (access.docs.length) stat.skills.docs = [...(stat.skills.docs ?? []), ...access.docs.map(d => ({ name: d.name, file: d.file, turn, kind: 'reference' as const, ...(d.partial ? { partial: true } : {}),
    ...(stat.skills.docs?.some(prior => prior.name === d.name && prior.file === d.file && beforeResume(prior.turn)) ? { afterResume: true as const } : {}) }))];
};
export const countTool = (stat: RunStat, tool: string, args: unknown, durationMs?: number, evidence?: Pick<LeadWorkSample, 'turn' | 'line' | 'callId'>) => {
  const bash = tool === 'bash' ? leadBashBreakdown(String((args as { command?: unknown } | undefined)?.command ?? ''), durationMs) : undefined;
  const kind = bash ? bash.kind : tool === 'read' ? leadActivity(tool, args, durationMs) : undefined;
  if (kind === 'skill') return;
  stat.tools ??= {};
  stat.tools[tool] = (stat.tools[tool] ?? 0) + 1;
  if (stat.role !== 'orchestrator') return;
  const sampleKind = kind === 'build' || kind === 'test' || kind === 'mixed-work' ? kind
    : kind !== undefined ? undefined : researchTool(tool) ? 'research' : tool === 'edit' || tool === 'write' ? 'edit' : tool === 'bash' ? 'shell' : undefined;
  if (evidence && sampleKind) {
    const samples = stat.leadWorkSamples ??= [];
    if (samples.length < leadWorkSampleLimit && samples.filter(s => s.kind === sampleKind).length < 3) samples.push({
      kind: sampleKind, tool, turn: evidence.turn, line: evidence.line,
      callId: typeof evidence.callId === 'string' && /^[\w.-]{1,255}$/.test(evidence.callId) ? evidence.callId : undefined,
    });
  }
  if (bash) {
    const { parts } = bash;
    const checks = stat.leadChecks ??= { merge: 0, shortTest: 0, acceptance: 0 };
    if (parts.includes('merge')) checks.merge++;
    if (parts.includes('short-test')) checks.shortTest++;
    if (parts.includes('acceptance')) checks.acceptance++;
    if (parts.length > 1) {
      const mixed = stat.leadMixedParts ??= {};
      for (const part of parts) mixed[part] = (mixed[part] ?? 0) + 1;
    }
  }
  if (!leadTool(tool)) return;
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
export const scoutReadPath = (stat: RunStat, tool: string, args: unknown, access: Access, cwd: string, checkout: string) => {
  if (stat.role !== 'scout' || stat.resumed || tool !== 'read' || hasAccess(access)) return;
  const input = (args as { path?: unknown } | undefined)?.path;
  if (typeof input !== 'string' || !input.trim() || memberReportPath(input)) return;
  const path = resolve(cwd, input.replace(/^@/, '').replace(/^~(?=\/)/, process.env.HOME ?? '~'));
  const local = relative(checkout, path);
  return local && local !== '..' && !local.startsWith('../') ? local : path;
};
export type ToolSample = { access: Access; turn: number; readPath?: string };
export const recordReadPath = (stat: RunStat, path: string | undefined, isError: boolean) => {
  if (!path || isError) return;
  const paths = stat.readPaths ??= [];
  if (!paths.includes(path)) paths.push(path);
};
export const textOf = (result: unknown) => {
  const content = (result as { content?: { type: string; text?: string }[] } | undefined)?.content;
  return Array.isArray(content) ? content.reduce((n, c) => n + (c.type === 'text' ? c.text?.length ?? 0 : 0), 0) : 0;
};
