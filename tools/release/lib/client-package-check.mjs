#!/usr/bin/env node
// A .node module beside or in app.asar means a polluted dependency tree.
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const isNative = name => /\.node$/i.test(name);
const posix = path => path.split(sep).join('/');
const message = error => error instanceof Error ? error.message : String(error);

export function walk(root, base = root, out = [], includeDirs = false) {
  for (const name of readdirSync(root)) {
    const path = join(root, name), st = lstatSync(path);
    if (st.isDirectory()) {
      if (includeDirs) out.push(posix(relative(base, path)));
      walk(path, base, out, includeDirs);
    } else out.push(posix(relative(base, path)));
  }
  return out.sort();
}

function asarEntries(file) {
  let fd;
  try { fd = openSync(file, 'r'); }
  catch (error) { throw new Error(`cannot open: ${message(error)}`); }
  try {
    const head = Buffer.alloc(16);
    if (readSync(fd, head, 0, 16, 0) !== 16) throw new Error('truncated app.asar header');
    const size = head.readUInt32LE(4);
    if (size < 16 || size > 64 * 1024 * 1024) throw new Error(`invalid app.asar header size ${size}`);
    const raw = Buffer.alloc(size);
    if (readSync(fd, raw, 0, size, 8) !== size) throw new Error('truncated app.asar header');
    const dataLength = fstatSync(fd).size - 8 - size;
    const length = raw.readUInt32LE(4);
    if (length < 2 || 8 + length > size) throw new Error(`invalid app.asar JSON header length ${length}`);
    let header;
    try { header = JSON.parse(raw.subarray(8, 8 + length).toString('utf8')); }
    catch (error) { throw new Error(`invalid app.asar JSON header: ${message(error)}`); }
    if (!header || typeof header.files !== 'object' || Array.isArray(header.files)) throw new Error('invalid app.asar file table');
    const out = [];
    const visit = (node, prefix) => {
      for (const [name, child] of Object.entries(node.files)) {
        if (!child || typeof child !== 'object' || Array.isArray(child)) throw new Error(`invalid app.asar entry ${prefix}${name}`);
        const path = `${prefix}${name}`;
        if (child.files !== undefined) {
          if (!child.files || typeof child.files !== 'object' || Array.isArray(child.files)) throw new Error(`invalid app.asar directory ${path}`);
          visit(child, `${path}/`);
        } else {
          out.push(path);
          if (child.link !== undefined || child.unpacked === true) continue;
          const offset = Number(child.offset), length = Number(child.size);
          if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 ||
              offset > dataLength || length > dataLength - offset) throw new Error(`invalid app.asar file range ${path}`);
        }
      }
    };
    visit(header, '');
    return out.sort();
  } finally { closeSync(fd); }
}

export function extractDmg(dmg, tools, work) {
  const root = join(work, 'root');
  mkdirSync(root);
  if (process.platform === 'darwin') {
    execFileSync('/usr/bin/hdiutil', ['attach', '-quiet', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', root, dmg], { stdio: 'ignore' });
    return { root, cleanup: () => execFileSync('/usr/bin/hdiutil', ['detach', '-quiet', root], { stdio: 'ignore' }) };
  }
  if (!tools) throw new Error('DMG tools directory required (--dmg-tools or PF_DMG_TOOLS)');
  const dmgTool = join(tools, 'dmg'), hfs = join(tools, 'hfsplus');
  for (const tool of [dmgTool, hfs]) if (!existsSync(tool)) throw new Error(`DMG tool missing: ${tool}`);
  const image = join(work, 'volume.hfs');
  try { execFileSync(dmgTool, ['extract', dmg, image], { stdio: ['ignore', 'ignore', 'pipe'] }); }
  catch (error) { throw new Error(`DMG extract failed: ${message(error)}`); }
  try { execFileSync(hfs, ['--symlinks=clone_link', image, 'extractall', '/', root], { stdio: ['ignore', 'ignore', 'pipe'] }); }
  catch (error) { throw new Error(`DMG contents unreadable: ${message(error)}`); }
  return { root, cleanup: () => {} };
}

export function extractInstaller(installer, work) {
  // On a first download a progress line comes before the path.
  const sevenZip = process.env.ELECTRON_BUILDER_7ZIP_PATH ?? execFileSync(process.execPath, ['-e',
    "require('app-builder-lib/out/toolsets/7zip').getPath7za().then(path => process.stdout.write(path))"],
    { cwd: import.meta.dirname, encoding: 'utf8' }).split('\n').at(-1);
  const unpack = (file, name) => {
    const to = join(work, name);
    mkdirSync(to);
    execFileSync(sevenZip, ['x', '-y', '-bso0', `-o${to}`, file]);
    return to;
  };
  return unpack(join(unpack(installer, 'installer'), '$PLUGINSDIR/app-64.7z'), 'app');
}

function checkAsars(errors, paths, load) {
  if (!paths.length) { errors.push('missing app.asar'); return 0; }
  let total = 0;
  for (const path of paths) {
    let entries;
    try { entries = asarEntries(load(path)); }
    catch (error) { errors.push(`unreadable app.asar ${path}: ${message(error)}`); continue; }
    total += entries.length;
    for (const hit of entries.filter(isNative)) errors.push(`app.asar ${path}: ${hit}`);
  }
  return total;
}

export function checkClientPackage(file, { dmgTools = '' } = {}) {
  const absolute = resolve(file);
  const platform = /\.dmg$/i.test(absolute) ? 'mac' : /\.exe$/i.test(absolute) ? 'windows' : /\.(?:tar\.gz|tgz)$/i.test(absolute) ? 'linux' : undefined;
  if (!platform) throw new Error(`unknown client package type: ${file}`);
  const errors = [];
  if (platform !== 'linux') {
    const work = mkdtempSync(join(tmpdir(), 'pf-client-check-'));
    try {
      const { root, cleanup } = platform === 'mac' ? extractDmg(absolute, dmgTools, work)
        : { root: extractInstaller(absolute, work), cleanup: () => {} };
      try {
        const tree = walk(root);
        for (const hit of tree.filter(isNative)) errors.push(`package: ${hit}`);
        const asars = tree.filter(path => path === 'app.asar' || path.endsWith('/app.asar'));
        const entries = checkAsars(errors, asars, path => join(root, path));
        if (errors.length) return { ok: false, platform, file: absolute, errors };
        return { ok: true, platform, file: absolute, asars, entries, outer: tree.length };
      } finally { cleanup(); }
    } finally { rmSync(work, { recursive: true, force: true }); }
  }
  let listed;
  try { listed = execFileSync('tar', ['-tzf', absolute], { encoding: 'utf8', maxBuffer: 64 << 20 }); }
  catch (error) { return { ok: false, platform, file: absolute, errors: [`linux package unreadable: ${message(error)}`] }; }
  const raw = listed.split('\n').filter(Boolean);
  const entries = raw.map(path => path.replace(/^\.\//, ''));
  for (const hit of entries.filter(isNative)) errors.push(`package: ${hit}`);
  const asars = raw.filter(path => /(?:^|\/)app\.asar$/.test(path));
  const work = mkdtempSync(join(tmpdir(), 'pf-client-check-'));
  try {
    const asarEntriesRead = checkAsars(errors, asars, path => {
      execFileSync('tar', ['-xzf', absolute, '-C', work, '--', path], { stdio: ['ignore', 'ignore', 'pipe'] });
      const extracted = join(work, path);
      if (!existsSync(extracted)) throw new Error('app.asar extraction produced no file');
      return extracted;
    });
    if (errors.length) return { ok: false, platform, file: absolute, errors };
    return { ok: true, platform, file: absolute, asars: asars.map(path => path.replace(/^\.\//, '')), entries: asarEntriesRead, outer: entries.length };
  } finally { rmSync(work, { recursive: true, force: true }); }
}

let isMain = false;
try { isMain = !!process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]); } catch {}
if (isMain) {
  let parsed;
  try {
    parsed = parseArgs({ allowPositionals: true, options: { 'dmg-tools': { type: 'string', default: process.env.PF_DMG_TOOLS ?? '' } } });
  } catch (error) { console.error(`client-package-check: ${message(error)}`); process.exit(2); }
  if (!parsed.positionals.length) {
    console.error('usage: client-package-check.mjs [--dmg-tools DIR] <client.dmg|linux.tar.gz|windows.exe>...');
    process.exit(2);
  }
  let failed = false;
  for (const file of parsed.positionals) {
    try {
      const result = checkClientPackage(file, { dmgTools: parsed.values['dmg-tools'] });
      if (result.ok) {
        console.log(`OK ${result.platform} ${file}: outer ${result.outer} entries, app.asar ${result.asars.join(', ')} (${result.entries} entries), 0 .node`);
      } else {
        failed = true;
        for (const line of result.errors) console.error(`FAIL ${result.platform} ${result.file}: ${line}`);
      }
    } catch (error) {
      failed = true;
      console.error(`FAIL ${file}: ${message(error)}`);
    }
  }
  process.exitCode = failed ? 1 : 0;
}
