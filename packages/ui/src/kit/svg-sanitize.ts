// SVG markup as a picture in the page: ```svg fences, mermaid's output and .svg files (MarkdownDiagram.tsx). Loaded on
// first use, with DOMPurify (MPL-2.0 or Apache-2.0).
//
// DOMPurify's SVG profile drops script, event attributes and foreignObject; on top of it only #fragment references stay
// (href, xlink:href, url()). The picture is mounted in a shadow root of its own, so its <style> rules and ids cannot
// reach the page or another picture. Its style attributes and <style> rules go in through the CSSOM: the page's CSP
// (style-src 'self') refuses inline style markup, and a constructed sheet is not markup.
import DOMPurify from 'dompurify';

/** The largest SVG source shown as a picture; a larger one stays source. */
export const maxSvgBytes = 200 * 1024;

export type SvgFailure = 'oversized' | 'invalid' | 'empty';

/** A sanitised picture, ready to mount any number of times (mountSvg clones it). */
export interface SvgPicture {
  /** The <svg> in an inert document, with no style attribute or <style> element left. */
  template: SVGSVGElement;
  /** Its <style> rules, cleaned, or none. */
  sheet?: CSSStyleSheet;
  /** Its style attributes, cleaned: [index in document order from the root, declarations]. */
  styles: [number, string][];
  /** Its <title>, if any. */
  title?: string;
}

const svgNamespace = 'http://www.w3.org/2000/svg';
const xlinkNamespace = 'http://www.w3.org/1999/xlink';

// An instance of its own: mermaid adds hooks to the shared default instance while it renders.
let purifier: ReturnType<typeof DOMPurify> | undefined;
const purify = () => purifier ??= DOMPurify(window);

/** Whether a CSS value refers to anything but a fragment of the picture: url(#id) stays, every other url() goes. */
const fragmentUrl = /url\(\s*(["']?)#[^"'()\s]*\1\s*\)/gi;
const externalUrl = (value: string) => /url\s*\(/i.test(value.replace(fragmentUrl, ''));

// Presentation attributes that take a url(); a backslash there could spell url( in a CSS escape.
const urlAttributes = new Set(['fill', 'stroke', 'filter', 'clip-path', 'mask', 'marker-start', 'marker-mid', 'marker-end', 'cursor']);

/** Declarations without any whose value has an external url(); values are read back from the CSSOM, escapes resolved. */
function cleanDeclarations(style: CSSStyleDeclaration) {
  for (let index = style.length - 1; index >= 0; index--) {
    const property = style.item(index);
    if (externalUrl(style.getPropertyValue(property))) style.removeProperty(property);
  }
}

/**
 * Keeps style rules, @media, @supports, @layer, @container and keyframes, each cleaned; drops everything else (@import,
 * @font-face, @scope …) and any rule naming :host.
 */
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

/** The source with the namespaces an inline <svg> may leave out, which an SVG document needs. */
function withNamespaces(code: string) {
  return code.replace(/<svg(?=[\s/>])([^>]*)>/, (tag, attributes: string) => {
    let added = '';
    if (!/\sxmlns\s*=/.test(attributes)) added += ` xmlns="${svgNamespace}"`;
    if (!/\sxmlns:xlink\s*=/.test(attributes) && /\bxlink:/.test(code)) added += ` xmlns:xlink="${xlinkNamespace}"`;
    return added ? `<svg${added}${tag.slice(4)}` : tag;
  });
}

/** Whether the source is an SVG document a browser would show as an image: well-formed XML with an <svg> root. */
function wellFormed(code: string) {
  const document = new DOMParser().parseFromString(withNamespaces(code), 'image/svg+xml');
  // A syntax error comes back as a <parsererror> element inside the partial document.
  if (document.getElementsByTagName('parsererror').length > 0) return false;
  return document.documentElement.localName === 'svg' && document.documentElement.namespaceURI === svgNamespace;
}

/**
 * Sanitises SVG markup for mountSvg. `xml`: the source must be well-formed XML (a fence or a file); mermaid's output is
 * HTML serialisation and skips that check.
 */
export function sanitizeSvg(code: string, { xml }: { xml: boolean }): SvgPicture | SvgFailure {
  if (xml && new TextEncoder().encode(code).length > maxSvgBytes) return 'oversized';
  if (xml && !wellFormed(code)) return 'invalid';
  const fragment = purify().sanitize(code, {
    USE_PROFILES: { svg: true, svgFilters: true },
    // <use> is out of the profile for its external references; only #fragment ones stay below.
    ADD_TAGS: ['use'],
    FORBID_TAGS: ['foreignObject', 'script'],
    RETURN_DOM_FRAGMENT: true,
  });
  // null: markup DOMPurify could not parse (typed since DOMPurify 3.5), which shows nothing either.
  const template = Array.from(fragment?.children ?? []).find((node): node is SVGSVGElement => node instanceof SVGSVGElement);
  if (!template) return 'empty';

  let css = '';
  for (const style of Array.from(template.querySelectorAll('style'))) {
    css += `${style.textContent ?? ''}\n`;
    style.remove();
  }
  let sheet: CSSStyleSheet | undefined;
  if (css.trim()) {
    sheet = new CSSStyleSheet();
    // @import is ignored by replaceSync.
    sheet.replaceSync(css);
    cleanRules(sheet);
  }

  const styles: [number, string][] = [];
  const scratch = document.createElement('span').style;
  const elements = [template, ...Array.from(template.querySelectorAll('*'))];
  elements.forEach((element, index) => {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value;
      if (name === 'href' || name === 'xlink:href') {
        // A link would navigate the app; any other reference must stay inside the picture.
        if (element.localName === 'a' || !value.trim().startsWith('#')) element.removeAttributeNode(attribute);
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
  const title = Array.from(template.children).find(child => child.localName === 'title')?.textContent?.trim() || undefined;
  return { template, sheet, styles, title };
}

/** A number of CSS pixels, or undefined for a relative or missing length. */
function pixels(value: string | null) {
  const match = value?.trim().match(/^(\d+(?:\.\d+)?)(?:px)?$/);
  const number = match ? Number(match[1]) : NaN;
  return number > 0 ? number : undefined;
}

// The smallest share of its own width a picture shrinks to before its frame scrolls sideways instead.
const minScale = 0.6;

/**
 * Sizes the root: its own width up to the frame's, shrinking with the frame down to minScale of it, then scrolling.
 * A root with a pixel width and height but no viewBox gets one, so it scales instead of being cut.
 */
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
/**
 * The picture's defaults, in a layer under its own rules: the root fills with currentColor unless it names a fill, so
 * text and shapes without a colour of their own take the theme's text colour.
 */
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

/**
 * The picture as an SVG file (a diagram's 「SVG」): the sanitised markup with its cleaned style attributes and rules back
 * in it, without the page's sizing and theme defaults.
 */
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

/** Shows a picture in the host's shadow root, replacing what was there. */
export function mountSvg(host: HTMLElement, picture: SvgPicture) {
  const root = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
  root.adoptedStyleSheets = picture.sheet ? [baseSheet(), picture.sheet] : [baseSheet()];
  const svg = document.importNode(picture.template, true);
  const elements = [svg, ...Array.from(svg.querySelectorAll('*'))];
  for (const [index, declarations] of picture.styles) {
    const element = elements[index];
    if (element instanceof SVGElement) element.style.cssText = declarations;
  }
  size(svg);
  // The host is the accessible image (role img, its label); the drawing inside is not read out a second time.
  svg.setAttribute('aria-hidden', 'true');
  root.replaceChildren(svg);
}
