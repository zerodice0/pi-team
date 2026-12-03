import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { readdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { mkdir, readJson, repoRoot, root, writeJson } from './registry.ts';
import type { MainPane } from './main-team.ts';

// Confirmation dialogs name the session that asks. With several panes open, a dialog in the main
// session was taken for a request from the lead, whose pane had just said "close the team from the
// main session" (2026-11-30).
// The name is the pane's Herdr alias ("red-camel"), which the user sees on the pane and in HAM
// addresses; outside Herdr only the role and the repository are shown.
function paneCommand() {
  const pane = process.env.HERDR_PANE_ID;
  if (process.env.HERDR_ENV !== '1' || !pane) return undefined;
  return { file: process.env.HERDR_BIN_PATH || 'herdr', args: ['pane', 'get', pane] };
}
const paneOptions = { encoding: 'utf8', timeout: 1500 } as const;
const paneInfo = (out: string) => (JSON.parse(out) as { result?: { pane?: { tokens?: { alias?: unknown }; label?: unknown; workspace_id?: unknown } } }).result?.pane;
const nonempty = (value: unknown) => typeof value === 'string' ? value.trim() || undefined : undefined;
const execPane = promisify(execFile);

// Main teams want the alias token, not the pane label, and do not wait for Herdr during startup.
export async function lookupMainPane(location: MainPane): Promise<MainPane> {
  const command = paneCommand();
  if (!command) return location;
  try {
    const { stdout } = await execPane(command.file, command.args, paneOptions);
    const pane = paneInfo(stdout);
    return { ...location, sessionName: nonempty(pane?.tokens?.alias),
      workspace: location.pane ? nonempty(pane?.workspace_id) ?? location.workspace : undefined };
  } catch { return location; }
}
function askerPaneName() {
  const command = paneCommand();
  if (!command) return undefined;
  try {
    const out = execFileSync(command.file, command.args, { ...paneOptions, stdio: ['ignore', 'pipe', 'ignore'] });
    const pane = paneInfo(out);
    return nonempty(pane?.tokens?.alias) ?? nonempty(pane?.label);
  } catch { return undefined; }
}
export const asker = (cwd: string, role = 'main session') => `[${[role, askerPaneName()].filter(Boolean).join(' ')} · ${basename(repoRoot(cwd) ?? cwd)}]`;

// A close request waits for the user in a dialog. When the session ends while it waits (a pi upgrade
// restarted one that way), the tool call is cut off without a result and nothing says the close never
// ran. So the request is written down while the dialog is open, and a record still there when the
// session starts again is a request that was lost.
const dir = join(root, 'pending');
export interface PendingClose { team: string; flags: string; at: number; sessionId: string; who: string }
const fileOf = (sessionId: string, team: string) => join(dir, `${sessionId}--${team}.json`);
export function holdClose(request: PendingClose) {
  try { mkdir(dir); writeJson(fileOf(request.sessionId, request.team), request); } catch { /* the notice is a convenience */ }
}
export function releaseClose(sessionId: string, team: string) {
  try { rmSync(fileOf(sessionId, team), { force: true }); } catch { /* nothing to release */ }
}
const staleMs = 14 * 24 * 60 * 60 * 1000;
// The requests this session lost, removed as they are returned; records of sessions that never came
// back are dropped after two weeks.
export function lostCloses(sessionId: string): PendingClose[] {
  let names: string[] = [];
  try { names = readdirSync(dir).filter(n => n.endsWith('.json')); } catch { return []; }
  const lost: PendingClose[] = [];
  for (const name of names) {
    const path = join(dir, name);
    const request = readJson<PendingClose>(path);
    const mine = request?.sessionId === sessionId;
    if (mine) lost.push(request!);
    if (mine || !request || Date.now() - (request.at ?? 0) > staleMs) { try { rmSync(path, { force: true }); } catch { /* next start tries again */ } }
  }
  return lost.sort((a, b) => a.at - b.at);
}
