import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { checkLocal, containerID, containerName, dockerClient, imageID, localOrigin, localVolumes,
  platform, prepareImage, runLocal, verifyContext, verifyImage, verifyPublish, verifyVolume, volumeTargets } from './start.mjs';

const port = 30143;
const authPath = '/api/web-auth';
const maintenancePath = '/api/workstation/maintenance';
const switchLabel = 'io.polyforge.kiri.switch';
const inspectFormat = '[{{json .Id}},{{json .Name}},{{json .Image}},{{json .State.Running}},' +
  '{{json .HostConfig.AutoRemove}},{{json .Mounts}},{{json .NetworkSettings.Ports}},{{json .Config.Labels}}]';
const httpTimeoutMs = 3_000;
// The service grants 60 s. Include HTTP latency, snapshotting and the Docker stop in our budget.
const leaseBudgetMs = 50_000;
const stopBudgetMs = 8_000;
let switching = false;

// The known Kiri seed ships GNU tar/coreutils. Keep one temporary archive at a time.
// The state archive has extra headroom for the installed harnesses. Compare each
// deterministic copy to the original snapshot before starting the candidate.
// Refuse unsupported entries and tar diagnostics, including metadata preservation warnings.
const cloneScript = String.raw`
export LC_ALL=C TZ=UTC
unset TAR_OPTIONS POSIXLY_CORRECT
umask 077
scratch=$(mktemp -d)
trap 'rm -f -- "$scratch/archive" "$scratch/warnings"; rmdir -- "$scratch"' EXIT
archive="$scratch/archive"
warnings="$scratch/warnings"
create_archive() {
  tar --create --file="$archive" --directory="$1" --one-file-system --format=pax \
    --sort=name --numeric-owner --acls --xattrs --xattrs-include='*' --selinux --sparse \
    --pax-option='delete=atime,delete=ctime,exthdr.name=%d/PaxHeaders/%f' . 2>"$warnings"
  test ! -s "$warnings"
}
clone() {
  unsupported=$(find "$1" -xdev ! \( -type d -o -type f -o -type l \) -printf x -quit)
  contents=$(find "$2" -mindepth 1 -printf x -quit)
  test -z "$unsupported"
  test -z "$contents"
  create_archive "$1"
  expected=$(sha256sum "$archive")
  tar --extract --file="$archive" --directory="$2" --numeric-owner --same-owner --same-permissions \
    --acls --xattrs --xattrs-include='*' --selinux 2>"$warnings"
  test ! -s "$warnings"
  create_archive "$2"
  test "$(sha256sum "$archive")" = "$expected"
  create_archive "$1"
  test "$(sha256sum "$archive")" = "$expected"
}
(ulimit -f 1048576; clone "$1" "$2")
(ulimit -f 524288; clone "$3" "$4")
`;

function post(origin, path, data, cookie) {
  const payload = JSON.stringify(data);
  return new Promise((resolve, reject) => {
    const req = request(new URL(path, origin), {
      method: 'POST', agent: false, signal: AbortSignal.timeout(httpTimeoutMs),
      headers: { origin, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
        ...(cookie ? { cookie } : {}) },
    }, async res => {
      try {
        if (res.statusCode !== 200) {
          resolve({ status: res.statusCode });
          return;
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of res) {
          size += chunk.length;
          if (size > 1024) throw new Error();
          chunks.push(chunk);
        }
        resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks)), cookies: res.headers['set-cookie'] });
      } catch {
        reject(new Error('Invalid workstation response.'));
      } finally {
        res.destroy();
      }
    });
    req.on('error', () => reject(new Error('Workstation request failed.')));
    req.end(payload);
  });
}

async function signIn(origin, password) {
  const response = await post(origin, authPath, { password });
  const cookies = (response.cookies ?? []).map(value => value.split(';', 1)[0]).filter(value => value.startsWith('pi_web_session='));
  if (response.data?.ok !== true || cookies.length !== 1 || !/^pi_web_session=[A-Za-z0-9_-]{43}$/.test(cookies[0])) {
    throw new Error('Workstation authentication failed.');
  }
  return cookies[0];
}

async function inspectContainer(docker, container) {
  const [id, name, image, running, autoRemove, mounts, ports, labels] = JSON.parse(await docker([
    'container', 'inspect', '--format', inspectFormat, container,
  ]));
  if (id !== container || name !== `/${containerName}`) throw new Error('Unexpected workstation identity.');
  return { image, running, autoRemove, mounts, ports, labels };
}

async function verifyContainer(docker, container, deployment, label) {
  const { image, running, autoRemove, mounts, ports, labels } = await inspectContainer(docker, container);
  if (image !== deployment.imageId || running !== true || autoRemove !== true ||
      (label && labels?.[switchLabel] !== label) || mounts?.length !== 2 ||
      !Object.entries(volumeTargets).every(([key, target]) => mounts.some(mount => mount.Type === 'volume' &&
        mount.Name === deployment.volumes[key] && mount.Destination === target && mount.RW === true))) {
    throw new Error('Unexpected workstation configuration.');
  }
  verifyPublish(ports, port);
}

async function listContainers(docker, filter, all = true, timeout) {
  const result = await docker(['container', 'ls', ...(all ? ['--all'] : []), '--no-trunc',
    '--filter', filter, '--format', '{{.ID}}'], undefined, timeout);
  const ids = result ? result.split('\n') : [];
  if (!ids.every(id => containerID.test(id))) throw new Error('Unexpected container listing.');
  return ids;
}

async function waitRemoved(docker, id) {
  const deadline = performance.now() + 3_000;
  do {
    const remaining = Math.max(1, Math.floor(deadline - performance.now()));
    const ids = await listContainers(docker, `id=${id}`, true, remaining);
    if (!ids.length) return;
    if (ids.length !== 1 || ids[0] !== id) break;
    await delay(Math.min(100, remaining));
  } while (performance.now() < deadline);
  throw new Error('Could not confirm workstation removal.');
}

async function verifyVolumeUsers(docker, volumes, expected) {
  for (const name of Object.values(volumes)) {
    const ids = await listContainers(docker, `volume=${name}`, false);
    if (ids.length !== expected.length || !expected.every(id => ids.includes(id))) {
      throw new Error('Unexpected running container using a workstation volume.');
    }
  }
}

async function cloneVolumes(docker, previous, volumes, nonce) {
  for (const name of Object.values(volumes)) {
    const created = await docker(['volume', 'create', '--driver', 'local', '--label', `${switchLabel}=${nonce}`, name]);
    if (created !== name) throw new Error('Unexpected snapshot volume name.');
    await verifyVolume(docker, name, { [switchLabel]: nonce });
  }
  await verifyVolumeUsers(docker, volumes, []);
  const paths = Object.keys(volumeTargets).flatMap(key => [`/old-${key}`, `/new-${key}`]);
  const mounts = Object.keys(volumeTargets).flatMap((key, i) => [
    '--mount', `type=volume,src=${previous.volumes[key]},dst=${paths[i * 2]},readonly,volume-nocopy`,
    '--mount', `type=volume,src=${volumes[key]},dst=${paths[i * 2 + 1]},volume-nocopy`,
  ]);
  const output = await docker(['run', '--rm', '--init', '--platform', platform, '--pull', 'never', '--network', 'none',
    '--user', '0:0', '--no-healthcheck', '--entrypoint', '/usr/bin/timeout', ...mounts, previous.imageId,
    '--kill-after=2s', '30s', '/bin/bash', '-euc', cloneScript, 'kiri-snapshot', ...paths], undefined, 35_000);
  if (output) throw new Error('Unexpected snapshot helper output.');
}

function liveResult(container, origin, deployment) {
  return { container, origin, url: `${origin}/app/`, deployment };
}

/**
 * Switch a shell-owned station on 127.0.0.1:30143. `manifest` and `archive` must
 * already be trusted (e.g. stageUpdate output). `previous` pins imageId and
 * platform, and optionally the active {state, workspace} volume names. The
 * caller serializes this with shell start/close and persists a healthy result's
 * deployment (including volumes) for later starts/switches. Keep old volumes.
 */
export async function switchLocal({ container, manifest, archive, previous, password, healthTimeoutMs = 30_000, dockerPath, endpoint }) {
  const origin = localOrigin(port, password);
  if (typeof container !== 'string' || container.length !== 64 || !containerID.test(container) ||
      typeof previous?.imageId !== 'string' || previous.imageId.length !== 71 ||
      !imageID.test(previous.imageId) || previous.platform !== platform) {
    throw new Error('Supply a full shell-owned container ID and trusted linux/arm64 previous image ID.');
  }
  if (!Number.isInteger(healthTimeoutMs) || healthTimeoutMs < 1 || healthTimeoutMs > 30_000) {
    throw new Error('Kiri health timeout must be between 1 and 30000 ms.');
  }
  previous = { imageId: previous.imageId, platform, volumes: localVolumes(previous.volumes) };
  const base = { previousContainer: container, previous };
  if (switching) return { status: 'unchanged', reason: 'switch-in-progress', maintenance: 'not-entered', ...base };
  switching = true;
  const docker = dockerClient(dockerPath);
  let reason = 'prepare-candidate';
  let maintenance = 'not-entered';
  let cookie;
  let candidate;
  let candidateContainer;
  let rollbackContainer;
  let verifiedOld = false;
  let stopAttempted = false;
  let oldStopped = false;
  const nonce = randomBytes(16).toString('hex');
  const result = (status, fields = {}) => ({ status, reason, maintenance, ...base,
    ...(candidate ? { candidate } : {}), ...(candidateContainer ? { candidateContainer } : {}),
    ...(rollbackContainer ? { rollbackContainer } : {}), ...fields });
  async function releaseIfOld() {
    if (maintenance !== 'unknown' && maintenance !== 'entered') return;
    maintenance = 'unknown';
    try {
      await verifyContext(docker, endpoint);
      await verifyContainer(docker, container, previous);
      const response = await post(origin, maintenancePath, { action: 'leave' }, cookie);
      if (response.data?.maintenance === false) maintenance = 'released';
    } catch { /* The owner lease expires if release cannot be confirmed. */ }
  }
  try {
    const imageId = await prepareImage(docker, manifest, archive, endpoint);
    reason = 'verify-previous';
    if (imageId === previous.imageId) throw new Error('The candidate must be a different image.');
    await verifyImage(docker, previous.imageId);
    for (const name of Object.values(previous.volumes)) await verifyVolume(docker, name);
    await verifyVolumeUsers(docker, previous.volumes, [container]);
    await verifyContainer(docker, container, previous);
    verifiedOld = true;

    reason = 'authenticate';
    cookie = await signIn(origin, password);
    reason = 'maintenance-unconfirmed';
    const deadline = performance.now() + leaseBudgetMs;
    maintenance = 'unknown';
    const response = await post(origin, maintenancePath, { action: 'enter' }, cookie);
    if (response.status === 409) {
      reason = 'maintenance-busy';
      maintenance = 'not-entered';
      return result('unchanged', liveResult(container, origin, previous));
    }
    if (response.data?.maintenance !== true) throw new Error('Maintenance was not confirmed.');
    maintenance = 'entered';
    const withinLease = (args, secret, maxMs = 30_000) => {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) throw new Error('Maintenance budget expired.');
      return docker(args, secret, Math.min(remaining, maxMs));
    };

    reason = 'snapshot';
    await verifyContext(withinLease, endpoint);
    await verifyContainer(withinLease, container, previous);
    await verifyVolumeUsers(withinLease, previous.volumes, [container]);
    const volumes = { state: `polyforge-kiri-state-${nonce}`, workspace: `polyforge-kiri-workspace-${nonce}` };
    candidate = { imageId, platform, volumes };
    await cloneVolumes(withinLease, previous, volumes, nonce);

    reason = 'revalidate-before-stop';
    await verifyVolumeUsers(withinLease, previous.volumes, [container]);
    await verifyVolumeUsers(withinLease, candidate.volumes, []);
    for (const name of Object.values(candidate.volumes)) await verifyVolume(withinLease, name, { [switchLabel]: nonce });
    await verifyImage(withinLease, previous.imageId);
    await verifyImage(withinLease, candidate.imageId);
    await verifyContainer(withinLease, container, previous);
    if (deadline - performance.now() < stopBudgetMs) throw new Error('Insufficient maintenance time for stop.');
    reason = 'stop-previous';
    stopAttempted = true;
    const stopped = await withinLease(['container', 'stop', '--time', '5', container], undefined, stopBudgetMs);
    if (stopped !== container) throw new Error('Stop was not acknowledged.');
    await waitRemoved(docker, container);
    oldStopped = true;
    maintenance = 'ended';

    reason = 'launch-candidate';
    const tag = `${nonce}-candidate`;
    candidateContainer = await runLocal(docker, { ...candidate, origin, port, password, reuseVolumes: true, label: `${switchLabel}=${tag}` });
    reason = 'health-candidate';
    await checkLocal(docker, candidateContainer, origin, port, healthTimeoutMs);
    await verifyContainer(docker, candidateContainer, candidate, tag);
    return { ...result('switched', liveResult(candidateContainer, origin, candidate)), reason: 'ok' };
  } catch {
    if (!oldStopped) {
      // An errored stop can have reached the daemon. Never report the old instance as healthy or
      // start a replacement after an ambiguous stop unless its full ID has actually disappeared.
      if (stopAttempted) {
        try {
          await verifyContext(docker, endpoint);
          oldStopped = (await listContainers(docker, `id=${container}`)).length === 0;
        } catch { /* Docker state is unknown. */ }
      }
      if (!oldStopped) {
        await releaseIfOld();
        const unchanged = !stopAttempted && (!verifiedOld || maintenance === 'not-entered' || maintenance === 'released');
        return result(unchanged ? 'unchanged' : 'recovery-required', unchanged && verifiedOld ? liveResult(container, origin, previous) : {});
      }
      maintenance = 'ended';
    }

    let recoveryReason = 'recover-context';
    try {
      await verifyContext(docker, endpoint);
      recoveryReason = 'remove-candidate';
      if (reason === 'launch-candidate' || reason === 'health-candidate') {
        // A failed Docker CLI response may still have created a container. Use a private attempt
        // label for discovery, and stop only a matching, re-inspected full container ID.
        const tag = `${nonce}-candidate`;
        const ids = await listContainers(docker, `label=${switchLabel}=${tag}`);
        if (ids.length > 1 || (candidateContainer && ids.length && ids[0] !== candidateContainer)) throw new Error();
        if (!ids.length && candidateContainer && (await listContainers(docker, `id=${candidateContainer}`)).length) {
          throw new Error('The returned candidate ID did not have the expected attempt label.');
        }
        if (ids.length) {
          [candidateContainer] = ids;
          const found = await inspectContainer(docker, candidateContainer);
          if (found.image !== candidate.imageId || found.labels?.[switchLabel] !== tag) throw new Error();
          if (found.running) {
            try { await docker(['container', 'stop', candidateContainer]); }
            catch { /* Continue only if removal can be confirmed below. */ }
          }
          await waitRemoved(docker, candidateContainer);
        }
      }
      recoveryReason = 'verify-rollback';
      await verifyImage(docker, previous.imageId);
      for (const name of Object.values(previous.volumes)) await verifyVolume(docker, name);
      await verifyVolumeUsers(docker, previous.volumes, []);
      const tag = `${nonce}-rollback`;
      recoveryReason = 'launch-rollback';
      rollbackContainer = await runLocal(docker, { ...previous, origin, port, password, reuseVolumes: true, label: `${switchLabel}=${tag}` });
      recoveryReason = 'health-rollback';
      await checkLocal(docker, rollbackContainer, origin, port, healthTimeoutMs);
      await verifyContainer(docker, rollbackContainer, previous, tag);
      return result('rolled-back', liveResult(rollbackContainer, origin, previous));
    } catch {
      return result('recovery-required', { recoveryReason });
    }
  } finally {
    switching = false;
  }
}
