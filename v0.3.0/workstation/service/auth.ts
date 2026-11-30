import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';

const cookieName = 'pi_web_session';
const lifetime = 12 * 60 * 60 * 1000;
const windowMs = 60_000;
const maxSessions = 128;
const fileName = 'auth-sessions.json';
const hash = (text: string) => createHash('sha256').update(text).digest();
const tokenKey = (token: string) => hash(token).toString('hex');

// The TLS proxy must preserve Host. Forwarding headers never establish trust.
export function allowedHost(req: IncomingMessage, origin: URL): boolean {
  const hosts = req.headersDistinct.host;
  return hosts?.length === 1 && hosts[0].toLowerCase() === origin.host;
}

export function sameOrigin(req: IncomingMessage, origin: URL): boolean {
  const origins = req.headersDistinct.origin;
  if (origins && (origins.length !== 1 || origins[0] !== origin.origin)) return false;
  const site = req.headers['sec-fetch-site'];
  if (site === undefined) return true; // Native clients do not send Fetch Metadata.
  const read = req.method === 'GET' || req.method === 'HEAD';
  return read ? site === 'same-origin' || site === 'none' : site === 'same-origin' && !!origins;
}

/** The salted password fingerprint the file is bound to: another password invalidates every stored login. */
function fingerprint(password: string, salt: Buffer): Buffer {
  return scryptSync(password, salt, 32);
}

type Stored = { salt: Buffer; sessions: Map<string, number> };

// Only sha256(token) and the expiry are kept: the file never holds a cookie value or the password.
function load(path: string, password: string, now: number): Stored | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { return; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 64 * 1024) return;
    const doc = JSON.parse(readFileSync(fd, 'utf8')) as Record<string, unknown>;
    if (doc?.version !== 1 || typeof doc.salt !== 'string' || typeof doc.password !== 'string' || !Array.isArray(doc.sessions)) return;
    const salt = Buffer.from(doc.salt, 'base64');
    const expected = Buffer.from(doc.password, 'base64');
    const actual = fingerprint(password, salt);
    if (salt.length !== 16 || expected.length !== actual.length || !timingSafeEqual(expected, actual)) return;
    const sessions = new Map<string, number>();
    for (const row of doc.sessions as unknown[]) {
      const { token, expiresAt } = (row ?? {}) as Record<string, unknown>;
      if (typeof token === 'string' && /^[a-f0-9]{64}$/.test(token) && typeof expiresAt === 'number' &&
          expiresAt > now && expiresAt <= now + lifetime && sessions.size < maxSessions) sessions.set(token, expiresAt);
    }
    return { salt, sessions };
  } catch { return; }
  finally { closeSync(fd); }
}

export class Auth {
  private readonly digest: Buffer;
  private readonly secure: string;
  private readonly path: string | undefined;
  private readonly salt: Buffer;
  private readonly sessions: Map<string, number>;
  private readonly passwordFingerprint: string;
  private failures = 0;
  private resetAt = 0;

  /** With `state`, logins survive a restart in `<state>/auth-sessions.json` (0600) until they expire or the password changes. */
  constructor(password: string, origin: URL, state?: string) {
    this.digest = hash(password);
    this.secure = origin.protocol === 'https:' ? '; Secure' : '';
    this.path = state === undefined ? undefined : join(state, fileName);
    const stored = this.path ? load(this.path, password, Date.now()) : undefined;
    this.salt = stored?.salt ?? randomBytes(16);
    this.sessions = stored?.sessions ?? new Map();
    this.passwordFingerprint = fingerprint(password, this.salt).toString('base64');
    // A file bound to another password (or unreadable) is replaced at once, so its logins stay revoked.
    if (this.path && !stored) this.save();
  }

  /** Best effort: a login that cannot be persisted still works until the service restarts. */
  private save(): void {
    if (!this.path) return;
    const now = Date.now();
    for (const [token, expires] of this.sessions) if (expires <= now) this.sessions.delete(token);
    const text = `${JSON.stringify({ version: 1, salt: this.salt.toString('base64'), password: this.passwordFingerprint,
      sessions: [...this.sessions].map(([token, expiresAt]) => ({ token, expiresAt })) })}\n`;
    const temp = join(dirname(this.path), `.${fileName}.${randomUUID()}`);
    try {
      const fd = openSync(temp, 'wx', 0o600);
      try {
        writeFileSync(fd, text, 'utf8');
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(temp, this.path);
    } catch {
      try { rmSync(temp, { force: true }); } catch { /* keep the in-memory session */ }
    }
  }

  private token(req: IncomingMessage): string | undefined {
    const matches = req.headers.cookie?.split(';').map(part => part.trim()).filter(part => part.startsWith(`${cookieName}=`));
    return matches?.length === 1 ? matches[0].slice(cookieName.length + 1) : undefined;
  }

  active(token: string): boolean {
    return (this.sessions.get(tokenKey(token)) ?? 0) > Date.now();
  }

  authenticated(req: IncomingMessage): string | undefined {
    const token = this.token(req);
    if (token && this.active(token)) return token;
  }

  retryAfter(): number {
    const now = Date.now();
    if (now >= this.resetAt) return 0;
    return this.failures >= 8 ? Math.ceil((this.resetAt - now) / 1000) : 0;
  }

  private cookie(value: string, age: number): string {
    return `${cookieName}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${this.secure}`;
  }

  login(req: IncomingMessage, res: ServerResponse, password: unknown): boolean {
    const now = Date.now();
    if (now >= this.resetAt) {
      this.failures = 0;
      this.resetAt = now + windowMs;
    }
    if (typeof password !== 'string' || !timingSafeEqual(hash(password), this.digest)) {
      this.failures++;
      return false;
    }
    this.failures = 0;
    for (const [token, expires] of this.sessions) if (expires <= now) this.sessions.delete(token);
    const previous = this.token(req);
    if (previous) this.sessions.delete(tokenKey(previous));
    while (this.sessions.size >= maxSessions) this.sessions.delete(this.sessions.keys().next().value!);
    const token = randomBytes(32).toString('base64url');
    this.sessions.set(tokenKey(token), now + lifetime);
    this.save();
    res.setHeader('set-cookie', this.cookie(token, lifetime / 1000));
    return true;
  }

  logout(req: IncomingMessage, res: ServerResponse): void {
    const token = this.token(req);
    if (token && this.sessions.delete(tokenKey(token))) this.save();
    res.setHeader('set-cookie', this.cookie('', 0));
  }
}
