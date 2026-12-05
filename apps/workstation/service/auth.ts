import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { readSmallFile, writeFileAtomic } from './state-file.ts';

const cookieName = 'pi_web_session';
const lifetime = 12 * 60 * 60 * 1000;
/** The longest session a device may hold: a phone browser's (devices.ts webLifetime). */
export const maxDeviceLifetime = 30 * 24 * 60 * 60 * 1000;
const windowMs = 60_000;
const maxSessions = 128;
const fileName = 'auth-sessions.json';
const hash = (text: string) => createHash('sha256').update(text).digest();
const tokenKey = (token: string) => hash(token).toString('hex');

/** `origin` is the one the request's Host matched (origins.ts): a page of one origin never writes to another. */
export function sameOrigin(req: IncomingMessage, origin: URL): boolean {
  const origins = req.headersDistinct.origin;
  if (origins && (origins.length !== 1 || origins[0] !== origin.origin)) return false;
  const site = req.headers['sec-fetch-site'];
  if (site === undefined) return true; // Native clients do not send Fetch Metadata.
  const read = req.method === 'GET' || req.method === 'HEAD';
  return read ? site === 'same-origin' || site === 'none' : site === 'same-origin' && !!origins;
}

/** The salted password fingerprint the file is bound to: another password invalidates every stored login. */
export function fingerprint(password: string, salt: Buffer): Buffer {
  return scryptSync(password, salt, 32);
}

/**
 * A state file bound to the host key (auth-sessions.json, devices.json): its salt and its `key` rows when it is
 * `version` and its salted fingerprint matches password; undefined for anything else (missing, unreadable, another
 * version, another key), so the caller starts empty and replaces the file.
 */
export function readKeyBound(path: string, password: string, version: number, key: string): { salt: Buffer; rows: unknown[] } | undefined {
  const file = readSmallFile(path, 64 * 1024);
  if (file.kind !== 'file') return;
  try {
    const doc = JSON.parse(file.bytes.toString('utf8')) as Record<string, unknown>;
    if (doc?.version !== version || typeof doc.salt !== 'string' || typeof doc.password !== 'string' || !Array.isArray(doc[key])) return;
    const salt = Buffer.from(doc.salt, 'base64');
    const expected = Buffer.from(doc.password, 'base64');
    const actual = fingerprint(password, salt);
    if (salt.length !== 16 || expected.length !== actual.length || !timingSafeEqual(expected, actual)) return;
    return { salt, rows: doc[key] as unknown[] };
  } catch { return; }
}

type Session = { expiresAt: number; device?: string };
type Stored = { salt: Buffer; sessions: Map<string, Session> };
const deviceId = /^[a-f0-9]{16}$/;

// Only sha256(token), the expiry and a device session's device ID are kept: the file never holds a cookie value or the
// password. Version 2 (dev.26) added `device`; a version 1 file is not read, so every login of an older station ends
// once at the upgrade (plan-android §3.3) and the file is replaced.
function load(path: string, password: string, now: number): Stored | undefined {
  const stored = readKeyBound(path, password, 2, 'sessions');
  if (!stored) return;
  const sessions = new Map<string, Session>();
  for (const row of stored.rows) {
    const { token, expiresAt, device } = (row ?? {}) as Record<string, unknown>;
    if (typeof token === 'string' && /^[a-f0-9]{64}$/.test(token) && typeof expiresAt === 'number' &&
        expiresAt > now && expiresAt <= now + (device === undefined ? lifetime : maxDeviceLifetime) && sessions.size < maxSessions &&
        (device === undefined || (typeof device === 'string' && deviceId.test(device)))) {
      sessions.set(token, { expiresAt, ...(device !== undefined && { device: device as string }) });
    }
  }
  return { salt: stored.salt, sessions };
}

export class Auth {
  private readonly digest: Buffer;
  private readonly path: string | undefined;
  private readonly salt: Buffer;
  private readonly sessions: Map<string, Session>;
  private readonly passwordFingerprint: string;
  /** Failed logins per origin (`URL.origin`), so guessing on the tailnet never locks the local page out. */
  private readonly attempts = new Map<string, { failures: number; resetAt: number }>();

  /**
   * With `state`, logins survive a restart in `<state>/auth-sessions.json` (0600) until they expire or the password changes.
   * The sessions are shared by every origin; the cookie is host-only, so each origin logs in by itself. A session is the
   * host key's (no device) or one paired device's (devices.ts), which can be revoked alone.
   */
  constructor(password: string, state?: string) {
    this.digest = hash(password);
    this.path = state === undefined ? undefined : join(state, fileName);
    const stored = this.path ? load(this.path, password, Date.now()) : undefined;
    this.salt = stored?.salt ?? randomBytes(16);
    this.sessions = stored?.sessions ?? new Map();
    this.passwordFingerprint = fingerprint(password, this.salt).toString('base64');
    // A file bound to another password (or unreadable, or version 1) is replaced at once, so its logins stay revoked.
    if (this.path && !stored) this.save();
  }

  /** Best effort: a login that cannot be persisted still works until the service restarts. */
  private save(): void {
    if (!this.path) return;
    const now = Date.now();
    for (const [token, session] of this.sessions) if (session.expiresAt <= now) this.sessions.delete(token);
    const text = `${JSON.stringify({ version: 2, salt: this.salt.toString('base64'), password: this.passwordFingerprint,
      sessions: [...this.sessions].map(([token, { expiresAt, device }]) => ({ token, expiresAt, ...(device && { device }) })) })}\n`;
    try { writeFileAtomic(this.path, text); }
    catch { /* keep the in-memory session */ }
  }

  private token(req: IncomingMessage): string | undefined {
    const matches = req.headers.cookie?.split(';').map(part => part.trim()).filter(part => part.startsWith(`${cookieName}=`));
    return matches?.length === 1 ? matches[0].slice(cookieName.length + 1) : undefined;
  }

  active(token: string): boolean {
    return (this.sessions.get(tokenKey(token))?.expiresAt ?? 0) > Date.now();
  }

  authenticated(req: IncomingMessage): string | undefined {
    const token = this.token(req);
    if (token && this.active(token)) return token;
  }

  /** The device an active session belongs to; undefined for a host-key session (or none). */
  device(token: string): string | undefined {
    return this.active(token) ? this.sessions.get(tokenKey(token))?.device : undefined;
  }

  /** Seconds until `origin` takes another login after 8 failures within its 60 s window; 0 while it may try. */
  retryAfter(origin: URL): number {
    const now = Date.now();
    const window = this.attempts.get(origin.origin);
    if (!window || now >= window.resetAt) return 0;
    return window.failures >= 8 ? Math.ceil((window.resetAt - now) / 1000) : 0;
  }

  /**
   * Counts one login attempt of `origin` (the host key, a pairing claim or a device login, devices.ts): a failure
   * counts toward retryAfter, a success clears the window.
   */
  attempt(origin: URL, ok: boolean): void {
    const now = Date.now();
    for (const [key, ended] of this.attempts) if (now >= ended.resetAt) this.attempts.delete(key);
    let window = this.attempts.get(origin.origin);
    if (!window) this.attempts.set(origin.origin, window = { failures: 0, resetAt: now + windowMs });
    if (ok) window.failures = 0;
    else window.failures++;
  }

  /** `Secure` follows the origin the request matched: an `https://` one (a ts.net name always is) gets it. */
  private cookie(value: string, age: number, origin: URL): string {
    return `${cookieName}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${origin.protocol === 'https:' ? '; Secure' : ''}`;
  }

  login(req: IncomingMessage, res: ServerResponse, password: unknown, origin: URL): boolean {
    const ok = typeof password === 'string' && timingSafeEqual(hash(password), this.digest);
    this.attempt(origin, ok);
    if (ok) this.issue(req, res, origin);
    return ok;
  }

  /**
   * A new 12 h session and its cookie: the host key's, or `device`'s (devices.ts), whose earlier sessions end, so one
   * device holds one session; a device's may last `age` (up to maxDeviceLifetime: a phone browser's). The request's own
   * previous session ends too. Answers when it expires.
   */
  issue(req: IncomingMessage, res: ServerResponse, origin: URL, device?: string, age = lifetime): number {
    if (device === undefined ? age !== lifetime : age <= 0 || age > maxDeviceLifetime) throw new RangeError('Invalid session lifetime.');
    const now = Date.now();
    for (const [token, session] of this.sessions) {
      if (session.expiresAt <= now || (device !== undefined && session.device === device)) this.sessions.delete(token);
    }
    const previous = this.token(req);
    if (previous) this.sessions.delete(tokenKey(previous));
    while (this.sessions.size >= maxSessions) this.sessions.delete(this.sessions.keys().next().value!);
    const token = randomBytes(32).toString('base64url');
    const expiresAt = now + age;
    this.sessions.set(tokenKey(token), { expiresAt, ...(device !== undefined && { device }) });
    this.save();
    res.setHeader('set-cookie', this.cookie(token, Math.floor(age / 1000), origin));
    return expiresAt;
  }

  /**
   * A device session that slides (a phone browser's, devices.ts refresh): when less than `age` minus a day is left it
   * runs `age` from now again, under the same cookie value. Answers whether it was renewed.
   */
  extend(token: string, res: ServerResponse, origin: URL, age: number): boolean {
    const session = this.active(token) ? this.sessions.get(tokenKey(token)) : undefined;
    if (!session?.device || age <= 0 || age > maxDeviceLifetime) return false;
    const now = Date.now();
    if (session.expiresAt - now > age - 24 * 60 * 60 * 1000) return false;
    session.expiresAt = now + age;
    this.save();
    res.setHeader('set-cookie', this.cookie(token, Math.floor(age / 1000), origin));
    return true;
  }

  /** Ends every session of the devices `keep` refuses (a removed device; one a lost devices.json no longer names). */
  retainDevices(keep: (device: string) => boolean): void {
    let changed = false;
    for (const [token, session] of this.sessions) {
      if (session.device !== undefined && !keep(session.device)) changed = this.sessions.delete(token);
    }
    if (changed) this.save();
  }

  /** Clears the request's cookie (its session already ended). */
  clearCookie(res: ServerResponse, origin: URL): void {
    res.setHeader('set-cookie', this.cookie('', 0, origin));
  }

  logout(req: IncomingMessage, res: ServerResponse, origin: URL): void {
    const token = this.token(req);
    if (token && this.sessions.delete(tokenKey(token))) this.save();
    this.clearCookie(res, origin);
  }
}
