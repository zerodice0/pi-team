import { statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { hostPresetLayout, hostPresetsPath, presetCatalog, presetObject, routeFields, validatePresetCandidate, type Role } from './presets.ts';
import { errorCode, locked, namePattern, readJson, realConfigPath, writeAtomic } from './registry.ts';

type Document = Record<string, unknown>;
type Route = { models: string[] } | { runtime: 'acp:agy'; agyModel?: string | null; effort?: Role['effort'] };
export type PresetEdit = { create: string; base: string } | { preset: string; slot: string; models: string[] | null } |
  { preset: string; role: string; route: Route | null };
const own = (obj: Document, key: string) => Object.hasOwn(obj, key) ? obj[key] : undefined;
const asObject = (value: unknown, label: string): Document => {
  if (!presetObject(value)) throw new Error(`${label} must be an object.`);
  return value;
};
export function readHostPresetFile(path = hostPresetsPath): Document {
  const data = readJson<unknown>(path);
  return data === undefined ? {} : asObject(data, 'Device presets');
}
function versionTwo(source: Document): Document {
  if (source.version === 2) return structuredClone(source);
  if (source.version !== undefined) throw new Error(`Unsupported presets version: ${String(source.version)}`);
  return { version: 2, presets: Object.fromEntries(Object.entries(structuredClone(source)).map(([name, roles]) => [name, { replace: true, roles }])) };
}
function child(parent: Document, key: string) {
  const value = own(parent, key);
  if (value !== undefined) return asObject(value, key);
  const result: Document = {};
  Object.defineProperty(parent, key, { value: result, writable: true, enumerable: true, configurable: true });
  return result;
}
function removeEmpty(parent: Document, key: string, value: Document) {
  if (!Object.keys(value).length) delete parent[key];
}
export function roleCandidates(role: { models?: string | string[] }, slots: Record<string, string[]>) {
  const list = typeof role.models === 'string' ? [role.models] : Array.isArray(role.models) ? role.models : [];
  return [...new Set(list.flatMap(model => typeof model === 'string' && model.startsWith('@') ? slots[model.slice(1)] ?? [] : [model]))];
}

// Work on the raw host layer, never on a resolved catalog that would copy defaults,
// expand aliases, or persist repository settings.
export function editHostPresets(source: Document, edit: PresetEdit): Document {
  const draft = versionTwo(source);
  const presets = child(draft, 'presets');
  if ('create' in edit) {
    if (!namePattern.test(edit.create)) throw new Error('Use 1–32 lowercase letters, digits or hyphens for the preset name.');
    if (hostPresetLayout(source).allNames.includes(edit.create)) throw new Error(`Preset ${edit.create} already exists.`);
    if (!hostPresetLayout(source).names.includes(edit.base)) throw new Error(`Unknown preset to extend: ${edit.base}.`);
    Object.defineProperty(presets, edit.create, { value: { extends: edit.base }, writable: true, enumerable: true, configurable: true });
    return draft;
  }
  const { preset } = edit;
  const { layout } = hostPresetLayout(source, preset);
  if (!layout) throw new Error(`Unknown device preset: ${preset}.`);
  const def = child(presets, preset);
  if ('slot' in edit) {
    if (!Object.hasOwn(layout.slots, edit.slot)) throw new Error(`Unknown slot: ${edit.slot}.`);
    if (edit.models !== null && isDeepStrictEqual(layout.slots[edit.slot], edit.models)) return source;
    const slots = child(def, 'slots');
    if (edit.models === null && !Object.hasOwn(slots, edit.slot)) return source;
    delete slots[edit.slot];
    const inherited = hostPresetLayout(draft, preset).layout!.slots[edit.slot];
    if (edit.models === null) {
      if (inherited === undefined) throw new Error(`${edit.slot} has no inherited slot to restore.`);
    } else if (!isDeepStrictEqual(inherited, edit.models)) {
      Object.defineProperty(slots, edit.slot, { value: [...edit.models], writable: true, enumerable: true, configurable: true });
    }
    removeEmpty(def, 'slots', slots);
  } else {
    const raw = layout.roles[edit.role];
    if (!raw) throw new Error(`Unknown role: ${edit.role}.`);
    const roles = child(def, 'roles');
    const role = child(roles, edit.role);
    if (!edit.route && !routeFields.some(field => Object.hasOwn(role, field))) return source;
    for (const field of routeFields) delete role[field];
    removeEmpty(roles, edit.role, role);
    const inherited = hostPresetLayout(draft, preset).layout!.roles[edit.role];
    if (!edit.route) {
      if (!inherited || (inherited.runtime !== 'acp:agy' && !inherited.models?.length)) {
        throw new Error(`${edit.role} has no inherited route to restore.`);
      }
    } else if ('models' in edit.route) {
      if (inherited?.runtime === 'acp:agy') role.runtime = 'pi';
      if (!isDeepStrictEqual(edit.route.models, inherited?.models) || role.runtime) role.models = [...edit.route.models];
    } else {
      if (inherited?.runtime !== 'acp:agy') role.runtime = 'acp:agy';
      if (inherited?.models?.length) role.models = [];
      const model = edit.route.agyModel;
      if (model !== undefined && (model ?? undefined) !== (inherited?.agyModel ?? undefined)) role.agyModel = model;
      if (edit.route.effort !== undefined && edit.route.effort !== inherited?.effort) role.effort = edit.route.effort;
    }
    if (Object.keys(role).length) Object.defineProperty(roles, edit.role, { value: role, writable: true, enumerable: true, configurable: true });
    removeEmpty(def, 'roles', roles);
  }
  removeEmpty(presets, preset, def);
  return draft;
}

type Change = { path: string[]; before?: unknown; after?: unknown };
export function presetChanges(before: Document, after: Document): Change[] {
  const changes: Change[] = [];
  const compare = (a: unknown, b: unknown, path: string[]) => {
    if (isDeepStrictEqual(a, b)) return;
    if (presetObject(a) && presetObject(b)) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) compare(own(a, key), own(b, key), [...path, key]);
    } else if ((a === undefined && presetObject(b) && Object.keys(b).length) || (b === undefined && presetObject(a) && Object.keys(a).length)) {
      compare(a ?? {}, b ?? {}, path);
    } else changes.push({ path, before: a, after: b });
  };
  compare(versionTwo(before), versionTwo(after), []);
  return changes;
}

export function validateHostPresetEdit(before: Document, after: Document, cwd?: string) {
  const changes = presetChanges(before, after);
  const touched = new Set(changes.filter(({ path }) => path[0] === 'presets' && path[1]).map(({ path }) => path[1]));
  const host = presetCatalog(undefined, after);
  for (const { path, after: value } of changes) {
    if (path[0] !== 'presets' || path[2] !== 'slots' || !Array.isArray(value)) continue;
    // The standard resolver checks candidates in used slots. Check edited unused slots too.
    for (const model of value) validatePresetCandidate(model, host.models);
  }
  const check = (prior: ReturnType<typeof presetCatalog>, next: ReturnType<typeof presetCatalog>, requireTouched: boolean) => {
    for (const [preset, reason] of Object.entries(next.problems)) {
      if ((requireTouched && touched.has(preset)) || prior.problems[preset] !== reason) throw new Error(`${preset}: ${reason}`);
    }
    for (const [preset, roles] of Object.entries(next.dropped)) {
      for (const [role, reason] of Object.entries(roles ?? {})) {
        if (prior.dropped[preset]?.[role] !== reason || (requireTouched && changes.some(({ path }) =>
          path[1] === preset && path[2] === 'roles' && path[3] === role))) throw new Error(reason);
      }
    }
  };
  check(presetCatalog(undefined, before), host, true);
  if (cwd) check(presetCatalog(cwd, before), presetCatalog(cwd, after), false);
}

export function saveHostPresetFile(before: Document, draft: Document, cwd: string) {
  if (!presetChanges(before, draft).length) return false;
  return locked(`${hostPresetsPath}.lock`, () => {
    const target = realConfigPath(hostPresetsPath);
    let mode: number | undefined;
    try {
      const stat = statSync(target);
      if (!stat.isFile()) throw new Error(`Device presets target is not a regular file: ${target}`);
      mode = stat.mode & 0o7777;
    } catch (e) { if (errorCode(e) !== 'ENOENT') throw e; }
    const current = readHostPresetFile(target);
    if (!isDeepStrictEqual(current, before)) throw new Error('Device presets changed on disk. Reopen settings before saving.');
    validateHostPresetEdit(current, draft, cwd);
    writeAtomic(target, `${JSON.stringify(versionTwo(draft), null, 2)}\n`, true, mode);
    return true;
  });
}
