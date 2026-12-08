import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeSync } from 'node:fs';
import { extname, resolve } from 'node:path';

export const assetTypes: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.avif': 'image/avif', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.ogg': 'video/ogg', '.ogv': 'video/ogg',
};
export const formLimit = 32 * 1024;
export const fieldLimit = 4000;
const code = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const langTag = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/;
export type Option = { value: string; label: string; detail?: string; recommended?: boolean };
export type Visual = { name: string; caption: string };
export type Question = { id: string; title: string; context: string; visuals: Visual[]; options: Option[]; freeText: boolean; note: boolean };
export type Page = { title: string; intro?: string; language: string; questions: Question[] };

const fail = (description: string): never => { throw new Error(`Decision page: ${description}`); };

// A visual is published to whoever opens the page, so it must be a real media file in the form its
// extension names, never a link to some other file the model hopes to expose.
const ascii = (head: Buffer, at: number, text: string) => head.subarray(at, at + text.length).toString('latin1') === text;
const signatures: Record<string, (head: Buffer) => boolean> = {
  '.png': h => h.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  '.jpg': h => h.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
  '.gif': h => ascii(h, 0, 'GIF87a') || ascii(h, 0, 'GIF89a'),
  '.webp': h => ascii(h, 0, 'RIFF') && ascii(h, 8, 'WEBP'),
  '.avif': h => ascii(h, 4, 'ftyp') && (ascii(h, 8, 'avif') || ascii(h, 8, 'avis') || h.includes('avif')),
  '.mp4': h => ['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].some(box => ascii(h, 4, box)),
  '.webm': h => h.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])),
  '.ogg': h => ascii(h, 0, 'OggS'),
};
signatures['.jpeg'] = signatures['.jpg'];
signatures['.mov'] = signatures['.mp4'];
signatures['.ogv'] = signatures['.ogg'];
// Opens the file without following a link and hands over its descriptor, or fails when the file is not
// a regular file of the type its extension names. The check and the copy both go through here, so they
// read the file they inspected even if the path is swapped in between.
function withVisual<T>(source: string, extension: string, use: (fd: number) => T): T {
  const link = lstatSync(source, { throwIfNoEntry: false });
  if (link?.isSymbolicLink()) fail(`visual is a symbolic link: ${source}.`);
  if (!link?.isFile()) fail(`visual is not a regular file: ${source}.`);
  let fd: number;
  try { fd = openSync(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch { return fail(`visual cannot be opened as a regular file: ${source}.`); }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== link!.dev || opened.ino !== link!.ino) fail(`visual is not a regular file: ${source}.`);
    const head = Buffer.alloc(64);
    const size = readSync(fd, head, 0, head.length, 0);
    if (!signatures[extension]?.(head.subarray(0, size))) fail(`visual content does not match its ${extension} type: ${source}.`);
    return use(fd);
  } finally { closeSync(fd); }
}
const checkVisual = (source: string, extension: string) => withVisual(source, extension, () => undefined);
export function copyVisual(source: string, target: string) {
  withVisual(source, extname(source).toLowerCase(), fd => {
    const out = openSync(target, 'w', 0o600);
    try {
      const chunk = Buffer.alloc(1 << 20);
      for (let at = 0, n = readSync(fd, chunk, 0, chunk.length, at); n > 0; at += n, n = readSync(fd, chunk, 0, chunk.length, at)) writeSync(out, chunk, 0, n);
    } finally { closeSync(out); }
  });
}
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : fail('expected an object.');
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : fail('expected a list.');
function text(value: unknown, label: string, allowEmpty = false): string {
  return typeof value === 'string' && value.length <= fieldLimit && (allowEmpty || value.trim()) ? value.trim() : fail(`invalid ${label}.`);
}
function flag(value: unknown) { return value === undefined ? false : typeof value === 'boolean' ? value : fail('expected a boolean.'); }
function language(value: unknown, title: string) {
  if (value !== undefined) {
    if (typeof value !== 'string' || !langTag.test(value)) fail('invalid language tag.');
    try { return Intl.getCanonicalLocales(value as string)[0] ?? fail('invalid language tag.'); }
    catch { return fail('invalid language tag.'); }
  }
  if (/\p{Script=Hangul}/u.test(title)) return 'ko';
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(title)) return 'ja';
  return 'en';
}

export function preparePage(raw: unknown, cwd: string): { page: Page; assets: Map<string, string> } {
  const p = object(raw);
  const title = text(p.title, 'page title');
  const intro = p.intro === undefined ? undefined : text(p.intro, 'intro', true);
  const decisions = list(p.decisions);
  if (!decisions.length || decisions.length > 49) fail('provide between 1 and 49 decisions.');
  const ids = new Set<string>();
  const assets = new Map<string, string>();
  const questions = decisions.map(raw => {
    const q = object(raw);
    const id = text(q.id, 'decision id');
    if (!code.test(id) || ids.has(id)) fail(`invalid or repeated decision id: ${id}.`);
    ids.add(id);
    const freeText = flag(q.freeText);
    const options = list(q.options ?? []).map(raw => {
      const o = object(raw);
      const value = text(o.value, 'option value');
      if (!code.test(value)) fail(`invalid option value for ${id}.`);
      return { value, label: text(o.label, 'option label'), detail: o.detail === undefined ? undefined : text(o.detail, 'option detail', true), recommended: flag(o.recommended) };
    });
    if (freeText === !!options.length) fail(`${id} needs options or freeText, not both.`);
    if (new Set(options.map(o => o.value)).size !== options.length || options.filter(o => o.recommended).length > 1) fail(`repeated option values or multiple recommendations for ${id}.`);
    const visuals = list(q.visuals ?? []).map(raw => {
      const v = object(raw);
      const source = resolve(cwd, text(v.path, 'visual path'));
      const caption = text(v.caption, 'visual caption');
      const extension = extname(source).toLowerCase();
      if (!Object.hasOwn(assetTypes, extension)) fail(`unsupported image or video: ${source}.`);
      checkVisual(source, extension);
      const name = `media-${assets.size + 1}${extension}`;
      assets.set(name, source);
      return { name, caption };
    });
    return { id, title: text(q.title, 'decision title'), context: text(q.context, 'decision context', true), options, freeText, note: flag(q.note), visuals };
  });
  const suppliedText = [title, intro, ...questions.flatMap(q => [q.title, q.context, ...q.options.map(o => o.label)])].join(' ');
  return { page: { title, intro, language: language(p.language, suppliedText), questions }, assets };
}

export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
const css = `:root{color-scheme:light dark;--line:color-mix(in srgb,CanvasText 28%,Canvas);--accent:Highlight}*{box-sizing:border-box}body{margin:0;background:Canvas;color:CanvasText;font:1rem/1.55 system-ui,sans-serif}main{width:min(100%,60rem);margin:auto;padding:clamp(.8rem,3vw,2rem);overflow-wrap:anywhere}h1{line-height:1.2}p{white-space:pre-wrap}fieldset{min-inline-size:0;border:1px solid var(--line);border-radius:.65rem;margin:0 0 1.5rem;padding:clamp(.8rem,3vw,1.5rem)}legend{font-weight:700;font-size:1.2rem;padding:0 .4rem;max-width:100%}.visuals{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr));gap:.75rem;margin:.75rem 0 1.25rem}figure{margin:0;min-width:0}img,video{display:block;width:100%;height:auto;border-radius:.4rem}video{background:#000}.option{display:flex;align-items:center;min-height:44px;gap:.7rem;margin:.5rem 0;border:1px solid var(--line);border-radius:.45rem;padding:.4rem .7rem;cursor:pointer}.option:has(:checked){outline:2px solid var(--accent);outline-offset:-2px}.option span{display:block}textarea{display:block;resize:vertical;width:100%;min-height:5rem;margin:.4rem 0 1rem}textarea,button{font:inherit;padding:.5rem .7rem}button{min-height:44px;cursor:pointer}figcaption,.detail{font-size:.92rem}`;
const locales: Record<string, [string, string, string, string, string, string]> = {
  en: ['Answer', 'Optional note', 'Additional comments (optional)', 'Submit answers', 'Recommended', 'Answers saved. You can close this page.'],
  ko: ['답변', '의견 (선택)', '자유 의견 (선택)', '답변 제출', '권고안', '답변을 저장했습니다. 이 페이지를 닫아도 됩니다.'],
  ja: ['回答', '補足（任意）', '追加のコメント（任意）', '回答を送信', '推奨', '回答を保存しました。このページを閉じて構いません。'],
};
export const labelsFor = (lang: string) => locales[lang.split('-')[0].toLowerCase()] ?? locales.en;

export function renderDecisionPage(page: Page, form: string) {
  const e = escapeHtml;
  const [answer, note, comments, submit, recommended] = labelsFor(page.language);
  const cards = page.questions.map((q, i) => {
    const field = `q${i + 1}`;
    const visuals = q.visuals.map(v => `<figure>${assetTypes[extname(v.name)].startsWith('video/')
      ? `<video src="${e(v.name)}" controls playsinline preload="metadata" aria-label="${e(v.caption)}"></video>`
      : `<img src="${e(v.name)}" alt="${e(v.caption)}" loading="lazy">`}<figcaption>${e(v.caption)}</figcaption></figure>`).join('\n');
    const choices = q.freeText ? `<label for="${field}">${answer}</label><textarea id="${field}" name="${field}" maxlength="${fieldLimit}" required></textarea>` : q.options.map(o =>
      `<label class="option"><input type="radio" name="${field}" value="${e(o.value)}" required${o.recommended ? ' checked' : ''}><span>${e(o.value)}. ${e(o.label)}${o.recommended ? ` (${recommended})` : ''}${o.detail ? `<span class="detail">${e(o.detail)}</span>` : ''}</span></label>`).join('\n');
    return `<fieldset><legend>${i + 1}. ${e(q.title)}</legend>
${q.context ? `<p>${e(q.context)}</p>` : ''}
${visuals ? `<div class="visuals">${visuals}</div>` : ''}
${choices}
${q.note ? `<label for="${field}_note">${note}</label><textarea id="${field}_note" name="${field}_note" maxlength="${fieldLimit}"></textarea>` : ''}
</fieldset>`;
  }).join('\n');
  return `<!doctype html>
<html lang="${e(page.language)}" dir="auto"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="same-origin"><title>${e(page.title)}</title><style>${css}</style></head>
<body><main><h1>${e(page.title)}</h1>${page.intro ? `<p>${e(page.intro)}</p>` : ''}
<form method="post" action="answers">
<input type="hidden" name="_form" value="${e(form)}">
${cards}
<label for="note">${comments}</label><textarea id="note" name="note" maxlength="${fieldLimit}"></textarea>
<button type="submit">${submit}</button>
</form></main></body></html>`;
}

export interface Answers { saved_at: string; page: string; answers: Record<string, string> }
export function checkedAnswers(page: Page, form: string, published: number, raw: unknown): Answers {
  const record = object(raw);
  const saved = typeof record.saved_at === 'string' ? Date.parse(record.saved_at) : NaN;
  // External portals can have slightly different clocks. The unguessable form tag also binds the submission to this page.
  if (record.page !== form || !Number.isFinite(saved) || saved + 5000 < published) fail('answers do not belong to this page.');
  const fields = object(record.answers);
  const allowed = new Set(['note']);
  const answers: Record<string, string> = {};
  const copy = (name: string, required = false) => {
    allowed.add(name);
    if (!required && !Object.hasOwn(fields, name)) return;
    const value = fields[name];
    if (typeof value !== 'string' || value.length > fieldLimit || (required && !value.trim())) return fail(`invalid answer for ${name}.`);
    answers[name] = value;
    return value;
  };
  for (const [i, q] of page.questions.entries()) {
    const field = `q${i + 1}`;
    const answer = copy(field, true);
    if (!q.freeText && !q.options.some(o => o.value === answer)) fail(`unknown choice for ${field}.`);
    if (q.note) copy(`${field}_note`);
  }
  copy('note');
  if (Object.keys(fields).some(name => !allowed.has(name))) fail('unknown answer field.');
  return { page: form, saved_at: new Date(saved).toISOString(), answers };
}

export function parseSubmission(page: Page, form: string, published: number, body: string): Answers {
  const fields = new Map<string, string>();
  for (const [name, value] of new URLSearchParams(body)) {
    if (fields.size >= 100 || fields.has(name)) fail('too many or repeated fields.');
    fields.set(name, value);
  }
  const submitted = fields.get('_form');
  fields.delete('_form');
  return checkedAnswers(page, form, published, { page: submitted, saved_at: new Date().toISOString(), answers: Object.fromEntries(fields) });
}
