// The self-hosted distribution channel this app comes from (plan-distribution v2 §4): its downloads, its home page and
// the public key every manifest there is signed with. The Mac new-version prompt (app-update.ts), 「新建 Docker 主机」
// (installer-source.ts) and this Mac's host image (host-base.ts) read signed envelopes from it:
//   {"key":"<name>-<first 16 hex of sha256(SPKI DER)>","payload":"<base64(payload bytes)>","signature":"<base64(Ed25519)>"}
// The signature covers the payload's raw bytes; the payload is read only after it verifies (@polyforge/shared
// envelope.ts reads it, with Node's Ed25519 here).
import { createPublicKey, verify } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { maxEnvelopeBytes, openEnvelope as openSignedEnvelope, releaseVersion } from '@polyforge/shared';
import type { ChannelPayload } from '@polyforge/shared';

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

/**
 * The payload of a signed envelope of `channel`, after its signature verifies with the embedded key: a channel payload
 * of the `kind` (and `version`) expected. Throws an EnvelopeError otherwise.
 */
export function openEnvelope(bytes: Uint8Array, expect: { kind: string; version?: string }, channel: Channel = CHANNEL): ChannelPayload {
  return openSignedEnvelope(bytes, { keyId: channel.keyId, channel: channel.name, ...expect },
    (payload, signature) => verify(null, payload, createPublicKey(channel.publicKeyPem), signature));
}

/** One GET: the status and at most maxEnvelopeBytes + 1 bytes of the body (main/index.ts uses Electron's net). */
export type ChannelFetch = (url: string) => Promise<{ status: number; body: Buffer }>;

/**
 * A ChannelFetch over a WHATWG fetch (Electron's net.fetch: the system proxy applies): no cache, 15 s, and at most
 * maxEnvelopeBytes + 1 bytes of the body read.
 */
export function webFetch(fetch: (url: string, init: RequestInit) => Promise<Response>): ChannelFetch {
  return async url => {
    const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000) });
    const parts: Buffer[] = [];
    let size = 0;
    const reader = response.body?.getReader();
    while (reader && size <= maxEnvelopeBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(Buffer.from(value));
      size += value.length;
    }
    await reader?.cancel().catch(() => {});
    return { status: response.status, body: Buffer.concat(parts).subarray(0, maxEnvelopeBytes + 1) };
  };
}

/** The URL of `path` (e.g. 'mac/manifest.json') on `channel`. */
export const channelUrl = (path: string, channel: Channel = CHANNEL) => `${channel.origin}${channel.root}/${path}`;

/** The verified payload of the envelope at `path`; null when the channel has no such file (404). */
export async function fetchEnvelope(fetch: ChannelFetch, path: string, expect: { kind: string; version?: string },
  channel: Channel = CHANNEL): Promise<ChannelPayload | null> {
  const { status, body } = await fetch(channelUrl(path, channel));
  if (status === 404) return null;
  if (status !== 200) throw new Error(`The channel answered HTTP ${status}.`);
  return openEnvelope(body, expect, channel);
}

/**
 * This app's release: the version in Resources/kiri/release.json (scripts/package-mac.mjs writes it from the release's
 * PF_APP_RELEASE and seals it with the app; the app carries no host image since MACSPLIT, dev.31). Undefined for a
 * package without one (no local host).
 */
export function appRelease(resources: string): string | undefined {
  try {
    const path = join(resources, 'kiri', 'release.json');
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 4096) return undefined;
    const version = (JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown } | null)?.version;
    return typeof version === 'string' && releaseVersion.test(version) ? version : undefined;
  } catch { return undefined; }
}
