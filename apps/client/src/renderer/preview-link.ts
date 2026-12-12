// A reply's preview links (polyforge#286 dev.31 PREVIEW, owner 2026-12-05): the host forwards /preview/<port>/ to a dev
// server inside it (workstation/service/preview.ts), and the session rules ask an agent to give that bare path as the
// link (service adapters/session-rules.ts). Such a path in a reply — in its text, its inline code or a link's href — and
// the dev server's own local address under it (http://localhost:<port>/preview/<port>/…, as a dev server prints it)
// open through the page's own host in a new tab (SafeSessionMarkdown.tsx): the path is relative, so the browser, the
// phone and the Mac app each reach it through the address they reach the host by. Unlike file paths (file-link.ts),
// plain text is scanned for these. A workspace's static page, /files/<workspace>/…, is such a link too: the host serves
// it from that workspace's www/ on its preview origin (workstation/service/www.ts) and has no 网页 tab for it.
import type { Parent, PhrasingContent, Root, RootContent } from 'mdast';

/** Who started a listener (端口, PORTS polyforge#308): a session by id, the host's terminal, a step by its work item. */
export type PortOwner = { kind: 'session'; id: string } | { kind: 'terminal' } | { kind: 'work-item'; id: string };
/**
 * One row of the 「端口」 list (GET /api/preview/ports): a port, the command and folder of its listener and who started
 * it (null: unknown, also from a dev.31 host, which names no owner).
 */
export type PreviewPort = { port: number; process: string | null; cwd: string | null; owner: PortOwner | null };

const portOf = (digits: string | undefined) => {
  const port = Number(digits);
  return digits && /^[1-9][0-9]{0,4}$/.test(digits) && port <= 65_535 ? port : undefined;
};
const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * A static file address `/files/<workspace>/…` as written, or undefined: one that resolves out of /files/ (a dot
 * segment) or hides a separator in an escape is none.
 */
export function filesHref(text: string): string | undefined {
  if (/\s/.test(text) || !/^\/files\/[^/]+\//.test(text) || /%(?:2f|5c)/i.test(text)) return;
  const dotted = text.split(/[?#]/, 1)[0].split('/').some(name => /^(?:\.|%2e){1,2}$/i.test(name));
  return dotted ? undefined : text;
}

/**
 * The host path a preview address names: the bare `/preview/<port>/…`, or the dev server's local URL with the same port;
 * or a static file address (filesHref).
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

/** `text` cut into plain pieces and preview links, in order; one plain piece when it names none. */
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

/** A remark plugin: the preview paths in a reply's text become links; a link's text and code are left alone. */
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
 * The port and the path under /preview/<port> a preview address names (previewHref), for a 网页 tab, its dot segments
 * resolved (`%2e%2e` too); undefined for none, and for one that resolves out of its port (another port, the host's API).
 */
export function previewTarget(text: string): { port: number; path: string } | undefined {
  const href = previewHref(text);
  const port = portOf(href && /^\/preview\/([^/]+)\//.exec(href)?.[1]);
  const url = href && port ? URL.parse(href, 'http://host') : null;
  const root = `/preview/${port}`;
  if (!url || !url.pathname.startsWith(`${root}/`) || /%(?:2f|5c)/i.test(url.pathname)) return;
  return { port: port!, path: `${url.pathname.slice(root.length)}${url.search}${url.hash}` };
}

const ownerId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

/** A row's owner as the host names it; null for none, or for one this page does not know. */
function portOwner(value: unknown): PortOwner | null {
  if (typeof value !== 'object' || value === null) return null;
  const { kind, id } = value as Record<string, unknown>;
  if (kind === 'terminal') return { kind };
  return (kind === 'session' || kind === 'work-item') && ownerId(id) ? { kind, id } : null;
}

/**
 * The port list as GET /api/preview/ports answers it, and the host's preview origin, where the 网页 tab loads a port
 * (another origin than the page: the host's name on another port, packages/identity/src/origins.ts); null when the host
 * names none. Undefined when it is not such an answer.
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

/** A preview address `href` (/preview/<port>/…) at the host's preview origin; as it is without one. */
export const atPreviewOrigin = (href: string, origin: string | null | undefined) => origin ? `${origin}${href}` : href;
