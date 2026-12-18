import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { LaneEntry, LaneFiles, LanePin, LaneRead, LaneSeedEntry, LaneSeedStatus, LaneStep, LaneVersion } from '@polyforge/contract';
import { at, errorText, writeAsync } from '@polyforge/kernel';
import { laneName, parseHeader, relativeFile, validateHeader } from '../model/header.ts';
import { LaneError } from './errors.ts';
import {
  archiveCustom, contentHash, contentPath, customDirNames, customLabels, initializeWorkspace, loadLane, localRoot,
  manifestFile, readContent, readManifest, readPackageSeed, recoverCustomDirs, removeCustomDir, seedNames, setCustomLabel, shortHash,
  validateLaneFiles, writeContent, writeCustomDir, writeManifest, type InstalledManifest, type ManifestBuiltin,
  type PackageSeed,
} from './installed.ts';
import { withWorkspaceWrite } from './queue.ts';

export { LaneError, type LaneErrorCode } from './errors.ts';
export { withWorkspaceWrite, workspaceKey } from './queue.ts';
export { initializeWorkspace, contentHash, shortHash } from './installed.ts';

export type WorkflowOptions = {
  factory: string;
  workspace: string;
  version: number;
  factoryAt?(version: number): string | undefined;
  registry?: LaneRegistry;
};

export interface LaneRegistry {
  list(): Promise<LaneVersion[]>;
  archive(name: string, version: number): Promise<LaneFiles>;
  publish(name: string, files: LaneFiles): Promise<LaneVersion>;
  install(name: string, version: number): Promise<void>;
}

export function laneRegistry(hub: { doRaw(method: string, path: string, body?: unknown): Promise<Buffer | null> }, project: string): LaneRegistry {
  const path = '/api/v1/workflows';
  const versions = (name: string) => `${path}/${encodeURIComponent(name)}/versions`;
  async function request(method: string, url: string, body?: unknown) {
    const raw = await hub.doRaw(method, url, body);
    if (!raw) throw new Error('AIHub 注册表无响应');
    return JSON.parse(raw.toString());
  }
  return {
    list: () => request('GET', path),
    archive: (name, version) => request('GET', `${versions(name)}/${version}`),
    publish: (name, files) => request('POST', versions(name), { files }),
    async install(name, version) {
      await request('PUT', `/api/v1/projects/${encodeURIComponent(project)}/workflow-installs/${encodeURIComponent(name)}`, { version });
    },
  };
}

export function readLaneDirectory(dir: string): Promise<LaneRead> {
  return (async () => {
    const name = laneName(basename(dir));
    const parent = join(dir, '..');
    const workspace = basename(parent) === 'workflows' && basename(join(parent, '..')) === '.polyforge'
      ? join(parent, '..', '..') : '';
    if (workspace && existsSync(dir)) return workflow({ factory: parent, workspace, version: 1 }).lanes.read(name);
    const files = await loadLane(dir, name, parent);
    const header = validateLaneFiles(name, files);
    const hash = contentHash(files);
    return {
      files, header, pin: { source: 'factory', name, version: 1, hash }, hash,
      builtin: false, readonly: false, versionLabel: shortHash(hash),
    };
  })();
}

async function saveSnapshot(dir: string, files: LaneFiles) {
  for (const path of Object.keys(files)) relativeFile(path);
  // Publish the header only after all the briefs it names exist. The point between them arms a
  // kill -9 test of an interrupted claim snapshot (kernel at(), PF_CRASH_AT): the briefs are out,
  // the header and the pin are not. Content-library and manifest writes never call this.
  for (const path of Object.keys(files).sort((a, b) => Number(a === 'LANE.md') - Number(b === 'LANE.md'))) {
    if (path === 'LANE.md') at('lane.briefs-published');
    await writeAsync(join(dir, path), Buffer.from(files[path]), 0o644);
  }
}

export function workflow({ factory, factoryAt, workspace, version, registry }: WorkflowOptions) {
  const local = localRoot(workspace);
  async function registryCall<T>(what: string, run: () => Promise<T>): Promise<T> {
    if (!registry) throw new LaneError('lane-unavailable', '未连接车道注册表');
    try {
      return await run();
    } catch (err) {
      if (err instanceof LaneError) throw err;
      throw new LaneError('lane-unavailable', `${what}: ${errorText(err)}`, { cause: err });
    }
  }
  async function updateOf(name: string, manifest: InstalledManifest, seed?: PackageSeed): Promise<LaneRead['update']> {
    const entry = manifest.builtins[name];
    if (entry?.state !== 'installed' || !entry.hash) return undefined;
    let current = seed;
    if (!current) {
      try { current = await readPackageSeed(factory, name); } catch { return undefined; }
    }
    if (current.hash === entry.hash) return undefined;
    return { hash: current.hash, versionLabel: current.versionLabel };
  }
  function makeRead(files: LaneFiles, meta: Omit<LanePin, 'hash'>, pin: LanePin | undefined, extra: {
    builtin: boolean; readonly: boolean; versionLabel: string; update?: LaneRead['update'];
  }): LaneRead {
    const header = validateHeader(files['LANE.md'], Object.keys(files), meta.name);
    const hash = contentHash(files);
    if (pin && pin.hash !== hash) throw new LaneError('lane-invalid', `lane_pin hash 不匹配：${meta.name}`);
    return {
      files, header, pin: pin ?? { ...meta, hash }, hash,
      builtin: extra.builtin, readonly: extra.readonly, versionLabel: extra.versionLabel,
      ...(extra.update ? { update: extra.update } : {}),
    };
  }
  function customDir(name: string) {
    return join(local, name);
  }
  function conflictInstalledCustom(manifest: InstalledManifest | null, name: string) {
    return manifest?.builtins[name]?.state === 'installed' && existsSync(customDir(name));
  }
  function conflictError(name: string) {
    return new LaneError('lane-conflict', `lane ${name} has both an installed built-in and a custom directory; remove or rename the custom directory`);
  }
  async function readUnpinned(name: string, manifest: InstalledManifest | null): Promise<LaneRead> {
    const entry = manifest?.builtins[name];
    const hasCustom = existsSync(customDir(name));
    if (conflictInstalledCustom(manifest, name)) throw conflictError(name);
    if (entry?.state === 'installed') {
      if (!entry.hash) throw new LaneError('lane-invalid', `installed builtin ${name} has no content hash`);
      let files: LaneFiles | null;
      try { files = await readContent(workspace, entry.hash, name); }
      catch (err) { throw new LaneError('lane-invalid', `installed builtin ${name}: ${errorText(err)}`, { cause: err }); }
      if (!files) throw new LaneError('lane-not-found', `installed builtin ${name} content is missing (${entry.hash})`);
      if (contentHash(files) !== entry.hash) throw new LaneError('lane-invalid', `installed builtin ${name} content hash mismatch`);
      const update = await updateOf(name, manifest!);
      return makeRead(files, { name, source: 'factory', version: 1 }, undefined, {
        builtin: true, readonly: true, versionLabel: entry.versionLabel ?? shortHash(entry.hash), update,
      });
    }
    if (hasCustom) {
      let files: LaneFiles;
      try { files = await loadLane(customDir(name), name); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      const hash = contentHash(files);
      const labels = await customLabels(workspace);
      return makeRead(files, { name, source: 'workspace', version: 0 }, undefined, {
        builtin: false, readonly: false, versionLabel: labels[name] ?? shortHash(hash),
      });
    }
    if (manifest === null && version !== 1) {
      const source = existsSync(customDir(name)) ? 'workspace' : 'factory';
      const files = source === 'workspace'
        ? await loadLane(customDir(name), name)
        : await loadLane(join(factory, name), name, factory);
      const revision = source === 'factory' ? version : 0;
      return makeRead(files, { name, source, version: revision }, undefined, {
        builtin: source === 'factory', readonly: source === 'factory',
        versionLabel: shortHash(contentHash(files)),
      });
    }
    const why = manifest === null ? ' (workspace workflows are not initialized)' : '';
    throw new LaneError('lane-not-found', `lane ${name} is not installed${why}`);
  }
  async function readPinned(name: string, pin: LanePin): Promise<LaneRead> {
    if (pin.name !== name) throw new Error('lane_pin name 不匹配');
    if (pin.source === 'workspace') {
      if (pin.version !== 0) throw new Error('lane_pin version 不匹配');
      const labels = await customLabels(workspace);
      let files: LaneFiles | null = null;
      try { files = await readContent(workspace, pin.hash, name); } catch { /* fall through to local */ }
      if (files) {
        return makeRead(files, { name, source: 'workspace', version: 0 }, pin, {
          builtin: false, readonly: false, versionLabel: labels[name] ?? shortHash(pin.hash),
        });
      }
      if (existsSync(customDir(name))) {
        let current: LaneFiles;
        try { current = await loadLane(customDir(name), name); }
        catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
        return makeRead(current, { name, source: 'workspace', version: 0 }, pin, {
          builtin: false, readonly: false, versionLabel: labels[name] ?? shortHash(pin.hash),
        });
      }
      throw new LaneError('lane-not-found', `lane_pin workspace 内容缺失：${name} ${pin.hash}`);
    }
    if (pin.source === 'factory') {
      if (!Number.isSafeInteger(pin.version) || pin.version < 1) throw new Error('lane_pin version 不匹配');
      if (pin.version === 1) {
        const manifest = await readManifest(workspace);
        const entry = manifest?.builtins[name];
        let files: LaneFiles | null;
        try { files = await readContent(workspace, pin.hash, name); }
        catch (err) { throw new LaneError('lane-invalid', `lane_pin factory ${name}: ${errorText(err)}`, { cause: err }); }
        if (!files) throw new LaneError('lane-not-found', `lane_pin factory 内容缺失：${name} ${pin.hash}`);
        return makeRead(files, { name, source: 'factory', version: 1 }, pin, {
          builtin: true, readonly: true, versionLabel: entry?.versionLabel ?? shortHash(pin.hash),
        });
      }
      const root = pin.version === version ? factory : factoryAt?.(pin.version);
      if (!root) throw new Error(`lane_pin factory version 不可用：${pin.version}`);
      const files = await loadLane(join(root, name), name, root);
      return makeRead(files, { name, source: 'factory', version: pin.version }, pin, {
        builtin: true, readonly: true, versionLabel: shortHash(pin.hash),
      });
    }
    if (pin.source === 'registry') {
      if (!Number.isSafeInteger(pin.version) || pin.version < 1) throw new Error('lane_pin version 不匹配');
      const files = await registryCall('读取注册表归档', () => registry!.archive(name, pin.version));
      return makeRead(files, { name, source: 'registry', version: pin.version }, pin, {
        builtin: false, readonly: false, versionLabel: String(pin.version),
      });
    }
    throw new Error('lane_pin source 不匹配');
  }
  async function read(name: string, pin?: LanePin): Promise<LaneRead> {
    laneName(name);
    if (pin) return readPinned(name, pin);
    return readUnpinned(name, await readManifest(workspace));
  }
  async function readEntry(name: string, pin?: LanePin): Promise<LaneEntry> {
    const row = await read(name, pin);
    return {
      name, source: row.pin.source, version: row.pin.version, hash: row.hash,
      builtin: row.builtin, readonly: row.readonly, versionLabel: row.versionLabel,
      header: row.header, ...(row.update ? { update: row.update } : {}),
    };
  }
  async function frozen(dir: string, pin: LanePin) {
    laneName(pin.name);
    const files = await loadLane(dir, pin.name);
    const row = makeRead(files, { name: pin.name, source: pin.source, version: pin.version }, pin, {
      builtin: pin.source === 'factory', readonly: pin.source === 'factory', versionLabel: shortHash(pin.hash),
    });
    return { header: row.header, pin: row.pin };
  }
  async function snapshot(name: string, destination: string, pinned?: LanePin) {
    const { files, header, pin } = await read(name, pinned);
    await saveSnapshot(destination, files);
    return { header, pin };
  }
  async function list(): Promise<LaneEntry[]> {
    const manifest = await readManifest(workspace);
    const entries = new Map<string, LaneEntry>();
    const labels = await customLabels(workspace);
    for (const name of await customDirNames(workspace)) {
      if (manifest?.builtins[name]?.state === 'installed') {
        const entry = manifest.builtins[name]!;
        entries.set(name, {
          name, source: 'factory', version: 1, ...(entry.hash ? { hash: entry.hash } : {}),
          builtin: true, readonly: true, versionLabel: entry.versionLabel ?? (entry.hash ? shortHash(entry.hash) : ''),
          error: conflictError(name).message,
        });
        continue;
      }
      try {
        const files = await loadLane(customDir(name), name);
        const header = validateLaneFiles(name, files);
        const hash = contentHash(files);
        entries.set(name, {
          name, source: 'workspace', version: 0, hash, builtin: false, readonly: false,
          versionLabel: labels[name] ?? shortHash(hash), header,
        });
      } catch (err) {
        entries.set(name, {
          name, source: 'workspace', version: 0, builtin: false, readonly: false, error: errorText(err),
        });
      }
    }
    if (manifest) {
      for (const [name, entry] of Object.entries(manifest.builtins)) {
        if (entry.state !== 'installed' || entries.has(name)) continue;
        const hash = entry.hash ?? '';
        const versionLabel = entry.versionLabel ?? (hash ? shortHash(hash) : '');
        try {
          if (!entry.hash) throw new LaneError('lane-invalid', `manifest entry ${name} has no hash`);
          const files = await readContent(workspace, entry.hash, name);
          if (!files) throw new LaneError('lane-not-found', `content is missing (${entry.hash})`);
          if (contentHash(files) !== entry.hash) throw new LaneError('lane-invalid', 'content hash mismatch');
          const header = validateLaneFiles(name, files);
          const update = await updateOf(name, manifest);
          entries.set(name, {
            name, source: 'factory', version: 1, hash: entry.hash, builtin: true, readonly: true,
            versionLabel, header, ...(update ? { update } : {}),
          });
        } catch (err) {
          entries.set(name, {
            name, source: 'factory', version: 1, ...(hash ? { hash } : {}), builtin: true, readonly: true,
            versionLabel, error: errorText(err),
          });
        }
      }
    } else if (version !== 1) {
      for (const name of await seedNames(factory)) {
        if (entries.has(name)) continue;
        try {
          const seed = await readPackageSeed(factory, name);
          entries.set(name, {
            name, source: 'factory', version, hash: seed.hash, builtin: true, readonly: true,
            versionLabel: shortHash(seed.hash), header: seed.header,
          });
        } catch (err) {
          entries.set(name, { name, source: 'factory', version, builtin: true, readonly: true, error: errorText(err) });
        }
      }
    }
    return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
  }
  async function seeds(): Promise<LaneSeedEntry[]> {
    const manifest = await readManifest(workspace);
    const rows: LaneSeedEntry[] = [];
    for (const name of await seedNames(factory)) {
      const hasCustom = existsSync(customDir(name));
      let seed: PackageSeed;
      try {
        seed = await readPackageSeed(factory, name);
      } catch (err) {
        rows.push({ name, hash: '', versionLabel: '', status: hasCustom ? 'conflict' : 'available', error: errorText(err) });
        continue;
      }
      const entry = manifest?.builtins[name];
      let status: LaneSeedStatus = 'available';
      let installedHash: string | undefined;
      if (hasCustom) {
        status = 'conflict';
        if (entry?.state === 'installed') installedHash = entry.hash;
        else try { installedHash = contentHash(await loadLane(customDir(name), name)); } catch { /* broken custom */ }
      } else if (entry?.state === 'installed') {
        installedHash = entry.hash;
        status = entry.hash === seed.hash ? 'installed' : 'update';
      }
      rows.push({
        name, hash: seed.hash, versionLabel: seed.versionLabel, summary: seed.header.summary,
        header: seed.header, status, ...(installedHash ? { installedHash } : {}),
      });
    }
    return rows;
  }
  async function catalog(): Promise<LaneVersion[]> {
    return registryCall('读取注册表列表', () => registry!.list());
  }
  async function catalogRead(name: string, revision: number): Promise<{ name: string; version: number; summary: string; steps: LaneStep[] }> {
    laneName(name);
    if (!Number.isSafeInteger(revision) || revision < 1) throw new LaneError('lane-invalid', 'invalid lane version');
    const header = await registryCall('读取注册表归档', async () => validateLaneFiles(name, await registry!.archive(name, revision)));
    return { name, version: revision, summary: header.summary, steps: header.steps };
  }
  async function write(name: string, files: LaneFiles, options: { ifHash?: string } = {}) {
    laneName(name);
    try { validateLaneFiles(name, files); }
    catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
    await withWorkspaceWrite(workspace, async () => {
      await recoverCustomDirs(workspace);
      const manifest = await readManifest(workspace);
      const entry = manifest?.builtins[name];
      const target = customDir(name);
      const exists = existsSync(target);
      if (entry?.state === 'installed') {
        if (exists) throw conflictError(name);
        throw new LaneError('lane-readonly', `built-in lane ${name} is read-only; clone it under another name`);
      }
      const newHash = contentHash(files);
      if (exists) {
        let oldFiles: LaneFiles;
        try { oldFiles = await loadLane(target, name); }
        catch (err) { throw new LaneError('lane-invalid', `lane ${name}: ${errorText(err)}`, { cause: err }); }
        const oldHash = contentHash(oldFiles);
        if (options.ifHash !== oldHash) {
          throw new LaneError('lane-conflict', `lane ${name} changed since it was read (expected ${options.ifHash ?? 'a hash'}, found ${oldHash})`);
        }
        await writeContent(workspace, oldFiles);
        await writeCustomDir(workspace, name, files);
        const labels = await customLabels(workspace);
        if (!(name in labels)) await setCustomLabel(workspace, name, shortHash(newHash));
      } else {
        if (options.ifHash !== undefined) {
          throw new LaneError('lane-conflict', `lane ${name} no longer exists; refresh before creating it`);
        }
        await writeCustomDir(workspace, name, files);
        await setCustomLabel(workspace, name, shortHash(newHash));
      }
    });
  }
  async function rename(from: string, to: string, files: LaneFiles, options: { ifHash: string }): Promise<LaneRead> {
    return withWorkspaceWrite(workspace, async () => {
      await recoverCustomDirs(workspace);
      laneName(from); laneName(to);
      if (from === to) throw new LaneError('lane-conflict', `lane ${from} is already at that name`);
      if (!options || typeof options.ifHash !== 'string' || !options.ifHash) {
        throw new LaneError('lane-conflict', `renaming lane ${from} requires ifHash; refresh and retry`);
      }
      try { validateLaneFiles(to, files); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      const manifest = await readManifest(workspace);
      if (manifest?.builtins[from]?.state === 'installed') {
        if (existsSync(customDir(from))) throw conflictError(from);
        throw new LaneError('lane-readonly', `built-in lane ${from} is read-only; clone it under another name`);
      }
      if (!existsSync(customDir(from))) throw new LaneError('lane-not-found', `lane ${from} is not installed`);
      let oldFiles: LaneFiles;
      try { oldFiles = await loadLane(customDir(from), from); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      if (contentHash(oldFiles) !== options.ifHash) throw new LaneError('lane-conflict', `lane ${from} changed since it was read; refresh and retry`);
      if (existsSync(customDir(to)) || manifest?.builtins[to]?.state === 'installed'
          || manifest?.builtins[to]?.state === 'conflict' || existsSync(join(factory, to, 'LANE.md'))) {
        throw new LaneError('lane-conflict', `target lane ${to} already exists or conflicts with a package seed`);
      }
      await writeContent(workspace, oldFiles);
      const newHash = contentHash(files);
      await writeCustomDir(workspace, to, files);
      try {
        await setCustomLabel(workspace, to, shortHash(newHash));
        await removeCustomDir(workspace, from);
      } catch (err) {
        await removeCustomDir(workspace, to).catch(() => {});
        await setCustomLabel(workspace, to, undefined).catch(() => {});
        throw err;
      }
      await setCustomLabel(workspace, from, undefined);
      return readUnpinned(to, manifest);
    });
  }
  async function remove(name: string, options: { ifHash: string }) {
    laneName(name);
    if (!options || typeof options.ifHash !== 'string' || !options.ifHash) {
      throw new LaneError('lane-conflict', `lane ${name} removal requires ifHash; refresh and retry`);
    }
    await withWorkspaceWrite(workspace, async () => {
      await recoverCustomDirs(workspace);
      const manifest = await readManifest(workspace);
      const entry = manifest?.builtins[name];
      const target = customDir(name);
      const exists = existsSync(target);
      if (entry?.state === 'installed') {
        if (exists) throw conflictError(name);
        if (options.ifHash !== entry.hash) {
          throw new LaneError('lane-conflict', `built-in lane ${name} changed since it was read; refresh and retry`);
        }
        const deleted: ManifestBuiltin = {
          state: 'deleted', ...(entry.hash ? { hash: entry.hash } : {}),
          ...(entry.versionLabel ? { versionLabel: entry.versionLabel } : {}),
        };
        await writeManifest(workspace, { ...manifest!, builtins: { ...manifest!.builtins, [name]: deleted } });
        return;
      }
      if (exists) {
        let oldFiles: LaneFiles;
        try { oldFiles = await loadLane(target, name); }
        catch { throw new LaneError('lane-conflict', `lane ${name} is unreadable; refresh and retry`); }
        const oldHash = contentHash(oldFiles);
        if (options.ifHash !== oldHash) {
          throw new LaneError('lane-conflict', `lane ${name} changed since it was read; refresh and retry`);
        }
        await writeContent(workspace, oldFiles);
        await removeCustomDir(workspace, name);
        await setCustomLabel(workspace, name, undefined);
        if (manifest?.builtins[name]?.state === 'conflict') {
          await writeManifest(workspace, {
            ...manifest,
            builtins: { ...manifest.builtins, [name]: { state: 'deleted', ...(manifest.builtins[name]!.hash ? { hash: manifest.builtins[name]!.hash } : {}) } },
          });
        }
        return;
      }
      throw new LaneError('lane-conflict', `lane ${name} is not installed; refresh and retry`);
    });
  }
  async function installBuiltin(name: string, expected: { seedHash: string; expect: 'installed' | 'absent'; ifHash?: string }): Promise<LaneEntry> {
    laneName(name);
    if (!expected || typeof expected.seedHash !== 'string' || (expected.expect !== 'installed' && expected.expect !== 'absent')) {
      throw new LaneError('lane-invalid', 'invalid built-in install expectation');
    }
    return withWorkspaceWrite(workspace, async () => {
      await recoverCustomDirs(workspace);
      const manifest = await readManifest(workspace);
      if (!manifest) throw new LaneError('lane-not-found', 'workspace workflows are not initialized');
      let seed: PackageSeed;
      try { seed = await readPackageSeed(factory, name); }
      catch { throw new LaneError('lane-conflict', `built-in lane ${name} seed changed or is unavailable; refresh and retry`); }
      if (seed.hash !== expected.seedHash) {
        throw new LaneError('lane-conflict', `built-in lane ${name} seed changed since it was opened; refresh and retry`);
      }
      const entry = manifest.builtins[name];
      const hasCustom = existsSync(customDir(name));
      if (expected.expect === 'installed') {
        if (typeof expected.ifHash !== 'string' || !expected.ifHash || entry?.state !== 'installed' || entry.hash !== expected.ifHash) {
          throw new LaneError('lane-conflict', `built-in lane ${name} changed since it was opened; refresh and retry`);
        }
        if (hasCustom) throw conflictError(name);
      } else if (entry?.state === 'installed' || entry?.state === 'conflict' || hasCustom) {
        throw new LaneError('lane-conflict', `built-in lane ${name} is no longer absent; refresh and retry`);
      }
      await writeContent(workspace, seed.files);
      const next: InstalledManifest = {
        format: 1,
        builtins: {
          ...manifest.builtins,
          [name]: { state: 'installed', hash: seed.hash, versionLabel: seed.versionLabel },
        },
      };
      await writeManifest(workspace, next);
      return {
        name, source: 'factory', version: 1, hash: seed.hash, builtin: true, readonly: true,
        versionLabel: seed.versionLabel, header: seed.header,
      };
    });
  }
  async function install(name: string, revision: number) {
    laneName(name);
    const hub = registry;
    if (!hub) throw new LaneError('lane-unavailable', '未连接车道注册表');
    const files = await registryCall('读取注册表归档', () => hub.archive(name, revision));
    try { validateLaneFiles(name, files); }
    catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
    const hash = contentHash(files);
    try {
      await withWorkspaceWrite(workspace, async () => {
        await recoverCustomDirs(workspace);
        const manifest = await readManifest(workspace);
        if (!manifest) throw new LaneError('lane-not-found', 'workspace workflows are not initialized');
        const target = customDir(name);
        if (conflictInstalledCustom(manifest, name)) throw conflictError(name);
        const labels = await customLabels(workspace);
        if (existsSync(target)) {
          let retry = false;
          try {
            const current = await loadLane(target, name);
            if (contentHash(current) === hash && labels[name] === String(revision)) retry = true;
          } catch { /* not a retry */ }
          if (!retry) throw new LaneError('lane-conflict', `a lane named ${name} already exists in this workspace`);
        } else if (manifest.builtins[name]?.state === 'installed' || manifest.builtins[name]?.state === 'conflict'
            || existsSync(join(factory, name, 'LANE.md'))) {
          throw new LaneError('lane-conflict', `a lane named ${name} already exists in this workspace`);
        } else {
          await writeContent(workspace, files);
          await writeCustomDir(workspace, name, files);
          await setCustomLabel(workspace, name, String(revision));
        }
      });
    } catch (err) {
      if (err instanceof LaneError) throw err;
      throw new LaneError('lane-unavailable', `local install of ${name}@${revision} failed: ${errorText(err)}`, { cause: err });
    }
    try {
      await registryCall('项目登记', () => hub.install(name, revision));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new LaneError('lane-unavailable', `local install of ${name}@${revision} succeeded; project registration failed (retryable): ${detail}`, { cause: err });
    }
    return { name, version: revision, registered: true };
  }
  async function publish(name: string) {
    const { files } = await read(name);
    return registryCall('发布注册表', () => registry!.publish(name, files));
  }
  const book = '_butler/handbook.md';
  const handbook = {
    read: () => readFile(join(existsSync(join(local, book)) ? local : factory, book), 'utf8'),
    write: (md: string) => writeAsync(join(local, book), Buffer.from(md), 0o644),
    reset: () => import('node:fs/promises').then(fs => fs.rm(join(local, book), { force: true })),
  };
  return {
    lanes: {
      list, read, readEntry, write, rename, remove, install, installBuiltin, seeds, catalog, catalogRead, publish, snapshot, frozen,
      initialize: () => initializeWorkspace(factory, workspace),
    },
    handbook,
  };
}
export * from './lanes.ts';
