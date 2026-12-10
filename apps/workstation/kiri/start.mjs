import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { mkdtemp, open, readFile, rename, rm } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createZstdDecompress } from 'node:zlib';

const host = '127.0.0.1';
export const containerPort = '30141';
const platform = 'linux/arm64';
const containerName = 'polyforge-kiri-workstation';
const containerID = /^[a-f0-9]{64}$/;
const imageID = /^sha256:[a-f0-9]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// The Bundle's version rule (workstation/boot/CONTRACT.md §I1.3).
const versionPattern = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
// The host's two named volumes, created by the first run and kept across every later one.
const volumes = Object.freeze({ state: 'polyforge-kiri-state', workspace: 'polyforge-kiri-workspace' });
const volumeTargets = Object.freeze({ state: '/var/lib/polyforge/station', workspace: '/workspace' });
// Stage 0 in the image (workstation/boot/CONTRACT.md §I1.1), an executable.
const stage0 = ['/opt/polyforge/bootstrap/bootloader'];
const entrypoint = '/opt/polyforge/bootstrap/enter-station.sh';
// The Mac's host user is root (dev.31), as an SSH-installed Linux host's (README 主机用户): the container runs
// privileged and is entered as root with PF_STATION_USER=0:0, so enter-station.sh starts the container engine's gate
// (`bootloader engine-gate`, Kiri inside the host) and stays root; IS_SANDBOX=1 lets Claude Code bypass permissions as root.
// HOME is root's own /root, the state volume's home bound there (stateHome): the same directory the image's HOME
// names (/var/lib/polyforge/station/home). The volumes are Kiri's named volumes inside its VM, so nothing on macOS
// becomes root's. The one-shot stage 0 runs (offlineArgs) are root too, not privileged.
const stationUser = '0:0';
// Every host image carries the base image's label (workstation/kiri/base/Containerfile); only those are collected.
const baseLabel = 'ai.silgrid.polyforge.base=1';
const hostLabel = 'ai.silgrid.polyforge.host=1';
const maxArchive = 2 * 1024 ** 3;
const maxRaw = 8 * 1024 ** 3;
/**
 * Transition (plan-v2 §3.4): the linux/arm64 seed images the Mac apps of dev.5–dev.25 loaded, newest first (their
 * seed-manifest.json). They carry no base label: a volume from before host-image.json existed names its previous image
 * from this list, and image collection removes them. Delete with the old server's retirement (plan-v2 §3.4).
 */
export const legacyImages = Object.freeze([
  'sha256:a9fec466fed897ad73cace6c050872e2eb286b664d04c2e534115a2c4f873678', // dev.25
  'sha256:75c754b2af8b2d7b30892c7d2b9f306c38f8b7bcc84badafa196cab95809a0a2', // dev.24
  'sha256:aede1aecceba08a654f15063eed8b41d29bba33169987ec679de35656e94fe15', // dev.22
  'sha256:aa14f50e66d224d1867f13d054c0a9b3a11093b8c5fe3fc39eac2684fa4d531d', // dev.21
  'sha256:6ebb95490161c08ae4c578fa874ea8baf26530d36597d079c587703285cea897', // dev.19
  'sha256:ebe55a0b9117c72059730455f9b648fa3b1528c48d49d42f9905e78e23b49e94', // dev.16
  'sha256:bc3c14a82e63dcad94cd3af2cd76252a64f7e40d6a3e1807b61f085f4027043d', // dev.15
  'sha256:c80a3eefe34e5dd283b5739a42e89d2e0b10b8e333aa9793f762d9fb416ab3aa', // dev.14
  'sha256:e1051c978892c849eb9d0394c70399f80c9540445b3d838e9f253c0fa1366ee5', // dev.5
]);

// `stage0` (the image's stage 0 version, boot/CONTRACT.md 附录 B1) is optional: export-base.mjs writes it from the
// image's label for seedless images.
const baseKeys = ['schema', 'platform', 'version', 'level', 'imageId', 'sha256', 'size', 'rawSize'];
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => isObject(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const positive = (value, max) => Number.isSafeInteger(value) && value > 0 && value <= max;

/** The app's trusted base.json (export-base.mjs): the image ID and the size and SHA-256 of its `.tar.zst`. */
export async function readBase(path) {
  let base;
  try { base = JSON.parse(await readFile(path, 'utf8')); }
  catch { throw new Error('Cannot read the trusted base manifest.'); }
  if (!exactKeys(base, Object.hasOwn(base ?? {}, 'stage0') ? [...baseKeys, 'stage0'] : baseKeys) ||
      (Object.hasOwn(base, 'stage0') && !positive(base.stage0, 1000)) || base.schema !== 1 || base.platform !== platform ||
      typeof base.version !== 'string' || base.version.length > 128 || !versionPattern.test(base.version) ||
      !positive(base.level, 1_000_000) || typeof base.imageId !== 'string' || !imageID.test(base.imageId) ||
      typeof base.sha256 !== 'string' || !containerID.test(base.sha256) ||
      !positive(base.size, maxArchive) || !positive(base.rawSize, maxRaw)) {
    throw new Error('The trusted base manifest must pin a linux/arm64 image ID and its archive.');
  }
  return base;
}

/**
 * Copies the zstd archive into `staged` as a plain `docker save` tar, hashing the compressed bytes on the way; the
 * caller loads it only when the SHA-256 and both sizes matched.
 */
async function stageBase(archive, staged, base) {
  const source = await open(archive, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await source.stat();
    if (!info.isFile()) throw new Error('The base archive must be a regular file.');
    if (info.size !== base.size) throw new Error('Base archive size mismatch.');
    const hash = createHash('sha256');
    let raw = 0;
    await pipeline(source.createReadStream({ autoClose: false }), async function* (chunks) {
      for await (const chunk of chunks) {
        hash.update(chunk);
        yield chunk;
      }
    }, createZstdDecompress(), async function* (chunks) {
      for await (const chunk of chunks) {
        raw += chunk.length;
        if (raw > base.rawSize) throw new Error('Base archive expands beyond its pinned size.');
        yield chunk;
      }
    }, createWriteStream(staged, { mode: 0o600, flags: 'wx' }));
    if (hash.digest('hex') !== base.sha256) throw new Error('Base archive SHA-256 mismatch.');
    if (raw !== base.rawSize) throw new Error('Base archive expands to another size.');
  } catch (error) {
    if (error instanceof Error && /^Base archive|^The base archive/.test(error.message)) throw error;
    throw new Error('Cannot read the base archive.');
  } finally {
    await source.close();
  }
}

// The container's values that never ride argv: `docker run --env NAME` reads each from the Docker CLI's environment.
const stationKeys = ['PF_STATION_PASSWORD', 'PF_STATION_OWNER_LOGIN', 'PF_STATION_OWNER_NAME', 'PF_STATION_AIHUB_DEFAULT', 'PF_STATION_DEV'];

const ownerText = value => typeof value === 'string' && /\S/.test(value) && !/\p{Cc}/u.test(value) &&
  Buffer.byteLength(value) <= 256 ? value : undefined;

/**
 * The station environment of `docker run`: the password; the host owner (login and full name) the built-in AIHub
 * names its administrator after; PF_STATION_AIHUB_DEFAULT=on when the hub should start before it was ever switched;
 * PF_STATION_DEV=1 for a 开发版 app's host, which the station reads on its first start only (service/host-info.ts).
 */
export function stationEnv(password, owner, aihubDefault, dev) {
  const login = ownerText(owner?.login);
  const name = ownerText(owner?.name);
  return { PF_STATION_PASSWORD: password, ...(login && { PF_STATION_OWNER_LOGIN: login }),
    ...(name && { PF_STATION_OWNER_NAME: name }), ...(aihubDefault === true && { PF_STATION_AIHUB_DEFAULT: 'on' }),
    ...(dev === true && { PF_STATION_DEV: '1' }) };
}

/**
 * `docker --context kiri ARGS`: trimmed stdout, or a fixed error naming the subcommand (Docker diagnostics may echo
 * arguments, environment or container configuration). `docker.result(args, timeout)` resolves `{ code, stdout }` for a
 * command whose exit code matters (stage 0's one-shot commands).
 */
function dockerClient(dockerPath = 'docker') {
  if (dockerPath !== 'docker' && !isAbsolute(dockerPath)) throw new Error('Expected an absolute Docker CLI path.');
  const env = { ...process.env };
  for (const key of ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY',
    'DOCKER_API_VERSION', 'DOCKER_DEFAULT_PLATFORM', ...stationKeys]) delete env[key];
  const call = (args, station, timeout) => new Promise(resolve => {
    execFile(dockerPath, ['--context', 'kiri', ...args], {
      env: station === undefined ? env : { ...env, ...station }, timeout, maxBuffer: 1024 * 1024,
    }, (error, stdout) => resolve({ error, code: error ? error.code : 0, stdout: String(stdout ?? '').trim() }));
  });
  const docker = async (args, station, timeout = args[0] === 'load' ? 600_000 : 30_000) => {
    const { error, stdout } = await call(args, station, timeout);
    if (error) throw new Error(`docker --context kiri ${args[0]} failed.`);
    return stdout;
  };
  docker.result = async (args, timeout) => {
    const { code, stdout } = await call(args, undefined, timeout);
    if (!Number.isInteger(code)) throw new Error(`docker --context kiri ${args[0]} failed.`);
    return { code, stdout };
  };
  return docker;
}

async function verifyContext(docker, expectedEndpoint) {
  const endpoint = await docker(['context', 'inspect', 'kiri', '--format', '{{.Endpoints.docker.Host}}']);
  if (!/^unix:\/\/\/[^\r\n]+$/.test(endpoint) || (expectedEndpoint !== undefined && endpoint !== expectedEndpoint)) {
    throw new Error('The kiri context must use the expected local Unix socket.');
  }
}

function verifyPublish(ports, port) {
  const key = `${containerPort}/tcp`;
  const bindings = ports?.[key];
  const published = Array.isArray(bindings) ? bindings.map(binding => `${binding?.HostIp} ${binding?.HostPort}`).sort() : [];
  // An image may declare other ports. Only this port may have active host bindings: the host's and its preview port.
  if (!Array.isArray(bindings) || bindings.length !== 2 ||
      published.join('\n') !== [`${host} ${port}`, `${host} ${previewPort(port)}`].sort().join('\n') ||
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

/**
 * The host's preview origin's port (PF_STATION_PREVIEW_ORIGIN, the 网页 tab's dev pages: workstation/service
 * origins.ts): the next one, published to the same container port, where the station tells it by its Host.
 */
const previewPort = port => port + 1;

function localOrigin(port, password) {
  if (!Number.isInteger(port) || port < 1024 || port > 65534) throw new Error('Port must be between 1024 and 65534.');
  if (typeof password !== 'string' || !password.trim() || password.length > 4096 || password.includes('\0')) {
    throw new Error('Set PF_STATION_PASSWORD to a valid workstation password.');
  }
  return `http://${host}:${port}`;
}

/** Whether Kiri has image `id` for linux/arm64. Only the ID is trusted: Kiri's tags are never read. */
async function hasImage(docker, id) {
  try {
    return await docker(['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', id]) === `${id} ${platform}`;
  } catch {
    return false;
  }
}

/** Loads the app's base image unless Kiri already has its ID (plan-v2 §3.1 step 2). Resolves whether it loaded. */
async function prepareImage(docker, base, archive) {
  if (await hasImage(docker, base.imageId)) return false;
  const dir = await mkdtemp(join(tmpdir(), 'polyforge-kiri-'));
  try {
    const staged = join(dir, 'base.tar');
    await stageBase(archive, staged, base);
    await docker(['load', '--input', staged]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  if (!await hasImage(docker, base.imageId)) throw new Error('The loaded image ID or platform does not match the base manifest.');
  return true;
}

// ---- host-image.json: which image runs this Mac's volumes (I5) ----

const hostImageKeys = ['schema', 'current', 'previous', 'trial', 'rejected'];
const emptyHostImage = () => ({ schema: 1, current: null, previous: null, trial: null, rejected: null });
const optionalImage = value => value === null || (typeof value === 'string' && imageID.test(value));
const bundleRef = value => exactKeys(value, ['version', 'id']) && typeof value.version === 'string' &&
  value.version.length <= 128 && versionPattern.test(value.version) && typeof value.id === 'string' && uuid.test(value.id);

function validHostImage(value) {
  return exactKeys(value, hostImageKeys) && value.schema === 1 && optionalImage(value.current) &&
    optionalImage(value.previous) && optionalImage(value.rejected) &&
    (value.trial === null || (exactKeys(value.trial, ['image', 'bundleBefore', 'startedAt']) &&
      typeof value.trial.image === 'string' && imageID.test(value.trial.image) &&
      (value.trial.bundleBefore === null || bundleRef(value.trial.bundleBefore)) &&
      typeof value.trial.startedAt === 'string' && value.trial.startedAt.length <= 64));
}

/** host-image.json, or null when it is missing or unreadable (then nothing is known about earlier images). */
async function readHostImage(path) {
  let text;
  try { text = await readFile(path, 'utf8'); }
  catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error('Cannot read host-image.json.');
  }
  try {
    const value = JSON.parse(text);
    return validHostImage(value) ? value : null;
  } catch {
    return null;
  }
}

/** Crash-safe replace: a private temporary file in the same directory, fsync, rename, fsync the directory. */
async function writeHostImage(path, value) {
  const dir = dirname(path);
  const temporary = join(dir, `.${basename(path)}-${randomUUID()}`);
  let file;
  try {
    file = await open(temporary, 'wx', 0o600);
    await file.writeFile(`${JSON.stringify(value)}\n`);
    await file.sync();
    await file.close();
    file = undefined;
    await rename(temporary, path);
    const directory = await open(dir, 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  } catch {
    await file?.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
    throw new Error('Cannot write host-image.json.');
  }
}

// ---- stage 0 in a one-shot container and in the running one (workstation/boot/CONTRACT.md §I1.18) ----

/**
 * `docker run --rm --network none` of `image` with the state volume only, running stage 0 with `args` as the host user
 * (the volume holds root's 0600 files).
 */
export function offlineArgs(image, args) {
  return ['run', '--rm', '--network', 'none', '--init', '--user', stationUser, '--platform', platform, '--pull', 'never',
    '--mount', `type=volume,src=${volumes.state},dst=${volumeTargets.state}`,
    '--env', `PF_STATION_USER=${stationUser}`, '--entrypoint', entrypoint, image, ...stage0, ...args];
}

const lastLine = text => text.split('\n').filter(Boolean).at(-1) ?? '';

function parseStatus(stdout) {
  try {
    const status = JSON.parse(lastLine(stdout));
    if (!isObject(status) || status.abi !== 1 || typeof status.state !== 'string') return null;
    return status;
  } catch {
    return null;
  }
}

/**
 * Stage 0's status of the state volume, read by `image` in a one-shot container: `{ live, current }` with `current` =
 * `selection.current` (null for a new volume); null when unknown (no answer, or not stage 0's).
 */
async function offlineStatus(docker, image) {
  try {
    const { code, stdout } = await docker.result(offlineArgs(image, ['status']), 120_000);
    const status = code === 0 ? parseStatus(stdout) : null;
    if (!status) return null;
    const current = status.selection?.current;
    return { live: status.live === true, current: bundleRef(current) ? { version: current.version, id: current.id } : null };
  } catch {
    return null;
  }
}

/** The offline revert (CONTRACT §I1.18.3): `reverted` (exit 0), `refused` (3), `failed` (5) or `error`. */
async function offlineRevert(docker, image, from, to) {
  let code, status;
  try {
    const answer = await docker.result(offlineArgs(image, ['revert', '--expect-current', from.id, '--to', to.id]), 1_900_000);
    code = answer.code;
    status = JSON.parse(lastLine(answer.stdout))?.status;
  } catch { return 'error'; }
  const expected = { 0: 'reverted', 3: 'refused', 5: 'failed' }[code];
  return expected && status === expected ? expected : 'error';
}

/** Stage 0's live status in the running container, or null (an image without stage 0, or no answer). */
async function liveStatus(docker, container) {
  try { return parseStatus(await docker(['exec', container, ...stage0, 'status'], undefined, 10_000)); }
  catch { return null; }
}

async function containerRunning(docker, container) {
  try { return await docker(['container', 'inspect', '--format', '{{.State.Running}}', container], undefined, 10_000) === 'true'; }
  catch { return false; }
}

// ---- the volumes become the host user's (dev.31) ----

/**
 * Transition code (dev.31): before dev.31 the Mac's host user was the image's node (1000:1000), so an older volume
 * holds node's files, and root's git refuses a repository another user owns ("dubious ownership"), root's ssh a
 * ~/.ssh/config. Before a new container runs, node's files in both volumes are handed to root once, as
 * install-workstation.sh's hand_station hands station/ to a new host user: the workspace volume first, then the state
 * volume's content, the state volume's own directory last. Its owner 0:0 marks the handover done, so one cut short
 * (the app quit, the Mac lost power) is redone whole on the next start; chown is idempotent. The container engine's
 * data (state/containers/home and lib: image layers keep their own owners) is left alone. Delete after the first
 * formal v0.3.0 tag is released and every Mac that ran an earlier build has started once on dev.31 or later.
 *
 * `sh -c handScript hand STATE WORKSPACE MODE` prints `handed` (exit 0) once the state directory is 0:0; otherwise
 * MODE `check` prints `unhanded` and MODE `hand` hands the files over, then prints `handed` — or `busy`, changing
 * nothing, while a host runs on the volume (its stage 0 holds components/supervisor.lock) or
 * another handover does.
 */
export const handScript = `set -eu
umask 077
state=$1 workspace=$2
if [ "$(stat -c %u:%g "$state")" = 0:0 ]; then echo handed; exit 0; fi
if [ "$3" = check ]; then echo unhanded; exit 0; fi
mkdir -p "$state/components"
exec 9>>"$state/components/supervisor.lock"
flock --nonblock 9 || { echo busy; exit 0; }
find "$workspace" -xdev -uid 1000 -exec chown -h 0:0 {} +
find "$state" -xdev -mindepth 1 \\( -path "$state/containers/home" -o -path "$state/containers/lib" \\) -prune -o -uid 1000 -exec chown -h 0:0 {} +
chown -h 0:0 "$state"
echo handed
`;
// One handover walks both volumes: a large workspace takes minutes; past this the start fails and the next one goes on.
const handTimeoutMs = 1_800_000;

/** `docker run --rm --network none` of `image` as root with both volumes, running handScript in `mode`. */
export function handArgs(image, mode) {
  return ['run', '--rm', '--network', 'none', '--init', '--user', '0:0', '--platform', platform, '--pull', 'never',
    ...Object.entries(volumeTargets).flatMap(([key, target]) => ['--mount', `type=volume,src=${volumes[key]},dst=${target}`]),
    '--entrypoint', '/bin/sh', image, '-c', handScript, 'hand', volumeTargets.state, volumeTargets.workspace, mode];
}

/**
 * Hands the volumes to root unless that is done (handScript). The app shows a line for the stderr line
 * `kiri-start hand-volumes` (client/src/main/local-workstation.ts) and its own sentence for
 * `kiri-start hand-volumes-failed`; a failure throws before the new container runs.
 */
async function handVolumes(docker, image) {
  const run = async (mode, timeout) => {
    try {
      const { code, stdout } = await docker.result(handArgs(image, mode), timeout);
      return code === 0 ? lastLine(stdout) : null;
    } catch { return null; }
  };
  let answer = await run('check', 120_000);
  if (answer === 'unhanded') {
    process.stderr.write('kiri-start hand-volumes\n');
    answer = await run('hand', handTimeoutMs);
  }
  if (answer === 'handed') return;
  process.stderr.write('kiri-start hand-volumes-failed\n');
  throw new Error('Could not hand the volumes to the host user (root); start again to go on with it.');
}

// ---- the container ----

/**
 * The host container is kept (dev.31, as Compose keeps a Linux host's): no --rm; Kiri restarts it unless it was stopped
 * (`--restart unless-stopped`: the app's quit stops it, so it stays stopped; one the app left running, e.g. after a
 * crash, starts again with the engine). Its label `ai.silgrid.polyforge.config` is the SHA-256 of its `docker run`
 * arguments and the station environment's values (password and owner included, so only a digest is shown): a start
 * of the same configuration starts the stopped container or takes over the running one, and any other — another image
 * (a trial, a revert), argument, password or owner — stops and removes it and runs a new one. Finding it running (the
 * Mac app's background mode, or a crash) is said on stderr: `kiri-start adopt` when it is taken over,
 * `kiri-start replace-running` before it is replaced.
 */
const configLabel = 'ai.silgrid.polyforge.config';

// ---- HOME (/root) ----

/**
 * The state volume's `home` in Kiri, which the host container binds to /root (HOME=/root): `volume create` (a no-op
 * when the volume is there), then its `Mountpoint`. Only home goes to /root, never the whole volume (the AIHub's
 * data, the container engine's, the host's components stay out of ~). Not `--mount type=volume,volume-subpath=home`:
 * Kiri accepts that option and ignores it, mounting the whole volume. The bind source must exist (makeHome) or the
 * run fails, never a container with an empty /root.
 */
async function stateHome(docker) {
  await docker(['volume', 'create', volumes.state]);
  const mountpoint = await docker(['volume', 'inspect', '--format', '{{.Mountpoint}}', volumes.state]);
  if (!/^\/[^\0-\x1f,]+$/.test(mountpoint) || `${mountpoint}/`.includes('/../') || mountpoint.endsWith('/')) {
    throw new Error('Kiri did not report the state volume\'s directory.');
  }
  return `${mountpoint}/home`;
}

/** `sh -c homeScript home STATE`: STATE/home made 0700 unless it is there; a symbolic link there exits 3. */
export const homeScript = `set -eu
home=$1/home
if [ -L "$home" ]; then exit 3; fi
[ -d "$home" ] || mkdir -m 0700 "$home"
`;

/** `docker run --rm --network none` of `image` as root with the state volume, running homeScript. */
export function homeArgs(image) {
  return ['run', '--rm', '--network', 'none', '--init', '--user', '0:0', '--platform', platform, '--pull', 'never',
    '--mount', `type=volume,src=${volumes.state},dst=${volumeTargets.state}`,
    '--entrypoint', '/bin/sh', image, '-c', homeScript, 'home', volumeTargets.state];
}

/** Makes the state volume's home before a new host container binds it to /root. */
async function makeHome(docker, image) {
  const { code } = await docker.result(homeArgs(image), 120_000);
  if (code !== 0) throw new Error('Could not make the host\'s HOME in the state volume; start again.');
}

/**
 * The `docker run` arguments of the host container, with its configuration label, and the label's value. Without
 * `home` (the previous image a failed upgrade goes back to, which may be dev.31's: its station takes a HOME outside the
 * state directory for an outdated image and locks its settings) neither HOME=/root nor the /root bind: the image's own
 * HOME is that same directory. PF_STATION_USER=0:0 and IS_SANDBOX stay.
 */
function runArgs({ imageId, origin, port, home }, station) {
  // The label hashes a fixed word for the bind's source: its path (Kiri's directory of the state volume) is read only
  // when a new container is made, so keeping a container needs no `volume inspect`.
  const build = source => ['run', '--detach', '--restart', 'unless-stopped', '--init', '--privileged', '--user', stationUser,
    '--name', containerName, '--label', hostLabel, '--platform', platform, '--pull', 'never',
    '--publish', `${host}:${port}:${containerPort}/tcp`, '--publish', `${host}:${previewPort(port)}:${containerPort}/tcp`,
    ...Object.entries(volumeTargets).flatMap(([key, target]) => ['--mount', `type=volume,src=${volumes[key]},dst=${target}`]),
    ...(source ? ['--mount', `type=bind,src=${source},dst=/root`] : []),
    '--env', `PF_STATION_ORIGIN=${origin}`, '--env', `PF_STATION_PREVIEW_ORIGIN=http://${host}:${previewPort(port)}`,
    '--env', `PF_STATION_USER=${stationUser}`, '--env', 'IS_SANDBOX=1',
    ...(source ? ['--env', 'HOME=/root'] : []),
    ...Object.keys(station).flatMap(key => ['--env', key]), imageId];
  const config = createHash('sha256').update(JSON.stringify([build(home && 'state-volume-home'), station])).digest('hex');
  const args = build(home);
  args.splice(args.indexOf(hostLabel) + 1, 0, '--label', `${configLabel}=${config}`);
  return { args, config };
}

/** The container named `polyforge-kiri-workstation`: `{ id, running, config }`, or null when there is none. */
async function findLocal(docker) {
  try {
    const [id, running, config] = (await docker(['container', 'inspect', '--format',
      `{{.Id}} {{.State.Running}} {{index .Config.Labels "${configLabel}"}}`, containerName], undefined, 10_000)).split(' ');
    return containerID.test(id) ? { id, running: running === 'true', config } : null;
  } catch {
    return null;
  }
}

/**
 * The host container for `options.imageId`: the kept one when its configuration matches (started when it is stopped;
 * one that cannot start is replaced), otherwise a new one, run after the old one is stopped and removed and the
 * volumes are handed to root and the state volume's home is made (handVolumes, makeHome: only before a new container).
 * `options.previous` (going back after a failed upgrade, reverted or held): no HOME=/root and no /root bind (runArgs).
 */
async function hostContainer(docker, options) {
  const station = stationEnv(options.password, options.owner, options.aihubDefault, options.dev);
  const { config } = runArgs({ ...options, home: options.previous ? undefined : 'pending' }, station);
  const found = await findLocal(docker);
  if (found?.config === config) {
    if (found.running) {
      // The app says it takes over a host that ran on without it (only this exact line reaches the UI).
      process.stderr.write('kiri-start adopt\n');
      return found.id;
    }
    try {
      await docker(['container', 'start', found.id], undefined, 60_000);
      return found.id;
    } catch { /* Replaced below. */ }
  }
  // Replacing a host that runs interrupts its sessions: the app says so (only this exact line reaches the UI).
  if (found?.running) process.stderr.write('kiri-start replace-running\n');
  // A new container: the state volume's home is read and made now (before anything is removed: a Kiri that gives
  // no usable directory stops the start with the old container in place).
  const home = options.previous ? undefined : await stateHome(docker);
  const { args } = runArgs({ ...options, home }, station);
  if (found) await removeLocal(docker, found.id);
  await handVolumes(docker, options.imageId);
  if (home) await makeHome(docker, options.imageId);
  const container = await docker(args, station);
  if (!containerID.test(container)) throw new Error('Kiri did not return a container ID.');
  return container;
}

/**
 * The health gate (plan-v2 §3.3): `/api/web-auth` answers as the workstation within `healthMs`. While stage 0 reports
 * a Bundle trial (CONTRACT §I1.18.1 `state: "trial"`) or, on an empty volume, downloads the channel's Bundle
 * (`installing`, the seedless image of CONTRACT 附录 B2) the gate waits for it, sliding to `healthMs` after the last such
 * report, at most `trialCapMs` in all. An image without stage 0 (an older seed) is judged by web-auth alone; a
 * container that is gone fails at once. An empty volume whose first download keeps failing (stage 0 in `backoff`
 * with no selection) fails with the reason: the first start needs the network (owner D2, no offline first install).
 */
async function waitHealthy(docker, container, origin, { healthMs, trialCapMs, statusMs }) {
  const start = performance.now();
  const cap = start + trialCapMs;
  let deadline = start + healthMs;
  let status = null;
  let nextStatus = start;
  for (let now = start; now < deadline; now = performance.now()) {
    if (now >= nextStatus) {
      nextStatus = now + statusMs;
      status = await liveStatus(docker, container);
      if (!status && !await containerRunning(docker, container)) break;
      if (status?.state === 'trial' || status?.state === 'installing') deadline = Math.min(cap, Math.max(deadline, performance.now() + healthMs));
    }
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) break;
    if (await webAuthReady(origin, Math.min(1000, remaining)) && status?.state !== 'trial' && status?.state !== 'installing') return;
    await delay(Math.max(0, Math.min(250, deadline - performance.now())));
  }
  const reason = status?.selection === null && typeof status?.install?.reason === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(status.install.reason)
    ? status.install.reason : null;
  if (reason) throw new Error(`The first start needs the network: stage 0 could not download the channel's Bundle (${reason}).`);
  throw new Error('The workstation did not become healthy on its loopback port.');
}

/**
 * Stops the container (stage 0 gets its 90 s stop grace, CONTRACT §I1.10; a stop by hand keeps Kiri from restarting it)
 * and removes it, so the next start runs a new one.
 */
async function removeLocal(docker, container) {
  try { await docker(['container', 'stop', '--time', '90', container], undefined, 120_000); }
  catch {
    process.stderr.write('Could not stop the Kiri container. Check its status in the kiri context.\n');
    return;
  }
  try { await docker(['container', 'rm', container], undefined, 30_000); }
  catch { process.stderr.write('Could not remove the stopped Kiri container; the next start replaces it.\n'); }
}

/**
 * Starts the host container of `imageId` (hostContainer: the kept one, or a new one on volumes handed to root) and passes
 * the gate, or stops and removes it and throws; the error's `ran` says whether a container of this image ran on the
 * volumes (a failed handover, or a `docker run` that failed, e.g. on a container of that name that could not be
 * removed, did not).
 */
async function launch(docker, options, imageId, gate) {
  let container;
  try { container = await hostContainer(docker, { ...options, imageId }); }
  catch (error) { throw Object.assign(error, { ran: false }); }
  try {
    const ports = await docker(['container', 'inspect', '--format', '{{json .NetworkSettings.Ports}}', container]);
    verifyPublish(JSON.parse(ports), options.port);
    await waitHealthy(docker, container, options.origin, gate);
  } catch (error) {
    await removeLocal(docker, container);
    throw Object.assign(error, { ran: true });
  }
  return container;
}

/**
 * Removes Polyforge images outside `keep`: those with the base label, and the known older seed images. Never by tag,
 * never forced (an image a container still uses stays). Best effort.
 */
async function collectImages(docker, keep) {
  try {
    const list = async filter => (await docker(['image', 'ls', '--no-trunc', ...filter, '--format', '{{.ID}}']))
      .split('\n').filter(id => imageID.test(id));
    const labelled = await list(['--filter', `label=${baseLabel}`]);
    const legacy = (await list([])).filter(id => legacyImages.includes(id));
    for (const id of new Set([...labelled, ...legacy])) {
      if (keep.includes(id)) continue;
      try { await docker(['image', 'rm', id], undefined, 120_000); }
      catch { /* In use or already gone. */ }
    }
  } catch { /* The next start tries again. */ }
}

/** The newest known older seed image Kiri still has: the previous image of a volume from before host-image.json. */
async function legacyPrevious(docker) {
  try {
    const present = new Set((await docker(['image', 'ls', '--no-trunc', '--format', '{{.ID}}'])).split('\n'));
    return legacyImages.find(id => present.has(id)) ?? null;
  } catch {
    return null;
  }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Starts the Mac's host container on the app's base image (plan-v2 §3.1, §3.3; kiri/README.md 「启动接口」).
 *
 * - The image Kiri already has under base.json's imageId is used as is; otherwise the archive is verified and loaded.
 * - The same image as host-image.json's `current`: run it and pass the 300 s gate.
 * - Another image: a trial. host-image.json records it (with the Bundle release stage 0 reads before it ran); passing
 *   the gate commits it (`previous` = the image it replaced). Failing stops it, reverts the Bundle offline when the
 *   trial committed another release (a dev.22–25 volume took the channel's Bundle through the new image's stage 0:
 *   the images carry no seed since stage 0 version 2), runs the previous image through the same gate and remembers the new one as `rejected`
 *   (it is not tried again until the app brings another image). An app that quit during a trial redoes it.
 * - After any successful start, labelled images outside {current, previous, the app's image} are removed.
 *
 * Resolves `{ container, origin, url, image }`; `image` is `current`, `installed` (first image of the volumes),
 * `upgraded`, `reverted` (the new image failed, the previous one runs) or `held` (the app's image failed before and the
 * previous one runs).
 */
export async function startLocal({ base: basePath, archive, hostImage, password, owner, aihubDefault, dev, port = 30143,
  healthTimeoutMs = 300_000, trialTimeoutMs = 2_000_000, statusIntervalMs = 5_000, dockerPath, endpoint }) {
  const origin = localOrigin(port, password);
  if (typeof hostImage !== 'string' || !isAbsolute(hostImage)) throw new Error('Expected an absolute host-image.json path.');
  const base = await readBase(basePath);
  const docker = dockerClient(dockerPath);
  await verifyContext(docker, endpoint);
  const recorded = await readHostImage(hostImage);
  const state = recorded ?? { ...emptyHostImage(), current: await legacyPrevious(docker) };
  const target = base.imageId;
  const options = { origin, port, password, owner, aihubDefault, dev };
  const gate = { healthMs: healthTimeoutMs, trialCapMs: Math.max(healthTimeoutMs, trialTimeoutMs), statusMs: statusIntervalMs };
  const result = (container, image) => ({ container, origin, url: `${origin}/app/`, image });
  const save = async next => {
    if (!same(next, recorded)) await writeHostImage(hostImage, next);
  };
  const finish = async (container, image, next) => {
    await save(next);
    await collectImages(docker, [next.current, next.previous, target].filter(Boolean));
    return result(container, image);
  };

  if (state.current === target) {
    await prepareImage(docker, base, archive);
    const container = await launch(docker, options, target, gate);
    return finish(container, 'current', { ...state, trial: null, rejected: null });
  }
  if (state.rejected === target && state.current && !state.trial && await hasImage(docker, state.current)) {
    const container = await launch(docker, { ...options, previous: true }, state.current, gate);
    return finish(container, 'held', state);
  }

  // A trial of the app's image; a trial of another image that never finished counts as not having happened.
  await prepareImage(docker, base, archive);
  let trial = state.trial?.image === target ? state.trial : undefined;
  if (!trial) {
    const bundleBefore = state.trial ? state.trial.bundleBefore : (await offlineStatus(docker, target))?.current ?? null;
    trial = { image: target, bundleBefore, startedAt: new Date().toISOString() };
  }
  const pending = { ...state, trial, rejected: null };
  await save(pending);
  let failure;
  try {
    const container = await launch(docker, options, target, gate);
    const committed = { schema: 1, current: target, previous: state.current ?? state.previous, trial: null, rejected: null };
    return finish(container, state.current ? 'upgraded' : 'installed', committed);
  } catch (error) {
    failure = error;
  }

  const previous = state.current;
  if (!failure.ran || !previous || !await hasImage(docker, previous)) throw failure;
  // The trial may have committed another release (a legacy volume's candidate): put the one it replaced back. Never
  // while another container holds the volume (stage 0 would hand the revert to that host).
  const status = await offlineStatus(docker, target);
  const after = status?.live === false ? status.current : null;
  const before = trial.bundleBefore;
  if (before && after && after.id !== before.id) {
    const reverted = await offlineRevert(docker, target, after, before);
    if (reverted !== 'reverted') process.stderr.write(`kiri-start revert-${reverted}\n`);
  }
  const back = { ...state, trial: null, rejected: target };
  await save(back);
  let container;
  try { container = await launch(docker, { ...options, previous: true }, previous, gate); }
  catch { throw new Error('Neither the new nor the previous image became healthy (recovery-required).'); }
  return finish(container, 'reverted', back);
}

if (import.meta.main) {
  const [base, archive, hostImage, port, ...extra] = process.argv.slice(2);
  const password = process.env.PF_STATION_PASSWORD;
  const owner = { login: process.env.PF_STATION_OWNER_LOGIN, name: process.env.PF_STATION_OWNER_NAME };
  const aihubDefault = process.env.PF_STATION_AIHUB_DEFAULT === 'on';
  const dev = process.env.PF_STATION_DEV === '1';
  delete process.env.PF_STATION_PASSWORD;
  if (!base || !archive || !hostImage || extra.length || (port !== undefined && !/^\d{4,5}$/.test(port))) {
    process.stderr.write('Usage: node start.mjs TRUSTED_BASE_JSON BASE_ARCHIVE HOST_IMAGE_JSON [PORT]\n');
    process.exitCode = 2;
  } else {
    try {
      const result = await startLocal({ base, archive, hostImage: resolve(hostImage), password, owner, aihubDefault, dev,
        port: port === undefined ? undefined : Number(port) });
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    }
  }
}
