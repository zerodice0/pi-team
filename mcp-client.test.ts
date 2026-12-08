import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, test } from 'node:test';
import { LazyMcp } from './mcp/client.ts';

assertTempRegistry(join(process.env.PI_CODING_AGENT_DIR ?? '', 'teams'), process.env.PI_CODING_AGENT_DIR ?? '');
const temp = mkdtempSync(join(tmpdir(), 'pi-team-mcp-'));
const pids: number[] = [];
after(() => {
  for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
  rmSync(temp, { recursive: true, force: true });
});

// A fake MCP server. `stubborn` ignores SIGTERM and keeps running after its stdin closes, like Blender.
const server = join(temp, 'server.mjs');
writeFileSync(server, `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const [log, mode] = process.argv.slice(2);
appendFileSync(log, process.pid + '\\n');
if (mode === 'stubborn') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === 'initialize') reply(m.id, { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } });
  else if (m.method === 'tools/list') reply(m.id, { tools: [{ name: 'echo' }] });
  else reply(m.id, { content: [{ type: 'text', text: 'pid ' + process.pid }] });
}).on('close', () => { if (mode !== 'stubborn') process.exit(0); });
`);
const pidsIn = (log: string) => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map(Number) : []);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const lazy = (log: string, mode = 'normal', idleMs?: number) => new LazyMcp({ name: `fake-${mode}-${Math.random().toString(36).slice(2)}`, idleMs, startTimeoutMs: 10_000, callTimeoutMs: 10_000,
  command: () => ({ command: process.execPath, args: [server, log, mode] }) });
const text = (r: { content?: { text?: string }[] }) => r.content?.[0]?.text;

test('a call right after an idle stop starts a new server instead of writing to the closed one', async () => {
  const uncaught: unknown[] = [];
  const onError = (e: unknown) => uncaught.push(e);
  process.on('uncaughtException', onError);
  const log = join(temp, 'idle.log');
  const mcp = lazy(log, 'normal', 30);
  try {
    assert.match(text(await mcp.call('echo', {}))!, /pid \d+/);
    for (let i = 0; i < 20; i++) {
      await sleep(30 + (i % 3) * 10); // lands around the moment the idle stop closes stdin
      const result = await mcp.call('echo', {});
      assert.match(text(result)!, /pid \d+/);
    }
    assert.ok(pidsIn(log).length > 1, 'idle stops restarted the server');
    assert.deepEqual(uncaught, []);
  } finally {
    process.off('uncaughtException', onError);
    mcp.close();
  }
});

test('writing to a server that already closed its input does not raise an uncaught error', async () => {
  const uncaught: unknown[] = [];
  const onError = (e: unknown) => uncaught.push(e);
  process.on('uncaughtException', onError);
  const mcp = lazy(join(temp, 'epipe.log'));
  try {
    await mcp.call('echo', {});
    const connection = (mcp as unknown as { connection: { proc: { stdin: { destroy(): void } }; stopping: boolean } }).connection;
    connection.proc.stdin.destroy();
    const result = await mcp.call('echo', {}).then(r => text(r), e => (e as Error).message);
    assert.ok(typeof result === 'string');
    await sleep(50);
    assert.deepEqual(uncaught, []);
  } finally {
    process.off('uncaughtException', onError);
    mcp.close();
  }
});

test('a server that ignores SIGTERM is killed when the process exits right after close', async () => {
  const log = join(temp, 'stubborn.log');
  const script = `
    import { LazyMcp } from ${JSON.stringify(new URL('./mcp/client.ts', import.meta.url).href)};
    const mcp = new LazyMcp({ name: 'fake-stubborn-exit', startTimeoutMs: 10000, callTimeoutMs: 10000,
      command: () => ({ command: process.execPath, args: [${JSON.stringify(server)}, ${JSON.stringify(log)}, 'stubborn'] }) });
    await mcp.call('echo', {});
    mcp.close();
    process.exit(0);`;
  const code = await new Promise<number | null>(done => spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'inherit' }).on('exit', done));
  assert.equal(code, 0);
  const [pid] = pidsIn(log);
  assert.ok(pid);
  pids.push(pid);
  for (let i = 0; i < 50 && alive(pid); i++) await sleep(20);
  assert.equal(alive(pid), false);
});

test('a stubborn server is also killed when the process exits without close', async () => {
  const log = join(temp, 'abandoned.log');
  const script = `
    import { LazyMcp } from ${JSON.stringify(new URL('./mcp/client.ts', import.meta.url).href)};
    const mcp = new LazyMcp({ name: 'fake-abandoned', startTimeoutMs: 10000, callTimeoutMs: 10000,
      command: () => ({ command: process.execPath, args: [${JSON.stringify(server)}, ${JSON.stringify(log)}, 'stubborn'] }) });
    await mcp.call('echo', {});
    process.exit(0);`;
  await new Promise(done => spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'inherit' }).on('exit', done));
  const [pid] = pidsIn(log);
  pids.push(pid);
  for (let i = 0; i < 50 && alive(pid); i++) await sleep(20);
  assert.equal(alive(pid), false);
});
