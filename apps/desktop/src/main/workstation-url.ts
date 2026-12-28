import { LOCAL_ORIGIN } from '../shared/local-workstation-bridge.ts';
import { tailscaleLoginHost } from '../shared/client-app-bridge.ts';
import { parseOrigin } from '../shared/workstation-install.ts';
import { WORKSTATION_COPY } from '../shared/workstation-copy.ts';

/** Never this Mac's own host. Plain HTTP carries the key and the login cookie in clear text: allowed for LAN and VPN hosts. */
export function workstationOrigin(address: unknown): string {
  const parsed = parseOrigin(address);
  if (!parsed.ok) throw new Error(parsed.message);
  if (parsed.origin === LOCAL_ORIGIN) throw new Error(WORKSTATION_COPY.err.isLocal);
  return parsed.origin;
}

/** Its own origin's /app/ pages only. */
export function allowsAppNavigation(origin: string, address: string): boolean {
  const url = URL.parse(address);
  if (!url || url.origin !== origin || url.username || url.password) return false;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  // Keep encoded separators from changing the path boundary when a server decodes the URL.
  return url.pathname.startsWith('/app/') && !/%(?:2f|5c)/i.test(url.pathname);
}

/** On any port: a host's preview origin is the same name on another port. */
function onHostName(origin: string, url: URL): boolean {
  const home = URL.parse(origin);
  return !!home && url.protocol === home.protocol && url.hostname === home.hostname && !url.username && !url.password &&
    (url.protocol === 'https:' || url.protocol === 'http:');
}

/** No encoded separator, as in allowsAppNavigation. */
const previewPath = (url: URL) =>
  /^\/preview\/[1-9][0-9]{0,4}\//.test(url.pathname) && Number(url.pathname.split('/')[2]) <= 65_535 && !/%(?:2f|5c)/i.test(url.pathname);

const filesPath = (url: URL) => /^\/files\/[^/]+\//.test(url.pathname) && !/%(?:2f|5c)/i.test(url.pathname);

/** Through the host's own origin or its preview origin. */
export function isFilesAddress(origin: string, address: string): boolean {
  const url = URL.parse(address);
  return !!url && onHostName(origin, url) && filesPath(url);
}

/** A preview, or a workspace's static page, which needs the same login: through the host's own origin or its preview origin
 * (packages/identity/src/origins.ts). */
export function isPreviewPage(origin: string, address: string): boolean {
  const url = URL.parse(address);
  return !!url && onHostName(origin, url) && (previewPath(url) || filesPath(url));
}

/** The 网页 tab's pages, on the host's preview origin only: a page of the host page's own origin in a frame of it would reach
 * the app's bridges on the page's window through `parent`. */
export function isWebTabFrame(origin: string, address: string): boolean {
  const url = URL.parse(address);
  return !!url && url.origin !== origin && onHostName(origin, url) && (url.pathname === '/frame/' || previewPath(url) || filesPath(url));
}

/** http(s) of another origin, for the system browser; another scheme stays refused. */
export function isExternalWebPage(origin: string, address: string): boolean {
  const url = URL.parse(address);
  if (!url || url.username || url.password || (url.protocol !== 'https:' && url.protocol !== 'http:')) return false;
  return url.origin !== origin;
}

/**
 * `host` is the 401 page's 「打开主机页面」: the app window comes forward, where the login is renewed. `browser` only for a new
 * window the page asks for: a page that navigates itself to another site (a script, an OAuth redirect) needs no click, so it
 * stays.
 */
export function previewExit(origin: string, address: string, how: 'navigate' | 'window'): 'preview' | 'host' | 'browser' | 'refuse' {
  if (isPreviewPage(origin, address)) return 'preview';
  if (allowsAppNavigation(origin, address)) return 'host';
  return how === 'window' && isExternalWebPage(origin, address) ? 'browser' : 'refuse';
}

/** Exactly tailscaleLoginHost at its default port: a subdomain, a look-alike host or another scheme is not one. */
export function isTailscaleLoginPage(address: string): boolean {
  const url = URL.parse(address);
  return Boolean(url && url.protocol === 'https:' && url.hostname === tailscaleLoginHost && !url.port && !url.username && !url.password);
}

/** A blob the host's own page made: the image zoom's 「打开原图」 and 「下载」 hand over an image that way. */
export function isPageBlob(origin: string, address: string): boolean {
  if (!address.startsWith('blob:')) return false;
  const inner = URL.parse(address.slice(5));
  return Boolean(inner && inner.origin === origin && !inner.username && !inner.password);
}

/** The clipboard, for 复制 and the terminal's 粘贴. Everything else stays refused. */
export const HOST_PAGE_PERMISSIONS: readonly string[] = ['clipboard-sanitized-write', 'clipboard-read'];

/** `requesting`: the frame's URL or origin. A frame of another origin, or one embedded by another origin (`embedding`, as a
 * check reports it), gets nothing. */
export function allowsPermission(origin: string, permission: string, requesting: string | undefined, embedding?: string): boolean {
  if (!HOST_PAGE_PERMISSIONS.includes(permission)) return false;
  if (embedding && URL.parse(embedding)?.origin !== origin) return false;
  return URL.parse(requesting ?? '')?.origin === origin;
}
