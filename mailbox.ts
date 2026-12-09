import type { CustomMessageEntryDraft, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { randomBytes } from 'node:crypto';
import { statSync, watch } from 'node:fs';
import { join } from 'node:path';
import { agentMailNotice, fenceAgentText, plainText } from './fence.ts';
import { mainInboxTransfer, mainInboxTransferPath, mainLeadLive, processIdentity, type MainInboxTransfer } from './main-team.ts';
import { displayedTask, maskSecrets } from './step.ts';
import { formatProgress } from './progress.ts';
import { addressPattern, exists, getLead, getTeam, isLive, ledger, locked, log, members, mkdir, namePattern, names, participantProgress, readJson, remove, root, scopedTeams, stepSeconds, teamDir, teams, text, writeJson, type Participant, type LedgerEntry, type CheckpointMail, type ToolReply } from './registry.ts';

export type Address = { team: string; key: string };
interface Message {
  v: 1; id: string; team: string; from: string; to: string; replyTo?: string; subject?: string;
  body: string; refs?: string[]; hops: number; sentAt: number; mainLeads?: string[]; listener?: string; passive?: true; checkpoint?: CheckpointMail;
  /** The sender waits for a reply (team_send kind "question"). */
  question?: true;
}
const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function ulid(at: number) {
  let bits = (BigInt(at) << 80n) | BigInt(`0x${randomBytes(10).toString('hex')}`);
  let id = '';
  for (let i = 0; i < 26; i++, bits >>= 5n) id = alphabet[Number(bits & 31n)] + id;
  return id;
}
const idPattern = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const mailbox = (team: string, key: string) => join(teamDir(team), 'inbox', key);
const address = (a?: Address) => a ? `${a.key}@${a.team}` : 'main';
const senderTeam = (m: Message) => m.from.includes('@') ? m.from.split('@')[1] : undefined;
export function fromMainSession(mail: { from?: string; mainLeads?: readonly string[] }, lookup = getTeam) {
  if (mail.from === 'main') return true;
  if (!mail.from?.startsWith('lead@')) return false;
  const id = mail.from.slice(5);
  if (!namePattern.test(id)) return false;
  if (mail.mainLeads?.includes(id)) return true;
  try { return lookup(id)?.kind === 'main'; } catch { return false; }
}
function transition(m: Message, event: LedgerEntry['event'], reason?: string) {
  const { id, from, to, replyTo, subject, body, passive } = m;
  const entry = { event, at: Date.now(), id, from, to, replyTo, subject, body: event === 'sent' ? body : undefined, reason, mainLeads: m.mainLeads, passive, checkpoint: event === 'sent' ? m.checkpoint : undefined };
  log(m.team, entry);
  const src = senderTeam(m);
  if (src && src !== m.team && getTeam(src)) log(src, entry);
}
export function recipients(sender: Address | undefined, to: string, registry = { getTeam, teams, members }): Address[] {
  if (!sender || (sender.key === 'lead' && to.startsWith('lead@'))) {
    if (!to.startsWith('lead@')) throw new Error('The main session can only send to lead@<team>.');
    const dest = to.slice(5);
    if (dest === '*') {
      if (!sender || registry.getTeam(sender.team)?.kind === 'main') throw new Error('Use an exact lead@<team> address.');
      return registry.teams().filter(t => t.kind !== 'main' && t.id !== sender.team).map(t => ({ key: 'lead', team: t.id }));
    }
    const team = namePattern.test(dest) && registry.getTeam(dest);
    if (!team || dest === sender?.team) throw new Error(`No other team lead at ${to}.`);
    return [{ key: 'lead', team: dest }];
  }
  if (!sender || to.includes('@') || (sender.key === 'lead' && (to === 'lead' || to === '*'))) {
    throw new Error(sender?.key === 'lead' ? 'Leads can only send to their own members or lead@<other team>.' : 'Members can only send within their own team.');
  }
  if (to === '*') return [{ key: 'lead', team: sender.team }, ...registry.members(sender.team).filter(m => m.key !== sender.key && isLive(m)).map(m => ({ key: m.key, team: sender.team }))];
  if (to === 'lead') return [{ key: to, team: sender.team }];
  if (!addressPattern.test(to)) throw new Error(`Invalid member address: ${to}`);
  return [{ key: to, team: sender.team }];
}
export const sendParams = Type.Object({ to: Type.String(), body: Type.String(), subject: Type.Optional(Type.String({ maxLength: 256 })),
  replyTo: Type.Optional(Type.String()), refs: Type.Optional(Type.Array(Type.String({ maxLength: 1024 }), { maxItems: 16 })),
  kind: Type.Optional(Type.Union([Type.Literal('progress'), Type.Literal('question')], { description: 'progress: no turn for the reader' })) });
interface Send { to: string; body: string; subject?: string; replyTo?: string; refs?: string[]; checkpoint?: CheckpointMail; kind?: 'progress' | 'question' }
interface SendResult { id?: string; to: string; state: string; reason?: string; existingCheckpoint?: { at: number; progress: CheckpointMail } }
function storedMessages(owner: Address) {
  const dir = mailbox(owner.team, owner.key);
  return names(dir).sort().filter(n => n.endsWith('.json') && idPattern.test(n.slice(0, -5)))
    .map(n => readJson<Message>(join(dir, n))).filter((m): m is Message => !!m);
}
function history(team: string) {
  const events = ledger(team);
  const states = new Map<string, LedgerEntry>();
  const delivered = new Set<string>();
  for (const event of events) if (event.id) {
    if (event.event === 'delivered') {
      delivered.add(event.id);
      const old = states.get(event.id)?.event;
      if (old === 'closed' || old === 'replied') continue;
    }
    states.set(event.id, event);
  }
  return { events, states, delivered };
}
// Mail whose inbox file has no ledger entry: its sender died between writing the file and recording it.
// Callers hold the mail lock, which a send holds from its first write to its last, so no send is in
// progress. The entry is written from the file, and the mail is then delivered like any other.
function adoptUnrecorded(owner: Address) {
  const dir = mailbox(owner.team, owner.key);
  const files = names(dir).filter(n => n.endsWith('.json') && idPattern.test(n.slice(0, -5)));
  if (!files.length) return;
  const { states } = history(owner.team);
  for (const name of files) {
    if (states.has(name.slice(0, -5))) continue;
    const m = readJson<Message>(join(dir, name));
    if (m && m.id === name.slice(0, -5) && m.team === owner.team) transition(m, 'sent');
  }
}
/** Records every unrecorded mail file in the team's inboxes. The caller holds the mail lock. Closing a team uses it so such mail is archived with a ledger entry. */
export function adoptUnrecordedMail(team: string) {
  const inbox = join(teamDir(team), 'inbox');
  // Only the folders of receivers: the inbox also holds files such as listener records or a stray .DS_Store.
  for (const key of names(inbox)) {
    if ((key === 'lead' || addressPattern.test(key)) && isDirectory(join(inbox, key))) adoptUnrecorded({ team, key });
  }
}
const isDirectory = (path: string) => { try { return statSync(path).isDirectory(); } catch { return false; } };
const MAIN_WINDOW_MS = 24 * 60 * 60_000;
export function teamMailCount(events: readonly Pick<LedgerEntry, 'event' | 'at'>[], main: boolean, now: number) {
  return events.filter(e => e.event === 'sent' && (!main || e.at > now - MAIN_WINDOW_MS)).length;
}
interface MainListener { token: string; pid: number; startedAt: number }
const mailLock = join(root, '.mail.lock');
export function releaseMainInboxTransfer(team: string, token: string) {
  locked(mailLock, () => {
    const path = mainInboxTransferPath(team);
    const row = readJson<MainInboxTransfer>(path);
    // Cancellation has the exact in-process token; no liveness probe is needed to release it.
    if (row?.pid === process.pid && row.token === token) remove(path);
  });
}
const listenerPath = (team: string, lead: Pick<Participant, 'pid' | 'startedAt'>) =>
  join(teamDir(team), 'inbox', `.lead-listener-${lead.pid}-${lead.startedAt}.json`);
function listenerFor(team: string, session?: string) {
  const lead = getLead(team);
  const transfer = mainInboxTransfer(team, lead);
  if (transfer) return transfer;
  if (!lead || !Number.isSafeInteger(lead.pid) || !Number.isSafeInteger(lead.startedAt) || lead.state === 'stopped') return;
  const listener = readJson<MainListener>(listenerPath(team, lead));
  return listener && lead.pid === listener.pid && lead.startedAt === listener.startedAt && mainLeadLive(lead, session) ? listener : undefined;
}
export function sendProgressUpdate(sender: Address, body: string) {
  return send(sender, { to: 'lead', subject: 'Progress update', body: maskSecrets(body) }, true);
}
export function send(sender: Address | undefined, p: Send, passive: true | undefined = p.kind === 'progress' ? true : undefined): SendResult[] {
  const bytes = Buffer.byteLength(p.body, 'utf8');
  if (bytes > 4096) throw new Error(`Message body is ${bytes} UTF-8 bytes; the limit is 4096. Put the long content in a file and send its path in the body or refs.`);
  if (!p.body.trim()) throw new Error(`Message body is blank (${bytes} UTF-8 bytes); provide 1–4096 UTF-8 bytes of text.`);
  if (p.replyTo && !idPattern.test(p.replyTo)) throw new Error('Invalid replyTo ID. Use team_inbox to copy a received message ID.');
  return locked(mailLock, () => {
    if (sender && !getTeam(sender.team)) throw new Error('Your team is closed.');
    const targets = recipients(sender, p.to);
    if (!targets.length) throw new Error('There are no recipients.');
    const peers = new Map(targets.map(d => [d, getTeam(d.team)]));
    const listeners = new Map<Address, MainListener | undefined>();
    for (const [d, team] of peers) if (d.key === 'lead' && team?.kind === 'main') listeners.set(d, listenerFor(d.team, team.session));
    const offline = (d: Address) => listeners.has(d) && !listeners.get(d);
    const unavailable = (d: Address) => `Main lead ${address(d)} is not listening; mail was not delivered.`;
    const dest = targets.filter(d => !offline(d));
    if (!dest.length && !p.checkpoint) throw new Error(unavailable(targets[0]));
    const src = sender?.team;
    const parent = p.replyTo && sender ? storedMessages(sender).find(m => m.id === p.replyTo) : undefined;
    if (p.replyTo && (!parent || dest.length !== 1 || address(dest[0]) !== parent.from)) throw new Error('Use team_inbox to copy a received message ID for replyTo and send the reply to its original sender.');
    const hops = parent ? parent.hops + 1 : 1;
    if (hops > 5) throw new Error('Message hop limit is 5.');
    const now = Date.now();
    if (p.checkpoint && sender) adoptUnrecorded({ team: sender.team, key: 'lead' });
    const scope = new Map([...new Set([...dest.map(d => d.team), ...(src ? [src] : [])])].map(team => [team, history(team)]));
    const from = address(sender);
    if (p.checkpoint && src && targets.length === 1 && targets[0].key === 'lead' && targets[0].team === src) {
      const to = address(targets[0]);
      const { events, states, delivered } = scope.get(src)!;
      const { sessionId, level } = p.checkpoint;
      // Mail is the durable record when saving run stats fails. Recover the highest
      // qualifying notice under the send lock, so a restored session cannot regress.
      let prior: (LedgerEntry & { id: string; checkpoint: CheckpointMail }) | undefined;
      for (const event of events) {
        const { id, checkpoint } = event;
        if (event.event !== 'sent' || !id || event.from !== from || event.to !== to || checkpoint?.sessionId !== sessionId ||
            checkpoint.level < level || (prior && checkpoint.level <= prior.checkpoint.level)) continue;
        // The sent entry follows the inbox write, and mail from a sender that died between the two was
        // adopted above; mail from older versions has the entry first. Verify the delivery or mailbox entry.
        if (delivered.has(id) || (states.get(id)?.event !== 'undelivered' && idPattern.test(id) && exists(join(mailbox(src, 'lead'), `${id}.json`)))) {
          prior = { ...event, id, checkpoint };
        }
      }
      if (prior) return [{ id: prior.id, to, state: 'sent', existingCheckpoint: { at: prior.at, progress: prior.checkpoint } }];
    }
    if (!dest.length) throw new Error(unavailable(targets[0]));
    if (parent && src) {
      const state = scope.get(src)!.states.get(parent.id)?.event;
      if (state === 'closed' || state === 'undelivered') throw new Error('Cannot reply to a closed or undelivered message. Use team_inbox to find an open message ID, or send without replyTo.');
    }
    const mainRate = join(root, 'main-rate.json');
    const recent = passive ? [] : sender
      ? scope.get(sender.team)!.events.filter(e => e.event === 'sent' && !e.passive && e.at > now - 60_000 && e.from === from).map(e => e.at)
      : (readJson<number[]>(mainRate) ?? []).filter(at => at > now - 60_000);
    if (!passive && recent.length + dest.length > 20) throw new Error('Sender limit is 20 messages per minute.');
    for (const [team, { events }] of scope) {
      const main = getTeam(team)?.kind === 'main';
      if (teamMailCount(events, main, now) + dest.filter(d => team === src || d.team === team).length > 500) {
        throw new Error(`Team ${team} message limit is 500${main ? ' per 24 hours' : ''}.`);
      }
    }
    if (!sender) writeJson(mainRate, [...recent, ...dest.map(() => now)]);
    return targets.map(d => {
      if (offline(d)) return { to: address(d), state: 'undelivered', reason: unavailable(d) };
      const mainLeads = [sender, d].flatMap(a => a?.key === 'lead' && getTeam(a.team)?.kind === 'main' ? [a.team] : []);
      const message: Message = { v: 1, id: ulid(now), team: d.team, from, to: address(d), replyTo: p.replyTo, subject: p.subject, body: p.body,
        refs: p.refs, hops, sentAt: now, checkpoint: p.checkpoint, listener: listeners.get(d)?.token, passive, ...(p.kind === 'question' ? { question: true as const } : {}), ...(mainLeads.length ? { mainLeads } : {}) };
      // The inbox file is written before the ledger says 'sent', so a sender that dies between the two
      // leaves mail a receiver can still find (see adoptUnrecorded), and never a ledger entry for mail
      // that does not exist.
      const refused = (reason: string) => { transition(message, 'sent'); transition(message, 'undelivered', reason); return { id: message.id, to: message.to, state: 'undelivered' }; };
      if (d.key !== 'lead' && !members(d.team).some(m => m.key === d.key && isLive(m))) return refused('Member is not live.');
      try { writeJson(join(mailbox(d.team, d.key), `${message.id}.json`), message); }
      catch (e) { return refused(`Mailbox write failed: ${String(e)}`); }
      transition(message, 'sent');
      if (parent) transition(parent, 'replied');
      return { id: message.id, to: message.to, state: 'sent' };
    });
  });
}
// Mail from the main session carries the user's instructions. A team's own lead is the recipient's
// principal. Anything else (another team's lead, a member) is text another agent wrote, which a prompt
// injection can steer, so the reader is told it is data and not the user's approval.
export { agentMailNotice };
export const isAgentMail = (m: Pick<Message, 'from' | 'team' | 'mainLeads'>) => !fromMainSession(m) && m.from !== `lead@${m.team}`;
// Another agent's text is fenced between two lines that carry the message's own ID. The ID is chosen when
// the message is stored, so the sender cannot write the fence into the body, and a body that imitates a
// "Team message ... from main" header stays inside the fence.
export function renderMessage(m: Pick<Message, 'id' | 'from' | 'team' | 'mainLeads' | 'replyTo' | 'subject' | 'body' | 'refs'>) {
  const agent = isAgentMail(m);
  // A subject is one line of the header; line breaks in it would start a header of its own.
  const subject = m.subject && plainText(agent ? m.subject.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ') : m.subject);
  const header = `Team message ${m.id} from ${m.from}${m.replyTo ? ` (reply to ${m.replyTo})` : ''}${subject ? `: ${subject}` : ''}`;
  // Refs sit outside the fence, so each one is reduced to plain text on one line: no control character
  // or line separator can start a line that looks like a header.
  const refs = m.refs?.length ? `\nRefs: ${m.refs.map(ref => ref.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').trim()).join(', ')}` : '';
  if (!agent) return `${header}\n${plainText(m.body)}${refs}`;
  return `${header}\n${fenceAgentText('message', m.id, m.from, m.body)}${refs}`;
}
function deadlock(owner: Address) {
  const path = join(teamDir(owner.team), 'wait-release.json');
  const lead = getLead(owner.team);
  const live = [lead, ...members(owner.team)].filter((p): p is Participant => !!p && isLive(p));
  const self = live.find(p => p.key === owner.key);
  if (self?.waitSince === undefined) return false;
  const identity = (p: Participant) => `${p.sessionId}:${p.waitSince}`;
  const key = identity(self);
  if (readJson<string[]>(path)?.includes(key)) return true;
  if (live.some(p => p.waitSince === undefined || Date.now() - p.waitSince < 5000)) return false;
  return locked(join(root, `.wait-${owner.team}.lock`), () => {
    const current = [getLead(owner.team), ...members(owner.team)].filter((p): p is Participant => !!p && isLive(p));
    if (readJson<string[]>(path)?.includes(key)) return true;
    if (!current.length || current.some(p => p.waitSince === undefined || Date.now() - p.waitSince < 5000)) return false;
    writeJson(path, current.map(identity), false);
    return true;
  });
}
// A headless member's bridge acknowledges the steer before the mailbox records delivery.
export type MemberMailDelivery = (text: string, mailId: string) => boolean;
export function mailboxReceiver(pi: ExtensionAPI, getOwner: () => Address | undefined, available?: () => void, mainLead?: () => Participant | undefined,
  deliverMemberMail?: MemberMailDelivery) {
  let drain: (() => void) | undefined;
  let paused = false;
  let reconcile: ((aborted: boolean) => void) | undefined;
  let close: (() => void) | undefined;
  let beforeSettle: (() => CustomMessageEntryDraft[] | undefined) | undefined;
  let lease: MainListener | undefined;
  let listeningTeam: string | undefined;
  const stop = () => {
    const cleanup = close;
    close = drain = reconcile = beforeSettle = undefined;
    lease = listeningTeam = undefined;
    cleanup?.();
  };
  const start = (ctx: ExtensionContext, transferToken?: string) => {
    const a = getOwner();
    const lead = mainLead?.();
    if (a && lease && listeningTeam === a.team && lease.startedAt === lead?.startedAt &&
        readJson<MainListener>(listenerPath(a.team, lease))?.token === lease.token) return;
    stop();
    if (!a) {
      if (transferToken) throw new Error('The main inbox has no incoming owner.');
      return;
    }
    const dir = mailbox(a.team, a.key);
    const member = a.key !== 'lead';
    mkdir(dir);
    const listener = mainLead ? locked(mailLock, () => {
      const row = getLead(a.team);
      if (!row || row.pid !== process.pid || row.startedAt === undefined || row.startedAt !== lead?.startedAt) return;
      const transfer = transferToken ? mainInboxTransfer(a.team, row) : undefined;
      if (transferToken && (transfer?.token !== transferToken || transfer.pid !== process.pid ||
          exists(listenerPath(a.team, transfer)))) return;
      const next = { token: transfer?.token ?? randomBytes(16).toString('hex'), pid: row.pid, startedAt: row.startedAt };
      const path = listenerPath(a.team, next);
      writeJson(path, next, false);
      if (transfer) remove(mainInboxTransferPath(a.team));
      // Other leases belong to older owners. Their filename cannot name the new lease.
      const inbox = join(teamDir(a.team), 'inbox');
      for (const name of names(inbox)) if (/^\.lead-listener-\d+-\d+\.json$/.test(name) && join(inbox, name) !== path) remove(join(inbox, name));
      return next;
    }) : undefined;
    if (mainLead && !listener) { if (transferToken) throw new Error('The main inbox transfer reservation was lost.'); return; }
    lease = listener;
    listeningTeam = a.team;
    const ownsListener = () => {
      if (!listener) return true;
      const row = getLead(a.team);
      return row?.pid === listener.pid && row.startedAt === listener.startedAt &&
        readJson<MainListener>(listenerPath(a.team, listener))?.token === listener.token;
    };
    const seen = new Set<string>();
    const queued = new Set<string>();
    const announced = new Set<string>();
    let settled: boolean | undefined;
    const scan = () => {
      if (paused || !ownsListener()) return;
      const pending = names(dir).sort().filter(n => !seen.has(n) && n.endsWith('.json') && idPattern.test(n.slice(0, -5)));
      if (!pending.length) { settled = undefined; return; }
      locked(mailLock, () => {
        if (!ownsListener()) return;
        // Check entries, not the queue or a message event emitted before Pi persists it. Looking
        // across the session tree also prevents redelivery after navigating off an entered branch.
        const entered = deliverMemberMail ? new Set<string>() : new Set(ctx.sessionManager.getEntries().flatMap(e => e.type === 'custom_message' && e.customType === 'pi-team-mail'
          ? [(e.details as { id?: string } | undefined)?.id] : []));
        adoptUnrecorded(a);
        const { states, delivered } = history(a.team);
        for (const filename of pending) {
          const m = readJson<Message>(join(dir, filename));
          if (!m) continue;
          const state = states.get(m.id)?.event;
          if (!state || delivered.has(m.id) || state === 'undelivered') { seen.add(filename); continue; }
          if (entered.has(m.id)) {
            transition(m, 'delivered');
            seen.add(filename);
            queued.delete(m.id);
            continue;
          }
          if (listener && m.listener !== listener.token) {
            transition(m, 'undelivered', 'The main lead stopped listening before delivery.');
            seen.add(filename);
            continue;
          }
          if (state === 'closed') { seen.add(filename); continue; }
          if (deliverMemberMail) {
            // Progress mail can wake team_wait but cannot start a provider prompt. Leave it in the inbox.
            if (!m.passive) {
              if (!deliverMemberMail(renderMessage(m), m.id)) continue;
              transition(m, 'delivered');
              seen.add(filename);
            }
            if (!announced.has(m.id)) { announced.add(m.id); available?.(); }
            continue;
          }
          // An idle member has finished its run and may exit at any moment. Mail entered now would count
          // as delivered but never be read, so keep it in the inbox: the next run, or the exit record
          // ('undelivered'), accounts for it. Mail that comes while the member works is entered as before.
          if (member && ctx.isIdle()) continue;
          if (queued.has(m.id) && settled === undefined) continue;
          const retryAfterAbort = queued.has(m.id) && settled === true;
          // An abort may have cleared the steer queue. Recover the message without starting a
          // new turn against the user's intent; it is present when the user next prompts.
          // Pi appends passive mail immediately when idle or at the end of the current turn.
          // Do not steer a running lead or start a turn just to read an update.
          pi.sendMessage({ customType: 'pi-team-mail', content: renderMessage(m), display: true, details: m },
            { deliverAs: 'steer', triggerTurn: !m.passive && !retryAfterAbort && (a.key === 'lead' || !ctx.isIdle()) });
          queued.add(m.id);
          if (!announced.has(m.id)) { announced.add(m.id); available?.(); }
        }
        settled = undefined;
      });
    };
    // A member about to settle gets the mail that is still waiting as entries of this run and one more
    // turn to act on it. Progress-only (passive) mail alone does not buy that turn.
    beforeSettle = () => {
      if (!member || paused) return;
      return locked(mailLock, () => {
        const entered = new Set(ctx.sessionManager.getEntries().flatMap(e => e.type === 'custom_message' && e.customType === 'pi-team-mail'
          ? [(e.details as { id?: string } | undefined)?.id] : []));
        adoptUnrecorded(a);
        const { states, delivered } = history(a.team);
        const waiting = names(dir).sort().filter(n => n.endsWith('.json') && idPattern.test(n.slice(0, -5)))
          .map(n => readJson<Message>(join(dir, n)))
          .filter((m): m is Message => !!m && states.get(m.id)?.event === 'sent' && !delivered.has(m.id) && !entered.has(m.id) && !queued.has(m.id));
        if (!waiting.some(m => !m.passive)) return;
        for (const m of waiting) { queued.add(m.id); announced.add(m.id); }
        available?.();
        return waiting.map(m => ({ type: 'custom_message' as const, customType: 'pi-team-mail', content: renderMessage(m), display: true, details: m }));
      });
    };
    const safeDrain = () => { try { scan(); } catch (e) { if (ctx.hasUI) ctx.ui.notify(String(e), 'warning'); else console.error(e); } };
    drain = safeDrain;
    reconcile = aborted => { settled = aborted; safeDrain(); };
    let watcher: ReturnType<typeof watch> | undefined;
    try {
      watcher = watch(dir, { persistent: false }, safeDrain);
      watcher.on('error', () => watcher?.close());
    } catch { /* Delivery can still use the fallback timer if filesystem watching is unavailable. */ }
    const timer = setInterval(safeDrain, 1000).unref();
    const initial = setTimeout(safeDrain, 0).unref();
    close = () => {
      watcher?.close(); clearInterval(timer); clearTimeout(initial);
      // An ordinary close invalidates the lease immediately. During handoff, keep the
      // token reserved and remove the old listener under the same lock used to claim it.
      if (listener) {
        const removeOwned = () => {
          const path = listenerPath(a.team, listener);
          if (readJson<MainListener>(path)?.token === listener.token) remove(path);
        };
        if (paused) locked(mailLock, removeOwned); else removeOwned();
      }
    };
  };
  if (!deliverMemberMail) {
    pi.on('turn_end', () => { drain?.(); });
    pi.on('agent_settled', e => { reconcile?.(e.aborted); });
    pi.on('agent_before_settle', event => {
      let entries: CustomMessageEntryDraft[] | undefined;
      try { entries = beforeSettle?.(); } catch (e) { console.error(e); }
      return entries?.length ? { entries: [...event.entries, ...entries], continue: true } : undefined;
    });
  }
  pi.on('session_shutdown', stop);
  const handoff = (action: 'check' | 'freeze' | 'release') => {
    const a = getOwner();
    if (action === 'release') {
      if (paused && a && lease) releaseMainInboxTransfer(a.team, lease.token);
      paused = false; drain?.(); return true;
    }
    if (!a || !drain) return false;
    return locked(mailLock, () => {
      adoptUnrecorded(a);
      const { states, delivered } = history(a.team);
      // Validate each filename, not just successfully parsed records. An absent or unrecognized
      // ledger transition is not clearance to move the receiving session.
      const dir = mailbox(a.team, a.key);
      if (!exists(dir)) return false;
      for (const name of names(dir)) {
        const id = name.slice(0, -5);
        if (!name.endsWith('.json') || !idPattern.test(id)) continue;
        const message = readJson<Message>(join(dir, name));
        const state = states.get(id)?.event;
        if (message?.id !== id || (!delivered.has(id) && state !== 'undelivered' && state !== 'closed')) return false;
      }
      if (mainLead && (!lease || listenerFor(a.team, getTeam(a.team)?.session)?.token !== lease.token)) return false;
      if (action === 'freeze') {
        if (lease) {
          const identity = processIdentity(lease.pid);
          if (!identity) return false;
          writeJson(mainInboxTransferPath(a.team), { ...lease, processIdentity: identity } satisfies MainInboxTransfer, false);
        }
        paused = true;
      }
      return true;
    });
  };
  return { start, stop, drain: () => drain?.(), handoff, transferToken: () => paused ? lease?.token : undefined };
}

function requireOwner(getOwner: () => Address | undefined) {
  const a = getOwner();
  if (!a) throw new Error('Team session is not registered.');
  return a;
}
export function registerPeerTool(pi: ExtensionAPI, getOwner: () => Address | undefined) {
  pi.registerTool({ name: 'team_peers', label: 'Team peers', description: 'List team addresses, assigned tasks and current steps with elapsed seconds. Leads may also see other lead addresses.', parameters: Type.Object({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    async execute(_id, _p, _signal, _update, ctx) {
      const a = requireOwner(getOwner);
      const now = Date.now();
      // Keep only the fields needed to identify peers and see what they are doing; omit full results.
      const identity = (p: Participant) => ({ key: p.key, state: p.state, task: displayedTask(p.task, p.role) });
      const testStep = (p: Participant) => {
        const progress = participantProgress(p, now);
        if (progress) return { step: formatProgress(progress, now), stepFor: stepSeconds(p, now), progress };
        return isLive(p) ? { step: p.step, stepFor: stepSeconds(p, now) } : {};
      };
      const brief = (p: Participant) => ({ ...identity(p), role: p.role, ...(p.model ? { model: p.model.split('/').pop() } : {}),
        ...(isLive(p) ? { tool: p.tool } : {}), ...testStep(p),
        ...(p.error ? { error: p.error.replace(/\s+/g, ' ').slice(0, 200) } : {}) });
      const lead = getLead(a.team);
      const rows = members(a.team);
      return text(JSON.stringify({ self: a.key, team: a.team, lead: lead ? brief(lead) : 'not registered', live: rows.filter(isLive).map(brief),
        finished: rows.filter(m => !isLive(m)).map(p => ({ ...identity(p), ...testStep(p) })),
        ...(a.key === 'lead' ? { otherLeads: [...new Set([
          ...teams().filter(t => t.kind !== 'main'),
          ...scopedTeams(ctx.cwd, { session: ctx.sessionManager.getSessionId() }).here.filter(t => t.kind === 'main'),
        ].filter(t => t.id !== a.team).map(t => address({ team: t.id, key: 'lead' })))] } : {}) }));
    } });
}
export function registerSendTool(pi: ExtensionAPI, getOwner: () => Address | undefined, mainSession = false) {
  pi.registerTool({ name: 'team_send', label: 'Send team message', description: mainSession
    ? 'Send a message to your own member by key (in main mode) or to an exact lead@<team> address. Use replyTo with a received message ID for a threaded reply. To assign work to a named team, use team_delegate instead.'
    : 'Send to a peer address. Use replyTo with the received message ID for a threaded reply.', parameters: sendParams,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async execute(_id, p) { return text(JSON.stringify(send(mainSession ? getOwner() : requireOwner(getOwner), p))); } });
}
// The loader and main mode share the same tool definition regardless of which enables it first.
export function mainMailTools(pi: ExtensionAPI, owner: () => Address | undefined) {
  let peersRegistered = false, sendRegistered = false;
  let mode = false, loader = false;
  const sync = () => {
    if (mode && !peersRegistered) { registerPeerTool(pi, owner); peersRegistered = true; }
    if ((mode || loader) && !sendRegistered) { registerSendTool(pi, owner, true); sendRegistered = true; }
    const active = new Set(pi.getActiveTools());
    if (mode) active.add('team_peers'); else active.delete('team_peers');
    if (mode || loader) active.add('team_send'); else active.delete('team_send');
    pi.setActiveTools([...active]);
  };
  pi.on('session_start', sync);
  pi.on('session_shutdown', () => { loader = false; mode = false; });
  return { mode(enabled: boolean) { mode = enabled; sync(); }, load() { loader = true; sync(); } };
}
export function registerMailbox(pi: ExtensionAPI, getOwner: () => Address | undefined, update: (state: Participant['state']) => void,
  deliverMemberMail?: MemberMailDelivery) {
  let lastDelivery = 0;
  let waiting = false;
  let waiter: (() => void) | undefined;
  let cancelWait: (() => void) | undefined;
  const owner = () => requireOwner(getOwner);
  const receiver = mailboxReceiver(pi, getOwner, () => { lastDelivery++; waiter?.(); }, undefined, deliverMemberMail);
  pi.on('session_start', (_e, ctx) => receiver.start(ctx));
  pi.on('session_shutdown', () => {
    cancelWait?.();
    const a = getOwner();
    if (!a || a.key === 'lead') return;
    locked(join(root, '.mail.lock'), () => {
      adoptUnrecorded(a);
      const { states } = history(a.team);
      for (const m of storedMessages(a)) if (states.get(m.id)?.event === 'sent') transition(m, 'undelivered', 'Member exited before delivery.');
    });
  });
  registerPeerTool(pi, getOwner);
  registerSendTool(pi, getOwner);
  pi.registerTool({ name: 'team_inbox', label: 'Team inbox', description: 'Read received messages or close a message by ID.', parameters: Type.Object({ close: Type.Optional(Type.String()) }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async execute(_id, p) {
      const a = owner();
      if (p.close) locked(join(root, '.mail.lock'), () => {
        adoptUnrecorded(a);
        const m = storedMessages(a).find(m => m.id === p.close);
        if (!m) throw new Error('Message not found.');
        const state = history(a.team).states.get(m.id)?.event;
        if (state === 'delivered' || state === 'replied') transition(m, 'closed');
      });
      const { states } = history(a.team);
      return text(storedMessages(a).filter(m => states.get(m.id)?.event !== 'closed').map(renderMessage).join('\n\n') || 'Inbox empty.');
    } });
  pi.registerTool({ name: 'team_wait', label: 'Wait for team mail', description: 'Wait for mail for at most 120 seconds; returns early on team deadlock.', parameters: Type.Object({ seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 120 })) }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    async execute(_id, p, signal, _update, ctx: ExtensionContext) {
      if (waiting) throw new Error('Already waiting for mail.');
      const a = owner();
      const baseline = lastDelivery;
      const started = Date.now();
      const seconds = p.seconds ?? 120;
      if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 120) throw new Error('Wait must be between 1 and 120 seconds.');
      waiting = true;
      try {
        update('waiting');
        const { promise, resolve } = Promise.withResolvers<ToolReply>();
        const finish = (reason: string) => {
          clearInterval(timer); signal?.removeEventListener('abort', abort); waiter = cancelWait = undefined;
          resolve(text(reason));
        };
        const abort = () => finish('Wait cancelled.');
        cancelWait = () => finish('Session ended.');
        waiter = () => { if (lastDelivery > baseline) finish('New team mail is available.'); };
        const timer = setInterval(() => {
          if (Date.now() >= started + seconds * 1000) return finish('Wait timed out.');
          try {
            if (deadlock(a)) {
              const message = 'Team deadlock: all live participants waited for 5 seconds.';
              if (ctx.hasUI) ctx.ui.notify(message, 'warning');
              finish(message);
            }
          } catch (e) { finish(`Could not check team wait state: ${String(e)}`); }
        }, 250);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        else try { receiver.drain(); } catch (e) { finish(`Could not read team inbox: ${String(e)}`); }
        return await promise;
      } finally { waiting = false; update('working'); }
    } });
  return (action: 'check' | 'freeze' | 'release') => action === 'release' ? receiver.handoff(action) : !waiting && receiver.handoff(action);
}
