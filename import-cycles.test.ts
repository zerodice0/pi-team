import './test-isolation.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (['node_modules', 'tests', 'tools', '.git'].includes(name)) return [];
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : [];
  });
}
// Static imports and re-exports that load the other module. `import type` and an import list made only of
// `type` names disappear when the file runs, so they do not count; dynamic imports load on demand.
function staticImports(file: string) {
  const found: string[] = [];
  for (const m of readFileSync(file, 'utf8').matchAll(/^(?:import|export)\s+(?!type\b)([^;]*?)from\s+'(\.[^']+)'/gm)) {
    const names = /\{([^}]*)\}/.exec(m[1])?.[1].split(',').map(n => n.trim()).filter(Boolean);
    if (names?.length && names.every(n => n.startsWith('type '))) continue;
    const target = normalize(join(dirname(file), m[2]));
    if (existsSync(target)) found.push(target);
  }
  return found;
}

test('the modules of pi-team do not import each other in a cycle', () => {
  const graph = new Map(sources(root).map(file => [file, staticImports(file)]));
  const cycles: string[] = [];
  const done = new Set<string>();
  const walk = (file: string, path: string[]) => {
    if (path.includes(file)) { cycles.push([...path.slice(path.indexOf(file)), file].map(f => relative(root, f)).join(' -> ')); return; }
    if (done.has(file)) return;
    for (const next of graph.get(file) ?? []) walk(next, [...path, file]);
    done.add(file);
  };
  for (const file of graph.keys()) walk(file, []);
  assert.deepEqual(cycles, []);
});
