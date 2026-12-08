import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { join, resolve } from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import { registerMailbox, sendProgressUpdate } from './mailbox.ts';
import { participant } from './participant.ts';
import { imageDisabled, readPresets, registerModels, reportFilesRequired, type Presets } from './presets.ts';
import { getTeam, root, writeJson, type Team } from './registry.ts';
import { board, widget } from './board.ts';
import { trackRun } from './stats.ts';
import { memberCompaction } from './compact.ts';
import { skillGate } from './skill-gate.ts';
import { setupHostOnly } from './main-setup.ts';
import { ASK_TOOL, loadNativeRuntime, RUN_DIR_ENV } from './runtime/index.ts';

export default async function child(pi: ExtensionAPI) {
  const id = process.env.PI_TEAM_ID;
  const team = id && getTeam(id);
  if (!team || team.kind === 'main') throw new Error('The required pi-team child extension has no registered worktree team.');
  teamMember(pi, team, readPresets(team.worktree, team.id));
  await nativeRun(pi);
}
// A member the native runtime started reports to its run folder; pi-subagents members never load this.
export async function nativeRun(pi: ExtensionAPI) {
  if (process.env[RUN_DIR_ENV]) (await loadNativeRuntime()).memberRun(pi);
}

export function teamMember(pi: ExtensionAPI, team: Team, presets: Presets) {
  const main = team.kind === 'main';
  let role: string | undefined;
  pi.on('session_start', (_e, ctx) => {
    const model = ctx.model;
    const [preset, selected, ...extra] = model?.provider === 'team' ? model.id.split('.') : [];
    if (!preset || !selected || extra.length || selected === 'orchestrator' || (!main && preset !== team.preset) ||
        !Object.hasOwn(presets, preset) || !Object.hasOwn(presets[preset], selected)) throw new Error(`Child must run a role virtual model (got ${model?.provider}/${model?.id}).`);
    // A launch may still use the old model after the main session switches presets.
    if (main) team.preset = preset;
    role = selected;
    if (!main && realpathSync(ctx.cwd) !== realpathSync(team.worktree)) throw new Error('A team member must run from its team worktree.');
    if (role === 'image' && imageDisabled()) throw new Error(`Image role disabled: ${imageDisabled()}`);
  });
  const refresh = widget(pi, { test: () => state.progress() });
  const state = participant(pi, team, () => role, false, key => presets[team.preset][key].max, refresh);
  trackRun(pi, team, state.row, role => reportFilesRequired(role, presets[team.preset]?.[role]),
    { checkpoints: true, role: role => presets[team.preset]?.[role] });
  registerModels(pi, presets, state.routed, { skipOrchestrator: main });
  registerMailbox(pi, state.owner, state.update);
  // Native progress only reaches the subagents widget. The child's regular Pi tool event also
  // carries the successful call and its full input, so relay it through the normal team mailbox.
  pi.on('tool_result', e => {
    if (e.toolName !== ASK_TOOL || e.isError || e.input.reason !== 'progress_update' || typeof e.input.message !== 'string') return;
    const owner = state.owner();
    if (!owner) return;
    try {
      sendProgressUpdate(owner, e.input.message);
      return { content: [...e.content, { type: 'text', text: 'Also queued for the lead without starting a turn.' }] };
    } catch (error) {
      return { content: [...e.content, { type: 'text', text: `Not sent as team mail: ${error instanceof Error ? error.message : String(error)} Use team_send if the lead needs to act.` }] };
    }
  });
  memberCompaction(pi);
  skillGate(pi);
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
}
