import './test-isolation.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertTempAgentDir, assertTempRegistry } from './test-agent-dir.ts';

test('test registry refuses non-isolated, symlinked, and stale locations', () => {
  const temp = mkdtempSync(join(tmpdir(), 'pi-team-test-guard-'));
  try {
    const agent = join(temp, 'agent');
    mkdirSync(agent);
    const registry = join(agent, 'teams');
    assert.doesNotThrow(() => assertTempRegistry(registry, agent));
    assert.throws(() => assertTempRegistry(registry, join(temp, 'different-agent')), /cached registry/);
    assert.throws(() => assertTempAgentDir(tmpdir()), /non-temporary agent directory/);
    symlinkSync(tmpdir(), registry, 'junction');
    assert.throws(() => assertTempRegistry(registry, agent), /non-temporary agent directory/);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
