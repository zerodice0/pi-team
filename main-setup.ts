import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { checkpointLimits } from './checkpoint.ts';
import { decisionConfig, external } from './decision-store.ts';
import { mainConfigPath, readJson, updateMainConfig, type MainConfigObject } from './registry.ts';
import { validateRetroHosts } from './retro-hosts.ts';
import { agyDefaultWarning } from './presets.ts';
import { AGY_OFF, MEMBER_CACHE_ENV } from './runtime/index.ts';

export const setupCommand = '/team setup';
export const setupHostOnly = `${setupCommand}은 이 호스트 전체에 적용되는 설정입니다. 팀장이나 구성원 세션이 아니라 메인 세션에서 실행하세요.`;

export interface SetupOptions {
  /** The settings file; tests point it at a temporary directory. */
  path?: string;
  presetNames(): string[];
  agyReason?(): string | undefined;
  agyNeeded?(preset: string): string[];
  /** Runs the decision page access setup. Left out when this session cannot run it. */
  decisionSetup?(ctx: ExtensionContext): Promise<void>;
}

const cacheValues = ['long', 'short', 'none'];
const unset = '지정 안 함';
const none = '없음';
const back = '← 뒤로';
const close = '닫기';
const cacheKeys = [
  { key: 'cacheRetention', name: '메인 세션' },
  { key: 'memberCacheRetention', name: '구성원' },
] as const;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

// Each reader turns the stored value into a short line for the menu; a value the extension would reject
// is shown as invalid instead of hiding the problem.
const invalid = '올바르지 않은 값';
function presetLabel(config: MainConfigObject) {
  return typeof config.preset === 'string' && config.preset ? config.preset : none;
}
// What a cache key shows. Without memberCacheRetention, a valid cacheRetention makes members use short (see cache.ts).
function cacheValue(config: MainConfigObject, key: (typeof cacheKeys)[number]['key']) {
  const value = key === 'memberCacheRetention' ? config.memberCacheRetention ?? config.subagentCacheRetention : config[key];
  if (value === undefined) return key === 'memberCacheRetention' && cacheValues.includes(config.cacheRetention as string) ? `${unset} (cacheRetention이 있어 short)` : unset;
  return cacheValues.includes(value as string) ? String(value) : invalid;
}
function cacheLabel(config: MainConfigObject) {
  return cacheKeys.map(({ key, name }) => `${name} ${cacheValue(config, key)}`).join(', ');
}
const agyItem = 'Antigravity(agy) 역할';
function agyLabel(config: MainConfigObject, reason?: () => string | undefined) {
  if (config.agy === false) return '끔';
  if (config.agy !== undefined && typeof config.agy !== 'boolean') return invalid;
  const why = reason?.();
  return why ? `켬 (사용할 수 없음: ${why})` : '켬';
}
function retroLabel(config: MainConfigObject) {
  try { return validateRetroHosts(config.retroHosts).join(', ') || none; } catch { return invalid; }
}
function checkpointLabel(config: MainConfigObject) {
  try {
    const limits = checkpointLimits(config.checkpoint);
    if (!limits) return '끔';
    return `${config.checkpoint === undefined ? '기본값, ' : ''}비용 $${limits.cost}, 압축 ${limits.compactions}회`;
  } catch { return invalid; }
}
function decisionLabel(config: MainConfigObject) {
  try {
    const value = decisionConfig(config.decisionPages);
    if (external(value)) return '외부 게시 명령';
    if (value.publicUrl) return `공개 주소 ${value.publicUrl}`;
    return `${value.bind}:${value.port}`;
  } catch { return invalid; }
}

const embeddingGuide = '임베딩 검색: 제공 확장에서 /embedding setup을 실행하세요.';

function readConfig(path: string): MainConfigObject {
  const config = readJson<unknown>(path);
  if (config === undefined) return {};
  if (!isRecord(config)) throw new Error('main.json은 JSON 객체여야 합니다.');
  return config;
}
const lines = (config: MainConfigObject, agyReason?: SetupOptions['agyReason']) => [
  ['기본 preset', presetLabel(config)],
  ['캐시 보존', cacheLabel(config)],
  [agyItem, agyLabel(config, agyReason)],
  ['회고 호스트', retroLabel(config)],
  ['장기 실행 알림', checkpointLabel(config)],
  ['결정 페이지', decisionLabel(config)],
];
/** The current values and how to change them, for sessions without a screen. */
export function setupSummary(path = mainConfigPath, agyReason?: SetupOptions['agyReason']) {
  let config: MainConfigObject;
  try { config = readConfig(path); } catch (e) { return `${path}를 읽을 수 없습니다: ${message(e)}`; }
  return [`pi-team 호스트 설정 (${path})`, ...lines(config, agyReason).map(([name, value]) => `- ${name}: ${value}`), `- ${embeddingGuide}`,
    `값을 바꾸려면 대화형 메인 세션에서 ${setupCommand}을 실행하세요.`].join('\n');
}

/**
 * What `/team setup` does in a given session. Returns text to print, or nothing once the menu has run.
 * A team lead gets an explanation, a session without a screen gets the current values.
 */
export async function setupVerb(ctx: ExtensionContext, options: SetupOptions & { lead: boolean }): Promise<string | undefined> {
  if (options.lead) return setupHostOnly;
  if (!ctx.hasUI) return setupSummary(options.path, options.agyReason);
  await runSetup(ctx, options);
}

/** The settings menu of a main session: pick an item, edit it, and come back to the list until it is closed. */
export async function runSetup(ctx: ExtensionContext, options: SetupOptions) {
  const path = options.path ?? mainConfigPath;
  const { ui } = ctx;
  const notify = (text: string, kind: 'info' | 'warning' | 'error' = 'info') => ui.notify(text, kind);
  // Saving is the only place that writes; a rejected value or an unreadable file is reported and nothing changes.
  const save = (change: (config: MainConfigObject) => void, validate: (config: MainConfigObject) => void, done: string) => {
    try { updateMainConfig(config => { change(config); }, validate, path); }
    catch (e) { notify(`저장하지 못했습니다: ${message(e)}`, 'error'); return false; }
    notify(done);
    return true;
  };
  const current = () => readConfig(path);
  // Asks until the answer passes `check` or the user cancels, so a typo keeps the user on the same item.
  async function ask<T>(title: string, placeholder: string, check: (text: string) => T): Promise<T | undefined> {
    for (;;) {
      const text = await ui.input(title, placeholder);
      if (text === undefined) return;
      try { return check(text); } catch (e) { notify(message(e), 'warning'); }
    }
  }

  function warnDefault(preset: unknown, config: MainConfigObject) {
    if (typeof preset !== 'string') return;
    const needed = options.agyNeeded?.(preset) ?? [];
    const reason = needed.length ? config.agy === false ? AGY_OFF : options.agyReason?.() : undefined;
    if (reason) notify(agyDefaultWarning(preset, needed, reason), 'warning');
  }

  async function editAgy() {
    const choice = await ui.select(`${agyItem} (현재: ${agyLabel(current(), options.agyReason)})`, ['켜기', '끄기', back]);
    if (choice !== '켜기' && choice !== '끄기') return;
    const off = choice === '끄기';
    if (save(c => { if (off) c.agy = false; else delete c.agy; }, c => {
      if (c.agy !== undefined && typeof c.agy !== 'boolean') throw new Error('agy는 true 또는 false여야 합니다.');
    }, `${agyItem}을 ${off ? '껐습니다' : '켰습니다'}. 새 팀 시작, /team main에서 preset 선택, member_run과 member_resume에 바로 적용됩니다. 세션의 역할 안내는 /reload나 새 세션부터 바뀝니다.${off ? ' 이미 실행 중인 agy 구성원은 계속 실행되며, 상태 조회·대기·중지는 그대로 할 수 있지만 member_resume으로 재개할 수는 없습니다.' : ''}`)) {
      const config = current();
      if (off) warnDefault(config.preset, config);
    }
  }

  async function editPreset() {
    const config = current();
    const names = options.presetNames();
    const clear = '기본 preset 지우기';
    const choice = await ui.select(`기본 preset (현재: ${presetLabel(config)})`, [...names, clear, back]);
    if (choice === undefined || choice === back) return;
    if (choice === clear) {
      save(c => { delete c.preset; }, () => {}, '기본 preset을 지웠습니다. preset 없이 시작하는 /team start와 team_start에는 바로 적용되어 기본값이 없다는 안내가 나오고, 메인 모드는 새로 시작하는 세션부터 적용됩니다.');
      return;
    }
    if (!names.includes(choice)) return;
    if (save(c => { c.preset = choice; }, c => { if (c.preset !== undefined && (typeof c.preset !== 'string' || !names.includes(c.preset))) throw new Error('알 수 없는 preset입니다.'); },
      `기본 preset을 ${choice}(으)로 저장했습니다. preset 없이 시작하는 /team start와 team_start에는 바로 적용되고, 메인 모드는 새로 시작하는 세션부터 적용됩니다.`)) warnDefault(choice, current());
  }

  async function editCache() {
    for (;;) {
      const config = current();
      const rows = cacheKeys.map(({ key, name }) => `${name}: ${cacheValue(config, key)}`);
      const picked = await ui.select('캐시 보존', [...rows, back]);
      const index = picked === undefined ? -1 : rows.indexOf(picked);
      if (index < 0) return;
      const { key, name } = cacheKeys[index];
      const choice = await ui.select(`${name} 캐시 보존 (현재: ${rows[index].split(': ')[1]})`, [...cacheValues, unset, back]);
      if (choice === undefined || choice === back) continue;
      const value = choice === unset ? undefined : choice;
      if (value !== undefined && !cacheValues.includes(value)) continue;
      // Say what members get after this save when that comes from cacheRetention rather than the named value.
      const after = { ...config };
      if (value === undefined) delete after[key]; else after[key] = value;
      if (key === 'memberCacheRetention') delete after.subagentCacheRetention;
      const inherited = after.memberCacheRetention === undefined && cacheValues.includes(after.cacheRetention as string) ? ' 구성원 값은 지정하지 않았지만 cacheRetention이 있어 구성원은 short를 씁니다.' : '';
      save(c => { if (value === undefined) delete c[key]; else c[key] = value; if (key === 'memberCacheRetention') delete c.subagentCacheRetention; },
        c => { if (c[key] !== undefined && !cacheValues.includes(c[key] as string)) throw new Error(`${key}는 long, short, none 중 하나여야 합니다.`); },
        `${name} 캐시 보존을 ${value ?? unset}(으)로 저장했습니다. 새로 시작하는 세션부터 적용됩니다.${inherited} 셸에 ${key === 'cacheRetention' ? 'PI_CACHE_RETENTION' : MEMBER_CACHE_ENV}이 지정되어 있으면 그 값이 우선합니다.`);
    }
  }

  async function editRetroHosts() {
    const config = current();
    const hosts = await ask(`회고 호스트 (현재: ${retroLabel(config)})\n쉼표나 공백으로 구분해 SSH 대상을 입력하세요. 비워 두고 확인하면 목록을 지웁니다.`, 'review-box, reader@other-box', text => {
      const list = text.split(/[\s,]+/).filter(Boolean);
      try { return validateRetroHosts(list); } catch (e) { throw new Error(`입력을 저장하지 않았습니다. ${message(e)}`); }
    });
    if (hosts === undefined) return;
    save(c => { if (hosts.length) c.retroHosts = hosts; else delete c.retroHosts; }, c => { validateRetroHosts(c.retroHosts); },
      `${hosts.length ? `회고 호스트를 ${hosts.join(', ')}(으)로 저장했습니다.` : '회고 호스트를 지웠습니다.'} /team retro --hosts를 실행할 때만 읽으므로 그 다음 실행부터 적용됩니다.`);
  }

  async function editCheckpoint() {
    const config = current();
    const off = '끄기', defaults = '기본값 사용 (비용 $20, 압축 5회)', custom = '직접 입력';
    // A stored value the extension rejects must not block repairing it, so it counts as no current limits.
    let stored: ReturnType<typeof checkpointLimits> | undefined, storedInvalid = false;
    try { stored = checkpointLimits(config.checkpoint); } catch { storedInvalid = true; }
    const choice = await ui.select(`장기 실행 알림 (현재: ${checkpointLabel(config)})`, [off, defaults, custom, back]);
    const applied = '구성원 세션을 새로 시작하거나 재개할 때 읽으므로 그때부터 적용됩니다. 이미 실행 중인 세션은 이전 값을 씁니다.';
    const check = (c: MainConfigObject) => { checkpointLimits(c.checkpoint); };
    if (choice === off) save(c => { c.checkpoint = false; }, check, `장기 실행 알림을 껐습니다. ${applied}`);
    else if (choice === defaults) save(c => { delete c.checkpoint; }, check, `장기 실행 알림을 기본값으로 되돌렸습니다. ${applied}`);
    else if (choice === custom) {
      const limits = stored || undefined;
      if (storedInvalid) notify('저장된 장기 실행 알림 값이 올바르지 않아 기본값에서 시작합니다. 새 값을 입력하면 고쳐집니다.', 'warning');
      const cost = await ask('알림을 보낼 비용 간격(달러, 0보다 큰 숫자)', String(limits?.cost ?? 20), text => {
        const value = Number(text.trim());
        if (!text.trim()) throw new Error('비용을 입력하세요.');
        try { checkpointLimits({ cost: value }); } catch { throw new Error('비용은 0보다 큰 숫자여야 합니다.'); }
        return value;
      });
      if (cost === undefined) return;
      const compactions = await ask('알림을 보낼 압축 횟수 간격(0보다 큰 정수)', String(limits?.compactions ?? 5), text => {
        const value = Number(text.trim());
        if (!text.trim()) throw new Error('압축 횟수를 입력하세요.');
        try { checkpointLimits({ compactions: value }); } catch { throw new Error('압축 횟수는 0보다 큰 정수여야 합니다.'); }
        return value;
      });
      if (compactions === undefined) return;
      save(c => { c.checkpoint = { cost, compactions }; }, check, `장기 실행 알림을 비용 $${cost}, 압축 ${compactions}회로 저장했습니다. ${applied}`);
    }
  }

  async function editDecisionPages() {
    if (!options.decisionSetup) return notify(`이 세션에서는 결정 페이지 설정을 열 수 없습니다. 대신 /team decision setup을 실행하세요.`, 'warning');
    await options.decisionSetup(ctx);
  }

  // The menu entries in display order.
  const items: { name: string; value(config: MainConfigObject): string; edit(): Promise<unknown> }[] = [
    { name: '기본 preset', value: presetLabel, edit: editPreset },
    { name: '캐시 보존', value: cacheLabel, edit: editCache },
    { name: agyItem, value: c => agyLabel(c, options.agyReason), edit: editAgy },
    { name: '회고 호스트', value: retroLabel, edit: editRetroHosts },
    { name: '장기 실행 알림', value: checkpointLabel, edit: editCheckpoint },
    { name: '결정 페이지', value: decisionLabel, edit: editDecisionPages },
  ];
  for (;;) {
    let labels: string[];
    try { const config = current(); labels = items.map(item => `${item.name}: ${item.value(config)}`); }
    catch (e) { return notify(`${path}를 읽을 수 없습니다: ${message(e)} 파일을 고친 뒤 다시 실행하세요.`, 'error'); }
    const choice = await ui.select('pi-team 설정', [...labels, embeddingGuide, close]);
    if (choice === embeddingGuide) continue;
    const index = choice === undefined ? -1 : labels.indexOf(choice);
    if (index < 0) return;
    try { await items[index].edit(); }
    catch (e) { notify(`설정을 처리하지 못했습니다: ${message(e)}`, 'error'); }
  }
}
