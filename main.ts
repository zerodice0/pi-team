import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import { readFileSync, readlinkSync, readdirSync, rmSync, statSync } from 'node:fs';
import { authGaps, candidates, imageDisabled, mainAgentName, recordCooldown, roleAgent, unknownPreset, type Presets } from './presets.ts';
import { getTeam, hostPreset, isLive, members, pidLive, readJson, remove, root, setHostPreset, setMainDisplaySession, teamDir, teamTitle, writeJson, type Participant } from './registry.ts';
import { mailboxReceiver } from './mailbox.ts';
import { findMainTeam, mainRecord, mainTeamId, pruneMainTeams, refreshMainTeamName } from './main-team.ts';
import { paneAlias } from './requests.ts';
import { participant } from './participant.ts';
import { readOverrides, routeTable, scopePath } from './overrides.ts';
import type { RouteTarget } from './routing.ts';
import { addedConditions, routingGuide } from './lifecycle.ts';
import { repoSkills } from './skills.ts';
import { runHasSession } from './subagents.ts';

// Main mode: the main session runs on a preset's orchestrator as a fixed physical model (so the
// thinking level, cache warming and cache stay as usual) and can delegate to that preset's roles
// as pi-team.<role> agents, which route through team/<preset>.<role> in the child.
interface Registration { dispose(): void }
const entryType = 'pi-team-main';
const overflow = /context(?:[ _-]window| length)|too long|maximum context|prompt is too long/i;
// pi-subagents' toolActivation "auto" shows only its subagents_enable loader, whose description
// says not to delegate unless the user asks. Turning main mode on is that request, so main mode
// keeps subagent (and the tools pi-subagents declares with it) active.
const delegationTools = ['subagent', 'subagent_supervisor', 'bg_wait', 'team_peers', 'team_send'];

interface LaunchReservation { counts: Map<string, number>; runId?: string; dir?: string }
export function occupiedSlots(role: string, rows: readonly Pick<Participant, 'role' | 'sessionFile' | 'key' | 'pid' | 'state'>[],
  reservations: readonly LaunchReservation[], live = isLive) {
  const registered = rows.filter(r => r.role === role);
  return registered.filter(live).length + reservations.reduce((sum, launch) => {
    const matched = launch.runId ? registered.filter(r => runHasSession(launch.runId!, r.sessionFile)).length : 0;
    return sum + Math.max(0, (launch.counts.get(role) ?? 0) - matched);
  }, 0);
}
type AsyncRunStatus = { status?: string; pid?: number; bootId?: string; pidNamespaceScope?: string };
export function reservationActive(status: AsyncRunStatus | undefined, probe: (pid: number) => boolean,
  local: { bootId?: string; pidNamespaceScope?: string } = {}) {
  if (!status) return true; // Startup can precede the first readable status file.
  if (status.status && status.status !== 'running' && status.status !== 'queued') return false;
  if (status.pidNamespaceScope && status.pidNamespaceScope !== local.pidNamespaceScope) return true;
  if (status.bootId && local.bootId && status.bootId !== local.bootId) return false;
  return !status.pid || probe(status.pid);
}
const linuxText = (read: () => string) => { try { return read().trim(); } catch { return undefined; } };
const localRunScope = process.platform === 'linux' ? {
  pidNamespaceScope: linuxText(() => readlinkSync('/proc/self/ns/pid')),
  bootId: linuxText(() => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8')),
} : {};
const runnerLive = (pid: number) => {
  if (!pidLive(pid)) return false;
  const stat = process.platform === 'linux' ? linuxText(() => readFileSync(`/proc/${pid}/stat`, 'utf8')) : undefined;
  return !stat || stat[stat.lastIndexOf(')') + 2] !== 'Z';
};

// After the session model's request finally failed, offer the next candidate from models() and wait
// for the user. Shared by main mode and team leads, which both run on a fixed physical model: an
// automatic switch would resend the whole conversation at full input price without asking.
export function fallbackOffer(pi: ExtensionAPI, models: (ctx: ExtensionContext) => string[] | undefined, who: string) {
  const asked = new Set<number>();
  return async (ctx: ExtensionContext) => {
    const branch = ctx.sessionManager.getBranch();
    type Reply = { role: string; stopReason?: string; errorMessage?: string; provider?: string; model?: string; timestamp?: number };
    let last: Reply | undefined;
    for (let i = branch.length - 1; i >= 0 && !last; i--) {
      const entry = branch[i] as { type: string; message?: Reply };
      if (entry.type === 'message' && entry.message?.role === 'assistant') last = entry.message;
    }
    if (!last || last.stopReason !== 'error' || last.timestamp === undefined || asked.has(last.timestamp)) return;
    const chain = models(ctx);
    if (!chain) return;
    asked.add(last.timestamp);
    const failed = `${last.provider}/${last.model}`;
    const error = last.errorMessage ?? '';
    const cooled = recordCooldown(failed, error);
    if (!cooled && overflow.test(error)) return; // another model would not help
    const now = Date.now();
    const next = candidates(chain, ctx.modelRegistry).filter(c => c.key !== failed)
      .sort((a, b) => Number(a.until > now) - Number(b.until > now) || a.index - b.index)[0];
    if (!next) {
      ctx.ui.notify(`pi-team: ${who} ${failed} failed${cooled ? ` (${cooled.reason})` : ''}; no other signed-in orchestrator candidate.`, 'warning');
      return;
    }
    const yes = `Switch to ${next.key}:${next.level}`;
    const choice = await ctx.ui.select(
      `${who[0].toUpperCase()}${who.slice(1)} ${failed} failed${cooled ? ` (${cooled.reason})` : ''}: ${error.slice(0, 160)}\nSwitching loses the prompt cache: the next request sends the whole conversation again at full input price.`,
      [yes, `Stay on ${failed}`]);
    if (choice !== yes) return;
    if (!await pi.setModel(next.model)) { ctx.ui.notify(`pi-team: cannot switch to ${next.key}.`, 'error'); return; }
    pi.setThinkingLevel(next.level);
    ctx.ui.notify(`pi-team: ${who} is now ${next.key}:${next.level}. Send your message again, or "continue".`, 'info');
  };
}
// Sessions that never left main mode leave their override files behind; drop ones idle for two weeks.
function pruneOverrides() {
  const dir = join(root, 'main-overrides');
  try {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (Date.now() - statSync(path).mtimeMs > 14 * 86_400_000) rmSync(path, { force: true });
    }
  } catch { /* nothing to prune */ }
}
export function mainMode(pi: ExtensionAPI, load: () => Presets, cwd: string, mailMode: (enabled: boolean) => void, refresh: () => void) {
  let preset: string | undefined;
  let roles: string[] = [];
  const lead = participant(pi, undefined, () => 'orchestrator', true, undefined, refresh);
  const owner = () => preset ? lead.owner() : undefined;
  const inbox = mailboxReceiver(pi, owner, undefined, lead.row);
  // Children inherit this, so their routers read this session's overrides (/team effort, /team model).
  let key = '';
  const setPreset = (next?: string) => {
    preset = next;
    setMainDisplaySession(next ? key : undefined);
  };
  let paneName: { ready: boolean; value?: string } | undefined;
  const active = new Map<string, Registration>();
  const unregister = () => { for (const r of active.values()) r.dispose(); active.clear(); roles = []; };
  const register = (presets: Presets, name: string) => {
    unregister();
    const repo = repoSkills(cwd);
    try {
      for (const [role, item] of Object.entries(presets[name])) {
        if (role === 'orchestrator' || (role === 'image' && imageDisabled())) continue;
        const request: { version: 1; name: string; definition: object; result?: { ok: true; registration: Registration } | { ok: false; error: Error } } = {
          version: 1, name: mainAgentName(role), definition: roleAgent(name, role, item, 'main', repo),
        };
        pi.events.emit('pi-subagents:runtime-agent-register:v1', request);
        if (!request.result) throw new Error('pi-team main mode requires the pi-subagents 0.90 runtime agent API.');
        if (!request.result.ok) throw request.result.error;
        active.set(role, request.result.registration);
        roles.push(role);
      }
    } catch (e) { unregister(); throw e; }
  };
  const presetOf = (name: string) => {
    const presets = load();
    if (!presets[name]) throw unknownPreset(cwd, name);
    return presets;
  };
  function activate(presets: Presets, name: string, ctx: ExtensionContext) {
    register(presets, name);
    try {
      const team = mainRecord(key, ctx.cwd, name, paneName?.value);
      lead.start(ctx, team, () => {
        const existing = getTeam(team.id);
        if (existing && (existing.kind !== 'main' || existing.session !== key)) throw new Error(`Team ID ${team.id} is already in use.`);
        writeJson(join(teamDir(team.id), 'team.json'), {
          ...team, sessionName: paneName?.ready ? team.sessionName : existing?.sessionName,
          createdAt: existing?.createdAt ?? team.createdAt,
        });
      });
      setPreset(name);
      mailMode(true);
    } catch (e) { inbox.stop(); unregister(); setPreset(); mailMode(false); throw e; }
    try { inbox.start(ctx); }
    catch (e) {
      const message = `pi-team: cannot open the main team's inbox: ${String(e)}`;
      if (ctx.hasUI) ctx.ui.notify(message, 'warning'); else process.stderr.write(`${message}\n`);
    }
  }
  async function use(name: string, ctx: ExtensionContext) {
    const presets = presetOf(name);
    const ready = candidates(presets[name].orchestrator.models, ctx.modelRegistry);
    const now = Date.now();
    const pick = ready.find(c => c.until <= now) ?? ready[0];
    if (!pick) throw new Error(`No signed-in orchestrator candidate in ${name}: ${presets[name].orchestrator.models.join(', ')}.`);
    if (!await pi.setModel(pick.model)) throw new Error(`Cannot switch to ${pick.key}: no credentials.`);
    pi.setThinkingLevel(pick.level);
    activate(presets, name, ctx);
    pi.appendEntry(entryType, { preset: name });
    const gaps = authGaps(presets[name], ctx.modelRegistry);
    return [`Main mode ${name}: ${pick.key}:${pick.level}${pick.index ? ' (first choice unavailable)' : ''}. Delegate with pi-team.<role>.`,
      ...(gaps.length ? [`Not on their first choice here: ${gaps.join(', ')}.`] : []), table(presets, ctx)].join('\n');
  }
  // Where each role routes now; the orchestrator line shows the main model itself.
  function table(presets: Presets, ctx: ExtensionContext) {
    if (!preset || !presets[preset]) return '';
    return routeTable(presets[preset], ctx.modelRegistry, readOverrides({ main: key }),
      { role: 'orchestrator', model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined, level: pi.getThinkingLevel() });
  }
  function off() {
    unregister();
    try { remove(scopePath({ main: key })); } catch { /* nothing to drop */ }
    if (preset) pi.appendEntry(entryType, { preset: null });
    setPreset();
    try { inbox.stop(); }
    finally { mailMode(false); lead.stop(); }
  }
  // Offer the next orchestrator candidate after the main model's request finally failed.
  const offerFallback = fallbackOffer(pi, () => preset ? load()[preset]?.orchestrator.models : undefined, 'main model');
  // Team member agents need their team's child extension and worktree; from here they only fail.
  const teamOnly = (agent: string, presets: Presets) => Object.entries(presets).some(([p, rs]) => Object.keys(rs).some(r => agent === `pi-team.${p}-${r}`));

  pi.on('session_start', async (event, ctx) => {
    key = ctx.sessionManager.getSessionId();
    process.env.PI_TEAM_MAIN_KEY = key;
    const lookup: NonNullable<typeof paneName> = { ready: false };
    paneName = lookup;
    // Start the bounded query once, but don't wait for Herdr before restoring or drawing the team.
    void paneAlias().then(value => {
      if (paneName !== lookup) return;
      lookup.value = value;
      lookup.ready = true;
      const id = owner()?.team;
      const claim = lead.row();
      if (id && claim && refreshMainTeamName(id, claim, value)) refresh();
    }).catch(() => { /* A display name must not prevent main mode from starting. */ });
    pruneOverrides();
    let saved: string | null | undefined;
    for (const entry of ctx.sessionManager.getBranch() as { type: string; customType?: string; data?: { preset?: string | null } }[]) {
      if (entry.type === 'custom' && entry.customType === entryType) saved = entry.data?.preset ?? null;
    }
    const notify = (message: string, kind: 'info' | 'warning') => { if (ctx.hasUI) ctx.ui.notify(message, kind); else process.stderr.write(`${message}\n`); };
    try {
      if (saved) activate(presetOf(saved), saved, ctx); // the session restores its own model
      else if (saved !== null && (event.reason === 'startup' || event.reason === 'new')) {
        const host = hostPreset();
        if (host && !process.argv.some(a => a === '--model' || a.startsWith('--model='))) notify(await use(host, ctx), 'info');
      }
    } catch (e) { notify(`pi-team main mode: ${e instanceof Error ? e.message : String(e)}`, 'warning'); }
    try { pruneMainTeams(key); }
    catch (e) { notify(`pi-team: could not prune old main teams: ${String(e)}`, 'warning'); }
  });
  pi.on('session_shutdown', () => { paneName = undefined; unregister(); setPreset(); mailMode(false); });
  pi.on('agent_settled', (_event, ctx) => {
    if (preset && ctx.hasUI) void offerFallback(ctx).catch(e => ctx.ui.notify(`pi-team: ${String(e)}`, 'warning'));
  });
  pi.on('before_agent_start', event => {
    if (!preset || !roles.length) return;
    const registered = new Set(pi.getAllTools().map(t => t.name));
    const missing = delegationTools.filter(t => registered.has(t) && !pi.getActiveTools().includes(t));
    if (missing.length) {
      pi.setActiveTools([...pi.getActiveTools(), ...missing]);
      const selected = event.systemPromptOptions.selectedTools;
      if (selected) for (const t of missing) if (!selected.includes(t)) selected.push(t);
    }
    const presets = load();
    event.systemPromptOptions.sections['pi-team-main'] = [
      `pi-team main mode (${preset}): you work with the user directly and lead these agents through the subagent tool; each runs that role's preset model. The user turned this mode on, which authorizes delegating to them without asking each time:`,
      ...roles.map(r => `- ${mainAgentName(r)}${presets[preset!]?.[r]?.description ? `: ${presets[preset!][r].description}` : ''}`),
      [
        'Balance doing and delegating:',
        '- Do it yourself when it is quick: answering from what you already know, reading one or two known files, a small edit, a single command.',
        '- Delegate when work spans several steps or files: investigation across code, docs or logs; implementation with builds and tests; review of changes; browser or image checks. Run independent pieces in parallel, and keep your own context for talking with the user.',
        '- When the goal is unclear, ask the user before delegating.',
      ].join('\n'),
      addedConditions,
      routingGuide(presets, preset, 'pi-team.'),
      'Use team_peers to find your members and their keys, and team_send to reach them or another lead at lead@<team>. Mail arrives automatically. For completion, use the subagent tools, not mail polling.',
      'Do not pass model. Give each member a complete brief (goal, background, scope it may change, done-when checks, what to report); it cannot see this conversation. It does have this repository\'s AGENTS.md and the user\'s global rules in its own prompt, so do not copy those; and it must read a fitting skill, or say why none fits, before its first command or edit.',
    ].filter(Boolean).join('\n\n');
  });
  type Launch = { agent?: string; model?: unknown; options?: Launch; tasks?: Launch[]; chain?: (Launch & { parallel?: Launch[] })[] };
  const launching = new Map<string, LaunchReservation>();
  const background = new Map<string, LaunchReservation>();
  pi.on('tool_call', event => {
    if (event.toolName !== 'subagent') return;
    const input = event.input as Launch & { action?: string };
    const array = <T>(value: T[] | undefined): T[] => Array.isArray(value) ? value : [];
    const groups = [
      [...(input.agent ? [input] : []), ...array(input.tasks ?? input.options?.tasks)],
      ...array(input.chain ?? input.options?.chain).map(step => step?.parallel ? array(step.parallel) : [step]),
    ];
    const calls = groups.flat();
    const presets = load();
    const bad = calls.find(c => typeof c?.agent === 'string' && teamOnly(c.agent, presets))?.agent;
    if (bad) return { block: true, reason: `${bad} runs only inside a pi-team team. ${preset ? `Use ${roles.map(mainAgentName).join(', ')} here.` : 'Run /team main <preset> to delegate from the main session, or start a team.'}` };
    if (!preset || input.action) return;
    const counts = new Map<string, number>();
    for (const group of groups) {
      const inGroup = new Map<string, number>();
      for (const call of group) {
        const role = roles.find(r => mainAgentName(r) === call?.agent);
        if (!role) continue;
        if (call.model !== undefined || call.options?.model !== undefined || input.options?.model !== undefined) {
          return { block: true, reason: 'Let the team role virtual model choose the physical model; do not pass model.' };
        }
        inGroup.set(role, (inGroup.get(role) ?? 0) + 1);
      }
      for (const [role, n] of inGroup) counts.set(role, Math.max(counts.get(role) ?? 0, n));
    }
    if (!counts.size) return;
    const rows = members(mainTeamId(key));
    for (const [id, pending] of background) {
      try {
        const status = pending.dir ? readJson<AsyncRunStatus>(join(pending.dir, 'status.json')) : undefined;
        if (!reservationActive(status, runnerLive, localRunScope)) background.delete(id);
      } catch { /* Keep the reservation until pi-subagents confirms completion. */ }
    }
    for (const [role, n] of counts) {
      const max = presets[preset]?.[role]?.max;
      if (!max) continue;
      const running = occupiedSlots(role, rows, [...launching.values(), ...background.values()]);
      if (running + n > max) return { block: true, reason: `${role}: ${running} running or starting, limit ${max}; cannot start ${n} more. Wait for a member to finish or choose a different role.` };
    }
    launching.set(event.toolCallId, { counts });
  });
  pi.on('tool_result', event => {
    if (event.toolName !== 'subagent') return;
    const launch = launching.get(event.toolCallId);
    launching.delete(event.toolCallId);
    const receipt = event.details as { asyncId?: string; asyncDir?: string } | undefined;
    if (launch && !event.isError && receipt?.asyncId) background.set(receipt.asyncId, { ...launch, runId: receipt.asyncId, dir: receipt.asyncDir });
  });
  pi.events.on('subagent:async-complete', raw => { const id = (raw as { runId?: string }).runId; if (id) background.delete(id); });
  pi.on('agent_settled', () => launching.clear());
  pi.on('session_shutdown', () => { launching.clear(); background.clear(); });

  return {
    preset: () => preset,
    owner,
    progress: lead.progress,
    target(cwd: string): RouteTarget | undefined {
      if (!preset) return undefined;
      const presets = load();
      const team = findMainTeam(key);
      return { scope: { main: key }, roles: presets[preset], cwd, label: team ? teamTitle(team) : `main mode ${preset}`, self: 'main' };
    },
    current(ctx: ExtensionContext) { return { model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined, level: pi.getThinkingLevel() }; },
    async command(args: string, ctx: ExtensionContext) {
      const words = args.split(/\s+/).filter(Boolean);
      const asDefault = words.includes('--default');
      const [name] = words.filter(w => w !== '--default');
      if (!name) {
        const host = hostPreset();
        return [`Main mode: ${preset ?? 'off'}. Host default: ${host ?? 'none'}.`, ...(preset ? [table(load(), ctx)] : []),
          'Usage: /team main <preset> [--default] | off [--default]; adjust with /team effort and /team model'].join('\n');
      }
      if (name === 'off') {
        off();
        if (asDefault) setHostPreset(undefined);
        return `Main mode off; the model stays as it is.${asDefault ? ' Host default cleared.' : ''}`;
      }
      const result = await use(name, ctx);
      if (asDefault) setHostPreset(name);
      return `${result}${asDefault ? `\nNew sessions on this host start in ${name} unless --model is given.` : ''}`;
    },
  };
}
