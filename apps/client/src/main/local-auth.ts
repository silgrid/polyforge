import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { LOCAL_ORIGIN } from '../shared/local-workstation-bridge.ts';
import { writePrivateAtomic } from './private-file.ts';

const secretPattern = /^[A-Za-z0-9_-]{43}$/;
/** The local workstation password under userData: one format byte, 0 (UTF-8 text), then the password; mode 0600. */
export const LOCAL_SECRET_FILE = 'kiri-workstation-secret';

// The password only opens the loopback workstation this client starts, and it sits in userData next to the client's
// own profile, the same trust boundary. So it is a plain 0600 file and never touches the macOS keychain: an ad-hoc
// signed build has a new code identity each time, and the keychain would ask about it again after every new package.
export async function localSecret(userData: string): Promise<string> {
  const stored = await readLocalSecret(userData);
  if (stored !== undefined) return stored;
  const secret = randomBytes(32).toString('base64url');
  await writePrivateAtomic(fsPromises, join(userData, LOCAL_SECRET_FILE), Buffer.concat([Buffer.from([0]), Buffer.from(secret)]));
  return secret;
}

/** The stored password, read only: undefined when there is none yet (no file, or the old format 1 that is replaced). */
export async function readLocalSecret(userData: string): Promise<string | undefined> {
  const path = join(userData, LOCAL_SECRET_FILE);
  // Read by hand, not readPrivateFile: a link here rejects with its own ELOOP.
  const file = await fsPromises.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (file) {
    try {
      const st = await file.stat();
      if (!st.isFile() || (st.mode & 0o777) !== 0o600 || st.uid !== process.getuid?.() || st.nlink !== 1 || st.size > 4096) {
        throw new Error('Invalid workstation credential file.');
      }
      const [format, ...data] = await file.readFile();
      // Transition code; delete it after the first formal v0.3.0 tag. Earlier v0.3.0 builds wrote format 1, the
      // keychain-encrypted (safeStorage) password. It is not decrypted, which would ask the keychain again: it reads as
      // none, and localSecret replaces it by a new password. The client reads this file only in LocalWorkstation.start(), right before
      // start.mjs starts the container; start.mjs keeps a container only while its configuration label matches, and the
      // label covers the password, so a new password always gets a new container and none still needs the old one.
      if (format !== 1) {
        const secret = format === 0 ? Buffer.from(data).toString('utf8') : '';
        if (!secretPattern.test(secret)) throw new Error('Invalid workstation credential.');
        return secret;
      }
    } finally { await file.close(); }
  }
  return undefined;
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
