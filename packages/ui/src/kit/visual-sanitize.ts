import { dataImage } from './image-zoom.ts';
import {
  applyStyles, cleanDeclarations, extractSheet, externalUrl, maxSvgBytes, mountShadow, purify, urlAttributes,
} from './svg-sanitize.ts';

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

function cleanAttributes(fragment: DocumentFragment) {
  for (const element of Array.from(fragment.querySelectorAll('*'))) {
    if (!element.parentNode) continue;
    const tag = element.localName.toLowerCase();
    if (tag === 'img') {
      element.removeAttribute('srcset');
      const src = element.getAttribute('src')?.trim() ?? '';
      if (!dataImage(src)) {
        element.remove();
        continue;
      }
    }
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value;
      if (name === 'href' || name === 'xlink:href') {
        const keepData = tag === 'image' && Boolean(dataImage(value.trim()));
        const keepLocal = tag !== 'a' && value.trim().startsWith('#');
        if (!keepData && !keepLocal) element.removeAttributeNode(attribute);
      } else if (name === 'src' || name === 'srcset') {
        if (tag !== 'img' || name !== 'src') element.removeAttributeNode(attribute);
      } else if (name !== 'style' && (externalUrl(value) || (urlAttributes.has(name) && value.includes('\\')))) {
        element.removeAttributeNode(attribute);
      }
    }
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

function collectInlineStyles(fragment: DocumentFragment): [number, string][] {
  const styles: [number, string][] = [];
  const scratch = document.createElement('span').style;
  Array.from(fragment.querySelectorAll('*')).forEach((element, index) => {
    const value = element.getAttribute('style');
    if (value === null) return;
    scratch.cssText = value;
    cleanDeclarations(scratch);
    if (scratch.cssText) styles.push([index, scratch.cssText]);
    element.removeAttribute('style');
  });
  return styles;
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
  cleanAttributes(fragment);
  wrapTables(fragment);
  if (!fragment.querySelector('*') && !fragment.textContent?.trim()) return 'empty';
  const styles = collectInlineStyles(fragment);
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
