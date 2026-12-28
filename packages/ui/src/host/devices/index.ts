import { hostJson } from '../../kit/host-login.ts';

export type PairedDevice = {
  id: string;
  name: string;
  platform: string;
  createdAt: number;
  lastSeenAt: number;
  origin: string;
  current: boolean;
};
export type DeviceList = { devices: PairedDevice[]; max: number; canPair: boolean };
export type Pairing = {
  url: string;
  origin: string;
  expiresAt: number;
  expiresIn: number;
  cleartext: boolean;
};

export const devicesPath = '/api/devices';

export const readDevices = async (signal?: AbortSignal) => await hostJson(devicesPath, { signal }) as DeviceList;

export const createPairing = async () => await hostJson(`${devicesPath}/pairing`, { method: 'POST', body: {} }) as Pairing;

export const cancelPairing = () => hostJson(`${devicesPath}/pairing`, { method: 'DELETE' }).then(() => undefined, () => undefined);

export const removeDevice = (id: string) => hostJson(`${devicesPath}/${encodeURIComponent(id)}`, { method: 'DELETE' }).then(() => undefined);

export function loopbackOrigin(origin: string): boolean {
  try {
    const { hostname } = new URL(origin);
    return hostname === 'localhost' || hostname.endsWith('.localhost') || /^127\./.test(hostname) || hostname === '[::1]';
  } catch {
    return false;
  }
}

/** Must agree with devices.ts. */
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
