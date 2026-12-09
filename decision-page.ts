import { createHash } from 'node:crypto';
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

const galleryCss = `
.gallery-thumb{display:block;border-radius:.4rem;cursor:zoom-in}
.gallery{display:none;position:fixed;inset:0;z-index:1;margin:0;background:Canvas;color:CanvasText;direction:ltr;
  grid-auto-flow:column;grid-auto-columns:100%;grid-template-rows:minmax(0,1fr);overflow-x:auto;overflow-y:hidden;
  overscroll-behavior:contain;scroll-snap-type:x mandatory;scrollbar-width:none}
.gallery[data-open]{display:grid}
.gallery:not([data-enhanced]):has(:is(.gallery-slide,.gallery-zoom-point):target){display:grid}
main:has(+.gallery:not([data-enhanced]) :is(.gallery-slide,.gallery-zoom-point):target){visibility:hidden}
html:has(.gallery[data-open]){overflow:hidden}
html:has(.gallery:not([data-enhanced]) :is(.gallery-slide,.gallery-zoom-point):target){overflow:hidden}
.gallery-slide{position:relative;display:grid;grid-template-rows:auto minmax(0,1fr) auto;min-width:0;scroll-snap-align:start;scroll-snap-stop:always;
  gap:.5rem;overflow:auto;overflow-wrap:anywhere;
  --image-content:100%;--image-width:100%;--image-overflow:clip;--image-overscroll:auto;--zoom-link:inline-flex;--fit-link:none;
  padding:max(.5rem,env(safe-area-inset-top)) max(.5rem,env(safe-area-inset-right)) max(.5rem,env(safe-area-inset-bottom)) max(.5rem,env(safe-area-inset-left))}
.gallery-header,.gallery-nav{display:grid;align-items:center;gap:.5rem}
.gallery-header{grid-template-columns:minmax(0,1fr) auto auto;border-bottom:1px solid var(--line);padding-bottom:.35rem}
.gallery-title{font-size:1rem;line-height:1.3;margin:0;max-height:20dvh;overflow:auto}
.gallery-zoom-point{position:absolute;top:0;left:0}
.gallery-image{min-width:0;min-height:0}
.gallery-slide[data-zoomed]{--image-content:max-content;--image-width:auto;--image-overflow:auto;
  --image-overscroll:contain;--zoom-link:none;--fit-link:inline-flex}
.gallery:not([data-enhanced]) .gallery-zoom-point:target ~ :is(.gallery-header,.gallery-image){--image-content:max-content;
  --image-width:auto;--image-overflow:auto;--image-overscroll:contain;--zoom-link:none;--fit-link:inline-flex}
.gallery-image-scroll{width:100%;height:100%;overflow:var(--image-overflow);overscroll-behavior:var(--image-overscroll)}
.gallery-image-content{position:relative;width:var(--image-content);min-width:100%;height:100%}
.gallery-image img{width:var(--image-width);min-width:100%;height:100%;object-fit:contain;border-radius:0}
.gallery-zoom-hit{position:absolute;inset:0}
.gallery-image-scroll[data-dragging] .gallery-zoom-hit{cursor:grabbing;user-select:none}
.gallery-footer{border-top:1px solid var(--line);padding-top:.35rem}
.gallery-copy{max-height:32dvh;overflow:auto;padding:.2rem .25rem}
.gallery-source{display:inline-flex;align-items:center;min-height:44px}
.gallery-nav{grid-template-columns:1fr auto 1fr;font-size:.92rem}
.gallery-control{display:inline-flex;align-items:center;justify-content:center;gap:.25em;min-height:44px;min-width:44px;
  padding:.25rem .5rem;border:1px solid var(--line);border-radius:.4rem;text-decoration:none;color:CanvasText}
.gallery-control:hover{text-decoration:underline}
.gallery-zoom-in{display:var(--zoom-link);cursor:zoom-in}
.gallery-zoom-out{display:var(--fit-link);cursor:zoom-out}
.gallery-prev{grid-column:1;justify-self:start}.gallery-position{grid-column:2;font-variant-numeric:tabular-nums}
.gallery-next{grid-column:3;justify-self:end}
.gallery-thumb:focus-visible,.gallery a:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
.gallery-slide:focus-visible{outline:2px solid var(--accent);outline-offset:-3px}
`;
const galleryLocales = {
  en: { gallery: 'Image gallery', open: 'View image', close: 'Close', previous: 'Previous', next: 'Next', original: 'Open original (new tab)', zoom: 'Zoom in', fit: 'Fit image' },
  ko: { gallery: '이미지 갤러리', open: '이미지 크게 보기', close: '닫기', previous: '이전', next: '다음', original: '원본 열기 (새 탭)', zoom: '확대', fit: '맞춤' },
  ja: { gallery: '画像ギャラリー', open: '画像を拡大', close: '閉じる', previous: '前へ', next: '次へ', original: '元の画像を開く（新しいタブ）', zoom: '拡大', fit: '全体表示' },
};

// The fragment links and scroll snap also work when a portal blocks JavaScript. Enhance them with
// one history entry per opening and keep keyboard focus in the visible slide while the gallery is open.
const galleryScript = `(() => {
  const gallery = document.querySelector('.gallery');
  const main = document.querySelector('main');
  const slides = Array.from(gallery.querySelectorAll('.gallery-slide'));
  const triggers = Array.from(main.querySelectorAll('.gallery-thumb'));
  let active = -1;
  let opener;
  let closing = false;
  let drag;
  gallery.dataset.enhanced = '';

  function zoom(slide, expanded, focus = false) {
    if (expanded) slide.dataset.zoomed = '';
    else if (slide.hasAttribute('data-zoomed')) {
      slide.querySelector('.gallery-image-scroll').scrollTo(0, 0);
      delete slide.dataset.zoomed;
    }
    if (focus) slide.querySelector(expanded ? '.gallery-header .gallery-zoom-out' : '.gallery-header .gallery-zoom-in').focus({ preventScroll: true });
  }

  function show(index, align, focus) {
    const previous = slides[active];
    const slide = slides[index];
    const moveFocus = focus || previous?.contains(document.activeElement);
    if (previous) zoom(previous, false);
    active = index;
    gallery.dataset.open = '';
    main.inert = true;
    slides.forEach((item, i) => { item.inert = i !== index; });
    if (align) gallery.scrollLeft = index * gallery.clientWidth;
    if (moveFocus) slide.focus({ preventScroll: true });
  }

  function sync() {
    const hash = location.hash;
    const zoomed = hash.endsWith('-zoom');
    const index = slides.findIndex(slide => '#' + slide.id + (zoomed ? '-zoom' : '') === hash);
    if (index >= 0) {
      opener = opener ?? triggers[index];
      if (index !== active) show(index, true, true);
      if (zoomed) zoom(slides[index], true, true);
    } else if (active >= 0) {
      zoom(slides[active], false);
      active = -1;
      closing = false;
      delete gallery.dataset.open;
      main.inert = false;
      opener?.focus({ preventScroll: true });
      opener = undefined;
    }
  }

  function close() {
    if (closing) return;
    closing = true;
    if (history.state?.decisionGallery) history.back();
    else {
      const thumb = opener;
      history.replaceState(history.state, '', '#' + thumb.id);
      sync();
      thumb.scrollIntoView({ block: 'nearest' });
    }
  }

  function go(index, align, focus) {
    if (!slides[index] || index === active) return;
    history.replaceState(history.state, '', '#' + slides[index].id);
    show(index, align, focus);
  }

  document.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest('.gallery-thumb, .gallery-close, .gallery-prev, .gallery-next, .gallery-zoom-action');
    if (!link) return;
    event.preventDefault();
    if (link.classList.contains('gallery-thumb')) {
      opener = link;
      history.pushState({ decisionGallery: true }, '', link.hash);
      sync();
    } else if (link.classList.contains('gallery-close')) close();
    else if (link.classList.contains('gallery-zoom-action')) {
      if (location.hash.endsWith('-zoom')) history.replaceState(history.state, '', '#' + slides[active].id);
      zoom(slides[active], link.classList.contains('gallery-zoom-in'), true);
    } else go(slides.findIndex(slide => '#' + slide.id === link.hash), true, true);
  });
  gallery.addEventListener('scroll', () => {
    if (active >= 0) go(Math.round(gallery.scrollLeft / gallery.clientWidth), false, false);
  });
  // Touch and trackpad panning stay native. Give a mouse the same drag gesture without changing touch-action.
  gallery.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    const area = event.target.closest('.gallery-slide[data-zoomed] .gallery-image-scroll');
    if (!area || (area.scrollWidth <= area.clientWidth && area.scrollHeight <= area.clientHeight)) return;
    drag = { area, id: event.pointerId, x: event.clientX, y: event.clientY, left: area.scrollLeft, top: area.scrollTop };
  });
  gallery.addEventListener('pointermove', event => {
    if (!drag || drag.id !== event.pointerId || !(event.buttons & 1)) return;
    const x = event.clientX - drag.x, y = event.clientY - drag.y;
    if (!drag.area.hasPointerCapture(drag.id)) {
      if (Math.hypot(x, y) < 5) return;
      drag.area.setPointerCapture(drag.id);
      drag.area.dataset.dragging = '';
    }
    drag.area.scrollTo(drag.left - x, drag.top - y);
  });
  function endDrag(event) {
    if (drag?.id !== event.pointerId) return;
    delete drag.area.dataset.dragging;
    drag = undefined;
  }
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);
  document.addEventListener('keydown', event => {
    if (active < 0 || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      const direction = event.key === 'ArrowLeft' ? -1 : 1;
      const slide = slides[active];
      if (slide.hasAttribute('data-zoomed') && document.activeElement?.closest('.gallery-zoom-out, .gallery-image')) {
        const area = slide.querySelector('.gallery-image-scroll');
        area.scrollBy(direction * (area.clientWidth / 4), 0);
      } else go(active + direction, true, true);
    }
    if (event.key === 'Tab') {
      const links = slides[active].querySelectorAll('a');
      const first = links[0], last = links[links.length - 1];
      const focused = document.activeElement;
      if ((!event.shiftKey && focused === last) || (event.shiftKey && (focused === first || focused === slides[active]))) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    }
  });
  window.addEventListener('popstate', sync);
  window.addEventListener('hashchange', sync);
  sync();
})();`;
export const galleryScriptPolicy = `script-src 'sha256-${createHash('sha256').update(galleryScript).digest('base64')}'`;
const galleryId = (i: number) => `gallery-${i + 1}`;
const thumbId = (i: number) => `gallery-thumb-${i + 1}`;

export function renderDecisionPage(page: Page, form: string) {
  const e = escapeHtml;
  const [answer, note, comments, submit, recommended] = labelsFor(page.language);
  const galleryLabels = galleryLocales[page.language.split('-')[0].toLowerCase() as keyof typeof galleryLocales] ?? galleryLocales.en;
  const images: (Visual & { title: string })[] = [];
  const cards = page.questions.map((q, i) => {
    const field = `q${i + 1}`;
    const visuals = q.visuals.map(v => {
      const caption = e(v.caption), src = e(v.name);
      const media = assetTypes[extname(v.name)].startsWith('video/')
        ? `<video src="${src}" controls playsinline preload="metadata" aria-label="${caption}"></video>`
        : (() => {
            const index = images.push({ ...v, title: q.title }) - 1;
            return `<a class="gallery-thumb" id="${thumbId(index)}" href="#${galleryId(index)}" aria-haspopup="dialog" aria-label="${galleryLabels.open}: ${e(q.title)} / ${caption}"><img src="${src}" alt="${caption}" loading="lazy"></a>`;
          })();
      return `<figure>${media}<figcaption>${caption}</figcaption></figure>`;
    }).join('\n');
    const choices = q.freeText ? `<label for="${field}">${answer}</label><textarea id="${field}" name="${field}" maxlength="${fieldLimit}" required></textarea>` : q.options.map(o =>
      `<label class="option"><input type="radio" name="${field}" value="${e(o.value)}" required${o.recommended ? ' checked' : ''}><span>${e(o.value)}. ${e(o.label)}${o.recommended ? ` (${recommended})` : ''}${o.detail ? `<span class="detail">${e(o.detail)}</span>` : ''}</span></label>`).join('\n');
    return `<fieldset><legend>${i + 1}. ${e(q.title)}</legend>
${q.context ? `<p>${e(q.context)}</p>` : ''}
${visuals ? `<div class="visuals">${visuals}</div>` : ''}
${choices}
${q.note ? `<label for="${field}_note">${note}</label><textarea id="${field}_note" name="${field}_note" maxlength="${fieldLimit}"></textarea>` : ''}
</fieldset>`;
  }).join('\n');
  const { gallery, close, previous, next, original, zoom, fit } = galleryLabels;
  const slides = images.map((image, i) => `<figure class="gallery-slide" id="${galleryId(i)}" tabindex="-1" aria-labelledby="${galleryId(i)}-title ${galleryId(i)}-caption ${galleryId(i)}-position">
<span class="gallery-zoom-point" id="${galleryId(i)}-zoom" aria-hidden="true"></span>
<div class="gallery-header"><h2 class="gallery-title" id="${galleryId(i)}-title" dir="auto">${e(image.title)}</h2>
<a class="gallery-control gallery-zoom-action gallery-zoom-in" href="#${galleryId(i)}-zoom">${zoom}</a>
<a class="gallery-control gallery-zoom-action gallery-zoom-out" href="#${galleryId(i)}">${fit}</a>
<a class="gallery-control gallery-close" href="#${thumbId(i)}">${close}</a></div>
<div class="gallery-image"><div class="gallery-image-scroll"><div class="gallery-image-content">
<img src="${e(image.name)}" alt="${e(image.caption)}" loading="lazy" draggable="false">
<a class="gallery-zoom-hit gallery-zoom-action gallery-zoom-in" href="#${galleryId(i)}-zoom" aria-label="${zoom}" tabindex="-1" draggable="false"></a>
<a class="gallery-zoom-hit gallery-zoom-action gallery-zoom-out" href="#${galleryId(i)}" aria-label="${fit}" tabindex="-1" draggable="false"></a>
</div></div></div>
<figcaption class="gallery-footer"><div class="gallery-copy"><div id="${galleryId(i)}-caption" dir="auto">${e(image.caption)}</div><a class="gallery-source" href="${e(image.name)}" target="_blank" rel="noopener">${original}</a></div>
<div class="gallery-nav">${i > 0 ? `<a class="gallery-control gallery-prev" href="#${galleryId(i - 1)}"><span aria-hidden="true">←</span>${previous}</a>` : ''}<span class="gallery-position" id="${galleryId(i)}-position">${i + 1} / ${images.length}</span>${i + 1 < images.length ? `<a class="gallery-control gallery-next" href="#${galleryId(i + 1)}">${next}<span aria-hidden="true">→</span></a>` : ''}</div></figcaption>
</figure>`).join('\n');
  return `<!doctype html>
<html lang="${e(page.language)}" dir="auto"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="same-origin">${slides ? `<meta http-equiv="Content-Security-Policy" content="${galleryScriptPolicy}">` : ''}<title>${e(page.title)}</title><style>${css}${slides ? galleryCss : ''}</style></head>
<body><main><h1>${e(page.title)}</h1>${page.intro ? `<p>${e(page.intro)}</p>` : ''}
<form method="post" action="answers">
<input type="hidden" name="_form" value="${e(form)}">
${cards}
<label for="note">${comments}</label><textarea id="note" name="note" maxlength="${fieldLimit}"></textarea>
<button type="submit">${submit}</button>
</form></main>${slides ? `
<section class="gallery" role="dialog" aria-modal="true" aria-label="${gallery}">${slides}</section>
<script>${galleryScript}</script>` : ''}</body></html>`;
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
