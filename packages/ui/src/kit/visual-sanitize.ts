import { dataImage } from './image-zoom.ts';
import { applyStyles, cleanElements, extractSheet, maxSvgBytes, mountShadow, purify } from './svg-sanitize.ts';

export type VisualFailure = 'oversized' | 'empty';

export interface VisualPicture {
  template: DocumentFragment;
  sheet?: CSSStyleSheet;
  styles: [number, string][];
}

const forbidTags = [
  'script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'base', 'meta', 'link',
  'form', 'input', 'button', 'textarea', 'select', 'option', 'optgroup', 'fieldset', 'legend', 'datalist', 'output',
  'audio', 'video', 'source', 'track', 'canvas', 'portal',
  'dialog', 'foreignObject', 'noscript', 'template',
];

const forbidAttrs = [
  'popover', 'popovertarget', 'popovertargetaction',
  'formaction', 'action', 'ping', 'poster', 'background', 'srcdoc',
];

function stripExternalImages(fragment: DocumentFragment) {
  for (const img of Array.from(fragment.querySelectorAll('img'))) {
    img.removeAttribute('srcset');
    const src = img.getAttribute('src')?.trim() ?? '';
    if (!dataImage(src)) img.remove();
  }
}

function wrapTables(fragment: DocumentFragment) {
  for (const table of Array.from(fragment.querySelectorAll('table'))) {
    if (table.parentElement?.closest('table')) continue;
    const wrapper = document.createElement('div');
    wrapper.className = 'pf-visual-table';
    wrapper.tabIndex = 0;
    table.before(wrapper);
    wrapper.append(table);
  }
}

export function sanitizeVisual(code: string): VisualPicture | VisualFailure {
  if (new TextEncoder().encode(code).length > maxSvgBytes) return 'oversized';
  const fragment = purify().sanitize(code, {
    USE_PROFILES: { html: true, svg: true, svgFilters: true },
    ADD_TAGS: ['use'],
    FORCE_BODY: true,
    FORBID_TAGS: forbidTags,
    ADD_FORBID_CONTENTS: forbidTags,
    FORBID_ATTR: forbidAttrs,
    RETURN_DOM_FRAGMENT: true,
  });
  if (!fragment) return 'empty';
  const sheet = extractSheet(fragment);
  stripExternalImages(fragment);
  wrapTables(fragment);
  if (!fragment.querySelector('*') && !fragment.textContent?.trim()) return 'empty';
  const styles = cleanElements(Array.from(fragment.querySelectorAll('*')), dataImage);
  return { template: fragment, sheet, styles };
}

let base: CSSStyleSheet | undefined;
function baseSheet() {
  if (!base) {
    base = new CSSStyleSheet();
    base.replaceSync(`@layer visual-base {
      :host {
        display: block;
        max-inline-size: 100%;
        color: var(--text);
        font-family: var(--font);
        font-size: var(--pf-chat-font-size, 14px);
        line-height: 1.7;
        overflow-wrap: normal;
      }
      *, *::before, *::after { box-sizing: border-box; }
      code, pre, kbd, samp { font-family: var(--pf-font-mono); }
      img, svg { max-inline-size: 100%; }
      .pf-visual-table { max-inline-size: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
    }`);
  }
  return base;
}

export function mountVisual(host: HTMLElement, picture: VisualPicture) {
  const clone = document.importNode(picture.template, true);
  applyStyles(Array.from(clone.querySelectorAll('*')), picture.styles);
  mountShadow(host, picture.sheet ? [baseSheet(), picture.sheet] : [baseSheet()], Array.from(clone.childNodes));
}
