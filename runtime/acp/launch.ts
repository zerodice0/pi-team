import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { mkdir, readText } from '../../registry.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgyHost } from './hello.ts';

/** The entire command for the headless host. It must remain the process we spawn and track. */
export function agyCommand(host: AgyHost, extensions: string[], sessionFile: string, cwd: string): string[] {
  // The host loads the bridge itself; -e carries only the member and role extensions.
  return [...host.command, ...[...new Set(extensions)].flatMap(path => ['-e', path]), '--session', sessionFile, '--cwd', cwd];
}

export function agySessionFile(folder: string, runId: string) {
  mkdir(folder);
  return join(folder, `${runId}.jsonl`);
}

export function agyWriteRoots(cwd: string) {
  return [cwd, join(homedir(), '.cache', 'pi-team', 'reports')];
}

export function agySystemPrompt(rolePrompt: string, skills: { name: string; path: string }[], agentDir = getAgentDir()): string {
  const rulesPath = join(agentDir, 'AGENTS.md');
  const rules = readText(rulesPath)?.trim();
  return [rolePrompt, rules && `pi user rules (${rulesPath}):\n\n${rules}`,
    skills.length && `Available role skills (read the whole SKILL.md when it fits):\n${skills.map(s => `- ${s.name}: ${s.path}`).join('\n')}`,
    'Reach team mail through the MCP tools team_send, team_inbox, team_wait and team_peers.',
  ].filter(Boolean).join('\n\n');
}
