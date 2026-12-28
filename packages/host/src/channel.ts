// The distribution channels: one directory each on one origin, all signed with one key. Their envelopes are
// {"key":"<name>-<first 16 hex of sha256(SPKI DER)>","payload":"<base64(payload bytes)>","signature":"<base64(Ed25519)>"}
// The signature covers the payload's raw bytes; the payload is read only after it verifies.
import { createPublicKey, verify } from 'node:crypto';
import { maxEnvelopeBytes, newerRelease, openEnvelope as openSignedEnvelope } from '@polyforge/contract';
import type { ChannelName, ChannelPayload } from '@polyforge/contract';

export type Channel = {
  /** The name in every payload (`channel`). */
  name: string;
  /** The files are at <origin><root>/<series>/… */
  origin: string;
  root: string;
  /** The home page with install-mac.sh and the download links. */
  home: string;
  keyId: string;
  publicKeyPem: string;
};

/**
 * The key is https://dl.polyforge.silgrid.ai/keys/dev.pem (SPKI sha256 1a312310…dc1e0). keyId must equal the one the
 * tools/release kit writes.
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
 * Throws an EnvelopeError when the signature does not verify, or the payload is of another channel, `kind` or
 * `version`.
 */
export function openEnvelope(bytes: Uint8Array, expect: { kind: string; version?: string }, channel: Channel): ChannelPayload {
  return openSignedEnvelope(bytes, { keyId: channel.keyId, channel: channel.name, ...expect },
    (payload, signature) => verify(null, payload, createPublicKey(channel.publicKeyPem), signature));
}

/** At most maxEnvelopeBytes + 1 bytes of the body. */
export type ChannelFetch = (url: string) => Promise<{ status: number; body: Buffer }>;

/** For a WHATWG fetch, such as Electron's net.fetch, which applies the system proxy. */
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

/** `path`: such as 'mac/manifest.json'. */
export const channelUrl = (path: string, channel: Channel) => `${channel.origin}${channel.root}/${path}`;

/** Null when the channel has no such file (404). */
export async function fetchEnvelope(fetch: ChannelFetch, path: string, expect: { kind: string; version?: string },
  channel: Channel): Promise<ChannelPayload | null> {
  const { status, body } = await fetch(channelUrl(path, channel));
  if (status === 404) return null;
  if (status !== 200) throw new Error(`The channel answered HTTP ${status}.`);
  return openEnvelope(body, expect, channel);
}

/**
 * The newest payload `accept` takes; the earlier channel wins a tie. A channel without the file (404) or with a payload
 * `accept` refuses is passed over; any other failure throws. Undefined when none is left.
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
