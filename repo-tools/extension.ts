import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { ensureTools, runCli } from './build.ts';
import { reviewToolNames } from './names.ts';

// Loaded only into members whose role lists mcp: ["review"] (scout, planner, reviewer, security-reviewer, ux-reviewer).
// Each tool runs one read-only command of the Rust CLI in tools/ against the member's checkout. The CLI never
// writes to the repository, so these tools do not make a read-only role writable. Likely secret values in their
// output are masked on a best-effort basis. That keeps secrets out of transcripts by accident and is not a
// security boundary: the same files can be read with other tools. The binary is built in the background when the member starts.
const names = new Set(reviewToolNames);
const str = (description: string, maxLength = 500) => Type.String({ description, minLength: 1, maxLength });
const list = (description: string) => Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { description, maxItems: 20 });
const count = (description: string, maximum: number) => Type.Integer({ description, minimum: 1, maximum });
const rev = Type.Optional(str('Commit, branch or tag to read instead of the work tree.', 200));

type Param = Record<string, unknown>;
type Definition = { name: string; label: string; description: string; parameters: ReturnType<typeof Type.Object>; command: string; args: (p: Param) => string[] };
const opt = (name: string, value: unknown) => value === undefined || value === null || value === '' ? [] : [`--${name}=${String(value)}`];
const many = (name: string, value: unknown) => (Array.isArray(value) ? value : []).map(v => `--${name}=${String(v)}`);
const flag = (name: string, value: unknown) => value === true ? [`--${name}`] : [];

const definitions: Definition[] = [
  { name: 'repo_search', label: 'Search tracked files', command: 'search',
    description: 'Search the tracked files of the repository with a regular expression (git grep -E), optionally at a commit. Shows path:line:text; likely secret values are masked on a best-effort basis (not a security boundary). Narrow with glob or path.',
    parameters: Type.Object({ pattern: str('Regular expression (POSIX extended), or literal text with fixed.'), glob: Type.Optional(list('Path globs such as src/**/*.ts.')),
      path: Type.Optional(list('Directories or files to limit the search to.')), rev, ignoreCase: Type.Optional(Type.Boolean()), fixed: Type.Optional(Type.Boolean({ description: 'Treat pattern as literal text.' })),
      max: Type.Optional(count('Most matches to show (default 50).', 1000)) }),
    args: p => [...opt('pattern', p.pattern), ...many('glob', p.glob), ...many('path', p.path), ...opt('rev', p.rev), ...flag('ignore-case', p.ignoreCase), ...flag('fixed', p.fixed), ...opt('max', p.max)] },
  { name: 'repo_show', label: 'Show file lines', command: 'show',
    description: 'Show numbered lines of a file in the work tree or at a commit. Default is 400 lines from start; at most 2000 per call.',
    parameters: Type.Object({ path: str('File path inside the repository.'), rev, start: Type.Optional(count('First line (default 1).', 10_000_000)), end: Type.Optional(count('Last line.', 10_000_000)) }),
    args: p => [...opt('path', p.path), ...opt('rev', p.rev), ...opt('start', p.start), ...opt('end', p.end)] },
  { name: 'repo_diff', label: 'Compare commits', command: 'diff',
    description: 'Compare two commits: changed files with +/- statistics, then the patch. range is <base>..<target> (or <base>...<target> for the merge base); a lone <base> compares with HEAD. Use statOnly for the file list alone.',
    parameters: Type.Object({ range: str('For example main..HEAD or 1a2b3c4..feature.', 400), path: Type.Optional(list('Limit the comparison to these paths.')),
      statOnly: Type.Optional(Type.Boolean()), context: Type.Optional(Type.Integer({ minimum: 0, maximum: 30, description: 'Context lines (default 3).' })) }),
    args: p => [...opt('range', p.range), ...many('path', p.path), ...flag('stat-only', p.statOnly), ...opt('context', p.context)] },
  { name: 'repo_log', label: 'Commit history', command: 'log',
    description: 'List commits (hash, date, author, subject), newest first, optionally limited to paths. files adds each commit\'s changed files.',
    parameters: Type.Object({ rev, path: Type.Optional(list('Limit to commits touching these paths.')), max: Type.Optional(count('Most commits (default 20).', 500)), files: Type.Optional(Type.Boolean()),
      author: Type.Optional(str('Author pattern.', 200)), grep: Type.Optional(str('Commit message pattern.', 200)) }),
    args: p => [...opt('rev', p.rev), ...many('path', p.path), ...opt('max', p.max), ...flag('files', p.files), ...opt('author', p.author), ...opt('grep', p.grep)] },
  { name: 'repo_scan', label: 'Scan for secrets and risky patterns', command: 'scan',
    description: 'Scan tracked files (or a commit, or only the lines a range added) for private keys, cloud and API tokens, .env files, hard-coded passwords and risky shell patterns such as eval or curl | sh. Likely secret values are masked in the findings on a best-effort basis (not a security boundary).',
    parameters: Type.Object({ rev, range: Type.Optional(str('Scan only lines added in <base>..<target>.', 400)), glob: Type.Optional(list('Limit to these path globs.')),
      kind: Type.Optional(Type.Union([Type.Literal('all'), Type.Literal('secrets'), Type.Literal('risks')])), max: Type.Optional(count('Most findings to show (default 100).', 2000)) }),
    args: p => [...opt('rev', p.rev), ...opt('range', p.range), ...many('glob', p.glob), ...opt('kind', p.kind), ...opt('max', p.max)] },
  { name: 'repo_audit', label: 'Audit dependencies', command: 'audit',
    description: 'Run cargo audit (Cargo.lock) and npm audit (package-lock.json) when those tools are installed, and summarise advisories in one format. Reports a tool as unavailable when it is missing, and skips npm audit (saying why) when the project has an .npmrc or the lock file uses another registry. Never modifies the repository. May need network access.',
    parameters: Type.Object({ rev, only: Type.Optional(Type.Union([Type.Literal('cargo'), Type.Literal('npm')])) }),
    args: p => [...opt('rev', p.rev), ...opt('only', p.only)] },
];

export default function repoTools(pi: ExtensionAPI) {
  let told = false;
  const disable = () => {
    try { pi.setActiveTools(pi.getActiveTools().filter(name => !names.has(name))); } catch { /* the call-time error still explains it */ }
  };
  pi.on('session_start', () => {
    // Started here and awaited by the first tool call, so a build never delays the session.
    void ensureTools().then(result => { if (!result.ok) disable(); });
  });
  for (const definition of definitions) {
    pi.registerTool({ name: definition.name, label: definition.label, description: definition.description, parameters: definition.parameters,
      async execute(_id, params, signal, _update, ctx) {
        const ready = await ensureTools();
        if (!ready.ok) {
          disable();
          const first = !told;
          told = true;
          throw new Error(first ? `The repository tools are off for this session: ${ready.reason}\nUse read, grep, find and ls instead.` : 'The repository tools are off for this session (their build failed). Use read, grep, find and ls.');
        }
        const result = await runCli(ready.bin, [definition.command, `--repo=${ctx.cwd}`, '--max-bytes=60000', ...definition.args(params as Param)], { cwd: ctx.cwd, timeoutMs: 180_000, signal });
        if (result.code !== 0) throw new Error((result.stderr.trim() || result.stdout.trim() || `${definition.name} failed`).replace(/^error: /, ''));
        return { content: [{ type: 'text' as const, text: result.stdout || '(no output)' }], details: {} };
      } });
  }
}
