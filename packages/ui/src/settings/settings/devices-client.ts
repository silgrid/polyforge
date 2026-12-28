// The host's paired phones through its device routes (packages/identity/src/devices.ts).
import { hostJson } from '../../kit/host-login.ts';

export type PairedDevice = {
  id: string;
  name: string;
  platform: string;
  createdAt: number;
  lastSeenAt: number;
  origin: string;
  /** This page's own session is this device's. */
  current: boolean;
};
export type DeviceList = { devices: PairedDevice[]; max: number; canPair: boolean };
export type Pairing = {
  /** `<origin>/app/pair#v1.<ticket>[.<pin>]`: the QR code's text; the optional pin is the host certificate's SHA-256. */
  url: string;
  origin: string;
  expiresAt: number;
  expiresIn: number;
  /** Plain HTTP outside the tailnet: the ticket, the credential and the cookie cross the network readable. */
  cleartext: boolean;
};

export const devicesPath = '/api/devices';

export const readDevices = async (signal?: AbortSignal) => await hostJson(devicesPath, { signal }) as DeviceList;

/** This page's previous ticket stops working. */
export const createPairing = async () => await hostJson(`${devicesPath}/pairing`, { method: 'POST', body: {} }) as Pairing;

/** Drops this page's ticket (closing the panel); best effort. */
export const cancelPairing = () => hostJson(`${devicesPath}/pairing`, { method: 'DELETE' }).then(() => undefined, () => undefined);

export const removeDevice = (id: string) => hostJson(`${devicesPath}/${encodeURIComponent(id)}`, { method: 'DELETE' }).then(() => undefined);

/** An address a phone cannot open: this computer's own. */
export function loopbackOrigin(origin: string): boolean {
  try {
    const { hostname } = new URL(origin);
    return hostname === 'localhost' || hostname.endsWith('.localhost') || /^127\./.test(hostname) || hostname === '[::1]';
  } catch {
    return false;
  }
}

/** Must agree with devices.ts: a ts.net name and Tailscale's 100.64.0.0/10 are encrypted on the way, any other plain HTTP is readable. */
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
