// The self-hosted distribution channels: release and rc, plus the internal dev channel, one directory each on one
// origin, all signed with one public key. The host's own update and the Mac app (its new-version prompt, native host
// bundles and shared AIHubs) read signed envelopes from them:
//   {"key":"<name>-<first 16 hex of sha256(SPKI DER)>","payload":"<base64(payload bytes)>","signature":"<base64(Ed25519)>"}
// The signature covers the payload's raw bytes; the payload is read only after it verifies (@polyforge/contract
// envelope.ts reads it, with Node's Ed25519 here).
import { createPublicKey, verify } from 'node:crypto';
import { maxEnvelopeBytes, newerRelease, openEnvelope as openSignedEnvelope } from '@polyforge/contract';
import type { ChannelName, ChannelPayload } from '@polyforge/contract';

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
 * Channel `name` on dl.polyforge.silgrid.ai. Every channel is signed with https://dl.polyforge.silgrid.ai/keys/dev.pem
 * (key id dev-1a312310322d2bf5, SPKI sha256 1a312310…dc1e0); the tools/release kit writes the same key id.
 */
export function channelOf(name: ChannelName): Channel {
  return {
    name,
    origin: 'https://dl.polyforge.silgrid.ai',
    root: `/channels/${name}`,
    home: 'https://polyforge.silgrid.ai',
    keyId: 'dev-1a312310322d2bf5',
    publicKeyPem: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAMeU+v9J1JDrrLaf8wxqYqyK61NycOcQ6MymhNv8KeHo=\n-----END PUBLIC KEY-----\n',
  };
}

/**
 * The payload of a signed envelope of `channel`, after its signature verifies with the embedded key: a channel payload
 * of the `kind` (and `version`) expected. Throws an EnvelopeError otherwise.
 */
export function openEnvelope(bytes: Uint8Array, expect: { kind: string; version?: string }, channel: Channel): ChannelPayload {
  return openSignedEnvelope(bytes, { keyId: channel.keyId, channel: channel.name, ...expect },
    (payload, signature) => verify(null, payload, createPublicKey(channel.publicKeyPem), signature));
}

/** One GET: the status and at most maxEnvelopeBytes + 1 bytes of the body (main/index.ts uses Electron's net). */
export type ChannelFetch = (url: string) => Promise<{ status: number; body: Buffer }>;

/**
 * A ChannelFetch over a WHATWG fetch (Electron's net.fetch: the system proxy applies): no cache, 15 s, and at most
 * maxEnvelopeBytes + 1 bytes of the body read.
 */
export function webFetch(fetch: (url: string, init: RequestInit & { cache?: 'no-store' }) => Promise<Response>): ChannelFetch {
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
export const channelUrl = (path: string, channel: Channel) => `${channel.origin}${channel.root}/${path}`;

/** The verified payload of the envelope at `path`; null when the channel has no such file (404). */
export async function fetchEnvelope(fetch: ChannelFetch, path: string, expect: { kind: string; version?: string },
  channel: Channel): Promise<ChannelPayload | null> {
  const { status, body } = await fetch(channelUrl(path, channel));
  if (status === 404) return null;
  if (status !== 200) throw new Error(`The channel answered HTTP ${status}.`);
  return openEnvelope(body, expect, channel);
}

/**
 * The newest payload `accept` takes among the envelopes at `path` on `channels`, with its channel; the earlier channel
 * wins a tie. A channel without the file (404) or with a payload `accept` refuses is passed over; any other failure,
 * `accept` throwing included, throws. Undefined when none is left.
 */
export async function newestOnChannels(fetch: ChannelFetch, channels: readonly Channel[], path: string, kind: string,
  accept: (payload: ChannelPayload) => boolean): Promise<{ payload: ChannelPayload; channel: Channel } | undefined> {
  let newest: { payload: ChannelPayload; channel: Channel } | undefined;
  for (const channel of channels) {
    const payload = await fetchEnvelope(fetch, path, { kind }, channel);
    if (!payload || !accept(payload)) continue;
    if (!newest || newerRelease(payload.version, newest.payload.version)) newest = { payload, channel };
  }
  return newest;
}
