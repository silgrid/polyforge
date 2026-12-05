// 设置 → 对外访问 → 手机: the host's paired phones through its device routes (workstation/service/devices.ts). The shapes are
// those routes' answers as the page reads them (the service builds them from its own records), kept in step by the tests
// on each side.
import { fetchWithLogin } from '../host-login.ts';

export type PairedDevice = {
  id: string;
  name: string;
  platform: string;
  createdAt: number;
  lastSeenAt: number;
  /** The address it was paired on. */
  origin: string;
  /** This page's own session is this device's. */
  current: boolean;
};
export type DeviceList = { devices: PairedDevice[]; max: number; canPair: boolean };
export type Pairing = {
  /** `<origin>/app/pair#v1.<ticket>`: the QR code's text. */
  url: string;
  origin: string;
  expiresAt: number;
  expiresIn: number;
  /** Plain HTTP outside the tailnet: the ticket, the credential and the cookie cross the network readable. */
  cleartext: boolean;
};

export const devicesPath = '/api/devices';

/** A refusal in the host's words, with its fixed code (devices.ts). */
export class DevicesError extends Error {
  readonly code?: string;
  readonly status?: number;
  constructor(message: string, code?: string, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
const time = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

async function request(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetchWithLogin(path, { credentials: 'same-origin', redirect: 'error', cache: 'no-store', ...init });
  } catch (failure) {
    if (failure instanceof DOMException && failure.name === 'AbortError') throw failure;
    throw new DevicesError('无法连接主机，请重试。');
  }
  const body = object(await response.json().catch(() => undefined));
  if (!response.ok || !body) {
    const said = typeof body?.error === 'string' && body.error ? body.error : undefined;
    throw new DevicesError(said ?? `主机请求失败（HTTP ${response.status}）。`, typeof body?.code === 'string' ? body.code : undefined, response.status);
  }
  return body;
}

/** GET /api/devices, field by field; a host before dev.26 answers 404. */
export async function readDevices(signal?: AbortSignal): Promise<DeviceList> {
  const body = await request(devicesPath, { signal });
  if (!Array.isArray(body.devices)) throw new DevicesError('主机返回了无法识别的设备列表。');
  const devices = body.devices.flatMap((value): PairedDevice[] => {
    const row = object(value);
    if (!row || typeof row.id !== 'string' || typeof row.name !== 'string') return [];
    return [{ id: row.id, name: row.name, platform: typeof row.platform === 'string' ? row.platform : '', createdAt: time(row.createdAt),
      lastSeenAt: time(row.lastSeenAt), origin: typeof row.origin === 'string' ? row.origin : '', current: row.current === true }];
  });
  return { devices, max: typeof body.max === 'number' ? body.max : 32, canPair: body.canPair === true };
}

const writeInit = (method: string): RequestInit => ({ method, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });

/** POST /api/devices/pairing: a new one-time ticket; this page's previous one stops working. */
export async function createPairing(): Promise<Pairing> {
  const body = await request(`${devicesPath}/pairing`, writeInit('POST'));
  if (typeof body.url !== 'string' || typeof body.origin !== 'string' || !/#v1\.[A-Za-z0-9_-]{43}$/.test(body.url)) {
    throw new DevicesError('主机返回了无法识别的配对码。');
  }
  return { url: body.url, origin: body.origin, expiresAt: time(body.expiresAt), expiresIn: typeof body.expiresIn === 'number' ? body.expiresIn : 300,
    cleartext: body.cleartext === true };
}

/** DELETE /api/devices/pairing: drops this page's ticket (closing the panel); best effort. */
export const cancelPairing = () => request(`${devicesPath}/pairing`, { method: 'DELETE' }).then(() => undefined, () => undefined);

/** DELETE /api/devices/<id>. */
export const removeDevice = (id: string) => request(`${devicesPath}/${encodeURIComponent(id)}`, { method: 'DELETE' }).then(() => undefined);

/** An address a phone cannot open: this computer's own (loopback). */
export function loopbackOrigin(origin: string): boolean {
  try {
    const { hostname } = new URL(origin);
    return hostname === 'localhost' || hostname.endsWith('.localhost') || /^127\./.test(hostname) || hostname === '[::1]';
  } catch {
    return false;
  }
}

/** Plain HTTP outside the tailnet (a ts.net name, Tailscale's 100.64.0.0/10): readable on the way, as devices.ts decides. */
export function cleartextOrigin(origin: string): boolean {
  try {
    const { protocol, hostname } = new URL(origin);
    if (protocol !== 'http:' || hostname.endsWith('.ts.net')) return false;
    const octets = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(hostname);
    return !(octets && Number(octets[1]) === 100 && Number(octets[2]) >= 64 && Number(octets[2]) <= 127);
  } catch {
    return false;
  }
}
