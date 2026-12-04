import { commandStart, shellStatements, shellWords } from './shell.ts';

const gitCoordination = new Set(['commit', 'add', 'merge', 'rebase', 'cherry-pick', 'push', 'tag', 'stash', 'worktree']);
const gitValueOptions = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix']);
const pythonOptions = new Set(['-B', '-E', '-I', '-s', '-S', '-u']);
export type Coordination = 'reports' | 'ham' | 'git' | 'mixed';
export const memberReportPath = (path: string) =>
  /(?:^|\/)(?:subagent-artifacts|\.pi\/subagents\/artifacts|pi-subagents-[^/]+\/artifacts)\//.test(path) &&
  /(?:^|[_/])output\.md$/.test(path);
function simpleCoordination(words: string[]): Coordination | undefined {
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
    if (args.length && args.every(p => !p.startsWith('-') && memberReportPath(p))) return 'reports';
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
  if (gitCoordination.has(verb) || (verb === 'apply' && options.includes('--cached') && !options.includes('--check'))) return 'git';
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
    /(?:^|\/)(?:artifacts|(?:async-)?subagent-runs|subagent-artifacts|(?:pi-subagents(?:-[\w.-]+)?|\.pi\/subagents)\/(?:runs|artifacts))(?:\/|$)/.test(parts.join('/'));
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

// A single bash call is exempt only if it consists entirely of coordination (and optional output
// trimming), or entirely of inspection. A mixed work/coordination call remains direct work.
export function classifyLeadBash(input: string): Coordination | 'watch' | undefined {
  const shape = commandShape(input);
  if (!shape || /^\s*\||\|\s*$/.test(shape.text)) return;
  const statements = shellStatements(shape.text);
  const bindings = new Map<string, NonNullable<ReturnType<typeof hamVariable>> & { used: boolean }>();
  const buckets = new Set<Coordination>();
  let watch = true, coordination = true, piped = false, actual = 0;
  for (const [i, { text, after }] of statements.entries()) {
    const tokens = shellWords(text);
    const words = tokens.map(w => w.value);
    if (!piped && (after === ';' || after === '&&' || after === '\n')) {
      if (i === 0 && directoryChange(words)) continue;
      const binding = hamVariable(text);
      if (binding) {
        if (bindings.has(binding.name)) return;
        bindings.set(binding.name, { ...binding, used: false });
        watch = false;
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
    const kind = !piped ? simpleCoordination(command) : undefined;
    if (kind) buckets.add(kind);
    else if (!(piped && trimsOutput(name, args))) coordination = false;
    if (at !== 0 || !watching(name, args, piped)) watch = false;
    actual++;
    piped = after === '|';
  }
  if (!actual || piped || [...bindings.values()].some(binding => !binding.used)) return;
  if (coordination && buckets.size && (!shape.heredoc || buckets.has('ham') || buckets.has('git'))) {
    return buckets.size > 1 ? 'mixed' : [...buckets][0];
  }
  if (watch && !shape.heredoc) return 'watch';
}
