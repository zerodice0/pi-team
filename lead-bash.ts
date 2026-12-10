import { commandStart, shellStatements, shellWords } from './shell.ts';
import { memberResultPath, RUN_FOLDER } from './runtime/index.ts';
import type { RunStat } from './stats.ts';

const gitCoordination = new Set(['commit', 'add', 'merge', 'rebase', 'cherry-pick', 'push', 'tag', 'stash', 'worktree']);
const gitValueOptions = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix']);
const pythonOptions = new Set(['-B', '-E', '-I', '-s', '-S', '-u']);
export type Coordination = 'reports' | 'ham' | 'git' | 'team' | 'mixed';
export const leadBashParts = ['reports', 'ham', 'git', 'merge', 'team', 'watch', 'acceptance', 'short-test', 'build', 'test', 'skill', 'work'] as const;
export type LeadBashPart = typeof leadBashParts[number];
export type LeadBash = Coordination | 'watch' | 'acceptance' | 'build' | 'test' | 'skill' | 'mixed-work' | 'mixed-activity';
export const leadTeamPath = (path: string) =>
  /(?:^|\/)\.pi\/agent\/teams\/[a-z0-9-]{1,32}\/(?:lead|team|members)\.json$/.test(path) && !/(?:^|\/)\.\.(?:\/|$)/.test(path);
export const memberReportPath = memberResultPath;
function simpleActivity(words: string[]): Coordination | 'merge' | 'git-check' | 'skill' | undefined {
  const [program, ...args] = words;
  const name = program?.split('/').pop();
  if (name === 'herdr_agent_messenger.py') return 'ham';
  if (name && /^python3(?:\.\d+)?$/.test(name)) {
    while (pythonOptions.has(args[0])) args.shift();
    if ((args[0] === '-m' && args[1] === 'ham') || args[0]?.split('/').pop() === 'herdr_agent_messenger.py') return 'ham';
    return;
  }
  if (name === 'sed' && args[0] === '-n' && /^\d+(?:,\d+)?p$/.test(args[1] ?? '')) args.splice(0, 2);
  else if (name === 'head' || name === 'tail') {
    if (args[0] === '-n' && /^\d+$/.test(args[1] ?? '')) args.splice(0, 2);
    else if (/^-\d+$/.test(args[0] ?? '')) args.shift();
  } else if (name !== 'cat' && name !== 'git') return;
  if (name !== 'git') {
    if (args[0] === '--') args.shift();
    if (!args.length || args.some(p => p.startsWith('-'))) return;
    if (args.every(memberReportPath)) return 'reports';
    if (args.every(leadTeamPath)) return 'team';
    if (args.every(p => /(?:^|\/)SKILL\.md$/.test(p))) return 'skill';
    return;
  }
  while (args[0]?.startsWith('-')) {
    const flag = args.shift()!;
    if (gitValueOptions.has(flag)) args.shift();
    else if (!/^-(?:C|c).+|^--(?:git-dir|work-tree|namespace|config-env|super-prefix)=|^--(?:no-pager|paginate|no-replace-objects|literal-pathspecs|glob-pathspecs|noglob-pathspecs|icase-pathspecs|no-optional-locks)$/.test(flag)) return;
  }
  const [verb, sub] = args;
  const endOptions = args.indexOf('--');
  const options = args.slice(1, endOptions >= 0 ? endOptions : undefined);
  if (options.includes('--dry-run') || (['add', 'push'].includes(verb) && options.includes('-n')) ||
      (verb === 'stash' && ['list', 'show'].includes(sub)) || (verb === 'worktree' && (sub === 'list' || (sub === 'prune' && options.includes('-n')))) ||
      (verb === 'tag' && (!sub || options.some(o => /^(?:-l|--(?:list|contains|no-contains|merged|no-merged|points-at))(?:=|$)/.test(o))))) return;
  if (gitCoordination.has(verb) || (verb === 'apply' && options.includes('--cached') && !options.includes('--check'))) return verb === 'merge' ? 'merge' : 'git';
  if (['status', 'diff', 'log'].includes(verb)) return 'git-check';
}

// Whitelist shell syntax rather than trying to evaluate commands. The one executable substitution
// allowed here is a cat with a single-quoted heredoc delimiter: the body is entirely literal.
function commandShape(input: string) {
  let text = '', quote = '', heredoc = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (c === '\\' && quote !== "'") {
      const next = input[++i];
      if (next === undefined) return;
      if (next === '\n') continue;
      if (next === '\r' && input[i + 1] === '\n') { i++; continue; }
      text += c + next;
      continue;
    }
    if (c === quote) quote = '';
    else if (!quote && (c === '"' || c === "'")) {
      // ANSI-C quoting has different escape rules. Check the joined text to catch line continuations too.
      if (c === "'" && /(?:^|[^\\])(?:\\\\)*\$$/.test(text)) return;
      quote = c;
    }
    else if (quote !== "'") {
      if (c === '`' || input.startsWith('$[', i)) return;
      if (input.startsWith('${', i) && !/^\$\{[A-Za-z_]\w*\}/.test(input.slice(i))) return;
      if (input.startsWith('$(', i)) {
        const start = /^\$\(cat[ \t]+<<[ \t]*'([\w-]+)'[ \t]*\r?\n/.exec(input.slice(i));
        if (!start || !/(?:^|[\s"=])$/.test(text)) return;
        const body = i + start[0].length;
        const end = new RegExp(`^${start[1]}(?=\\r?$|\\))`, 'm').exec(input.slice(body));
        if (!end) return;
        const close = /^(?:\r?\n[ \t]*)?\)/.exec(input.slice(body + end.index + end[0].length));
        if (!close) return;
        i = body + end.index + end[0].length + close[0].length - 1;
        if (!/^[\s";|&]|^$/.test(input.slice(i + 1))) return;
        text += '__literal_heredoc__';
        heredoc = true;
        continue;
      }
      if (!quote) {
        if (c === '#' && (!i || /[\s;|&]/.test(input[i - 1]))) {
          const end = input.indexOf('\n', i);
          if (end < 0) break;
          i = end;
          text += '\n';
          continue;
        }
        if (c === '2' && input.startsWith('2>&1', i) && /(?:^|\s)$/.test(text) && /^(?:[\s;|&]|$)/.test(input.slice(i + 4))) {
          i += 3;
          continue;
        }
        if ((c === '1' || c === '2' || c === '>') && /(?:^|\s)$/.test(text)) {
          const discard = /^[12]?>[ \t]*\/dev\/null(?=[\s;|&]|$)/.exec(input.slice(i));
          if (discard) { i += discard[0].length - 1; continue; }
        }
        if ('<>()'.includes(c) || (c === '&' && !input.startsWith('&&', i))) return;
        if (c === '&') { text += '&&'; i++; continue; }
      }
    }
    text += c;
  }
  return quote ? undefined : { text, heredoc };
}

const hamAssignment = /^([A-Za-z_]\w*)=(?:"(python3(?:\.\d+)?[ \t]+)?([^"\r\n]+)"|'([^'\r\n]+)'|([^"'\s]+))$/;
function hamVariable(text: string) {
  const m = hamAssignment.exec(text);
  if (!m) return;
  const path = m[3] ?? m[4] ?? m[5];
  if (!/^(?:(?:\$HOME|\$\{HOME\}|~)?\/)?[\w.\/ -]*herdr_agent_messenger\.py$/.test(path) ||
      path.split('/').pop() !== 'herdr_agent_messenger.py' || (m[2] && path.includes(' '))) return;
  return { name: m[1], path, python: m[2]?.trim() };
}
const directoryChange = (words: string[]) => words[0] === 'cd' && (words.length === 2 || words.length === 3 && words[1] === '--');
const grepFlag = /^-[EFGPivxwonqcsabHh]+$|^--(?:ignore-case|invert-match|extended-regexp|fixed-strings|line-number|color(?:=\w+)?)$/;
function trimsOutput(name: string, args: string[]) {
  // A trimmer must use the pipe as its input rather than doing a second read of a named file.
  if (name === 'head' || name === 'tail') {
    return /^(?:(?:-\d+|-[nc]\s*[+-]?\d+|--(?:lines|bytes)=[+-]?\d+)(?:\s+|$))*$/.test(args.join(' ')) && args.every(a => !/\s/.test(a));
  }
  if (name === 'cut') {
    for (let i = 0; i < args.length; i++) {
      if (/^-[bcdf]$/.test(args[i])) { if (!args[++i]) return false; }
      else if (!/^-[bcdf].+|^-s$|^--(?:bytes|characters|delimiter|fields|output-delimiter)=|^--(?:complement|only-delimited)$/.test(args[i])) return false;
    }
    return true;
  }
  if (name === 'grep') {
    let patterns = 0, options = true;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (options && arg === '--') options = false;
      else if (options && (arg === '-e' || arg === '--regexp')) { if (args[++i] === undefined) return false; patterns++; }
      else if (options && /^-e.|^--regexp=/.test(arg)) patterns++;
      else if (options && grepFlag.test(arg)) continue;
      else if (++patterns !== 1 || (options && arg.startsWith('-'))) return false;
    }
    return patterns > 0;
  }
  return false;
}
// Classify only paths visible in the command, with no dynamic path components or parent traversal.
function memberWatchPath(path: string) {
  const parts = path.replace(/^(?:\$HOME|\$\{HOME\})(?=\/)/, '~').split('/').filter(Boolean);
  if (!parts.length || parts.some(p => p === '..' || /[$\\{}'"`\[\]]/.test(p))) return false;
  const file = parts.at(-1)!;
  return /^(?:notes[^/]*\.md|[^/]*\.log)$/i.test(file) ||
    parts.slice(0, -1).includes('artifacts') || file === 'artifacts' || RUN_FOLDER.test(parts.join('/'));
}

const fileFlags: Record<string, RegExp> = {
  cat: /^-[AbEnsTvteu]+$/,
  wc: /^-[clmwL]+$|^--(?:bytes|chars|lines|words|max-line-length)$/,
  ls: /^-[1aAdfgGhHilnoOpqrstuxSU]+$|^--(?:all|almost-all|directory|long|human-readable|color(?:=\w+)?)$/,
  head: /^-\d+$|^-[nc][+-]?\d+$|^--(?:lines|bytes)=[+-]?\d+$/,
  tail: /^-\d+$|^-[nc][+-]?\d+$|^-f$|^--(?:lines|bytes)=[+-]?\d+$/,
};
function watchesFiles(name: string, args: string[], piped: boolean) {
  let i = 0, explicitPattern = false, recursive = false, endOptions = false;
  if (name === 'sed') {
    if (args[0] !== '-n' || !/^\d+(?:,\d+)?p$/.test(args[1] ?? '')) return false;
    i = 2;
  }
  for (; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') { endOptions = true; i++; break; }
    if (!arg.startsWith('-') || arg === '-') break;
    if (name === 'grep') {
      if (arg === '-e' || arg === '--regexp') {
        if (args[++i] === undefined) return false;
        explicitPattern = true;
      } else if (/^-e.|^--regexp=/.test(arg)) explicitPattern = true;
      else if (/^-[EFGPivxwonqcsabHhlLr]+$|^--recursive$/.test(arg)) recursive ||= arg.includes('r');
      else if (arg === '-A' || arg === '-B' || arg === '-C' || arg === '-m') {
        if (!/^\d+$/.test(args[++i] ?? '')) return false;
      } else if (!grepFlag.test(arg) && !/^-[ABCm]\d+$/.test(arg)) return false;
    } else if ((name === 'head' || name === 'tail') && /^-[nc]$/.test(arg)) {
      if (!/^[+-]?\d+$/.test(args[++i] ?? '')) return false;
    } else if (!fileFlags[name]?.test(arg)) return false;
  }
  if (name === 'grep' && !explicitPattern && args[i++] === undefined) return false;
  const files = args.slice(i);
  // No implicit cwd scans (ls, grep -r). A bare '-' reads stdin for the other file commands.
  if (!files.length) return piped && name !== 'ls' && !recursive;
  return files.every(path => (path === '-' && piped && name !== 'ls') ||
    ((endOptions || !path.startsWith('-')) && memberWatchPath(path)));
}
function watching(name: string, args: string[], piped: boolean) {
  if (name === 'date') return args.every(a => a === '-u' || a === '--utc' || a.startsWith('+'));
  if (name === 'sleep') return args.length > 0 && args.every(a => /^\+?(?:\d+(?:\.\d*)?|\.\d+)[smhd]?$/.test(a));
  // Reject options that read from a namelist/core or a pidfile rather than checking live processes.
  if (name === 'ps') return !args.some(a => /^(?:-[A-Za-z]*[MN]|--(?:system|core)(?:=|$))/.test(a));
  if (name === 'pgrep') return !args.some(a => /^(?:-[A-Za-z]*F|--pidfile(?:=|$))/.test(a));
  if (name === 'cut') return piped && trimsOutput(name, args);
  return (Object.hasOwn(fileFlags, name) || name === 'sed' || name === 'grep') && watchesFiles(name, args, piped);
}

function buildOrTest(name: string, args: string[]) {
  if ((name === 'node' && args.includes('--test')) ||
      (/^(?:npm|pnpm|yarn|bun)$/.test(name) && /^(?:run|run-script)?\s*test(?:\s|$)/.test(args.join(' '))) ||
      (/^(?:cargo|dart|flutter|fvm|go|xcodebuild|gradle|gradlew|dotnet|mvn)$/.test(name) && args.some(a => /^(?:test|connected\w*Test|:\S+:test)$/.test(a))) ||
      /^(?:pytest|jest|vitest|ctest)$/.test(name) || /^python(?:[\d.]+)?$/.test(name) && args[0] === '-m' && /^(?:pytest|unittest)$/.test(args[1])) return 'test';
  if (/^(?:make|ninja|tsc|gcc|g\+\+|clang\+?\+?)$/.test(name) ||
      /^(?:npm|pnpm|yarn|bun|npx|cargo|dart|flutter|fvm|go|xcodebuild|gradle|gradlew|dotnet|mvn|cmake)$/.test(name) &&
      args.some(a => /^(?:--build|build|assemble\w*|archive|compile|check|tsc|package)$/.test(a))) return 'build';
}

// A lone, explicit local test file is a quick-check candidate, never a suite or a glob.
function focusedTest(name: string, args: string[]) {
  return name === 'node' && args.length === 2 && args[0] === '--test' && /^[\w./-]+\.(?:test|spec)\.[cm]?[jt]s$/.test(args[1]) && !args[1].startsWith('-');
}

// Keep compound calls separate instead of charging their full weight to just one activity.
export function leadBashBreakdown(input: string, durationMs?: number): { kind?: LeadBash; parts: LeadBashPart[] } {
  const unknown = { parts: ['work'] as LeadBashPart[] };
  const shape = commandShape(input);
  if (!shape || /^\s*\||\|\s*$/.test(shape.text)) return unknown;
  const statements = shellStatements(shape.text);
  const bindings = new Map<string, NonNullable<ReturnType<typeof hamVariable>> & { used: boolean }>();
  const buckets = new Set<LeadBash | 'work'>();
  const parts = new Set<LeadBashPart>();
  let piped = false, focused = 0;
  for (const [i, { text, after }] of statements.entries()) {
    const tokens = shellWords(text);
    const words = tokens.map(w => w.value);
    if (!piped && (after === ';' || after === '&&' || after === '\n')) {
      if (i === 0 && directoryChange(words)) continue;
      const binding = hamVariable(text);
      if (binding) {
        if (bindings.has(binding.name)) return unknown;
        bindings.set(binding.name, { ...binding, used: false });
        continue;
      }
    }
    const at = commandStart(tokens);
    const command = words.slice(at);
    const scriptIndex = command.findIndex((arg, i) => i > 0 && !pythonOptions.has(arg));
    for (const j of [0, scriptIndex]) {
      if (j !== 0 && (j < 0 || !/^python3(?:\.\d+)?$/.test(command[0]?.split('/').pop() ?? ''))) break;
      const raw = tokens[at + j]?.raw ?? '';
      const ref = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})$/.exec(command[j] ?? '');
      const binding = ref && !raw.startsWith("'") ? bindings.get(ref[1] ?? ref[2]) : undefined;
      if (!binding || (binding.python && (j !== 0 || raw.startsWith('"'))) ||
          (binding.path.includes(' ') && !raw.startsWith('"'))) continue;
      binding.used = true;
      command.splice(j, 1, ...(binding.python ? [binding.python, binding.path] : [binding.path]));
    }
    const [program, ...args] = command;
    const name = program?.split('/').pop() ?? '';
    if (!(piped && trimsOutput(name, args))) {
      const simple = !piped ? simpleActivity(command) : undefined;
      const work = buildOrTest(name, args);
      const short = work === 'test' && focusedTest(name, args) && (durationMs ?? 0) <= 30_000;
      if (short) focused++;
      const part = short ? 'short-test' : simple === 'git-check' ? 'acceptance'
        : simple === 'mixed' ? 'work' : simple ?? work ?? (at === 0 && watching(name, args, piped) ? 'watch' : 'work');
      parts.add(part);
      buckets.add(part === 'short-test' ? 'acceptance' : part === 'merge' ? 'git' : part);
    }
    piped = after === '|';
  }
  if (!buckets.size || piped || [...bindings.values()].some(binding => !binding.used) ||
      shape.heredoc && !buckets.has('ham') && !buckets.has('git')) return unknown;
  if (focused > 1 || focused && buckets.has('skill')) {
    // A skill read and a test are distinct activities, even when targeting one test file.
    parts.delete('short-test');
    parts.add('test');
    if (buckets.size === 1) return { kind: 'test', parts: [...parts] };
    buckets.add('test');
  }
  if (buckets.size === 1) {
    const [only] = buckets;
    return { kind: only === 'work' ? undefined : only, parts: [...parts] };
  }
  if ([...buckets].every(b => b === 'ham' || b === 'git' || b === 'reports' || b === 'team')) return { kind: 'mixed', parts: [...parts] };
  return { kind: buckets.has('work') || buckets.has('build') || buckets.has('test') || focused ? 'mixed-work' : 'mixed-activity', parts: [...parts] };
}

export const classifyLeadBash = (input: string, durationMs?: number) => leadBashBreakdown(input, durationMs).kind;

// Built-in tools that read, search, run or edit. Team, subagent,
// mailbox and lesson tools are coordination; reading a SKILL.md is how a skill is used.
const workTools = new Set(['bash', 'read', 'edit', 'write', 'grep', 'find', 'ls']);
export type WorkBash = 'acceptance' | 'build' | 'test' | 'mixed-work' | 'mixed-activity';
export const workBash = (kind: LeadBash | undefined): kind is WorkBash => kind === 'acceptance' || kind === 'build' || kind === 'test' || kind === 'mixed-work' || kind === 'mixed-activity';
export const leadActivity = (tool: 'read' | 'bash', args: unknown, durationMs?: number): LeadBash | undefined => {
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
export const leadTrackDuration = (tool: string, args: unknown) => tool === 'bash' &&
  leadBashBreakdown(String((args as { command?: unknown } | undefined)?.command ?? '')).parts.includes('short-test');
export const leadTool = (tool: string): tool is 'read' | 'bash' => tool === 'read' || tool === 'bash';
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
export const directList = (r: WorkCounts) => directCalls(r).sort((a, b) => b[1] - a[1]).map(([t, c]) => `${t} ${c}`).join(', ');
export const coordinationList = (r: WorkCounts) => {
  const labels: [Coordination, string][] = [['reports', 'member report reads'], ['ham', 'HAM'], ['git', 'Git'], ['team', 'team records'], ['mixed', 'mixed']];
  const parts = labels.flatMap(([kind, label]) => {
    const counts = r.coordination?.[kind];
    const total = (counts?.read ?? 0) + (counts?.bash ?? 0);
    return total ? [`${label} ${total}`] : [];
  });
  if (r.coordinationBash) parts.push(`legacy HAM/Git ${r.coordinationBash}`);
  return parts.join(', ');
};

export const leadWorkKinds = ['research', 'edit', 'shell', 'build', 'test', 'mixed-work'] as const;
export type LeadWorkSample = { kind: typeof leadWorkKinds[number]; tool: string; turn: number; line?: number; callId?: string };
export const researchTool = (tool: string) => ['read', 'grep', 'find', 'ls'].includes(tool);
export const leadWorkSampleLimit = 12;
export const leadWorkSummary = (r: WorkCounts) => {
  const bash = r.leadBash;
  const calls = directCalls(r);
  const sum = (match: (tool: string) => boolean) => calls.reduce((n, [tool, c]) => n + (match(tool) ? c : 0), 0);
  const build = bash?.build ?? 0, test = bash?.test ?? 0;
  const git = r.coordination?.git;
  return { research: sum(researchTool), edits: sum(t => t === 'edit' || t === 'write'),
    shell: Math.max(0, sum(t => t === 'bash') - build - test), build, test,
    acceptance: bash?.acceptance ?? 0, git: (git?.bash ?? 0) + (git?.read ?? 0), watch: r.watchBash ?? 0,
    mixedWork: bash?.['mixed-work'] ?? 0, mixedActivity: bash?.['mixed-activity'] ?? 0,
    mixedCoordination: (r.coordination?.mixed?.bash ?? 0) + (r.coordination?.mixed?.read ?? 0), legacyCoordination: r.coordinationBash ?? 0 };
};
