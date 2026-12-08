import { LOCAL_ORIGIN } from '../shared/local-workstation-bridge.ts';
import { feedbackIssueNewUrl, feedbackMyIssuesUrl, tailscaleLoginHost } from '../shared/client-app-bridge.ts';
import { parseOrigin } from '../shared/workstation-install.ts';
import { WORKSTATION_COPY } from '../shared/workstation-copy.ts';

/**
 * A remote host's origin: a root HTTP or HTTPS address on any host, without path, query, fragment or credentials,
 * never this Mac's own host (LOCAL_ORIGIN). Throws with the sentence for the page otherwise. Plain HTTP carries the
 * key and the login cookie in clear text: the owner allows it for LAN and VPN hosts.
 */
export function workstationOrigin(address: unknown): string {
  const parsed = parseOrigin(address);
  if (!parsed.ok) throw new Error(parsed.message);
  if (parsed.origin === LOCAL_ORIGIN) throw new Error(WORKSTATION_COPY.err.isLocal);
  return parsed.origin;
}

/** Whether a host's page may show `address`: its own origin's /app/ pages only, over HTTP or HTTPS. */
export function allowsAppNavigation(origin: string, address: string): boolean {
  const url = URL.parse(address);
  if (!url || url.origin !== origin || url.username || url.password) return false;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  // Keep encoded separators from changing the path boundary when a server decodes the URL.
  return url.pathname.startsWith('/app/') && !/%(?:2f|5c)/i.test(url.pathname);
}

/** Whether `url` is on the scheme and host name of `origin` on any port, over HTTP or HTTPS, without credentials. */
function onHostName(origin: string, url: URL): boolean {
  const home = URL.parse(origin);
  return !!home && url.protocol === home.protocol && url.hostname === home.hostname && !url.username && !url.password &&
    (url.protocol === 'https:' || url.protocol === 'http:');
}

/** A /preview/<port>/ path: a port 1–65535 written plainly, no encoded separator. */
const previewPath = (url: URL) =>
  /^\/preview\/[1-9][0-9]{0,4}\//.test(url.pathname) && Number(url.pathname.split('/')[2]) <= 65_535 && !/%(?:2f|5c)/i.test(url.pathname);

/** A workspace's static page, /files/<workspace>/… (workstation/service/www.ts): no encoded separator. */
const filesPath = (url: URL) => /^\/files\/[^/]+\//.test(url.pathname) && !/%(?:2f|5c)/i.test(url.pathname);

/**
 * Whether `address` is a preview of the host at `origin` (polyforge#286 dev.31 PREVIEW, workstation/service/preview.ts),
 * or a workspace's static page there (/files/, which needs the same login):
 * the /preview/<port>/ pages of its scheme and host name on any port — its own origin's, or its preview origin's (the
 * same name on another port, workstation/service/origins.ts). The Mac app opens one in a window of its own with the
 * host page's login (index.ts openPreview).
 */
export function isPreviewPage(origin: string, address: string): boolean {
  const url = URL.parse(address);
  return !!url && onHostName(origin, url) && (previewPath(url) || filesPath(url));
}

/**
 * Whether a subframe of the host page at `origin` may show `address`: the 网页 tab (renderer WebTab.tsx) — its preview
 * origin's frame page (/frame/) or previews, on the host's scheme and name but another port. Never the page's own
 * origin: a dev page in a frame of it would reach the app's bridges on the page's window through `parent`.
 */
export function isWebTabFrame(origin: string, address: string): boolean {
  const url = URL.parse(address);
  return !!url && url.origin !== origin && onHostName(origin, url) && (url.pathname === '/frame/' || previewPath(url));
}

/**
 * Whether `address` is a web page off the host at `origin`, which the Mac app hands to the system browser from a preview
 * window (PORTS polyforge#308 B3, previewExit): http(s) of another origin, no credentials. Another scheme stays refused.
 */
export function isExternalWebPage(origin: string, address: string): boolean {
  const url = URL.parse(address);
  if (!url || url.username || url.password || (url.protocol !== 'https:' && url.protocol !== 'http:')) return false;
  return url.origin !== origin;
}

/**
 * Where a preview window's page may go (index.ts openPreview; PORTS polyforge#308 B3): another preview of the host
 * (`preview`, in the window, or a new one for a new window), the host's own page (`host`: the 401 page's 「打开主机页面」
 * brings that host's app window forward, where the login is renewed), and another site's page only for a new window the
 * page asks for (`browser`: a target=_blank link, the system browser) — a page that navigates itself there (a script, an
 * OAuth redirect) needs no click and stays. Anything else is refused.
 */
export function previewExit(origin: string, address: string, how: 'navigate' | 'window'): 'preview' | 'host' | 'browser' | 'refuse' {
  if (isPreviewPage(origin, address)) return 'preview';
  if (allowsAppNavigation(origin, address)) return 'host';
  return how === 'window' && isExternalWebPage(origin, address) ? 'browser' : 'refuse';
}

/**
 * Whether `address` is a page of Tailscale's login site a host page may open in the browser: `https:` on exactly
 * tailscaleLoginHost at its default port, no credentials. A subdomain, a look-alike host or another scheme is not one.
 */
export function isTailscaleLoginPage(address: string): boolean {
  const url = URL.parse(address);
  return Boolean(url && url.protocol === 'https:' && url.hostname === tailscaleLoginHost && !url.port && !url.username && !url.password);
}

/**
 * Whether `address` is one of 反馈's GitHub pages a host page may open in the browser: the new-issue form with any query
 * (the prefilled report), or exactly the user's own issues list. Another path, host, port or scheme is not one.
 */
export function isFeedbackIssuePage(address: string): boolean {
  const url = URL.parse(address);
  if (!url || url.username || url.password || url.hash) return false;
  return `${url.origin}${url.pathname}` === feedbackIssueNewUrl || url.href === feedbackMyIssuesUrl;
}

/**
 * Whether `address` is a blob: URL the host's own page made (`origin`: same scheme, host and port, no credentials): the
 * image zoom's 「打开原图」 and 「下载」 (renderer/ImageZoom.tsx) hand over an image the page holds that way.
 */
export function isPageBlob(origin: string, address: string): boolean {
  if (!address.startsWith('blob:')) return false;
  const inner = URL.parse(address.slice(5));
  return Boolean(inner && inner.origin === origin && !inner.username && !inner.password);
}

/**
 * The permissions a host page may have: writing and reading the clipboard (copyText's navigator.clipboard.writeText,
 * Shell's 粘贴 through navigator.clipboard.readText). Everything else stays refused.
 */
export const HOST_PAGE_PERMISSIONS: readonly string[] = ['clipboard-sanitized-write', 'clipboard-read'];

/**
 * Whether a host page's session grants `permission` to the frame at `requesting` (its URL or origin): a permission
 * of HOST_PAGE_PERMISSIONS, to the host's own origin only. A frame of another origin, or one embedded by another
 * origin (`embedding`, as a check reports it), gets nothing.
 */
export function allowsPermission(origin: string, permission: string, requesting: string | undefined, embedding?: string): boolean {
  if (!HOST_PAGE_PERMISSIONS.includes(permission)) return false;
  if (embedding && URL.parse(embedding)?.origin !== origin) return false;
  return URL.parse(requesting ?? '')?.origin === origin;
}
