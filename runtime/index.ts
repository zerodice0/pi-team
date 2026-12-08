// The member runtime: how pi-team launches, controls and observes team members. Code outside
// runtime/ imports only this file. The default backend is pi-subagents; the native backend in
// runtime/native/ is imported lazily by the sessions that use it. See runtime/README.md.
export * from './pi-subagents/index.ts';
export * from './config.ts';
// Types only: erased at run time, so importing them loads nothing.
export type { LaunchRequest, MemberDefinition, RunDelivery, RunRecord } from './native/index.ts';
/** Loads the native backend. Call it only in a session that leads members, or in a member. */
export const loadNativeRuntime = () => import('./native/index.ts');
