// The image's channel (boot/CONTRACT.md §I6.2, new format only), the effective download origins (§I6.3) and the
// signed Bundle manifest (plan-v2 §4.2; payload schema 2 as bundle/package.mjs writes it).
import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { bootstrapDir, Failure, maxArchive, maxExpanded, newer, paths, versionParts } from './common.mjs';
import { keyIdFor, MAX_ENVELOPE_BYTES, verifyEnvelope } from './envelope.mjs';
import { requestAgent } from './segfetch.mjs';
import { COMPONENT_ROOTS } from './tree.mjs';

const hex64 = /^[0-9a-f]{64}$/;
const channelPattern = /^[a-z][a-z0-9-]{0,31}$/;
const rootPattern = /^\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+$/;
const keyIdPattern = /^([a-z][a-z0-9]{0,15})-[0-9a-f]{16}$/;
const releaseFileLimit = 80 * 1024;

export const archOf = () => ({ x64: 'amd64', arm64: 'arm64' }[process.arch]);

function validOrigins(list, schemes) {
  if (!Array.isArray(list) || list.length < 1 || list.length > 8 || new Set(list).size !== list.length) return false;
  return list.every(item => {
    try {
      const url = new URL(item);
      return typeof item === 'string' && url.origin === item && schemes.includes(url.protocol);
    } catch { return false; }
  });
}

/** The channels the image key signs and the owner may choose (boot/CONTRACT.md §I6.2). */
export const CHANNELS = ['release', 'rc', 'dev'];

/**
 * The owner's choices in <c>/host-info.json, `{"schema":1,"dev":<bool>,"channel":"release"|"rc"|"dev"}` (the station
 * writes it, service/host-info.ts; the format must agree): {dev, channel}, or undefined when absent or unreadable.
 */
export function readHostInfo(file = join(paths().root, 'host-info.json')) {
  try {
    const bytes = readFileSync(file);
    if (bytes.length > 256) return;
    const value = JSON.parse(bytes.toString('utf8'));
    if (!value || typeof value !== 'object' || Object.keys(value).sort().join() !== 'channel,dev,schema' || value.schema !== 1 ||
        typeof value.dev !== 'boolean' || !CHANNELS.includes(value.channel) || (!value.dev && value.channel === 'dev')) return;
    return { dev: value.dev, channel: value.channel };
  } catch { return; }
}

/** A channel and every steadier one: a release published on a steadier channel after the chosen one's newest counts. */
export const channelsFrom = name => ({ dev: ['dev', 'rc', 'release'], rc: ['rc', 'release'], release: ['release'] })[name];

/**
 * The channels a check reads (boot/CONTRACT.md 附录 H): the image's channel.json (new format, exactly 5 keys) moved to
 * the host's channel and every steadier one, each {channel, origins, root, keyId, key, arch, image}; only `channel` and
 * `root` (`/channels/<name>`) move, key and origins stay the image's. Without a readable host-info.json, or on an
 * image of another channel (a rehearsal's test channel), the image's channel alone.
 */
export function readChannels(dir = bootstrapDir, info = readHostInfo()) {
  const image = readImageChannel(dir);
  if (!info || !CHANNELS.includes(image.channel)) return [image];
  return channelsFrom(info.channel).map(name => name === image.channel ? image : { ...image, channel: name, root: `/channels/${name}` });
}

function readImageChannel(dir) {
  try {
    const value = JSON.parse(readFileSync(join(dir, 'channel.json'), 'utf8'));
    const arch = archOf();
    if (Object.keys(value).sort().join() !== 'channel,keyId,origins,publicKeyPem,root' || !arch || process.platform !== 'linux' ||
        !channelPattern.test(value.channel) || !validOrigins(value.origins, ['https:', 'http:']) ||
        typeof value.root !== 'string' || !rootPattern.test(value.root) || typeof value.keyId !== 'string') throw new Error();
    const key = createPublicKey(value.publicKeyPem);
    const match = keyIdPattern.exec(value.keyId);
    if (!match || key.asymmetricKeyType !== 'ed25519' || keyIdFor(key, match[1]) !== value.keyId) throw new Error();
    return { channel: value.channel, origins: value.origins, root: value.root, keyId: value.keyId, key, arch, image: value.channel };
  } catch { throw new Failure('channel-invalid'); }
}

/**
 * Checks a verified Bundle payload (schema ≥ 2) for this channel and architecture. Returns
 * {version, requiredBase, components: [{name, root, sha256, size, expanded, tree}], origins?}. Throws manifest-invalid.
 * With `level` (the image's), a payload that requires a higher level is answered before its components are read: a
 * newer layout needs a newer image, which `check` reports as base-required instead of manifest-invalid.
 */
export function bundlePayload(payload, channel, level) {
  if (!Number.isSafeInteger(payload.schema) || payload.schema < 2 || payload.kind !== 'bundle' ||
      payload.channel !== channel.channel || payload.platform !== `linux/${channel.arch}` || !versionParts(payload.version) ||
      !Number.isSafeInteger(payload.requires?.base) || payload.requires.base < 1) throw new Failure('manifest-invalid');
  if (level !== undefined && payload.requires.base > level) return { version: payload.version, requiredBase: payload.requires.base, components: [] };
  const components = payload.components;
  const names = Array.isArray(components) ? components.map(item => item?.name).sort().join() : '';
  if (names !== Object.keys(COMPONENT_ROOTS).sort().join() ||
      !components.every(item => hex64.test(item.sha256 ?? '') && hex64.test(item.tree ?? '') &&
        Number.isSafeInteger(item.size) && item.size >= 1 && Number.isSafeInteger(item.expanded) && item.expanded >= 0) ||
      components.reduce((sum, item) => sum + item.size, 0) > maxArchive ||
      components.reduce((sum, item) => sum + item.expanded, 0) > maxExpanded) throw new Failure('manifest-invalid');
  return { version: payload.version, requiredBase: payload.requires.base,
    components: components.map(({ name, sha256, size, expanded, tree }) => ({ name, root: COMPONENT_ROOTS[name], sha256, size, expanded, tree })),
    ...(validOrigins(payload.origins, ['https:']) && { origins: payload.origins }) };
}

/**
 * The origins to download from (§I6.3): the verified payload origins of the running release's .release.json (https
 * only) first, then the image's; the release is legacy or carries none → only the image's.
 */
export function effectiveOrigins(channel, releaseDir) {
  let override = [];
  try {
    const raw = readFileSync(join(releaseDir, '.release.json'));
    if (raw.length <= releaseFileLimit) {
      const file = JSON.parse(raw.toString('utf8'));
      if (Object.keys(file).sort().join() === 'envelope,schema' && file.schema === 1) {
        // The running release may come from any channel the key signs: its origins hold for all of them.
        const { payload } = verifyEnvelope(Buffer.from(JSON.stringify(file.envelope)), channel.key, { keyId: channel.keyId, kind: 'bundle' });
        if ([...CHANNELS, channel.image].includes(payload.channel)) override = bundlePayload(payload, { ...channel, channel: payload.channel }).origins ?? [];
      }
    }
  } catch { /* Legacy, unreadable or unverifiable: the image's origins alone. */ }
  return [...new Set([...override, ...channel.origins])];
}

// One small GET (no redirects), at most `limit` bytes within `ms`, through the proxy the downloads use (segfetch's
// requestAgent; a proxy variable Node cannot parse rejects, and manifest() answers channel-unavailable).
function getSmall(url, limit, ms) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const request = parsed.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = request(parsed, { method: 'GET', agent: requestAgent(parsed.protocol), signal: AbortSignal.timeout(ms),
      headers: { 'accept-encoding': 'identity', 'user-agent': 'polyforge-launcher/1' } }, async response => {
      try {
        if (response.statusCode !== 200) {
          response.resume();
          throw new Failure(response.statusCode === 404 ? 'manifest-missing' : 'channel-unavailable');
        }
        const chunks = [];
        let length = 0;
        for await (const chunk of response) {
          length += chunk.length;
          if (length > limit) throw new Failure('manifest-invalid');
          chunks.push(chunk);
        }
        resolve(Buffer.concat(chunks));
      } catch (error) { reject(error); }
    });
    req.once('error', reject);
    req.end();
  });
}

/**
 * The channel's current Bundle manifest for this architecture: `<origin><root>/bundle/<arch>/manifest.json`, tried
 * on each origin in turn. Returns {envelope (the parsed object, kept verbatim for .release.json), ...bundlePayload}
 * (`level` as there). Every origin answering 404 is manifest-missing: the channel has no Bundle yet.
 */
export async function manifest(channel, origins = channel.origins, level) {
  let raw;
  let missing = 0;
  for (const origin of origins) {
    try {
      raw = await getSmall(`${origin}${channel.root}/bundle/${channel.arch}/manifest.json`, MAX_ENVELOPE_BYTES, 10_000);
      break;
    } catch (error) {
      if (error instanceof Failure && error.message === 'manifest-invalid') throw error;
      if (error instanceof Failure && error.message === 'manifest-missing') missing++;
    }
  }
  if (!raw) throw new Failure(missing && missing === origins.length ? 'manifest-missing' : 'channel-unavailable');
  let verified;
  try {
    verified = verifyEnvelope(raw, channel.key, { keyId: channel.keyId });
  } catch (error) {
    throw new Failure(/signature|key/i.test(error.message) ? 'signature-invalid' : 'manifest-invalid');
  }
  return { envelope: JSON.parse(raw.toString('utf8')), ...bundlePayload(verified.payload, channel, level) };
}

/**
 * The newest Bundle of `channels` (readChannels) in the release order: {channel, info} (manifest's answer). A channel
 * without a Bundle is passed over; any other failure fails the whole read, so no half answer picks a release. None
 * at all is channel-unavailable.
 */
export async function latest(self, { dir = bootstrapDir, channels = readChannels(dir) } = {}) {
  let found;
  for (const channel of channels) {
    let info;
    try { info = await manifest(channel, effectiveOrigins(channel, self.dir), self.baseLevel); }
    catch (error) {
      if (error instanceof Failure && error.message === 'manifest-missing') continue;
      throw error;
    }
    if (!found || newer(info.version, found.info.version)) found = { channel, info };
  }
  if (!found) throw new Failure('channel-unavailable');
  return found;
}

/** The answer of `check` (I4) for the newest release `info` of `channel`: the base level gate (plan-v2 §3.2 step 2), forward only. */
export function checkAnswer(self, { channel, info }) {
  const blocked = self.baseLevel !== undefined && info.requiredBase > self.baseLevel ? 'base-required' : null;
  const current = self.version;
  return { current, latest: info.version, upgradable: !blocked && !!versionParts(current) && newer(info.version, current), blocked,
    requiredBase: info.requiredBase, ...(self.baseLevel !== undefined && { baseLevel: self.baseLevel }), channel: channel.channel };
}

/** `check` (I4) read now: the newest release of the host's channels against the running one. */
export async function check(self, options) {
  return checkAnswer(self, await latest(self, options));
}
