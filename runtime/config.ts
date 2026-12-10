// Names and settings of the member runtime, read without loading its backend. Every pi session loads
// pi-team, so this file stays small: the backend in runtime/native/ is imported only by a session that
// becomes a lead or turns on main mode, and by member processes (see runtime/README.md).
import { join } from 'node:path';
import { mainConfigPath, readJson } from '../registry.ts';

interface RuntimeConfig { maxMembersPerHost?: unknown; agy?: unknown }
const config = () => { try { return readJson<RuntimeConfig>(mainConfigPath) ?? {}; } catch { return {}; } };

export const AGY_OFF = 'agy is turned off on this host; turn it on with /team setup in the main session';
export const agyEnabled = () => config().agy !== false;

export const DEFAULT_MAX_MEMBERS_PER_HOST = 20;
/** Live members allowed on this host across every team and session; 0 means no cap. */
export function maxMembersPerHost() {
  const value = config().maxMembersPerHost;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : DEFAULT_MAX_MEMBERS_PER_HOST;
}

/** Set in a member process the native runtime started: the run folder it reports to. */
export const RUN_DIR_ENV = 'PI_TEAM_RUN_DIR';
export const NATIVE_MEMBER_ENV = 'PI_TEAM_MEMBER';
/** Set to "1" in every member process. Extensions such as pi-embedding-gemma2 use this
 * variable, introduced by pi-subagents, to skip interactive setup in member sessions. */
export const MEMBER_ENV = 'PI_SUBAGENT_CHILD';
/** A pi-team member, or a child another delegation extension started. */
export const isMemberProcess = () => process.env[NATIVE_MEMBER_ENV] === '1' || process.env[MEMBER_ENV] === '1';
/** The prompt cache retention members start with; the older name is still read from the shell. */
export const MEMBER_CACHE_ENV = 'PI_TEAM_MEMBER_CACHE_RETENTION';
export const LEGACY_MEMBER_CACHE_ENV = 'PI_SUBAGENT_CACHE_RETENTION';
/** Tools a lead or main session delegates with. */
export const MEMBER_TOOLS = ['member_run', 'member_resume', 'member_steer', 'member_stop', 'member_status', 'member_wait'] as const;

/** Member worktrees live under this subfolder, separate from worktrees made by /team start. */
export const MEMBER_WORKTREE_DIR = 'members';
// These variables can make git launched from a hook act on the hook's repository instead of its cwd.
// GIT_CONFIG_* are not cleared, even if a user's config sets core.worktree.
export const gitLocation = /^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|PREFIX)$/;

/** A run folder under a team, and a member's result file in it. */
export const RUN_FOLDER = /(?:^|\/)\.pi\/agent\/teams\/[a-z0-9-]{1,40}\/runs(?:\/|$)/;
export const memberResultPath = (path: string) => /(?:^|\/)\.pi\/agent\/teams\/[a-z0-9-]{1,40}\/runs\/r-[0-9a-z]+-[0-9a-f]{6}\/result\.md$/.test(path);

/** The custom message type of a member's result; the main board reads it back from the session. */
export const RESULT_TYPE = 'pi-team-run-result';
/** The file in a run folder that holds what the member is generating right now (see native/live.ts). */
export const LIVE_FILE = 'live.json';
/** A native run id, as member_run reports it. */
export const RUN_ID_PATTERN = /^r-[0-9a-z]+-[0-9a-f]{6}$/;
/** The session file a native run of the team recorded, read without loading the native backend. */
export function runSessionFile(teamDir: string, runId: string): string | undefined {
  if (!RUN_ID_PATTERN.test(runId)) return undefined;
  const status = readJson<{ sessionFile?: unknown }>(join(teamDir, 'runs', runId, 'status.json'));
  return typeof status?.sessionFile === 'string' ? status.sessionFile : undefined;
}

