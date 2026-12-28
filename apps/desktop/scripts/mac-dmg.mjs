// The Mac DMG for the browser download and the in-app update; install-mac.sh keeps using the zip. It is not signed
// itself: Gatekeeper blocks an ad-hoc app on first open from a DMG exactly as from the zip. On Linux the image is
// mkfs.hfsplus's, filled and compressed by libdmg-hfsplus.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, readSync, symlinkSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const LIBDMG = { dmg: 'dmg', hfsplus: 'hfsplus', mkfs: 'mkfs.hfsplus' };

export function dmgTools(env, platform) {
  if (platform === 'darwin') return { kind: 'hdiutil' };
  if (!env.PF_DMG_TOOLS) {
    throw new Error('Set PF_DMG_TOOLS to a directory with dmg and hfsplus (libdmg-hfsplus) and mkfs.hfsplus (hfsprogs). See README.md.');
  }
  const tools = { kind: 'libdmg' };
  for (const [key, name] of Object.entries(LIBDMG)) {
    const path = resolve(env.PF_DMG_TOOLS, name);
    try { accessSync(path, constants.X_OK); } catch { throw new Error(`PF_DMG_TOOLS: ${path} (${name}) is not executable.`); }
    tools[key] = path;
  }
  return tools;
}

export function fileSha256(path) {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(1 << 20);
  const fd = openSync(path, 'r');
  try {
    for (let n; (n = readSync(fd, buffer, 0, buffer.length, null)) > 0;) hash.update(buffer.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/** Every entry under DIR, DIR included and named PREFIX. Two trees are the same bundle when these lines are equal. */
export function treeOf(dir, prefix) {
  const lines = [];
  const walk = (path, name) => {
    const st = lstatSync(path);
    const mode = `0o${(st.mode & 0o7777).toString(8)}`;
    if (st.isSymbolicLink()) lines.push(`${name}\tl ${readlinkSync(path)}`);
    else if (st.isFile()) lines.push(`${name}\tf ${mode} ${fileSha256(path)}`);
    else if (st.isDirectory()) {
      lines.push(`${name}\td ${mode}`);
      for (const child of readdirSync(path)) walk(join(path, child), `${name}/${child}`);
    } else throw new Error(`${path}: not a file, directory or symlink`);
  };
  walk(dir, prefix);
  return lines.sort();
}

export function sameTree(got, want, what) {
  const has = new Set(got), wanted = new Set(want);
  const missing = want.filter(line => !has.has(line)), extra = got.filter(line => !wanted.has(line));
  if (!missing.length && !extra.length && got.length === want.length) return;
  const show = (label, lines) => lines.length ? [`${label} ${lines.slice(0, 5).join(', ')}${lines.length > 5 ? ` and ${lines.length - 5} more` : ''}`] : [];
  throw new Error(`${what} differs from the app: ${[...show('missing', missing), ...show('unexpected', extra)].join('; ').replaceAll('\t', ' ') || 'duplicate entries'}`);
}

function run(command, args) {
  try {
        // hfsplus prints a line or three per file: show stdout only when the tool fails.
    execFileSync(command, args, { stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1 << 28 });
  } catch (error) {
    const tail = String(error.stdout ?? '').trim().split('\n').slice(-5).join('\n');
    throw new Error(`${basename(command)} ${args[0]} failed (${error.status ?? error.signal ?? error.message})${tail ? `:\n${tail}` : ''}`);
  }
}

/** One block per entry for the catalog, then 10 % and 32 MiB headroom. */
function volumeSize(app) {
  let bytes = 0;
  const walk = path => {
    const st = lstatSync(path);
    bytes += 4096 + (st.isFile() ? Math.ceil(st.size / 4096) * 4096 : 0);
    if (st.isDirectory()) for (const child of readdirSync(path)) walk(join(path, child));
  };
  walk(app);
  const MiB = 1 << 20;
  return Math.ceil((bytes * 1.1 + 32 * MiB) / MiB) * MiB;
}

/** OUT and WORK must not exist. */
export function buildDmg({ app, out, volume, tools, work }) {
  if (lstatSync(out, { throwIfNoEntry: false })) throw new Error(`${out} exists`);
  mkdirSync(work);
  const name = basename(app);
  if (tools.kind === 'hdiutil') {
    const root = join(work, 'root');
    mkdirSync(root);
    run('/usr/bin/ditto', [app, join(root, name)]);
    symlinkSync('/Applications', join(root, 'Applications'));
    run('/usr/bin/hdiutil', ['create', '-quiet', '-volname', volume, '-srcfolder', root, '-fs', 'HFS+', '-format', 'UDZO', out]);
    return;
  }
  const image = join(work, 'volume.hfs');
  const fd = openSync(image, 'wx');
  try { ftruncateSync(fd, volumeSize(app)); } finally { closeSync(fd); }
  run(tools.mkfs, ['-v', volume, image]);
  const hfs = (...args) => run(tools.hfsplus, ['--symlinks=clone_link', '--special-modes=no', image, ...args]);
  hfs('mkdir', `/${name}`);
  hfs('chmod', (lstatSync(app).mode & 0o7777).toString(8), `/${name}`);
  hfs('addall', app, `/${name}`);
  hfs('symlink', '/Applications', '/Applications');
  run(tools.dmg, ['-c', 'zlib', 'build', image, out]);
}

/** treeOf lines of DMG's volume, without the hidden entries macOS may keep at its top (.fseventsd, .Trashes). */
export function dmgContents({ dmg, tools, work }) {
  mkdirSync(work);
  const root = join(work, 'root');
  mkdirSync(root);
  const volumeTree = () => readdirSync(root).filter(entry => !entry.startsWith('.')).flatMap(entry => treeOf(join(root, entry), entry)).sort();
  if (tools.kind === 'hdiutil') {
    run('/usr/bin/hdiutil', ['attach', '-quiet', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', root, dmg]);
    try { return volumeTree(); } finally { run('/usr/bin/hdiutil', ['detach', '-quiet', root]); }
  }
  const image = join(work, 'volume.hfs');
  run(tools.dmg, ['extract', dmg, image]);
  run(tools.hfsplus, [image, 'extractall', '/', root]);
  return volumeTree();
}
