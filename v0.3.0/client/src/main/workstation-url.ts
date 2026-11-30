import { LOCAL_ORIGIN } from '../launcher/bridge.ts';

export function workstationOrigin(address: unknown): string {
  const invalid = '工作站地址仅接受 HTTPS 源地址，不含路径、查询、片段或凭据。';
  if (typeof address !== 'string' || address.length > 2048) throw new Error(invalid);
  const text = address.trim();
  // Validate the input before URL parsing can normalize away an empty credential or a dot segment.
  if (!/^https:\/\/[^/?#@\\\s]+\/?$/i.test(text)) throw new Error(invalid);
  const url = URL.parse(text);
  if (!url || url.protocol !== 'https:' || url.href !== `${url.origin}/`) throw new Error(invalid);
  return url.origin;
}

export function allowsAppNavigation(origin: string, address: string): boolean {
  const url = URL.parse(address);
  if (!url || url.origin !== origin || url.username || url.password) return false;
  if (url.protocol !== 'https:' && (origin !== LOCAL_ORIGIN || !address.startsWith(`${LOCAL_ORIGIN}/`))) return false;
  // Keep encoded separators from changing the path boundary when a server decodes the URL.
  return url.pathname.startsWith('/app/') && !/%(?:2f|5c)/i.test(url.pathname);
}
