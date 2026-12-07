import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { registerWarmer } from '../handoff/warm.ts';

// Exercise the production replay and accounting with a cheap short-tier prefix
// and no wait for the long-tier schedule. The integration still registers only long.
export default function fixture(pi: ExtensionAPI) {
  let activity: number | undefined;
  pi.on('input', () => { activity = Date.now(); });
  registerWarmer(pi, {
    enabled: () => true, noRun: () => true, editorClear: () => true,
    activity: () => activity, handoff: () => {},
  }, { retention: 'short', delay: 4_000 });
}
