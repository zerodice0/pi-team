import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

// Isolated home and agent directory: the real embedding.json and teams are never touched.
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'pi-team-embedding-prompt-')));
const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD, PI_TEAM_ROLE: process.env.PI_TEAM_ROLE, PI_TEAM_ID: process.env.PI_TEAM_ID };
const cwd = process.cwd();
process.env.HOME = process.env.USERPROFILE = temp;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
after(() => {
  process.chdir(cwd);
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(temp, { recursive: true, force: true });
});
assertTempRegistry((await import('./registry.ts')).root, join(temp, 'agent'));
const { default: piTeam } = await import('./index.ts');
const { resetEmbeddingState, embeddingConfigPath, registerEmbeddingPrompter } = await import('./embedding.ts');
const { writeTeam } = await import('./registry.ts');

const question = '의미 검색용 임베딩 서버를 쓰시겠습니까?';

// Loads the extension the way pi does and fires every session_start handler. The embedding question is
// the only one these handlers ask when no embedding server is set; any other handler that needs more
// of pi than this fake gives is ignored, since only the question matters here.
async function startSession(env: { child?: boolean; lead?: string; other?: number }, hasUI = true) {
  if (env.child) process.env.PI_SUBAGENT_CHILD = '1'; else delete process.env.PI_SUBAGENT_CHILD;
  if (env.lead) { process.env.PI_TEAM_ROLE = 'lead'; process.env.PI_TEAM_ID = env.lead; } else { delete process.env.PI_TEAM_ROLE; delete process.env.PI_TEAM_ID; }
  resetEmbeddingState();
  rmSync(embeddingConfigPath(), { force: true });
  // Another extension that carries the shared embedding client, registered while extensions load, before pi-team.
  if (env.other !== undefined) registerEmbeddingPrompter('pi-autolearn', env.other);
  const handlers: ((event: unknown, ctx: unknown) => unknown)[] = [];
  const base: Record<string, unknown> = { on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => { if (name === 'session_start') handlers.push(handler); }, events: { on: () => () => {}, emit() {} } };
  const pi = new Proxy(base, { get: (target, key) => key in target ? target[key as string] : () => [] }) as unknown as ExtensionAPI;
  const titles: string[] = [];
  const ctx = { hasUI, cwd: process.cwd(), ui: {
    select: async (title: string, options: string[]) => { titles.push(title); return options.find(o => o.startsWith('이번 세션은 건너뛰기')); },
    confirm: async () => false, input: async () => undefined, notify() {}, setStatus() {}, setWidget() {},
  }, sessionManager: { getSessionFile: () => undefined, getSessionId: () => 'prompt-test', getBranch: () => [] }, isIdle: () => true } as unknown as ExtensionContext;
  await piTeam(pi);
  for (const handler of handlers) { try { await handler({ type: 'session_start', reason: 'startup' }, ctx); } catch { /* not under test */ } }
  await new Promise(done => setTimeout(done, 100));
  return { handlers: handlers.length, asked: titles.filter(t => t.includes(question)).length, titles };
}

test('a main session asks which embedding server to use', async () => {
  const main = await startSession({});
  assert.ok(main.handlers > 0);
  assert.equal(main.asked, 1);
});

test('a main session without a screen does not ask', async () => {
  const main = await startSession({}, false);
  assert.ok(main.handlers > 0);
  assert.equal(main.asked, 0);
});

test('a main session does not ask when a higher-priority prompter is registered', async () => {
  const main = await startSession({ other: 100 });
  assert.ok(main.handlers > 0);
  assert.equal(main.asked, 0);
});

test('a main session still asks when the other prompter has a lower priority', async () => {
  const main = await startSession({ other: 10 });
  assert.equal(main.asked, 1);
});

test('a subagent child does not register anything or ask', async () => {
  const child = await startSession({ child: true });
  assert.equal(child.handlers, 0);
  assert.equal(child.asked, 0);
});

test('a team lead does not ask', async () => {
  const worktree = join(temp, 'lead-worktree');
  mkdirSync(worktree);
  process.chdir(worktree);
  // The lead loads pi-subagents' required-child API from the agent directory; a stub stands in for it.
  const stub = join(temp, 'agent', 'npm', 'node_modules', 'pi-subagents');
  mkdirSync(stub, { recursive: true });
  writeFileSync(join(stub, 'package.json'), JSON.stringify({ name: 'pi-subagents', type: 'module', exports: { './required-child-extensions': './required.js' } }));
  writeFileSync(join(stub, 'required.js'), 'export function registerRequiredChildExtensions() { return { dispose() {} }; }\n');
  writeTeam({ id: 'lead-1', preset: 'mix', repo: worktree, worktree, branch: 'pi-team/lead-1', base: 'HEAD', baseCommit: '', goal: 'x', createdAt: Date.now() });
  let lead: Awaited<ReturnType<typeof startSession>> | undefined;
  try { lead = await startSession({ lead: 'lead-1' }); }
  finally { process.chdir(cwd); }
  // The lead registered its own start handlers, so the missing question is the lead guard and not an early return.
  assert.ok(lead.handlers > 0);
  assert.equal(lead.asked, 0);
});
