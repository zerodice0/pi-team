import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { clip } from './fence.ts';

// A dialog opened inside a tool call keeps the agent turn waiting for the user, but Herdr keeps
// showing the pane as working. Herdr's Pi integration counts `herdr:blocked` spans, so each open
// dialog sends one `active: true` and exactly one `active: false`, however it ends.
export type DialogWait = <T>(title: string, dialog: () => Promise<T>) => Promise<T>;

export function turnDialogs(pi: ExtensionAPI) {
  const open = new Set<object>();
  const inHerdr = () => process.env.HERDR_ENV === '1' && !!process.env.HERDR_PANE_ID && !!process.env.HERDR_SOCKET_PATH;
  const wait: DialogWait = async (title, dialog) => {
    if (!inHerdr()) return dialog();
    const span = {};
    open.add(span);
    pi.events.emit('herdr:blocked', { active: true, label: clip(title.replace(/[\x00-\x1f\x7f-\x9f\s]+/g, ' ').trim(), 160) });
    try { return await dialog(); }
    // After release() the span is already closed. A late answer must not close another span, such
    // as one the next session opened.
    finally { if (open.delete(span)) pi.events.emit('herdr:blocked', { active: false }); }
  };
  // The session is ending. Close the spans still open; the dialogs may settle afterwards.
  const release = () => {
    for (const _ of open) pi.events.emit('herdr:blocked', { active: false });
    open.clear();
  };
  return { wait, release };
}
