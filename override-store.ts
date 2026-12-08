import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import { join } from 'node:path';
import type { Role } from './presets.ts';
import { locked, mkdir, readJson, root, teamDir, writeJson } from './registry.ts';

// The routing overrides themselves: where they live, how they are read and changed, and the candidate
// chain they produce. Kept apart from overrides.ts, which also needs the presets, because presets.ts
// reads overrides at every request.
// Temporary routing changes on top of a preset: a role's effort, a model tried before its
// candidates, or the whole candidate chain of another preset's same role (models, with that preset's
// name in preset). They live beside the team (or the main-mode session) and never touch
// presets.json, so closing the team or leaving main mode drops them. Routers read them on every request.
export interface RoleOverride { level?: ThinkingLevel; model?: string; models?: string[]; preset?: string }
export type Overrides = Record<string, RoleOverride>;
export type Scope = { team: string } | { main: string };
export const scopePath = (s: Scope) => 'team' in s ? join(teamDir(s.team), 'overrides.json') : join(root, 'main-overrides', `${s.main.replace(/[^\w.-]/g, '_')}.json`);
// The router's own scope: a team process (lead or member) or a child delegated in main mode.
export function ambientScope(): Scope | undefined {
  if (process.env.PI_TEAM_ID) return { team: process.env.PI_TEAM_ID };
  if (process.env.PI_TEAM_MAIN_KEY) return { main: process.env.PI_TEAM_MAIN_SCOPE ?? process.env.PI_TEAM_MAIN_KEY };
}
const isObject = (value: unknown): value is Overrides => !!value && typeof value === 'object' && !Array.isArray(value);
// Routers read on every request and must keep working, so a damaged file reads as no overrides.
export function readOverrides(scope?: Scope): Overrides {
  if (!scope) return {};
  try { const value = readJson<unknown>(scopePath(scope)); return isObject(value) ? value : {}; } catch { return {}; }
}
// A writer must not treat a damaged file as empty: it would write the new entry over every other override.
function readForUpdate(path: string): Overrides {
  let value: unknown;
  try { value = readJson<unknown>(path); }
  catch (e) { throw new Error(`The routing overrides file ${path} cannot be read (${e instanceof Error ? e.message : String(e)}). Nothing was changed. Repair or delete the file, then try again.`); }
  if (value === undefined) return {};
  if (!isObject(value)) throw new Error(`The routing overrides file ${path} does not hold an object. Nothing was changed. Repair or delete the file, then try again.`);
  return value;
}
export function setOverride(scope: Scope, role: string, patch: RoleOverride | null) {
  const path = scopePath(scope);
  mkdir(join(path, '..'));
  return locked(`${path}.lock`, () => {
    const all = readForUpdate(path);
    const next = patch ? { ...all[role], ...patch } : undefined;
    for (const k of ['level', 'model', 'models', 'preset'] as const) if (next && next[k] === undefined) delete next[k];
    if (next && Object.keys(next).length) all[role] = next; else delete all[role];
    writeJson(path, all);
    return all;
  });
}
// The candidate chain a role actually routes through: an override model first, then the preset's
// (or the chain taken from another preset).
export function effectiveModels(item: Role, override?: RoleOverride) {
  const base = override?.models?.length ? override.models : item.models;
  if (!override?.model) return base;
  const key = (c: string) => c.replace(/:[a-z]+$/, '');
  return [override.model, ...base.filter(c => key(c) !== key(override.model!))];
}
