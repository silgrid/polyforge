// Installing a downloaded release (boot/CONTRACT.md §I2.4, plan-v2 §3.2 steps 3–4): a component whose signed tree an
// installed release already has is hard-linked from it (one copy of an unchanged Node on the volume); the other signed component ZIPs are fetched with segfetch into
// <c>/downloads/ (resumable across restarts), each is extracted under its own root by zip.mjs (no python3 or unzip:
// the host image has neither), the trees are recomputed and compared with the signed payload, the envelope is written as
// .release.json, and the tree is fsynced and renamed to <c>/releases/<uuid>.
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { diagnostic, Failure, maxArchive, maxExpanded, syncPath, uuidPattern } from './common.mjs';
import { segfetch } from './segfetch.mjs';
import { releaseTrees, treeDigest } from './tree.mjs';
import { extractZip } from './zip.mjs';

// segfetch's codes → the reasons an upgrade has always answered (client copy, host-update.ts); the detail goes to
// the diagnostic line.
const downloadReason = { 'download-size-mismatch': 'archive-size-mismatch', 'download-too-large': 'archive-size-mismatch',
  'download-digest-mismatch': 'archive-digest-mismatch' };

export async function syncTree(path) {
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const item = join(path, entry.name);
    if (entry.isDirectory()) await syncTree(item);
    else if (entry.isFile()) await syncPath(item);
    else throw new Failure('archive-layout-invalid');
  }
  await syncPath(path);
}

// The members a download must have before it is installed: station/station.mjs is the station since dev.29 (CONTRACT
// 附录 D); a stage 1 up to dev.28 asks for station/src.ts here instead, which dev.29 Bundles keep as a placeholder.
async function verifyLayout(path) {
  for (const member of ['bin/pf', 'bin/pf.mjs', 'runtime/bin/node', 'station/station.mjs', 'web/index.html']) {
    const info = await lstat(join(path, member));
    if (!info.isFile() || info.size === 0) throw new Failure('archive-layout-invalid');
  }
  if (!(await lstat(join(path, 'workflows'))).isDirectory()) throw new Failure('archive-layout-invalid');
}

async function sha256Of(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// Whether a release directory carries exactly this signed envelope and its trees: one an earlier, refused attempt
// already installed (stage 0 prunes unreferenced ones only when it starts), reused instead of a second copy.
async function sameRelease(dir, info) {
  try {
    const file = JSON.parse(await readFile(join(dir, '.release.json'), 'utf8'));
    if (JSON.stringify(file?.envelope) !== JSON.stringify(info.envelope)) return false;
    const trees = await releaseTrees(dir, { withRelease: true });
    return info.components.every(component => trees[component.name] === component.tree);
  } catch { return false; }
}

async function findStaged(location, info, exclude) {
  let names;
  try { names = await readdir(location.releases); } catch { return; }
  for (const name of names) {
    if (uuidPattern.test(name) && !exclude.has(name) && await sameRelease(join(location.releases, name), info)) {
      return { version: info.version, id: name };
    }
  }
}

// An installed release directory whose component has this signed tree, the source of hard links instead of a
// download. Its .release.json only names the candidates (unverified, so never trusted): the tree is
// recomputed here, and the staged copy is checked against the signed payload like an extracted ZIP. An edited or
// unreadable copy is no source, and the component is downloaded.
async function installedComponent(location, component) {
  let names;
  try { names = await readdir(location.releases); } catch { return; }
  for (const name of names) {
    if (!uuidPattern.test(name)) continue;
    const dir = join(location.releases, name);
    try {
      const { envelope } = JSON.parse(await readFile(join(dir, '.release.json'), 'utf8'));
      const listed = JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8')).components;
      if (listed.some(item => item.name === component.name && item.tree === component.tree) &&
          await treeDigest(dir, component.root) === component.tree) return dir;
    } catch { /* Legacy, unreadable or edited: not a source. */ }
  }
}

// Links one component's root: directories 0700, each regular file a hard link of the installed one (a copy only
// across file systems), 0700 when it has an exec bit, else 0600 (CONTRACT §I2.4 step 2, the extractor's modes; an
// installed release has these already, so the shared inode keeps them); anything else is archive-layout-invalid.
// Installed releases are never written, which is what makes sharing their files safe.
async function linkTree(from, to) {
  await mkdir(to, { mode: 0o700 });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory()) await linkTree(source, target);
    else if (entry.isFile()) {
      try { await link(source, target); }
      catch (error) {
        if (error.code !== 'EXDEV') throw error;
        await copyFile(source, target, constants.COPYFILE_EXCL);
      }
      await chmod(target, (await lstat(source)).mode & 0o111 ? 0o700 : 0o600);
    } else throw new Failure('archive-layout-invalid');
  }
}

async function fetchComponent(location, channel, origins, component, signal) {
  const dest = join(location.downloads, `${component.name}.zip`);
  try {
    if ((await stat(dest)).size === component.size && await sha256Of(dest) === component.sha256) return dest;
  } catch { /* Not downloaded yet. */ }
  try {
    await segfetch({ urls: origins.map(origin => `${origin}${channel.root}/blobs/sha256/${component.sha256}`),
      size: component.size, sha256: component.sha256, dest, maxSize: maxArchive, signal });
  } catch (error) {
    if (error?.code) diagnostic(error.code);
    throw new Failure(downloadReason[error?.code] ?? 'archive-download-failed');
  }
  return dest;
}

/**
 * Installs the release `info` (channel.manifest's answer) and returns its reference {version, id}. `exclude` holds
 * the ids never reused as the whole release (the running release); any installed release may still give a component.
 * Throws archive-download-failed / archive-size-mismatch / archive-digest-mismatch / archive-layout-invalid /
 * release-tree-mismatch.
 */
export async function stage(location, channel, info, origins, { signal, exclude = new Set() } = {}) {
  const staged = await findStaged(location, info, exclude);
  if (staged) return staged;
  const sources = [];
  for (const component of info.components) {
    const installed = await installedComponent(location, component);
    if (installed) { sources.push([component, { installed }]); continue; }
    await mkdir(location.downloads, { mode: 0o700, recursive: true });
    sources.push([component, { file: await fetchComponent(location, channel, origins, component, signal) }]);
  }
  const id = randomUUID();
  const work = await mkdtemp(join(location.root, '.stage-'));
  const tree = join(work, 'tree');
  try {
    await mkdir(tree, { mode: 0o700 });
    for (const [component, { installed, file }] of sources) {
      try {
        if (installed) {
          await linkTree(join(installed, component.root), join(tree, component.root));
          continue;
        }
        await extractZip(file, tree, component.root, maxExpanded);
      } catch { throw new Failure('archive-layout-invalid'); }
    }
    try { await verifyLayout(tree); } catch { throw new Failure('archive-layout-invalid'); }
    const releaseFile = await open(join(tree, '.release.json'), 'wx', 0o600);
    try { await releaseFile.writeFile(`${JSON.stringify({ schema: 1, envelope: info.envelope })}\n`); }
    finally { await releaseFile.close(); }
    let trees;
    try { trees = await releaseTrees(tree, { withRelease: true }); }
    catch { throw new Failure('archive-layout-invalid'); }
    if (!info.components.every(component => trees[component.name] === component.tree)) throw new Failure('release-tree-mismatch');
    await syncTree(tree);
    await rename(tree, join(location.releases, id));
    await syncPath(location.releases);
  } finally { await rm(work, { recursive: true, force: true }).catch(() => {}); }
  await rm(location.downloads, { recursive: true, force: true }).catch(() => {});
  return { version: info.version, id };
}
