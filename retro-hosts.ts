import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mainConfigPath, readJson } from './registry.ts';
import { retroSchemaVersion, type RetroExport } from './retro-export.ts';
import { validateRetroReport } from './retro-schema.ts';
import { MEMBER_ENV } from './runtime/index.ts';

const maxHosts = 16;
const maxOutput = 8 * 1024 * 1024;
const destination = (value: string) => {
  if (value.length > 254) return false;
  const match = /^(?:([A-Za-z0-9_][A-Za-z0-9_.-]{0,63})@)?(.+)$/.exec(value);
  if (!match) return false;
  const host = match[2];
  return isIP(host) === 6 || (/^\[[a-fA-F0-9:.]+\]$/.test(host) && isIP(host.slice(1, -1)) === 6) ||
    /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(host);
};
export function validateRetroHosts(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxHosts) throw new Error(`retroHosts must be an array of at most ${maxHosts} SSH destinations`);
  const result = new Set<string>();
  for (const [index, host] of value.entries()) {
    if (typeof host !== 'string' || !destination(host)) throw new Error(`retroHosts[${index}] must be an SSH alias, host, or user@host (no flags or port; use SSH config)`);
    if (result.has(host)) throw new Error(`retroHosts[${index}] duplicates another destination`);
    result.add(host);
  }
  return [...result];
}
export function readRetroHosts(path = mainConfigPath) {
  const config = readJson<unknown>(path);
  if (config === undefined) return [];
  if (config === null || typeof config !== 'object' || Array.isArray(config)) throw new Error('main.json must be an object to configure retroHosts');
  return validateRetroHosts((config as { retroHosts?: unknown }).retroHosts);
}

const envStart = 'PI_TEAM_RETRO_SINCE_MS', envEnd = 'PI_TEAM_RETRO_UNTIL_MS';
const dateValue = (value: string | undefined) => {
  if (!value || !/^-?\d{1,16}$/.test(value)) return;
  const ms = Number(value);
  if (Number.isSafeInteger(ms) && Number.isFinite(new Date(ms).getTime())) return ms;
};
// The SSH child takes exact boundaries from the initiating host, not from its own local midnight.
export function remoteRetroWindow(env = process.env) {
  if (env[envStart] === undefined && env[envEnd] === undefined) return;
  const since = dateValue(env[envStart]), until = dateValue(env[envEnd]);
  if (since === undefined || until === undefined) throw new Error('Invalid remote retrospective window.');
  return { since: new Date(since), now: new Date(until) };
}
const frame = `\nPI_TEAM_RETRO_JSON_V${retroSchemaVersion}\n`;
function remoteCommand(since: Date, now: Date, all: boolean) {
  const start = since.getTime(), end = now.getTime();
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) throw new Error('Invalid retrospective window.');
  // The login shell only parses `exec /bin/sh -c` and one literal string. The script has
  // no single quotes or backslashes, so POSIX shells, fish and csh agree on its quoting.
  // The frame lets us ignore startup output from that shell before the command runs.
  const script = `unset ${MEMBER_ENV}; echo; echo ${frame.trim()}; cd /tmp && ` +
    'PATH="$HOME/.pi/agent/bin:$HOME/.local/bin:$HOME/bin:$PATH" ' +
    `${envStart}=${start} ${envEnd}=${end} exec pi --offline --no-session -p "/team retro --json${all ? ' --all' : ''}" </dev/null`;
  return `exec /bin/sh -c '${script}'`;
}

type RemoteResult = { destination: string; report: RetroExport } | { destination: string; error: string };
const timeoutEnv = 'PI_TEAM_RETRO_SSH_TIMEOUT_MS';
export function retroSshTimeout(env: NodeJS.ProcessEnv) {
  const value = env[timeoutEnv];
  if (value === undefined) return 180_000;
  if (!/^\d{1,7}$/.test(value) || Number(value) < 1_000 || Number(value) > 3_600_000) {
    throw new Error(`${timeoutEnv} must be an integer from 1000 to 3600000 (milliseconds).`);
  }
  return Number(value);
}

export function fetchRetroHost(host: string, since: Date, now: Date, all: boolean,
  { env = process.env, timeout = retroSshTimeout(env) } = {}): Promise<RemoteResult> {
  validateRetroHosts([host]);
  const command = remoteCommand(since, now, all);
  return new Promise(resolve => {
    execFile('ssh', ['-T', '-n', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ClearAllForwardings=yes',
      '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '--', host, command], { encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: maxOutput, env },
    (error, stdout) => {
      if (error) {
        const detail = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'output exceeded the size limit'
          : error.killed ? `timed out after ${timeout} ms (raise ${timeoutEnv} or use a shorter window)` : `ssh or remote pi failed (exit ${error.code ?? error.signal ?? 'unknown'})`;
        resolve({ destination: host, error: detail });
        return;
      }
      const marker = stdout.lastIndexOf(frame);
      const report = marker < 0 ? undefined : validateRetroReport(stdout.slice(marker + frame.length), since, now);
      resolve(report ? { destination: host, report } : { destination: host, error: 'invalid retrospective report (JSON, schema, size, or time window)' });
    });
  });
}

export async function mergeRetros(local: RetroExport, destinations: string[], all: boolean, options?: Parameters<typeof fetchRetroHost>[4]) {
  const hosts = [{ report: local }, ...await Promise.all(validateRetroHosts(destinations).map(host =>
    fetchRetroHost(host, new Date(local.window.since), new Date(local.window.until), all, options)))];
  return { schemaVersion: retroSchemaVersion, window: { since: local.window.since, until: local.window.until }, hosts };
}
export function saveRetroJson(report: RetroExport | Awaited<ReturnType<typeof mergeRetros>>) {
  const path = join(mkdtempSync(join(tmpdir(), 'pi-team-retro-')), 'retro.json');
  writeFileSync(path, `${JSON.stringify(report)}\n`, { flag: 'wx', mode: 0o600 });
  return path;
}