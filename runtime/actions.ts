// What a person can do to a member from a screen, the same things the member_steer, member_stop and
// member_resume tools do. The tools register these in a session that leads members (native/tools.ts);
// a viewer reads them here, so that it neither loads the backend nor repeats what the tools do.
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

export interface MemberActions {
  /** Adds guidance to a running member. `from: 'user'` marks it as the user's own words. */
  steer(run: string, message: string, from?: 'user'): string;
  /** `interrupt` ends the current turn and leaves the run resumable; `stop` ends the run. */
  stop(run: string, mode?: 'interrupt' | 'stop'): string;
  /** Continues an ended or paused run in its own session; the result arrives as a message, as with member_resume. */
  resume(run: string, message: string, ctx: ExtensionContext): Promise<string>;
}
let current: MemberActions | undefined;
export const setMemberActions = (actions: MemberActions | undefined) => { current = actions; };
/** The actions of this session, or undefined where it leads no members. */
export const memberActions = () => current;
