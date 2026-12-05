// 设置 → 对外访问 → 手机: the host's paired phones through its device routes (workstation/service/devices.ts). The shapes are
// those routes' answers as the page reads them (the service builds them from its own records), kept in step by the tests
// on each side.
import { HostError, hostJson } from '../host-login.ts';
import { object } from '../../shared/wire.ts';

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
  /** `<origin>/app/pair#v1.<ticket>[.<pin>]`: the QR code's text (`pin`: the host's own CA's SHA-256, dev.31). */
  url: string;
  origin: string;
  expiresAt: number;
  expiresIn: number;
  /** Plain HTTP outside the tailnet: the ticket, the credential and the cookie cross the network readable. */
  cleartext: boolean;
  /** The host signs its HTTPS itself (Caddy's internal CA): its fingerprint (`AB:CD:…`), whose hash the code carries. */
  caFingerprint?: string;
  /** An https address outside the tailnet whose CA the host could not give: the phone app cannot trust it. */
  caMissing: boolean;
};

export const devicesPath = '/api/devices';

const time = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

/** GET /api/devices, field by field; a host before dev.26 answers 404. */
export async function readDevices(signal?: AbortSignal): Promise<DeviceList> {
  const body = await hostJson(devicesPath, { signal });
  if (!Array.isArray(body.devices)) throw new HostError('主机返回了无法识别的设备列表。');
  const devices = body.devices.flatMap((value): PairedDevice[] => {
    const row = object(value);
    if (!row || typeof row.id !== 'string' || typeof row.name !== 'string') return [];
    return [{ id: row.id, name: row.name, platform: typeof row.platform === 'string' ? row.platform : '', createdAt: time(row.createdAt),
      lastSeenAt: time(row.lastSeenAt), origin: typeof row.origin === 'string' ? row.origin : '', current: row.current === true }];
  });
  return { devices, max: typeof body.max === 'number' ? body.max : 32, canPair: body.canPair === true };
}

/** POST /api/devices/pairing: a new one-time ticket; this page's previous one stops working. */
export async function createPairing(): Promise<Pairing> {
  const body = await hostJson(`${devicesPath}/pairing`, { method: 'POST', body: {} });
  if (typeof body.url !== 'string' || typeof body.origin !== 'string' || !/#v1\.[A-Za-z0-9_-]{43}(\.[A-Za-z0-9_-]{43})?$/.test(body.url)) {
    throw new HostError('主机返回了无法识别的配对码。');
  }
  return { url: body.url, origin: body.origin, expiresAt: time(body.expiresAt), expiresIn: typeof body.expiresIn === 'number' ? body.expiresIn : 300,
    cleartext: body.cleartext === true, caMissing: body.caMissing === true,
    ...(typeof body.caFingerprint === 'string' && /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(body.caFingerprint) && { caFingerprint: body.caFingerprint }) };
}

/** DELETE /api/devices/pairing: drops this page's ticket (closing the panel); best effort. */
export const cancelPairing = () => hostJson(`${devicesPath}/pairing`, { method: 'DELETE' }).then(() => undefined, () => undefined);

/** DELETE /api/devices/<id>. */
export const removeDevice = (id: string) => hostJson(`${devicesPath}/${encodeURIComponent(id)}`, { method: 'DELETE' }).then(() => undefined);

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
