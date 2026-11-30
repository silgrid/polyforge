import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const host = '127.0.0.1';
export const containerPort = '30141';
export const platform = 'linux/arm64';
export const containerName = 'polyforge-kiri-workstation';
export const containerID = /^[a-f0-9]{64}$/;
export const imageID = /^sha256:[a-f0-9]{64}$/;
export const volumeTargets = Object.freeze({ state: '/var/lib/polyforge/station', workspace: '/workspace' });
const baseVolumes = Object.freeze({ state: 'polyforge-kiri-state', workspace: 'polyforge-kiri-workspace' });

export function localVolumes(volumes = baseVolumes) {
  const suffix = typeof volumes?.state === 'string' && /^polyforge-kiri-state(-[a-f0-9]{32})?$/.exec(volumes.state);
  if (!suffix || suffix[0] !== volumes.state || volumes.workspace !== `${baseVolumes.workspace}${suffix[1] ?? ''}`) {
    throw new Error('Expected a pair of Kiri workstation volumes.');
  }
  return { state: volumes.state, workspace: volumes.workspace };
}

async function readSeed(path) {
  let seed;
  try { seed = JSON.parse(await readFile(path, 'utf8')); }
  catch { throw new Error('Cannot read the trusted seed manifest.'); }
  if (seed?.platform !== platform || typeof seed.sha256 !== 'string' || !containerID.test(seed.sha256) ||
      typeof seed.imageId !== 'string' || !imageID.test(seed.imageId)) {
    throw new Error('The trusted seed manifest must pin a SHA-256 archive and a linux/arm64 image ID.');
  }
  return seed;
}

async function stageSeed(archive, staged, expected) {
  const source = await open(archive, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await source.stat()).isFile()) throw new Error('The seed archive must be a regular file.');
    const hash = createHash('sha256');
    await pipeline(source.createReadStream({ autoClose: false }), async function* (chunks) {
      for await (const chunk of chunks) {
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(staged, { mode: 0o600, flags: 'wx' }));
    if (hash.digest('hex') !== expected) throw new Error('Seed archive SHA-256 mismatch.');
  } finally {
    await source.close();
  }
}

export function dockerClient(dockerPath = 'docker') {
  if (dockerPath !== 'docker' && !isAbsolute(dockerPath)) throw new Error('Expected an absolute Docker CLI path.');
  const env = { ...process.env };
  for (const key of ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY',
    'DOCKER_API_VERSION', 'DOCKER_DEFAULT_PLATFORM', 'PF_STATION_PASSWORD']) delete env[key];
  return async (args, password, timeout = args[0] === 'load' ? 300_000 : 30_000) => {
    try {
      const { stdout } = await exec(dockerPath, ['--context', 'kiri', ...args], {
        env: password === undefined ? env : { ...env, PF_STATION_PASSWORD: password },
        timeout,
      });
      return stdout.trim();
    } catch {
      // Docker diagnostics may echo arguments, environment or container configuration.
      throw new Error(`docker --context kiri ${args[0]} failed.`);
    }
  };
}

export async function verifyContext(docker, expectedEndpoint) {
  const endpoint = await docker(['context', 'inspect', 'kiri', '--format', '{{.Endpoints.docker.Host}}']);
  if (!/^unix:\/\/\/[^\r\n]+$/.test(endpoint) || (expectedEndpoint !== undefined && endpoint !== expectedEndpoint)) {
    throw new Error('The kiri context must use the expected local Unix socket.');
  }
}

export function verifyPublish(ports, port) {
  const key = `${containerPort}/tcp`;
  const bindings = ports?.[key];
  // An image may declare other ports. Only this port may have an active host binding.
  if (!Array.isArray(bindings) || bindings.length !== 1 ||
      bindings[0]?.HostIp !== host || bindings[0]?.HostPort !== String(port) ||
      Object.entries(ports).some(([name, binding]) =>
        name !== key && binding !== null && !(Array.isArray(binding) && binding.length === 0))) {
    throw new Error('Kiri did not report the requested loopback-only port mapping.');
  }
}

function webAuthReady(origin, timeoutMs) {
  return new Promise(resolve => {
    const req = get(new URL('/api/web-auth', origin), {
      agent: false,
      signal: AbortSignal.timeout(timeoutMs),
    }, async res => {
      let body = '';
      try {
        if (res.statusCode !== 200) return resolve(false);
        for await (const chunk of res) {
          body += chunk;
          if (body.length > 1024) return resolve(false);
        }
        const result = JSON.parse(body);
        resolve(result?.enabled === true && result?.authenticated === false);
      } catch {
        resolve(false);
      } finally {
        res.destroy();
      }
    });
    req.on('error', () => resolve(false));
  });
}

async function waitReady(origin, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  let remaining = Math.ceil(deadline - performance.now());
  while (remaining > 0) {
    if (await webAuthReady(origin, Math.min(1000, remaining))) return;
    await delay(Math.max(0, Math.min(250, deadline - performance.now())));
    remaining = Math.ceil(deadline - performance.now());
  }
  throw new Error('The workstation did not become healthy on its loopback port.');
}

export function localOrigin(port, password) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Port must be between 1024 and 65535.');
  if (typeof password !== 'string' || !password.trim() || password.length > 4096 || password.includes('\0')) {
    throw new Error('Set PF_STATION_PASSWORD to a valid workstation password.');
  }
  return `http://${host}:${port}`;
}

export async function verifyImage(docker, id) {
  const image = await docker(['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', id]);
  if (image !== `${id} ${platform}`) throw new Error('The loaded image ID or platform does not match the seed manifest.');
}

export async function prepareImage(docker, manifest, archive, endpoint) {
  const seed = await readSeed(manifest);
  const dir = await mkdtemp(join(tmpdir(), 'polyforge-kiri-'));
  try {
    const staged = join(dir, 'seed.tar');
    await stageSeed(archive, staged, seed.sha256);
    await verifyContext(docker, endpoint);
    await docker(['load', '--input', staged]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  await verifyImage(docker, seed.imageId);
  return seed.imageId;
}

export async function verifyVolume(docker, name, labels = {}) {
  const volume = JSON.parse(await docker(['volume', 'inspect', '--format', '{{json .}}', name]));
  if (volume?.Name !== name || volume.Driver !== 'local' || volume.Scope !== 'local' ||
      Object.keys(volume.Options ?? {}).length || Object.entries(labels).some(([key, value]) => volume.Labels?.[key] !== value)) {
    throw new Error('Expected a plain local Docker volume.');
  }
}

export async function runLocal(docker, { imageId, origin, port, password, volumes, label, reuseVolumes = false }) {
  const container = await docker(['run', '--detach', '--rm', '--init', '--name', containerName,
    '--platform', platform, '--pull', 'never', '--publish', `${host}:${port}:${containerPort}/tcp`,
    ...Object.entries(volumeTargets).flatMap(([key, target]) => [
      '--mount', `type=volume,src=${volumes[key]},dst=${target}${reuseVolumes ? ',volume-nocopy' : ''}`,
    ]),
    ...(label ? ['--label', label] : []),
    '--env', `PF_STATION_ORIGIN=${origin}`, '--env', 'PF_STATION_PASSWORD', imageId], password);
  if (!containerID.test(container)) throw new Error('Kiri did not return a container ID.');
  return container;
}

export async function checkLocal(docker, container, origin, port, healthTimeoutMs) {
  const ports = await docker(['container', 'inspect', '--format', '{{json .NetworkSettings.Ports}}', container]);
  verifyPublish(JSON.parse(ports), port);
  await waitReady(origin, healthTimeoutMs);
}

export async function startLocal({ manifest, archive, password, port = 30143, healthTimeoutMs = 30_000, volumes, dockerPath, endpoint }) {
  const origin = localOrigin(port, password);
  const reuseVolumes = volumes !== undefined;
  volumes = localVolumes(volumes);
  const docker = dockerClient(dockerPath);
  const imageId = await prepareImage(docker, manifest, archive, endpoint);
  if (reuseVolumes) {
    for (const name of Object.values(volumes)) await verifyVolume(docker, name);
  }
  const container = await runLocal(docker, { imageId, origin, port, password, volumes, reuseVolumes });
  try {
    await checkLocal(docker, container, origin, port, healthTimeoutMs);
  } catch (error) {
    try { await docker(['container', 'stop', container]); }
    catch { process.stderr.write('Could not stop the new Kiri container. Check its status in the kiri context.\n'); }
    throw error;
  }
  return { container, origin, url: `${origin}/app/` };
}

if (import.meta.main) {
  const [manifest, archive, port, ...extra] = process.argv.slice(2);
  const password = process.env.PF_STATION_PASSWORD;
  delete process.env.PF_STATION_PASSWORD;
  try {
    if (!manifest || !archive || extra.length || (port !== undefined && !/^\d{4,5}$/.test(port))) {
      throw new Error('Usage: node start.mjs TRUSTED_MANIFEST SEED_ARCHIVE [PORT]');
    }
    const result = await startLocal({ manifest, archive, password, port: port === undefined ? undefined : Number(port) });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
