// Which member runtime this host uses, read without loading either backend. Every pi session loads
// pi-team, so this file stays small: the native backend itself is imported only by a session that
// becomes a lead or turns on main mode, and by member processes (see runtime/README.md).
import { join } from 'node:path';
import { mainConfigPath, readJson } from '../registry.ts';

export type RuntimeName = 'pi-subagents' | 'native';
interface RuntimeConfig { runtime?: unknown; maxMembersPerHost?: unknown }
const config = () => { try { return readJson<RuntimeConfig>(mainConfigPath) ?? {}; } catch { return {}; } };

/** `PI_TEAM_RUNTIME` overrides `runtime` in teams/main.json; the default stays pi-subagents until stage 4. */
export function runtimeName(): RuntimeName {
  const value = process.env.PI_TEAM_RUNTIME || config().runtime;
  return value === 'native' ? 'native' : 'pi-subagents';
}
export const nativeRuntime = () => runtimeName() === 'native';

export const DEFAULT_MAX_MEMBERS_PER_HOST = 20;
/** Live members allowed on this host across every team and session; 0 means no cap. */
export function maxMembersPerHost() {
  const value = config().maxMembersPerHost;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : DEFAULT_MAX_MEMBERS_PER_HOST;
}

/** Set in a member process the native runtime started: the run folder it reports to. */
export const RUN_DIR_ENV = 'PI_TEAM_RUN_DIR';
export const NATIVE_MEMBER_ENV = 'PI_TEAM_MEMBER';
/** Tools the native runtime gives a lead or main session in place of the pi-subagents ones. */
export const MEMBER_TOOLS = ['member_run', 'member_resume', 'member_steer', 'member_stop', 'member_status', 'member_wait'] as const;

/** A native run id, as member_run reports it. */
export const RUN_ID_PATTERN = /^r-[0-9a-z]+-[0-9a-f]{6}$/;
/** The session file a native run of the team recorded, read without loading the native backend. */
export function runSessionFile(teamDir: string, runId: string): string | undefined {
  if (!RUN_ID_PATTERN.test(runId)) return undefined;
  const status = readJson<{ sessionFile?: unknown }>(join(teamDir, 'runs', runId, 'status.json'));
  return typeof status?.sessionFile === 'string' ? status.sessionFile : undefined;
}

