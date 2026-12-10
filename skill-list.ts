// Reading what a member's prompt and skill folders list. Kept free of pi-team imports: skill-gate.ts and
// run-record.ts both need it, and neither may load the other (presets.ts loads skill-gate.ts).
import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

export const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Older records may contain path placeholders instead of the name of a skill.
export const skillName = (name: string) => /^[A-Za-z0-9][\w.-]{0,63}$/.test(name) && !/^(?:skill|skills|role-skills)$/i.test(name);
export const skillCollection = (name: string) => /^(?:skills|role-skills|managed-skills(?:\.archived-[\w.-]+)?)$/.test(name);

// Documents of a skill besides SKILL.md, as paths inside its folder.
export function skillDocs(dir: string, depth = 3): string[] {
  const walk = (at: string, left: number): string[] => {
    let names: string[] = [];
    try { names = readdirSync(at); } catch { return []; }
    return names.flatMap(n => {
      const path = join(at, n);
      let folder = false;
      try { folder = statSync(path).isDirectory(); } catch { return []; }
      return folder ? (left > 0 && !n.startsWith('.') ? walk(path, left - 1) : []) : /\.md$/i.test(n) && n !== 'SKILL.md' ? [path] : [];
    });
  };
  return walk(dir, depth).map(p => p.slice(dir.length + 1)).sort();
}
// pi-subagents and pi both list skills as <skill><name/><description/><location/></skill>.
export function listedSkills(prompt: string) {
  const block = /<available_skills>[\s\S]*?<\/available_skills>/.exec(prompt)?.[0] ?? '';
  const entries = [...block.matchAll(/<skill>[\s\S]*?<name>([^<]+)<\/name>[\s\S]*?<location>([^<]+)<\/location>[\s\S]*?<\/skill>/g)];
  const skills = new Map(entries.map(m => [m[1].trim(), { name: m[1].trim(), dir: dirname(m[2].trim()) }]));
  const add = (name: string, dir: string) => {
    const home = process.env.HOME;
    const resolved = home ? dir.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, home) : dir;
    if (!skills.has(name)) skills.set(name, { name, dir: resolved });
  };
  const instructed = new Set<string>();
  for (const instructions of prompt.matchAll(/<project_instructions\s+path="([^"]+)"\s*>([\s\S]*?)<\/project_instructions>/g)) {
    if (!/^(?:AGENTS(?:\.override)?|CLAUDE)\.md$/i.test(basename(instructions[1]))) continue;
    // Quoted paths can contain spaces. Unquoted paths end at whitespace or markdown punctuation.
    const paths = /`([^`\r\n]+\/SKILL\.md)`|"([^"\r\n]+\/SKILL\.md)"|'([^'\r\n]+\/SKILL\.md)'|([^\s"'`()<>]+\/SKILL\.md)\b/g;
    for (const path of instructions[2].matchAll(paths)) {
      const dir = dirname(path[1] ?? path[2] ?? path[3] ?? path[4]);
      const name = [...skills.values()].find(s => basename(s.dir) === basename(dir))?.name ?? basename(dir);
      const skillDir = isAbsolute(dir) || /^(?:~|\$HOME|\$\{HOME\})(?=\/)/.test(dir) ? dir : resolve(dirname(instructions[1]), dir);
      instructed.add(name);
      add(name, skillDir);
    }
  }
  const core: string[] = [];
  for (const m of prompt.matchAll(/^Core skill (\S+): this is how you work in this role, so follow it\. Its whole text is below; do not read its SKILL\.md again\. Its other files are in (.+); resolve its relative paths there\.$/gm)) {
    core.push(m[1]);
    add(m[1], m[2]);
  }
  return { chars: block.length, skills: [...skills.values()], core, instructed };
}
