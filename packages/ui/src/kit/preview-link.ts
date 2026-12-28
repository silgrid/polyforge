import type { Parent, PhrasingContent, Root, RootContent } from 'mdast';

export type PortOwner = { kind: 'session'; id: string } | { kind: 'terminal' } | { kind: 'work-item'; id: string };
export type PreviewPort = { port: number; process: string | null; cwd: string | null; owner: PortOwner | null };

const portOf = (digits: string | undefined) => {
  const port = Number(digits);
  return digits && /^[1-9][0-9]{0,4}$/.test(digits) && port <= 65_535 ? port : undefined;
};
const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

export function filesHref(text: string): string | undefined {
  if (/\s/.test(text) || !/^\/files\/[^/]+\//.test(text) || /%(?:2f|5c)/i.test(text)) return;
  const dotted = text.split(/[?#]/, 1)[0].split('/').some(name => /^(?:\.|%2e){1,2}$/i.test(name));
  return dotted ? undefined : text;
}

export function previewHref(text: string): string | undefined {
  if (/\s/.test(text)) return;
  if (text.startsWith('/files/')) return filesHref(text);
  if (text.startsWith('/')) {
    const bare = /^\/preview\/([^/]+)\//.exec(text);
    return portOf(bare?.[1]) ? text : undefined;
  }
  if (!/^https?:\/\//i.test(text)) return;
  const url = URL.parse(text);
  if (!url || url.username || url.password || !localHosts.has(url.hostname)) return;
  const named = /^\/preview\/([^/]+)\//.exec(url.pathname);
  return portOf(named?.[1]) && named![1] === url.port ? `${url.pathname}${url.search}${url.hash}` : undefined;
}

const inProse = /(?<![\w/:.@-])\/(?:preview\/([1-9][0-9]{0,4})|files\/[\w\-.~%]+)\/[\w\-.~%/?#=&+:@!$*,;]*/g;

export function splitPreviewText(text: string): ({ text: string } | { href: string; text: string })[] {
  const pieces: ({ text: string } | { href: string; text: string })[] = [];
  let at = 0;
  for (const match of text.matchAll(inProse)) {
    const found = match[0].replace(/[.,;:!?]+$/, '');
    if (match[1] === undefined ? !filesHref(found) : !portOf(match[1])) continue;
    if (match.index > at) pieces.push({ text: text.slice(at, match.index) });
    pieces.push({ href: found, text: found });
    at = match.index + found.length;
  }
  if (at < text.length || !pieces.length) pieces.push({ text: text.slice(at) });
  return pieces;
}

export function remarkPreviewLinks() {
  return (tree: Root) => visit(tree);
}

function visit(node: Parent): void {
  const children: RootContent[] = [];
  for (const child of node.children) {
    if (child.type === 'text') {
      for (const piece of splitPreviewText(child.value)) {
        children.push('href' in piece
          ? { type: 'link', url: piece.href, children: [{ type: 'text', value: piece.text }] } satisfies PhrasingContent
          : { type: 'text', value: piece.text });
      }
      continue;
    }
    if (child.type !== 'link' && child.type !== 'linkReference' && 'children' in child) visit(child);
    children.push(child);
  }
  node.children = children as typeof node.children;
}

const tabFiles = new Set(['html', 'htm', 'css', 'js', 'mjs', 'json', 'map', 'txt', 'md', 'csv', 'xml', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp',
  'avif', 'ico']);
const maxAddress = 2_048;

/** Must match the frame page's `baseOf` (packages/files/src/preview-frame.ts). */
function filesBase(pathname: string): string | undefined {
  const [named, workspace, first] = /^(\/files\/[^/]+)\/([^/]*)/.exec(pathname) ?? [];
  if (!workspace) return;
  if (pathname === `${workspace}/` || pathname === `${workspace}/index.html`) return workspace;
  return first ? named : undefined;
}

export type PreviewTarget = { base: string; path: string };

export function previewTarget(text: string): PreviewTarget | undefined {
  const href = previewHref(text);
  const url = href ? URL.parse(href, 'http://host') : null;
  if (!href || !url || /%(?:2f|5c)/i.test(url.pathname)) return;
  const files = href.startsWith('/files/');
  const base = files ? filesBase(url.pathname) : /^\/preview\/[^/]+/.exec(href)![0];
  if (!base || !(url.pathname.startsWith(`${base}/`) || (files && url.pathname === base))) return;
  const extension = files ? /\.([^./]*[a-z][^./]*)$/i.exec(url.pathname)?.[1] : undefined;
  if (extension !== undefined && !tabFiles.has(extension.toLowerCase())) return;
  const path = `${url.pathname.slice(base.length)}${url.search}${url.hash}`;
  return path.startsWith('//') || path.length > maxAddress ? undefined : { base, path };
}

export function readableAddress(address: string): string {
  return address.replace(/(?:%[0-9a-f]{2})+/gi, escaped => {
    try {
      return decodeURIComponent(escaped).replace(/[!-/:-@[-`{-~]|[^\p{L}\p{M}\p{N}\p{P}\p{S} ]/gu, char =>
        `%${Array.from(new TextEncoder().encode(char), byte => byte.toString(16).toUpperCase().padStart(2, '0')).join('%')}`);
    } catch {
      return escaped;
    }
  });
}

export function writtenAddress(text: string, base: string): string {
  const shown = readableAddress(base);
  return (text.startsWith(shown) ? `${base}${text.slice(shown.length)}` : text)
    .replace(/[^\x21-\x7e]+/g, words => encodeURIComponent(words.toWellFormed()));
}

export const basePort = (base: string) => portOf(/^\/preview\/([^/]+)$/.exec(base)?.[1]);

export function baseName(base: string): string {
  const port = basePort(base);
  if (port) return `端口 ${port}`;
  const name = base.split('/').at(-1)!;
  try { return decodeURIComponent(name); } catch { return name; }
}

export function pageName(pathname: string): string | undefined {
  const base = filesHref(pathname) && filesBase(pathname);
  return base ? baseName(base) : undefined;
}

export const previewList = (value: Record<string, unknown>) => value as { ports: PreviewPort[]; origin: string | null };

export const atPreviewOrigin = (href: string, origin: string | null | undefined) => origin ? `${origin}${href}` : href;
