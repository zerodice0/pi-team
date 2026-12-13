import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ownTeam, root, scopedTeams, teams } from '../registry.ts';
import { status } from '../board.ts';
import { send } from '../mailbox.ts';
import { pruneMainTeams } from '../main-team.ts';
import { HANDOFF_STATUS, type HandoffStatus } from '../handoff.ts';
import { saveOutcome, savePage, writeData } from '../decision-store.ts';

export default function fixture(pi: ExtensionAPI) {
  const scenario = process.env.HANDOFF_RPC_CASE;
  const trace = (message: string) => process.stderr.write(`fixture: ${message}\n`);
  let toolRan = false;
  let peersTurn: string | undefined;
  let users = 0;
  let lesson = false;
  if (scenario === 'autolearn') pi.events.on('compaction:gate', raw => {
    const gate = raw as { source: string; phase: string; defer: boolean };
    if (lesson || gate.source !== 'handoff' || gate.phase !== 'settled') return;
    lesson = true;
    gate.defer = true;
    pi.sendMessage({ customType: 'fixture-lesson', content: 'Synthetic lesson', display: false }, { triggerTurn: true });
  });
  if (scenario === 'duplicate') pi.registerCommand('handoff', { async handler() {} });
  if (scenario === 'repeat') {
    pi.registerCommand('fixture-work-status', { async handler(_args, ctx) {
      const probe: { version: 1; sessionId: string; status?: HandoffStatus } = { version: 1, sessionId: ctx.sessionManager.getSessionId() };
      pi.events.emit(HANDOFF_STATUS, probe);
      trace(`work-status ${probe.status?.noRun} ${probe.status?.clear}`);
    } });
    let held = false;
    pi.registerCommand('fixture-hold', { async handler() {
      if (held) return;
      held = true;
      // Registered after pi-team's responder, so it runs later and reports work still running.
      pi.events.on(HANDOFF_STATUS, raw => {
        const probe = raw as { status?: HandoffStatus };
        if (probe.status) probe.status = { ...probe.status, clear: false, noRun: false };
      });
    } });
  }
  const main = scenario?.startsWith('main-');
  if (main) {
    const slug = '0123456789abcdef0123456789abcdef';
    const dir = join(root, 'decision-pages');
    const stage = (when: string) => {
      const [team] = teams().filter(t => t.kind === 'main');
      if (!team) throw new Error('Fixture has no main team');
      const result = send(undefined, { to: `lead@${team.id}`, body: `fixture-mail-${when}` }, true);
      if (result[0]?.state !== 'sent') throw new Error(`Mail ${when} was not accepted: ${JSON.stringify(result)}`);
      if (when === 'before') {
        const owner = `main:${team.session}` as const;
        savePage(dir, { slug, owner, published: Date.now(), url: 'https://example.invalid/decision/',
          transport: { answersUrl: 'data:application/json,%7B%7D' }, page: { title: 'Fixture decision', language: 'en',
            questions: [{ id: 'pick', title: 'Pick one', context: '', visuals: [], options: [{ value: 'yes', label: 'Yes' }], freeText: false, note: false }] } });
        writeData(join(dir, 'owners', `${createHash('sha256').update(owner).digest('hex')}.json`), slug);
      }
      if (scenario === `main-${when}`) {
        if (!saveOutcome(dir, slug, { submittedAt: Date.now(), answers: { q1: 'yes' } })) throw new Error('Answer not accepted');
      }
      trace(`mail-${when} ${team.session}`);
    };
    pi.on('session_start', (e, ctx) => {
      if (e.reason === 'startup') pi.appendEntry('pi-team-main', { preset: 'claude' });
      if (e.reason === 'new') {
        if (scenario === 'main-slow') {
          // Advance past the former lease deadline without making the test wait a minute.
          const now = Date.now;
          Date.now = () => now() + 61_000;
          setTimeout(() => { Date.now = now; }, 20).unref();
          // Simulate pruning before claim, with no members or mail to keep the old team alive.
          pruneMainTeams(ctx.sessionManager.getSessionId());
          trace('pruned during delayed transfer');
        }
        stage('during'); // Old runtime is gone; the new main listener has not started.
        setTimeout(() => {
          stage('after');
          const viewer = { session: ctx.sessionManager.getSessionId() };
          const team = scopedTeams(ctx.cwd, viewer).here.find(t => t.kind === 'main' && ownTeam(t, viewer));
          trace(`board ${team?.id} ${team && status(team).lead?.sessionId}`);
        }, 20).unref();
      }
    });
    pi.registerCommand('fixture-before', { async handler() { stage('before'); } });
  }
  pi.on('before_agent_start', (e, ctx) => {
    if (e.messageType !== 'user') return;
    if (++users !== 2) return;
    if (scenario === 'main-running' || scenario === 'main-result') {
      // A member run of this main session: still running, or finished with its result not yet delivered.
      const [team] = teams().filter(t => t.kind === 'main' && t.session === ctx.sessionManager.getSessionId());
      if (!team) throw new Error('Fixture has no main team');
      const dir = join(root, team.id, 'runs', 'r-fixture1-00000a');
      mkdirSync(dir, { recursive: true });
      const now = Date.now();
      writeFileSync(join(dir, 'status.json'), JSON.stringify(scenario === 'main-running'
        ? { state: 'running', pid: process.pid, at: now, startedAt: now }
        : { state: 'done', at: now, startedAt: now, endedAt: now }));
      trace(`run ${scenario}`);
    }
  });
  pi.on('session_before_switch', () => {
    trace('before_switch');
    if (scenario === 'veto') return { cancel: true };
  });
  pi.on('turn_end', (e, ctx) => { if (e.toolResults.length) trace(`tool_turn idle=${ctx.isIdle()}`); });
  pi.registerTool({ name: 'handoff_fixture', label: 'Fixture', description: 'A synthetic tool.', parameters: Type.Object({}), async execute() {
    toolRan = true;
    return { content: [{ type: 'text', text: 'Synthetic result' + (scenario === 'fallback' ? ' result'.repeat(2_000) : '') }], details: {} };
  } });
  const provider = (ids: string[]): Parameters<typeof pi.registerProvider>[1] => ({
    baseUrl: 'https://example.invalid', apiKey: 'synthetic', api: 'handoff-fixture-api',
    models: [{ id: 'mock', name: 'Handoff fixture', reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 8_000 },
    { id: 'deep', name: 'Handoff fixture (reasoning)', reasoning: true, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 8_000 }].filter(m => ids.includes(m.id)),
    streamSimple(model, context, options) {
      trace(`reply ${model.id} ${options?.reasoning ?? 'off'}`);
      const stream = createAssistantMessageEventStream();
      const prompt = JSON.stringify(context.messages.at(-1));
      const doc = prompt.includes('Write a Markdown handoff record');
      const tool = !toolRan && prompt.includes('use-fixture-tool');
      const peer = main && prompt.includes('fixture-peers') && prompt !== peersTurn;
      if (peer) peersTurn = prompt;
      if (doc) trace('document');
      const content = tool || peer ? [{ type: 'toolCall' as const, id: 'fixture-tool', name: peer ? 'team_peers' : 'handoff_fixture', arguments: {} }] : [{
        type: 'text' as const,
        text: doc ? ['Goal and user constraints', 'User decisions', 'State and verification', 'Open items and next step', 'Finished member runs', 'Worktrees, branches, files and artifacts']
          .map(h => `## ${h}\n\nSynthetic blue-sparrow.`).join('\n\n') + `\n\n## Resume\nContinue: ${process.env.HANDOFF_RPC_RESUME === 'yes' ? 'yes' : 'no'}\nNext: Synthetic next step.\nReport: Synthetic report.` : 'Synthetic blue-sparrow.',
      }];
      const input = main && !doc && !prompt.includes('Reply OK') ? 1_000 : 10_000;
      const message: AssistantMessage = { role: 'assistant', api: model.api, model: model.id, provider: model.provider, timestamp: Date.now(), content,
        stopReason: tool || peer ? 'toolUse' : 'stop', usage: { input, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: input + 20,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      queueMicrotask(() => { stream.push({ type: 'done', reason: message.stopReason as 'stop' | 'toolUse', message }); stream.end(); });
      return stream;
    },
  });
  pi.registerProvider('handoff-fixture', provider(['mock', 'deep']));
  // The model the previous session ran on is gone from the replacement session.
  pi.on('session_start', event => { if (event.reason === 'new' && process.env.HANDOFF_RPC_DROP === 'yes') pi.registerProvider('handoff-fixture', provider(['mock'])); });
  // A preset candidate becomes signed in only in the replacement session, as when a login finishes during the handoff.
  pi.on('session_start', event => {
    if (event.reason !== 'new' || process.env.HANDOFF_RPC_LATE !== 'yes') return;
    pi.registerProvider('anthropic', { ...provider(['deep']), models: [{ id: 'claude-opus-5-5', name: 'Late opus', reasoning: true, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 8_000 }] });
  });
}
