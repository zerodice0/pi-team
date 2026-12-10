import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { matchesKey } from '@earendil-works/pi-tui';
import { oneLine, wrap, type Line, type Segment, type Tone } from './frame.ts';
import { editHostPresets, presetChanges, readHostPresetFile, roleCandidates, saveHostPresetFile, validateHostPresetEdit } from './preset-editor.ts';
import { hostPresetLayout, levels, presetCatalog, unknownPreset, type Role } from './presets.ts';
import { hostPreset, setHostPreset } from './registry.ts';

export const presetSaveScope = [
  'New worktree teams use the updated preset; existing teams keep their captured preset.',
  'Main mode reads the latest preset on the next turn or delegation; running members are unchanged.',
  'The current main model stays set. To reselect it from the preset: /team main <preset>.',
];
const defaultScope = 'New sessions without --model use this default. This session: /team main <preset>.';
const agyEfforts = ['low', 'medium', 'high', 'xhigh'] as const;
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const keyIs = (input: string, key: Parameters<typeof matchesKey>[1]) => matchesKey(input, key);
const line = (text: string, tone: Tone = 'label'): Line => ({ left: [[oneLine(text), tone]] });
const getEffort = (model: string) => model.slice(model.lastIndexOf(':') + 1);
const getId = (model: string) => model.slice(0, model.lastIndexOf(':'));
const hostOrDefault = (host: boolean) => host ? '[device]' : '[shipped]';

type Item = { kind: 'slot' | 'role'; name: string };
export type DeviceAction = () => Promise<'close' | void>;

// Pi's selector/input components take over the terminal for a dialog; the parent brings
// the overlay back with this controller's selection and draft still in memory.
export function devicePresetEditor(ctx: ExtensionContext, cwd: string, initial?: string) {
  let baseline: ReturnType<typeof readHostPresetFile> = {};
  let draft = baseline;
  let preset = initial ?? '';
  let menuIndex = 0, candidateIndex = 0, reviewOffset = 0;
  let item: Item | undefined;
  let reviewing = false;
  let fatal = '';
  let note = '', noteTone: Tone = 'label';
  let applied: string[] = [];
  const say = (s: string, tone: Tone = 'label') => { note = s; noteTone = tone; };
  const fail = (e: unknown) => say(message(e), 'crit');
  const safely = (fn: () => void) => { try { fn(); } catch (e) { fail(e); } };
  const dialog = (fn: DeviceAction): DeviceAction => async () => { try { return await fn(); } catch (e) { fail(e); } };
  const changes = () => presetChanges(baseline, draft);
  const names = () => hostPresetLayout(draft).names;
  let cached: { draft: typeof draft; preset: string; layout: NonNullable<ReturnType<typeof hostPresetLayout>['layout']> } | undefined;
  const layout = () => {
    if (cached?.draft !== draft || cached.preset !== preset) cached = { draft, preset, layout: hostPresetLayout(draft, preset).layout! };
    return cached.layout;
  };
  const entries = () => [
    ...Object.keys(layout().slots).map(name => ({ kind: 'slot' as const, name })),
    ...Object.keys(layout().roles).filter(name => !!layout().roles[name]).map(name => ({ kind: 'role' as const, name })),
  ];
  const choose = (name: string) => { preset = name; menuIndex = candidateIndex = 0; item = undefined; say(''); };
  try {
    baseline = draft = readHostPresetFile();
    const choices = names();
    const fallback = hostPreset();
    choose(initial && choices.includes(initial) ? initial : fallback && choices.includes(fallback) ? fallback : choices[0]);
    if (initial && initial !== preset) say(`${initial} is not a device preset. Use /team preset show ${initial} --text to inspect repository presets.`, 'warn');
  } catch (e) { fatal = message(e); }

  const selectedRole = () => item?.kind === 'role' ? layout().roles[item.name] : undefined;
  const selectedModels = (): string[] => {
    if (item?.kind === 'slot') {
      const list = layout().slots[item.name];
      return Array.isArray(list) ? list : [];
    }
    const role = selectedRole();
    return role?.runtime !== 'acp:agy' && role ? roleCandidates(role, layout().slots) : [];
  };
  const changeModels = (models: string[]) => {
    const selected = item!;
    draft = editHostPresets(draft, selected.kind === 'slot' ? { preset, slot: selected.name, models }
      : { preset, role: selected.name, route: { models } });
    say('');
  };
  const pickModel = dialog(async () => {
    const models = selectedModels();
    const aliases = Object.entries(hostPresetLayout(draft).models);
    const options = new Map<string, string>(aliases.map(([alias, id]) => [`${alias}  (${id})`, alias]));
    const ids = [...new Set([...(ctx.modelRegistry.getAll?.() ?? []).filter(model => model.provider !== 'team').map(model => `${model.provider}/${model.id}`),
      ...models.filter(model => typeof model === 'string' && model.includes('/')).map(getId)])].sort();
    for (const id of ids) options.set(id, id);
    const picked = await ctx.ui.select(`Add model candidate to ${item!.name}`, [...options.keys()]);
    if (!picked) return;
    const level = await ctx.ui.select('Candidate effort', [...levels]);
    if (!level) return;
    const model = `${options.get(picked)}:${level}`;
    if (models.includes(model)) { say(`${model} is already in the list.`, 'warn'); return; }
    changeModels([...models, model]);
    candidateIndex = models.length;
  });
  const pickAgy = dialog(async () => {
    const role = selectedRole();
    if (!role) return;
    // These restrictions also run in the standard catalog validator on the complete draft.
    if (item!.name === 'orchestrator' || role.readOnly || role.mcp !== undefined) {
      throw new Error('acp:agy requires a writable member role without mcp.');
    }
    const model = await ctx.ui.input('agy model ID (blank keeps the current setting or uses the default)', role.agyModel ?? '');
    if (model === undefined) return;
    const keep = 'Keep current or use the default';
    const effort = await ctx.ui.select('agy effort', [keep, ...agyEfforts]);
    if (!effort) return;
    draft = editHostPresets(draft, { preset, role: item!.name, route: { runtime: 'acp:agy',
      agyModel: model.trim() || role.agyModel, effort: effort === keep ? role.effort : effort as Role['effort'] } });
    say('');
  });
  const pickPreset = dialog(async () => {
    const name = await ctx.ui.select('Device preset', names());
    if (name) choose(name);
  });
  const createPreset = dialog(async () => {
    const base = await ctx.ui.select('Extend an existing device preset', [preset, ...names().filter(name => name !== preset)]);
    if (!base) return;
    const name = (await ctx.ui.input(`New preset name (extends ${base})`))?.trim();
    if (!name) return;
    draft = editHostPresets(draft, { create: name, base });
    choose(name);
  });
  const makeDefault = dialog(async () => {
    const old = hostPreset();
    if (old === preset) { say(`${preset} is already the device default.`); return; }
    const validate = () => {
      // A default names a preset that will exist for sessions in any repository, not a draft or repo-only preset.
      const current = presetCatalog(undefined);
      if (!Object.hasOwn(current.presets, preset)) throw unknownPreset(cwd, preset, current);
      const effective = presetCatalog(cwd);
      if (!Object.hasOwn(effective.presets, preset)) throw unknownPreset(cwd, preset, effective);
    };
    validate();
    if (!await ctx.ui.confirm('Change the device default?', `${old ?? '(none)'} → ${preset}\n${defaultScope}`)) return;
    if (hostPreset() !== old) throw new Error('The device default changed on disk. Review it again.');
    validate();
    setHostPreset(preset);
    applied = [defaultScope, 'Team starts without a preset also use this default.'];
    say(`Device default set to ${preset}.`, 'good');
  });
  const discard = dialog(async () => {
    if (fatal || !changes().length || await ctx.ui.confirm('Leave preset settings?', 'Discard unsaved device preset changes?')) return 'close';
  });
  const preview = () => {
    if (!changes().length) { say('No preset changes to save.'); return; }
    validateHostPresetEdit(baseline, draft, cwd);
    reviewing = true;
    reviewOffset = 0;
    say('');
  };
  const save = () => {
    saveHostPresetFile(baseline, draft, cwd);
    baseline = draft;
    reviewing = false;
    applied = presetSaveScope;
    say('Device presets saved.', 'good');
  };
  const rowFor = (i: number, selected: number, label: string, value: string, source?: boolean): Line => ({
    left: [[i === selected ? '▌ ' : '  ', 'title'], [oneLine(label), i === selected ? 'name' : 'label', i === selected],
      ...(source === undefined ? [] : [[`  ${hostOrDefault(source)}`, source ? 'warn' : 'dim'] as Segment]), ['  '], [oneLine(value), 'label']],
  });
  function render(width: number, height: number) {
    const fit = (text: string, tone: Tone = 'label') => wrap(oneLine(text), Math.max(1, width - 4)).map(s => line(s, tone));
    if (fatal) return { body: fit(fatal, 'crit').slice(0, height), keys: ['Tab: tab', 'Esc: close'] };
    const changeList = changes();
    const heading = line(`${preset}  ${hostPreset() === preset ? '(device default)' : ''}  ${changeList.length ? '· unsaved changes' : ''}`, 'title');
    const display = (list: Line[], selected: number, room: number) => {
      const start = Math.max(0, Math.min(selected - room + 1, list.length - room));
      return list.slice(start, start + room);
    };
    if (reviewing) {
      const write = (value: unknown) => value === undefined ? '(inherited/absent)' : JSON.stringify(value);
      const summary = changeList.flatMap(({ path, before, after }) => [line(path.slice(1).join(' · '), 'name'),
        ...fit(`− ${write(before)}`, 'label'), ...fit(`+ ${write(after)}`, 'warn')]);
      const room = Math.max(1, height - 3);
      const at = reviewOffset = Math.min(reviewOffset, Math.max(0, summary.length - room));
      return { body: [line('Review changes to device presets · Enter saves', 'title'), ...summary.slice(at, at + room),
        line(`${at + 1}–${Math.min(at + room, summary.length)} / ${summary.length} lines`, 'dim'), ...fit(note, noteTone).slice(0, 1)],
        keys: ['↑↓: review', 'Enter: save', 'Esc: cancel', 'Tab: tab'] };
    }
    const notices = [...(note ? fit(note, noteTone) : []), ...applied.flatMap(text => fit(text))].slice(0, Math.max(1, Math.floor(height / 2)));
    const room = Math.max(1, height - 4 - notices.length);
    if (item) {
      const role = selectedRole();
      const models = selectedModels();
      const source = item.kind === 'role' ? layout().roleSources.has(item.name) : layout().slotSources.has(item.name);
      const rows = models.map((model, i) => rowFor(i, candidateIndex, `${i + 1}. ${String(model)}`, ''));
      const detail = role?.runtime === 'acp:agy' ? `acp:agy  ${role.agyModel ?? '(default model)'}  ${role.effort ?? '(default effort)'}` : '';
      return { body: [heading, line(`${item.kind} ${item.name}  ${hostOrDefault(source)}`, source ? 'warn' : 'dim'),
        ...(detail ? [line(detail, 'name')] : rows.length ? display(rows, candidateIndex, room) : [line('No candidates.', 'warn')]),
        ...notices], keys: ['↑↓: candidate', '+/-: add/remove', 'Shift-↑↓: move', '←→: effort',
          ...(item.kind === 'role' ? ['a: agy', 'r: inherit'] : []), 's: review', 'Esc: back', 'Tab: tab'] };
    }
    let rows: Line[] = [];
    let problem = '';
    try {
      const data = layout();
      rows = entries().map((entry, i) => {
        if (entry.kind === 'slot') {
          const value = data.slots[entry.name];
          return rowFor(i, menuIndex, `slot ${entry.name}`, Array.isArray(value) ? value.join(' → ') : '(invalid candidate list)', data.slotSources.has(entry.name));
        }
        const role = data.roles[entry.name]!;
        const value = role.runtime === 'acp:agy' ? ['acp:agy', role.agyModel, role.effort].filter(Boolean).join(' / ') : roleCandidates(role, data.slots).join(' → ');
        return rowFor(i, menuIndex, `role ${entry.name}`, value, data.roleSources.has(entry.name));
      });
    } catch (e) { problem = message(e); }
    return { body: [heading, line('Device layer only · repository presets can still override these settings.', 'dim'),
      ...display(rows, menuIndex, room), ...(problem ? fit(problem, 'crit').slice(0, 1) : []), ...notices],
      keys: ['↑↓: item', 'Enter: edit', 'p: preset', 'd: default', 'n: new', 's: review', 'Esc: close', 'Tab: tab'] };
  }
  function input(key: string): DeviceAction | undefined {
    if (fatal) return keyIs(key, 'escape') ? async () => 'close' : undefined;
    if (reviewing) {
      if (keyIs(key, 'escape')) reviewing = false;
      else if (keyIs(key, 'up')) reviewOffset = Math.max(0, reviewOffset - 1);
      else if (keyIs(key, 'down')) reviewOffset++;
      else if (keyIs(key, 'enter')) safely(save);
      return;
    }
    if (key === 's') { safely(preview); return; }
    if (!item) {
      if (keyIs(key, 'escape')) return discard;
      if (key === 'p') return pickPreset;
      if (key === 'd') return makeDefault;
      if (key === 'n') return createPreset;
      safely(() => {
        const list = entries();
        if (keyIs(key, 'up')) menuIndex = Math.max(0, menuIndex - 1);
        else if (keyIs(key, 'down')) menuIndex = Math.max(0, Math.min(list.length - 1, menuIndex + 1));
        else if (keyIs(key, 'enter')) { item = list[menuIndex]; candidateIndex = 0; }
      });
      return;
    }
    if (keyIs(key, 'escape') || keyIs(key, 'backspace')) { item = undefined; return; }
    if (key === '+' || key === '=') return pickModel;
    if (key === 'a' && item.kind === 'role') return pickAgy;
    safely(() => {
      const models = [...selectedModels()];
      const i = candidateIndex;
      if (key === 'r' && item!.kind === 'role') {
        const next = editHostPresets(draft, { preset, role: item!.name, route: null });
        say(next === draft ? 'No local override for this role.' : 'Role route now inherits its defaults.');
        draft = next;
        candidateIndex = 0;
      } else if (keyIs(key, 'up')) candidateIndex = Math.max(0, i - 1);
      else if (keyIs(key, 'down')) candidateIndex = Math.max(0, Math.min(models.length - 1, i + 1));
      else if (i < models.length && key === '-') {
        models.splice(i, 1);
        changeModels(models);
        candidateIndex = Math.max(0, Math.min(i, models.length - 1));
      } else if (i < models.length && (keyIs(key, 'shift+up') || keyIs(key, 'shift+down'))) {
        const to = i + (keyIs(key, 'shift+up') ? -1 : 1);
        if (to >= 0 && to < models.length) {
          [models[i], models[to]] = [models[to], models[i]];
          changeModels(models);
          candidateIndex = to;
        }
      } else if (typeof models[i] === 'string' && (keyIs(key, 'left') || keyIs(key, 'right'))) {
        const level = levels.indexOf(getEffort(models[i]) as typeof levels[number]);
        const next = levels[Math.max(0, Math.min(levels.length - 1, level + (keyIs(key, 'left') ? -1 : 1)))];
        const candidate = `${getId(models[i])}:${next}`;
        if (models[i] !== candidate) {
          if (models.includes(candidate)) { say(`${candidate} is already in the list.`, 'warn'); return; }
          models[i] = candidate;
          changeModels(models);
        }
      }
    });
  }
  return { render, input, discard };
}
