export interface MainQuestion { summary: string; options: string[]; url?: string }
export type MainState = { phase: 'working' | 'done' } | { phase: 'waiting'; count: number } |
  { phase: 'needs-you'; question: MainQuestion };

export function mainState(working: boolean, count: number, question?: MainQuestion): MainState {
  if (question) return { phase: 'needs-you', question };
  if (working) return { phase: 'working' };
  return count ? { phase: 'waiting', count } : { phase: 'done' };
}

export function mainStateLabel(state: MainState) {
  switch (state.phase) {
    case 'working': return '▶ working';
    case 'waiting': return `⏳ waiting on ${state.count}`;
    case 'needs-you': return '? needs you';
    case 'done': return '✓ done';
  }
}

export const optionLetter = (index: number) => String.fromCharCode(97 + index);
