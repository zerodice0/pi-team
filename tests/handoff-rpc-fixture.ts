import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { createHash } from 'node:crypto';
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
    // An installed pi-subagents tool, but no upstream status responder.
    pi.registerTool({ name: 'subagents_enable', label: 'Fixture subagents', description: 'Signals subagents availability.',
      parameters: Type.Object({}), async execute() { throw new Error('Not expected to run'); } });
    pi.registerCommand('fixture-work-status', { async handler(_args, ctx) {
      const probe: { version: 1; sessionId: string; status?: HandoffStatus } = { version: 1, sessionId: ctx.sessionManager.getSessionId() };
      pi.events.emit(HANDOFF_STATUS, probe);
      trace(`work-status ${probe.status?.noRun} ${probe.status?.clear}`);
    } });
    pi.registerCommand('fixture-hold', { async handler(_args, ctx) {
      pi.events.emit('subagent:async-started', { id: 'fixture-run', sessionId: ctx.sessionManager.getSessionId() });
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
  if (scenario === 'upstream-blocked' || scenario === 'upstream-clear') {
    let session: string | undefined;
    pi.on('session_start', (_event, ctx) => { session = ctx.sessionManager.getSessionFile() ?? ctx.sessionManager.getSessionId(); });
    pi.events.on('subagents:rpc:v1:request', raw => {
      const { requestId, method, params } = raw as { requestId: string; method: string; params: { includeSessionSwitchBlockers?: boolean } };
      if (method !== 'status' || !params.includeSessionSwitchBlockers) return;
      pi.events.emit(`subagents:rpc:v1:reply:${requestId}`, { version: 1, requestId, success: true, data: {
        sessionSwitchBlockers: { version: 1, sessionId: session, activeRunCount: 0, hasNestedWork: false,
          hasPendingResults: scenario === 'upstream-blocked', hasPendingSupervisorRequest: false },
      } });
    });
  }
  pi.events.on('pi-subagents:runtime-agent-register:v1', raw => {
    (raw as { result?: unknown }).result = { ok: true, registration: { dispose() {} } };
  });
  pi.on('before_agent_start', (e, ctx) => {
    if (e.messageType !== 'user') return;
    if (++users !== 2) return;
    if (scenario === 'running') pi.events.emit('subagent:async-started', { id: 'fixture-run', sessionId: ctx.sessionManager.getSessionId() });
    if (scenario === 'supervisor') pi.sendMessage({ customType: 'subagent_supervisor_request', content: 'Synthetic question', display: false, details: { requestId: 'fixture-question' } });
    if (scenario === 'notice' || scenario === 'upstream-clear') pi.events.emit('subagent:async-complete', { runId: 'fixture-run', sessionId: ctx.sessionManager.getSessionId() });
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
  pi.registerProvider('handoff-fixture', {
    baseUrl: 'https://example.invalid', apiKey: 'synthetic', api: 'handoff-fixture-api',
    models: [{ id: 'mock', name: 'Handoff fixture', reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 8_000 }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const prompt = JSON.stringify(context.messages.at(-1));
      const doc = prompt.includes('Write a Markdown handoff record');
      const tool = !toolRan && prompt.includes('use-fixture-tool');
      const peer = main && prompt.includes('fixture-peers') && prompt !== peersTurn;
      if (peer) peersTurn = prompt;
      if (doc) trace('document');
      const content = tool || peer ? [{ type: 'toolCall' as const, id: 'fixture-tool', name: peer ? 'team_peers' : 'handoff_fixture', arguments: {} }] : [{
        type: 'text' as const,
        text: doc ? ['Goal and user constraints', 'User decisions', 'State and verification', 'Open items and next step', 'Finished subagent runs', 'Worktrees, branches, files and artifacts']
          .map(h => `## ${h}\n\nSynthetic blue-sparrow.`).join('\n\n') : 'Synthetic blue-sparrow.',
      }];
      const input = main && !doc && !prompt.includes('Reply OK') ? 1_000 : 10_000;
      const message: AssistantMessage = { role: 'assistant', api: model.api, model: model.id, provider: model.provider, timestamp: Date.now(), content,
        stopReason: tool || peer ? 'toolUse' : 'stop', usage: { input, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: input + 20,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      queueMicrotask(() => { stream.push({ type: 'done', reason: message.stopReason as 'stop' | 'toolUse', message }); stream.end(); });
      return stream;
    },
  });
}
