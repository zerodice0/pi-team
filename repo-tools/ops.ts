import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Type } from 'typebox';
import { ensureTools, extensionRoot, runCli } from './build.ts';
import { opsToolName } from './names.ts';

// One tool for the lead and the main session that runs the Rust CLI's operations commands: usage statistics
// from the run records, installed pi and pi-team versions across SSH hosts, and the isolated test run.
// stats and hosts only read. test runs the test code of the checkout it is pointed at (the current directory
// when it is a pi-team checkout, or the `repo` argument), in an isolated HOME and agent directory, with scratch
// files that are removed afterwards. That is not a read-only action: it executes that checkout's code.
const list = (description: string, max: number) => Type.Array(Type.String({ minLength: 1, maxLength: 300 }), { description, maxItems: max });

const testRepo = (cwd: string) => existsSync(join(cwd, 'test-preload.ts')) ? cwd : extensionRoot;
const timeouts = { stats: 60_000, hosts: 150_000, test: 2_500_000 };
export const opsUsage = '/team ops stats [--since YYYY-MM-DD] [--role <role>] [--json] | hosts [host...] [--no-local] [--json] | test [--suite node|rpc|all] [--file <name.test.ts>] [--name <pattern>] [--case <rpc case>] [--json]';

// `/team ops ...`: the same commands for the user, with the arguments passed to the program as typed.
export async function runOps(input: string, cwd: string) {
  const [command, ...rest] = input.trim().split(/\s+/).filter(Boolean);
  if (command !== 'stats' && command !== 'hosts' && command !== 'test') throw new Error(`Usage: ${opsUsage}`);
  const ready = await ensureTools();
  if (!ready.ok) throw new Error(`The team operations program is unavailable: ${ready.reason}`);
  const args = command === 'test' ? [command, `--repo=${testRepo(cwd)}`, '--timeout=2400', ...rest] : [command, ...rest];
  const result = await runCli(ready.bin, args, { cwd, timeoutMs: timeouts[command] });
  if (result.code !== 0 && !(command === 'test' && result.code === 1 && result.stdout.trim())) throw new Error((result.stderr.trim() || result.stdout.trim() || `${command} failed`).replace(/^error: /, ''));
  return result.stdout.trimEnd() || '(no output)';
}

type TestRunParams = { suite?: string; files?: string[]; name?: string; cases?: string[]; cli?: string };
type ConfirmContext = { hasUI?: boolean; ui: { confirm(title: string, message: string, opts?: { signal?: AbortSignal; timeout?: number }): Promise<boolean> } };
// Running `test` executes the code of a checkout, so a call made by the model needs the user's yes. Without an
// interactive UI there is nobody to ask and the call is refused.
export async function confirmTestRun(ctx: ConfirmContext, repo: string, p: TestRunParams, signal?: AbortSignal) {
  const refusal = 'team_ops test executes the test code of a checkout and needs the user\'s confirmation';
  if (!ctx.hasUI) throw new Error(`${refusal}, but this session has no interactive UI. Ask the user to run /team ops test themselves.`);
  const detail = [p.suite && `suite ${p.suite}`, p.files?.length && `files ${p.files.join(', ')}`, p.name && `name ${p.name}`, p.cases?.length && `cases ${p.cases.join(', ')}`, p.cli && `pi cli ${p.cli}`].filter(Boolean).join('; ');
  const allowed = await ctx.ui.confirm('Run tests on this checkout?', `The model asks to run the test code of:\n${repo}\n${detail ? `${detail}\n` : ''}This executes that checkout's code (isolated HOME and agent directory, but not sandboxed) and can take many minutes.`, { signal, timeout: 120_000 });
  if (!allowed) throw new Error(`${refusal}, and the user declined.`);
}

export function registerTeamOps(pi: ExtensionAPI) {
  pi.registerTool({ name: opsToolName, label: 'Team operations',
    description: 'Local operations with no model cost. stats and hosts only read: stats summarises usage from recorded team runs (per role: delegations, stopped ratio, duration, cost, tokens, quality); hosts lists pi and pi-team versions on this machine and SSH hosts (default: retroHosts). test is NOT read-only: it executes the test code of a pi-team checkout (the current directory if it has test-preload.ts, else this extension, or the repo argument; the cli argument names a pi cli.js it also runs) with an isolated HOME and agent directory. It is slow; run it only when asked and only on a checkout you trust. The user is asked to confirm each test call, and it is refused when there is no interactive UI.',
    parameters: Type.Object({
      command: Type.Union([Type.Literal('stats'), Type.Literal('hosts'), Type.Literal('test')]),
      since: Type.Optional(Type.String({ description: 'stats: only runs started on or after this UTC date, YYYY-MM-DD.' })),
      role: Type.Optional(Type.String({ description: 'stats: only this role.', maxLength: 64 })),
      hosts: Type.Optional(list('hosts: SSH aliases, hosts or user@host. Omit to use retroHosts from main.json.', 16)),
      suite: Type.Optional(Type.Union([Type.Literal('node'), Type.Literal('rpc'), Type.Literal('all')], { description: 'test: node (default), rpc (tests/handoff-rpc.py) or all.' })),
      files: Type.Optional(list('test: only these *.test.ts files from the repository root.', 40)),
      name: Type.Optional(Type.String({ description: 'test: node --test-name-pattern.', maxLength: 200 })),
      cases: Type.Optional(list('test: RPC case names.', 20)),
      cli: Type.Optional(Type.String({ description: 'test: path to a pi cli.js for the RPC script.', maxLength: 500 })),
      repo: Type.Optional(Type.String({ description: 'test: pi-team checkout whose test code is executed (default: the current directory if it is one, else this extension).', maxLength: 500 })),
    }),
    async execute(_id, p, signal, _update, ctx) {
      // Only the model reaches this tool. `/team ops test` (runOps) is typed by the user, who is the confirmation.
      const testTarget = p.command === 'test' ? p.repo ?? testRepo(ctx.cwd) : undefined;
      if (testTarget !== undefined) await confirmTestRun(ctx, testTarget, p, signal);
      const ready = await ensureTools();
      if (!ready.ok) throw new Error(`The team_ops program is unavailable: ${ready.reason}`);
      const many = (name: string, values?: string[]) => (values ?? []).map(v => `--${name}=${v}`);
      const one = (name: string, value?: string) => value ? [`--${name}=${value}`] : [];
      let args: string[];
      if (p.command === 'stats') args = ['stats', ...one('since', p.since), ...one('role', p.role)];
      // `--host=<value>` keeps a value that starts with a dash from being read as an option.
      else if (p.command === 'hosts') args = ['hosts', ...many('host', p.hosts)];
      else {
        args = ['test', `--repo=${testTarget}`, ...one('suite', p.suite), ...many('file', p.files), ...one('name', p.name), ...many('case', p.cases), ...one('cli', p.cli), '--timeout=2400', '--max-bytes=40000'];
      }
      const result = await runCli(ready.bin, args, { cwd: ctx.cwd, timeoutMs: timeouts[p.command], signal });
      // The test command exits 1 when tests fail and still prints the summary the model needs.
      if (result.code !== 0 && !(p.command === 'test' && result.code === 1 && result.stdout.trim())) {
        throw new Error((result.stderr.trim() || result.stdout.trim() || 'team_ops failed').replace(/^error: /, ''));
      }
      return { content: [{ type: 'text' as const, text: result.stdout || '(no output)' }], details: {} };
    } });
}
