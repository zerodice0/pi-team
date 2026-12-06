import { getAgentDir, loadSkills, type Skill } from '@earendil-works/pi-coding-agent';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exists } from './registry.ts';

// Members find these skills through the role agent's private skillPath. The outer folder is not
// named skills/, so pi does not discover them as package skills in main or lead sessions.
export const roleSkillsDir = fileURLToPath(new URL('./role-skills', import.meta.url));
export const blenderSkillsDir = join(roleSkillsDir, 'blender-skills', 'skills');
const repoSkillFolders = ['.omp/skills', '.pi/skills', '.agents/skills'];

// Pi resolves relative resource paths from the directory containing the supplying settings.json.
// Read the top-level paths only; selectors are not paths, and finding skills must not install packages.
function settingsSkillPaths(dir: string): string[] {
  let entries: unknown;
  try { entries = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8').replace(/^\uFEFF/, ''))?.skills; }
  catch { return []; }
  if (!Array.isArray(entries)) return [];
  return entries.flatMap(entry => {
    const path = typeof entry === 'string' ? entry.trim() : '';
    if (!path || /^[!+-]/.test(path)) return [];
    try {
      return [resolve(dir, path.startsWith('file://') ? fileURLToPath(path) : path.replace(/^~(?=\/|$)/, () => homedir()))];
    } catch { return []; }
  });
}

// The member catalog is also searched by team_skills so a lead can suggest skills without loading them.
export function skillCatalog(cwd: string | undefined, includeRoleSkills = true, agentDir = getAgentDir()): Skill[] {
  const packageDirs = (dir: string): string[] => {
    try {
      return readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('.'))
        .flatMap(d => d.name.startsWith('@') ? packageDirs(join(dir, d.name)) : [join(dir, d.name)]);
    } catch { return []; }
  };
  // loadSkills keeps the first match, but its implicit defaults come before explicit paths.
  // Supply every path explicitly to match members' project > role > host resolution order.
  const skillPaths = [
    ...(cwd ? [...repoSkillFolders.map(folder => resolve(cwd, folder)), ...settingsSkillPaths(resolve(cwd, '.pi'))] : []),
    ...(includeRoleSkills ? [roleSkillsDir] : []), ...settingsSkillPaths(resolve(agentDir)), join(agentDir, 'skills'), join(homedir(), '.agents', 'skills'),
    ...packageDirs(join(agentDir, 'npm', 'node_modules')).map(dir => join(dir, 'skills')),
  ].filter(exists);
  return loadSkills({ cwd: cwd ?? homedir(), agentDir, skillPaths, includeDefaults: false }).skills;
}

// Share one lazy catalog across a registration pass. On failure only optional names can be dropped.
export function roleSkillCatalog(cwd?: string): () => Skill[] {
  let catalog: Skill[] | undefined;
  return () => {
    if (!catalog) {
      try { catalog = skillCatalog(cwd); } catch { catalog = []; }
    }
    return catalog;
  };
}

export function listedRoleSkills(required: string[], optional: string[], catalog: () => Skill[]): string[] {
  const names = new Set(required);
  if (optional.length) {
    const installed = new Set(catalog().filter(s => !s.disableModelInvocation).map(s => s.name));
    for (const name of optional) if (installed.has(name)) names.add(name);
  }
  return [...names];
}

// Skills a repository ships for its own work. pi loads .pi/skills and .agents/skills, but a member
// lists only its role's named skills, and .omp/skills (omp's folder, which many repositories keep)
// pi never loads. They are found through skillPath so a project skill wins over a general skill
// of the same name.
export interface RepoSkills { names: string[]; dirs: string[]; root?: string }
export function repoSkills(root: string): RepoSkills {
  const dirs = repoSkillFolders.map(folder => join(root, folder)).filter(exists);
  if (!dirs.length) return { names: [], dirs, root };
  try {
    const skills = loadSkills({ cwd: root, agentDir: getAgentDir(), skillPaths: dirs, includeDefaults: false }).skills
      .filter(s => !s.disableModelInvocation && dirs.some(dir => inside(dir, s.filePath)));
    return { names: [...new Set(skills.map(s => s.name))], dirs, root };
  } catch { return { names: [], dirs, root }; }
}
type SkillRole = { skills?: string[]; optionalSkills?: string[]; core?: string[] };
export function repoSkillsForRole(repo: RepoSkills, roles: Record<string, SkillRole>, role: string): RepoSkills {
  const assignments = (item?: SkillRole) => [...(item?.skills ?? []), ...(item?.optionalSkills ?? []), ...(item?.core ?? [])];
  const assigned = new Set(Object.values(roles).flatMap(assignments));
  const mine = new Set(assignments(roles[role]));
  return { ...repo, names: repo.names.filter(name => mine.has(name) || !assigned.has(name)) };
}
export const isRepoSkill = (checkout: string, path: string) => repoSkillFolders.some(folder => inside(join(checkout, folder), path));
export function scopedRepoSkill(repo: RepoSkills, allowed: RepoSkills, skill: Skill) {
  return !repo.root || !isRepoSkill(repo.root, skill.filePath) || !repo.names.includes(skill.name) || allowed.names.includes(skill.name);
}

// A role's core skills are put into the member's prompt whole, so the member has them from its first
// turn instead of choosing whether to read them. Names that cannot be found stay listed skills.
export function coreSkills(names: string[], cwd?: string, catalog = roleSkillCatalog(cwd)) {
  const found: { name: string; dir: string; body: string }[] = [];
  const missing: string[] = [];
  if (!names.length) return { found, missing };
  const installed = catalog();
  for (const name of names) {
    const skill = installed.find(s => s.name === name);
    let body: string | undefined;
    try { body = skill && readFileSync(skill.filePath, 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '').trim(); } catch { /* unreadable */ }
    if (skill && body) found.push({ name, dir: dirname(skill.filePath), body }); else missing.push(name);
  }
  return { found, missing };
}
export const skillSize = (skill: Skill) => { try { return statSync(skill.filePath).size; } catch { return 0; } };
export const inside = (root: string, path: string) => { const rel = relative(root, path); return !!rel && !isAbsolute(rel) && !rel.startsWith('..'); };

// The lead coordinates; it does not need the whole skill catalogue in every request (79 skills were
// about 45k characters of system prompt on each turn). Give it these skills, or the orchestrator's
// own `skills` list, plus any skills the repository itself ships. `skills: ["*"]` keeps them all.
export const leadSkills = ['fluent-korean', 'herdr-agent-messenger', 'pi-subagents'];
export function leadSkillArgs(wanted: string[] | undefined, worktree: string, roles?: Record<string, SkillRole>) {
  const names = wanted ?? leadSkills;
  const all = names.includes('*');
  const repo = roles && repoSkills(worktree);
  const scoped = repo && repoSkillsForRole(repo, roles, 'orchestrator');
  if (all && (!repo || !scoped || repo.names.length === scoped.names.length)) return [];
  const chosen = skillCatalog(worktree, false).filter(s =>
    (!repo || !scoped || scopedRepoSkill(repo, scoped, s)) && (all || names.includes(s.name) || inside(worktree, s.filePath)));
  return ['--no-skills', ...[...new Set(chosen.map(s => dirname(s.filePath)))].flatMap(dir => ['--skill', dir])];
}
