// This Mac's host image (MACSPLIT, dev.31; owner 2026-12-03): the app no longer carries it. The local host's first start,
// a start whose stored image is below the app's lowest base level (kiri-pin.mjs MIN_BASE_LEVEL) and Settings → 主机 →
// 此主机 →「升级镜像」 download the channel's arm64 base:
//   1. the signed pointer <root>/base/arm64/manifest.json (channel.ts: verified with the embedded key, kind base), whose
//      payload must describe a linux/arm64 image as start.mjs's trusted base.json (workstation/kiri/start.mjs readBase);
//   2. its file <root>/base/arm64/polyforge-base-<v>-arm64.tar.zst by ranged GETs of one segment each (retried, the
//      progress reported), appended to <dir>/<sha256>.part: a broken or cancelled download resumes from what it has;
//   3. the whole file's size and sha256 against the signed payload; other bytes are deleted and never used;
//   4. <sha256>.part → <sha256>.tar.zst, then base.json (temporary file, fsync, rename) is the switch; the other
//      archives and partial downloads go.
// <dir> (userData/host-base) holds the trusted base.json and its archive, written only after the checks above: the same
// trust boundary as the local host password beside it (local-auth.ts). start.mjs verifies the archive against base.json
// again whenever it loads it into Kiri.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { EnvelopeError, releaseVersion } from '@polyforge/shared';
import type { ChannelPayload } from '@polyforge/shared';
import { channelUrl, fetchEnvelope } from './channel.ts';
import type { Channel, ChannelFetch } from './channel.ts';
import { MIN_BASE_LEVEL } from './kiri-pin.mjs';

/** The channel series of the Mac's host image (tools/release/vm/lib/stage.mjs SERIES). */
export const BASE_SERIES = 'base/arm64';
/** start.mjs's limits for the archive and its expanded `docker save` tar. */
const maxArchive = 2 * 1024 ** 3;
const maxRaw = 8 * 1024 ** 3;
const imageId = /^sha256:[a-f0-9]{64}$/;
const sha256Hex = /^[a-f0-9]{64}$/;

/** start.mjs's trusted base.json (export-base.mjs's shape): the image ID and its archive's size and SHA-256. */
export type BaseManifest = {
  schema: 1; platform: 'linux/arm64'; version: string; level: number; imageId: string; sha256: string; size: number; rawSize: number;
  /** The image's stage 0 version (boot/CONTRACT.md 附录 B1); absent = 1. */
  stage0?: number;
};
/** The channel's live arm64 base: its base.json and where its file is. */
export type BaseOffer = { base: BaseManifest; url: string };
/** A download's progress: bytes of `version`'s archive on disk, of `total`. */
export type BaseProgress = { version: string; received: number; total: number };
/** One GET with a Range header (Electron's net.fetch in the app: the system proxy applies). */
export type RangeFetch = (url: string, init: { headers: { range: string }; signal: AbortSignal; redirect: 'error'; cache: 'no-store' }) => Promise<Response>;

export type HostBaseFailure = 'offline' | 'missing' | 'invalid' | 'too-old' | 'declined' | 'mismatch' | 'cancelled' | 'storage';
/** A failure with the sentence the launcher or the page shows. */
export class HostBaseError extends Error {
  readonly code: HostBaseFailure;
  constructor(code: HostBaseFailure, message: string) {
    super(message);
    this.code = code;
  }
}

const mb = (bytes: number) => `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
const sentences = {
  offline: (size?: number) => `无法连接分发频道下载主机镜像${size ? `（约 ${mb(size)}）` : ''}。首次启动需要联网（之后主机还要下载最新的 ` +
    'Bundle）：请连接网络后点「重试」，已下载的部分会接着下载；使用代理时请检查系统代理设置。',
  missing: '分发频道暂时没有这台 Mac 可用的主机镜像，请稍后重试。',
  invalid: '分发频道的主机镜像签名或清单校验失败，已停止，没有使用它。',
  tooOld: (level: number, min: number) => `分发频道上的主机镜像是 base level ${level}，这个版本的 Polyforge 需要 base level ${min} 或更高。请稍后重试。`,
  declined: (level: number, min: number) => `本机镜像是 base level ${level}，这个版本的 Polyforge 需要 base level ${min} 或更高，` +
    '要先升级镜像才能启动本机。点「重试」后选「升级镜像」。',
  mismatch: '下载的主机镜像与签名清单的 sha256 不符，已丢弃，没有使用它。请重试。',
  cancelled: '已取消下载主机镜像。',
  storage: '无法保存下载的主机镜像，请检查磁盘空间后重试。',
};

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const positive = (value: unknown, max: number): value is number => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= max;

/** A base.json start.mjs accepts (its readBase), or undefined. */
function manifestOf(value: unknown): BaseManifest | undefined {
  if (!isObject(value)) return undefined;
  const keys = ['schema', 'platform', 'version', 'level', 'imageId', 'sha256', 'size', 'rawSize', ...(Object.hasOwn(value, 'stage0') ? ['stage0'] : [])];
  if (Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) return undefined;
  const { version, level, sha256, size, rawSize, stage0 } = value;
  if (value.schema !== 1 || value.platform !== 'linux/arm64' || typeof version !== 'string' || version.length > 128 ||
      !releaseVersion.test(version) || !positive(level, 1_000_000) || typeof value.imageId !== 'string' || !imageId.test(value.imageId) ||
      typeof sha256 !== 'string' || !sha256Hex.test(sha256) || !positive(size, maxArchive) || !positive(rawSize, maxRaw) ||
      (stage0 !== undefined && !positive(stage0, 1000))) return undefined;
  return { schema: 1, platform: 'linux/arm64', version, level, imageId: value.imageId, sha256, size, rawSize,
    ...(stage0 !== undefined && { stage0: stage0 as number }) };
}

/** The offer a verified base payload describes; throws `invalid` for anything but a linux/arm64 base and its own file. */
export function offerOf(payload: ChannelPayload, channel: Channel): BaseOffer {
  const { version, file } = payload;
  const base = manifestOf({ schema: 1, platform: payload.platform, version, level: payload.level, imageId: payload.imageId,
    sha256: payload.sha256, size: payload.size, rawSize: payload.rawSize, ...(payload.stage0 !== undefined && { stage0: payload.stage0 }) });
  if (!base || file !== `polyforge-base-${version}-arm64.tar.zst`) throw new HostBaseError('invalid', sentences.invalid);
  return { base, url: channelUrl(`${BASE_SERIES}/${file}`, channel) };
}

/** Crash-safe replace: a private temporary file in the same directory, fsync, rename, fsync the directory. */
async function writeAtomic(path: string, text: string) {
  const temporary = join(dirname(path), `.${basename(path)}-${randomUUID()}`);
  const file = await open(temporary, 'wx', 0o600);
  try {
    await file.writeFile(text);
    await file.sync();
  } finally {
    await file.close();
  }
  try { await rename(temporary, path); }
  catch (error) { await rm(temporary, { force: true }); throw error; }
  const directory = await open(dirname(path), 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

async function fileSha256(path: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  return { sha256: hash.digest('hex'), size };
}

const sizeOf = async (path: string) => (await stat(path).catch(() => undefined))?.size;

export class HostBase {
  private readonly dir: string;
  private readonly envelopeFetch: ChannelFetch;
  private readonly rangeFetch: RangeFetch;
  private readonly channel: () => Channel;
  private readonly minLevel: number;
  private readonly segment: number;
  private readonly retries: number;
  private readonly retryDelayMs: number;

  /**
   * `dir`: userData/host-base. `segment`: bytes per ranged GET; `retries`: attempts per segment after the first before a
   * download gives up (`offline`), `retryDelayMs` apart, doubling. `channel`: the chosen channel, read at each look.
   */
  constructor({ dir, envelopeFetch, rangeFetch, channel, minLevel = MIN_BASE_LEVEL, segment = 16 * 1024 ** 2, retries = 4,
    retryDelayMs = 1000 }: {
    dir: string; envelopeFetch: ChannelFetch; rangeFetch: RangeFetch; channel: () => Channel; minLevel?: number; segment?: number;
    retries?: number; retryDelayMs?: number;
  }) {
    this.dir = dir;
    this.envelopeFetch = envelopeFetch;
    this.rangeFetch = rangeFetch;
    this.channel = channel;
    this.minLevel = minLevel;
    this.segment = segment;
    this.retries = retries;
    this.retryDelayMs = retryDelayMs;
  }

  /** The lowest base level the app runs (kiri-pin.mjs). */
  get lowestLevel() { return this.minLevel; }

  /** start.mjs's two files for a stored base: base.json and its archive. */
  files(base: BaseManifest) {
    return { base: join(this.dir, 'base.json'), archive: join(this.dir, `${base.sha256}.tar.zst`) };
  }

  /** The stored base, when its base.json is start.mjs's and its archive has the size base.json names; else null. */
  async stored(): Promise<BaseManifest | null> {
    let base: BaseManifest | undefined;
    try { base = manifestOf(JSON.parse(await readFile(join(this.dir, 'base.json'), 'utf8'))); }
    catch { return null; }
    if (!base || await sizeOf(this.files(base).archive) !== base.size) return null;
    return base;
  }

  /** Whether a start must get another image first: none stored, or one below the app's lowest base level. */
  needsUpgrade(stored: BaseManifest | null): boolean {
    return !stored || stored.level < this.minLevel;
  }

  /**
   * The base a local start runs: the stored one when it reaches the app's lowest base level; with none stored (the first
   * start), the channel's; below the lowest level, the channel's after `ask(current, lowest)` agreed (else `declined`).
   * Throws as latest() and install() do.
   */
  async ensure({ ask, signal, progress }: { ask: (current: number, lowest: number) => Promise<boolean>; signal?: AbortSignal;
    progress?: (progress: BaseProgress) => void }): Promise<BaseManifest> {
    const stored = await this.stored();
    if (stored && !this.needsUpgrade(stored)) return stored;
    if (stored && !await ask(stored.level, this.minLevel)) throw new HostBaseError('declined', sentences.declined(stored.level, this.minLevel));
    signal?.throwIfAborted();
    return this.install(await this.latest(), { signal, progress });
  }

  /**
   * The channel's live arm64 base. Throws `offline` (no answer), `missing` (the channel has none), `invalid` (it does not
   * verify or describe a linux/arm64 base) or `too-old` (below the app's lowest base level).
   */
  async latest(): Promise<BaseOffer> {
    let payload: ChannelPayload | null;
    const channel = this.channel();
    try { payload = await fetchEnvelope(this.envelopeFetch, `${BASE_SERIES}/manifest.json`, { kind: 'base' }, channel); }
    catch (error) {
      if (error instanceof EnvelopeError) throw new HostBaseError('invalid', sentences.invalid);
      throw new HostBaseError('offline', sentences.offline());
    }
    if (!payload) throw new HostBaseError('missing', sentences.missing);
    const offer = offerOf(payload, channel);
    if (offer.base.level < this.minLevel) throw new HostBaseError('too-old', sentences.tooOld(offer.base.level, this.minLevel));
    return offer;
  }

  /**
   * Downloads `offer` (resuming a partial download of the same file), checks it and makes it the stored base. Resolves
   * the stored base; throws `offline`, `missing` (gone from the channel meanwhile), `mismatch`, `cancelled` or `storage`.
   * The stored base changes only when everything passed.
   */
  async install(offer: BaseOffer, { signal = new AbortController().signal, progress = () => {} }:
    { signal?: AbortSignal; progress?: (progress: BaseProgress) => void } = {}): Promise<BaseManifest> {
    const { base } = offer;
    const { archive } = this.files(base);
    try { await mkdir(this.dir, { recursive: true, mode: 0o700 }); }
    catch { throw new HostBaseError('storage', sentences.storage); }
    const present = await sizeOf(archive) === base.size && (await fileSha256(archive).catch(() => undefined))?.sha256 === base.sha256;
    if (!present) {
      const part = join(this.dir, `${base.sha256}.part`);
      await this.download(offer, part, signal, progress);
      const got = await fileSha256(part).catch(() => undefined);
      if (!got || got.size !== base.size || got.sha256 !== base.sha256) {
        await rm(part, { force: true });
        throw new HostBaseError('mismatch', sentences.mismatch);
      }
      try { await rename(part, archive); }
      catch { throw new HostBaseError('storage', sentences.storage); }
    }
    try { await writeAtomic(join(this.dir, 'base.json'), `${JSON.stringify(base)}\n`); }
    catch { throw new HostBaseError('storage', sentences.storage); }
    // The switch is done: the other archives and partial downloads go (Kiri keeps the images it loaded).
    for (const name of await readdir(this.dir).catch(() => [] as string[])) {
      if (/^[a-f0-9]{64}\.(tar\.zst|part)$/.test(name) && name !== basename(archive)) await rm(join(this.dir, name), { force: true });
    }
    return base;
  }

  /** Appends the missing ranges of `offer`'s file to `part`, one segment per GET, each retried. */
  private async download({ base, url }: BaseOffer, part: string, signal: AbortSignal, progress: (progress: BaseProgress) => void) {
    const total = base.size;
    const report = (received: number) => progress({ version: base.version, received, total });
    let have = await sizeOf(part) ?? 0;
    if (have > total) {
      await rm(part, { force: true });
      have = 0;
    }
    let file;
    try { file = await open(part, 'a', 0o600); }
    catch { throw new HostBaseError('storage', sentences.storage); }
    const cancelled = () => new HostBaseError('cancelled', sentences.cancelled);
    try {
      report(have);
      for (let failures = 0; have < total;) {
        if (signal.aborted) throw cancelled();
        const end = Math.min(total, have + this.segment) - 1;
        try {
          const response = await this.rangeFetch(url, { headers: { range: `bytes=${have}-${end}` }, signal, redirect: 'error', cache: 'no-store' });
          if (response.status === 404) throw new HostBaseError('missing', sentences.missing);
          const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
          if (response.status !== 206 || !range || Number(range[1]) !== have || Number(range[2]) !== end || Number(range[3]) !== total) {
            await response.body?.cancel().catch(() => {});
            throw new Error('Unexpected range answer.');
          }
          const reader = response.body!.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (have + value.length > end + 1) throw new Error('A range answer longer than asked.');
            try { await file.write(value); }
            catch { throw new HostBaseError('storage', sentences.storage); }
            have += value.length;
            failures = 0;
            report(have);
            if (signal.aborted) {
              await reader.cancel().catch(() => {});
              throw cancelled();
            }
          }
          if (have !== end + 1) throw new Error('A range answer shorter than asked.');
        } catch (error) {
          if (error instanceof HostBaseError) throw error;
          if (signal.aborted) throw cancelled();
          if (++failures > this.retries) throw new HostBaseError('offline', sentences.offline(total));
          try { await delay(this.retryDelayMs * 2 ** (failures - 1), undefined, { signal }); }
          catch { throw cancelled(); }
        }
      }
      await file.sync();
    } finally {
      await file.close();
    }
  }
}
