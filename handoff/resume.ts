export const RESUME_HEADING = 'Resume';
// Appended to the document request. The section is optional for validation: a missing or malformed one only means "do not resume".
export const RESUME_REQUEST = 'Under "## Resume" write exactly: "Continue: yes" only if the user\'s request is unfinished, the next step is already authorized and it is not waiting for a user answer, otherwise "Continue: no"; "Next: <one line>"; "Report: <one or two short lines in the user\'s language: the work in progress and the key handover>".';
// A fixed message. The next step stays in the record, so generated text is never promoted to a user instruction.
export const RESUME_MESSAGE = 'Continue from the Next line under Resume in the previous session record. Do only what the user already approved. If new authority or a user decision is needed, or the previous session was waiting for the user\'s answer, do not proceed; ask.';

export type Resume = { proceed: boolean; report?: string };

const clean = (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/^[\s*_`>-]+|[\s*_`]+$/g, '').replace(/\s+/g, ' ').slice(0, 240);

/** Reads the optional resume section of a handoff document. Anything unexpected means "do not resume". */
export function parseResume(text: string): Resume {
  const lines = text.split('\n').map(line => line.trimEnd());
  const start = lines.findLastIndex(line => line === `## ${RESUME_HEADING}`);
  if (start < 0) return { proceed: false };
  const section: string[] = [];
  for (const line of lines.slice(start + 1)) { if (/^## /.test(line)) break; section.push(line); }
  const fields: Record<string, string[]> = {};
  let key: string | undefined;
  for (const line of section) {
    const found = /^[\s*_`-]*(Continue|Next|Report)[*_`]*\s*:[*_`]*\s*(.*)$/i.exec(line);
    if (found) { key = found[1]!.toLowerCase(); fields[key] = [found[2]!]; }
    else if (!line.trim()) key = undefined;
    else if (key === 'report') fields.report!.push(line);
  }
  const lead = (fields.continue?.[0] ?? '').replace(/[*_`\s.]/g, '').toLowerCase();
  const report = (fields.report ?? []).map(clean).filter(Boolean).slice(0, 2).join('\n') || undefined;
  return { proceed: lead === 'yes' && !!clean(fields.next?.[0] ?? ''), report };
}

/** Only a threshold switch continues work. After an idle switch the agent had stopped to wait for the user. */
export const resumes = (reason: 'threshold' | 'idle', resume: Resume | undefined) => reason === 'threshold' && resume?.proceed === true;
