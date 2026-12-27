// A phone browser signs itself in with a pairing ticket (PWA lane, dev.27): POST /api/devices/claim with platform "web"
// (packages/identity/src/devices.ts). The host answers with an HttpOnly session cookie only — 30 days, renewed whenever
// the page opens — so the page keeps nothing; the device shows up in 设置 → 对外访问 → 手机 under its browser's name.
import { pageFetch } from '@polyforge/ui/kit/requests';
import { cleartextOrigin, loopbackOrigin } from '@polyforge/ui/settings/read';

/**
 * The ticket of a pairing link of this page's own host: `<origin>/app/pair#v1.<ticket>[.<pin>]` (the QR code's text; the
 * optional pin is the host certificate's SHA-256, which the Android app checks — a browser ignores it).
 */
export function pairingLinkTicket(text: string, origin: string): { ticket: string } | { error: string } {
  let url: URL;
  try { url = new URL(text.trim()); } catch { return { error: '这不是配对链接。请粘贴主机「添加手机」二维码里的链接（以 /app/pair#v1. 开头的地址）。' }; }
  const match = /^#v1\.([A-Za-z0-9_-]{43})(?:\.[A-Za-z0-9_-]{43})?$/.exec(url.hash);
  if (!match || !/\/pair\/?$/.test(url.pathname)) return { error: '这不是配对链接。请粘贴主机「添加手机」二维码里的链接（以 /app/pair#v1. 开头的地址）。' };
  if (url.origin !== origin) return { error: `这是另一个地址（${url.origin}）的配对链接；此 App 的地址是 ${origin}。请用主机的 ts.net 地址打开主机页面后重新生成二维码。` };
  return { ticket: match[1] };
}

/** A browser may be signed in here: https, or http that stays on this machine or inside the tailnet (devices.ts browserSafe). */
export const browserPairingAllowed = (origin: string) => origin.startsWith('https:') || loopbackOrigin(origin) || !cleartextOrigin(origin);

export class PairingError extends Error {
  readonly code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

/** Claims `ticket` for this browser; resolves once the host set the session cookie. */
export async function claimForBrowser(ticket: string, name: string, origin = location.origin): Promise<void> {
  let response: Response;
  try {
    response = await pageFetch('/api/devices/claim', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket, name, platform: 'web' }),
    }, (path, init) => fetch(origin + path, init));
  } catch {
    throw new PairingError('无法连接主机。请确认手机上的 Tailscale 已连接，然后重试。');
  }
  if (response.ok) return;
  const body = await response.json().catch(() => undefined) as { error?: unknown; code?: unknown } | undefined;
  const code = typeof body?.code === 'string' ? body.code : undefined;
  const said = typeof body?.error === 'string' && body.error ? body.error : `主机拒绝了配对（HTTP ${response.status}）。`;
  throw new PairingError(response.status === 404 ? '此主机版本过旧，不支持浏览器配对。请先更新主机。' : said, code);
}

/** GET /api/web-auth: this browser holds a session (a network failure counts as yes: the page itself reports it). */
export async function signedIn(origin = location.origin): Promise<boolean> {
  try {
    const response = await pageFetch('/api/web-auth', { credentials: 'same-origin', cache: 'no-store' }, (path, init) => fetch(origin + path, init));
    if (!response.ok) return true;
    const body = await response.json() as { enabled?: unknown; authenticated?: unknown };
    return body.enabled === false || body.authenticated === true;
  } catch {
    return true;
  }
}
