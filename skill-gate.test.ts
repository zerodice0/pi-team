import './test-isolation.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { readsListedSkill, skillGate } from './skill-gate.ts';

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'pi-team-skill-gate-')));
after(() => rmSync(temp, { recursive: true, force: true }));
const skill = (dir: string) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'SKILL.md'), '# skill\n'); return dir; };
const listedDir = skill(join(temp, 'skills', 'alpha'));
const lookalike = skill(join(temp, 'elsewhere', 'alpha'));
const otherListed = skill(join(temp, 'skills', 'beta'));
symlinkSync(listedDir, join(temp, 'alias'));
const prompt = `<available_skills>${[['alpha', listedDir], ['beta', otherListed]].map(([name, dir]) =>
  `<skill><name>${name}</name><description>d</description><location>${dir}/SKILL.md</location></skill>`).join('')}</available_skills>`;

type Entry = { type: string; id?: string; firstKeptEntryId?: string; message?: { role: string; content: unknown[] } };
const call = (name: string, args: Record<string, unknown>): Entry => ({ type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', name, arguments: args }] } });
const readOf = (path: string, extra: object = {}) => call('read', { path, ...extra });

// Starts the gate in a session whose earlier branch is `branch`, with the member's skill list loaded.
function start(branch: Entry[] = []) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = { registerTool() {}, on: (name: string, fn: (...args: any[]) => any) => { handlers.set(name, fn); } } as unknown as ExtensionAPI;
  skillGate(pi);
  const ctx = { cwd: temp, sessionManager: { getBranch: () => branch } };
  handlers.get('session_start')!({}, ctx);
  handlers.get('before_agent_start')!({ systemPrompt: prompt }, ctx);
  handlers.get('turn_start')!({}, ctx);
  return { run: (toolName: string, input: Record<string, unknown> = {}) => handlers.get('tool_call')!({ toolName, input }, ctx) as { block?: boolean; reason?: string } | undefined };
}

test('readsListedSkill matches the listed skill by path, not by folder name', () => {
  const listed = [{ name: 'alpha', dir: listedDir }];
  assert.equal(readsListedSkill({ path: join(listedDir, 'SKILL.md') }, listed, temp)?.name, 'alpha');
  assert.equal(readsListedSkill({ path: 'skills/alpha/SKILL.md' }, listed, temp)?.name, 'alpha', 'relative to the working directory');
  assert.equal(readsListedSkill({ path: join(temp, 'alias', 'SKILL.md') }, listed, temp)?.name, 'alpha', 'a link to the listed folder');
  assert.equal(readsListedSkill({ path: join(lookalike, 'SKILL.md') }, listed, temp), undefined, 'same folder name, other place');
  assert.equal(readsListedSkill({ path: join(listedDir, 'SKILL.md'), limit: 80 }, listed, temp), undefined, 'a partial read');
  assert.equal(readsListedSkill({ path: join(listedDir, 'SKILL.md'), offset: 2 }, listed, temp), undefined);
  assert.equal(readsListedSkill({ path: join(otherListed, 'SKILL.md') }, listed, temp), undefined, 'a skill that is not in the list');
});

test('a running member passes only by reading a listed skill whole', () => {
  const gate = start();
  assert.equal(gate.run('bash')?.block, true);
  assert.equal(gate.run('read', { path: join(lookalike, 'SKILL.md') }), undefined, 'a read is never blocked');
  assert.equal(gate.run('bash')?.block, true, 'a look-alike SKILL.md did not pass');
  gate.run('read', { path: join(listedDir, 'SKILL.md'), limit: 40 });
  assert.equal(gate.run('bash')?.block, true, 'a partial read did not pass');
  gate.run('read', { path: join(listedDir, 'SKILL.md') });
  assert.equal(gate.run('bash'), undefined);
});

test('a resumed member passes by the same rule: a listed skill read whole or skill_skip', () => {
  assert.equal(start([readOf(join(lookalike, 'SKILL.md'))]).run('bash')?.block, true, 'any SKILL.md no longer passes');
  assert.equal(start([readOf(join(listedDir, 'SKILL.md'), { limit: 20 })]).run('bash')?.block, true);
  assert.equal(start([readOf(join(listedDir, 'SKILL.md'))]).run('bash'), undefined);
  assert.equal(start([readOf(join(temp, 'alias', 'SKILL.md'))]).run('bash'), undefined);
  assert.equal(start([call('skill_skip', { reason: 'none of them fits' })]).run('bash'), undefined);
  assert.equal(start([]).run('bash')?.block, true);
});

test('a resumed member whose reading was compacted away reads again', () => {
  const kept = { type: 'message', id: 'kept', message: { role: 'user', content: [] } };
  const gate = start([readOf(join(listedDir, 'SKILL.md')), { type: 'compaction', firstKeptEntryId: 'kept' }, kept]);
  assert.match(gate.run('bash')?.reason ?? '', /compacted/);
  gate.run('read', { path: join(otherListed, 'SKILL.md') });
  assert.equal(gate.run('bash'), undefined);
});
