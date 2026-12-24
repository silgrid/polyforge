import { request } from 'node:http';
import type { Session } from 'electron';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import type { WorkstationResult } from '../shared/client-app-bridge.ts';
import { LOCAL_ORIGIN } from '../shared/local-workstation-bridge.ts';

export type LocalCookieSession = Pick<Session, 'cookies'> & { setProxy(config: { mode: 'direct' }): Promise<void> };

export function setLocalCookie(session: LocalCookieSession, value: string) {
  return session.cookies.set({ url: LOCAL_ORIGIN, name: 'pi_web_session', value, path: '/', httpOnly: true, sameSite: 'strict' });
}

/** Signs in to the local host with its current host key and rewrites the page's session cookie. */
export async function signInLocalHost(hooks: {
  running(): boolean;
  hostKey(): Promise<string>;
  session(): LocalCookieSession;
  onError?(error: unknown): void;
}): Promise<WorkstationResult> {
  if (!hooks.running()) return { ok: false, code: 'not-found', message: WORKSTATION_COPY.localHost.notRunning };
  try {
    const value = await localSessionToken(await hooks.hostKey());
    const session = hooks.session();
    await session.setProxy({ mode: 'direct' });
    await setLocalCookie(session, value);
    return { ok: true };
  } catch (error) {
    hooks.onError?.(error);
    if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') return { ok: false, code: 'unreachable', message: WORKSTATION_COPY.localHost.notStarted };
    return { ok: false, code: 'busy', message: WORKSTATION_COPY.localHost.notReady };
  }
}

// Direct loopback request from the main process. Redirects are never followed.
export function localSessionToken(password: string): Promise<string> {
  const body = JSON.stringify({ password });
  return new Promise((resolve, reject) => {
    const failure = () => reject(new Error('无法登录本机。'));
    const req = request(`${LOCAL_ORIGIN}/api/web-auth`, {
      method: 'POST', agent: false, signal: AbortSignal.timeout(3000),
      headers: { origin: LOCAL_ORIGIN, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, async res => {
      try {
        if (res.statusCode !== 200) return failure();
        const token = (res.headers['set-cookie'] ?? []).map(header => /^pi_web_session=([^;]+)/.exec(header)?.[1]).find(Boolean);
        if (token === undefined) return failure();
        let text = '';
        for await (const chunk of res.setEncoding('utf8')) {
          text += chunk;
          if (text.length > 1024) return failure();
        }
        if (JSON.parse(text)?.ok !== true) return failure();
        resolve(token);
      } catch { failure(); }
      finally { res.destroy(); }
    });
    req.on('error', (error: NodeJS.ErrnoException) => { if (error.code === 'ECONNREFUSED') reject(error); else failure(); });
    req.end(body);
  });
}
