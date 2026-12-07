import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';

// Isolated agent dirs keep RPC data and host settings separate. The default is the legacy location.
export const handoffDir = () => join(getAgentDir(), 'handoffs');
const statePath = () => join(handoffDir(), 'auto-handoff.json');

async function atomicWrite(path: string, content: string) {
  await mkdir(handoffDir(), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}
export type Settings = { enabled: boolean; threshold: number; mainSwitch: boolean };
export async function loadSettings(): Promise<Settings> {
  const raw = Number(process.env.PI_AUTO_HANDOFF_THRESHOLD ?? 50);
  const env = Number.isFinite(raw) && raw >= 0 && raw < 100 && process.env.PI_AUTO_HANDOFF_THRESHOLD?.trim() !== '' ? raw : 50;
  const result = { enabled: env > 0, threshold: env || 50, mainSwitch: process.env.PI_AUTO_HANDOFF_MAIN_SWITCH !== '0' };
  try {
    const saved = JSON.parse(await readFile(statePath(), 'utf8'));
    if (typeof saved.enabled === 'boolean') result.enabled = saved.enabled;
    if (typeof saved.threshold === 'number' && saved.threshold > 0 && saved.threshold < 100) result.threshold = saved.threshold;
  } catch { /* No usable saved state. */ }
  return result;
}
export const persistSettings = ({ enabled, threshold }: Settings) => atomicWrite(statePath(), JSON.stringify({ enabled, threshold }, null, 2));
export async function saveAuto(doc: string, kind = 'auto') {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const path = join(handoffDir(), `${stamp}-${randomUUID()}-${kind}.md`);
  await atomicWrite(path, doc);
  return path;
}
