import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareReleaseVersions, parseReleasePayloadVersion } from '../../../packages/shared/src/release-order.mjs';
import { checkoutHead, compatNAExit, firstNative, firstNativeTransition, nativeReleaseTags } from './compat-release.mjs';

class Blocked extends Error {}

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function version(value, field) {
  const parsed = parseReleasePayloadVersion(value);
  requireThat(parsed?.kind === 'stable' || parsed?.kind === 'rc', `${field}: expected an explicit release version (GA or RC)`);
  return value;
}

async function regular(path, label) {
  let st;
  try {
    st = await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Blocked(`${label} is missing`);
    throw error;
  }
  requireThat(st.isFile() && st.size > 0, `${label}: expected a nonempty regular file`);
  return st;
}

async function jsonFile(path, label) {
  const { size } = await regular(path, label);
  requireThat(size <= 16 * 1024, `${label}: JSON is too large`);
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new Error(`${label}: cannot read JSON`);
  }
}

export async function loadArtifacts(path, commit, prior) {
  if (!path) throw new Blocked('set PF_COMPAT_MANIFEST to a local compat.json');
  const manifest = await jsonFile(path, 'compat.json');
  requireThat(manifest?.schema === 1, 'compat.json: expected schema 1');
  requireThat(/^[0-9a-f]{40}$/.test(commit ?? '') && manifest.commit === commit, 'compat.json: candidate commit does not match HEAD');
  if (prior) {
    requireThat(manifest.previous?.commit === prior.commit && ['client', 'host'].every((role) => manifest.previous[role]?.version === prior.version),
      `compat.json: previous client and host must be from native tag v${prior.version} at ${prior.commit}`);
  }
  const digests = new Set();
  const releases = { current: {}, previous: {} };
  if (manifest.outside !== undefined) releases.outside = {};
  for (const [age, release] of Object.entries(releases)) {
    for (const role of ['client', 'host']) {
      const label = `${age} ${role}`;
      const artifact = manifest[age]?.[role];
      const artifactVersion = version(artifact?.version, `${label} version`);
      const { file, sha256 } = artifact;
      requireThat(typeof file === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(file), `${label}: expected a relative filename beside compat.json`);
      requireThat(typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256), `${label}: expected a SHA-256 digest`);
      const fullPath = resolve(dirname(path), file);
      await regular(fullPath, `${label} artifact`);
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(fullPath)) hash.update(chunk);
      requireThat(hash.digest('hex') === sha256, `${label}: artifact digest mismatch`);
      requireThat(!digests.has(sha256), `${label}: artifact bytes were already used for another matrix input`);
      digests.add(sha256);
      release[role] = { version: artifactVersion, path: fullPath, sha256 };
    }
  }
  for (const role of ['client', 'host']) {
    requireThat(compareReleaseVersions(releases.previous[role].version, releases.current[role].version) < 0,
      `compat.json: previous ${role} must precede current ${role}`);
    if (releases.outside) requireThat(compareReleaseVersions(releases.outside[role].version, releases.previous[role].version) < 0,
      `compat.json: outside ${role} must precede previous ${role}`);
  }
  return releases;
}

function hostFacts(value, label, expectedVersion) {
  const declared = version(value?.version, `${label} version`);
  const minClient = version(value?.minClient, `${label} minClient`);
  requireThat(declared === expectedVersion, `${label}: expected host version ${expectedVersion}, got ${declared}`);
  return { version: declared, minClient };
}

export async function readHostDeclaration(path, expectedVersion) {
  requireThat(basename(path) === '.release.json', 'expected the installed .release.json');
  return hostFacts(await jsonFile(path, '.release.json'), '.release.json', expectedVersion);
}

export async function probeHost({ path, url, expectedVersion }) {
  const manifest = await readHostDeclaration(path, expectedVersion);
  requireThat(typeof url === 'string' && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url),
    'host origin must be an HTTP literal loopback address with an explicit port');
  const response = await fetch(`${url}/api/version`, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
  requireThat(response.status === 200, `/api/version: HTTP ${response.status}`);
  let value;
  try {
    value = await response.json();
  } catch {
    throw new Error('/api/version: cannot read JSON');
  }
  const runtime = hostFacts(value, '/api/version', expectedVersion);
  requireThat(runtime.minClient === manifest.minClient, '/api/version minClient disagrees with .release.json');
  return runtime;
}

async function checkPair({ client, host, scenario }, openPair) {
  const pair = await openPair({ client, host });
  try {
    const facts = await probeHost({ path: pair.path, url: pair.url, expectedVersion: host.version });
    const report = await pair.checkClient();
    requireThat(version(report?.version, 'client version') === client.version, 'unexpected running client version');
    const minHost = version(report?.minHost, 'client minHost');
    const clientTooOld = compareReleaseVersions(client.version, facts.minClient) < 0;
    const hostTooOld = compareReleaseVersions(host.version, minHost) < 0;
    requireThat(!(clientTooOld && hostTooOld), 'both sides are below the declared minimums');
    const declared = clientTooOld ? 'update-client' : hostTooOld ? 'upgrade-host' : 'connected';
    const outcome = ['connected', 'update-client', 'upgrade-host'].includes(report.outcome) ? report.outcome : 'unrecognized outcome';
    requireThat(outcome === declared, `expected ${declared}, got ${outcome}`);
    requireThat(declared === scenario, `expected ${scenario} but the declarations require ${declared}`);
    const prompt = { 'update-client': '先更新客户端', 'upgrade-host': '先升级主机' }[declared];
    if (prompt) requireThat(typeof report.prompt === 'string' && report.prompt.includes(prompt), `client did not say「${prompt}」`);
  } finally {
    await pair.close();
  }
}

export async function runMatrix({ current, previous, outside }, openPair) {
  const failures = [];
  for (const [label, client, host, scenario] of [
    ['N client × N-1 host', current.client, previous.host, 'connected'],
    ['N-1 client × N host', previous.client, current.host, 'connected'],
    ['client below minClient', outside?.client, current.host, 'update-client'],
    ['host below minHost', current.client, outside?.host, 'upgrade-host'],
  ]) {
    if (!client || !host) continue;
    try {
      await checkPair({ client, host, scenario }, openPair);
    } catch (error) {
      failures.push(`${label}: ${error.message}`);
    }
  }
  requireThat(failures.length === 0, failures.join('\n'));
  if (!outside) throw new Blocked('provide outside-range client and host inputs for both negative cases');
}

async function main([path, commit, candidateVersion]) {
  try {
    if (!path && !commit) throw new Blocked('set PF_COMPAT_MANIFEST to a local compat.json');
    requireThat(/^[0-9a-f]{40}$/.test(commit ?? '') && commit === checkoutHead(), 'candidate commit does not match HEAD');
    if (!path && firstNativeTransition(candidateVersion, commit)) {
      console.log(`N/A compat: ${firstNative} has no prior native release; legacy-container refusal is separate evidence`);
      return compatNAExit;
    }
    const prior = nativeReleaseTags(commit).find((tag) => tag.commit !== commit);
    if (!prior?.annotated) throw new Blocked('the previous native release tag is not available as an annotated ancestor');
    const releases = await loadArtifacts(path, commit, prior);
    const driver = new URL('./compat-driver.mjs', import.meta.url);
    await regular(driver, 'in-tree compat-driver.mjs (functional release driver)');
    const { openPair } = await import(driver.href);
    requireThat(typeof openPair === 'function', 'compat-driver.mjs must export openPair');
    await runMatrix(releases, openPair);
    console.log('compat: both cross-version connections and upgrade-direction negatives passed');
    return 0;
  } catch (error) {
    const blocked = error instanceof Blocked;
    console.error(`${blocked ? 'BLOCKED' : 'FAIL'} compat: ${error.message}`);
    return blocked ? 78 : 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
