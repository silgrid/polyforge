import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { fingerprint, readKeyBound } from './auth.ts';
import type { Auth } from './auth.ts';
import type { HostCa } from './host-ca.ts';
import { HttpError, json, readJson } from './http.ts';
import type { Origins } from './origins.ts';
import { writeFileAtomic } from './state-file.ts';
import type { RouteHandler } from './workspace-index.ts';

// Paired phones (plan-android §3, the Android app's S1; the iPhone app, plan-ios, pairs the same way with platform
// 'ios'; a phone browser, the PWA lane of dev.27, with platform 'web'). A host-key session asks for a one-time ticket
// (256 bits, 5 minutes, in memory only, bound to one origin); the phone scans `<origin>/app/pair#v1.<ticket>` and
// claims it for a device credential of its own (256 bits; the host keeps sha256 only, in <state>/devices.json), then trades the
// credential for a 12 h session cookie whenever it opens the host. Each device is removed alone: its sessions, streams
// and terminals end at once. The file is bound to the host key: a new key revokes every device (A3), as it does every
// login (auth.ts). Tickets and credentials never reach a log, an error message or the page.
//
// A browser ('web': Safari or Chrome on a phone, often a Home Screen web app) is claimed by the /app/pair page itself.
// It keeps no credential: its session cookie (HttpOnly, Secure on https) is its only secret, lasts 30 days and slides
// with use (refresh, from the page's GET /api/web-auth). Once it ends the browser pairs again or uses the host key. A
// browser claim needs https, loopback or a tailnet address: a 30-day bearer cookie is not sent across a LAN in
// cleartext (the apps may still claim there, with the settings page's 明文 warning).
//
// A host signing its HTTPS itself (Caddy's internal CA, dev.31 HTTPS-PHONE; host-ca.ts): when the QR code names an
// https address outside the tailnet, it carries the CA's SHA-256 as `#v1.<ticket>.<pin>`, and GET /api/devices/ca hands
// the CA to the phone app before the ticket leaves the phone; the app keeps it only when the hash matches and trusts it
// for that host alone. A step agent can reach that route too: it answers a public certificate and nothing secret.
//
// Routes (the contract lane AND codes against; D26-dist/AH/handoff.md has it in full):
//   POST   /api/devices/claim     no session  {ticket, name, platform:'android'|'ios'} → {deviceId, credential, name, expiresAt} + cookie
//                                             {ticket, name, platform:'web'} → {deviceId, name, expiresAt} + 30-day cookie
//   POST   /api/devices/login     no session  {deviceId, credential} → {ok, device:{id,name}, expiresAt} + cookie
//   GET    /api/devices           session     → {devices:[…], max, canPair}
//   GET    /api/devices/ca        no session  → {ca, fingerprint} (the host's own CA, PEM); 404 no-host-ca, 502 host-ca-unavailable
//   POST   /api/devices/pairing   host key    {} → {url, origin, expiresAt, expiresIn, cleartext, caFingerprint?, caMissing?}
//   DELETE /api/devices/pairing   session     → {ok}  (this session's ticket, if any)
//   DELETE /api/devices/<id>      session     → {ok}  (a phone may remove itself)

export const maxDevices = 32;
const ticketMs = 5 * 60_000;
const maxTickets = 4;
const fileName = 'devices.json';
const idPattern = /^[a-f0-9]{16}$/;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const devicePath = /^\/api\/devices\/([^/]+)$/;
const sha256 = (text: string) => createHash('sha256').update(text).digest();

/**
 * What the phone app says it is, or 'web' for a phone browser the pairing page signed in; the settings page labels the
 * row by it. All share every rule and limit here; only 'web' gets no credential and a sliding 30-day session.
 */
const platforms = ['android', 'ios', 'web'] as const;
type Platform = typeof platforms[number];
const isPlatform = (value: unknown): value is Platform => platforms.includes(value as Platform);
/** A browser device's session: 30 days, renewed to 30 days when the page opens a day or more later (Auth.extend). */
export const webLifetime = 30 * 24 * 60 * 60 * 1000;

type Device = { id: string; name: string; platform: Platform; createdAt: number; lastSeenAt: number; origin: string; credential: string };
type Ticket = { expiresAt: number; origin: string; creator: string };

/** A device name the owner reads in the list: one line of 1–64 characters. */
function deviceName(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const name = value.trim();
  return name && Array.from(name).length <= 64 && !/[\x00-\x1f\x7f]/.test(name) ? name : undefined;
}

/** An address a phone reaches through WireGuard (a tailnet name or Tailscale's CGNAT range): no cleartext warning. */
function tailnetHost(hostname: string): boolean {
  if (hostname.endsWith('.ts.net')) return true;
  const octets = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(hostname);
  return Boolean(octets && Number(octets[1]) === 100 && Number(octets[2]) >= 64 && Number(octets[2]) <= 127);
}

/** Where a browser may be handed a 30-day cookie: https, or http that never crosses a network readable (loopback, tailnet). */
function browserSafe(origin: URL): boolean {
  if (origin.protocol === 'https:') return true;
  const host = origin.hostname;
  return tailnetHost(host) || host === 'localhost' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function load(path: string, password: string): { salt: Buffer; devices: Map<string, Device> } | undefined {
  const stored = readKeyBound(path, password, 1, 'devices');
  if (!stored) return;
  const devices = new Map<string, Device>();
  for (const row of stored.rows) {
    const { id, name, platform, createdAt, lastSeenAt, origin, credential } = (row ?? {}) as Record<string, unknown>;
    if (typeof id === 'string' && idPattern.test(id) && deviceName(name) === name && isPlatform(platform) &&
        Number.isSafeInteger(createdAt) && Number.isSafeInteger(lastSeenAt) && typeof origin === 'string' &&
        typeof credential === 'string' && /^[a-f0-9]{64}$/.test(credential) && devices.size < maxDevices) {
      devices.set(id, { id, name: name as string, platform, createdAt: createdAt as number, lastSeenAt: lastSeenAt as number, origin, credential });
    }
  }
  return { salt: stored.salt, devices };
}

export function createDevices({ state, password, auth, origins, revoked, hostCa }: {
  state: string; password: string; auth: Auth; origins: Origins;
  /** Ends what a removed device still holds open: its event streams, terminals and Claude logins. */
  revoked: () => void;
  /** Reads the host's own HTTPS CA (host-ca.ts hostCaReader); absent when it has none (no PF_STATION_HTTPS_CA_URL). */
  hostCa?: () => Promise<HostCa>;
}) {
  const path = join(state, fileName);
  const stored = load(path, password);
  const salt = stored?.salt ?? randomBytes(16);
  const keyFingerprint = fingerprint(password, salt).toString('base64');
  const devices = stored?.devices ?? new Map<string, Device>();
  /** Live tickets by sha256(ticket): one per host-key session (by sha256 of its cookie), oldest first. */
  const tickets = new Map<string, Ticket>();

  function save(): void {
    const text = `${JSON.stringify({ version: 1, salt: salt.toString('base64'), password: keyFingerprint, devices: [...devices.values()] })}\n`;
    writeFileAtomic(path, text);
  }

  // A file bound to another key (or unreadable) is replaced at once, so its devices stay revoked; a session whose
  // device the file no longer names ends.
  if (!stored) {
    try { save(); } catch { /* the next change writes it */ }
  }
  auth.retainDevices(id => devices.has(id));

  function sweep(now: number): void {
    for (const [key, ticket] of tickets) if (ticket.expiresAt <= now) tickets.delete(key);
  }

  function refuse(status: number, message: string, code: string, write = true): HttpError {
    return new HttpError(status, message, { code, ...(write && { ok: false, outcome: 'refused' }) });
  }

  function checkLimit(res: ServerResponse, origin: URL): void {
    const retry = auth.retryAfter(origin);
    if (!retry) return;
    res.setHeader('retry-after', retry);
    throw refuse(429, `尝试次数过多，请在 ${retry} 秒后重试。`, 'rate-limited');
  }

  async function body(req: IncomingMessage, keys: string[]): Promise<Record<string, unknown>> {
    const input = await readJson(req, 1024).catch((error: unknown) => {
      throw error instanceof HttpError ? refuse(error.status, error.message, 'invalid-request') : error;
    });
    if (Object.keys(input).some(key => !keys.includes(key))) throw refuse(400, '请求字段无效。', 'invalid-request');
    return input;
  }

  async function claim(req: IncomingMessage, res: ServerResponse, origin: URL): Promise<void> {
    checkLimit(res, origin);
    const input = await body(req, ['ticket', 'name', 'platform']);
    checkLimit(res, origin);
    const name = deviceName(input.name);
    const { platform } = input;
    if (typeof input.ticket !== 'string' || !secretPattern.test(input.ticket) || !name || !isPlatform(platform)) {
      throw refuse(400, '配对请求无效：需要票据、1–64 个字符的设备名和 platform "android"、"ios" 或 "web"。', 'invalid-request');
    }
    // Before the ticket is looked at: not a guess, the ticket stays usable (by the app, or on the https address).
    if (platform === 'web' && !browserSafe(origin)) {
      throw refuse(403, '浏览器只能经 https 地址配对：此地址是明文 http，30 天的登录 Cookie 会在网络上被看到。请在主机上打开「对外访问」，用新的二维码（ts.net 地址）配对，或用主机密钥登录。', 'pairing-needs-https');
    }
    const now = Date.now();
    sweep(now);
    const key = sha256(input.ticket).toString('hex');
    const ticket = tickets.get(key);
    if (!ticket) {
      auth.attempt(origin, false);
      throw refuse(401, '二维码已失效（过期、已用过或已重新生成），请在主机的「设置 › 主机 › 对外访问 › 手机」重新生成。', 'pairing-invalid');
    }
    // A ticket shown for the ts.net address is not taken over plain HTTP, nor the other way round; it stays usable.
    if (ticket.origin !== origin.origin) {
      auth.attempt(origin, false);
      throw refuse(403, '二维码属于此主机的另一个地址，请用二维码里的地址连接。', 'pairing-origin-mismatch');
    }
    if (devices.size >= maxDevices) throw refuse(409, `此主机已添加 ${maxDevices} 台设备，请先移除不用的设备。`, 'devices-full');
    tickets.delete(key);
    auth.attempt(origin, true);
    let id: string;
    do id = randomBytes(8).toString('hex'); while (devices.has(id));
    const credential = randomBytes(32).toString('base64url');
    devices.set(id, { id, name, platform, createdAt: now, lastSeenAt: now, origin: origin.origin, credential: sha256(credential).toString('hex') });
    try { save(); } catch {
      devices.delete(id);
      throw refuse(500, '无法保存设备，请重试。', 'devices-unsaved');
    }
    if (platform === 'web') {
      // The browser keeps nothing but the HttpOnly cookie; the stored credential is never handed out.
      const expiresAt = auth.issue(req, res, origin, id, webLifetime);
      json(res, 200, { deviceId: id, name, expiresAt });
      return;
    }
    const expiresAt = auth.issue(req, res, origin, id);
    json(res, 200, { deviceId: id, credential, name, expiresAt });
  }

  async function login(req: IncomingMessage, res: ServerResponse, origin: URL): Promise<void> {
    checkLimit(res, origin);
    const input = await body(req, ['deviceId', 'credential']);
    checkLimit(res, origin);
    const { deviceId, credential } = input;
    if (typeof deviceId !== 'string' || !idPattern.test(deviceId) || typeof credential !== 'string' || !secretPattern.test(credential)) {
      throw refuse(400, '设备登录请求无效。', 'invalid-request');
    }
    const device = devices.get(deviceId);
    const ok = Boolean(device && timingSafeEqual(Buffer.from(device.credential, 'hex'), sha256(credential)));
    auth.attempt(origin, ok);
    if (!device || !ok) throw refuse(401, '此设备已被主机移除或凭据无效，请重新扫码添加。', 'device-invalid');
    device.lastSeenAt = Date.now();
    try { save(); } catch { /* the time seen is a hint; the login stands */ }
    const expiresAt = auth.issue(req, res, origin, deviceId);
    json(res, 200, { ok: true, device: { id: device.id, name: device.name }, expiresAt });
  }

  /**
   * GET /api/devices/ca: the host's own CA, for the phone app to check against the QR code's pin before it pairs. No
   * session (the app has none yet); a step agent can reach it as well — a public certificate, nothing secret.
   */
  async function ca(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    if (!hostCa) throw refuse(404, '这台主机没有它自己签发的 HTTPS 证书。', 'no-host-ca', false);
    const own = await hostCa().catch(() => undefined);
    if (!own) throw refuse(502, '主机的 HTTPS 前端没有交出证书，请确认 Caddy 在运行后重试。', 'host-ca-unavailable', false);
    json(res, 200, { ca: own.pem, fingerprint: own.fingerprint });
  }

  /** POST /api/devices/claim and /login, GET /api/devices/ca, before any session exists (station.ts runs them after Host, D2 and sameOrigin). */
  async function handleOpen(req: IncomingMessage, res: ServerResponse, path: string, origin: URL): Promise<boolean> {
    if (path === '/api/devices/ca') {
      res.setHeader('cache-control', 'no-store');
      await ca(req, res);
      return true;
    }
    if (path !== '/api/devices/claim' && path !== '/api/devices/login') return false;
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    res.setHeader('cache-control', 'no-store');
    if (path === '/api/devices/claim') await claim(req, res, origin);
    else await login(req, res, origin);
    return true;
  }

  const handle: RouteHandler = async (req, res, url, ctx) => {
    const { pathname } = url;
    if (pathname !== '/api/devices' && !pathname.startsWith('/api/devices/')) return false;
    if (url.search) throw new HttpError(400, 'Device routes do not accept query parameters.');
    const current = auth.device(ctx.token);
    if (pathname === '/api/devices') {
      if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
      ctx.verify();
      json(res, 200, { max: maxDevices, canPair: current === undefined, devices: [...devices.values()].map(device => ({
        id: device.id, name: device.name, platform: device.platform, createdAt: device.createdAt, lastSeenAt: device.lastSeenAt,
        origin: device.origin, current: device.id === current })) });
      return true;
    }
    const creator = sha256(ctx.token).toString('hex');
    if (pathname === '/api/devices/pairing') {
      if (req.method === 'DELETE') {
        for (const [key, ticket] of tickets) if (ticket.creator === creator) tickets.delete(key);
        json(res, 200, { ok: true });
        return true;
      }
      if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
      await body(req, []);
      ctx.verify();
      // A4: a device never pairs another device; only the host key's own login does.
      if (auth.device(ctx.token) !== undefined) throw refuse(403, '只有用主机密钥登录的页面能添加手机。', 'pairing-needs-host-key');
      // The ts.net address while 对外访问 is connected (D2 guards it), else the address this page was opened on. An https
      // one outside the tailnet is the host's own CA's (Caddy): its pin goes into the code; read before the tickets
      // change, so no await falls between their reads and writes.
      const target = origins.remote?.origin ?? ctx.origin;
      const ownCa = target.protocol === 'https:' && !tailnetHost(target.hostname);
      const own = ownCa && hostCa ? await hostCa().catch(() => undefined) : undefined;
      const now = Date.now();
      sweep(now);
      // 重新生成 replaces this session's ticket; beyond 4 live ones the oldest goes.
      for (const [key, ticket] of tickets) if (ticket.creator === creator) tickets.delete(key);
      while (tickets.size >= maxTickets) tickets.delete(tickets.keys().next().value!);
      const secret = randomBytes(32).toString('base64url');
      const expiresAt = now + ticketMs;
      tickets.set(sha256(secret).toString('hex'), { expiresAt, origin: target.origin, creator });
      json(res, 200, { url: `${target.origin}/app/pair#v1.${secret}${own ? `.${own.pin}` : ''}`, origin: target.origin, expiresAt,
        expiresIn: ticketMs / 1000, cleartext: target.protocol === 'http:' && !tailnetHost(target.hostname),
        ...(own ? { caFingerprint: own.fingerprint } : ownCa && { caMissing: true }) });
      return true;
    }
    const match = devicePath.exec(pathname);
    if (!match || !idPattern.test(match[1])) return false;
    if (req.method !== 'DELETE') throw new HttpError(405, 'Method not allowed.');
    ctx.verify();
    const id = match[1];
    const device = devices.get(id);
    if (!device) throw refuse(404, '设备不存在或已被移除。', 'device-unknown');
    devices.delete(id);
    try { save(); } catch {
      devices.set(id, device);
      throw refuse(500, '无法保存设备列表，设备未移除。', 'devices-unsaved');
    }
    auth.retainDevices(known => devices.has(known));
    revoked();
    if (current === id) auth.clearCookie(req, res, ctx.origin, ctx.token);
    json(res, 200, { ok: true });
    return true;
  };

  /** GET /api/web-auth names the device of a device session. */
  function sessionDevice(token: string | undefined): { id: string; name: string } | undefined {
    const id = token === undefined ? undefined : auth.device(token);
    const device = id === undefined ? undefined : devices.get(id);
    return device && { id: device.id, name: device.name };
  }

  /**
   * GET /api/web-auth of a browser device's session renews it (webLifetime, sliding; Auth.extend rewrites at most
   * daily), and that renewal is the device's 最近登录 (a browser never makes a device login).
   */
  function refresh(req: IncomingMessage, token: string | undefined, res: ServerResponse, origin: URL): void {
    const id = token === undefined ? undefined : auth.device(token);
    const device = id === undefined ? undefined : devices.get(id);
    if (device?.platform !== 'web' || !auth.extend(req, token!, res, origin, webLifetime)) return;
    device.lastSeenAt = Date.now();
    try { save(); } catch { /* the time seen is a hint */ }
  }

  return { handleOpen, handle, sessionDevice, refresh };
}
