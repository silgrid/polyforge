import { LOCAL_ORIGIN } from '../launcher/bridge.ts';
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

/** Whether a host window may show `address`: its own origin's /app/ pages only, over HTTP or HTTPS. */
export function allowsAppNavigation(origin: string, address: string): boolean {
  const url = URL.parse(address);
  if (!url || url.origin !== origin || url.username || url.password) return false;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  // Keep encoded separators from changing the path boundary when a server decodes the URL.
  return url.pathname.startsWith('/app/') && !/%(?:2f|5c)/i.test(url.pathname);
}
