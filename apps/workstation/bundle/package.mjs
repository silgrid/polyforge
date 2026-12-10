// Packs one architecture of a Bundle (bundle/README.md「打包」, interface I3; release layout and tree digest:
// boot/CONTRACT.md §I2). One run writes five component ZIPs (pf → bin/, runtime → runtime/, station → station/, web →
// web/, workflows → workflows/) and the signed schema-2 Bundle envelope naming them by sha256/size/expanded/tree (plus `stage0` and
// `security`, the fields the host's image check reads, service/host-image.ts; informational for a Bundle:
// requires.base stays the gate). No release.json any more: images carry no seed (boot/CONTRACT.md 附录 B), stage 0
// and stage 1 write .release.json. No old single-ZIP format either: /bundle/dev2 stays frozen at dev.28, the last
// Bundle a dev.22–25 runtime can run.
// The output is a function of the inputs, --published and the key: Ed25519 signatures are deterministic and the ZIPs
// fix order, timestamps and permissions.
// bin/pf.mjs is the TS pf, one JavaScript file the same for both architectures, and bin/pf the wrapper that runs it on
// the release's own Node, runtime/bin/node (CONTRACT 附录 I); the built-in AIHub is the Go executable
// station/aihub/aihub (`pf aihub` hands over to it), the one pinned digest; Node and the AIHub are the ELF files whose
// architecture is checked; the station is the esbuild bundle station/station.mjs (build-station.mjs, A1 H1) built here from
// the service sources, stamped with bin/pf's own version and commit.
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createReadStream, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEnvelope, keyIdFor, verifyEnvelope } from '../channel/envelope.mjs';
import { buildStation, STATION_ENTRIES } from './build-station.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const service = join(here, '..', 'service');
const defaultLauncher = join(here, '..', 'launcher');
const defaultMigrate = join(here, '..', 'migrate-v02');
const machines = new Map([['amd64', 62], ['arm64', 183]]);
// envelope.mjs's version rule (no v prefix, no build metadata); pre-release numbers without leading zeros (SemVer).
const versionPattern = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const entryName = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const webAsset = /\.(?:avif|css|gif|ico|jpe?g|js|json|mjs|otf|png|svg|ttf|wasm|webp|woff2?)$/;
// pf's routing skill and the output-format skill ship inside the station tree (station/skills/<name>), linked into the
// harnesses' skill directories by the station (session-skills.ts). Both come from the pf artifact (skills/<name> of the
// commit that built pf, like workflows/), and each must have its SKILL.md. Images carry neither the skills nor the Pi
// extensions.
const artifactSkills = Object.freeze(['polyforge', 'output-format']);
/**
 * bin/pf (CONTRACT 附录 I): the TS pf, bin/pf.mjs beside it, on this release's Node. Every caller runs it by its
 * absolute path (stage 0's run-pf, stage 1, the station's PF_STATION_PF), so $0 names the release; it forks nothing
 * and keeps its pid.
 */
export const PF_WRAPPER = '#!/bin/sh\n'
  + 'case $0 in /*/bin/pf) ;; *) echo "pf: run by an absolute path ending in /bin/pf, not $0" >&2; exit 70 ;; esac\n'
  + 'exec "${0%/bin/pf}/runtime/bin/node" "${0%/pf}/pf.mjs" "$@"\n';
/** The release's Node (CONTRACT 附录 I): the runtime component. */
export const NODE_ENTRY = 'runtime/bin/node';
/** The built-in AIHub executable inside the station component (附录 D2). */
export const AIHUB_ENTRY = 'station/aihub/aihub';
/**
 * station/src.ts of a dev.29+ Bundle: not the station (station/station.mjs is) but the file a stage 1 up to dev.28
 * requires before it installs a download (launcher/release.mjs verifyLayout: a non-empty station/src.ts), so that
 * stage 1 can stage this Bundle in the dev.28 → dev.29 upgrade. Transition code: delete it once no host runs a stage
 * 1 older than dev.29.
 */
const stationPlaceholder = join(here, 'station-src.ts');

/** Component name → release root (CONTRACT.md §I2.1). Payload order is this order. */
export const COMPONENTS = Object.freeze([['pf', 'bin'], ['runtime', 'runtime'], ['station', 'station'], ['web', 'web'], ['workflows', 'workflows']]);
/** Stage 1 entry points stage 0 requires (CONTRACT.md §I1.7 step 7). */
export const LAUNCHER_REQUIRED = Object.freeze(['supervise.mjs', 'cli.mjs', 'settle.mjs']);
/** The v0.2 migration files the station and the two skills use (migrateEntries). */
export const MIGRATE_REQUIRED = Object.freeze(['export-v02.mjs', 'import-v02.mjs', 'kit.mjs', 'manifest.schema.json', 'skills/export-v02/SKILL.md',
  'skills/import-v02/SKILL.md']);
// Limits of the dev.22–25 extractor (runtime.mjs maxArchive/maxExpanded, 20000 members, 512-byte names, 32 parts),
// also the new launcher's totals (plan-v2 §4.2): a Bundle over them would be refused by somebody.
export const LIMITS = Object.freeze({ archive: 256 * 1024 * 1024, expanded: 512 * 1024 * 1024, members: 20000, nameBytes: 512, parts: 32 });

class UsageError extends Error {}
class LayoutError extends Error {
  constructor(detail) {
    super(`release-layout-invalid: ${detail}`);
    this.code = 'release-layout-invalid';
  }
}

// ------------------------------------------------------------------------------------------------ pf-tree-v1
/** One manifest line of CONTRACT.md §I2.3 for a regular file. PATH is a string or raw bytes. */
export function treeLine({ path, sha256, size, exec }) {
  return Buffer.concat([Buffer.from(`${sha256} ${exec ? 'x' : '-'} ${size} `), Buffer.from(path), Buffer.from('\n')]);
}

/** The manifest bytes of FILES ({path, sha256, size, exec}), sorted by the bytes of the whole path. */
export function treeManifest(files) {
  const lines = files.map(file => ({ key: Buffer.from(file.path), line: treeLine(file) }));
  lines.sort((a, b) => Buffer.compare(a.key, b.key));
  return Buffer.concat(lines.map(item => item.line));
}

export const treeOf = files => createHash('sha256').update(treeManifest(files)).digest('hex');

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/** Every regular file under DIR/ROOT as {path, sha256, size, exec}, with the CONTRACT.md §I2.1 type and name rules. */
export function scanTree(dir, root) {
  const files = [];
  const walk = (absolute, prefix) => {
    for (const raw of readdirSync(absolute, { encoding: 'buffer' })) {
      let name;
      try { name = strictUtf8.decode(raw); } catch { throw new LayoutError(`${prefix}: a name is not UTF-8`); }
      if (name === '.' || name === '..' || raw.some(byte => byte < 0x20 || byte === 0x7f)) {
        throw new LayoutError(`${prefix}: invalid name ${JSON.stringify(name)}`);
      }
      const path = `${prefix}/${name}`;
      const child = join(absolute, name);
      const info = lstatSync(child);
      if (info.isDirectory()) walk(child, path);
      else if (info.isFile()) {
        const content = readFileSync(child);
        files.push({ path, sha256: createHash('sha256').update(content).digest('hex'), size: content.length, exec: (info.mode & 0o111) !== 0 });
      } else throw new LayoutError(`${path}: not a regular file or directory`);
    }
  };
  let info;
  try { info = lstatSync(join(dir, root)); } catch { throw new LayoutError(`${root}: missing`); }
  if (!info.isDirectory()) throw new LayoutError(`${root}: not a directory`);
  walk(join(dir, root), root);
  return files;
}

/** The five trees of a release directory after the CONTRACT.md §I2.1 layout checks (.release.json optional). */
export function scanRelease(dir) {
  const roots = COMPONENTS.map(([, root]) => root);
  for (const name of readdirSync(dir)) {
    if (name === '.release.json') {
      if (!lstatSync(join(dir, name)).isFile()) throw new LayoutError('.release.json: not a regular file');
    } else if (!roots.includes(name)) throw new LayoutError(`unexpected top-level entry ${JSON.stringify(name)}`);
  }
  const trees = {};
  for (const [component, root] of COMPONENTS) trees[component] = treeOf(scanTree(dir, root));
  const bin = readdirSync(join(dir, 'bin')).sort();
  if (bin.join() !== 'pf,pf.mjs' || bin.some(name => !lstatSync(join(dir, 'bin', name)).isFile())) {
    throw new LayoutError('bin/ must hold exactly the regular files pf and pf.mjs');
  }
  return trees;
}

// ------------------------------------------------------------------------------------------------ inputs
// One ZIP writer for every archive of a run. It hashes the bytes it writes, so the trees are computed from the archived
// bytes, and validates the ELF headers of Node and the AIHub, and the AIHub's pinned digest (also on a cross-arch host).
const zipWriter = String.raw`
import hashlib, json, os, stat, struct, sys, zipfile

spec = json.load(sys.stdin)
machine, pinned = int(spec['machine']), spec['pinned']
result = []
for archive in spec['archives']:
    members = []
    with zipfile.ZipFile(archive['output'], 'x', allowZip64=False) as bundle:
        for path, name, mode in archive['entries']:
            info = zipfile.ZipInfo(name)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3
            info.external_attr = (stat.S_IFREG | mode) << 16
            digest, size = hashlib.sha256(), 0
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as source:
                if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
                    sys.exit(f'Expected a regular file for {name}.')
                with bundle.open(info, 'w') as dest:
                    if name in spec['elf']:
                        header = source.read(64)
                        if (len(header) != 64 or header[:7] != b'\x7fELF\x02\x01\x01' or header[7] not in (0, 3)
                            or struct.unpack_from('<H', header, 16)[0] not in (2, 3)
                            or struct.unpack_from('<HI', header, 18) != (machine, 1)):
                            sys.exit(f'{spec["elf"][name]} must be a 64-bit Linux ELF executable for the requested architecture.')
                        digest.update(header)
                        size += len(header)
                        dest.write(header)
                    while chunk := source.read(1024 * 1024):
                        digest.update(chunk)
                        size += len(chunk)
                        dest.write(chunk)
            if name in pinned and digest.hexdigest() != pinned[name]:
                sys.exit(f'{spec["elf"][name]} SHA-256 does not match the pinned digest.')
            members.append([name, digest.hexdigest(), size, mode])
    result.append(members)
json.dump(result, sys.stdout)
`;

async function directory(path) {
  if (!(await lstat(path)).isDirectory()) throw new Error(`Expected a directory: ${path}`);
  return realpath(path);
}

async function fileEntry(path, name, mode) {
  const stat = await lstat(path);
  if (!stat.isFile()) throw new Error(`Expected a regular file: ${path}`);
  return [path, name, mode ?? (stat.mode & 0o111 ? 0o755 : 0o644)];
}

async function tree(root, prefix, allowedFile) {
  const entries = [];
  async function walk(dir, parent) {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      const name = `${parent}/${item.name}`;
      if (!entryName.test(item.name)) throw new Error(`Unexpected bundle input: ${path}`);
      if (item.isDirectory()) await walk(path, name);
      else {
        if (allowedFile && !allowedFile.test(item.name)) throw new Error(`Unexpected bundle input: ${path}`);
        entries.push(await fileEntry(path, name, allowedFile ? 0o644 : undefined));
      }
    }
  }
  await walk(root, prefix);
  return entries;
}

// The station's Pi extensions (pi-extensions/PROTOCOL.md), loaded with `pi -e` by native sessions: the whole tree
// but its tests, as TypeScript sources and the license/protocol notes. Anything else there is refused, so a module an
// extension imports cannot be left out silently.
async function piExtensionEntries() {
  const entries = [];
  async function walk(dir, parent) {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      if (!entryName.test(item.name)) throw new Error(`Unexpected bundle input: ${path}`);
      if (item.isDirectory()) {
        if (item.name !== 'test') await walk(path, `${parent}/${item.name}`);
      } else if (/\.(?:test|spec)\.ts$/.test(item.name)) {
        continue;
      } else if (/\.(?:ts|md)$/.test(item.name) && !/\.d\.ts$/.test(item.name)) {
        entries.push(await fileEntry(path, `${parent}/${item.name}`, 0o644));
      } else {
        throw new Error(`Unexpected bundle input: ${path}`);
      }
    }
  }
  await walk(await directory(join(service, 'pi-extensions')), 'station/pi-extensions');
  return entries;
}

/** The files the station's code opens by path beside itself (build-station.mjs header), all required. */
const STATION_FILES = Object.freeze(['adapters/claude-workspace-mcp.mjs', 'adapters/oci-fixup.mjs', 'adapters/pi-restricted-extension.mjs',
  'adapters/workspace-worker.py',
  'pi-extensions/bg-tasks/index.ts', 'pi-extensions/subagents/index.ts', 'pi-extensions/workflow-author/index.ts',
  'pi-extensions/policy/index.ts']);

/**
 * The station component but stage 1, the AIHub, the skills and the migration tools: the two files build-station.mjs
 * wrote into BUILT (station.mjs, hub-key.mjs), station/src.ts (the transition placeholder), package.json (`type:
 * module` for the TypeScript the Pi extensions are), the adapters' runtime files (`*.mjs` that node or pi load by path,
 * `*.py`) and the Pi extensions. No service/*.ts: station.mjs carries them.
 */
async function stationEntries(built) {
  const entries = [await fileEntry(join(service, 'package.json'), 'station/package.json', 0o644),
    await fileEntry(stationPlaceholder, 'station/src.ts', 0o644)];
  for (const file of Object.keys(STATION_ENTRIES)) entries.push(await fileEntry(join(built, file), `station/${file}`, 0o644));
  const adapters = await directory(join(service, 'adapters'));
  const runtime = [];
  for (const name of (await readdir(adapters)).sort()) {
    if (entryName.test(name) && /\.(?:mjs|py)$/.test(name) && !/\.test\.mjs$/.test(name)) {
      runtime.push(await fileEntry(join(adapters, name), `station/adapters/${name}`, 0o644));
    }
  }
  // Loaded outside the bundle, they can reach only node: modules and each other.
  await checkImports(runtime, new Set(runtime.map(entry => entry[1])), 'Adapter');
  entries.push(...runtime, ...await piExtensionEntries());
  for (const name of STATION_FILES) {
    if (!entries.some(entry => entry[1] === `station/${name}`)) throw new Error(`Missing production service file: ${name}`);
  }
  return entries;
}

/**
 * bin/pf.mjs (CONTRACT 附录 I): the TS pf, one JavaScript file that `node --check` accepts (an ELF is refused).
 * Answers its `--json version` ({version, commit}), the stamp the station gets.
 */
export function checkPf(path) {
  const bytes = readFileSync(path);
  if (bytes.subarray(0, 4).equals(Buffer.from('\x7fELF', 'latin1'))) throw new Error('bin/pf.mjs must be the TS pf, one JavaScript file, not an ELF executable.');
  const checked = spawnSync(process.execPath, ['--check', path], { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
  if (checked.status !== 0) throw new Error(`bin/pf.mjs does not pass node --check: ${checked.stderr.trim().split('\n').find(line => /Error/.test(line)) ?? 'syntax error'}`);
  const home = mkdtempSync(join(tmpdir(), 'pf-package-version-'));
  try {
    const answer = spawnSync(process.execPath, [path, '--json', 'version'], { encoding: 'utf8', timeout: 30_000,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, NODE_COMPILE_CACHE: join(home, 'cache') } });
    let parsed;
    try { parsed = JSON.parse(answer.stdout); } catch { parsed = null; }
    if (answer.status !== 0 || typeof parsed?.version !== 'string' || !parsed.version) throw new Error('bin/pf.mjs --json version gives no version.');
    return { version: parsed.version, commit: typeof parsed.commit === 'string' ? parsed.commit : '' };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

// Relative and bare specifiers of static imports, re-exports and dynamic imports with a literal argument.
const importPattern = /(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s+)(['"])([^'"\n]+)\1/gm;

/**
 * Stage 1 (CONTRACT.md §I1.8) → station/launcher/. Include rule, explicit so a module cannot go missing silently:
 *   - every `*.mjs` and `*.md` file at any depth, mode 0644;
 *   - left out: directories named `test` or `fixtures`, and `*.test.mjs`;
 *   - anything else is refused;
 *   - supervise.mjs, cli.mjs and settle.mjs must be at the top;
 *   - every import of a packaged module is a `node:`/builtin module or a relative path to another packaged launcher
 *     module (the Bundle has no node_modules, and ../ outside the launcher does not exist in a release).
 */
export async function launcherEntries(launcherDir) {
  let root;
  try { root = await directory(launcherDir); } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Missing the stage 1 launcher directory: ${launcherDir}`);
    throw error;
  }
  const entries = [];
  async function walk(dir, parent) {
    for (const item of (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(dir, item.name);
      if (!entryName.test(item.name)) throw new Error(`Unexpected launcher input: ${path}`);
      if (item.isDirectory()) {
        if (item.name !== 'test' && item.name !== 'fixtures') await walk(path, `${parent}/${item.name}`);
      } else if (/\.test\.mjs$/.test(item.name)) {
        continue;
      } else if (/\.(?:mjs|md)$/.test(item.name)) {
        entries.push(await fileEntry(path, `${parent}/${item.name}`, 0o644));
      } else {
        throw new Error(`Unexpected launcher input: ${path}`);
      }
    }
  }
  await walk(root, 'station/launcher');
  for (const name of LAUNCHER_REQUIRED) {
    if (!entries.some(entry => entry[1] === `station/launcher/${name}`)) throw new Error(`Missing stage 1 launcher file: launcher/${name}`);
  }
  await checkImports(entries, new Set(entries.map(entry => entry[1])), 'Launcher');
  return entries;
}

/** The import/export problems of the .mjs ENTRIES ([path, name]): only builtins and relative paths to NAMES. */
async function checkImports(entries, names, what) {
  for (const [path, name] of entries) {
    if (!name.endsWith('.mjs')) continue;
    for (const [, , specifier] of (await readFile(path, 'utf8')).matchAll(importPattern)) {
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        const target = posix.normalize(posix.join(posix.dirname(name), specifier));
        if (!names.has(target)) throw new Error(`${what} module ${name} imports ${specifier}, which the Bundle would not contain.`);
      } else if (!isBuiltin(specifier)) {
        throw new Error(`${what} module ${name} imports ${specifier}: only node: modules and ${what.toLowerCase()} files are in a Bundle.`);
      }
    }
  }
}

/**
 * The v0.2 migration (V/workstation/migrate-v02, lanes MIG-EXP/MIG-IMP) → the station tree. Include rule, explicit:
 *   - skills/import-v02/** → station/skills/import-v02/** (the station links skills/<name>, session-skills.ts; the
 *     SKILL finds the script at ../../migrate-v02/import-v02.mjs);
 *   - everything else → station/migrate-v02/** (the export skill stays beside its script: the station links
 *     migrate-v02/skills/export-v02 and names the published export skill kit.mjs builds from export-v02.mjs + that
 *     SKILL.md, import-v02-upload.ts);
 *   - `*.mjs`, `*.md`, `*.json` at any depth, mode 0644; directories `test`, `*.test.mjs` and the type declarations
 *     `*.d.mts` left out;
 *     anything else (or a symlink) is refused;
 *   - MIGRATE_REQUIRED must exist; a module imports only node: modules or another shipped migration file.
 */
export async function migrateEntries(migrateDir) {
  let root;
  try { root = await directory(migrateDir); } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Missing the v0.2 migration directory: ${migrateDir}`);
    throw error;
  }
  const entries = [];
  async function walk(dir, rel) {
    for (const item of (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(dir, item.name);
      const child = rel ? `${rel}/${item.name}` : item.name;
      if (!entryName.test(item.name)) throw new Error(`Unexpected migration input: ${path}`);
      if (item.isDirectory()) {
        if (item.name !== 'test') await walk(path, child);
      } else if (/\.(?:test\.mjs|d\.mts)$/.test(item.name)) {
        continue;
      } else if (/\.(?:mjs|md|json)$/.test(item.name)) {
        const name = child.startsWith('skills/import-v02/') ? `station/skills/import-v02/${child.slice('skills/import-v02/'.length)}` : `station/migrate-v02/${child}`;
        entries.push(Object.assign(await fileEntry(path, name, 0o644), { rel: child }));
      } else {
        throw new Error(`Unexpected migration input: ${path}`);
      }
    }
  }
  await walk(root, '');
  for (const name of MIGRATE_REQUIRED) {
    if (!entries.some(entry => entry.rel === name)) throw new Error(`Missing migration file: migrate-v02/${name}`);
  }
  await checkImports(entries, new Set(entries.map(entry => entry[1])), 'Migration');
  return entries.map(([path, name, mode]) => [path, name, mode]);
}

/**
 * The layout rules of the whole entry list (CONTRACT.md §I2.1 and the extractors' limits): exactly the five roots
 * (each present), bin/ holds only pf and pf.mjs, stage 1 and the release's Node present, unique names.
 */
export function checkEntries(entries) {
  const roots = COMPONENTS.map(([, root]) => root);
  const seen = new Set();
  for (const [, name] of entries) {
    const parts = name.split('/');
    if (!roots.includes(parts[0]) || parts.length < 2) throw new Error(`Bundle entry outside bin/, runtime/, station/, web/, workflows/: ${name}`);
    if (parts[0] === 'bin' && name !== 'bin/pf' && name !== 'bin/pf.mjs') throw new Error(`bin/ may hold only pf and pf.mjs: ${name}`);
    if (parts.some(part => !entryName.test(part))) throw new Error(`Invalid bundle entry name: ${name}`);
    if (Buffer.byteLength(name) > LIMITS.nameBytes || parts.length > LIMITS.parts) throw new Error(`Bundle entry name too long: ${name}`);
    if (seen.has(name)) throw new Error(`Duplicate bundle entry: ${name}`);
    seen.add(name);
  }
  for (const root of roots) if (!entries.some(([, name]) => name.startsWith(`${root}/`))) throw new Error(`Empty component root: ${root}/`);
  for (const name of [...LAUNCHER_REQUIRED.map(file => `station/launcher/${file}`), 'bin/pf', 'bin/pf.mjs', NODE_ENTRY,
    ...Object.keys(STATION_ENTRIES).map(file => `station/${file}`),
    'station/src.ts', AIHUB_ENTRY, 'web/index.html']) {
    if (!seen.has(name)) throw new Error(`Missing bundle entry: ${name}`);
  }
  if (entries.length > LIMITS.members) throw new Error(`More than ${LIMITS.members} bundle entries.`);
}

async function signingKey() {
  const parts = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 8192) throw new Error('Ed25519 private key input is too large.');
    parts.push(chunk);
  }
  let key;
  try { key = createPrivateKey(Buffer.concat(parts)); }
  catch { throw new Error('Expected an Ed25519 private key PEM on standard input.'); }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 private key PEM on standard input.');
  return key;
}

function contains(root, path) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

async function fileDigest(path) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { sha256: hash.digest('hex'), size };
}

const usage = 'Usage: node package.mjs --version V --channel C --arch amd64|arm64 --pf-artifact DIR --aihub-sha256 HEX --runtime DIR\n'
  + '  --web DIR --out DIR --published YYYY-MM-DDTHH:MM:SSZ --requires-base N --key-name NAME [--expect-key-id ID]\n'
  + '  [--origin https://… (repeatable, 1–8)] [--launcher DIR] [--migrate DIR] [--stage0 N (default 3)] [--security true|false]\n'
  + '  [--official-history PREVIOUS_OFFICIAL_JSON] < PRIVATE_KEY_PEM';
const single = ['version', 'channel', 'arch', 'pf-artifact', 'aihub-sha256', 'runtime', 'web', 'out', 'published', 'requires-base', 'key-name', 'expect-key-id', 'launcher',
  'migrate', 'stage0', 'security', 'official-history'];
/**
 * The official set (pf-core workflow/official.ts) of the factory lanes the Bundle carries, covered by its signature: a
 * host's start installs the lanes and tells an untouched one from an edited one by it (workflow/installed.ts).
 */
export const OFFICIAL_ENTRY = 'workflows/_official.json';
const required = ['version', 'channel', 'arch', 'pf-artifact', 'aihub-sha256', 'runtime', 'web', 'out', 'published', 'requires-base', 'key-name'];

function parseArgs(args) {
  const named = { origin: [] };
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i]?.startsWith('--') ? args[i].slice(2) : null;
    const value = args[i + 1];
    if (!name || value === undefined || value === '' || !(name === 'origin' || single.includes(name)) || (name !== 'origin' && name in named)) {
      throw new UsageError(usage);
    }
    if (name === 'origin') named.origin.push(value);
    else named[name] = value;
  }
  for (const name of required) if (!(name in named)) throw new UsageError(usage);
  return named;
}

function checkOrigins(origins) {
  if (!origins.length) return undefined;
  if (origins.length > 8 || new Set(origins).size !== origins.length) throw new Error('Expected 1–8 distinct --origin values.');
  for (const origin of origins) {
    let url;
    try { url = new URL(origin); } catch { url = null; }
    // CONTRACT.md §I6.3: Bundle origins are https only, each a bare origin (no path, no trailing slash).
    if (!url || url.protocol !== 'https:' || url.origin !== origin) throw new Error(`Invalid --origin ${JSON.stringify(origin)}: want a bare https:// origin.`);
  }
  return origins;
}

async function main(args) {
  const o = parseArgs(args);
  const { version, channel, arch } = o;
  const match = versionPattern.exec(version);
  if (!match || version.length > 128 || match[1]?.split('.').some(part => /^0[0-9]+$/.test(part))) {
    throw new Error('Expected an exact SemVer version without v prefix or build metadata.');
  }
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(channel)) throw new Error('Invalid release channel.');
  if (!machines.has(arch)) throw new Error('Expected architecture arm64 or amd64.');
  if (!/^[a-f0-9]{64}$/.test(o['aihub-sha256'])) throw new Error('Expected a pinned lowercase SHA-256 for aihub.');
  if (!/^[1-9][0-9]{0,8}$/.test(o['requires-base'])) throw new Error('Expected --requires-base as a positive integer.');
  const base = Number(o['requires-base']);
  // The stage 0 version of the image this release goes out with (base.json stage0) and the security flag (IMGUPD).
  if (!/^[1-9][0-9]{0,3}$/.test(o.stage0 ?? '3')) throw new Error('Expected --stage0 as a positive integer.');
  if (!['true', 'false'].includes(o.security ?? 'false')) throw new Error('Expected --security true or false.');
  const stage0 = Number(o.stage0 ?? '3');
  const security = o.security === 'true';
  const origins = checkOrigins(o.origin);

  const artifact = await directory(resolve(o['pf-artifact']));
  const workflows = await directory(join(artifact, 'workflows'));
  const web = await directory(resolve(o.web));
  const launcherInput = resolve(o.launcher ?? defaultLauncher);
  const migrateInput = resolve(o.migrate ?? defaultMigrate);
  const pf = await fileEntry(join(artifact, 'pf'), 'bin/pf.mjs', 0o644);
  const stamp = checkPf(pf[0]);
  // runtime/: the release's Node (bin/node, its architecture's ELF) and its LICENSE, nothing else.
  const runtime = await directory(resolve(o.runtime));
  if ((await readdir(runtime)).sort().join() !== 'LICENSE,bin' || (await readdir(join(runtime, 'bin'))).join() !== 'node') {
    throw new Error('Expected --runtime to hold exactly bin/node and LICENSE.');
  }
  const node = await fileEntry(join(runtime, 'bin', 'node'), NODE_ENTRY, 0o755);
  const nodeLicense = await fileEntry(join(runtime, 'LICENSE'), 'runtime/LICENSE', 0o644);
  const aihub = await fileEntry(join(artifact, 'aihub'), AIHUB_ENTRY, 0o755);
  const webIndex = await fileEntry(join(web, 'index.html'), 'web/index.html', 0o644);
  const webEntries = await tree(await directory(join(web, 'assets')), 'web/assets', webAsset);
  if (!(await lstat(webIndex[0])).size || !webEntries.some(entry => /\.m?js$/.test(entry[1]))) {
    throw new Error('Expected a built web index.html and JavaScript assets.');
  }
  const workflowEntries = await tree(workflows, 'workflows');
  if (!workflowEntries.some(entry => /^workflows\/[^/]+\/workflow\.yaml$/.test(entry[1]))) {
    throw new Error('Expected at least one workflows/<lane>/workflow.yaml file.');
  }
  if (workflowEntries.some(entry => entry[1] === OFFICIAL_ENTRY)) throw new Error(`${OFFICIAL_ENTRY} is written by the packer, not taken from the pf artifact.`);
  if (!workflowEntries.some(entry => entry[1].startsWith('workflows/_shared/'))) throw new Error('Expected workflows/_shared/, the tree every lane falls back on.');
  // skills/polyforge and skills/output-format come from the commit that built pf, like workflows/.
  const skillEntries = [];
  for (const name of artifactSkills) {
    const prefix = `station/skills/${name}`;
    let entries;
    try { entries = await tree(await directory(join(artifact, 'skills', name)), prefix); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      entries = [];
    }
    if (!entries.some(entry => entry[1] === `${prefix}/SKILL.md`)) {
      throw new Error(`Expected skills/${name}/SKILL.md in the pf artifact, from the commit that built pf.`);
    }
    skillEntries.push(...entries);
  }
  const built = await mkdtemp(join(tmpdir(), 'pf-station-build-'));
  try {
    const official = await officialEntry(workflows, version, o['official-history'], built);
    const wrapper = join(built, 'pf-wrapper');
    await writeFile(wrapper, PF_WRAPPER);
    await pack({ o, version, channel, arch, base, stage0, security, origins, artifact, web, runtime, launcherInput, migrateInput, built,
      entries: [[wrapper, 'bin/pf', 0o755], pf, node, nodeLicense, aihub, webIndex, ...webEntries, ...workflowEntries, official, ...skillEntries], stamp });
  } finally { await rm(built, { recursive: true, force: true }); }
}

/**
 * The official set of the lanes under WORKFLOWS for VERSION, written under SCRATCH as the Bundle entry OFFICIAL_ENTRY;
 * HISTORY, the previous release's _official.json, carries its official hashes forward.
 */
async function officialEntry(workflows, version, history, scratch) {
  const { buildOfficialSet, parseOfficialSet } = await import('../../../packages/pf-core/src/workflow/official.ts');
  const previous = history === undefined ? null : parseOfficialSet(await readFile(resolve(history), 'utf8'));
  const file = join(scratch, '_official.json');
  await writeFile(file, JSON.stringify(buildOfficialSet(workflows, version, previous), null, 2) + '\n');
  return fileEntry(file, OFFICIAL_ENTRY, 0o644);
}

/** Builds the station into BUILT, then lays out, signs and writes the Bundle (main's second half). */
async function pack({ o, version, channel, arch, base, stage0, security, origins, artifact, web, runtime, launcherInput, migrateInput, built, entries: inputs, stamp }) {
  await buildStation({ out: built, ...stamp });
  const entries = [...inputs, ...await stationEntries(built), ...await launcherEntries(launcherInput), ...await migrateEntries(migrateInput)];
  entries.sort((a, b) => Buffer.compare(Buffer.from(a[1]), Buffer.from(b[1])));
  checkEntries(entries);
  const key = await signingKey();
  const keyId = keyIdFor(createPublicKey(key), o['key-name']);
  if (o['expect-key-id'] !== undefined && keyId !== o['expect-key-id']) {
    throw new Error(`The signing key is ${keyId}, expected ${o['expect-key-id']}.`);
  }

  await mkdir(resolve(o.out), { recursive: true });
  const out = await directory(resolve(o.out));
  const launcherReal = await realpath(launcherInput);
  const migrateReal = await realpath(migrateInput);
  if ([artifact, web, runtime, service, launcherReal, migrateReal].some(input => contains(input, out))) {
    throw new Error('The output directory must be outside the bundle inputs.');
  }
  const dest = join(out, arch);
  if (await lstat(dest).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  })) throw new Error(`Bundle output already exists: ${dest}`);

  const staging = await mkdtemp(join(out, '.bundle-'));
  try {
    await mkdir(join(staging, 'components'));
    const archives = COMPONENTS.map(([name, root]) => ({
      output: join(staging, 'components', `${name}.zip`), entries: entries.filter(entry => entry[1].startsWith(`${root}/`)),
    }));
    let written;
    try {
      written = JSON.parse(execFileSync('python3', ['-I', '-c', zipWriter], {
        input: JSON.stringify({ machine: machines.get(arch), elf: { [AIHUB_ENTRY]: 'aihub', [NODE_ENTRY]: 'node' },
          pinned: { [AIHUB_ENTRY]: o['aihub-sha256'] }, archives }),
        encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
      }));
    } catch (error) {
      throw new Error(error.stderr?.trim() || `Could not build the ZIPs: ${error.message}`);
    }
    const components = [];
    let totalSize = 0, totalExpanded = 0;
    for (const [index, [name]] of COMPONENTS.entries()) {
      const { sha256, size } = await fileDigest(archives[index].output);
      const files = written[index].map(([path, digest, bytes, mode]) => ({ path, sha256: digest, size: bytes, exec: (mode & 0o111) !== 0 }));
      const expanded = files.reduce((sum, file) => sum + file.size, 0);
      totalSize += size;
      totalExpanded += expanded;
      components.push({ name, sha256, size, expanded, tree: treeOf(files) });
    }
    if (totalSize > LIMITS.archive || totalExpanded > LIMITS.expanded) {
      throw new Error('The Bundle exceeds 256 MiB of ZIPs or 512 MiB expanded.');
    }

    // I3: the schema-2 Bundle payload, compact JSON (the signed bytes every reader parses), field order fixed.
    const payload = {
      schema: 2, kind: 'bundle', channel, version, platform: `linux/${arch}`, published: o.published,
      requires: { base }, stage0, security, components, ...(origins ? { origins } : {}),
    };
    const payloadBytes = Buffer.from(JSON.stringify(payload));
    let envelope;
    try {
      envelope = createEnvelope(payloadBytes, key, o['key-name']);
      verifyEnvelope(envelope, createPublicKey(key), { keyId, kind: 'bundle', channel, version });
    } catch (error) { throw new Error(`Bundle envelope: ${error.message}`); }

    const files = [
      [join(staging, `manifest-${version}.json`), envelope],
      [join(staging, `payload-${version}.json`), payloadBytes],
    ];
    for (const [path, bytes] of files) await writeFile(path, bytes, { flag: 'wx' });
    for (const path of [...files.map(([path]) => path), ...archives.map(archive => archive.output)]) await chmod(path, 0o644);
    for (const path of [join(staging, 'components'), staging]) await chmod(path, 0o755);
    await rename(staging, dest);
    console.log(dest);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
