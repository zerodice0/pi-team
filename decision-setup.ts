import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { decisionConfig, external, type DecisionConfig } from './decision-store.ts';
import { locked, mainConfigPath, pidLive, readJson, writeJson } from './registry.ts';

const setupTitle = 'Open pi-team decision pages on other devices?';
const tailnet = 'Open on my tailnet with Tailscale (tailnet only)';
const local = 'This machine only';
const later = 'Ask me later';
const keep = 'Keep current access';
const loopback = '127.0.0.1';
const probe = ['status', '--json', '--peers=false'];
const serveStatus = ['serve', 'status', '--json'];
const dnsPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
type Rule = { host: string; port: number };
type Access = { answer?: 'local' | 'unavailable' | 'tailscale'; rule?: Rule; busy?: number };
type Json = Record<string, unknown>;
const object = (value: unknown): Json | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
const entries = (value: unknown) => Object.entries(object(value) ?? {});
const hostPort = ({ host, port }: Rule) => `${host}:${port}`;
const target = ({ port }: Rule) => `http://${loopback}:${port}`;
const enable = (rule: Rule) => ['serve', '--bg', `--https=${rule.port}`, target(rule)];
const disable = (rule: Rule) => ['serve', `--https=${rule.port}`, '--set-path=/', 'off'];
const validRule = (rule: Rule | undefined) => rule && typeof rule.host === 'string' && dnsPattern.test(rule.host) && Number.isInteger(rule.port) && rule.port >= 1 && rule.port <= 65535 ? rule : undefined;
const occupied = (status: Json, port: number): boolean =>
  Object.hasOwn(object(status.TCP) ?? {}, String(port)) ||
  [status.Web, status.AllowFunnel].some(map => entries(map).some(([host]) => host.endsWith(`:${port}`))) ||
  entries(status.Foreground).some(([, value]) => occupied(object(value) ?? {}, port));
const rootHandler = (status: Json, rule: Rule) => object(object(object(status.Web)?.[hostPort(rule)])?.Handlers)?.['/'];
function matches(status: Json, rule: Rule) {
  const tcp = object(object(status.TCP)?.[rule.port]);
  const handler = object(rootHandler(status, rule));
  return tcp?.HTTPS === true && Object.keys(tcp).length === 1 && handler?.Proxy === target(rule) && Object.keys(handler).length === 1 &&
    !entries(status.AllowFunnel).some(([host, allow]) => host.endsWith(`:${rule.port}`) && allow === true);
}

const exec = promisify(execFile);
export type TailscaleRunner = (args: string[], signal?: AbortSignal) => Promise<string>;
const runTailscale: TailscaleRunner = async (args, signal) => (await exec('tailscale', args, {
  timeout: 5000, maxBuffer: 1024 * 1024, windowsHide: true, signal,
})).stdout;

export function createDecisionSetup(configPath = mainConfigPath, run = runTailscale) {
  const answerPath = join(dirname(configPath), 'decision-access.json');
  const readMain = () => {
    const value = readJson<unknown>(configPath);
    if (value === undefined) return {};
    const main = object(value);
    if (!main) throw new Error('Invalid Pi teams/main.json configuration.');
    return main;
  };
  const config = () => decisionConfig(readMain().decisionPages);
  const readAccess = () => readJson<Access>(answerPath) ?? {};
  const update = (expected: DecisionConfig, change: (raw: Json) => Json) => locked(`${configPath}.lock`, () => {
    const main = readMain();
    if (JSON.stringify(decisionConfig(main.decisionPages)) !== JSON.stringify(expected)) throw new Error('Decision page configuration changed during setup.');
    const next = change(object(main.decisionPages) ?? {});
    decisionConfig(next);
    if (Object.keys(next).length) main.decisionPages = next; else delete main.decisionPages;
    writeJson(configPath, main);
  });
  const dns = async (signal?: AbortSignal) => {
    try {
      const status = object(JSON.parse(await run(probe, signal)));
      const name = object(status?.Self)?.DNSName;
      if (status?.BackendState !== 'Running' || typeof name !== 'string') return;
      const host = name.toLowerCase().replace(/\.$/, '');
      if (host.length <= 253 && dnsPattern.test(host)) return host;
    } catch { /* A missing CLI, daemon, or login is not a publishing error. */ }
  };
  const inspect = async () => {
    const status: unknown = JSON.parse(await run(serveStatus));
    if (status === null) return {}; // Tailscale reports null when no rules exist.
    const result = object(status);
    if (!result) throw new Error('Unexpected Tailscale Serve status.');
    return result;
  };
  const removeRule = async (rule: Rule) => {
    if (await dns() !== rule.host) throw new Error('This device is not signed in with the original Tailscale name.');
    const current = await inspect();
    if (rootHandler(current, rule) === undefined) return;
    if (!matches(current, rule)) throw new Error('The Tailscale Serve rule was changed; it was not removed.');
    await run(disable(rule));
    if (rootHandler(await inspect(), rule) !== undefined) throw new Error('Tailscale did not confirm that the rule was removed.');
  };

  async function setup(ctx: ExtensionContext, signal: AbortSignal, explicit = false) {
    if (!ctx.hasUI || signal.aborted) return;
    const warn = (message: string) => ctx.ui.notify(message, 'warning');
    const dialog = { signal, timeout: 60_000 };
    const save = (access: Access) => writeJson(answerPath, access);
    // Hold a short filesystem lock when claiming the dialog, not while waiting for the user.
    const access = locked(`${answerPath}.lock`, () => {
      const current = config();
      if (!explicit && (external(current) || current.publicUrl)) return;
      const saved = readAccess();
      if (saved.busy && pidLive(saved.busy)) {
        if (explicit) warn('Decision page access setup is already open in another session.');
        return;
      }
      if (!explicit && saved.answer) return;
      const next: Access = { ...saved, busy: process.pid };
      save(next);
      return next;
    });
    if (!access) return;
    try {
      const current = config();
      const remote = external(current) || !!current.publicUrl;
      if (!explicit && remote) return;
      const rule = validRule(access.rule);
      let host: string | undefined;
      let answer: string | undefined;
      if (remote) {
        answer = await ctx.ui.select('Decision pages already have remote access. Change to this machine only?', [keep, local], dialog);
      } else {
        host = await dns(signal);
        if (signal.aborted) return;
        if (!host) {
          access.answer = 'unavailable';
          ctx.ui.notify(`Decision pages stay local. To open them on another device, set decisionPages.publicUrl in ${configPath} to the URL of your own proxy or tunnel.`, 'info');
          return;
        }
        answer = await ctx.ui.select(setupTitle, [tailnet, local, later], dialog);
      }
      if (signal.aborted) return;
      if (answer === later) delete access.answer;
      if (answer === local) {
        if (external(current)) update(current, () => ({}));
        else if (current.publicUrl || current.bind !== loopback && current.bind !== '::1') {
          update(current, raw => {
            const { publicUrl: _old, ...rest } = raw;
            return { ...rest, ...(current.bind !== loopback && current.bind !== '::1' ? { bind: loopback } : {}) };
          });
        }
        access.answer = 'local';
        if (rule && await ctx.ui.confirm('Remove the Tailscale Serve rule added by pi-team?', `Stop forwarding ${hostPort(rule)} to ${target(rule)}.`, dialog)) {
          if (signal.aborted) return;
          try { await removeRule(rule); delete access.rule; }
          catch (e) { warn(`Decision page links will be local, but the Serve rule was not confirmed removed. ${String(e)}`); return; }
        }
        ctx.ui.notify(rule && access.rule ? 'Decision page links will be local. The Tailscale Serve rule was left in place.' : 'Future decision page links will be local.', 'info');
      }
      if (answer !== tailnet || !host || external(current) || current.publicUrl) return;
      access.answer = 'tailscale';
      const next = { host, port: current.port };
      const url = `https://${hostPort(next)}`;
      let attempted = false;
      try {
        if (current.bind !== loopback) throw new Error(`Tailscale setup requires decisionPages.bind to be ${loopback}.`);
        if (await dns(signal) !== host || signal.aborted) throw new Error('The Tailscale sign-in changed during setup.');
        if (JSON.stringify(config()) !== JSON.stringify(current)) throw new Error('Decision page configuration changed during setup.');
        const before = await inspect();
        if (signal.aborted) return;
        if (rule && hostPort(rule) !== hostPort(next)) throw new Error('pi-team previously added a rule for another host or port. Remove that rule before trying again.');
        if (!(rule && matches(before, next))) {
          if (occupied(before, next.port)) throw new Error(`Tailscale port ${next.port} already has a Serve or Funnel rule. pi-team did not change it.`);
          attempted = true;
          await run(enable(next));
        }
        if (!matches(await inspect(), next)) throw new Error('Tailscale did not confirm an HTTPS rule restricted to the tailnet.');
        access.rule = next;
        save(access);
        update(current, raw => ({ ...raw, publicUrl: url }));
        ctx.ui.notify(`Decision pages will open at ${url} on your tailnet only.`, 'info');
      } catch (e) {
        let cleanup = '';
        if (attempted) {
          // A timed-out CLI can still have applied the rule. Undo only the matching rule.
          try { await removeRule(next); delete access.rule; }
          catch { cleanup = ' The Serve rule may still exist; check tailscale serve status.'; }
        }
        const manual = attempted ? `\nAfter resolving the issue, run:\n${['tailscale', ...enable(next)].join(' ')}\nThen set decisionPages.publicUrl in ${configPath}: "publicUrl": ${JSON.stringify(url)}` : '';
        warn(`Tailscale setup did not complete. Using local decision page links. ${String(e)}${cleanup}${manual}`);
      }
    } finally {
      delete access.busy;
      locked(`${answerPath}.lock`, () => save(access));
    }
  }

  return { config, setup };
}
