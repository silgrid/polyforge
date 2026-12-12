import { request } from 'node:http';
import { LOCAL_ORIGIN } from '../shared/local-workstation-bridge.ts';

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
        if (res.statusCode !== 200 || res.headers['set-cookie']?.length !== 1) return failure();
        const match = /^pi_web_session=([A-Za-z0-9_-]{43}); HttpOnly; SameSite=Strict; Path=\/; Max-Age=43200$/.exec(res.headers['set-cookie'][0]);
        if (!match) return failure();
        let text = '';
        for await (const chunk of res.setEncoding('utf8')) {
          text += chunk;
          if (text.length > 1024) return failure();
        }
        if (JSON.parse(text)?.ok !== true) return failure();
        resolve(match[1]);
      } catch { failure(); }
      finally { res.destroy(); }
    });
    req.on('error', failure);
    req.end(body);
  });
}
