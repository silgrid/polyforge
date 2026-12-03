// The self-hosted distribution channel this app comes from (plan-distribution v2 §4): its downloads, its home page and
// the public key every manifest there is signed with. The Mac new-version prompt (app-update.ts) and 「新建 Docker 主机」
// (installer-source.ts) read signed envelopes from it:
//   {"key":"<name>-<first 16 hex of sha256(SPKI DER)>","payload":"<base64(payload bytes)>","signature":"<base64(Ed25519)>"}
// The signature covers the payload's raw bytes; the payload is read only after it verifies (workstation/channel/
// envelope.mjs is the reference: same rules, reimplemented here because the app bundles only client/).
import { createPublicKey, verify } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type Channel = {
  /** The channel's name in every payload (`channel`). */
  name: string;
  /** Where the channel's files are: <origin><root>/<series>/… */
  origin: string;
  root: string;
  /** The home page with install-mac.sh and the download links. */
  home: string;
  keyId: string;
  publicKeyPem: string;
};

/**
 * The dev channel; its key is https://dl.polyforge.silgrid.ai/keys/dev.pem (key id dev-1a312310322d2bf5, SPKI sha256
 * 1a312310…dc1e0). The stable channel gets its own identity with 0.3.0.
 */
export const CHANNEL: Channel = {
  name: 'dev',
  origin: 'https://dl.polyforge.silgrid.ai',
  root: '/channels/dev',
  home: 'https://polyforge.silgrid.ai',
  keyId: 'dev-1a312310322d2bf5',
  publicKeyPem: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAMeU+v9J1JDrrLaf8wxqYqyK61NycOcQ6MymhNv8KeHo=\n-----END PUBLIC KEY-----\n',
};

export const MAX_ENVELOPE_BYTES = 64 * 1024;
/** X.Y.Z with an optional pre-release (0.3.0-dev.26); no build metadata, no leading zeros. */
export const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const word = /^[a-z][a-z0-9-]{0,31}$/;
const published = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export type Payload = Record<string, unknown> & { schema: number; kind: string; channel: string; version: string; published: string };

function base64(value: unknown, what: string): Buffer {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) throw new Error(`Envelope ${what} is not base64.`);
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) throw new Error(`Envelope ${what} is not canonical base64.`);
  return bytes;
}

/**
 * The payload of a signed envelope of `channel`, after its signature verifies with the embedded key: a JSON object with
 * schema, kind, channel, version and published, of the `kind` (and `version`) expected. Throws otherwise.
 */
export function openEnvelope(bytes: Buffer, expect: { kind: string; version?: string }, channel: Channel = CHANNEL): Payload {
  if (bytes.length > MAX_ENVELOPE_BYTES) throw new Error('Envelope too large.');
  const envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) throw new Error('Envelope is not an object.');
  const fields = envelope as Record<string, unknown>;
  if (Object.keys(fields).sort().join(',') !== 'key,payload,signature') throw new Error('Envelope must have key, payload and signature.');
  if (fields.key !== channel.keyId) throw new Error('Envelope is signed with another key.');
  const payloadBytes = base64(fields.payload, 'payload');
  const signature = base64(fields.signature, 'signature');
  if (signature.length !== 64 || !verify(null, payloadBytes, createPublicKey(channel.publicKeyPem), signature)) {
    throw new Error('Envelope signature does not verify.');
  }
  const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payloadBytes)) as unknown;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Payload is not an object.');
  const value = payload as Record<string, unknown>;
  if (!Number.isSafeInteger(value.schema) || (value.schema as number) < 1 || typeof value.kind !== 'string' || !word.test(value.kind) ||
      typeof value.version !== 'string' || !VERSION.test(value.version) ||
      typeof value.published !== 'string' || !published.test(value.published)) throw new Error('Payload is not a channel payload.');
  if (value.channel !== channel.name || value.kind !== expect.kind || (expect.version !== undefined && value.version !== expect.version)) {
    throw new Error('Payload is not the one asked for.');
  }
  return value as Payload;
}

/** One GET: the status and at most MAX_ENVELOPE_BYTES + 1 bytes of the body (main/index.ts uses Electron's net). */
export type ChannelFetch = (url: string) => Promise<{ status: number; body: Buffer }>;

/**
 * A ChannelFetch over a WHATWG fetch (Electron's net.fetch: the system proxy applies): no cache, 15 s, and at most
 * MAX_ENVELOPE_BYTES + 1 bytes of the body read.
 */
export function webFetch(fetch: (url: string, init: RequestInit) => Promise<Response>): ChannelFetch {
  return async url => {
    const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000) });
    const parts: Buffer[] = [];
    let size = 0;
    const reader = response.body?.getReader();
    while (reader && size <= MAX_ENVELOPE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(Buffer.from(value));
      size += value.length;
    }
    await reader?.cancel().catch(() => {});
    return { status: response.status, body: Buffer.concat(parts).subarray(0, MAX_ENVELOPE_BYTES + 1) };
  };
}

/** The URL of `path` (e.g. 'mac/manifest.json') on `channel`. */
export const channelUrl = (path: string, channel: Channel = CHANNEL) => `${channel.origin}${channel.root}/${path}`;

/** The verified payload of the envelope at `path`; null when the channel has no such file (404). */
export async function fetchEnvelope(fetch: ChannelFetch, path: string, expect: { kind: string; version?: string },
  channel: Channel = CHANNEL): Promise<Payload | null> {
  const { status, body } = await fetch(channelUrl(path, channel));
  if (status === 404) return null;
  if (status !== 200) throw new Error(`The channel answered HTTP ${status}.`);
  return openEnvelope(body, expect, channel);
}

function identifiers(pre: string | undefined) {
  return pre === undefined ? undefined : pre.split('.');
}

/** <0, 0 or >0 as `a` is older than, the same as or newer than `b` (semver precedence; both must match VERSION). */
export function compareVersions(a: string, b: string): number {
  const x = VERSION.exec(a);
  const y = VERSION.exec(b);
  if (!x || !y) throw new TypeError('Not a version.');
  for (let i = 1; i <= 3; i++) {
    const diff = Number(x[i]) - Number(y[i]);
    if (diff) return diff;
  }
  const p = identifiers(x[4]);
  const q = identifiers(y[4]);
  if (!p || !q) return p ? -1 : q ? 1 : 0;
  for (let i = 0; i < Math.min(p.length, q.length); i++) {
    if (p[i] === q[i]) continue;
    const m = /^\d+$/.test(p[i]);
    const n = /^\d+$/.test(q[i]);
    if (m && n) return Number(p[i]) - Number(q[i]);
    if (m !== n) return m ? -1 : 1;
    return p[i] < q[i] ? -1 : 1;
  }
  return p.length - q.length;
}

/**
 * This app's release: the version in the bundled host image's base.json (Resources/kiri/base/base.json, written by
 * workstation/kiri/export-base.mjs and sealed with the app). Undefined for a package without one (no local host).
 */
export function appRelease(resources: string): string | undefined {
  try {
    const path = join(resources, 'kiri', 'base', 'base.json');
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 4096) return undefined;
    const version = (JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown } | null)?.version;
    return typeof version === 'string' && VERSION.test(version) ? version : undefined;
  } catch { return undefined; }
}
