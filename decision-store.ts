import { randomBytes } from 'node:crypto';
import { closeSync, constants, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, join } from 'node:path';
import type { Answers, Page } from './decision-page.ts';

export const defaultDecisionPort = 47831;
export const decisionLockPort = 47832;
export interface BuiltInConfig { bind: string; port: number; publicUrl?: string }
export interface ExternalConfig { publishCommand: string[]; answersUrl: string }
export type DecisionConfig = BuiltInConfig | ExternalConfig;
export const external = (c: DecisionConfig): c is ExternalConfig => 'publishCommand' in c;
const invalid = (field: string): never => { throw new Error(`Invalid decisionPages.${field}.`); };

export function webUrl(value: unknown, field: string, page = false): URL {
  if (typeof value !== 'string' || /[\s\x00-\x1f\x7f]/u.test(value)) return invalid(field);
  let url: URL;
  try { url = new URL(value); } catch { return invalid(field); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || (page && (url.search || !url.pathname.endsWith('/')))) return invalid(field);
  return url;
}

export function decisionConfig(value: unknown): DecisionConfig {
  if (value === undefined) return { bind: '127.0.0.1', port: defaultDecisionPort };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid('configuration');
  const config = value as Record<string, unknown>;
  if ('publishCommand' in config || 'answersUrl' in config) {
    if (Object.keys(config).some(k => k !== 'publishCommand' && k !== 'answersUrl')) return invalid('external transport keys');
    const c = config.publishCommand;
    if (!Array.isArray(c) || !c.length || c.some(arg => typeof arg !== 'string' || arg.includes('\0')) || !c[0].trim() || /\{(?:dir|slug)\}/.test(c[0]) || !c.some(a => a.includes('{dir}')) || !c.some(a => a.includes('{slug}'))) return invalid('publishCommand');
    const template = config.answersUrl;
    if (typeof template !== 'string' || !template.includes('{slug}')) return invalid('answersUrl');
    webUrl(template.replaceAll('{slug}', 'decision-slug'), 'answersUrl');
    return { publishCommand: [...c], answersUrl: template };
  }
  if (Object.keys(config).some(k => !['bind', 'port', 'publicUrl'].includes(k))) return invalid('built-in transport keys');
  const bind = config.bind === undefined ? '127.0.0.1' : config.bind;
  const port = config.port === undefined ? defaultDecisionPort : config.port;
  if (typeof bind !== 'string' || !isIP(bind) || bind.includes('%')) return invalid('bind (use an IP address)');
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 || port === decisionLockPort) return invalid('port');
  const publicUrl = config.publicUrl === undefined ? undefined : webUrl(config.publicUrl, 'publicUrl');
  if (publicUrl && (publicUrl.search || /%|\\/.test(publicUrl.pathname))) return invalid('publicUrl');
  if ((bind === '0.0.0.0' || bind === '::') && !publicUrl) return invalid('publicUrl (required with a wildcard bind)');
  return { bind, port, ...(publicUrl ? { publicUrl: publicUrl.href.replace(/\/+$/, '') } : {}) };
}

export const serverBase = (c: BuiltInConfig) => c.publicUrl ?? `http://${isIP(c.bind) === 6 ? `[${c.bind}]` : c.bind}:${c.port}`;
export const slugPattern = /^[a-f0-9]{32}$/;
export const makeSlug = () => randomBytes(16).toString('hex');
// Keep the on-disk and wire identifiers stable independently of the slash command.
export const decisionNamespace = ['pi-team', 'decision'].join('-');
export const formName = (slug: string) => `${decisionNamespace}-v1-${slug}`;
export const pageDir = (root: string, slug: string) => {
  if (!slugPattern.test(slug)) throw new Error('Invalid decision slug.');
  return join(root, 'pages', slug);
};
export const publicDir = (root: string, slug: string) => join(pageDir(root, slug), 'public');
export type Owner = `main:${string}` | `lead:${string}`;
export interface Pending { slug: string; owner: Owner; page: Page; published: number; url: string; transport: { builtIn: BuiltInConfig } | { answersUrl: string } }

export const fsCode = (e: unknown) => (e as NodeJS.ErrnoException)?.code;
export const mkdir = (dir: string) => mkdirSync(dir, { recursive: true, mode: 0o700 });
export function readData<T>(path: string): T | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    return JSON.parse(readFileSync(fd, 'utf8')) as T;
  } catch (e) { if (fsCode(e) !== 'ENOENT') throw e; }
  finally { if (fd !== undefined) closeSync(fd); }
}
export function writeData(path: string, value: unknown, once = false) {
  mkdir(dirname(path));
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: 'wx' });
    if (once) linkSync(tmp, path); else renameSync(tmp, path);
    return true;
  } catch (e) { if (once && fsCode(e) === 'EEXIST') return false; throw e; }
  finally { rmSync(tmp, { force: true }); }
}
export function readPage(root: string, slug: string) { return readData<Pending>(join(pageDir(root, slug), 'page.json')); }
export function savePage(root: string, page: Pending) { writeData(join(pageDir(root, page.slug), 'page.json'), page); }
// Exactly one of submit and cancel wins, even when the daemon and a Pi session race.
export const readOutcome = (root: string, slug: string) => readData<Answers | null>(join(pageDir(root, slug), 'answers.json'));
export const saveOutcome = (root: string, slug: string, answer: Answers | null) => writeData(join(pageDir(root, slug), 'answers.json'), answer, true);
export const retired = (root: string, slug: string) => readData<number>(join(pageDir(root, slug), 'finished.json'));
export function retirePage(root: string, slug: string) {
  writeData(join(pageDir(root, slug), 'finished.json'), Date.now(), true);
  rmSync(publicDir(root, slug), { recursive: true, force: true });
}
export const decisionLifetime = 7 * 86_400_000;
const retention = 30 * 86_400_000;
// Expiry competes with submissions just like a cancellation, so it cannot discard a saved answer.
export function expireDecision(root: string, page: Pending) {
  if (Date.now() - page.published < decisionLifetime) return false;
  const outcome = readOutcome(root, page.slug);
  if (outcome !== null && (outcome !== undefined || !saveOutcome(root, page.slug, null))) return false;
  if (!retired(root, page.slug)) retirePage(root, page.slug);
  return true;
}
export function pageSlugs(root: string) {
  try { return readdirSync(join(root, 'pages'), { withFileTypes: true }).filter(e => e.isDirectory() && slugPattern.test(e.name)).map(e => e.name); }
  catch (e) { if (fsCode(e) === 'ENOENT') return []; throw e; }
}
export function pruneDecisions(root: string) {
  for (const slug of pageSlugs(root)) {
    const dir = pageDir(root, slug);
    try {
      const page = readPage(root, slug);
      const time = retired(root, slug);
      if ((time && Date.now() - time > retention) || (!page && Date.now() - statSync(dir).mtimeMs > retention)) rmSync(dir, { recursive: true, force: true });
      else if (page && !time) expireDecision(root, page);
    } catch { /* Leave unreadable records intact. */ }
  }
}