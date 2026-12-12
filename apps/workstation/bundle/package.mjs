// The inputs a native host package shares (native-package.mjs): the pf artifact's bin/pf.mjs, workflows and skills, the
// release's Node, the built web page and the built-in AIHub (bundleInputs), and the station's files beside its esbuild
// bundle (stationEntries). bin/pf.mjs is the TS pf, one JavaScript file the same for both architectures, and bin/pf the
// wrapper that runs it on the release's own Node, runtime/bin/node; the built-in AIHub is the Go executable
// station/aihub/aihub (`pf aihub` hands over to it); the station is the esbuild bundle station/station.mjs
// (build-station.mjs) built from the service sources, stamped with bin/pf's own version and commit.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { lstat, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STATION_ENTRIES } from './build-station.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const service = join(here, '..', 'service');
const entryName = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const webAsset = /\.(?:avif|css|gif|ico|jpe?g|js|json|mjs|otf|png|svg|ttf|wasm|webp|woff2?)$/;
// pf's routing skill and the output-format skill ship inside the station tree (station/skills/<name>), linked into the
// harnesses' skill directories by the station (session-skills.ts). Both come from the pf artifact (skills/<name> of the
// commit that built pf, like workflows/), and each must have its SKILL.md. Images carry neither the skills nor the Pi
// extensions.
const artifactSkills = Object.freeze(['polyforge', 'output-format']);
/**
 * bin/pf: the TS pf, bin/pf.mjs beside it, on this release's Node. Every caller runs it by its absolute path (the
 * installed pf entry, the station's PF_STATION_PF), so $0 names the release; it forks nothing and keeps its pid.
 */
export const PF_WRAPPER = '#!/bin/sh\n'
  + 'case $0 in /*/bin/pf) ;; *) echo "pf: run by an absolute path ending in /bin/pf, not $0" >&2; exit 70 ;; esac\n'
  + 'exec "${0%/bin/pf}/runtime/bin/node" "${0%/pf}/pf.mjs" "$@"\n';
/** The release's Node. */
export const NODE_ENTRY = 'runtime/bin/node';
/** The built-in AIHub executable inside the station tree. */
export const AIHUB_ENTRY = 'station/aihub/aihub';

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
 * The station tree but the AIHub and the skills: the two files build-station.mjs wrote into BUILT, package.json (for
 * the Pi extensions' module type), the adapters loaded by path and the Pi extensions.
 */
export async function stationEntries(built) {
  const entries = [await fileEntry(join(service, 'package.json'), 'station/package.json', 0o644)];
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
 * bin/pf.mjs: the TS pf, one JavaScript file that `node --check` accepts (an ELF is refused).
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

/** The import/export problems of the .mjs ENTRIES ([path, name]): only builtins and relative paths to NAMES. */
async function checkImports(entries, names, what) {
  for (const [path, name] of entries) {
    if (!name.endsWith('.mjs')) continue;
    for (const [, , specifier] of (await readFile(path, 'utf8')).matchAll(importPattern)) {
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        const target = posix.normalize(posix.join(posix.dirname(name), specifier));
        if (!names.has(target)) throw new Error(`${what} module ${name} imports ${specifier}, which the package would not contain.`);
      } else if (!isBuiltin(specifier)) {
        throw new Error(`${what} module ${name} imports ${specifier}: only node: modules and ${what.toLowerCase()} files are in a package.`);
      }
    }
  }
}

/**
 * The official set (pf-core workflow/official.ts) of the factory lanes the package carries: a host's start installs the
 * lanes and tells an untouched one from an edited one by it (workflow/installed.ts).
 */
export const OFFICIAL_ENTRY = 'workflows/_official.json';

export async function bundleInputs(o, built) {
  const artifact = await directory(resolve(o['pf-artifact']));
  const workflows = await directory(join(artifact, 'workflows'));
  const web = await directory(resolve(o.web));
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
  const official = await officialEntry(workflows, o.version, o['official-history'], built);
  const wrapper = join(built, 'pf-wrapper');
  await writeFile(wrapper, PF_WRAPPER);
  return { artifact, web, runtime, stamp,
    entries: [[wrapper, 'bin/pf', 0o755], pf, node, nodeLicense, aihub, webIndex, ...webEntries, ...workflowEntries, official, ...skillEntries] };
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
