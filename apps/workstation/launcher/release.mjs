// Installing a downloaded release (boot/CONTRACT.md §I2.4, plan-v2 §3.2 steps 3–4): the four signed component ZIPs are
// fetched with segfetch into <c>/downloads/ (resumable across restarts), each is extracted under its own root by the
// dev.25 extractor rules plus `unzip -tq`, the trees are recomputed and compared with the signed payload, the
// envelope is written as .release.json, and the tree is fsynced and renamed to <c>/releases/<uuid>.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { diagnostic, Failure, maxArchive, maxExpanded, syncPath, uuidPattern } from './common.mjs';
import { segfetch } from './segfetch.mjs';
import { releaseTrees } from './tree.mjs';

const run = promisify(execFile);

// Use one parser for both validating ZIP names and writing them. Never give an archive permission to create a
// symlink, device, or file outside staging, or outside the component's own root (argv[4]).
const extractZip = String.raw`
import os, shutil, stat, sys, zipfile
archive, root, limit, component = sys.argv[1:]
with zipfile.ZipFile(archive) as bundle:
    entries = bundle.infolist()
    if len(entries) > 20000 or sum(item.file_size for item in entries) > int(limit):
        raise ValueError('archive limits')
    seen = set()
    for item in entries:
        name = item.orig_filename
        directory = item.is_dir()
        parts = name.removesuffix('/').split('/')
        mode = item.external_attr >> 16
        if (len(name.encode()) > 512 or len(parts) > 32 or any(p in ('', '.', '..') for p in parts)
                or any(ord(c) < 32 or ord(c) == 127 or c in '\\:' for c in name)
                or parts[0] != component
                or len(parts) == 1 and not directory
                or parts[0] == 'bin' and len(parts) > 1 and (parts != ['bin', 'pf'] or directory)
                or stat.S_IFMT(mode) not in (0, stat.S_IFDIR if directory else stat.S_IFREG)
                or item.flag_bits & 1 or item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                or directory and item.file_size != 0 or tuple(parts) in seen):
            raise ValueError('invalid member')
        seen.add(tuple(parts))
        dest = os.path.join(root, *parts)
        if directory:
            os.makedirs(dest, mode=0o700, exist_ok=True)
        else:
            os.makedirs(os.path.dirname(dest), mode=0o700, exist_ok=True)
        with bundle.open(item) as src:
            if not directory:
                with open(dest, 'xb') as out:
                    shutil.copyfileobj(src, out)
                    if out.tell() != item.file_size:
                        raise ValueError('invalid member size')
                os.chmod(dest, 0o700 if name == 'bin/pf' or mode & 0o111 else 0o600)
`;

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
  for (const member of ['bin/pf', 'station/station.mjs', 'web/index.html']) {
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
 * the ids never reused (the running release). Throws archive-download-failed / archive-size-mismatch /
 * archive-digest-mismatch / archive-layout-invalid / release-tree-mismatch.
 */
export async function stage(location, channel, info, origins, { signal, exclude = new Set() } = {}) {
  const staged = await findStaged(location, info, exclude);
  if (staged) return staged;
  await mkdir(location.downloads, { mode: 0o700, recursive: true });
  const files = [];
  for (const component of info.components) files.push([component, await fetchComponent(location, channel, origins, component, signal)]);
  const id = randomUUID();
  const work = await mkdtemp(join(location.root, '.stage-'));
  const tree = join(work, 'tree');
  try {
    await mkdir(tree, { mode: 0o700 });
    const env = { ...process.env };
    delete env.PF_STATION_PASSWORD;
    delete env.UNZIP;
    delete env.UNZIPOPT;
    for (const [component, file] of files) {
      try {
        // The parser rejects non-product entries before execution. Info-ZIP's read-only check also rejects
        // inconsistent ZIP headers or bad CRCs.
        await run('python3', ['-I', '-c', extractZip, file, tree, String(maxExpanded), component.root], { env, timeout: 90_000 });
        await run('unzip', ['-tq', file], { env, timeout: 30_000 });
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
