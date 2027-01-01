// The CSP refuses inline style markup, so the picture's styles go in through the CSSOM, in a shadow root of its own.
import DOMPurify from 'dompurify';

export const maxSvgBytes = 200 * 1024;

export type SvgFailure = 'oversized' | 'invalid' | 'empty';

export interface SvgPicture {
  template: SVGSVGElement;
  sheet?: CSSStyleSheet;
  styles: [number, string][];
  title?: string;
}

const svgNamespace = 'http://www.w3.org/2000/svg';
const xlinkNamespace = 'http://www.w3.org/1999/xlink';

// An instance of its own: mermaid adds hooks to the shared default while it renders.
let purifier: ReturnType<typeof DOMPurify> | undefined;
export const purify = () => purifier ??= DOMPurify(window);

const fragmentUrl = /url\(\s*(["']?)#[^"'()\s]*\1\s*\)/gi;
const externalUrl = (value: string) => /(?:url|image-set)\s*\(/i.test(value.replace(fragmentUrl, ''));

// A backslash there could spell url( in a CSS escape.
const urlAttributes = new Set([
  'fill', 'stroke', 'filter', 'clip-path', 'mask', 'marker-start', 'marker-mid', 'marker-end', 'cursor',
]);

function cleanDeclarations(style: CSSStyleDeclaration) {
  for (let index = style.length - 1; index >= 0; index--) {
    const property = style.item(index);
    if (externalUrl(style.getPropertyValue(property))) style.removeProperty(property);
  }
}

function cleanRules(owner: CSSStyleSheet | CSSGroupingRule) {
  for (let index = owner.cssRules.length - 1; index >= 0; index--) {
    const rule = owner.cssRules[index];
    if (rule instanceof CSSStyleRule) {
      if (/:host/i.test(rule.selectorText)) {
        owner.deleteRule(index);
        continue;
      }
      cleanDeclarations(rule.style);
      cleanRules(rule);
    } else if (rule instanceof CSSKeyframesRule) {
      for (const frame of Array.from(rule.cssRules)) cleanDeclarations((frame as CSSKeyframeRule).style);
    } else if (rule instanceof CSSMediaRule || rule instanceof CSSSupportsRule || rule instanceof CSSLayerBlockRule
      || rule instanceof CSSContainerRule) {
      cleanRules(rule);
    } else {
      owner.deleteRule(index);
    }
  }
}

export function extractSheet(root: Element | DocumentFragment): CSSStyleSheet | undefined {
  let css = '';
  for (const style of Array.from(root.querySelectorAll('style'))) {
    css += `${style.textContent ?? ''}\n`;
    style.remove();
  }
  if (!css.trim()) return undefined;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  cleanRules(sheet);
  return sheet;
}

export function cleanElements(elements: Element[], allowDataImage?: (value: string) => unknown): [number, string][] {
  const styles: [number, string][] = [];
  const scratch = document.createElement('span').style;
  elements.forEach((element, index) => {
    const tag = element.localName.toLowerCase();
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value;
      if (name === 'href' || name === 'xlink:href') {
        const keepData = tag === 'image' && Boolean(allowDataImage?.(value.trim()));
        // A link would navigate the app; any other reference must stay inside the picture.
        if (!keepData && (tag === 'a' || !value.trim().startsWith('#'))) element.removeAttributeNode(attribute);
      } else if (name === 'src' || name === 'srcset') {
        if (tag !== 'img' || name !== 'src') element.removeAttributeNode(attribute);
      } else if (name === 'style') {
        scratch.cssText = value;
        cleanDeclarations(scratch);
        if (scratch.cssText) styles.push([index, scratch.cssText]);
        element.removeAttributeNode(attribute);
      } else if (externalUrl(value) || (urlAttributes.has(name) && value.includes('\\'))) {
        element.removeAttributeNode(attribute);
      }
    }
  });
  return styles;
}

export function applyStyles(elements: Element[], styles: [number, string][]) {
  for (const [index, declarations] of styles) {
    const element = elements[index];
    if (element instanceof HTMLElement || element instanceof SVGElement) element.style.cssText = declarations;
  }
}

export function mountShadow(host: HTMLElement, sheets: CSSStyleSheet[], nodes: Node[]) {
  const root = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
  root.adoptedStyleSheets = sheets;
  root.replaceChildren(...nodes);
}

function withNamespaces(code: string) {
  return code.replace(/<svg(?=[\s/>])([^>]*)>/, (tag, attributes: string) => {
    let added = '';
    if (!/\sxmlns\s*=/.test(attributes)) added += ` xmlns="${svgNamespace}"`;
    if (!/\sxmlns:xlink\s*=/.test(attributes) && /\bxlink:/.test(code)) added += ` xmlns:xlink="${xlinkNamespace}"`;
    return added ? `<svg${added}${tag.slice(4)}` : tag;
  });
}

function wellFormed(code: string) {
  const document = new DOMParser().parseFromString(withNamespaces(code), 'image/svg+xml');
  if (document.getElementsByTagName('parsererror').length > 0) return false;
  return document.documentElement.localName === 'svg' && document.documentElement.namespaceURI === svgNamespace;
}

export function sanitizeSvg(code: string, { xml }: { xml: boolean }): SvgPicture | SvgFailure {
  if (xml && new TextEncoder().encode(code).length > maxSvgBytes) return 'oversized';
  if (xml && !wellFormed(code)) return 'invalid';
  const fragment = purify().sanitize(code, {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ['use'],
    FORBID_TAGS: ['foreignObject', 'script'],
    RETURN_DOM_FRAGMENT: true,
  });
  const template = Array.from(fragment?.children ?? []).find((node): node is SVGSVGElement => node instanceof SVGSVGElement);
  if (!template) return 'empty';

  const sheet = extractSheet(template);
  const styles = cleanElements([template, ...Array.from(template.querySelectorAll('*'))]);
  const title = Array.from(template.children).find(child => child.localName === 'title')?.textContent?.trim() || undefined;
  return { template, sheet, styles, title };
}

function pixels(value: string | null) {
  const match = value?.trim().match(/^(\d+(?:\.\d+)?)(?:px)?$/);
  const number = match ? Number(match[1]) : NaN;
  return number > 0 ? number : undefined;
}

const minScale = 0.6;

function size(svg: SVGSVGElement) {
  const width = pixels(svg.getAttribute('width'));
  const height = pixels(svg.getAttribute('height'));
  let box = svg.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  if (!(box?.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0)) box = undefined;
  if (!box && width && height) {
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    box = [0, 0, width, height];
  }
  svg.style.maxWidth = '100%';
  const natural = width ?? box?.[2];
  if (!box || !natural) return;
  svg.style.width = `${natural}px`;
  svg.style.minWidth = `${Math.round(natural * minScale)}px`;
  svg.style.height = 'auto';
}

let base: CSSStyleSheet | undefined;
function baseSheet() {
  if (!base) {
    base = new CSSStyleSheet();
    base.replaceSync(`@layer picture-base {
      :host { display: block; }
      :host > svg { display: block; margin-inline: auto; }
      :host > svg:not([fill]) { fill: currentColor; }
    }`);
  }
  return base;
}

export function svgFile(picture: SvgPicture): string {
  const svg = picture.template.cloneNode(true) as SVGSVGElement;
  const elements = [svg, ...Array.from(svg.querySelectorAll('*'))];
  for (const [index, declarations] of picture.styles) elements[index]?.setAttribute('style', declarations);
  if (picture.sheet?.cssRules.length) {
    const style = svg.ownerDocument.createElementNS(svgNamespace, 'style');
    style.textContent = Array.from(picture.sheet.cssRules, rule => rule.cssText).join('\n');
    svg.prepend(style);
  }
  return new XMLSerializer().serializeToString(svg);
}

export function mountSvg(host: HTMLElement, picture: SvgPicture) {
  const svg = document.importNode(picture.template, true);
  applyStyles([svg, ...Array.from(svg.querySelectorAll('*'))], picture.styles);
  size(svg);
  svg.setAttribute('aria-hidden', 'true');
  mountShadow(host, picture.sheet ? [baseSheet(), picture.sheet] : [baseSheet()], [svg]);
}
