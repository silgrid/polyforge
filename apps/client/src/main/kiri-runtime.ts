import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { KIRI_ARCHIVE as archiveName, KIRI_VERSION as runtimeVersion } from './kiri-pin.mjs';
import type { Docker } from './local-data.ts';

const execute = promisify(execFile);
const appName = 'Kiri.app';
const engine = 'Contents/MacOS/kiri';
const cli = 'Contents/Resources/bin/docker';
// Designated requirement from the official ARM64 Kiri 0.3.0 release.
const requirement = '=identifier "dev.kiri.app" and anchor apple generic and ' +
  'certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and ' +
  'certificate leaf[subject.OU] = "Z44N5GDT9Q"';

export const runtimeFiles = ['runtime.json', archiveName];

async function verifyApp(bundle: string, signal: AbortSignal) {
  if (!(await lstat(bundle)).isDirectory()) throw new Error('Expected a Kiri app bundle.');
  await access(join(bundle, engine), constants.X_OK);
  await access(join(bundle, cli), constants.X_OK);
  await execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle], { signal, timeout: 120_000 });
  await execute('/usr/bin/codesign', ['--verify', '-R', requirement, bundle], { signal, timeout: 30_000 });
}

async function installRuntime(resources: string, userData: string, signal: AbortSignal) {
  const root = join(userData, 'kiri-runtime');
  await mkdir(root, { mode: 0o700, recursive: true });
  if (!(await lstat(root)).isDirectory()) throw new Error('Expected a private Kiri runtime directory.');
  const bundle = join(root, appName);
  if (await lstat(bundle).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  })) {
    await verifyApp(bundle, signal);
    return bundle;
  }

  const manifest = JSON.parse(await readFile(join(resources, 'runtime.json'), 'utf8'));
  if (manifest?.version !== runtimeVersion || manifest.archive !== archiveName ||
      typeof manifest.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.sha256)) {
    throw new Error('Invalid Kiri runtime manifest.');
  }
  const stage = await mkdtemp(join(root, '.install-'));
  try {
    const archive = join(stage, archiveName);
    const input = await open(join(resources, archiveName), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await input.stat()).isFile()) throw new Error('Expected a Kiri runtime archive.');
      const hash = createHash('sha256');
      await pipeline(input.createReadStream({ autoClose: false }), async function* (chunks) {
        for await (const bytes of chunks) {
          hash.update(bytes);
          yield bytes;
        }
      }, createWriteStream(archive, { mode: 0o600, flags: 'wx' }), { signal });
      if (hash.digest('hex') !== manifest.sha256) throw new Error('Invalid Kiri runtime archive hash.');
    } finally {
      await input.close();
    }
    const extracted = join(stage, 'extracted');
    await mkdir(extracted, { mode: 0o700 });
    // Use macOS tar to preserve the signed bundle, including symlinks and sparse guest files.
    await execute('/usr/bin/tar', ['-xzf', archive, '-C', extracted], { signal, timeout: 180_000 });
    const entries = await readdir(extracted);
    if (!entries.includes(appName) || entries.some(name => name !== appName && name !== `._${appName}`)) {
      throw new Error('Unexpected Kiri archive layout.');
    }
    const staged = join(extracted, appName);
    await verifyApp(staged, signal);
    signal.throwIfAborted();
    await rename(staged, bundle);
    return bundle;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export type Runtime = { dockerPath: string; endpoint: string };

/** The bundled CLI's `docker --context kiri ARGS` with `env`: trimmed stdout; 30 s unless `timeout` says otherwise. */
export function kiriDocker(dockerPath: string, env: NodeJS.ProcessEnv): Docker {
  return async (args, { signal, timeout = 30_000 } = {}) => (await execute(dockerPath, ['--context', 'kiri', ...args], {
    env, signal, timeout, maxBuffer: 8192,
  })).stdout.trim();
}

/** The bundled kiri executable; the daemon it spawns runs as `<this path> daemon`. */
export function bundledEngine(userData: string) {
  return join(userData, 'kiri-runtime', appName, engine);
}

/**
 * What the Kiri VM runs with now: `docker info` NCPU (the VM's CPUs) and MemTotal (the guest's, in MiB; 0 while the
 * VM sleeps). Undefined when Kiri does not answer.
 */
export async function engineResources(runtime: Runtime, env: NodeJS.ProcessEnv,
  signal?: AbortSignal): Promise<{ cpus: number; memoryMiB: number } | undefined> {
  try {
    const info = await kiriDocker(runtime.dockerPath, env)(['info', '--format', '{{.NCPU}} {{.MemTotal}}'], { signal, timeout: 10_000 });
    const match = /^(\d+) (\d+)$/.exec(info);
    if (!match || Number(match[1]) < 1) return undefined;
    return { cpus: Number(match[1]), memoryMiB: Math.floor(Number(match[2]) / (1024 * 1024)) };
  } catch { return undefined; }
}

export async function readyRuntime(resources: string, userData: string, home: string,
  env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<Runtime> {
  const bundle = await installRuntime(resources, userData, signal);
  const dockerPath = join(bundle, cli);
  const endpoint = `unix://${join(home, '.kiri/run/docker.sock')}`;
  const wait = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  const docker = (args: string[]) => kiriDocker(dockerPath, env)(args, { signal: wait, timeout: 3_000 });
  const inspectContext = () => docker(['context', 'inspect', 'kiri', '--format', '{{.Endpoints.docker.Host}}']);
  let address = await inspectContext().catch(() => undefined);
  if (address === undefined) {
    wait.throwIfAborted();
    await docker(['context', 'create', 'kiri', '--docker', `host=${endpoint}`]).catch(() => {
      // Another Kiri instance may have created the context. Verify what is there before use.
    });
    address = await inspectContext();
  }
  if (address !== endpoint) throw new Error('The kiri Docker context points to an unexpected endpoint.');

  // Kiri 0.3.0's engine start reuses or starts the daemon and wakes a stopped VM without opening the UI.
  await execute(join(bundle, engine), ['engine', 'start'], { env, signal: wait, maxBuffer: 8192 });
  for (;;) {
    if (await inspectContext() !== endpoint) throw new Error('The kiri Docker context points to an unexpected endpoint.');
    if (await docker(['version', '--format', '{{.Server.Version}}']).catch(() => '')) return { dockerPath, endpoint };
    await delay(350, undefined, { signal: wait });
  }
}
