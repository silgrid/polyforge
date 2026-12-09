import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, openSync } from 'node:fs';
import { cp, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyRelease } from '../boot/bootloader.mjs';
import { readChannel } from '../launcher/channel.mjs';
import { readDevChannel } from '../boot/dev-channel-pin.mjs';
import { compareReleaseVersions, parseReleasePayloadVersion } from '../boot/release-order.mjs';

const fail = message => { throw new Error(message); };
const inside = (parent, path) => { const r = relative(parent, path); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); };
const json = async path => JSON.parse(await readFile(path, 'utf8'));
async function canonical(path) {
  if (!isAbsolute(path) || await realpath(path) !== path || !(await lstat(path)).isDirectory()) fail('expected a canonical directory');
  return path;
}
async function image(path) {
  const pin = readChannel(path);
  const base = await json(join(path, 'base.json'));
  if (!Number.isSafeInteger(base.level) || base.level < 1 || base.platform !== `linux/${pin.arch}`) fail('image base does not match this host architecture');
  return { ...pin, level: base.level, platform: base.platform };
}
async function syncTree(path) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const at = join(path, entry.name);
    if (entry.isDirectory()) await syncTree(at);
    else if (entry.isFile()) {
      const fd = await open(at, 'r');
      try { await fd.sync(); } finally { await fd.close(); }
    }
  }
  const dir = await open(path, 'r');
  try { await dir.sync(); } finally { await dir.close(); }
}
const equalKey = (a, b) => a.export({ type: 'spki', format: 'der' }).equals(b.export({ type: 'spki', format: 'der' }));

/** Offline, host-operator preparation only. No HTTP/step endpoint; the original state is the rollback copy. */
export async function prepareRcMigration({ source, destination, oldImage, newImage, release }, beforeCommit = async () => {}) {
  for (const path of [source, oldImage, newImage, release]) await canonical(path);
  const absent = async path => {
    try { await lstat(path); return false; } catch (error) { if (error.code === 'ENOENT') return true; throw error; }
  };
  if (!isAbsolute(destination) || destination === '/' || !await absent(destination)) fail('destination must be new');
  const parent = await canonical(dirname(destination));
  if (join(parent, basename(destination)) !== destination) fail('destination must be canonical');
  if (inside(source, destination) || inside(destination, source)) fail('source and destination must be disjoint');
  const lock = openSync(join(source, 'components/supervisor.lock'), constants.O_RDONLY | constants.O_NOFOLLOW);
  let staged;
  try {
    const held = spawnSync('/usr/bin/flock', ['--nonblock', '--exclusive', '0'], { stdio: [lock, 'ignore', 'ignore'] });
    if (held.status !== 0) fail('stop the old host before preparing migration');
    if (existsSync(join(source, 'components/transition.json'))) fail('an update is unfinished');
    const old = await image(oldImage), next = await image(newImage);
    if (old.channel !== 'dev' || old.root !== '/channels/dev' || next.channel !== 'rc' || next.root !== '/channels/rc' ||
        old.keyId !== next.keyId || !equalKey(old.key, next.key) || !readDevChannel(newImage, next)) fail('migration image pins do not match');
    const selection = await json(join(source, 'components/selection.json'));
    if (selection.pending !== null || selection.current?.version !== '0.3.0-rc.3' ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(selection.current?.id ?? '')) fail('expected a settled rc.3 source');
    verifyRelease(old, join(source, 'components/releases', selection.current.id), selection.current.version);
    const signed = await json(join(release, '.release.json'));
    const payload = JSON.parse(Buffer.from(signed.envelope.payload, 'base64').toString('utf8'));
    const v = parseReleasePayloadVersion(payload.version);
    if (!v || !['rc', 'bridge'].includes(v.kind) || compareReleaseVersions(v.version, selection.current.version) <= 0 ||
        compareReleaseVersions(v.version, '0.3.0-rc.4.dev.1') >= 0) fail('a newer public bridge below the first development build is required');
    verifyRelease(next, release, payload.version);
    staged = join(parent, `.${basename(destination)}-migration-${randomUUID()}`);
    // Do not copy old runtime references or socket nodes into the new disposable state.
    await cp(source, staged, { recursive: true, dereference: false, preserveTimestamps: true, errorOnExist: true, force: false,
      filter: async path => path !== join(source, 'components') && !(await lstat(path)).isSocket() });
    const id = randomUUID();
    await mkdir(join(staged, 'components/releases'), { recursive: true, mode: 0o700 });
    await cp(release, join(staged, 'components/releases', id), { recursive: true, dereference: false });
    verifyRelease(next, join(staged, 'components/releases', id), payload.version);
    await writeFile(join(staged, 'components/selection.json'), JSON.stringify({ current: { version: payload.version, id }, previous: null, pending: null }) + '\n', { mode: 0o600 });
    await syncTree(staged);
    await beforeCommit(staged);
    if (!await absent(destination)) fail('destination appeared while preparing migration');
    await rename(staged, destination);
    staged = undefined;
    const fd = await open(parent, 'r');
    try { await fd.sync(); } finally { await fd.close(); }
    return { status: 'prepared-not-installed', version: payload.version, destination, rollback: source };
  } finally {
    closeSync(lock);
    if (staged) await rm(staged, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [source, destination, oldImage, newImage, release, ...extra] = process.argv.slice(2);
  if (!release || extra.length) {
    console.error('usage: node prepare-rc-migration.mjs SOURCE NEW_DESTINATION OLD_IMAGE_BOOTSTRAP NEW_IMAGE_BOOTSTRAP VERIFIED_BRIDGE_RELEASE');
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(await prepareRcMigration({ source, destination, oldImage, newImage, release }))); }
    catch (error) { console.error(`migration refused: ${error.message}`); process.exitCode = 1; }
  }
}
