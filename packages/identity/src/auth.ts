import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { readSmallFile, writeFileAtomic } from '@polyforge/settings';

/** Preview must filter both the native cookie and every port-specific browser cookie. */
export const sessionCookie = /^pi_web_session(?:_\d{1,5})?=/;
const lifetime = 12 * 60 * 60 * 1000;
export const maxDeviceLifetime = 30 * 24 * 60 * 60 * 1000;
const windowMs = 60_000;
const maxSessions = 128;
const hash = (text: string) => createHash('sha256').update(text).digest();
const tokenKey = (token: string) => hash(token).toString('hex');

export function fingerprint(password: string, salt: Buffer): Buffer {
  return scryptSync(password, salt, 32);
}

/** Both stores are invalidated by a change of host key. */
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
    return { salt, rows: doc[key] };
  } catch { return; }
}

type Session = { expiresAt: number; device?: string };
const deviceId = /^[a-f0-9]{16}$/;

function load(path: string, password: string, now: number) {
  const stored = readKeyBound(path, password, 2, 'sessions');
  if (!stored) return;
  const sessions = new Map<string, Session>();
  for (const row of stored.rows) {
    const { token, expiresAt, device } = (row ?? {}) as Record<string, unknown>;
    if (typeof token === 'string' && /^[a-f0-9]{64}$/.test(token) && typeof expiresAt === 'number' &&
        expiresAt > now && expiresAt <= now + (device === undefined ? lifetime : maxDeviceLifetime) && sessions.size < maxSessions &&
        (device === undefined || (typeof device === 'string' && deviceId.test(device)))) {
      sessions.set(token, { expiresAt, ...(device !== undefined && { device }) });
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
  private readonly attempts = new Map<string, { failures: number; resetAt: number }>();

  constructor(password: string, state?: string) {
    this.digest = hash(password);
    this.path = state === undefined ? undefined : join(state, 'auth-sessions.json');
    const stored = this.path ? load(this.path, password, Date.now()) : undefined;
    this.salt = stored?.salt ?? randomBytes(16);
    this.sessions = stored?.sessions ?? new Map();
    this.passwordFingerprint = fingerprint(password, this.salt).toString('base64');
    if (this.path && !stored) this.save();
  }

  private save(): void {
    if (!this.path) return;
    const now = Date.now();
    for (const [token, session] of this.sessions) if (session.expiresAt <= now) this.sessions.delete(token);
    const text = `${JSON.stringify({ version: 2, salt: this.salt.toString('base64'), password: this.passwordFingerprint,
      sessions: [...this.sessions].map(([token, session]) => ({ token, ...session })) })}\n`;
    try { writeFileAtomic(this.path, text); }
    catch { /* keep the in-memory session */ }
  }

  private remaining(token: string): number {
    return (this.sessions.get(tokenKey(token))?.expiresAt ?? 0) - Date.now();
  }

  active(token: string): boolean {
    return this.remaining(token) > 0;
  }

  device(token: string): string | undefined {
    return this.active(token) ? this.sessions.get(tokenKey(token))?.device : undefined;
  }

  retryAfter(origin: URL): number {
    const now = Date.now();
    const window = this.attempts.get(origin.origin);
    if (!window || now >= window.resetAt) return 0;
    return window.failures >= 8 ? Math.ceil((window.resetAt - now) / 1000) : 0;
  }

  /** Pairing, device and host logins share one counter per origin. */
  attempt(origin: URL, ok: boolean): void {
    const now = Date.now();
    for (const [key, ended] of this.attempts) if (now >= ended.resetAt) this.attempts.delete(key);
    let window = this.attempts.get(origin.origin);
    if (!window) this.attempts.set(origin.origin, window = { failures: 0, resetAt: now + windowMs });
    if (ok) window.failures = 0;
    else window.failures++;
  }

  login(password: unknown, origin: URL, previous: string[]) {
    const ok = typeof password === 'string' && timingSafeEqual(hash(password), this.digest);
    this.attempt(origin, ok);
    return ok ? this.issue(previous) : undefined;
  }

  issue(previous: string[], device?: string, age = lifetime) {
    if (device === undefined ? age !== lifetime : age <= 0 || age > maxDeviceLifetime) throw new RangeError('Invalid session lifetime.');
    const now = Date.now();
    for (const [token, session] of this.sessions) {
      if (session.expiresAt <= now || (device !== undefined && session.device === device)) this.sessions.delete(token);
    }
    for (const old of previous) this.sessions.delete(tokenKey(old));
    while (this.sessions.size >= maxSessions) this.sessions.delete(this.sessions.keys().next().value!);
    const token = randomBytes(32).toString('base64url');
    const expiresAt = now + age;
    this.sessions.set(tokenKey(token), { expiresAt, ...(device !== undefined && { device }) });
    this.save();
    return { token, expiresAt, age };
  }

  extend(token: string, age: number): boolean {
    const session = this.active(token) ? this.sessions.get(tokenKey(token)) : undefined;
    if (!session?.device || age <= 0 || age > maxDeviceLifetime) return false;
    const now = Date.now();
    if (session.expiresAt - now > age - 24 * 60 * 60 * 1000) return false;
    session.expiresAt = now + age;
    this.save();
    return true;
  }

  retainDevices(keep: (device: string) => boolean): void {
    let changed = false;
    for (const [token, session] of this.sessions) {
      if (session.device !== undefined && !keep(session.device)) changed = this.sessions.delete(token);
    }
    if (changed) this.save();
  }

  logout(tokens: string[]): void {
    let changed = false;
    for (const token of tokens) changed = this.sessions.delete(tokenKey(token)) || changed;
    if (changed) this.save();
  }
}
