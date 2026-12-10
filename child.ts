import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import { registerMailbox, type MemberMailDelivery } from './mailbox.ts';
import { participant } from './participant.ts';
import { imageDisabled, readPresets, registerModels, reportFilesRequired, requiresSandboxedBash, reviewerBashEntry, type Presets } from './presets.ts';
import { getTeam, readJson, root, writeJson, type Team } from './registry.ts';
import { board, widget } from './board.ts';
import { trackRun } from './stats.ts';
import { memberCompaction } from './compact.ts';
import { skillGate } from './skill-gate.ts';
import { setupHostOnly } from './main-setup.ts';
import { loadAcpMemberRuntime, loadNativeRuntime, RUN_DIR_ENV } from './runtime/index.ts';

type MemberSpec = { runtime?: string; preset: string; role: string; cwd?: string; worktree?: { path: string } };
type Model = { provider: string; id: string };
const modelRole = (model?: Model) => model?.provider === 'team' ? model.id.split('.') : [];

export default async function child(pi: ExtensionAPI) {
  const id = process.env.PI_TEAM_ID;
  const team = id && getTeam(id);
  const dir = process.env[RUN_DIR_ENV];
  const spec = dir ? readJson<MemberSpec>(join(dir, 'spec.json')) : undefined;
  if (!team || (team.kind === 'main' && spec?.runtime !== 'acp:agy')) throw new Error('The pi-team member extension has no registered worktree team.');
  const presets = readPresets(team.worktree, team.id);
  if (dir && spec?.runtime === 'acp:agy') {
    const { memberRun } = await loadAcpMemberRuntime();
    let deliver: MemberMailDelivery | undefined;
    // Install the participant and mailbox hooks before starting the bridge, whose first reply can be synchronous.
    const state = teamMember(pi, team, presets, { spec, deliver: (text, id) => deliver?.(text, id) ?? false });
    const run = memberRun(pi, dir, {
      beforeStart(spec) {
        // Pi logs a failed session_start hook and continues calling the other hooks.
        if (state.owner()?.team !== spec.team) throw new Error('The ACP member could not register with its run team.');
      },
      onState: next => state.update(next),
    });
    deliver = run.deliverMail;
  } else {
    teamMember(pi, team, presets);
    await nativeRun(pi);
  }
}
// A member reports to the run folder it was started for.
export async function nativeRun(pi: ExtensionAPI) {
  if (process.env[RUN_DIR_ENV]) (await loadNativeRuntime()).memberRun(pi);
}

// Check every existing component (including the report directory) before Pi creates any missing ones.
// Do not follow links below HOME, and do not overwrite hard links or non-regular files.
function reportPath(path: unknown, cwd: string) {
  // Pi's write tool also accepts @ paths, file: URLs and Unicode spaces. Reject ambiguous spellings
  // instead of validating one path while the built-in tool normalizes it to another.
  if (typeof path !== 'string' || path === '~' || !isAbsolute(cwd) || /^(?:@|file:)/i.test(path) ||
      /[\u0000\u00a0\u2000-\u200a\u202f\u205f\u3000]/u.test(path + cwd)) return false;
  try {
    const home = homedir();
    if (process.platform === 'win32' && path.startsWith('/')) return false;
    const target = resolve(cwd, path.startsWith('~/') || (process.platform === 'win32' && path.startsWith('~\\')) ? join(home, path.slice(2)) : path);
    const base = join('.cache', 'pi-team', 'reports');
    const realHome = realpathSync(home);
    const parts = [home, realHome].map(dir => relative(join(dir, base), target))
      .find(path => path && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
    if (!parts) return false;
    const components = join(base, parts).split(sep);
    let resolved = realHome;
    return components.every((part, i) => {
      resolved = join(resolved, part);
      const entry = lstatSync(resolved, { throwIfNoEntry: false });
      return !entry || (i < components.length - 1 ? entry.isDirectory() : entry.isFile() && entry.nlink === 1);
    });
  } catch { return false; }
}

// Both worktree and main-mode members must enforce the same policy, even without a team record.
export function memberToolGuard(pi: ExtensionAPI, presets: Presets, roleFor = modelRole) {
  pi.on('tool_call', (e, ctx) => {
    if (e.toolName !== 'bash' && e.toolName !== 'write' && e.toolName !== 'edit') return;
    const [preset, role] = roleFor(ctx.model);
    const roles = preset && Object.hasOwn(presets, preset) ? presets[preset] : undefined;
    const item = roles && role && Object.hasOwn(roles, role) ? roles[role] : undefined;
    if (!item) return { block: true, reason: 'Could not verify the member tool permissions.' };
    // If Pi could not load the override it may still expose the built-in bash. Do not fall back to it.
    if (e.toolName === 'bash' && requiresSandboxedBash(role) &&
        pi.getAllTools().find(tool => tool.name === 'bash')?.sourceInfo?.path !== reviewerBashEntry) {
      return { block: true, reason: 'Bash sandbox extension did not load; refusing to run unsandboxed.' };
    }
    if (!item.readOnly || e.toolName === 'bash') return;
    if (e.toolName === 'edit') return { block: true, reason: 'Read-only roles cannot use edit.' };
    if (!reportPath((e.input as Record<string, unknown>).path, ctx.cwd)) return { block: true, reason: 'Read-only roles can write only regular files under ~/.cache/pi-team/reports/, without links.' };
  });
}

export function teamMember(pi: ExtensionAPI, team: Team, presets: Presets, acp?: { spec: MemberSpec; deliver: MemberMailDelivery }) {
  const main = team.kind === 'main';
  const roleFor = acp ? () => [acp.spec.preset, acp.spec.role] : modelRole;
  let role: string | undefined;
  pi.on('session_start', async (_e, ctx) => {
    const model = ctx.model;
    const [preset, selected, ...extra] = roleFor(model);
    const item = preset && selected && Object.hasOwn(presets, preset) && Object.hasOwn(presets[preset], selected)
      ? presets[preset][selected] : undefined;
    if (acp) {
      if (item?.runtime !== 'acp:agy' || item.readOnly || selected === 'orchestrator') throw new Error(`Invalid ACP member role in the run spec: ${preset}.${selected}.`);
    } else {
      if (!item || extra.length || selected === 'orchestrator' || (!main && preset !== team.preset))
        throw new Error(`Child must run a role virtual model (got ${model?.provider}/${model?.id}).`);
      // A launch may still use the old model after the main session switches presets.
      if (main) team.preset = preset;
    }
    if (main && acp?.spec.worktree) {
      const { cwd, worktree } = acp.spec;
      const { locateWorktree, worktreeContains } = await loadNativeRuntime();
      if (!cwd || !worktreeContains(worktree.path, cwd) || realpathSync(ctx.cwd) !== realpathSync(cwd)) {
        throw new Error('An agy member must run from its recorded cwd inside its worktree.');
      }
      // The main team records its checkout root, which may itself be linked.
      const [location, owner] = await Promise.all([locateWorktree(worktree.path), locateWorktree(team.repo)]);
      if (location.mainCheckout !== owner.mainCheckout || location.leadTop !== worktree.path) {
        throw new Error('The agy member worktree belongs to a different checkout or repository.');
      }
    } else if ((!main || acp) && realpathSync(ctx.cwd) !== realpathSync(team.worktree)) throw new Error('A team member must run from its team worktree.');
    if (selected === 'image' && imageDisabled()) throw new Error(`Image role disabled: ${imageDisabled()}`);
    role = selected;
  });
  const refresh = widget(pi, { test: () => state.progress() });
  const state = participant(pi, team, () => role, false, key => presets[acp?.spec.preset ?? team.preset][key].max, refresh);
  if (!acp) {
    trackRun(pi, team, state.row, role => reportFilesRequired(role, presets[team.preset]?.[role]),
      { checkpoints: true, role: role => presets[team.preset]?.[role] });
    registerModels(pi, presets, state.routed, { skipOrchestrator: main });
  }
  registerMailbox(pi, state.owner, state.update, acp?.deliver);
  if (!acp) memberCompaction(pi);
  memberToolGuard(pi, presets, roleFor);
  if (!acp) skillGate(pi);
  pi.registerCommand('team', { description: 'Open the team board', async handler(args, ctx) {
    if (args.trim() === 'board') await board(ctx, team.id, state.owner());
    else if (args.trim() === 'setup') ctx.ui.notify(setupHostOnly, 'info');
    else ctx.ui.notify('Usage: /team board', 'info');
  } });
  pi.on('tool_call', (e, ctx) => {
    if (role !== 'image' || e.toolName !== 'codex_generate_image') return;
    if (imageDisabled()) return { block: true, reason: `Image role disabled: ${imageDisabled()}` };
    const args = e.input as Record<string, unknown>;
    const artifacts = join(ctx.cwd, 'artifacts');
    if (args.save !== 'custom' || typeof args.saveDir !== 'string' || resolve(ctx.cwd, args.saveDir) !== artifacts || args.outputFormat !== 'png') {
      return { block: true, reason: 'Use save="custom", saveDir="artifacts", outputFormat="png".' };
    }
    if (lstatSync(artifacts, { throwIfNoEntry: false })?.isSymbolicLink()) return { block: true, reason: 'The artifacts directory must not be a symbolic link.' };
  });
  pi.on('tool_result', e => {
    if (role !== 'image' || e.toolName !== 'codex_generate_image' || !e.isError) return;
    const reason = e.content.flatMap(c => c.type === 'text' ? [c.text] : []).join('\n');
    if (/oauth|unauthoriz|forbidden|HTTP\s*(?:4\d\d|5\d\d)|image generation is unavailable/i.test(reason)) {
      writeJson(join(root, 'image-disabled.json'), { reason: reason.slice(0, 4096), at: Date.now() });
    }
  });
  return state;
}
