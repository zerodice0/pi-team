import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { memberToolGuard, nativeRun, teamMember } from './child.ts';
import { findMainTeam } from './main-team.ts';
import { readPresets, registerModels } from './presets.ts';
import { git } from './registry.ts';
import { skillGate } from './skill-gate.ts';

// Main-mode agents load this extension even if their parent's record predates the registry.
export default async function models(pi: ExtensionAPI) {
  const team = findMainTeam(process.env.PI_TEAM_MAIN_KEY);
  let cwd = team?.worktree ?? process.cwd();
  try { cwd = git(cwd, ['rev-parse', '--show-toplevel']); } catch { /* not a git repository */ }
  const presets = readPresets(cwd);
  if (team) teamMember(pi, team, presets);
  else {
    registerModels(pi, presets, undefined, { skipOrchestrator: true });
    memberToolGuard(pi, presets);
    skillGate(pi);
  }
  await nativeRun(pi);
}
