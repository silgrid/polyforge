import { existsSync } from 'node:fs';
import { readFile, readdir, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import type { LaneEntry, LaneFiles, LaneHeader, LanePin, LaneRead, LaneSeedEntry, LaneSeedStatus, LaneStep, LaneVersion } from '@polyforge/contract';
import { at, errorText, writeAsync } from '@polyforge/kernel';
import { formatLane, laneName, parseHeader, relativeFile, splitLane, validateHeader } from '../model/header.ts';
import {
  checkCopyId, copyDir, copyMetaExists, draftsRoot, listCopyMetas, newCopyId, parseCopyFiles, readCopyFilesRaw, readCopyMeta,
  removeCopyDir, removeCopyMeta, requireCopyMeta, writeCopyMeta, writeCopyTree, type LaneCopyKind, type LaneCopyMeta,
} from './copies.ts';
import { LaneError } from './errors.ts';
import {
  contentHash, contentPath, customDirNames, emptyLaneManifest, initializeWorkspace, lanesManifestFile, latestVersion, loadLane,
  localRoot, manifestFile, nextVersionLabel, readContent, readContentFiles, readLaneManifest, readManifest, readPackageSeed,
  recoverCustomDirs, removeCustomDir, seedNames, shortHash, validateLaneFiles, versionLabelForHash, writeContent, writeCustomDir,
  writeLaneManifest, writeManifest, type InstalledManifest, type LaneManifest, type LaneManifestEntry, type LaneSourceMeta,
  type LaneVersionRecord, type ManifestBuiltin, type PackageSeed,
} from './installed.ts';
import { withWorkspaceWrite } from './queue.ts';

export { LaneError, type LaneErrorCode } from './errors.ts';
export { withWorkspaceWrite, workspaceKey } from './queue.ts';
export { initializeWorkspace, contentHash, shortHash, readLaneManifest, writeLaneManifest, lanesManifestFile, nextVersionLabel, versionLabelForHash } from './installed.ts';
export type { LaneCopyKind, LaneCopyMeta } from './copies.ts';
export type { LaneManifest, LaneManifestEntry, LaneSourceMeta, LaneVersionRecord } from './installed.ts';

/** The session port station wires for a workspace lane's bound workflow session. */
export type LaneSessionPort = {
  busy(id: string): boolean;
  close(id: string): Promise<void> | void;
  archive(id: string): Promise<void> | void;
  list(): Promise<readonly string[]> | readonly string[];
};

export type LaneCopyView = {
  id: string;
  kind: LaneCopyKind;
  baseHash: string;
  lastSavedName?: string;
  createdAt: string;
  files: LaneFiles;
  header: LaneHeader | null;
  errors: string[];
  name?: string;
  summary?: string;
  hash?: string;
};

export type LaneCopySummary = {
  id: string;
  kind: LaneCopyKind;
  baseHash: string;
  lastSavedName?: string;
  createdAt: string;
  name?: string;
  summary?: string;
  hash?: string;
  errors?: string[];
};

export type LaneOpenCopyInput = { kind: 'new' | 'edit' | 'clone'; name: string; source?: string; summary?: string };
export type LaneVersionView = LaneVersionRecord & { current?: boolean };
export type LaneVersionContentView = LaneVersionRecord & { files: LaneFiles; header: LaneHeader };

export type WorkflowOptions = {
  factory: string;
  workspace: string;
  version: number;
  factoryAt?(version: number): string | undefined;
  registry?: LaneRegistry;
  sessions?: LaneSessionPort;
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

function workflowsPathOf(dir: string): { workspace: string; rel: string[] } | null {
  const resolved = resolve(dir);
  const parts = resolved.split(/[\\/]/);
  for (let i = 0; i + 1 < parts.length; i++) {
    if (parts[i] === '.polyforge' && parts[i + 1] === 'workflows' && parts.length > i + 2) {
      const workspace = parts.slice(0, i).join('/') || '/';
      return { workspace, rel: parts.slice(i + 2) };
    }
  }
  return null;
}

export function readLaneDirectory(dir: string): Promise<LaneRead> {
  return (async () => {
    const located = workflowsPathOf(dir);
    if (located && located.rel.length === 2 && located.rel[0] === '_drafts') {
      const id = checkCopyId(located.rel[1]!);
      const raw = await readCopyFilesRaw(located.workspace, id);
      const md = raw['LANE.md'];
      if (typeof md !== 'string') throw new Error('LANE.md is missing');
      const header = parseHeader(md);
      const name = header.lane;
      const files = await loadLane(resolve(dir), name, localRoot(located.workspace));
      const checked = validateLaneFiles(name, files);
      const hash = contentHash(files);
      let versionLabel = shortHash(hash);
      try {
        const manifest = await readLaneManifest(located.workspace);
        const meta = await readCopyMeta(located.workspace, id);
        const entry = meta?.lastSavedName ? manifest?.lanes[meta.lastSavedName] : undefined;
        versionLabel = versionLabelForHash(entry, hash) ?? versionLabel;
      } catch { /* display falls back to the short hash */ }
      return {
        files, header: checked, pin: { source: 'workspace', name, version: 0, hash }, hash,
        builtin: false, readonly: false, versionLabel,
      };
    }
    const name = laneName(basename(dir));
    const parent = join(dir, '..');
    if (located && located.rel.length === 1 && existsSync(dir)) {
      return workflow({ factory: localRoot(located.workspace), workspace: located.workspace, version: 1 }).lanes.read(name);
    }
    const workspace = basename(parent) === 'workflows' && basename(join(parent, '..')) === '.polyforge'
      ? join(parent, '..', '..') : '';
    if (workspace && existsSync(dir)) return workflow({ factory: parent, workspace, version: 1 }).lanes.read(name);
    const shared = located ? localRoot(located.workspace) : parent;
    const files = await loadLane(dir, name, shared);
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

async function reconcileManifestLocked(workspace: string, manifest: LaneManifest | null, sessions?: LaneSessionPort): Promise<LaneManifest | null> {
  const local = localRoot(workspace);
  const customDir = (name: string) => join(local, name);
  let changed = false;
  for (const entry of await readdir(draftsRoot(workspace), { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || copyMetaExists(workspace, entry.name)) continue;
    await rm(join(draftsRoot(workspace), entry.name), { recursive: true, force: true });
  }
  const doc = manifest ?? emptyLaneManifest();
  const deletedIds: string[] = [];
  for (const [name, entry] of Object.entries(doc.lanes)) {
    const hasDir = existsSync(customDir(name));
    const hasCopy = copyMetaExists(workspace, entry.id);
    if (!hasDir && hasCopy) continue;
    if (!hasDir && !hasCopy) {
      delete doc.lanes[name];
      changed = true;
      deletedIds.push(entry.id);
    }
  }
  if (changed) await writeLaneManifest(workspace, doc);
  if (sessions) {
    const copyIds = new Set<string>();
    for (const entry of await readdir(draftsRoot(workspace), { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    })) {
      if (!entry.isDirectory() && entry.name.endsWith('.json')) copyIds.add(entry.name.slice(0, -5));
    }
    const ids = new Set(Object.values(doc.lanes).map(entry => entry.id));
    const bound = await sessions.list();
    const archive = new Set<string>(deletedIds);
    for (const id of bound) if (!ids.has(id) && !copyIds.has(id)) archive.add(id);
    for (const id of archive) await sessions.archive(id);
  }
  return changed ? doc : manifest;
}

/** Reconcile a workspace's lanes and edit copies; the caller holds the workspace write queue. */
export async function reconcileWorkspace(workspace: string, sessions?: LaneSessionPort): Promise<void> {
  await recoverCustomDirs(workspace);
  const manifest = await readLaneManifest(workspace);
  await reconcileManifestLocked(workspace, manifest, sessions);
}

export function workflow({ factory, factoryAt, workspace, version, registry, sessions }: WorkflowOptions) {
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
  async function versionLabelFor(name: string, hash: string): Promise<string> {
    try {
      const manifest = await readLaneManifest(workspace);
      return versionLabelForHash(manifest?.lanes[name], hash) ?? shortHash(hash);
    } catch {
      return shortHash(hash);
    }
  }
  function assertIdle(id: string) {
    if (sessions?.busy(id)) throw new LaneError('lane-conflict', `lane ${id} has a running session; stop it before writing`);
  }
  async function beginWrite(): Promise<LaneManifest | null> {
    await recoverCustomDirs(workspace);
    const manifest = await readLaneManifest(workspace);
    return await reconcileManifestLocked(workspace, manifest, sessions);
  }
  function findEntryKeys(manifest: LaneManifest, id: string) {
    return Object.keys(manifest.lanes).filter(name => manifest.lanes[name]!.id === id);
  }
  async function copyName(workspaceId: string): Promise<string | undefined> {
    const files = await readCopyFilesRaw(workspace, workspaceId);
    return parseCopyFiles(files).name;
  }
  async function assertCopyNameFree(name: string, opts: {
    id?: string; manifest: InstalledManifest | null; lanes: LaneManifest; allowedFormal?: ReadonlySet<string>;
  }) {
    for (const row of await listCopyMetas(workspace)) {
      if (row.id === opts.id) continue;
      if (await copyName(row.id) === name) throw new LaneError('lane-name-conflict', `lane name ${name} is already used by another edit copy`);
    }
    if (opts.manifest?.builtins[name]?.state === 'installed') {
      throw new LaneError('lane-name-conflict', `lane ${name} is an installed built-in`);
    }
    const formalExists = existsSync(customDir(name));
    const owner = opts.lanes.lanes[name];
    if (owner && opts.id && owner.id !== opts.id) {
      throw new LaneError('lane-name-conflict', `lane ${name} already exists`);
    }
    const allowed = opts.allowedFormal?.has(name) || (!!opts.id && owner?.id === opts.id);
    if ((formalExists || owner) && !allowed) {
      throw new LaneError('lane-name-conflict', `lane ${name} already exists`);
    }
  }
  async function copyView(id: string, meta?: LaneCopyMeta, files?: LaneFiles): Promise<LaneCopyView> {
    const info = meta ?? await requireCopyMeta(workspace, id);
    const all = files ?? await readCopyFilesRaw(workspace, id);
    const parsed = parseCopyFiles(all);
    return {
      id, kind: info.kind, baseHash: info.baseHash, ...(info.lastSavedName !== undefined ? { lastSavedName: info.lastSavedName } : {}),
      createdAt: info.createdAt, files: all, header: parsed.header, errors: parsed.errors,
      ...(parsed.name !== undefined ? { name: parsed.name } : {}), ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
      hash: contentHash(all),
    };
  }
  function putVersion(entry: LaneManifestEntry, hash: string, label?: string, savedAt = new Date().toISOString()) {
    const last = entry.versions.at(-1);
    if (!last || last.hash !== hash) entry.versions.push({ label: label ?? nextVersionLabel(entry.versions), hash, savedAt });
    return entry;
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
      try { files = await loadLane(customDir(name), name, local); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      const hash = contentHash(files);
      return makeRead(files, { name, source: 'workspace', version: 0 }, undefined, {
        builtin: false, readonly: false, versionLabel: await versionLabelFor(name, hash),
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
      const label = await versionLabelFor(name, pin.hash);
      let files: LaneFiles | null = null;
      try { files = await readContent(workspace, pin.hash, name); } catch { /* fall through to local */ }
      if (files) {
        return makeRead(files, { name, source: 'workspace', version: 0 }, pin, {
          builtin: false, readonly: false, versionLabel: label,
        });
      }
      if (existsSync(customDir(name))) {
        let current: LaneFiles;
        try { current = await loadLane(customDir(name), name, local); }
        catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
        return makeRead(current, { name, source: 'workspace', version: 0 }, pin, {
          builtin: false, readonly: false, versionLabel: label,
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
    const laneManifest = await readLaneManifest(workspace);
    const entries = new Map<string, LaneEntry>();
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
      const laneEntry = laneManifest?.lanes[name];
      try {
        const files = await loadLane(customDir(name), name, local);
        const header = validateLaneFiles(name, files);
        const hash = contentHash(files);
        const latest = latestVersion(laneEntry);
        const pending = !!laneEntry && copyMetaExists(workspace, laneEntry.id) && latest !== undefined && latest.hash !== hash;
        entries.set(name, {
          name, source: 'workspace', version: 0, hash, builtin: false, readonly: false,
          versionLabel: pending ? '待完成保存' : versionLabelForHash(laneEntry, hash) ?? shortHash(hash), header,
          ...(laneEntry ? { id: laneEntry.id } : {}), ...(pending ? { pending: true } : {}),
        });
      } catch (err) {
        entries.set(name, {
          name, source: 'workspace', version: 0, builtin: false, readonly: false, error: errorText(err),
          ...(laneEntry ? { id: laneEntry.id } : {}),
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
    if (laneManifest) {
      for (const [name, entry] of Object.entries(laneManifest.lanes)) {
        if (entries.has(name) || existsSync(customDir(name)) || !copyMetaExists(workspace, entry.id)) continue;
        const latestHash = latestVersion(entry)?.hash;
        let header: LaneHeader | undefined;
        let hash: string | undefined = latestHash;
        try {
          const files = await readCopyFilesRaw(workspace, entry.id);
          const parsed = parseCopyFiles(files);
          if (parsed.header) header = parsed.header;
          if (files['LANE.md'] !== undefined) hash = contentHash(files);
        } catch { /* the pending row still names the save */ }
        entries.set(name, {
          name, source: 'workspace', version: 0, builtin: false, readonly: false,
          versionLabel: '待完成保存', pending: true, id: entry.id,
          ...(hash ? { hash } : {}), ...(header ? { header } : {}),
        });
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
      const laneManifest = await beginWrite();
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
        try { oldFiles = await loadLane(target, name, local); }
        catch (err) { throw new LaneError('lane-invalid', `lane ${name}: ${errorText(err)}`, { cause: err }); }
        const oldHash = contentHash(oldFiles);
        if (options.ifHash !== oldHash) {
          throw new LaneError('lane-conflict', `lane ${name} changed since it was read (expected ${options.ifHash ?? 'a hash'}, found ${oldHash})`);
        }
        await writeContent(workspace, oldFiles);
        await writeContent(workspace, files);
        await writeCustomDir(workspace, name, files);
      } else {
        if (options.ifHash !== undefined) {
          throw new LaneError('lane-conflict', `lane ${name} no longer exists; refresh before creating it`);
        }
        await writeContent(workspace, files);
        await writeCustomDir(workspace, name, files);
      }
      const doc = laneManifest ?? emptyLaneManifest();
      const existing = doc.lanes[name];
      const next: LaneManifestEntry = existing
        ? { ...existing, source: { kind: 'workspace' }, versions: [...existing.versions] }
        : { id: newCopyId(), source: { kind: 'workspace' }, versions: [] };
      putVersion(next, newHash);
      doc.lanes[name] = next;
      await writeLaneManifest(workspace, doc);
    });
  }
  async function rename(from: string, to: string, files: LaneFiles, options: { ifHash: string }): Promise<LaneRead> {
    return withWorkspaceWrite(workspace, async () => {
      const laneManifest = await beginWrite();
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
      try { oldFiles = await loadLane(customDir(from), from, local); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      if (contentHash(oldFiles) !== options.ifHash) throw new LaneError('lane-conflict', `lane ${from} changed since it was read; refresh and retry`);
      const doc = laneManifest ?? emptyLaneManifest();
      const owned = doc.lanes[to];
      if (existsSync(customDir(to)) || manifest?.builtins[to]?.state === 'installed'
          || manifest?.builtins[to]?.state === 'conflict' || existsSync(join(factory, to, 'LANE.md'))
          || (owned && owned.id !== doc.lanes[from]?.id)) {
        throw new LaneError('lane-conflict', `target lane ${to} already exists or conflicts with a package seed`);
      }
      await writeContent(workspace, oldFiles);
      await writeContent(workspace, files);
      const newHash = contentHash(files);
      const existing = doc.lanes[from];
      if (existing) delete doc.lanes[from];
      const next: LaneManifestEntry = existing
        ? { ...existing, source: { kind: 'workspace' }, versions: [...existing.versions] }
        : { id: newCopyId(), source: { kind: 'workspace' }, versions: [] };
      putVersion(next, newHash);
      doc.lanes[to] = next;
      await writeLaneManifest(workspace, doc);
      await writeCustomDir(workspace, to, files);
      at('lane.rename-published');
      await removeCustomDir(workspace, from);
      return readUnpinned(to, manifest);
    });
  }
  async function remove(name: string, options: { ifHash: string }) {
    laneName(name);
    if (!options || typeof options.ifHash !== 'string' || !options.ifHash) {
      throw new LaneError('lane-conflict', `lane ${name} removal requires ifHash; refresh and retry`);
    }
    await withWorkspaceWrite(workspace, async () => {
      const laneManifest = await beginWrite();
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
      const doc = laneManifest ?? emptyLaneManifest();
      const laneEntry = doc.lanes[name];
      const id = laneEntry?.id;
      if (id) assertIdle(id);
      let oldFiles: LaneFiles | undefined;
      if (exists) {
        try { oldFiles = await loadLane(target, name, local); }
        catch { throw new LaneError('lane-conflict', `lane ${name} is unreadable; refresh and retry`); }
        const oldHash = contentHash(oldFiles);
        if (options.ifHash !== oldHash) {
          throw new LaneError('lane-conflict', `lane ${name} changed since it was read; refresh and retry`);
        }
      } else {
        const latestHash = latestVersion(laneEntry)?.hash;
        let copyHash: string | undefined;
        if (id && copyMetaExists(workspace, id)) {
          try {
            const files = await readCopyFilesRaw(workspace, id);
            if (files['LANE.md'] !== undefined) copyHash = contentHash(files);
          } catch { /* the latest version hash can still authorize the pending delete */ }
        }
        const matches = options.ifHash === copyHash || options.ifHash === latestHash;
        if (!laneEntry || !matches) {
          throw new LaneError('lane-conflict', `lane ${name} is not installed; refresh and retry`);
        }
      }
      let lastSavedName: string | undefined;
      if (id) {
        await sessions?.close(id);
        lastSavedName = (await readCopyMeta(workspace, id))?.lastSavedName;
      }
      if (oldFiles) await writeContent(workspace, oldFiles);
      if (id) {
        await removeCopyMeta(workspace, id);
        await removeCopyDir(workspace, id);
      }
      const deleteNames = new Set<string>([name]);
      if (lastSavedName) deleteNames.add(lastSavedName);
      for (const key of Object.keys(doc.lanes)) if (id && doc.lanes[key]?.id === id) deleteNames.add(key);
      for (const oldName of deleteNames) {
        try { laneName(oldName); } catch { continue; }
        await removeCustomDir(workspace, oldName);
      }
      const ownedKeys = Object.keys(doc.lanes).filter(key => key === name || (!!id && doc.lanes[key]?.id === id));
      if (ownedKeys.length) {
        for (const key of ownedKeys) delete doc.lanes[key];
        await writeLaneManifest(workspace, doc);
      }
      if (manifest?.builtins[name]?.state === 'conflict') {
        const builtin = manifest.builtins[name]!;
        await writeManifest(workspace, {
          ...manifest,
          builtins: { ...manifest.builtins, [name]: { state: 'deleted', ...(builtin.hash ? { hash: builtin.hash } : {}) } },
        });
      }
      if (id) await sessions?.archive(id);
    });
  }
  async function installBuiltin(name: string, expected: { seedHash: string; expect: 'installed' | 'absent'; ifHash?: string }): Promise<LaneEntry> {
    laneName(name);
    if (!expected || typeof expected.seedHash !== 'string' || (expected.expect !== 'installed' && expected.expect !== 'absent')) {
      throw new LaneError('lane-invalid', 'invalid built-in install expectation');
    }
    return withWorkspaceWrite(workspace, async () => {
      await beginWrite();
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
        const laneManifest = await beginWrite();
        const manifest = await readManifest(workspace);
        if (!manifest) throw new LaneError('lane-not-found', 'workspace workflows are not initialized');
        const target = customDir(name);
        if (conflictInstalledCustom(manifest, name)) throw conflictError(name);
        const doc = laneManifest ?? emptyLaneManifest();
        const existing = doc.lanes[name];
        const last = latestVersion(existing);
        const registrySource = existing?.source.kind === 'registry' && existing.source.revision === revision && last?.hash === hash;
        if (existsSync(target)) {
          let dirHash: string | undefined;
          try { dirHash = contentHash(await loadLane(target, name, local)); } catch { /* not a retry */ }
          if (!registrySource || dirHash !== hash) {
            throw new LaneError('lane-conflict', `a lane named ${name} already exists in this workspace`);
          }
          return;
        }
        if (manifest.builtins[name]?.state === 'installed' || manifest.builtins[name]?.state === 'conflict'
            || existsSync(join(factory, name, 'LANE.md'))) {
          throw new LaneError('lane-conflict', `a lane named ${name} already exists in this workspace`);
        }
        if (existing && !registrySource) {
          throw new LaneError('lane-conflict', `a lane named ${name} already exists in this workspace`);
        }
        await writeContent(workspace, files);
        if (!registrySource) {
          const entry: LaneManifestEntry = existing
            ? { id: existing.id, source: { kind: 'registry', revision }, versions: [...existing.versions] }
            : { id: newCopyId(), source: { kind: 'registry', revision }, versions: [] };
          putVersion(entry, hash, String(revision));
          doc.lanes[name] = entry;
          await writeLaneManifest(workspace, doc);
        }
        await writeCustomDir(workspace, name, files);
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
  function checkedLaneName(value: unknown): string {
    if (typeof value !== 'string') throw new LaneError('lane-invalid', 'lane name must be a string');
    try { return laneName(value); } catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
  }
  async function listCopies(): Promise<LaneCopySummary[]> {
    const rows = await listCopyMetas(workspace);
    const out: LaneCopySummary[] = [];
    for (const row of rows) {
      const files = await readCopyFilesRaw(workspace, row.id);
      const parsed = parseCopyFiles(files);
      out.push({
        id: row.id, kind: row.meta.kind, baseHash: row.meta.baseHash,
        ...(row.meta.lastSavedName !== undefined ? { lastSavedName: row.meta.lastSavedName } : {}),
        createdAt: row.meta.createdAt,
        ...(parsed.name !== undefined ? { name: parsed.name } : {}),
        ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
        ...(files['LANE.md'] !== undefined ? { hash: contentHash(files) } : {}),
        ...(parsed.errors.length ? { errors: parsed.errors } : {}),
      });
    }
    return out;
  }
  async function readCopy(id: string): Promise<LaneCopyView> {
    checkCopyId(id);
    return copyView(id);
  }
  async function writeCopy(id: string, input: { ifHash?: string; path: string; content: string }): Promise<LaneCopyView> {
    checkCopyId(id);
    if (!input || typeof input.path !== 'string' || typeof input.content !== 'string') {
      throw new LaneError('lane-invalid', 'copy write requires path and content');
    }
    try { relativeFile(input.path); } catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
    return withWorkspaceWrite(workspace, async () => {
      await beginWrite();
      assertIdle(id);
      const meta = await requireCopyMeta(workspace, id);
      const files = await readCopyFilesRaw(workspace, id);
      const currentHash = contentHash(files);
      if (input.ifHash !== undefined && input.ifHash !== currentHash) {
        throw new LaneError('lane-conflict', `workflow copy ${id} changed since it was read`);
      }
      files[input.path] = input.content;
      await writeAsync(join(copyDir(workspace, id), input.path), Buffer.from(input.content), 0o644);
      return copyView(id, meta, files);
    });
  }
  async function openCopy(input: LaneOpenCopyInput): Promise<LaneCopyView> {
    if (!input || !['new', 'edit', 'clone'].includes(input.kind)) throw new LaneError('lane-invalid', 'copy kind is invalid');
    if (input.summary !== undefined && typeof input.summary !== 'string') throw new LaneError('lane-invalid', 'summary must be a string');
    return withWorkspaceWrite(workspace, async () => {
      const laneManifest = await beginWrite();
      const manifest = await readManifest(workspace);
      const doc = laneManifest ?? emptyLaneManifest();
      const createdAt = new Date().toISOString();
      if (input.kind === 'new') {
        const name = checkedLaneName(input.name);
        await assertCopyNameFree(name, { manifest, lanes: doc });
        const header: LaneHeader = { format: 1, lane: name, summary: input.summary ?? '', steps: [] };
        const files: LaneFiles = { 'LANE.md': formatLane(header, '') };
        const id = newCopyId();
        const meta: LaneCopyMeta = { kind: 'new', baseHash: contentHash(files), createdAt };
        await writeCopyTree(workspace, id, files, meta);
        return copyView(id, meta, files);
      }
      if (input.kind === 'edit') {
        const sourceName = checkedLaneName(input.source ?? input.name);
        const row = await readUnpinned(sourceName, manifest);
        if (row.builtin || row.readonly) throw new LaneError('lane-readonly', `built-in lane ${sourceName} is read-only`);
        let entry = doc.lanes[sourceName];
        if (!entry) {
          entry = { id: newCopyId(), source: { kind: 'workspace' }, versions: [] };
          doc.lanes[sourceName] = entry;
          await writeLaneManifest(workspace, doc);
        }
        if (copyMetaExists(workspace, entry.id)) return copyView(entry.id);
        const files: LaneFiles = { ...row.files };
        const meta: LaneCopyMeta = { kind: 'edit', baseHash: row.hash, lastSavedName: sourceName, createdAt };
        await writeCopyTree(workspace, entry.id, files, meta);
        return copyView(entry.id, meta, files);
      }
      const target = checkedLaneName(input.name);
      if (typeof input.source !== 'string') throw new LaneError('lane-invalid', 'clone requires a source lane');
      const sourceName = checkedLaneName(input.source);
      const source = await readUnpinned(sourceName, manifest);
      await assertCopyNameFree(target, { manifest, lanes: doc });
      const body = splitLane(source.files['LANE.md']!).body;
      const header: LaneHeader = { ...source.header, lane: target, ...(input.summary !== undefined ? { summary: input.summary } : {}) };
      const files: LaneFiles = { ...source.files, 'LANE.md': formatLane(header, body) };
      const id = newCopyId();
      const meta: LaneCopyMeta = { kind: 'clone', baseHash: source.hash, createdAt };
      await writeCopyTree(workspace, id, files, meta);
      return copyView(id, meta, files);
    });
  }
  async function discardCopy(id: string): Promise<void> {
    checkCopyId(id);
    await withWorkspaceWrite(workspace, async () => {
      const laneManifest = await beginWrite();
      assertIdle(id);
      const meta = await requireCopyMeta(workspace, id);
      const doc = laneManifest ?? emptyLaneManifest();
      const entryKeys = findEntryKeys(doc, id);
      let formalName: string | undefined;
      for (const key of entryKeys) if (existsSync(customDir(key))) { formalName = key; break; }
      if (!formalName && meta.lastSavedName && existsSync(customDir(meta.lastSavedName))) formalName = meta.lastSavedName;
      if (formalName) {
        let files: LaneFiles;
        try { files = await loadLane(customDir(formalName), formalName, local); }
        catch (err) { throw new LaneError('lane-invalid', `lane ${formalName}: ${errorText(err)}`, { cause: err }); }
        const hash = contentHash(files);
        await writeCopyTree(workspace, id, files, {
          kind: meta.kind, baseHash: hash, lastSavedName: formalName, createdAt: meta.createdAt,
        });
        return;
      }
      await sessions?.close(id);
      await removeCopyMeta(workspace, id);
      await removeCopyDir(workspace, id);
      if (entryKeys.length) {
        for (const key of entryKeys) delete doc.lanes[key];
        await writeLaneManifest(workspace, doc);
      }
      await sessions?.archive(id);
    });
  }
  async function saveCopy(id: string): Promise<LaneRead> {
    checkCopyId(id);
    return withWorkspaceWrite(workspace, async () => {
      const laneManifest = await beginWrite();
      assertIdle(id);
      const meta = await requireCopyMeta(workspace, id);
      const manifest = await readManifest(workspace);
      const files = await readCopyFilesRaw(workspace, id);
      const md = files['LANE.md'];
      if (typeof md !== 'string') throw new LaneError('lane-invalid', 'LANE.md is missing');
      let header: LaneHeader;
      try { header = parseHeader(md); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      const name = header.lane;
      try { validateLaneFiles(name, files); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      const doc = laneManifest ?? emptyLaneManifest();
      const staleKeys = findEntryKeys(doc, id);
      const oldNames = new Set<string>(staleKeys);
      if (meta.lastSavedName) oldNames.add(meta.lastSavedName);
      await assertCopyNameFree(name, { id, manifest, lanes: doc, allowedFormal: oldNames });
      const newHash = contentHash(files);
      await writeContent(workspace, files);
      const oldEntry = staleKeys.length ? doc.lanes[staleKeys[0]!] : undefined;
      const updated: LaneManifestEntry = oldEntry
        ? { id, source: { kind: 'workspace' }, versions: [...oldEntry.versions] }
        : { id, source: { kind: 'workspace' }, versions: [] };
      for (const key of staleKeys) delete doc.lanes[key];
      putVersion(updated, newHash);
      doc.lanes[name] = updated;
      await writeLaneManifest(workspace, doc);
      at('lane.version-appended');
      await writeCustomDir(workspace, name, files);
      const renamed = [...oldNames].some(old => old !== name);
      if (renamed) at('lane.rename-published');
      for (const old of oldNames) {
        if (old === name) continue;
        try { laneName(old); } catch { continue; }
        await removeCustomDir(workspace, old);
      }
      await writeCopyMeta(workspace, id, {
        kind: meta.kind, baseHash: newHash, lastSavedName: name, createdAt: meta.createdAt,
      });
      return makeRead(files, { name, source: 'workspace', version: 0 }, undefined, {
        builtin: false, readonly: false, versionLabel: versionLabelForHash(updated, newHash) ?? shortHash(newHash),
      });
    });
  }
  async function versions(name: string): Promise<LaneVersionView[]> {
    laneName(name);
    const manifest = await readLaneManifest(workspace);
    const entry = manifest?.lanes[name];
    if (!entry) return [];
    let currentHash: string | undefined;
    if (existsSync(customDir(name))) {
      try { currentHash = contentHash(await loadLane(customDir(name), name, local)); } catch { /* unreadable current lane marks no version */ }
    }
    return entry.versions.map(version => ({
      ...version, ...(currentHash !== undefined && version.hash === currentHash ? { current: true } : {}),
    }));
  }
  async function findVersion(entry: LaneManifestEntry, key: string) {
    for (let i = entry.versions.length - 1; i >= 0; i--) {
      const version = entry.versions[i]!;
      if (version.label === key || version.hash === key) return version;
    }
    return undefined;
  }
  async function versionContent(name: string, key: string): Promise<LaneVersionContentView> {
    laneName(name);
    const manifest = await readLaneManifest(workspace);
    const entry = manifest?.lanes[name];
    if (!entry || typeof key !== 'string' || !key) throw new LaneError('lane-not-found', `lane ${name} has no such version`);
    const version = await findVersion(entry, key);
    if (!version) throw new LaneError('lane-not-found', `lane ${name} has no such version`);
    const files = await readContentFiles(workspace, version.hash);
    if (!files || typeof files['LANE.md'] !== 'string') {
      throw new LaneError('lane-not-found', `lane ${name} version ${version.label} content is missing`);
    }
    if (contentHash(files) !== version.hash) throw new LaneError('lane-invalid', `lane ${name} version ${version.label} content hash mismatch`);
    let header: LaneHeader;
    try { header = parseHeader(files['LANE.md']); }
    catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
    return { ...version, files, header };
  }
  async function startFromVersion(name: string, key: string): Promise<LaneCopyView> {
    laneName(name);
    if (typeof key !== 'string' || !key) throw new LaneError('lane-not-found', `lane ${name} has no such version`);
    return withWorkspaceWrite(workspace, async () => {
      const laneManifest = await beginWrite();
      const doc = laneManifest ?? emptyLaneManifest();
      const entry = doc.lanes[name];
      if (!entry) throw new LaneError('lane-not-found', `lane ${name} has no such version`);
      assertIdle(entry.id);
      const version = await findVersion(entry, key);
      if (!version) throw new LaneError('lane-not-found', `lane ${name} has no such version`);
      const content = await readContentFiles(workspace, version.hash);
      if (!content || typeof content['LANE.md'] !== 'string') {
        throw new LaneError('lane-not-found', `lane ${name} version ${version.label} content is missing`);
      }
      if (contentHash(content) !== version.hash) throw new LaneError('lane-invalid', `lane ${name} version ${version.label} content hash mismatch`);
      let header: LaneHeader;
      try { header = parseHeader(content['LANE.md']); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      const files: LaneFiles = header.lane === name
        ? { ...content }
        : { ...content, 'LANE.md': formatLane({ ...header, lane: name }, splitLane(content['LANE.md']).body) };
      try { validateLaneFiles(name, files); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      const existing = await readCopyMeta(workspace, entry.id);
      const meta: LaneCopyMeta = {
        kind: 'edit', baseHash: version.hash, lastSavedName: name,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      };
      await writeCopyTree(workspace, entry.id, files, meta);
      return copyView(entry.id, meta, files);
    });
  }
  async function reconcile(): Promise<void> {
    await withWorkspaceWrite(workspace, () => reconcileWorkspace(workspace, sessions));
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
      initialize: () => initializeWorkspace(factory, workspace), reconcile,
      listCopies, readCopy, writeCopy, openCopy, discardCopy, saveCopy, versions, versionContent, startFromVersion,
    },
    handbook,
  };
}
export * from './lanes.ts';
