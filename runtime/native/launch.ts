// Starting a member: one detached `pi --mode json` process per run. The brief is its stdin, its events
// are discarded (the session file holds the conversation), and it exits by itself once its work settles. No host process, socket
// or port is involved, and the launching session can exit or reload without affecting it.
import { spawn } from 'node:child_process';
import { closeSync, openSync, realpathSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { plainText } from '../../fence.ts';
import { processIdentity, writeAtomic } from '../../registry.ts';
import { maskSecrets } from '../../step.ts';
import { maxMembersPerHost, MEMBER_ENV, NATIVE_MEMBER_ENV, RUN_DIR_ENV } from '../config.ts';
import { createRunDir, currentStatus, isLiveState, liveRunsOnHost, newRunId, readSpec, readStatus, runDir, runFile, runIds, sessionsDir, writeStatus, withHostLock, type RunSpec } from './store.ts';

/** Everything the child needs, prepared by the caller from the team's preset. */
export interface MemberDefinition {
  model: string; systemPrompt: string; tools: string[]; excludeTools: string[];
  /** Extension files, the pi-team member extension first. */
  extensions: string[];
  /** Skill folders, in the order a name should resolve. */
  skillDirs: string[];
  /** Extra skills a resume left out because they are no longer installed. */
  skipped?: string[];
}
export interface LaunchRequest {
  team: string; role: string; preset: string; task: string; label?: string; cwd: string;
  ownerSession: string; background: boolean; timeoutMs?: number;
  definition: MemberDefinition;
  /** Extra environment for the child: team identity and the member cache retention. */
  env: Record<string, string>;
  projectTrusted: boolean;
  /** Members of this role allowed at once in this team (from the preset); 0 or undefined means no cap. */
  roleMax?: number;
  /** The extra skills already in `definition`, recorded so a resume can ask for the same ones. */
  skills?: string[];
  resume?: { from: string; sessionFile: string };
}
export class LaunchRefused extends Error {}

/**
 * The same pi that runs this session. Inside pi, process.argv[1] is the pi CLI script and
 * process.execPath the runtime that runs it; a single-file pi build has no script argument.
 * PI_TEAM_PI_COMMAND (a JSON array) replaces it in tests.
 */
export function piCommand(): string[] {
  const override = process.env.PI_TEAM_PI_COMMAND;
  if (override) {
    const parsed: unknown = JSON.parse(override);
    if (!Array.isArray(parsed) || !parsed.length || !parsed.every(s => typeof s === 'string')) throw new Error('PI_TEAM_PI_COMMAND must be a JSON array of strings.');
    return parsed;
  }
  const runtime = basename(process.execPath).toLowerCase();
  const script = process.argv[1];
  if ((runtime.startsWith('node') || runtime.startsWith('bun')) && script) return [process.execPath, realpathSync(script)];
  return [process.execPath];
}

export function childArgs(spec: RunSpec, request: LaunchRequest) {
  const d = request.definition;
  const system = runFile(spec.team, spec.runId, 'system.md');
  return [
    '--mode', 'json', '-ne', ...d.extensions.flatMap(e => ['-e', e]),
    '-ns', ...d.skillDirs.flatMap(dir => ['--skill', dir]),
    '--system-prompt', system, '--model', d.model,
    '--tools', d.tools.join(','), ...(d.excludeTools.length ? ['--exclude-tools', d.excludeTools.join(',')] : []),
    request.projectTrusted ? '--approve' : '--no-approve',
    '--name', `${spec.role}: ${spec.label}`.slice(0, 120),
    ...(request.resume ? ['--session', request.resume.sessionFile] : ['--session-dir', sessionsDir(spec.team), '--session-id', spec.runId]),
  ];
}
// Variables that point git at another repository or inject configuration; a parent started from a git hook
// has them, and a member's git would then work on the parent's repository instead of its worktree.
const gitLocation = /^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|PREFIX|CONFIG(?:_COUNT|_PARAMETERS|_(?:KEY|VALUE)_\d+)?)$/;
export function childEnv(spec: RunSpec, request: LaunchRequest, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    // A member is not a Herdr pane and not a lead; the pi launcher's Herdr cleanup is skipped here.
    if (value === undefined || key.startsWith('HERDR_') || key === 'PI_TEAM_ROLE' || key === 'PI_TEAM_MAIN_KEY' || key === 'PI_TEAM_ID' || gitLocation.test(key)) continue;
    env[key] = value;
  }
  return { ...env, ...request.env, [MEMBER_ENV]: '1', [NATIVE_MEMBER_ENV]: '1', [RUN_DIR_ENV]: runDir(spec.team, spec.runId), PI_TEAM_RUN_ID: spec.runId };
}

// The label reaches the board, the panel and result messages as it is stored, so it is cleaned once here:
// secrets masked, control characters and line breaks gone. Only the start of the text can show in 80 characters.
const labelOf = (text: string) => plainText(maskSecrets(text.slice(0, 2000)).replace(/\s+/g, ' ').trim()).slice(0, 80);
/** Checks the caps, records the run and starts the child. Returns the run id once the process exists. */
export function launch(request: LaunchRequest, now = Date.now()): RunSpec {
  const label = labelOf(request.label?.trim() || request.task);
  return withHostLock(() => {
    const max = maxMembersPerHost();
    if (max > 0) {
      const live = liveRunsOnHost();
      if (live >= max) throw new LaunchRefused(`${live} members are running on this host (limit ${max}). Wait with member_wait, or raise maxMembersPerHost in ~/.pi/agent/teams/main.json.`);
    }
    if (request.roleMax) {
      const same = runIds(request.team).map(id => ({ id, status: currentStatus(request.team, id) }))
        .filter(r => isLiveState(r.status?.state) && readSpec(request.team, r.id)?.role === request.role).length;
      if (same >= request.roleMax) throw new LaunchRefused(`${request.role}: maximum ${request.roleMax} concurrent members.`);
    }
    const runId = newRunId(now);
    const spec: RunSpec = {
      v: 1, runId, team: request.team, role: request.role, preset: request.preset, label,
      cwd: request.cwd, ownerSession: request.ownerSession, background: request.background, createdAt: now,
      ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
      ...(request.skills?.length ? { skills: request.skills } : {}),
      ...(request.resume ? { resumedFrom: request.resume.from, sessionFile: request.resume.sessionFile } : {}),
    };
    createRunDir(spec.team, runId);
    writeAtomic(runFile(spec.team, runId, 'spec.json'), JSON.stringify(spec) + '\n');
    writeAtomic(runFile(spec.team, runId, 'system.md'), request.definition.systemPrompt);
    writeFileSync(runFile(spec.team, runId, 'brief.md'), request.task, { mode: 0o600 });
    writeStatus(spec.team, runId, { state: 'starting', at: now });
    const [command, ...prefix] = piCommand();
    const fds = [openSync(runFile(spec.team, runId, 'brief.md'), 'r'), openSync(runFile(spec.team, runId, 'stderr.log'), 'a', 0o600)];
    try {
      const child = spawn(command, [...prefix, ...childArgs(spec, request)], {
        cwd: request.cwd, env: childEnv(spec, request), detached: true, stdio: [fds[0], 'ignore', fds[1]], windowsHide: true,
      });
      child.on('error', error => {
        const status = readStatus(spec.team, runId);
        if (status?.state === 'starting') writeStatus(spec.team, runId, { state: 'failed', endedAt: Date.now(), error: `Could not start pi: ${error.message}` });
      });
      if (child.pid) {
        // The member writes `running` itself; record the pid only if it has not reported yet. The start
        // time goes with it, so a member that hangs before it reports can still be ended safely.
        // The identity lookup runs `ps` and takes a while, so it comes before the read: nothing slow sits
        // between reading `starting` and writing it back over a `running` the member may have written.
        const identity = processIdentity(child.pid) ?? processIdentity(child.pid);
        const status = readStatus(spec.team, runId);
        if (status?.state === 'starting') writeStatus(spec.team, runId, { ...status, pid: child.pid, identity, at: Date.now() });
        Object.assign(spec, { pid: child.pid, identity });
        writeAtomic(runFile(spec.team, runId, 'spec.json'), JSON.stringify(spec) + '\n');
      }
      child.unref();
    } finally { for (const fd of fds) closeSync(fd); }
    return spec;
  });
}
