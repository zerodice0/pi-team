import { existsSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { commandStart, shellStatements, shellWords } from './shell.ts';
import { leadActivity, leadTool, memberReportPath, workBash } from './lead-bash.ts';
import { briefCheck } from './brief-report.ts';
import { isRevivalNotice } from './step.ts';
import { isRepoSkill } from './skills.ts';
import { escape, listedSkills, skillDocs } from './skill-list.ts';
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
  if (stat.role !== 'orchestrator' && isRevivalNotice(text)) { stat.resumed = true; return; }
  if (stat.task || (stat.role !== 'orchestrator' && stat.resumed)) return;
  stat.task = text.replace(/\s+/g, ' ').trim().slice(0, 240);
  if (stat.role !== 'orchestrator') stat.brief = briefCheck(text);
}
// The folder name before SKILL.md names the skill, wherever it lives (skills/, managed-skills.archived-*/)
// and however the path is written ($S/<name>/SKILL.md in a shell command counts too).
const skillPath = /(\$\{?)?([^\s"'`/${}]+)\}?\/SKILL\.md/g;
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
  for (const r of access.skills) {
    const docs = r.dir ? skillDocs(r.dir).length : 0;
    stat.skills.read.push({ name: r.name, turn, chars: share, kind: r.partial ? 'partial' : 'full', ...(r.partial ? { partial: true } : {}), ...(docs ? { docs } : {}) });
    extra(r.name);
  }
  if (access.docs.length) stat.skills.docs = [...(stat.skills.docs ?? []), ...access.docs.map(d => ({ name: d.name, file: d.file, turn, kind: 'reference' as const, ...(d.partial ? { partial: true } : {}) }))];
};
// Work a lead should hand to members: built-in tools that read, search, run or edit. Team, subagent,
// mailbox and lesson tools are coordination; reading a SKILL.md is how a skill is used.
export const countTool = (stat: RunStat, tool: string, args: unknown, durationMs?: number) => {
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
