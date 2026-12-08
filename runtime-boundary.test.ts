import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
// Names that belong to the member runtime's backend. Outside runtime/ they come from runtime/index.ts.
const backendNames = [
  /'subagent'|"subagent"/, /\bsubagents?:[a-z]/, /pi-subagents:/, /PI_SUBAGENTS?_/, /\bcontact_supervisor\b/,
  /\bsubagents_enable\b/, /\bbg_wait\b/, /\bsubagent_supervisor\b/, /subagent-notify/, /pi-subagents\/required-child-extensions/,
];
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (['node_modules', 'runtime', 'tests', 'tools', 'role-skills', 'vendor', '.git'].includes(name)) return [];
    if (statSync(path).isDirectory()) return sources(path);
    // embedding.ts is copied byte for byte from pi-autolearn and keeps its own environment check.
    return name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'embedding.ts' ? [path] : [];
  });
}
// Line comments may still mention backend names when they explain old records.
const code = (text: string) => text.split('\n').map(line => line.replace(/^\s*\/\/.*$|\s\/\/\s.*$/, '')).join('\n');

test('pi-team code outside runtime/ reaches the member backend only through runtime/index.ts', () => {
  const found: string[] = [];
  for (const file of sources(root)) {
    const text = code(readFileSync(file, 'utf8'));
    for (const name of backendNames) if (name.test(text)) found.push(`${relative(root, file)}: ${name}`);
    if (/from '(?:\.\.?\/)+runtime\/(?!index\.ts')/.test(text)) found.push(`${relative(root, file)}: imports inside runtime/`);
  }
  assert.deepEqual(found, []);
});
