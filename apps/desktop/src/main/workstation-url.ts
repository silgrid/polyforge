import { LOCAL_ORIGIN } from '../shared/local-workstation-bridge.ts';
import { tailscaleLoginHost } from '../shared/client-app-bridge.ts';
import { parseOrigin } from '../shared/workstation-install.ts';
import { WORKSTATION_COPY } from '../shared/workstation-copy.ts';

export function workstationOrigin(address: unknown): string {
  const parsed = parseOrigin(address);
  if (!parsed.ok) throw new Error(parsed.message);
  if (parsed.origin === LOCAL_ORIGIN) throw new Error(WORKSTATION_COPY.err.isLocal);
  return parsed.origin;
}

export function allowsAppNavigation(origin: string, address: string): boolean {
  const url = URL.parse(address);
  if (!url || url.origin !== origin || url.username || url.password) return false;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  // Keep encoded separators from changing the path boundary when a server decodes the URL.
  return url.pathname.startsWith('/app/') && !/%(?:2f|5c)/i.test(url.pathname);
}

function onHostName(origin: string, url: URL): boolean {
  const home = URL.parse(origin);
  return !!home && url.protocol === home.protocol && url.hostname === home.hostname && !url.username && !url.password &&
    (url.protocol === 'https:' || url.protocol === 'http:');
}

const previewPath = (url: URL) =>
  /^\/preview\/[1-9][0-9]{0,4}\//.test(url.pathname) && Number(url.pathname.split('/')[2]) <= 65_535 && !/%(?:2f|5c)/i.test(url.pathname);

const filesPath = (url: URL) => /^\/files\/[^/]+\//.test(url.pathname) && !/%(?:2f|5c)/i.test(url.pathname);

export function isFilesAddress(origin: string, address: string): boolean {
  const url = URL.parse(address);
  return !!url && onHostName(origin, url) && filesPath(url);
}

export function isPreviewPage(origin: string, address: string): boolean {
  const url = URL.parse(address);
  return !!url && onHostName(origin, url) && (previewPath(url) || filesPath(url));
}

/** On the host page's own origin a framed page would reach the app's bridges through `parent`. */
export function isWebTabFrame(origin: string, address: string): boolean {
  const url = URL.parse(address);
  return !!url && url.origin !== origin && onHostName(origin, url) && (url.pathname === '/frame/' || previewPath(url) || filesPath(url));
}

export function isExternalWebPage(origin: string, address: string): boolean {
  const url = URL.parse(address);
  if (!url || url.username || url.password || (url.protocol !== 'https:' && url.protocol !== 'http:')) return false;
  return url.origin !== origin;
}

/** A page that navigates itself to another site needs no click, so only a new window may open the browser. */
export function previewExit(origin: string, address: string, how: 'navigate' | 'window'): 'preview' | 'host' | 'browser' | 'refuse' {
  if (isPreviewPage(origin, address)) return 'preview';
  if (allowsAppNavigation(origin, address)) return 'host';
  return how === 'window' && isExternalWebPage(origin, address) ? 'browser' : 'refuse';
}

export function isTailscaleLoginPage(address: string): boolean {
  const url = URL.parse(address);
  return Boolean(url && url.protocol === 'https:' && url.hostname === tailscaleLoginHost && !url.port && !url.username && !url.password);
}

export function isPageBlob(origin: string, address: string): boolean {
  if (!address.startsWith('blob:')) return false;
  const inner = URL.parse(address.slice(5));
  return Boolean(inner && inner.origin === origin && !inner.username && !inner.password);
}

export const HOST_PAGE_PERMISSIONS: readonly string[] = ['clipboard-sanitized-write', 'clipboard-read'];

export function allowsPermission(origin: string, permission: string, requesting: string | undefined, embedding?: string): boolean {
  if (!HOST_PAGE_PERMISSIONS.includes(permission)) return false;
  if (embedding && URL.parse(embedding)?.origin !== origin) return false;
  return URL.parse(requesting ?? '')?.origin === origin;
}
