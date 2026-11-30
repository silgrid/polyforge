import { verify } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { get } from 'node:https';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { compareVersions, updateConfig } from './kiri-update-config.mjs';

const maxArchiveBytes = 4 * 1024 ** 3;
const maxManifestBytes = 64 * 1024;
const sha256 = /^[a-f0-9]{64}$/;
const stageName = /^polyforge-kiri-update-[A-Za-z0-9]{6}$/;
const platform = 'linux/arm64';
const bundled = 'bundled';
const baseVolumes = { state: 'polyforge-kiri-state', workspace: 'polyforge-kiri-workspace' };

export type Mapping = { imageId: string; platform: typeof platform; volumes: typeof baseVolumes };
type Seed = Pick<Mapping, 'imageId' | 'platform'> & { sha256: string };
type Release = Seed & { version: string; archiveUrl: string; archiveSize: number };
export type Deployment = Mapping & { sha256: string; version: string | null; source: string };
type Discovery = { release: Release; bytes: Buffer; signature: Buffer };
type Config = ReturnType<typeof updateConfig>;
export type Staged = { manifest: string; archive: string; deployment: Omit<Deployment, 'volumes'>; cleanup: () => Promise<void> };
type StageUpdate = (options: {
  trustedOrigin: string; publicKey: Config['publicKey']; expectedVersion: string; maxArchiveBytes: number;
  manifestUrl: string; signatureUrl: string; signal: AbortSignal; tempDir: string;
  fetchImpl: (address: string, init: { signal: AbortSignal }) => Promise<Response>;
}) => Promise<Pick<Staged, 'manifest' | 'archive' | 'cleanup'>>;

export function isContainer(id: unknown): id is string {
  return typeof id === 'string' && id.length === 64 && sha256.test(id);
}

function isImage(id: unknown): id is string {
  return typeof id === 'string' && id.startsWith('sha256:') && isContainer(id.slice(7));
}

export function mapping(value: unknown): Mapping {
  const item = value as Mapping;
  const state = item?.volumes?.state;
  const suffix = typeof state === 'string' && /^polyforge-kiri-state(-[a-f0-9]{32})?$/.exec(state);
  if (!isImage(item?.imageId) || item.platform !== platform || !suffix || state !== suffix[0] ||
      item.volumes.workspace !== baseVolumes.workspace + (suffix[1] ?? '')) throw new Error('Invalid Kiri deployment mapping.');
  return { imageId: item.imageId, platform, volumes: { state, workspace: item.volumes.workspace } };
}

export function sameMapping(a: Mapping, b: Mapping) {
  return a.imageId === b.imageId && a.platform === b.platform && a.volumes.state === b.volumes.state && a.volumes.workspace === b.volumes.workspace;
}

function parseSeed(bytes: Buffer): Seed {
  const seed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  if (!isImage(seed?.imageId) || seed.platform !== platform || !isContainer(seed.sha256)) throw new Error('Invalid Kiri seed.');
  return { imageId: seed.imageId, platform, sha256: seed.sha256 };
}

function signedRelease(config: Config, bytes: Buffer, signature: Buffer): Release {
  if (signature.length !== 64 || !verify(null, bytes, config.publicKey, signature)) throw new Error('Invalid Kiri signature.');
  const seed = parseSeed(bytes);
  const { version, archiveUrl, archiveSize } = JSON.parse(bytes.toString('utf8'));
  compareVersions(version, version);
  const url = typeof archiveUrl === 'string' && /^https:\/\/[^/?#@]+(?:[/?]|$)/i.test(archiveUrl) &&
    !/[\s\u0000-\u001f\u007f\\#]/u.test(archiveUrl) && URL.parse(archiveUrl);
  if (!url || url.origin !== config.origin || !Number.isSafeInteger(archiveSize) || archiveSize < 1 || archiveSize > maxArchiveBytes) {
    throw new Error('Invalid signed Kiri archive.');
  }
  return { ...seed, version, archiveUrl: url.href, archiveSize };
}

function fetchRelease(address: string, signal: AbortSignal): Promise<IncomingMessage> {
  // A direct, certificate-verified request with no cookies, credentials or redirect handling.
  return new Promise((resolve, reject) => {
    const request = get(address, { agent: false, rejectUnauthorized: true, signal }, response => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error('Kiri release request failed.'));
        return;
      }
      resolve(response);
    });
    request.on('error', reject);
  });
}

async function fetchMetadata(address: string, limit: number, signal: AbortSignal) {
  const response = await fetchRelease(address, signal);
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > limit) throw new Error('Kiri metadata exceeds the limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function file(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new Error('Expected a Kiri resource file.');
  return stat;
}

function readSmall(path: string, limit = maxManifestBytes) {
  if (file(path).size > limit) throw new Error('Kiri metadata exceeds the limit.');
  return readFileSync(path);
}

function sync(path: string) {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

export class KiriDeployments {
  readonly root: string;
  readonly recoveryMessage: string;
  private readonly active: string;
  private readonly pending: string;
  private readonly config?: Config;

  constructor(private readonly resources: string, userData: string) {
    this.root = join(userData, 'kiri-deployment');
    this.active = join(this.root, 'deployment.json');
    this.pending = join(this.root, 'pending.json');
    this.recoveryMessage = `本地工作站的更新结果无法确认。已保留卷和恢复记录，请检查 ${this.root} 后再启动。`;
    try {
      for (const name of ['update.mjs', 'switch.mjs']) file(join(resources, name));
      this.config = updateConfig(JSON.parse(readSmall(join(resources, 'update-config.json')).toString('utf8')));
    } catch { /* Seed-only packages do not have an update channel. */ }
  }

  get canUpdate() { return this.config !== undefined; }

  private checkRoot() {
    const stat = lstatSync(this.root, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || (stat.mode & 0o077) !== 0)) throw new Error('Invalid Kiri deployment directory.');
    return stat;
  }

  private paths(source: string) {
    if (source === bundled) return { manifest: join(this.resources, 'seed-manifest.json'), archive: join(this.resources, 'seed.tar') };
    if (typeof source !== 'string' || !stageName.test(source) || basename(source) !== source) throw new Error('Invalid Kiri archive reference.');
    const dir = join(this.root, source);
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) throw new Error('Invalid Kiri archive directory.');
    return { manifest: join(dir, 'seed.json'), archive: join(dir, 'seed.tar') };
  }

  select() {
    // Even a damaged or incomplete pending record blocks a start. It can refer
    // to a switch that progressed after the parent process lost its result.
    this.checkRoot();
    if (lstatSync(this.pending, { throwIfNoEntry: false }) || lstatSync(`${this.pending}.tmp`, { throwIfNoEntry: false })) {
      throw new Error(this.recoveryMessage);
    }
    const saved = lstatSync(this.active, { throwIfNoEntry: false });
    const record = saved ? JSON.parse(readSmall(this.active).toString('utf8')) : undefined;
    const source: string = saved ? record.deployment.source : bundled;
    if (saved && record.schema !== 1) throw new Error('Unknown Kiri deployment record.');
    const paths = this.paths(source);
    const bytes = readSmall(paths.manifest);
    const archiveSize = file(paths.archive).size;
    const config = this.config;
    const seed = source === bundled ? { ...parseSeed(bytes), version: config?.seedVersion ?? null } : (() => {
      if (!config) throw new Error('The recorded Kiri update channel is unavailable.');
      const release = signedRelease(config, bytes, readSmall(join(dirname(paths.manifest), 'signature'), 64));
      if (release.archiveSize !== archiveSize) throw new Error('Saved Kiri archive size mismatch.');
      return { imageId: release.imageId, platform: release.platform, sha256: release.sha256, version: release.version };
    })();
    const volumes = saved ? mapping(record.deployment).volumes : { ...baseVolumes };
    if (saved && (record.deployment.sha256 !== seed.sha256 || record.deployment.imageId !== seed.imageId ||
        record.deployment.version !== seed.version || (source === bundled) !== (volumes.state === baseVolumes.state))) {
      throw new Error('The recorded Kiri deployment and archive do not match.');
    }
    return { paths, deployment: { ...seed, volumes, source }, reuse: !!saved };
  }

  async discover(signal: AbortSignal): Promise<Discovery> {
    const config = this.config!;
    const bytes = await fetchMetadata(config.manifestUrl, maxManifestBytes, signal);
    const signature = await fetchMetadata(config.signatureUrl, 64, signal);
    signal.throwIfAborted();
    return { release: signedRelease(config, bytes, signature), bytes, signature };
  }

  async stage(discovery: Discovery, signal: AbortSignal): Promise<Staged> {
    const { release, bytes, signature } = discovery;
    const config = this.config!;
    const script = pathToFileURL(join(this.resources, 'update.mjs')).href;
    const { stageUpdate } = await import(/* @vite-ignore */ script) as { stageUpdate: StageUpdate };
    signal.throwIfAborted();
    if (!this.checkRoot()) {
      mkdirSync(this.root, { mode: 0o700 });
      sync(dirname(this.root));
    }
    // Replay exactly the metadata the user confirmed. stageUpdate verifies it
    // again and streams the archive from the single signed URL.
    const staged = await stageUpdate({ trustedOrigin: config.origin, publicKey: config.publicKey,
      expectedVersion: release.version, maxArchiveBytes, manifestUrl: config.manifestUrl,
      signatureUrl: config.signatureUrl, signal, tempDir: this.root, fetchImpl: async (address, init) => {
        signal.throwIfAborted();
        if (address === config.manifestUrl) return new Response(new Uint8Array(bytes));
        if (address === config.signatureUrl) return new Response(new Uint8Array(signature));
        if (address !== release.archiveUrl) throw new Error('Unexpected Kiri archive URL.');
        const response = await fetchRelease(address, init.signal);
        return new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>);
      },
    });
    try {
      const dir = dirname(staged.manifest);
      const signatureFile = join(dir, 'signature');
      writeFileSync(signatureFile, signature, { mode: 0o600, flag: 'wx' });
      return { ...staged, deployment: { source: basename(dir), version: release.version,
        imageId: release.imageId, platform: release.platform, sha256: release.sha256 } };
    } catch (error) {
      await staged.cleanup();
      throw error;
    }
  }

  begin(previousContainer: string, previous: Deployment, staged: Staged) {
    const attempt = { schema: 1, previousContainer, previous, target: staged.deployment };
    sync(staged.manifest);
    sync(staged.archive);
    sync(join(dirname(staged.manifest), 'signature'));
    sync(dirname(staged.manifest));
    this.write(this.pending, attempt);
    return attempt;
  }

  saveOutcome(attempt: ReturnType<KiriDeployments['begin']>, outcome: object) {
    this.write(this.pending, { ...attempt, outcome });
  }

  finish(deployment?: Deployment) {
    if (deployment) this.write(this.active, { schema: 1, deployment });
    rmSync(this.pending);
    sync(this.root);
  }

  private write(path: string, value: object) {
    const temp = `${path}.tmp`;
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    sync(temp);
    renameSync(temp, path);
    sync(this.root);
  }
}
