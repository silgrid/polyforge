import { createPublicKey, verify } from 'node:crypto';
import { constants, closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { HttpError, json, record } from './http.ts';
import type { Data } from './http.ts';
import { bundleVersionPattern, hostKind, imageChannelFile, readImageChannel } from './supervisor.ts';
import type { RouteHandler } from './workspace-index.ts';

// The host image as the page's two-layer update shows it (owner 2026-12-03): Settings → 常规 → 主机 →「镜像版本」 is the
// image (base system + stage 0, boot/CONTRACT.md §I1.1), the rail's version is the Bundle (host-update.ts). From M every
// full release rebuilds the image only to refresh its seed Bundle, so a newer image version alone is no update: the
// Bundle update brings the same release. An image update is offered only when
//   legacy      the host runs a dev.22–25 image (no base.json; old channel.json): updating it is the migration,
//   base-level  the channel's image has a higher base level than this one (base.json `level`),
//   stage0      the channel's image has a newer stage 0 (base.json `stage0`, absent = 1; lanes/D26-dist/SPLIT design §4.5 —
//               never PF_BOOT_ABI / PF_STATION_LAUNCHER, which stay `1` / `m1` for good: dev.26's stage 1 needs exactly 1),
//   security    the release marks its image a security update (envelope `security: true`, default false) and it is newer.
//
// GET /api/host/image       the image facts this station can read without the network (cheap; the settings card).
// GET /api/host/image/check the facts, the channel's newest image (the signed installer envelope for a Linux host,
//                           the signed mac-app envelope for the Mac's), the verdict, and the Bundle channel's
//                           `requires.base` gate (the settings check, bundle.mjs check).
// GET only. Neither route takes a query: a query is refused with 400, as on every host route (supervisor.ts hostRoute)
// — the page never adds one (the dev.26 banner's `?for=channel` read was refused that way, lanes/D26-dist/BANNER).

export const hostImageRoute = '/api/host/image';
export const hostImageCheckRoute = '/api/host/image/check';
/** The image's base.json (CONTRACT §I1.1): `{level, version, platform, node, mise}`; absent on dev.22–25 images. */
export const imageBaseFile = '/opt/polyforge/bootstrap/base.json';
/** The seed Bundle's version file of a dev.22–25 image: what that image calls its version. */
export const legacySeedVersionFile = '/opt/polyforge/bootstrap/seed/bundle-version';

/**
 * Transition code with legacy images (the delete condition of host-update.ts's old channel: every host on the owner's
 * install list on the new channel, 14 days without old-channel requests, three full releases after M): the channel a
 * dev.22–25 image moves to. Its channel.json names only the old server, so the station checks the new channel here.
 * The same identity as client/src/main/channel.ts CHANNEL and V/site.
 */
export const migrationChannel: ImageChannelIdentity = {
  channel: 'dev', origins: ['https://dl.polyforge.silgrid.ai'], root: '/channels/dev', keyId: 'dev-1a312310322d2bf5',
  publicKeyPem: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAMeU+v9J1JDrrLaf8wxqYqyK61NycOcQ6MymhNv8KeHo=\n-----END PUBLIC KEY-----\n',
};

export type ImageChannelIdentity = { channel: string; origins: string[]; root: string; keyId: string; publicKeyPem: string };

export type ImageFacts =
  /** An M (or later) image: base.json's version, level, platform and stage 0 version (`stage0`, absent = 1). */
  | { kind: 'base'; version: string; level: number; platform: string; stage0: number }
  /** A dev.22–25 image: no base.json, the old channel.json; `version` is its seed Bundle's (null when unreadable). */
  | { kind: 'legacy'; version: string | null }
  /** No image files (a development station). */
  | { kind: 'none' };

export type HostImageView = { image: ImageFacts; host: { platform: 'mac' | 'linux'; dataDir: string | null } };

/** The channel's newest image as its signed envelope describes it. */
export type ChannelImage = {
  /** The image's version (the installer's `base.version`; a Mac app's own version, which carries its image). */
  version: string;
  /** The release that carries it (the installer's or the Mac app's version; may differ from the image's). */
  release: string;
  level: number; stage0: number; security: boolean; published: string;
  /** Linux: the installer package the upgrade downloads (verified again by the Mac app before it runs it). */
  installer?: { url: string; file: string; sha256: string; size: number };
};
export type ImageUpdateReason = 'legacy' | 'base-level' | 'stage0' | 'security';
export type HostImageCheck = HostImageView & {
  latest: ChannelImage | null;
  update: { available: boolean; reasons: ImageUpdateReason[] };
  /** The Bundle channel's newest release and the base level it requires; null when the Bundle check had no answer. */
  bundle: { latest: string; requiredBase: number | null; blocked: string | null } | null;
  /**
   * A legacy image's channel read that failed: its update (the migration) is due whatever the channel says, so the
   * check still answers, with `latest: null` and why the newest installer is unknown.
   */
  channelError?: { code: string; message: string };
};

const maxEnvelopeBytes = 64 * 1024;
const maxInstaller = 64 * 1024 * 1024;
const published = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const sha256Pattern = /^[0-9a-f]{64}$/;

/** A small JSON file read without following a link; undefined when absent, too large or not JSON. */
function readSmall(path: string, limit: number): string | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { return; }
  try {
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= limit ? readFileSync(fd, 'utf8') : undefined;
  } catch { return; } finally { closeSync(fd); }
}

const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;

/** The image facts from base.json, channel.json and the seed's version file. */
export function readImageFacts({ baseFile = imageBaseFile, channelFile = imageChannelFile, seedVersionFile = legacySeedVersionFile }:
  { baseFile?: string; channelFile?: string; seedVersionFile?: string } = {}): ImageFacts {
  const baseText = readSmall(baseFile, 4096);
  if (baseText !== undefined) {
    let base: Data | undefined;
    try { base = record(JSON.parse(baseText)); } catch { /* invalid: as no image */ }
    if (base && positive(base.level) && typeof base.version === 'string' && bundleVersionPattern.test(base.version) &&
        typeof base.platform === 'string' && /^linux\/[a-z0-9]{1,16}$/.test(base.platform) && (base.stage0 === undefined || positive(base.stage0))) {
      return { kind: 'base', version: base.version, level: base.level, platform: base.platform, stage0: (base.stage0 as number | undefined) ?? 1 };
    }
    return { kind: 'none' };
  }
  if (readImageChannel(channelFile)?.format !== 'legacy') return { kind: 'none' };
  const seed = readSmall(seedVersionFile, 64)?.trim();
  return { kind: 'legacy', version: seed && bundleVersionPattern.test(seed) ? seed : null };
}

/** The image's own channel identity (new-format channel.json, CONTRACT §I6.2), or undefined. */
export function readChannelIdentity(path: string = imageChannelFile): ImageChannelIdentity | undefined {
  const text = readSmall(path, 16 * 1024);
  if (text === undefined || readImageChannel(path)?.format !== 'current') return;
  try {
    const doc = record(JSON.parse(text))!;
    const { channel, origins, root, keyId, publicKeyPem } = doc;
    if (typeof root !== 'string' || !/^\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+$/.test(root) || typeof keyId !== 'string' ||
        !/^[a-z][a-z0-9]{0,15}-[0-9a-f]{16}$/.test(keyId) || typeof publicKeyPem !== 'string') return;
    return { channel: channel as string, origins: origins as string[], root, keyId, publicKeyPem };
  } catch { return; }
}

/** <0, 0, >0 as `a` is older than, the same as or newer than `b` (semver precedence). */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string) => {
    const [core, pre] = value.split(/-(.*)/s);
    return { core: core.split('.').map(Number), pre: pre === undefined ? undefined : pre.split('.') };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i];
  if (!x.pre || !y.pre) return x.pre ? -1 : y.pre ? 1 : 0;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === q) continue;
    const m = /^\d+$/.test(p);
    const n = /^\d+$/.test(q);
    if (m && n) return Number(p) - Number(q);
    if (m !== n) return m ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return x.pre.length - y.pre.length;
}

/** An envelope's payload once its Ed25519 signature verifies with the channel's key (workstation/channel/envelope.mjs rules). */
export function openEnvelope(bytes: Buffer, channel: ImageChannelIdentity, kind: string): Data {
  if (bytes.length > maxEnvelopeBytes) throw new Error('manifest-invalid');
  const canonical = (value: unknown) => {
    if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4) throw new Error('manifest-invalid');
    const decoded = Buffer.from(value, 'base64');
    if (decoded.toString('base64') !== value) throw new Error('manifest-invalid');
    return decoded;
  };
  let envelope: Data | undefined;
  try { envelope = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))); } catch { /* below */ }
  if (!envelope || Object.keys(envelope).sort().join(',') !== 'key,payload,signature') throw new Error('manifest-invalid');
  if (envelope.key !== channel.keyId) throw new Error('signature-invalid');
  const payloadBytes = canonical(envelope.payload);
  const signature = canonical(envelope.signature);
  let good = false;
  try { good = signature.length === 64 && verify(null, payloadBytes, createPublicKey(channel.publicKeyPem), signature); } catch { /* below */ }
  if (!good) throw new Error('signature-invalid');
  let payload: Data | undefined;
  try { payload = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payloadBytes))); } catch { /* below */ }
  if (!payload || payload.kind !== kind || payload.channel !== channel.channel || typeof payload.version !== 'string' ||
      !bundleVersionPattern.test(payload.version) || typeof payload.published !== 'string' || !published.test(payload.published)) {
    throw new Error('manifest-invalid');
  }
  return payload;
}

/** A field that is absent (its default) or of the right kind; anything else makes the manifest invalid. */
function optional<T>(value: unknown, fallback: T, valid: (value: unknown) => boolean): T {
  if (value === undefined) return fallback;
  if (!valid(value)) throw new Error('manifest-invalid');
  return value as T;
}

/**
 * The channel's newest image from a verified payload. Linux reads the installer payload (package-installer.sh: `base`
 * {version, level, …}, `file`, `sha256`, `size`; the installer's version may differ from its image's, SPLIT §4.5); the Mac
 * reads the mac-app payload (`baseLevel`). Both may carry `security` (boolean, default false) and the image's stage 0
 * version (`base.stage0` / `stage0`, integer, default 1).
 */
export function channelImage(payload: Data, platform: 'mac' | 'linux', url: (file: string) => string): ChannelImage {
  const security = optional(payload.security, false, value => typeof value === 'boolean');
  if (platform === 'mac') {
    if (!positive(payload.baseLevel)) throw new Error('manifest-invalid');
    return { version: payload.version as string, release: payload.version as string, level: payload.baseLevel,
      stage0: optional(payload.stage0, 1, positive), security, published: payload.published as string };
  }
  const base = record(payload.base);
  const { file, sha256, size } = payload;
  if (!base || !positive(base.level) || typeof base.version !== 'string' || !bundleVersionPattern.test(base.version) || typeof file !== 'string' ||
      file !== `polyforge-host-installer-v${payload.version}.tar.gz` || typeof sha256 !== 'string' || !sha256Pattern.test(sha256) ||
      !positive(size) || size > maxInstaller) throw new Error('manifest-invalid');
  return { version: base.version, release: payload.version as string, level: base.level, stage0: optional(base.stage0, 1, positive),
    security, published: payload.published as string, installer: { url: url(file), file, sha256, size } };
}

/** Why the host's image should be updated to `latest`; empty when the Bundle update covers what is new. */
export function imageUpdateReasons(image: ImageFacts, latest: ChannelImage | null): ImageUpdateReason[] {
  if (image.kind === 'legacy') return ['legacy'];
  if (image.kind !== 'base' || !latest) return [];
  const reasons: ImageUpdateReason[] = [];
  if (latest.level > image.level) reasons.push('base-level');
  if (latest.stage0 > image.stage0) reasons.push('stage0');
  if (latest.security && compareVersions(latest.version, image.version) > 0) reasons.push('security');
  return reasons;
}

/** One GET of at most maxEnvelopeBytes + 1 bytes, no redirects, `timeoutMs`. */
export type EnvelopeFetch = (url: string) => Promise<{ status: number; body: Buffer }>;
export function webFetch(timeoutMs = 15_000): EnvelopeFetch {
  return async url => {
    const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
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

/** The page's sentence for each failure code of the channel read. */
const checkFailures: Record<string, string> = {
  'channel-unavailable': '无法连接更新频道，请稍后重试。',
  'signature-invalid': '更新频道的签名校验失败，已停止检查。',
  'manifest-invalid': '更新频道的清单无效，已停止检查。',
  'no-image': '此主机没有可识别的主机镜像（开发环境），无法检查镜像更新。',
  'channel-invalid': '主机镜像的频道文件（channel.json）缺失或无效，无法检查镜像更新。',
};

type BundleCheck = { latest?: unknown; requiredBase?: unknown; blocked?: unknown } | undefined;

export function createHostImage({ host = {}, baseFile, channelFile, seedVersionFile, fetchEnvelope = webFetch(),
  checkBundle, migration = migrationChannel }: {
  /** PF_STATION_STATE_HOST and PF_STATION_WORKSPACE_HOST (config.ts): Linux or Mac, and the Linux data directory. */
  host?: { stateHost?: string | null; workspaceHost?: string | null };
  /** Tests point the image files at fixtures. */
  baseFile?: string; channelFile?: string; seedVersionFile?: string;
  fetchEnvelope?: EnvelopeFetch;
  /** The settings check of the Bundle channel (settings-service.ts checkComponents); a failure is no answer. */
  checkBundle?: () => Promise<BundleCheck>;
  /** The channel a legacy image moves to (tests: a local one). */
  migration?: ImageChannelIdentity;
}): { handle: RouteHandler; view: () => HostImageView; check: () => Promise<HostImageCheck> } {
  const view = (): HostImageView => {
    const { platform, dataDir } = hostKind(host);
    return { image: readImageFacts({ baseFile, channelFile, seedVersionFile }), host: { platform, dataDir } };
  };

  async function latestImage(facts: HostImageView): Promise<ChannelImage | null> {
    const channel = facts.image.kind === 'legacy' ? migration : readChannelIdentity(channelFile);
    if (!channel) throw new HttpError(502, checkFailures['channel-invalid'], { code: 'channel-invalid' });
    const platform = facts.host.platform;
    const path = platform === 'linux' ? 'installer/manifest.json' : 'mac/manifest.json';
    let failure = 'channel-unavailable';
    // The image's origins in order (CONTRACT §I6.3 without the Bundle's override: the station reads the image's list).
    for (const origin of channel.origins) {
      const base = `${origin}${channel.root}/`;
      let answer: { status: number; body: Buffer };
      try { answer = await fetchEnvelope(`${base}${path}`); } catch { continue; }
      if (answer.status === 404) return null;
      if (answer.status !== 200) continue;
      try {
        return channelImage(openEnvelope(answer.body, channel, platform === 'linux' ? 'installer' : 'mac-app'), platform,
          file => `${base}installer/${file}`);
      } catch (error) {
        failure = (error as Error).message in checkFailures ? (error as Error).message : 'manifest-invalid';
        // Every origin serves the same bytes: a bad signature or manifest is not retried elsewhere.
        break;
      }
    }
    throw new HttpError(502, checkFailures[failure], { code: failure });
  }

  async function bundleGate(): Promise<HostImageCheck['bundle']> {
    const answer = await checkBundle?.().catch(() => undefined);
    if (!answer || typeof answer.latest !== 'string' || !bundleVersionPattern.test(answer.latest)) return null;
    return { latest: answer.latest, requiredBase: positive(answer.requiredBase) ? answer.requiredBase : null,
      blocked: typeof answer.blocked === 'string' ? answer.blocked : null };
  }

  async function check(): Promise<HostImageCheck> {
    const facts = view();
    if (facts.image.kind === 'none') throw new HttpError(502, checkFailures['no-image'], { code: 'no-image' });
    let channelError: HostImageCheck['channelError'];
    const [latest, bundle] = await Promise.all([latestImage(facts).catch(error => {
      if (facts.image.kind !== 'legacy' || !(error instanceof HttpError)) throw error;
      channelError = { code: String(error.extra.code), message: error.message };
      return null;
    }), bundleGate()]);
    const reasons = imageUpdateReasons(facts.image, latest);
    return { ...facts, latest, update: { available: reasons.length > 0, reasons }, bundle, ...(channelError && { channelError }) };
  }

  /** GET only, no query, between two login checks (as hostRoute's GET). */
  const route = (path: string, name: string, get: () => Data | Promise<Data>): RouteHandler => async (req, res, url, { verify }) => {
    if (url.pathname !== path) return false;
    if (url.search) throw new HttpError(400, `The ${name} does not accept query parameters.`);
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    verify();
    const answer = await get();
    verify();
    json(res, 200, answer);
    return true;
  };
  const facts = route(hostImageRoute, 'host image', view);
  const checked = route(hostImageCheckRoute, 'host image check', check);
  const handle: RouteHandler = async (req, res, url, context) => await facts(req, res, url, context) || checked(req, res, url, context);
  return { handle, view, check };
}
