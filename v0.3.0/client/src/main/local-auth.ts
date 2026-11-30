import { safeStorage } from 'electron';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rename, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { LOCAL_ORIGIN } from '../launcher/bridge.ts';

const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const credentialFile = 'kiri-workstation-secret';

export async function localSecret(userData: string): Promise<string> {
  const path = join(userData, credentialFile);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (file) {
    try {
      const st = await file.stat();
      if (!st.isFile() || (st.mode & 0o777) !== 0o600 || st.uid !== process.getuid?.() || st.nlink !== 1 || st.size > 4096) {
        throw new Error('Invalid workstation credential file.');
      }
      const [format, ...data] = await file.readFile();
      const bytes = Buffer.from(data);
      const secret = format === 1 ? (await safeStorage.decryptStringAsync(bytes)).result : format === 0 ? bytes.toString('utf8') : '';
      if (!secretPattern.test(secret)) throw new Error('Invalid workstation credential.');
      return secret;
    } finally { await file.close(); }
  }

  const secret = randomBytes(32).toString('base64url');
  const encrypted = await safeStorage.isAsyncEncryptionAvailable().catch(() => false);
  const data = encrypted ? await safeStorage.encryptStringAsync(secret).catch(() => undefined) : undefined;
  const bytes = Buffer.concat([Buffer.from([data ? 1 : 0]), data ?? Buffer.from(secret)]);
  const pending = `${path}.${randomBytes(8).toString('hex')}`;
  try {
    await writeFile(pending, bytes, { mode: 0o600, flag: 'wx', flush: true });
    await rename(pending, path);
  } finally { await rm(pending, { force: true }); }
  return secret;
}

// Direct loopback request from the main process. Redirects are never followed.
export function localSessionToken(password: string): Promise<string> {
  const body = JSON.stringify({ password });
  return new Promise((resolve, reject) => {
    const failure = () => reject(new Error('无法登录本地工作站。'));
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
