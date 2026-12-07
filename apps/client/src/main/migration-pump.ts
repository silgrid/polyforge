// Moving a v0.2 package from this Mac into this Mac's host (MIGX design §6): the old environment runs in another Docker
// engine on this Mac (Docker Desktop, OrbStack, Colima), or a bare-metal pf left the package in this Mac's files; this
// Mac's host runs in Kiri's VM on a named volume, with no Docker socket inside. So the main process moves the bytes
// itself with the app's bundled Docker CLI, never the user's PATH:
//   docker -H unix://<engine> exec <c> tail -c +<N+1> -- <package>   (a stopped container: docker cp <c>:<package> -)
//     → docker --context kiri exec -i --user 0:0 polyforge-kiri-workstation sh -c 'cat >> "$1"' _ <partPath>
// appending from the offset B (this Mac's host) reports, written as root, the station's user (the Mac's host user is
// root since dev.31, kiri/start.mjs; the part's directory is root's 0700). A dropped stream goes on
// from B's new offset after a pause; once B holds every byte it hears POST …/pumped and checks the sha256 itself. A job
// outlives the app: each time this Mac's host is up, its unfinished mac-local jobs go on (registerMigration).
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { open, readFile, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { constants as zlibConstants, gunzipSync } from 'node:zlib';
import { manifestSummary, PACKAGE_FIND } from '@polyforge/shared';
import type { ManifestSummary } from '@polyforge/shared';
import type {
  LocalContainer, LocalEngine, LocalEngineId, LocalPackage, LocalSourceKind, MigrationFailure, MigrationFailureCode,
  MigrationRelayResult, MigrationResult,
} from '../shared/client-app-bridge.ts';
import { isRecord } from '../shared/wire.ts';
import { REFUSED } from './remote-install.ts';

/** The Kiri container of this Mac's host (workstation/kiri/start.mjs containerName). */
export const KIRI_CONTAINER = 'polyforge-kiri-workstation';
export const ENGINE_IDS: readonly LocalEngineId[] = ['docker-desktop', 'docker', 'orbstack', 'colima'];
/** Each engine's socket on macOS, tried in this order (design §6). */
export const ENGINE_SOCKETS = (home: string): Record<LocalEngineId, string> => ({
  'docker-desktop': join(home, '.docker/run/docker.sock'),
  docker: '/var/run/docker.sock',
  orbstack: join(home, '.orbstack/run/docker.sock'),
  colima: join(home, '.colima/default/docker.sock'),
});
/** Pauses between tries after a failure, as B's stream (design §5): 1/2/4/8/15/30 s, then 30 s on. */
export const PUMP_DELAYS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
/** The states in which B waits for this Mac's bytes. */
const ACTIVE = new Set(['transferring', 'waiting-pump', 'reconnecting']);
/** A container as the page names it: docker's full id. */
export const CONTAINER_ID = /^[0-9a-f]{64}$/;
const jobId = /^[0-9a-f]{16}$/;
const shaPattern = /^[0-9a-f]{64}$/;
/** A package's head is read for its manifest from this many bytes on, doubled while the manifest runs past it. */
const MANIFEST_HEAD = 256 * 1024;
const MANIFEST_MAX = 16 * 1024 * 1024;
/** How many packages of one search have their heads read at once. */
const HEAD_READS = 4;
/**
 * docker ps as one JSON object per line, only the fields read: '{{json .}}' includes .Size, which makes the engine
 * measure every container's filesystem (71 s instead of 13 ms on a machine with large containers).
 */
export const PS_FORMAT = '{"ID":{{json .ID}},"Names":{{json .Names}},"Image":{{json .Image}},"State":{{json .State}},"Labels":{{json .Labels}}}';
const FIND_LIMIT = 50;

/** This process's requests to this Mac's host (migration.ts Migrations.localJobs). */
export type PumpJobs = {
  get(id: string): Promise<MigrationRelayResult>;
  list(): Promise<MigrationRelayResult>;
  pumped(id: string, size: number): Promise<MigrationRelayResult>;
  cancel(id: string): Promise<MigrationRelayResult>;
};

export type LocalMigrationDeps = {
  /** The bundled Docker CLI. */
  docker: string;
  /** Its environment; default this process's without DOCKER_*, NODE_* and ELECTRON_*. */
  env?: NodeJS.ProcessEnv;
  sockets: Record<LocalEngineId, string>;
  /** The CLI arguments that select this Mac's host's engine: ['--context', 'kiri']. */
  kiri: string[];
  /** Kiri's own socket: an engine that is Kiri itself is no source. */
  kiriSocket?: string;
  kiriContainer: string;
  jobs: PumpJobs;
  /** Whether this Mac's host runs; a pump stops when it does not (it resumes when the host is up again). */
  localRunning(): boolean;
  delays?: number[];
  /** This Mac's user's home: the export tool into this Mac itself goes into its skills directories. */
  home?: string;
};

type Source = { engine: LocalSourceKind; container?: string; path: string };
/** A source as the page names it to list packages: without a path, every package the container's find finds. */
type Located = Omit<Source, 'path'> & { path?: string };
type Described = { size: number; mtime: number; sha256?: string };
/** A stream of a package's bytes from an offset: `ended` resolves whether its process exited cleanly. */
type Stream = { chunks: AsyncIterable<Buffer>; stop(): void; ended: Promise<boolean> };
/** How the main process reads one source: a running container, a stopped one, or this Mac's files. */
type SourceAccess = {
  describe(path: string): Promise<Described | undefined>;
  head(path: string, bytes: number): Promise<Buffer>;
  /** The bytes from `offset` on; `run`'s stop kills the reading process. */
  open(path: string, offset: number, run?: Run): Stream;
};
type Ran = { code: number | null; stdout: Buffer; stderr: string };
/** A job of B that the pump may move bytes for. */
type PumpJob = { size: number; received: number; partPath: string };
type Run = { id: string; source: Source; stopped: boolean; children: Set<ChildProcess>; done?: Promise<void>; wake?: () => void };

const refuse = (): never => { throw new Error(REFUSED); };
const failure = (code: MigrationFailureCode, extra: Partial<MigrationFailure> = {}): MigrationFailure => ({ ok: false, code, ...extra });
const lastLine = (text: string) => text.split('\n').map(line => line.trim()).filter(Boolean).at(-1);

/** An absolute package path the user typed or a listing found: a .tar.gz without '..', NUL or line breaks. */
export function packagePath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && /^\/[^\0\r\n]*\.tar\.gz$/.test(value) && !/(^|\/)\.\.(\/|$)/.test(value);
}

function partPathOf(value: unknown, id: string): string | undefined {
  if (typeof value !== 'string' || value.length > 4096 || /(^|\/)\.\.(\/|$)/.test(value)) return undefined;
  return /^\/[^\0\r\n'"\\]*\/v02-import\/\.part-([0-9a-f]{16})$/.exec(value)?.[1] === id ? value : undefined;
}

/** A job B lists that the pump may move bytes for: mac-local, waiting for bytes, with its size, offset and part file. */
export function pumpJob(value: unknown, id: string): PumpJob | undefined {
  if (!isRecord(value) || value.id !== id || !ACTIVE.has(value.status as string)) return undefined;
  const { source, progress, partPath } = value;
  const size = isRecord(value.package) ? value.package.size : undefined;
  const received = isRecord(progress) ? progress.received : undefined;
  const part = partPathOf(partPath, id);
  if (!isRecord(source) || source.kind !== 'mac-local' || !part) return undefined;
  if (!Number.isSafeInteger(size) || !Number.isSafeInteger(received) || (received as number) < 0) return undefined;
  return { size: size as number, received: received as number, partPath: part };
}

/** `docker ps -a --no-trunc --format PS_FORMAT` → containers, each with whether it looks like the old environment. */
export function parseContainers(stdout: string): LocalContainer[] {
  const containers: LocalContainer[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(line); } catch { continue; }
    const id = row.ID;
    if (typeof id !== 'string' || !CONTAINER_ID.test(id)) continue;
    const name = typeof row.Names === 'string' ? row.Names.split(',')[0] : '';
    const image = typeof row.Image === 'string' ? row.Image : '';
    const labels = typeof row.Labels === 'string' ? row.Labels.split(',') : [];
    const service = labels.find(label => label.startsWith('com.docker.compose.service='))?.slice('com.docker.compose.service='.length) ?? '';
    containers.push({
      id, name, image, state: typeof row.State === 'string' ? row.State : '',
      candidate: service.startsWith('workstation') || /polyforge|workstation/i.test(image),
    });
  }
  return containers;
}

/** The find script's lines (size, mtime in s, sidecar sha or empty, path; tab separated) → packages, mtime in ms. */
export function parsePackages(stdout: string): LocalPackage[] {
  const packages: LocalPackage[] = [];
  for (const line of stdout.split('\n')) {
    const [size, mtime, sha, path, ...rest] = line.split('\t');
    if (rest.length || !/^\d+$/.test(size ?? '') || !/^\d+$/.test(mtime ?? '') || !packagePath(path)) continue;
    const sha256 = sha?.slice(0, 64);
    packages.push({ path, size: Number(size), mtime: Number(mtime) * 1000, ...(sha256 && shaPattern.test(sha256) && { sha256 }) });
  }
  return packages;
}

// Lists the packages under the given directories (the container's /workspace, /root and /home), as deep as the target
// host's own search (@polyforge/shared PACKAGE_FIND: a bare-metal pf's workspace seven levels down, past dependency
// trees), each with its size, mtime and the sha256 in its .sha256 file; `timeout 20` where the container has it.
const FIND_SCRIPT = `set -- $(for d in "$@"; do [ -d "$d" ] && printf '%s\\n' "$d"; done)
[ $# -gt 0 ] || exit 0
if command -v timeout >/dev/null 2>&1; then t='timeout 20'; else t=''; fi
$t find "$@" ${PACKAGE_FIND} 2>/dev/null | head -n ${FIND_LIMIT} | while IFS= read -r f; do
  s=$(stat -c '%s %Y' -- "$f" 2>/dev/null) || continue
  h=$(head -c 64 -- "$f.sha256" 2>/dev/null)
  printf '%s\\t%s\\t%s\\t%s\\n' "\${s% *}" "\${s#* }" "$h" "$f"
done
`;

const tarString = (block: Buffer, start: number, length: number) => block.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
function tarNumber(block: Buffer, start: number, length: number): number {
  // GNU base-256 for a value past the octal field (a size over 8 GiB without a PAX record).
  if (block[start] & 0x80) {
    let value = block[start] & 0x7f;
    for (let index = start + 1; index < start + length; index++) value = value * 256 + block[index];
    return value;
  }
  return parseInt(tarString(block, start, length).trim() || '0', 8);
}
const padded = (size: number) => size + ((512 - (size % 512)) % 512);

/**
 * The first regular file of a tar stream (`docker cp <c>:<file> -` holds one), from byte `skip` of its content on:
 * `header` hears its size and mtime first. PAX 'x' records (size, as Docker writes past 8 GiB) apply to it.
 */
export async function* tarFile(input: AsyncIterable<Buffer>, skip = 0, header?: (file: { size: number; mtime: number }) => void):
  AsyncGenerator<Buffer> {
  const source = input[Symbol.asyncIterator]();
  try { yield* tarBody(source, skip, header); }
  finally { await source.return?.(); }
}

async function* tarBody(source: AsyncIterator<Buffer>, skip: number, header?: (file: { size: number; mtime: number }) => void):
  AsyncGenerator<Buffer> {
  let pending: Buffer = Buffer.alloc(0);
  const take = async (bytes: number) => {
    while (pending.length < bytes) {
      const next = await source.next();
      if (next.done) return undefined;
      pending = Buffer.concat([pending, next.value]);
    }
    const taken = pending.subarray(0, bytes);
    pending = pending.subarray(bytes);
    return taken;
  };
  let paxSize: number | undefined;
  for (;;) {
    const block = await take(512);
    if (!block || block.every(byte => byte === 0)) return;
    const type = String.fromCharCode(block[156]);
    const size = tarNumber(block, 124, 12);
    if (type !== '0' && type !== '\0' && type !== '7') {
      const data = await take(padded(size));
      if (!data) return;
      if (type === 'x') {
        const record = /(?:^|\n)\d+ size=(\d+)\n/.exec(data.subarray(0, size).toString('utf8'));
        if (record) paxSize = Number(record[1]);
      }
      continue;
    }
    let left = paxSize ?? size;
    header?.({ size: left, mtime: tarNumber(block, 136, 12) });
    let skipping = Math.min(skip, left);
    left -= skipping;
    const emit = (chunk: Buffer) => {
      const dropped = Math.min(skipping, chunk.length);
      skipping -= dropped;
      return chunk.subarray(dropped);
    };
    let chunk = pending;
    pending = Buffer.alloc(0);
    for (;;) {
      if (chunk.length) {
        const kept = emit(chunk.subarray(0, Math.min(chunk.length, left + skipping)));
        if (kept.length) {
          left -= kept.length;
          yield kept;
        }
      }
      if (left <= 0 && skipping <= 0) return;
      const next = await source.next();
      if (next.done) return;
      chunk = next.value;
    }
  }
}

/**
 * What the package whose first bytes are `head` says of itself: its first member is manifest.json (design §3), read
 * from a truncated gzip; 'more' when the head ends before the manifest does (`whole`: it is the entire file, so a
 * short manifest is no package).
 */
export function readSummary(head: Buffer, whole: boolean): { summary: ManifestSummary } | 'more' | 'not-package' {
  let inflated: Buffer;
  try { inflated = gunzipSync(head, { finishFlush: zlibConstants.Z_SYNC_FLUSH }); } catch { return 'not-package'; }
  const short = whole ? 'not-package' : 'more';
  let at = 0;
  let paxSize: number | undefined;
  for (let member = 0; member < 2; member++) {
    if (inflated.length < at + 512) return short;
    const block = inflated.subarray(at, at + 512);
    const size = tarNumber(block, 124, 12);
    if (String.fromCharCode(block[156]) === 'x' && member === 0) {
      if (inflated.length < at + 512 + size) return short;
      const record = /(?:^|\n)\d+ size=(\d+)\n/.exec(inflated.subarray(at + 512, at + 512 + size).toString('utf8'));
      if (record) paxSize = Number(record[1]);
      at += 512 + padded(size);
      continue;
    }
    const name = tarString(block, 0, 100);
    const length = paxSize ?? size;
    if ((name !== 'manifest.json' && name !== './manifest.json') || !Number.isSafeInteger(length)) return 'not-package';
    if (inflated.length < at + 512 + length) return short;
    let doc: unknown;
    try { doc = JSON.parse(inflated.subarray(at + 512, at + 512 + length).toString('utf8')); } catch { return 'not-package'; }
    const summary = manifestSummary(doc);
    return summary ? { summary } : 'not-package';
  }
  return 'not-package';
}

function dockerEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(DOCKER_|NODE_|ELECTRON_)/.test(key)) delete env[key];
  return env;
}

export class LocalMigration {
  private readonly deps: LocalMigrationDeps;
  private readonly env: NodeJS.ProcessEnv;
  private readonly delays: number[];
  private readonly runs = new Map<string, Run>();

  constructor(deps: LocalMigrationDeps) {
    this.deps = deps;
    this.env = deps.env ?? dockerEnv();
    this.delays = deps.delays ?? PUMP_DELAYS;
  }

  /**
   * `docker ARGS` with the bundled CLI (or `file` in `env`), `input` on its stdin: exit code (null for a signal or a
   * missing program), stdout bytes, stderr.
   */
  private run(args: string[], timeout = 15_000, input?: Buffer, file = this.deps.docker, env = this.env): Promise<Ran> {
    return new Promise(resolve => {
      const child = execFile(file, args, { env, timeout, maxBuffer: 4 * 1024 * 1024, encoding: 'buffer' }, (error, stdout, stderr) => {
        const code = error ? (typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? (error as { code: number }).code : null) : 0;
        resolve({ code, stdout: Buffer.from(stdout ?? ''), stderr: Buffer.from(stderr ?? '').toString('utf8') });
      });
      if (input) {
        child.stdin?.on('error', () => { /* the command ended first: its exit says why */ });
        child.stdin?.end(input);
      }
    });
  }

  private host(socket: string) {
    return ['-H', `unix://${socket}`];
  }

  /** The engine's socket path when it is there and is not Kiri's. */
  private async socketOf(engine: LocalEngineId): Promise<string | undefined> {
    const socket = this.deps.sockets[engine];
    const real = await realpath(socket).catch(() => undefined);
    if (!real) return undefined;
    const kiri = this.deps.kiriSocket && await realpath(this.deps.kiriSocket).catch(() => undefined);
    return real === kiri ? undefined : socket;
  }

  async engines(): Promise<MigrationResult<{ engines: LocalEngine[] }>> {
    const engines: LocalEngine[] = [];
    const seen = new Set<string>();
    for (const id of ENGINE_IDS) {
      const socket = await this.socketOf(id);
      const real = socket && await realpath(socket).catch(() => undefined);
      if (!socket || !real || seen.has(real)) continue;
      const answer = await this.run([...this.host(socket), 'version', '--format', '{{.Server.Version}}'], 5_000);
      const version = answer.stdout.toString('utf8').trim();
      if (answer.code !== 0 || !version || version.length > 64) continue;
      seen.add(real);
      engines.push({ id, socket, version });
    }
    return { ok: true, engines };
  }

  async containers(engine: unknown): Promise<MigrationResult<{ containers: LocalContainer[] }>> {
    if (!ENGINE_IDS.includes(engine as LocalEngineId)) return refuse();
    const socket = await this.socketOf(engine as LocalEngineId);
    if (!socket) return failure('engine-missing');
    const answer = await this.run([...this.host(socket), 'ps', '-a', '--no-trunc', '--format', PS_FORMAT]);
    if (answer.code !== 0) return failure('docker-failed', this.detail(answer.stderr));
    return { ok: true, containers: parseContainers(answer.stdout.toString('utf8')) };
  }

  private detail(stderr: string) {
    const line = lastLine(stderr);
    return line ? { detail: line.slice(0, 500) } : {};
  }

  /** A checked source from the page: an engine and a container, or this Mac's files ('mac', a path only). */
  private sourceOf(input: Record<string, unknown>, needPath: true): Source;
  private sourceOf(input: Record<string, unknown>, needPath: false): Located;
  private sourceOf(input: Record<string, unknown>, needPath: boolean): Located {
    const { engine, container, path } = input;
    if (engine === 'mac') {
      if (container !== undefined || !packagePath(path)) return refuse();
      return { engine, path };
    }
    if (!ENGINE_IDS.includes(engine as LocalEngineId) || typeof container !== 'string' || !CONTAINER_ID.test(container)) return refuse();
    if (path === undefined ? needPath : !packagePath(path)) return refuse();
    return { engine: engine as LocalEngineId, container, ...(path !== undefined && { path: path as string }) };
  }

  async packages(input: unknown): Promise<MigrationResult<{ packages: LocalPackage[] }>> {
    if (!isRecord(input)) return refuse();
    const source = this.sourceOf(input, false);
    const access = await this.access(source);
    if ('ok' in access) return access;
    if (!source.path) {
      if (!access.running) return failure('container-stopped');
      const socket = this.deps.sockets[source.engine as LocalEngineId];
      const answer = await this.run([...this.host(socket), 'exec', source.container!, 'sh', '-c', FIND_SCRIPT, '_', '/workspace', '/root', '/home'], 30_000);
      if (answer.code !== 0) return failure('docker-failed', this.detail(answer.stderr));
      const found = parsePackages(answer.stdout.toString('utf8'));
      const read: (LocalPackage | undefined)[] = new Array(found.length);
      let next = 0;
      const reader = async () => {
        for (let index = next++; index < found.length; index = next++) {
          const said = await this.summaryOf(access.reader, found[index].path, found[index].size);
          read[index] = said === 'not-package' ? undefined : { ...found[index], ...said };
        }
      };
      await Promise.all(Array.from({ length: Math.min(HEAD_READS, found.length) }, reader));
      return { ok: true, packages: read.filter(row => row !== undefined) };
    }
    const found = await access.reader.describe(source.path);
    if (!found) return { ok: true, packages: [] };
    const said = await this.summaryOf(access.reader, source.path, found.size);
    if (said === 'not-package') return failure('not-package');
    return { ok: true, packages: [{ path: source.path, ...found, ...said }] };
  }

  /**
   * What `path`'s manifest says, as the host's own search reads it: a longer head while the manifest runs past one, up
   * to MANIFEST_MAX (past that the package is listed without it).
   */
  private async summaryOf(reader: SourceAccess, path: string, size: number): Promise<{ manifest?: ManifestSummary } | 'not-package'> {
    for (let bytes = MANIFEST_HEAD; ; bytes *= 2) {
      const head = await reader.head(path, bytes);
      const read = readSummary(head, head.length >= size);
      if (read === 'not-package') return read;
      if (read !== 'more') return { manifest: read.summary };
      if (bytes >= MANIFEST_MAX || head.length < bytes) return {};
    }
  }

  /**
   * The export tool in: `script` (@polyforge/shared INSTALL_KIT_SCRIPT) in the running `container` of `engine` as its
   * default user, or with engine 'mac' (no container) by this Mac's own sh as its user, into the home it was given
   * (polyforge#319: a bare-metal pf on this Mac); the kit's plain tar on its stdin. `installed`: the directories it printed.
   */
  async installKit(engine: LocalSourceKind, container: string | undefined, tar: Buffer, script: string): Promise<MigrationResult<{ installed: string[] }>> {
    let answer: Ran;
    if (engine === 'mac') {
      if (!this.deps.home) return failure('state');
      answer = await this.run(['-c', script], 60_000, tar, '/bin/sh', { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: this.deps.home, LANG: 'C.UTF-8' });
    } else {
      const access = await this.access({ engine, container });
      if ('ok' in access) return access;
      if (!access.running) return failure('container-stopped');
      const socket = this.deps.sockets[engine];
      answer = await this.run([...this.host(socket), 'exec', '-i', container!, 'sh', '-c', script], 60_000, tar);
    }
    if (answer.code !== 0) return failure('install-failed', this.detail(answer.stderr));
    return { ok: true, installed: answer.stdout.toString('utf8').split('\n').filter(line => line.startsWith('/') && !/[\0-\x1f]/.test(line)) };
  }

  /** How to read `source` now: its container running or stopped (or gone), or this Mac's files. */
  private async access(source: Located): Promise<{ reader: SourceAccess; running: boolean } | MigrationFailure> {
    if (source.engine === 'mac') return { reader: this.files(), running: true };
    const socket = await this.socketOf(source.engine);
    if (!socket) return failure('engine-missing');
    const answer = await this.run([...this.host(socket), 'inspect', '-f', '{{.State.Running}}', source.container!]);
    if (answer.code !== 0) return failure('container-missing');
    const running = answer.stdout.toString('utf8').trim() === 'true';
    return { reader: running ? this.exec(socket, source.container!) : this.copy(socket, source.container!), running };
  }

  /** A child's stdout as a Stream; the child is tracked by `run` (if any) so a stop kills it. */
  private stream(args: string[], run?: Run): Stream {
    const child = spawn(this.deps.docker, args, { env: this.env, stdio: ['ignore', 'pipe', 'ignore'] });
    run?.children.add(child);
    const ended = new Promise<boolean>(resolve => {
      child.once('error', () => resolve(false));
      child.once('close', code => { run?.children.delete(child); resolve(code === 0); });
    });
    // A reader stopped early leaves unread bytes in its pipe: destroying it lets the child's 'close' come.
    const stop = () => {
      child.stdout!.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    };
    return { chunks: child.stdout!, stop, ended };
  }

  private exec(socket: string, container: string): SourceAccess {
    const base = [...this.host(socket), 'exec', container];
    return {
      describe: async path => {
        const stated = await this.run([...base, 'stat', '-c', '%s %Y', '--', path]);
        const match = /^(\d+) (\d+)$/.exec(stated.stdout.toString('utf8').trim());
        if (stated.code !== 0 || !match) return undefined;
        const sha = (await this.run([...base, 'head', '-c', '64', '--', `${path}.sha256`])).stdout.toString('utf8');
        return { size: Number(match[1]), mtime: Number(match[2]) * 1000, ...(shaPattern.test(sha) && { sha256: sha }) };
      },
      head: async (path, bytes) => (await this.run([...base, 'head', '-c', String(bytes), '--', path])).stdout,
      open: (path, offset, run) => this.stream([...base, 'tail', '-c', `+${offset + 1}`, '--', path], run),
    };
  }

  /** A stopped container: docker cp streams the file as a one-member tar; resuming reads past the bytes B has. */
  private copy(socket: string, container: string): SourceAccess {
    const cp = (path: string) => [...this.host(socket), 'cp', `${container}:${path}`, '-'];
    const read = async (path: string, limit: number) => {
      const stream = this.stream(cp(path));
      let file: { size: number; mtime: number } | undefined;
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of tarFile(stream.chunks, 0, header => { file = header; })) {
          chunks.push(chunk);
          size += chunk.length;
          if (size >= limit) break;
        }
      } catch { /* a missing file ends the stream */ }
      stream.stop();
      await stream.ended;
      return file && { file, bytes: Buffer.concat(chunks).subarray(0, limit) };
    };
    return {
      describe: async path => {
        let file: { size: number; mtime: number } | undefined;
        const stream = this.stream(cp(path));
        try {
          for await (const _chunk of tarFile(stream.chunks, 0, header => { file = header; })) break;
        } catch { /* missing */ }
        stream.stop();
        await stream.ended;
        if (!file) return undefined;
        const sha = (await read(`${path}.sha256`, 64))?.bytes.toString('utf8') ?? '';
        return { size: file.size, mtime: file.mtime * 1000, ...(shaPattern.test(sha) && { sha256: sha }) };
      },
      head: async (path, bytes) => (await read(path, bytes))?.bytes ?? Buffer.alloc(0),
      open: (path, offset, run) => {
        const stream = this.stream(cp(path), run);
        return { ...stream, chunks: tarFile(stream.chunks, offset) };
      },
    };
  }

  /** This Mac's own files (a bare-metal pf's package). */
  private files(): SourceAccess {
    return {
      describe: async path => {
        const info = await stat(path).catch(() => undefined);
        if (!info?.isFile()) return undefined;
        const sha = (await readFile(`${path}.sha256`).catch(() => Buffer.alloc(0))).subarray(0, 64).toString('utf8');
        return { size: info.size, mtime: Math.floor(info.mtimeMs / 1000) * 1000, ...(shaPattern.test(sha) && { sha256: sha }) };
      },
      head: async (path, bytes) => {
        const file = await open(path, 'r');
        try {
          const buffer = Buffer.alloc(bytes);
          const { bytesRead } = await file.read(buffer, 0, bytes, 0);
          return buffer.subarray(0, bytesRead);
        } finally { await file.close(); }
      },
      open: (path, offset) => {
        const input = createReadStream(path, { start: offset });
        const ended = new Promise<boolean>(resolve => {
          input.once('error', () => resolve(false));
          input.once('close', () => resolve(input.readableEnded));
        });
        return { chunks: input, stop: () => input.destroy(), ended };
      },
    };
  }

  /**
   * Starts moving mac-local job `id`'s package (or attaches to its pump): the page's source must be the job's own and
   * B must be waiting for bytes.
   */
  async pump(input: unknown): Promise<MigrationResult> {
    if (!isRecord(input) || typeof input.jobId !== 'string' || !jobId.test(input.jobId)) return refuse();
    const id = input.jobId;
    const source = this.sourceOf(input, true);
    if (this.runs.has(id)) return { ok: true };
    const answer = await this.deps.jobs.get(id);
    if (!answer.ok) return answer;
    const job = isRecord(answer.body) ? answer.body.job : undefined;
    const theirs = isRecord(job) && isRecord(job.source) ? job.source : undefined;
    if (answer.status !== 200 || !pumpJob(job, id) || theirs?.container !== source.container || theirs?.path !== source.path) {
      return failure('state', { status: answer.status, body: answer.body });
    }
    this.start(id, source);
    return { ok: true };
  }

  private start(id: string, source: Source) {
    if (this.runs.has(id)) return;
    const run: Run = { id, source, stopped: false, children: new Set() };
    this.runs.set(id, run);
    run.done = this.loop(run).catch(error => console.error('The migration pump stopped:', (error as Error).message))
      .finally(() => { if (this.runs.get(id) === run) this.runs.delete(id); });
  }

  /** Whether job `id` has a pump now. */
  pumping(id: string): boolean {
    return this.runs.has(id);
  }

  /** Resolves when job `id`'s pump has ended (at once when it has none). */
  async idle(id: string): Promise<void> {
    await this.runs.get(id)?.done;
  }

  private pause(run: Run, ms: number) {
    return new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms);
      run.wake = () => { clearTimeout(timer); resolve(); };
    });
  }

  private stop(run: Run) {
    run.stopped = true;
    for (const child of run.children) if (child.exitCode === null) child.kill('SIGTERM');
    run.wake?.();
  }

  private async loop(run: Run) {
    const { jobs } = this.deps;
    let attempt = 0;
    while (!run.stopped && this.deps.localRunning()) {
      const answer = await jobs.get(run.id);
      if (run.stopped) return;
      if (answer.ok) {
        // Gone, or no longer waiting for this Mac's bytes (done, cancelled, failed): this pump is over.
        if (answer.status === 404) return;
        if (answer.status === 200) {
          const job = pumpJob(isRecord(answer.body) ? answer.body.job : undefined, run.id);
          if (!job) return;
          if (job.received === job.size) {
            const told = await jobs.pumped(run.id, job.size);
            if (told.ok && told.status === 200) return;
          } else if (job.received < job.size) {
            const moved = await this.transfer(run, job);
            if (moved === 'changed') {
              console.error('A migration source changed size during the transfer; the pump stopped.');
              return;
            }
            if (moved === 'moved') {
              attempt = 0;
              continue;
            }
          } else return;
        }
      }
      await this.pause(run, this.delays[Math.min(attempt++, this.delays.length - 1)]);
    }
  }

  /**
   * One stream from B's offset into the part file. 'moved': bytes went in and the writer ended cleanly (B is asked for
   * the new offset next); 'changed': the source is not the size B expects; 'failed': nothing moved.
   */
  private async transfer(run: Run, job: PumpJob): Promise<'moved' | 'changed' | 'failed'> {
    const access = await this.access(run.source);
    if ('ok' in access || run.stopped) return 'failed';
    const found = await access.reader.describe(run.source.path);
    if (!found || run.stopped) return 'failed';
    if (found.size !== job.size) return 'changed';
    const writer = spawn(this.deps.docker, [...this.deps.kiri, 'exec', '-i', '--user', '0:0', this.deps.kiriContainer, 'sh', '-c', 'cat >> "$1"', '_', job.partPath], {
      env: this.env, stdio: ['pipe', 'ignore', 'ignore'],
    });
    run.children.add(writer);
    const written = new Promise<number | null>(resolve => {
      writer.once('error', () => resolve(null));
      writer.once('close', code => resolve(code));
    });
    writer.stdin!.on('error', () => { /* the writer ended first */ });
    const stream = access.reader.open(run.source.path, job.received, run);
    const want = job.size - job.received;
    let sent = 0;
    let writerEnded = false;
    void written.then(() => { writerEnded = true; });
    try {
      for await (const chunk of stream.chunks) {
        if (run.stopped || writerEnded) break;
        const part = sent + chunk.length > want ? chunk.subarray(0, want - sent) : chunk;
        sent += part.length;
        if (!writer.stdin!.write(part)) await Promise.race([once(writer.stdin!, 'drain'), written]);
        if (sent >= want) break;
      }
    } catch { /* the reader failed: what went in counts */ }
    stream.stop();
    writer.stdin!.end();
    const code = await written;
    await stream.ended;
    run.children.delete(writer);
    return sent > 0 && code === 0 && !run.stopped ? 'moved' : 'failed';
  }

  /** Stops job `id`'s pump, waits for it, then asks this Mac's host to cancel the job. */
  async cancel(id: unknown): Promise<MigrationRelayResult> {
    if (typeof id !== 'string' || !jobId.test(id)) return refuse();
    const run = this.runs.get(id);
    if (run) {
      this.stop(run);
      await run.done;
    }
    return this.deps.jobs.cancel(id);
  }

  /** Quitting: every pump stops at once (each job resumes when the app runs again). */
  stopAll() {
    for (const run of this.runs.values()) this.stop(run);
  }

  /** The engine on which `container` is, by its full id. */
  private async engineOf(container: string): Promise<LocalEngineId | undefined> {
    for (const id of ENGINE_IDS) {
      const socket = await this.socketOf(id);
      if (!socket) continue;
      const answer = await this.run([...this.host(socket), 'inspect', '-f', '{{.Id}}', container], 5_000);
      if (answer.code === 0 && answer.stdout.toString('utf8').trim() === container) return id;
    }
    return undefined;
  }

  /**
   * Resumes every mac-local job of this Mac's host still waiting for bytes; resolves false when the host's list could
   * not be read (the caller tries again later).
   */
  async resumeAll(): Promise<boolean> {
    const answer = await this.deps.jobs.list();
    const jobs = answer.ok && answer.status === 200 && isRecord(answer.body) ? answer.body.jobs : undefined;
    if (!Array.isArray(jobs)) return false;
    for (const job of jobs) {
      if (!isRecord(job) || typeof job.id !== 'string' || !jobId.test(job.id) || this.runs.has(job.id) || !pumpJob(job, job.id)) continue;
      const source = job.source as Record<string, unknown>;
      if (!packagePath(source.path)) continue;
      if (source.container === undefined) {
        this.start(job.id, { engine: 'mac', path: source.path });
        continue;
      }
      if (typeof source.container !== 'string' || !CONTAINER_ID.test(source.container)) continue;
      const engine = await this.engineOf(source.container);
      if (engine) this.start(job.id, { engine, container: source.container, path: source.path });
    }
    return true;
  }
}
