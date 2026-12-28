import { pageFetch } from '@polyforge/ui/kit/requests';
import { cleartextOrigin, loopbackOrigin } from '@polyforge/ui/host/devices';

export function pairingLinkTicket(text: string, origin: string): { ticket: string } | { error: string } {
  let url: URL;
  try { url = new URL(text.trim()); } catch { return { error: '这不是配对链接。请粘贴主机「添加手机」二维码里的链接（以 /app/pair#v1. 开头的地址）。' }; }
  const match = /^#v1\.([A-Za-z0-9_-]{43})(?:\.[A-Za-z0-9_-]{43})?$/.exec(url.hash);
  if (!match || !/\/pair\/?$/.test(url.pathname)) return { error: '这不是配对链接。请粘贴主机「添加手机」二维码里的链接（以 /app/pair#v1. 开头的地址）。' };
  if (url.origin !== origin) return { error: `这是另一个地址（${url.origin}）的配对链接；此 App 的地址是 ${origin}。请用主机的 ts.net 地址打开主机页面后重新生成二维码。` };
  return { ticket: match[1] };
}

/** Must agree with devices.ts browserSafe. */
export const browserPairingAllowed = (origin: string) => origin.startsWith('https:') || loopbackOrigin(origin) || !cleartextOrigin(origin);

export class PairingError extends Error {
  readonly code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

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
  throw new PairingError(said, code);
}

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
