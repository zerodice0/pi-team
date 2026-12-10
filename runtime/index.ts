// The member runtime: how pi-team launches, controls and observes team members. Code outside
// runtime/ imports only this file. Its backend in runtime/native/ is imported lazily by the sessions
// that use it (a lead, main mode, a member); every other session loads only config.ts and runs-view.ts.
// See runtime/README.md.
export * from './config.ts';
export { agySupport, agyTag, type AgySupport } from './acp/hello.ts';
export { openRuns, quotaPercent, runWorktree, teamRun, teamRunsReader, type RunView } from './runs-view.ts';
export { memberActions, type MemberActions } from './actions.ts';
export { readLive, runFolder, SessionTail, summarize, type LiveSnapshot, type SessionRecord, type Summary } from './viewer-data.ts';
// Types only: erased at run time, so importing them loads nothing.
export type { LaunchRequest, MemberDefinition, RunDelivery, RunRecord } from './native/index.ts';
/** Loads the backend. Call it only in a session that leads members, or in a member. */
export const loadNativeRuntime = () => import('./native/index.ts');
/** Loads the ACP backend inside a headless member host. */
export const loadAcpMemberRuntime = () => import('./acp/member-run.ts');
