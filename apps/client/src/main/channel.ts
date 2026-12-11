// The self-hosted distribution channels this app reads (plan-distribution v2 §4): release, rc and dev, one directory
// each on one origin, all signed with one public key. The user picks one (UPDATE_CHANNELS, saved in userData); the Mac
// new-version prompt (app-update.ts), 「新建 Docker 主机」 (installer-source.ts), host images (host-base.ts,
// remote-install.ts) and shared AIHubs (aihub-source.ts) read signed envelopes from it:
//   {"key":"<name>-<first 16 hex of sha256(SPKI DER)>","payload":"<base64(payload bytes)>","signature":"<base64(Ed25519)>"}
// The signature covers the payload's raw bytes; the payload is read only after it verifies (@polyforge/shared
// envelope.ts reads it, with Node's Ed25519 here).
import { createPublicKey, verify } from 'node:crypto';
import * as fsPromises from 'node:fs/promises';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { maxEnvelopeBytes, openEnvelope as openSignedEnvelope, releaseVersion } from '@polyforge/shared';
import type { ChannelPayload } from '@polyforge/shared';
import { DEFAULT_UPDATE_CHANNEL, isUpdateChannel } from '../shared/client-app-bridge.ts';
import type { UpdateChannel } from '../shared/client-app-bridge.ts';
import { writePrivateAtomic } from './private-file.ts';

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
export function channelOf(name: UpdateChannel): Channel {
  return {
    name,
    origin: 'https://dl.polyforge.silgrid.ai',
    root: `/channels/${name}`,
    home: 'https://polyforge.silgrid.ai',
    keyId: 'dev-1a312310322d2bf5',
    publicKeyPem: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAMeU+v9J1JDrrLaf8wxqYqyK61NycOcQ6MymhNv8KeHo=\n-----END PUBLIC KEY-----\n',
  };
}

/** `{"schema":1,"channel":"<name>"}` in userData, mode 0600; absent or unreadable means no choice (defaultChannel). */
export const CHANNEL_FILE = 'update-channel.json';

/** The saved channel choice, undefined without one; read synchronously once at start, before anything reads a channel. */
export function readChannelChoice(userData: string): UpdateChannel | undefined {
  try {
    const path = join(userData, CHANNEL_FILE);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 1024) return undefined;
    const value = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null;
    return value && typeof value === 'object' && Object.keys(value).sort().join() === 'channel,schema' && value.schema === 1 &&
      isUpdateChannel(value.channel) ? value.channel : undefined;
  } catch { return undefined; }
}

/** The channels an app may pick: 开发版 only in a 开发版 app. */
export const channelChoices = (dev: boolean): UpdateChannel[] => dev ? ['release', 'rc', 'dev'] : ['release', 'rc'];

/** The channel an app reads before the user picks one: a 开发版 app is the dev channel's package, the rest rc's. */
export const defaultChannel = (dev: boolean): UpdateChannel => dev ? 'dev' : DEFAULT_UPDATE_CHANNEL;

/** The channel the app reads: the saved one where it may pick it, else its edition's default. */
export function effectiveChannel(saved: UpdateChannel | undefined, dev: boolean): UpdateChannel {
  return saved !== undefined && channelChoices(dev).includes(saved) ? saved : defaultChannel(dev);
}

/**
 * The channels a check of `name` reads: it and every steadier one, so a release published on a steadier channel after
 * the chosen one's newest is still offered. Their newest in the release order wins.
 */
export function channelsFrom(name: UpdateChannel): UpdateChannel[] {
  return { dev: ['dev', 'rc', 'release'], rc: ['rc', 'release'], release: ['release'] }[name] as UpdateChannel[];
}

/** `{"schema":1,"dev":<bool>}` in userData, mode 0600: whether this is a 开发版 app. */
export const EDITION_FILE = 'app-edition.json';

/**
 * Whether this is a 开发版 app. Read once at start: userData's app-edition.json when it is valid, else the package's
 * release.json `dev` (scripts/package-mac.mjs; absent = false), which is then written there. So the package decides
 * once, on its first start, and an app updated to a steadier channel's package stays what it was.
 */
export function readAppEdition(userData: string, resources: string): boolean {
  const path = join(userData, EDITION_FILE);
  try {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info?.isFile() && info.size <= 1024) {
      const value = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null;
      if (value && typeof value === 'object' && Object.keys(value).sort().join() === 'dev,schema' && value.schema === 1 &&
          typeof value.dev === 'boolean') return value.dev;
    }
  } catch { /* unreadable: the package decides */ }
  const dev = appReleaseInfo(resources)?.dev === true;
  // A failed write leaves the next start to decide again, from the same package.
  void writePrivateAtomic(fsPromises, path, Buffer.from(`${JSON.stringify({ schema: 1, dev })}\n`, 'utf8')).catch(() => {});
  return dev;
}

export async function saveChannelChoice(userData: string, channel: UpdateChannel): Promise<void> {
  await writePrivateAtomic(fsPromises, join(userData, CHANNEL_FILE), Buffer.from(`${JSON.stringify({ schema: 1, channel })}\n`, 'utf8'));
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
 * This app's release: the version in Resources/kiri/release.json (scripts/package-mac.mjs writes it from the release's
 * PF_APP_RELEASE and seals it with the app; the app carries no host image since MACSPLIT, dev.31). Undefined for a
 * package without one (no local host).
 */
export function appRelease(resources: string): string | undefined {
  const version = appReleaseInfo(resources)?.version;
  return typeof version === 'string' && releaseVersion.test(version) ? version : undefined;
}

function appReleaseInfo(resources: string): Record<string, unknown> | undefined {
  try {
    const path = join(resources, 'kiri', 'release.json');
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 4096) return undefined;
    const value = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}
