// The host forwards /preview/<port>/ to a dev server on it (packages/files/src/preview.ts), and the session rules ask
// an agent to give that bare path as the link (packages/session/src/adapters/session-rules.ts). The path is relative,
// so each client reaches it through the address it reaches the host by. Unlike file paths (file-link.ts), plain text is
// scanned for these. A workspace's static page, /files/<workspace>/…, is such a link too (packages/files/src/www.ts).
// Both kinds open in a 网页 tab (previewTarget), on a phone a static page only.
import type { Parent, PhrasingContent, Root, RootContent } from 'mdast';

export type PortOwner = { kind: 'session'; id: string } | { kind: 'terminal' } | { kind: 'work-item'; id: string };
/** A row of the 「端口」 list (GET /api/preview/ports). `owner` null: unknown, also from a host that names no owner. */
export type PreviewPort = { port: number; process: string | null; cwd: string | null; owner: PortOwner | null };

const portOf = (digits: string | undefined) => {
  const port = Number(digits);
  return digits && /^[1-9][0-9]{0,4}$/.test(digits) && port <= 65_535 ? port : undefined;
};
const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Undefined for one that resolves out of /files/ (a dot segment) or hides a separator in an escape. */
export function filesHref(text: string): string | undefined {
  if (/\s/.test(text) || !/^\/files\/[^/]+\//.test(text) || /%(?:2f|5c)/i.test(text)) return;
  const dotted = text.split(/[?#]/, 1)[0].split('/').some(name => /^(?:\.|%2e){1,2}$/i.test(name));
  return dotted ? undefined : text;
}

/**
 * The bare `/preview/<port>/…`, a dev server's local URL with the same port (as it prints it), or a static file
 * address.
 */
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

// A path in prose: not inside another path or address (no word, `/`, `:`, `.`, `@` or `-` before it), URL characters
// after the port; a sentence's closing punctuation stays text.
const inProse = /(?<![\w/:.@-])\/(?:preview\/([1-9][0-9]{0,4})|files\/[\w\-.~%]+)\/[\w\-.~%/?#=&+:@!$*,;]*/g;

/** One plain piece when it names none. */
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

/** A link's text and code are left alone. */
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

/**
 * The files of a www/ a 网页 tab shows by extension: pages, texts and pictures of the host's type table
 * (packages/files/src/www.ts contentTypes). A PDF, a sound, a film and whatever the browser saves does not open in the
 * tab's sandboxed frame.
 */
const tabFiles = new Set(['html', 'htm', 'css', 'js', 'mjs', 'json', 'map', 'txt', 'md', 'csv', 'xml', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp',
  'avif', 'ico']);
const maxAddress = 2_048;

/**
 * What a static page's address belongs to: its first name under the workspace — a folder of www/ or a file right in it
 * — or the workspace itself for www/'s own page. Keep in step with the frame page's `baseOf` (packages/files/src/preview-frame.ts).
 */
function filesBase(pathname: string): string | undefined {
  const [named, workspace, first] = /^(\/files\/[^/]+)\/([^/]*)/.exec(pathname) ?? [];
  if (!workspace) return;
  if (pathname === `${workspace}/` || pathname === `${workspace}/index.html`) return workspace;
  return first ? named : undefined;
}

/** `base`: `/preview/<port>`, or a static page's folder or file (filesBase); `path`: the rest of the address, empty or from `/`, `?` or `#`. */
export type PreviewTarget = { base: string; path: string };

/**
 * What a preview address (previewHref) shows in a 网页 tab: the base its tab is of and the path under it, dot segments
 * resolved (`%2e%2e` too). Undefined for none, for one that resolves out of its port (another port, the host's API) and
 * for a file no tab shows (tabFiles).
 */
export function previewTarget(text: string): PreviewTarget | undefined {
  const href = previewHref(text);
  const url = href ? URL.parse(href, 'http://host') : null;
  if (!href || !url || /%(?:2f|5c)/i.test(url.pathname)) return;
  const files = href.startsWith('/files/');
  const base = files ? filesBase(url.pathname) : /^\/preview\/[^/]+/.exec(href)![0];
  if (!base || !(url.pathname.startsWith(`${base}/`) || (files && url.pathname === base))) return;
  // Without a letter it is no extension but the end of a folder's name written without its slash (`v1.2`, a date).
  const extension = files ? /\.([^./]*[a-z][^./]*)$/i.exec(url.pathname)?.[1] : undefined;
  if (extension !== undefined && !tabFiles.has(extension.toLowerCase())) return;
  const path = `${url.pathname.slice(base.length)}${url.search}${url.hash}`;
  return path.startsWith('//') || path.length > maxAddress ? undefined : { base, path };
}

/**
 * Its escaped words, spaces and punctuation as they are. What would mean something else in an address, is not seen or
 * is no text stays escaped.
 */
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

/** The reverse of readableAddress for a tab of `base`: the base as it is, the rest escaped. */
export function writtenAddress(text: string, base: string): string {
  const shown = readableAddress(base);
  return (text.startsWith(shown) ? `${base}${text.slice(shown.length)}` : text)
    .replace(/[^\x21-\x7e]+/g, words => encodeURIComponent(words.toWellFormed()));
}

/** The port of a dev server's base; undefined for a static page's. */
export const basePort = (base: string) => portOf(/^\/preview\/([^/]+)$/.exec(base)?.[1]);

export function baseName(base: string): string {
  const port = basePort(base);
  if (port) return `端口 ${port}`;
  const name = base.split('/').at(-1)!;
  try { return decodeURIComponent(name); } catch { return name; }
}

/** For a static page's path, a file no tab shows among them; undefined for any other path. */
export function pageName(pathname: string): string | undefined {
  const base = filesHref(pathname) && filesBase(pathname);
  return base ? baseName(base) : undefined;
}

const ownerId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

/** Null for none, or for one this page does not know. */
function portOwner(value: unknown): PortOwner | null {
  if (typeof value !== 'object' || value === null) return null;
  const { kind, id } = value as Record<string, unknown>;
  if (kind === 'terminal') return { kind };
  return (kind === 'session' || kind === 'work-item') && ownerId(id) ? { kind, id } : null;
}

/**
 * `origin`: the host's preview origin, where the 网页 tab loads a port (the host's name on another port, so another
 * origin than the page: packages/identity/src/origins.ts); null when the host names none. Undefined when it is not such
 * an answer.
 */
export function previewList(value: Record<string, unknown>): { ports: PreviewPort[]; origin: string | null } | undefined {
  const { ports, origin } = value;
  if (!Array.isArray(ports)) return;
  const named = typeof origin === 'string' ? URL.parse(origin) : null;
  if (origin !== null && origin !== undefined && (!named || named.origin !== origin || !/^https?:$/.test(named.protocol))) return;
  const rows: PreviewPort[] = [];
  for (const row of ports as unknown[]) {
    if (typeof row !== 'object' || row === null) return;
    const { port, process, cwd, owner } = row as Record<string, unknown>;
    if (typeof port !== 'number' || !portOf(String(port)) || (process !== null && typeof process !== 'string') || (cwd !== null && typeof cwd !== 'string')) return;
    rows.push({ port, process, cwd, owner: portOwner(owner) });
  }
  return { ports: rows, origin: named ? named.origin : null };
}

export const atPreviewOrigin = (href: string, origin: string | null | undefined) => origin ? `${origin}${href}` : href;
