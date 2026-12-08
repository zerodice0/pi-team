import { isAbsolute, relative, sep } from 'node:path';
import { commandStart, shellStatements, shellWords } from './shell.ts';
import { LAUNCH_TOOL } from './runtime/index.ts';

const secretWords = 'token|secret|password|passwd|pwd|key|auth|credential|cookie';
const secretName = new RegExp(secretWords, 'i');
const namedSecret = String.raw`([\w.-]*(?:${secretWords})[\w.-]*)`;
// A shell value can join quoted and unquoted pieces into a single argument.
const shellPart = String.raw`(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\$\([^)]*\)|\\[\s\S]|[^\s'"\\;&|<>()\x60])`;
// Only a single backtick outside an open span can begin shell substitution. A closing Markdown
// delimiter must not consume prose up to the next span, but shell values can concatenate pieces.
const backtick = String.raw`(?=\x60)(?<!\x60)(?<=^(?:[^\x60]*\x60[^\x60]*\x60)*[^\x60]*)\x60(?!\x60)(?:\\[\s\S]|[^\\\x60])+\x60`;
const shellValue = `(?:${shellPart}|${backtick})+`;
const opaque = /[A-Za-z0-9+/_-]{32,}={0,2}/g;

function maskNamed(text: string): string {
  return text
    // Do URL components before matching shell words, so a credential cannot consume the rest of a URL.
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/[^\s/:@'"<>]+:)[^\s/@'"<>]+@/gi, '$1***@')
    .replace(/([?&])([\w.%+-]+)=([^\s&#'"`;|<>]*)/g, (match, delimiter: string, name: string) => {
      let decoded = name;
      try { decoded = decodeURIComponent(name); } catch { /* Keep the original name for malformed escapes. */ }
      return secretName.test(decoded) ? `${delimiter}${name}=***` : match;
    })
    .replace(/("authorization:[ \t]*)(?:\\[^\r\n]|[^"\\\r\n])*("|$)|('authorization:[ \t]*)[^'\r\n]*('|$)|\b(authorization:[ \t]*)(?:"(?:\\[^\r\n]|[^"\\\r\n])*"|'[^'\r\n]*'|[^\r\n'";&|<>])*/gi,
      (_match, double: string, dClose: string, single: string, sClose: string, plain: string) =>
        double ? `${double}***${dClose}` : single ? `${single}***${sClose}` : `${plain}***`)
    .replace(new RegExp(String.raw`\b(bearer[ \t]+)${shellValue}`, 'gi'), '$1***')
    .replace(/(--dart-define(?:=|[ \t]+)"[\w.-]+=)(?:\\[\s\S]|[^"\\])*("|$)|(--dart-define(?:=|[ \t]+)'[\w.-]+=)[^']*('|$)/gi,
      (_match, double: string, dClose: string, single: string, sClose: string) => double ? `${double}***${dClose}` : `${single}***${sClose}`)
    .replace(new RegExp(String.raw`(--dart-define(?:=|[ \t]+)[\w.-]+=)(${shellValue})?`, 'gi'), '$1***')
    .replace(new RegExp(String.raw`("(?:--)?(?=[\w.-]+=)${namedSecret}=)(?:\\[\s\S]|[^"\\])*("|$)|('(?:--)?(?=[\w.-]+=)${namedSecret}=)[^']*('|$)`, 'gi'),
      (_match, double: string, _doubleName: string, dClose: string, single: string, _singleName: string, sClose: string) =>
        double ? `${double}***${dClose}` : `${single}***${sClose}`)
    .replace(new RegExp(String.raw`(^|[\s;&|('"\x60])(--)(?=[\w.-]+[= \t])${namedSecret}(=|[ \t]+)(${shellValue})?`, 'gi'),
      (match, boundary: string, prefix: string, name: string, delimiter: string, value?: string) =>
        value || delimiter === '=' ? `${boundary}${prefix}${name}${delimiter}***` : match)
    .replace(new RegExp(String.raw`(^|[\s;&|('"{,\x60])(?=[\w.-]+=)${namedSecret}=(${shellValue})?`, 'gi'), '$1$2=***');
}

function maskOpaque(text: string) {
  return text.replace(opaque, (run: string, at: number) => {
    // Inspect the whole shell-like word: the opaque run can start after `$`, `.` or `}`.
    const before = /[\w./~${}+:-]*$/.exec(text.slice(0, at))?.[0] ?? '';
    const after = /^[\w./~${}+:-]*/.exec(text.slice(at + run.length))?.[0] ?? '';
    const word = before + run + after;
    const path = /^(?:\/|~\/|\.\.?\/|\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})\/)/.test(word) ||
      /(?:^|\/)[\w-]+(?:\.[\w-]+)*\.[A-Za-z][A-Za-z0-9_-]*(?:\/|$)/.test(word);
    return path && !/[+=]/.test(run) ? run : '***';
  });
}

/** Redact before deriving any bounded preview of untrusted text. */
export function maskSecrets(text: string): string {
  return maskOpaque(maskNamed(text));
}

const flat = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim();
function limit(text: string, max: number): string {
  const chars = [...flat(text)];
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : chars.join('');
}

export const childTaskText = (brief: string) => brief.trim().replace(/^Task:[ \t]*/iu, '').trimStart();

const revivalNotice = 'You are reviving a previous subagent conversation.';
// Old rows and stats stored flattened versions of the notice instead of a task.
export const isRevivalNotice = (text?: string) => {
  const body = childTaskText(text ?? '');
  return body === revivalNotice || (body.startsWith(revivalNotice) && /^\s+Original run: /u.test(body.slice(revivalNotice.length)));
};

export function revivalFollowUp(prompt: string) {
  // Match the transport header only. Even a later "Follow-up:" line belongs to the lead's text.
  const header = /^You are reviving a previous subagent conversation\.\r?\n\r?\nOriginal run: [^\r\n]+\r?\nOriginal agent: [^\r\n]+\r?\n(?:Original session file: [^\r\n]+\r?\n)?\r?\nUse the stored session context as background\. Answer the orchestrator's follow-up below\. Do not assume the original child session is still running\.\r?\n\r?\nFollow-up:\r?\n/u;
  const body = prompt.replace(/^\s*(?:Task:[ \t]*)?/u, '');
  const match = header.exec(body);
  return match ? body.slice(match[0].length) : undefined;
}

export const displayedTask = (task: string | undefined, role: string) => isRevivalNotice(task) ? role : task;

export function sessionTaskLabel(sessionName: string | undefined, brief: string): string | undefined {
  const label = /^pi-team\.[^\s:]+:\s*(.+)$/su.exec(sessionName ?? '')?.[1]?.trim();
  const excerpt = label?.replace(/(?:\.{3}|…)$/u, '');
  // pi-subagents also uses the flattened brief as the session-name suffix when no label was given.
  if (label && excerpt && !revivalNotice.startsWith(excerpt) && !isRevivalNotice(label) && !flat(childTaskText(brief)).startsWith(excerpt)) {
    // The upstream session name may already be clipped. Drop its unfinished final word first.
    const safeLabel = excerpt === label ? label : excerpt.replace(/\S+$/u, '').trimEnd();
    if (safeLabel) return limit(maskSecrets(safeLabel), 80) || undefined;
  }
  return undefined;
}

export function taskLabel(explicitLabel: string | undefined, brief: string): string | undefined {
  if (explicitLabel?.trim() && !isRevivalNotice(explicitLabel)) return limit(maskSecrets(explicitLabel), 80);
  if (isRevivalNotice(brief)) return undefined;
  for (const line of childTaskText(brief).split(/\r?\n|\r/)) {
    const text = line.trim();
    if (!text || /^(?:#{1,6}(?:\s|$)|[-=_*]{3,}$|```|~~~)/u.test(text)) continue;
    return limit(maskSecrets(text.replace(/^(?:[-*+>]|\d+[.)])\s+/u, '')), 80) || undefined;
  }
  return undefined;
}

export function resumedTaskLabel(role: string, previousTask?: string, oldSessionName?: string, oldBrief = '', currentSessionName?: string, followUp?: string) {
  if (previousTask?.trim() && !isRevivalNotice(previousTask)) return previousTask;
  return sessionTaskLabel(oldSessionName, oldBrief) ??
    taskLabel(undefined, oldBrief) ??
    (followUp !== undefined ? sessionTaskLabel(currentSessionName, followUp) : undefined) ?? role;
}

export function pathPreview(path: string, worktree?: string): string {
  const local = worktree && isAbsolute(path) ? relative(worktree, path) : undefined;
  const display = local !== undefined && local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local) ? local || '.' : path;
  // Slashes in a known file argument are filesystem separators, not part of a token.
  return maskNamed(display).split('/').map(part => part.replace(opaque, '***')).join('/');
}

function commandPreview(masked: string, home?: string): string {
  // Abbreviate recognizable standalone folders and files, not slash-bearing tokens or URLs.
  return masked.split(/(^|[\s;&|])((?:['"])(?:~?\/|\.{1,2}\/)[^'"\r\n]*['"]|(?:~?\/|\.{1,2}\/)[^\s'";&|<>()\x60]*)(?=$|[\s;&|])/g)
    .map((part, index) => {
      if (index % 3 !== 2) return maskOpaque(part);
      const quote = /^['"]/.test(part) ? part[0] : '';
      const path = quote ? part.slice(1, -1) : part;
      // Limit the path exception to recognizable local paths; otherwise mask as ordinary text.
      const atHome = home && (path === home || path.startsWith(`${home}/`));
      if (!atHome && !/^(?:~\/|\.{1,2}\/|\/(?:tmp|var|home|Users|opt|usr|etc|mnt|private)\/)/u.test(path)) return maskOpaque(part);
      let shown = maskOpaque(atHome ? `~${path.slice(home!.length)}` : path);
      if ([...shown].length > 25) {
        const anchor = /^(?:~|\.{1,2}|\/[^/]+)\//u.exec(shown)?.[0] ?? '/';
        shown = `${anchor}…/${shown.split('/').filter(Boolean).at(-1) ?? ''}`;
        shown = limit(shown, 25);
      }
      return `${quote}${shown}${quote}`;
    }).join('');
}

function heavyCommand(text: string, waiting: boolean) {
  const command = text.replace(/^(?:(?:do|then|else|if|while|until|\{)\s+)+/, '');
  const words = shellWords(command);
  const at = commandStart(words);
  const [raw, next, arg] = words.slice(at, at + 3).map(w => w.value);
  const name = raw?.split('/').pop();
  if (!name) return;
  const heavy = ['xcodebuild', 'gradle', 'gradlew', 'pytest', 'make'].includes(name) ||
    (name === 'flutter' && ['test', 'build', 'run'].includes(next)) ||
    (name === 'cargo' && ['test', 'build'].includes(next)) ||
    ((name === 'dart' || name === 'go') && next === 'test') ||
    (['npm', 'pnpm', 'yarn'].includes(name) && /^(?:test|build)(?::|$)/.test((next === 'run' ? arg : next) ?? '')) ||
    (name === 'docker' && next === 'build') || (waiting && name === 'sleep');
  return heavy ? command.slice(words[at].index) : undefined;
}

const COMMAND_LIMIT = 60;
function summarizeCommand(command: string, home?: string) {
  const safe = maskNamed(command);
  const preview = (text: string) => commandPreview(text, home);
  // Do not interpret a here-document's body as shell commands.
  if (/<<-?[^<]/.test(safe)) return limit(preview(safe), COMMAND_LIMIT);
  const statements = shellStatements(safe.replace(/\\\r?\n/g, ''));
  const first = statements[0];
  const cd = first?.after === '&&' && /^cd\s/.test(first.text) && shellWords(first.text).length === 2 ? `${flat(preview(first.text))} && ` : '';
  const body = cd ? statements.slice(1) : statements;
  const waiting = body.some(({ text }) => /^(?:while|until|for)\s/.test(text));
  const heavy = body.map(({ text }) => heavyCommand(text, false)).findLast(Boolean) ??
    (waiting ? body.map(({ text }) => heavyCommand(text, true)).findLast(Boolean) : undefined);
  if (heavy) {
    const shown = flat(preview(heavy));
    const folder = [...cd].length <= 32 ? cd : `${limit(cd.slice(0, -4), 28)} && `;
    const other = body.length > 1 ? ` · +${body.length - 1} stmts` : '';
    const main = folder + shown;
    return limit([...main + other].length <= COMMAND_LIMIT ? main + other : main, COMMAND_LIMIT);
  }
  if (statements.length <= 1) return limit(preview(first?.text ?? safe), COMMAND_LIMIT);
  const last = body.filter(({ text }) => !/^(?:done|fi|esac|\})$/.test(text)).at(-1)?.text ?? body.at(-1)?.text;
  if (!last) return limit(preview(safe), COMMAND_LIMIT);
  if (body.length === 1) return limit(cd + preview(last), COMMAND_LIMIT);
  const count = ` · ${statements.length} stmts`;
  return `${limit(cd + preview(last), COMMAND_LIMIT - count.length)}${count}`;
}

const preferred = ['query', 'pattern', 'path', 'filePath', 'url', 'name', 'action', 'id', 'title', 'label', 'text', 'command'];

export function summarizeStep(tool: string, inputs?: unknown, worktree?: string, home?: string): string {
  const args = inputs && typeof inputs === 'object' ? inputs as Record<string, unknown> : {};
  const str = (key: string) => typeof args[key] === 'string' ? args[key] as string : undefined;
  const path = (...keys: string[]) => {
    const target = keys.map(str).find(Boolean);
    return target ? pathPreview(target, worktree) : undefined;
  };
  const name = maskSecrets(tool);
  let detail: string | undefined;
  switch (tool) {
    case 'bash': return summarizeCommand(str('command') ?? '', home) || name;
    case 'read': case 'edit': case 'write': detail = path('path', 'filePath'); break;
    case 'grep': case 'find': detail = maskSecrets(str('pattern') ?? '') || path('path'); break;
    case 'ls': detail = path('path'); break;
    case LAUNCH_TOOL: {
      const options = args.options as { label?: unknown } | undefined;
      const label = str('label') ?? (typeof options?.label === 'string' ? options.label : undefined);
      const agent = maskSecrets(str('agent') ?? str('action') ?? '').replace(/\.team-[a-z0-9-]+$/u, '');
      // The label is more useful than the generated part of a team agent's name.
      return limit([agent || name, label && maskSecrets(label)].filter(Boolean).join(': '), 60);
    }
    default: {
      const key = [...new Set([...preferred, ...Object.keys(args)])].find(key => str(key)?.trim());
      if (key) detail = secretName.test(key) ? '***' : maskSecrets(str(key)!);
    }
  }
  return limit(detail ? `${name} ${detail}` : name, 60);
}
