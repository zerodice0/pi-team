import { resolve } from 'node:path';
import { detectTestRunner, type TestRunner } from './progress.ts';
import { commandStart, shellStatements, shellWords } from './shell.ts';
type Word = ReturnType<typeof shellWords>[number];
const basename = (word?: string) => word?.split('/').at(-1);
const assignment = /^[A-Za-z_]\w*\+?=/;
const dartRunner = (name?: string): name is 'flutter' | 'dart' => name === 'flutter' || name === 'dart';

function testRunner(words: Word[]): TestRunner | undefined {
  let i = commandStart(words);
  const word = () => words[i]?.value;
  const name = () => basename(word());
  const next = () => words[i + 1]?.value;
  if (name() === 'uv' && next() === 'run') {
    i += 2;
    while (word()?.startsWith('-')) {
      if (word() === '--') { i++; break; }
      if (['--with', '--with-editable', '--with-requirements', '--python', '-p', '--project', '--directory'].includes(word())) i += 2;
      else if (/^--(?:with(?:-editable|-requirements)?|python|project|directory)=/.test(word()) ||
        ['--no-project', '--no-sync', '--isolated', '--quiet', '-q'].includes(word())) i++;
      else return;
    }
  } else if (name() === 'npx' || (['npm', 'pnpm', 'yarn', 'bun'].includes(name() ?? '') && ['exec', 'dlx', 'x'].includes(next()))) {
    i += name() === 'npx' ? 1 : 2;
    while (['--yes', '-y', '--no', '--no-install', '--quiet', '-q'].includes(word())) i++;
    if (word() === '--') i++;
  }
  if (name() === 'fvm') {
    i++;
    if (!dartRunner(name())) return;
  }
  const args = words.slice(i + 1).map(w => w.value);
  const runner = detectTestRunner(name(), args);
  return runner && !nonTestQuery(runner, args) ? runner : undefined;
}

function nonTestQuery(runner: TestRunner, args: string[]) {
  const delimiter = args.indexOf('--');
  const flags = args.slice(0, delimiter < 0 ? undefined : delimiter);
  // Cargo forwards flags after `--` to the libtest binary instead of parsing them itself.
  const queried = runner === 'cargo test' ? args : flags;
  if (queried.some(a => /^--(?:help|version|list|list-tests|listTests|dry-run)(?:=|$)/.test(a) || ['-h', '-?', '-hv', '-vh'].includes(a))) return true;
  if (runner === 'cargo test') return flags.includes('--no-run') || flags.includes('-V');
  if (runner === 'pytest') return flags.some(a => /^--(?:collect-only|collectonly|co|fixtures|fixtures-per-test|funcargs|markers|setup-plan|setup-only)(?:=|$)/.test(a));
  if (runner === 'Gradle test') return flags.some(a => ['-v', '-m', '--dry-run', '--task-graph'].includes(a)) ||
    (flags.includes('--task') && flags.some(a => /^(?:[\w.:-]*:)?help$/.test(a)));
  if (runner === 'xcodebuild test') return flags.some(a => ['-help', '-version', '-list', '-dry-run', '-enumerate-tests', '-showTestPlans', '-showdestinations', '-showBuildSettings'].includes(a));
  if (runner === 'jest' || runner === 'vitest') return flags.includes('-v') || (runner === 'vitest' && flags[0] === 'list');
  return false;
}

// Classification uses the same shell words, wrappers and statement boundaries as step previews.
// Never infer which test framework a package script runs from a name like `npm test`.
export function findTestCommand(script: string, cwd: string) {
  if (/<<-?[^<]/.test(script)) return;
  const statements = shellStatements(script.replace(/\\\r?\n/g, ''));
  const tests: { runner: TestRunner; cwd: string }[] = [];
  let directory = cwd;
  for (const { text, after } of statements) {
    const command = text.replace(/^(?:(?:do|then|else|if|while|until|\{)\s+)+/, '');
    const words = literalCommands(command)?.[0] ?? shellWords(command);
    const runner = testRunner(words);
    if (runner) tests.push({ runner, cwd: directory });
    if ((after === '&&' || after === ';' || after === '\n') && words[0]?.value === 'cd' && words.length === 2 &&
        !/[$`\\*?~\[\]]/.test(words[1].raw) && !words[1].value.startsWith('-')) {
      directory = resolve(directory, words[1].value);
    }
  }
  // A Dart reporter can only belong to the Dart invocation. Otherwise follow the step preview's
  // convention of preferring the last recognized test command in a compound script.
  const dart = tests.find(t => t.runner === 'flutter test' || t.runner === 'dart test');
  return dart && reporterInsertion(script) !== undefined ? dart : tests.at(-1);
}

// A restricted lexer for rewriting, not a shell parser. Unsupported syntax leaves the input as-is.
// Only rewrite straightforward simple commands, split by familiar shell operators. Unlike the
// display lexer, this preserves original offsets and keeps redirections out of the argv words.
function literalCommands(script: string, rewriting = false): Word[][] | undefined {
  const commands: Word[][] = [];
  let words: Word[] = [];
  let redirection = false;
  let i = 0;
  while (i < script.length) {
    const ch = script[i];
    if (ch === ' ' || ch === '\t') { i++; continue; }
    if (ch === '#') { while (i < script.length && script[i] !== '\n') i++; continue; }
    if (/[;|&\n]/.test(ch) && !/^&>/.test(script.slice(i))) {
      if (redirection || /^;;|^;&|^\|&/.test(script.slice(i)) || (rewriting && ch === '&' && script[i + 1] !== '&')) return;
      if (words.length) commands.push(words);
      words = [];
      i += (ch === '&' || ch === '|') && script[i + 1] === ch ? 2 : 1;
      continue;
    }
    const redirect = /^(?:\d*(?:<>|>>|>\||>&|<&|>|<(?!<))|&>>?)/.exec(script.slice(i));
    if (redirect) {
      if (redirection || /^\d*<</.test(script.slice(i))) return;
      redirection = true;
      i += redirect[0].length;
      continue;
    }
    const start = i;
    let value = '';
    while (i < script.length && !/[\s;|&<>]/.test(script[i])) {
      const c = script[i++];
      if (c === '"' || c === "'") {
        while (i < script.length && script[i] !== c) {
          if (c === '"' && /[$`\\]/.test(script[i])) return;
          value += script[i++];
        }
        if (script[i++] !== c) return;
      } else {
        if (/[$`\\(){}*?\[\]~!]/.test(c)) return;
        value += c;
      }
    }
    if (i === start) return;
    if (!redirection) words.push({ raw: script.slice(start, i), value, index: start });
    redirection = false;
  }
  if (redirection) return;
  if (words.length) commands.push(words);
  return commands;
}

// Return an insertion point just after the literal `test` argument. Reject script interpreters,
// shell constructs and dynamically constructed argv rather than trying to evaluate them.
function reporterCandidate(script: string) {
  const commands = literalCommands(script, true);
  if (!commands) return;
  const candidates: { offset: number; executable: string; prefix: Word[]; start: number; fvm: boolean; tool: 'flutter' | 'dart' }[] = [];
  for (const words of commands) {
    const rawAt = words.findIndex(w => !assignment.test(w.value));
    const rawProgram = basename(words[rawAt]?.value);
    const at = commandStart(words);
    const program = basename(words[at]?.value);
    // `env -S` constructs argv from a string; other shells and eval/source can run arbitrary scripts.
    if (/^(?:bash|sh|zsh|fish|dash|ksh|csh|tcsh|eval|source|\.|exec|alias|function|if|else|then|while|until|for|case|do|trap)$/.test(program ?? '') ||
        (rawProgram === 'env' && (program === 'env' || words.some(w => /^-[^-]*S|^--split-string/.test(w.value))))) return;
    const runnerAt = program === 'fvm' ? at + 1 : at;
    const test = words[runnerAt + 1];
    const tool = basename(words[runnerAt]?.value);
    if (!dartRunner(tool) || test?.value !== 'test') {
      const nested = testRunner(words);
      // We can classify more wrappers than we can confidently rewrite.
      if (nested === 'flutter test' || nested === 'dart test') return;
      continue;
    }
    const args = words.slice(runnerAt + 2).map(w => w.value);
    if (nonTestQuery(`${tool} test`, args) || args.some((arg, i) => /^--(?:file-reporter|machine|help)(?:=|$)/.test(arg) || /^-[^-]*h[^-]*$/.test(arg) ||
        /^(?:--reporter=|-r=?)json$/.test(arg) || (['--reporter', '-r'].includes(arg) && args[i + 1] === 'json'))) return;
    candidates.push({ offset: test.index + test.raw.length, executable: words[at].value, prefix: words.slice(0, at), start: words[0].index,
      fvm: program === 'fvm', tool });
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

export const reporterInsertion = (script: string) => reporterCandidate(script)?.offset;

export function reporterInvocation(script: string, cwd: string, env: NodeJS.ProcessEnv) {
  const candidate = reporterCandidate(script);
  if (!candidate) return;
  // Only a leading chain of successful `cd ... &&` statements establishes the working folder.
  // A pipeline may run cd in a subshell, and an intervening `||` can bypass a failed cd.
  let leading = true, changedDirectory = false;
  for (const { text, after } of shellStatements(script.slice(0, candidate.start))) {
    const words = literalCommands(text)?.[0];
    if (!words?.length) continue;
    const p = words[0].value;
    if (p === 'cd') {
      if (!leading || after !== '&&' || words.length !== 2 || words[1].value.startsWith('-')) return;
      if (env.CDPATH && !/^(?:\/|\.\.?\/)/.test(words[1].value)) return;
      cwd = resolve(cwd, words[1].value);
      changedDirectory = true;
    } else {
      leading = false;
      if ((changedDirectory && after === '||') || assignment.test(p) ||
          /^(?:export|declare|typeset|readonly|local|unset|hash|enable|pushd|popd|read|set|shopt|printf|builtin|command)$/.test(p)) return;
    }
  }
  env = { ...env };
  const prefix = candidate.prefix.map(w => w.value);
  for (let i = 0; i < prefix.length; i++) {
    const part = prefix[i];
    if (['-i', '--ignore-environment', '-C', '--chdir'].includes(part) || part.startsWith('--chdir=')) return;
    if (part === '-u' || part === '--unset') { delete env[prefix[++i]]; continue; }
    if (part.startsWith('--unset=')) { delete env[part.slice(8)]; continue; }
    const setting = /^([A-Za-z_]\w*)(\+?)=(.*)$/s.exec(part);
    if (setting) env[setting[1]] = (setting[2] ? env[setting[1]] ?? '' : '') + setting[3];
  }
  return { ...candidate, cwd, env };
}

const quoteShellWord = (s: string) => /^[A-Za-z0-9_./:-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;
export function rewriteReporterCommand(script: string, file: string): string | undefined {
  const offset = reporterInsertion(script);
  if (offset === undefined) return;
  return `${script.slice(0, offset)} --file-reporter ${quoteShellWord(`json:${file}`)}${script.slice(offset)}`;
}

// Normalize insignificant whitespace but keep quoted filter values and shell newline separators.
// The runtime normally keys on the pre-injection input; a caller with only the rewritten command
// can remove the exact option it injected without stripping a user's independently chosen reporter.
export function normalizeTestCommand(script: string, injectedFile?: string) {
  if (injectedFile) script = script.replace(` --file-reporter ${quoteShellWord(`json:${injectedFile}`)}`, '');
  return shellStatements(script).map(({ text, after }) => `${shellWords(text).map(w => w.raw).join(' ')}${after ? ` ${after}` : ''}`).join(' ').trim();
}
