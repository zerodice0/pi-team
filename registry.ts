import { appendFileSync, chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { visibleWidth } from '@earendil-works/pi-tui';
import { execFile, execFileSync } from 'node:child_process';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { visibleProgress, type TestProgress } from './progress.ts';
import type { MainQuestion, MainState } from './main-state.ts';

export const root = join(getAgentDir(), 'teams');
export const namePattern = /^[a-z0-9-]{1,32}$/;
export const addressPattern = /^[a-z0-9-]{1,32}-[1-9][0-9]*$/;
export function teamDir(team: string) {
  if (!namePattern.test(team)) throw new Error(`Invalid team name: ${team}`);
  return join(root, team);
}
export interface Team {
  id: string; preset: string; repo: string; worktree: string; branch: string; base: string; baseCommit: string;
  kind?: 'main'; session?: string; mainOwner?: string; mainState?: MainState;
  /** Role skills loaded by this team's own lead session. */
  loadedRoleSkills?: string[];
  /** Inactive sessions can resume their question without advertising a live blocked phase. */
  mainResumeQuestion?: MainQuestion;
  /** Herdr alias of the main session's pane, when available. */
  sessionName?: string;
  baseBranch?: string; goal: string; createdAt: number; workspace?: string; pane?: string;
  /** Primary Herdr workspace that `herdr worktree create` opened for this repository on pi-team's behalf. */
  hostWorkspace?: string;
  alias?: string; aliasLabel?: string;
  /** One emoji or symbol that identifies the team in the panel, board, widget and Herdr. */
  icon?: string;
  /** What the team is for, taken from its alias description. */
  description?: string;
  /** Short human title shown instead of the ID; set at start or with /team title. */
  title?: string;
}
// The ID names the branch, worktree and mail addresses, so it stays ASCII and fixed. People read the
// title instead: the one given at start, else the first sentence of the goal, else the ID.
export const TITLE_MAX = 48;
const flat = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').replace(/\s+/g, ' ').trim();
export function clipText(text: string, width: number) {
  if (visibleWidth(text) <= width) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const w = visibleWidth(ch);
    if (used + w > width - 1) break;
    out += ch; used += w;
  }
  return `${out.trimEnd()}…`;
}
export function cleanTitle(title: unknown) {
  if (title === undefined || title === null) return undefined;
  if (typeof title !== 'string') throw new Error('A team title must be text.');
  const text = flat(title);
  return text ? clipText(text, 60) : undefined;
}
export function cleanGoal(goal: string) {
  const text = goal.replace(/\r\n?/g, '\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
  const chars = [...text];
  const max = 4096;
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : text;
}
// Goals are often whole briefs: skip heading-only lines such as "## 목표", markdown markers and labels.
const goalLabel = /^(?:목표|목적|작업|과제|요약|goal|objective|task|summary)(?:\s*[:：]\s*|\s+|$)/iu;
export function goalParts(goal: string) {
  const lines = goal.replace(/\r/g, '').split('\n')
    .map(l => flat(l).replace(/^(?:#{1,6}|[-*+>]|\d+[.)])\s+/u, '').replace(/\*\*|__|`/g, '').replace(goalLabel, '').trim())
    .filter(l => [...l].length >= 4);
  if (!lines.length) return { first: '', sentence: '', rest: '' };
  let line = lines[0];
  let first = line;
  const bracket = /^\[([^\]]{4,})\]\s*/u.exec(line);
  if (bracket) { first = bracket[1]; line = line.slice(bracket[0].length); }
  else {
    const sentence = /^(.+?[.。!?])(?:\s|$)|^(.+?)\s[—–]\s/u.exec(line);
    first = (sentence?.[1] ?? sentence?.[2] ?? line).trim();
    line = line.slice(first.length).replace(/^\s*[—–]?\s*/u, '');
  }
  // first is the title candidate (no closing period); sentence keeps it for showing the goal itself.
  return { first: first.replace(/[.。]$/u, ''), sentence: first, rest: [line, ...lines.slice(1)].filter(Boolean).join(' ') };
}
export const teamFolder = (t: Team) => flat(basename(t.worktree)) || flat(t.worktree);
export const teamTitle = (t: Team) => t.kind === 'main'
  ? `main team · ${(typeof t.sessionName === 'string' && flat(t.sessionName)) || teamFolder(t)}`
  : t.title || clipText(goalParts(t.goal).first, TITLE_MAX) || t.id;
// The goal text to show under the title, without repeating a title taken from it.
export function goalDetail(t: Team) {
  const { sentence, rest } = goalParts(t.goal);
  return t.title ? [sentence, rest].filter(Boolean).join(' ') : rest || sentence;
}
// A team ID from a requested name: lowercase ASCII words joined by hyphens, at most 32 characters.
export function teamName(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 32).replace(/-+$/, '') || undefined;
}
// HAM already uses coloured squares and circles for agent identity. New teams without an explicit
// icon scan the animals from a hash-derived starting point, reusing that first icon only if all are taken.
const legacyIcons = ['🦊', '🐙', '🦉', '🐝', '🦀', '🐳', '🦄', '🐢', '🦜', '🐧', '🦋', '🐬', '🦔', '🐞', '🦁', '🐼'] as const;
export const defaultIcons = [
  ...legacyIcons,
  '🐶', '🐱', '🐭', '🐹', '🐰', '🐻', '🐨', '🐯', '🐮', '🐷', '🐸', '🐵', '🐔', '🐤', '🦆', '🦅',
  '🦇', '🐺', '🐗', '🐴', '🐛', '🐌', '🐜', '🦗', '🦂', '🐍', '🦎', '🦖', '🦕', '🦑', '🐠', '🐡',
  '🦈', '🐊', '🦓', '🦍', '🐘', '🦏', '🦒', '🦘', '🦙', '🦛', '🦝', '🦚', '🦢', '🦡',
] as const;
const iconHash = (id: string) => createHash('sha256').update(id).digest()[0];
export const teamIcon = (team: Team) => team.icon ?? legacyIcons[iconHash(team.id) % legacyIcons.length];
export function pickTeamIcon(id: string, used: ReadonlySet<string>) {
  const start = iconHash(id) % defaultIcons.length;
  for (let i = 0; i < defaultIcons.length; i++) {
    const icon = defaultIcons[(start + i) % defaultIcons.length];
    if (!used.has(icon)) return icon;
  }
  return defaultIcons[start];
}
export function checkIcon(icon: unknown, where: string) {
  if (typeof icon !== 'string' || !icon || icon.length > 16 || /[\s\x00-\x1f\x7f-\x9f]/u.test(icon) || visibleWidth(icon) < 1 || visibleWidth(icon) > 2) {
    throw new Error(`${where}: icon must be one emoji or symbol at most two columns wide.`);
  }
  return icon;
}
export interface Participant {
  key: string; role: string; pid: number; sessionId: string; sessionFile?: string; at: number;
  /** The run a member process was started for. */
  runId?: string;
  startedAt?: number; processIdentity?: string; waitSince?: number;
  task?: string; step?: string; stepSince?: number; progress?: TestProgress;
  state: 'idle' | 'working' | 'waiting' | 'done' | 'failed' | 'stopped';
  model?: string; level?: string; fallback?: boolean; tool?: string; path?: string; tokens: number; sideEffects: boolean;
  /** Display only: a tool of this member's run that has shown no output since then (from the run status). */
  quiet?: { tool: string; since: number };
  // When the router last chose a model for this participant.
  routedAt?: number;
  result?: string; error?: string; diff?: string; changedPaths?: string[];
}
export function stepSeconds(p: Pick<Participant, 'step' | 'stepSince' | 'progress'>, now = Date.now()) {
  const progress = visibleProgress(p.progress, now);
  if (progress) return Math.max(0, Math.floor((progress.finished?.durationMs ?? now - progress.startedAt) / 1000));
  return p.step && p.stepSince !== undefined ? Math.max(0, Math.floor((now - p.stepSince) / 1000)) : undefined;
}
export interface Snapshot { at: number; members: Participant[] }
export interface CheckpointMail { sessionId: string; level: number; cost: number; turns: number; compactions: number; lastOutputAt?: number }
export interface LedgerEntry {
  event: 'sent' | 'delivered' | 'replied' | 'closed' | 'undelivered' | 'fallback' | 'route';
  at: number; id?: string; from?: string; to?: string; replyTo?: string; subject?: string; body?: string;
  model?: string; reason?: string; sideEffects?: boolean; until?: number; mainLeads?: string[]; passive?: true; checkpoint?: CheckpointMail;
}
export function mkdir(path: string) { mkdirSync(path, { recursive: true, mode: 0o700 }); }
export function errorCode(e: unknown) { return (e as NodeJS.ErrnoException)?.code; }
export function readJson<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; }
  catch (e) { if (errorCode(e) !== 'ENOENT') throw e; }
}
export function readText(path: string) {
  try { return readFileSync(path, 'utf8'); }
  catch (e) { if (errorCode(e) !== 'ENOENT') throw e; }
}
export function names(path: string) {
  try { return readdirSync(path); }
  catch (e) { if (errorCode(e) === 'ENOENT') return []; throw e; }
}
export function exists(path: string) {
  try { lstatSync(path); return true; }
  catch (e) { if (errorCode(e) === 'ENOENT') return false; throw e; }
}
export function writeAtomic(path: string, value: string, createParent = true, mode?: number) {
  if (createParent) mkdir(dirname(path));
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, value, { mode: 0o600, flag: 'wx' });
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, path);
  } finally { remove(tmp); }
}
export function remove(path: string) {
  try { unlinkSync(path); } catch (e) { if (errorCode(e) !== 'ENOENT') throw e; }
}
export function writeJson(path: string, value: unknown, createParent = true) { writeAtomic(path, JSON.stringify(value) + '\n', createParent); }
// The host's main-session settings: the main-mode preset new sessions start in, which is also the
// preset a team start uses when none is named, and cache retention (see cache.ts).
export const mainConfigPath = join(root, 'main.json');
export interface MainConfig { preset?: string; cacheRetention?: string; memberCacheRetention?: string; subagentCacheRetention?: string; retroHosts?: string[]; agy?: boolean }
export const hostPreset = () => readJson<MainConfig>(mainConfigPath)?.preset || undefined;
export type MainConfigObject = Record<string, unknown>;
const notObject = () => new Error('Invalid Pi teams/main.json configuration.');
// The file a path stands for. A symlink is followed, also a dangling one, so an edit never replaces the link itself.
export function realConfigPath(path: string) {
  if (!exists(path)) return path;
  try { return realpathSync(path); }
  catch (e) {
    if (errorCode(e) !== 'ENOENT') throw e;
  }
  // Dangling: follow the chain to its last link so only the missing file at the end is created.
  let current = path;
  for (let hops = 0; hops < 40; hops++) {
    if (!lstatSync(current).isSymbolicLink()) return current;
    // A relative target is relative to the directory the link really lives in, which differs from the
    // text form of its parent when that parent is itself a symlink and the target contains `..`.
    const link = readlinkSync(current);
    let parent = dirname(current);
    try { parent = realpathSync(parent); } catch { /* keep the text form */ }
    current = resolve(parent, link);
    if (!exists(current)) return current;
    try { return realpathSync(current); }
    catch (e) { if (errorCode(e) !== 'ENOENT') throw e; }
  }
  throw new Error(`Too many symbolic links: ${path}`);
}
// The one safe way to edit main.json. Under main.json.lock it reads the current file, lets `change` edit a
// copy (mutate it or return a new object), runs `validate` on the result and only then replaces the file
// atomically. Unknown keys, their order, the indentation (compact stays compact) and CRLF line endings are
// kept, and a symlinked main.json is edited at its target. A throwing `change` or `validate` leaves the file as
// it was. An absent file is created only when the result is not empty. `path` exists for tests.
export function updateMainConfig(change: (config: MainConfigObject) => MainConfigObject | void, validate?: (config: MainConfigObject) => void, path = mainConfigPath) {
  locked(`${path}.lock`, () => {
    const target = realConfigPath(path);
    const text = readText(target);
    const current: unknown = text === undefined ? {} : JSON.parse(text);
    if (!current || typeof current !== 'object' || Array.isArray(current)) throw notObject();
    const draft = structuredClone(current) as MainConfigObject;
    const next = change(draft) ?? draft;
    if (!next || typeof next !== 'object' || Array.isArray(next)) throw notObject();
    validate?.(next);
    if (text === undefined && !Object.keys(next).length) return;
    const indent = text === undefined ? '  ' : text.match(/\r?\n([ \t]+)"/)?.[1] ?? '';
    const newline = text?.includes('\r\n') ? '\r\n' : '\n';
    const output = JSON.stringify(next, null, indent).replaceAll('\n', newline) + newline;
    if (output !== text) writeAtomic(target, output);
  });
}
// Change only the preset, keeping every other key of the file.
export function setHostPreset(preset: string | undefined) {
  updateMainConfig(config => { if (preset) config.preset = preset; else delete config.preset; });
}
export function pidLive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) {
    // EPERM: the PID now belongs to another user's process, so it is not the process we recorded.
    if (errorCode(e) === 'ESRCH' || errorCode(e) === 'EPERM') { identityCache.delete(pid); return false; }
    throw e;
  }
}
// A fingerprint of the process that holds `pid`, so a recycled PID is told apart from the original
// process. Linux uses the boot id and start time. Other systems use the `lstart` that `ps` prints, read
// under a fixed locale and time zone so the same process gives the same text in every environment, and
// tagged `ps1:` so it is never compared with text written by an older version (which used the caller's
// locale and time zone).
const psArgs = (pid: number) => ['-p', String(pid), '-o', 'lstart='];
const psEnv = () => ({ ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' });
const psIdentity = (out: string) => { const text = out.trim().replace(/\s+/g, ' '); return text ? `ps1:${text}` : undefined; };
function procfsIdentity(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (fields[0] === 'Z') return { zombie: true as const };
    const start = fields[19];
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (start && boot) return { identity: `${boot}:${start}` };
  } catch { /* Use ps if procfs is unavailable. */ }
  return undefined;
}
export function processIdentity(pid: number) {
  if (process.platform === 'linux') {
    const found = procfsIdentity(pid);
    if (found) return 'identity' in found ? found.identity : undefined;
  }
  try {
    return psIdentity(execFileSync('ps', psArgs(pid), {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 150, killSignal: 'SIGKILL', env: psEnv(),
    }));
  } catch { return undefined; }
}
// The same lookup without blocking the event loop.
export function processIdentityAsync(pid: number): Promise<string | undefined> {
  if (process.platform === 'linux') {
    const found = procfsIdentity(pid);
    if (found) return Promise.resolve('identity' in found ? found.identity : undefined);
  }
  return new Promise(done => {
    try {
      execFile('ps', psArgs(pid), { encoding: 'utf8', timeout: 2_000, killSignal: 'SIGKILL', env: psEnv() },
        (error, stdout) => done(error ? undefined : psIdentity(stdout)));
    } catch { done(undefined); }
  });
}
const identityKind = (identity: string) => /^[0-9a-f-]{36}:\d+$/.test(identity) ? 'procfs' : identity.startsWith('ps1:') ? 'ps' : undefined;
// True only when both fingerprints are in the same known format and differ. A fingerprint written by an
// older version or by another kind of lookup cannot be compared, so it is no proof of a different process.
export function identityDiffers(recorded: string, current: string) {
  const kind = identityKind(recorded);
  return !!kind && kind === identityKind(current) && recorded !== current;
}
// The identity of a live process changes only when its PID is reused. The first lookup for a PID is
// made at once (bounded by the `ps` timeout, and only once per PID). Later lookups return the cached
// value while it is fresh. Once it is older than the cache time they start a background refresh and
// return `undefined` ("not known"), because a stale value may belong to an earlier owner of the PID and
// must never be the proof that the PID was reused. So the 1-2 second refresh loops never wait for `ps`
// again, and an unknown identity always counts as the same process. A cache entry is dropped when its PID
// is no longer live.
const identityCache = new Map<number, { at: number; identity: string | undefined; refreshing?: Promise<void> }>();
const identityFresh = (hit: { at: number; identity: string | undefined }) => Date.now() - hit.at < (hit.identity ? 5_000 : 1_000);
export function recentIdentity(pid: number) {
  const hit = identityCache.get(pid);
  if (hit) {
    if (identityFresh(hit)) return hit.identity;
    void refreshIdentity(pid);
    return undefined;
  }
  const identity = processIdentity(pid);
  if (identityCache.size > 256) identityCache.clear();
  identityCache.set(pid, { at: Date.now(), identity });
  return identity;
}
// Refresh the cached identity of `pid` in the background. Resolves when the cache holds the new value.
export function refreshIdentity(pid: number) {
  let entry = identityCache.get(pid);
  if (entry?.refreshing) return entry.refreshing;
  if (!entry) { entry = { at: 0, identity: undefined }; identityCache.set(pid, entry); }
  const current = entry;
  current.refreshing = processIdentityAsync(pid).then(identity => {
    // A failed lookup leaves the identity unknown and is retried soon.
    current.identity = identity;
    current.at = Date.now();
    current.refreshing = undefined;
  });
  return current.refreshing;
}
// True only when the process that recorded `identity` is certainly gone although its PID is in use again.
// An unreadable or incomparable identity (zombie, `ps` failure, older format) is not proof, so it counts as
// still the same process.
function pidReused(pid: number, identity: string | undefined) {
  if (!identity) return false;
  const current = recentIdentity(pid);
  return !!current && identityDiffers(identity, current);
}
/** A live pid that is not a reused one: what every reader of a run's process record uses to call it alive. */
export const processAlive = (pid: number, identity?: string) => pidLive(pid) && !pidReused(pid, identity);
export class RegistryLockBusy extends Error {}
const lockDelay = new Int32Array(new SharedArrayBuffer(4));
let ownIdentity: { pid: number; identity: string | undefined } | undefined;
// What a lock file says about its holder. Locks written by older versions hold only the PID.
function lockOwnerText() {
  if (ownIdentity?.pid !== process.pid) ownIdentity = { pid: process.pid, identity: processIdentity(process.pid) };
  return JSON.stringify({ pid: process.pid, identity: ownIdentity.identity });
}
function parseLockOwner(text: string | undefined): { pid: number; identity?: string } | undefined {
  const value = text?.trim();
  if (!value) return undefined;
  try {
    const parsed: unknown = value.startsWith('{') ? JSON.parse(value) : Number(value);
    if (typeof parsed === 'number') return Number.isSafeInteger(parsed) && parsed > 0 ? { pid: parsed } : undefined;
    const { pid, identity } = parsed as { pid?: unknown; identity?: unknown };
    return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0
      ? { pid, identity: typeof identity === 'string' ? identity : undefined } : undefined;
  } catch { return undefined; }
}
// Critical sections are short, so a lock held by a live PID is only checked for PID reuse (which can
// cost a `ps` call) once it has been held for a while. A dead PID is judged at once.
const lockReuseCheckAfterMs = 2_000;
function lockOwnerGone(text: string | undefined, path: string) {
  const owner = parseLockOwner(text);
  if (!owner) return false;
  if (!pidLive(owner.pid)) return true;
  if (!owner.identity) return false;
  let age = 0;
  try { age = Date.now() - statSync(path).mtimeMs; } catch { return false; }
  return age >= lockReuseCheckAfterMs && pidReused(owner.pid, owner.identity);
}
// Remove a lock whose holder is certainly dead. Only one process at a time may judge a lock (the
// `.reclaim` guard), and the verdict is checked again under that guard. A live holder never deletes
// someone else's lock and a new holder can only link while the path is absent, so the lock removed
// is the very one that was judged stale.
function reclaimStaleLock(path: string) {
  const seen = readText(path);
  if (!lockOwnerGone(seen, path)) return false;
  const guard = `${path}.reclaim`;
  const mine = `${guard}.${process.pid}.${randomBytes(6).toString('hex')}`;
  writeFileSync(mine, lockOwnerText(), { flag: 'wx', mode: 0o600 });
  try {
    for (let tries = 0; ; tries++) {
      try { linkSync(mine, guard); break; }
      catch (e) {
        if (errorCode(e) !== 'EEXIST') throw e;
        // A reclaimer that died before releasing its guard must not block recovery forever.
        if (tries > 0 || !lockOwnerGone(readText(guard), guard)) return false;
        remove(guard);
      }
    }
    try {
      if (readText(path) !== seen) return false;
      remove(path);
      return true;
    } finally { remove(guard); }
  } finally { remove(mine); }
}
// Synchronous, short critical sections only. The owner is written before publishing the lock, and a lock
// whose owner process is gone (or whose PID now belongs to another process) is reclaimed.
export function locked<T>(path: string, fn: () => T, retries = 50): T {
  mkdir(dirname(path));
  const owner = `${path}.${process.pid}.${randomBytes(6).toString('hex')}`;
  writeFileSync(owner, lockOwnerText(), { flag: 'wx', mode: 0o600 });
  try {
    let reclaims = 0;
    for (let attempt = 0; ; ) {
      try { linkSync(owner, path); break; }
      catch (e) {
        if (errorCode(e) !== 'EEXIST') throw e;
        if (reclaims < 3 && attempt % 10 === 0) { reclaims++; if (reclaimStaleLock(path)) continue; }
        if (attempt >= retries) throw new RegistryLockBusy(`Registry lock busy: ${path}.`);
        attempt++;
        Atomics.wait(lockDelay, 0, 0, 10);
      }
    }
    try { return fn(); } finally { remove(path); }
  } finally { remove(owner); }
}
export const withTeamRegistryLock = <T>(fn: () => T) => locked(join(root, '.teams.lock'), fn);
export const getTeam = (team: string) => readJson<Team>(join(teamDir(team), 'team.json'));
export function writeTeam(team: Team, createParent = true) {
  // Persist the old display choice the next time an iconless main record is written.
  const record = team.kind === 'main' && team.icon == null ? { ...team, icon: teamIcon(team) } : team;
  writeJson(join(teamDir(team.id), 'team.json'), record, createParent);
}
export function requireWorktree(team: Team, action: string) {
  if (team.kind === 'main') throw new Error(`Cannot ${action} main team ${team.id}: a main team ends with its session and has no worktree of its own.`);
}
const teamIds = () => names(root).filter(n => namePattern.test(n) && n !== 'archive' && n !== 'vendor');
export function teams() {
  return teamIds().flatMap(n => {
    try {
      const t = getTeam(n);
      return t?.id === n && typeof t.repo === 'string' && typeof t.worktree === 'string' && typeof t.preset === 'string' &&
        typeof t.goal === 'string' && Number.isFinite(t.createdAt) ? [t] : [];
    } catch { return []; } // A damaged or inaccessible record does not make other teams disappear.
  });
}
// Worktree creation needs an icon for its Herdr label before it can publish team.json. Reserve it
// under the registry lock, without exposing an unfinished team or holding the lock across Git/Herdr.
export const teamIconReservationPath = (id: string) => join(teamDir(id), 'starting-icon.json');
export function reservedTeamIcon(id: string) {
  try {
    const entry = readJson<{ pid: number; icon: string }>(teamIconReservationPath(id));
    if (typeof entry?.icon === 'string' && pidLive(entry.pid)) return entry.icon;
  } catch { /* Ignore a damaged or inaccessible reservation, like a damaged team record. */ }
}
// Call under the registry lock and publish either a reservation or the record before unlocking.
export function unusedTeamIcon(id: string) {
  const used = new Set<string>();
  // Read reservations first: a creator can remove its reservation once its record is published.
  for (const name of teamIds()) {
    const icon = reservedTeamIcon(name);
    if (icon) used.add(icon);
  }
  for (const team of teams()) used.add(teamIcon(team));
  return pickTeamIcon(id, used);
}
// The main checkout a path belongs to. A linked worktree (a team's, or any other) resolves through
// Git's common directory to the same repository as its main checkout, so a lead in its worktree and
// a main session in the checkout see the same teams. Undefined outside Git.
const repoCache = new Map<string, string | undefined>();
export function repoRoot(path: string) {
  if (repoCache.has(path)) return repoCache.get(path);
  let found: string | undefined;
  try {
    const common = git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    found = realpathSync(basename(common) === '.git' ? dirname(common) : common);
  } catch { /* not a repository, or gone */ }
  repoCache.set(path, found);
  return found;
}
export interface TeamViewer { session?: string; team?: string }
export const ownTeam = (t: Team, viewer: TeamViewer) => t.kind === 'main'
  ? !!viewer.session && t.session === viewer.session : t.id === viewer.team;

export function teamScope(team: Team, viewer: TeamViewer, sameRepo: boolean, hasLiveMember: () => boolean) {
  if (ownTeam(team, viewer)) return 'here';
  if (team.kind === 'main') return sameRepo && hasLiveMember() ? 'here' : 'hidden';
  return sameRepo ? 'here' : 'elsewhere';
}

export function scopedTeams(cwd: string, viewer: TeamViewer = {}, all = teams()) {
  const repo = repoRoot(cwd);
  const result = { repo, here: [] as Team[], elsewhere: [] as Team[] };
  for (const t of all) {
    const scope = teamScope(t, viewer, !!repo && (repoRoot(t.repo) ?? t.repo) === repo,
      () => members(t.id).some(isLive));
    if (scope !== 'hidden') result[scope].push(t);
  }
  return result;
}
// The local main mode owns its display independently of its retained registry records.
// Other viewers still follow the live-member rule in scopedTeams.
let mainDisplaySession: string | undefined;
export function setMainDisplaySession(session: string | undefined) { mainDisplaySession = session; }
export function displayTeams(cwd: string, viewer: TeamViewer, all?: Team[]) {
  const scope = scopedTeams(cwd, viewer, all);
  const here = scope.here.filter(t => t.kind !== 'main' || !ownTeam(t, viewer) || t.session === mainDisplaySession);
  return { ...scope, here: here.sort((a, b) => Number(ownTeam(b, viewer)) - Number(ownTeam(a, viewer))) };
}
export const getLead = (team: string) => readJson<Participant>(join(teamDir(team), 'lead.json'));
export function members(team: string) {
  const dir = join(teamDir(team), 'members');
  return names(dir).filter(n => n.endsWith('.json')).map(n => readJson<Participant>(join(dir, n))).filter((m): m is Participant => !!m);
}
export function leadInactiveReason(lead: Pick<Participant, 'state' | 'pid' | 'processIdentity'>) {
  if (lead.state === 'stopped') return 'stopped-lead';
  if (!pidLive(lead.pid)) return 'pid-not-live';
  if (pidReused(lead.pid, lead.processIdentity)) return 'identity-mismatch';
}
export function isLive(p?: Pick<Participant, 'state' | 'key' | 'pid' | 'processIdentity'>) {
  return !!p && (p.key === 'lead' ? !leadInactiveReason(p) :
    p.state !== 'stopped' && p.state !== 'done' && p.state !== 'failed' && pidLive(p.pid));
}
export function participantProgress(p: Participant | undefined, now = Date.now()) {
  const progress = visibleProgress(p?.progress, now);
  return progress && (progress.finished || isLive(p)) ? progress : undefined;
}
export function leadState(p?: Participant, createdAt = 0) {
  if (!p) return Date.now() - createdAt >= 10_000 ? 'stale' : 'starting';
  if (p.state !== 'stopped' && !(p.state === 'done' && !p.pid) && Date.now() - p.at >= 10_000) return 'stale';
  return p.state;
}
// Parsed ledgers keyed by file, valid while the file's size and modification time stay the same, so
// the 1-2 second refresh loops do not parse a growing ledger again on every tick.
const ledgerCache = new Map<string, { size: number; mtimeMs: number; entries: LedgerEntry[] }>();
const reportedDamage = new Set<string>();
const damageNotices: string[] = [];
// Damage notices not yet shown, each reported once per damaged line however often the ledger is read.
export function takeLedgerWarnings() { return damageNotices.splice(0); }
function parseLedger(path: string, source: string) {
  const lines = source.split('\n');
  lines.pop(); // Ignore an in-progress append until its terminating newline exists.
  const entries: LedgerEntry[] = [];
  for (const line of lines) {
    if (!line) continue;
    try {
      const entry: unknown = JSON.parse(line);
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new SyntaxError('not an object');
      entries.push(entry as LedgerEntry);
    } catch {
      // A line that was only half written stays in the middle once later entries follow it. Skip it so
      // mail, the board and closing a team keep working on the entries that are intact.
      const key = `${path}\0${createHash('sha256').update(line).digest('hex')}`;
      if (!reportedDamage.has(key)) {
        if (reportedDamage.size > 1024) reportedDamage.clear();
        reportedDamage.add(key);
        damageNotices.push(`Skipped a damaged line in ${path}.`);
      }
    }
  }
  return entries;
}
export function ledger(team: string): LedgerEntry[] {
  const path = join(teamDir(team), 'ledger.jsonl');
  let stat;
  try { stat = statSync(path); }
  catch (e) { if (errorCode(e) === 'ENOENT') { ledgerCache.delete(path); return []; } throw e; }
  const hit = ledgerCache.get(path);
  if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) return hit.entries.slice();
  const source = readText(path);
  if (!source) return [];
  const entries = parseLedger(path, source);
  // The text read may be newer than `stat`; keying on the older stat only costs one extra parse.
  if (ledgerCache.size >= 64) ledgerCache.delete(ledgerCache.keys().next().value!);
  ledgerCache.set(path, { size: stat.size, mtimeMs: stat.mtimeMs, entries });
  return entries.slice();
}
export function mailLabeler(events: readonly LedgerEntry[], listed: readonly Team[] = [], full = false) {
  const titles = new Map(listed.filter(t => t.kind === 'main').map(t => [t.id, teamTitle(t)]));
  const main = new Set([...titles.keys(), ...events.flatMap(e => e.mainLeads ?? [])]);
  for (const id of main) {
    if (titles.has(id)) continue;
    try {
      const team = getTeam(id);
      if (team?.kind === 'main') titles.set(id, teamTitle(team));
    } catch { /* The ledger still identifies a main lead even without its team record. */ }
  }
  const counts = new Map<string, number>();
  for (const title of titles.values()) counts.set(title, (counts.get(title) ?? 0) + 1);
  return (address?: string) => {
    if (!address) return '?';
    const [key, team] = address.split('@');
    if (key === 'lead' && main.has(team)) {
      const title = titles.get(team);
      if (title) return (counts.get(title) ?? 0) > 1 ? `${title} (${team.slice(-6)})` : title;
      return main.size > 1 ? `main · ${team.slice(-6)}` : 'main';
    }
    return full ? address : key;
  };
}
// One write of whole lines to a file opened for append: the OS places it at the end in one piece, so the
// processes that append without the mail lock (route changes, model fallbacks) cannot mix lines with
// mail entries. Keep it a single write; ledger() still skips a damaged line if one ever appears.
export function appendLedger(dir: string, entries: LedgerEntry[]) {
  if (entries.length) appendFileSync(join(dir, 'ledger.jsonl'), entries.map(e => JSON.stringify(e) + '\n').join(''), { mode: 0o600 });
}
export function log(team: string, ...entries: LedgerEntry[]) {
  appendLedger(teamDir(team), entries);
}
export function diffStat(worktree: string, baseCommit: string) {
  const tracked = git(worktree, ['diff', '--shortstat', baseCommit]);
  const untracked = git(worktree, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean).length;
  return [tracked, untracked ? `${untracked} untracked` : ''].filter(Boolean).join('; ') || 'clean';
}
// The same summary as diffStat without blocking the caller's event loop (a heartbeat in a TUI process).
export async function diffStatAsync(worktree: string, baseCommit: string) {
  const run = (args: string[]) => new Promise<string>((done, fail) => {
    execFile('git', args, { cwd: worktree, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) fail(new Error(stderr?.trim() || stdout?.trim() || error.message)); else done(stdout.trim());
    });
  });
  const [tracked, others] = await Promise.all([run(['diff', '--shortstat', baseCommit]), run(['ls-files', '--others', '--exclude-standard', '-z'])]);
  const untracked = others.split('\0').filter(Boolean).length;
  return [tracked, untracked ? `${untracked} untracked` : ''].filter(Boolean).join('; ') || 'clean';
}
export function exec(file: string, args: string[], cwd: string) {
  try { return execFileSync(file, args, { cwd, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
  catch (e) {
    const { stderr, stdout, message } = e as Error & { stderr?: string; stdout?: string };
    throw new Error(stderr?.trim() || stdout?.trim() || message);
  }
}
export const git = (cwd: string, args: string[]) => exec('git', args, cwd);
export interface ToolReply { content: { type: 'text'; text: string }[]; details: Record<string, never> }
export const text = (value: string): ToolReply => ({ content: [{ type: 'text', text: value }], details: {} });
