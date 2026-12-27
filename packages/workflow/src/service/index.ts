import { existsSync } from 'node:fs';
import { readFile, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { LaneCopySummary, LaneCopyView, LaneEntry, LaneFiles, LaneHeader, LaneOpenCopyInput, LanePin, LaneRead, LaneVersionContentView, LaneVersionRecord, LaneVersionView } from '@polyforge/contract';
import { workedBySession } from '@polyforge/contract';
import { at, errorText, writeAsync } from '@polyforge/kernel';
import { authoringErrors, formatLane, laneName, parseHeader, relativeFile, splitLane, validateHeader } from '../model/header.ts';
import {
  checkCopyId, copyDir, copyMetaExists, draftsRoot, isCopyId, listCopyMetas, newCopyId, parseCopyFiles, readCopyFilesRaw, readCopyMeta,
  removeCopyDir, removeCopyMeta, requireCopyMeta, writeCopyMeta, writeCopyTree, type LaneCopyMeta,
} from './copies.ts';
import { LaneError } from './errors.ts';
import {
  builtinNames, contentHash, customDirNames, emptyLaneManifest, isBuiltinName, latestVersion, loadLane, nextVersionLabel,
  readContent, readContentFiles, readLaneManifest, readTreeFiles, recoverCustomDirs, removeCustomDir, shortHash, validateLaneFiles,
  versionLabelForHash, writeContent, writeCustomDir, writeLaneManifest, type LaneManifest, type LaneManifestEntry,
} from './installed.ts';
import { withLaneWrite } from './queue.ts';

export { LaneError, type LaneErrorCode } from './errors.ts';
export { withLaneWrite } from './queue.ts';
export { contentHash, customWorkflowsDir, shortHash } from './installed.ts';
export { copyMetaExists as laneCopyExists, copyDir as laneCopyDir, draftsRoot as laneDraftsDir } from './copies.ts';

/** The session port station wires for an edit copy's bound workflow session. */
export type LaneSessionPort = {
  busy(id: string): boolean;
  close(id: string): Promise<void> | void;
  archive(id: string): Promise<void> | void;
  list(): Promise<readonly string[]> | readonly string[];
};

export const butlerHandbookParts = ['common', 'ticket'] as const;
export type ButlerHandbookPart = (typeof butlerHandbookParts)[number];
/** The ticket handbook comes first, so its 「下面的硬规矩」 points to the common one below. */
export const butlerHandbookPreface: readonly ButlerHandbookPart[] = ['ticket', 'common'];
export function isButlerHandbookPart(value: unknown): value is ButlerHandbookPart {
  return typeof value === 'string' && (butlerHandbookParts as readonly string[]).includes(value);
}

function handbookFile(part: string): string {
  if (!isButlerHandbookPart(part)) throw new Error(`未知的管家手册部分：${part}`);
  return `_butler/${part}.md`;
}

/** Where a host's workflows are: the host package's own, and the directory of the custom ones. */
export type LaneRoots = { factory: string; custom: string };
export type WorkflowOptions = LaneRoots & { registry?: LaneRegistry; sessions?: LaneSessionPort };

export interface LaneRegistry {
  archive(name: string, version: number): Promise<LaneFiles>;
}

/** The AIHub registry as pinned tickets read it: one published version by number. */
export function laneRegistry(hub: { doRaw(method: string, path: string, body?: unknown): Promise<Buffer | null> }): LaneRegistry {
  return {
    async archive(name, version) {
      const raw = await hub.doRaw('GET', `/api/v1/workflows/${encodeURIComponent(name)}/versions/${version}`);
      if (!raw) throw new Error('AIHub 注册表无响应');
      return JSON.parse(raw.toString());
    },
  };
}

/** One lane directory read as it is, offline. An edit copy (`_drafts/<wf_id>`) takes its name from its LANE.md header. */
export async function readLaneDirectory(path: string): Promise<LaneRead> {
  const dir = resolve(path), parent = dirname(dir);
  const draft = basename(parent) === '_drafts' && isCopyId(basename(dir));
  const name = draft ? parseHeader(await readFile(join(dir, 'LANE.md'), 'utf8')).lane : laneName(basename(dir));
  const files = await loadLane(dir, name, draft ? dirname(parent) : parent);
  const header = validateLaneFiles(name, files);
  const hash = contentHash(files);
  return {
    files, header, pin: draft ? { name, source: 'workspace', version: 0, hash } : { name, source: 'factory', version: 1, hash },
    hash, builtin: false, readonly: false, versionLabel: shortHash(hash),
  };
}

async function saveSnapshot(dir: string, files: LaneFiles) {
  for (const path of Object.keys(files)) relativeFile(path);
  // Publish the header only after all the briefs it names exist. The point between them arms a
  // kill -9 test of an interrupted claim snapshot (kernel at(), PF_CRASH_AT): the briefs are out,
  // the header and the pin are not. Content-library writes never call this.
  for (const path of Object.keys(files).sort((a, b) => Number(a === 'LANE.md') - Number(b === 'LANE.md'))) {
    if (path === 'LANE.md') at('lane.briefs-published');
    await writeAsync(join(dir, path), Buffer.from(files[path]), 0o644);
  }
}

async function reconcileManifestLocked(custom: string, manifest: LaneManifest | null, sessions?: LaneSessionPort): Promise<LaneManifest | null> {
  const customDir = (name: string) => join(custom, name);
  const draftEntries = await readdir(draftsRoot(custom), { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => err.code === 'ENOENT' ? [] : Promise.reject(err));
  let changed = false; for (const entry of draftEntries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || copyMetaExists(custom, entry.name)) continue;
    await rm(join(draftsRoot(custom), entry.name), { recursive: true, force: true });
  }
  const doc = manifest ?? emptyLaneManifest();
  const deletedIds: string[] = [];
  for (const [name, entry] of Object.entries(doc.lanes)) {
    const hasDir = existsSync(customDir(name));
    const hasCopy = copyMetaExists(custom, entry.id);
    if (!hasDir && hasCopy) continue;
    if (!hasDir && !hasCopy) {
      delete doc.lanes[name];
      changed = true;
      deletedIds.push(entry.id);
    }
  }
  if (changed) await writeLaneManifest(custom, doc);
  if (sessions) {
    const copyIds = new Set<string>();
    for (const entry of draftEntries) {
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

async function reconcileLocked(custom: string, sessions?: LaneSessionPort): Promise<LaneManifest | null> { await recoverCustomDirs(custom); return reconcileManifestLocked(custom, await readLaneManifest(custom), sessions); }

/** Reconcile the custom lanes and edit copies; the caller holds the write queue. */
export async function reconcileLanes(custom: string, sessions?: LaneSessionPort): Promise<void> {
  await reconcileLocked(custom, sessions);
}

export function workflow({ factory, custom, registry, sessions }: WorkflowOptions) {
  async function registryCall<T>(what: string, run: () => Promise<T>): Promise<T> {
    if (!registry) throw new LaneError('lane-unavailable', '未连接车道注册表');
    try {
      return await run();
    } catch (err) {
      if (err instanceof LaneError) throw err;
      throw new LaneError('lane-unavailable', `${what}: ${errorText(err)}`, { cause: err });
    }
  }
  function makeRead(files: LaneFiles, meta: Omit<LanePin, 'hash'>, pin: LanePin | undefined, extra: {
    builtin: boolean; versionLabel: string;
  }): LaneRead {
    const header = validateHeader(files['LANE.md'], Object.keys(files), meta.name);
    const hash = contentHash(files);
    if (pin && pin.hash !== hash) throw new LaneError('lane-invalid', `lane_pin hash 不匹配：${meta.name}`);
    return {
      files, header, pin: pin ?? { ...meta, hash }, hash,
      builtin: extra.builtin, readonly: extra.builtin, versionLabel: extra.versionLabel,
    };
  }
  function entryFor(name: string, fields: Omit<LaneEntry, 'name'>): LaneEntry { return { name, ...fields }; }
  function customDir(name: string) {
    return join(custom, name);
  }
  /** A custom lane's files; one that does not load comes as it stands, for the editor to repair. */
  async function editableFiles(name: string): Promise<LaneFiles> {
    try { return await loadLane(customDir(name), name, custom); } catch { return readTreeFiles(customDir(name)); }
  }
  async function versionLabelFor(name: string, hash: string): Promise<string> {
    try {
      const manifest = await readLaneManifest(custom);
      return versionLabelForHash(manifest?.lanes[name], hash) ?? shortHash(hash);
    } catch {
      return shortHash(hash);
    }
  }
  function assertIdle(id: string) {
    if (sessions?.busy(id)) throw new LaneError('lane-conflict', `lane ${id} has a running session; stop it before writing`);
  }
  function beginWrite(): Promise<LaneManifest | null> { return reconcileLocked(custom, sessions); }
  function findEntryKeys(manifest: LaneManifest, id: string) {
    return Object.keys(manifest.lanes).filter(name => manifest.lanes[name]!.id === id);
  }
  async function copyName(id: string): Promise<string | undefined> {
    const files = await readCopyFilesRaw(custom, id);
    return parseCopyFiles(files).name;
  }
  async function assertCopyNameFree(name: string, opts: {
    id?: string; lanes: LaneManifest; allowedFormal?: ReadonlySet<string>;
  }) {
    for (const row of await listCopyMetas(custom)) {
      if (row.id === opts.id) continue;
      if (await copyName(row.id) === name) throw new LaneError('lane-name-conflict', `lane name ${name} is already used by another edit copy`);
    }
    if (workedBySession(name)) throw new LaneError('lane-name-conflict', `工作流名称 ${name} 留给主会话做的票，请改名`);
    if (isBuiltinName(factory, name)) throw new LaneError('lane-name-conflict', `工作流名称 ${name} 与内置工作流同名，请改名`);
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
    const info = meta ?? await requireCopyMeta(custom, id);
    const all = files ?? await readCopyFilesRaw(custom, id);
    const parsed = parseCopyFiles(all);
    return {
      id, kind: info.kind, baseHash: info.baseHash, ...(info.lastSavedName !== undefined ? { lastSavedName: info.lastSavedName } : {}),
      createdAt: info.createdAt, files: all, header: parsed.header, errors: parsed.errors,
      ...(parsed.name !== undefined ? { name: parsed.name } : {}), ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
      hash: contentHash(all),
    };
  }
  function putVersion(entry: LaneManifestEntry, hash: string) {
    const last = entry.versions.at(-1);
    if (!last || last.hash !== hash) entry.versions.push({ label: nextVersionLabel(entry.versions), hash, savedAt: new Date().toISOString() });
    return entry;
  }
  async function readBuiltin(name: string): Promise<LaneRead> {
    let files: LaneFiles;
    try { files = await loadLane(join(factory, name), name, factory); }
    catch (err) { throw new LaneError('lane-invalid', `built-in lane ${name}: ${errorText(err)}`, { cause: err }); }
    return makeRead(files, { name, source: 'factory', version: 1 }, undefined, { builtin: true, versionLabel: shortHash(contentHash(files)) });
  }
  // A custom lane keeps its name when a later host package ships a built-in of the same name.
  async function readUnpinned(name: string): Promise<LaneRead> {
    if (existsSync(customDir(name))) {
      let files: LaneFiles;
      try { files = await loadLane(customDir(name), name, custom); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      return makeRead(files, { name, source: 'workspace', version: 0 }, undefined, {
        builtin: false, versionLabel: await versionLabelFor(name, contentHash(files)),
      });
    }
    if (isBuiltinName(factory, name)) return readBuiltin(name);
    throw new LaneError('lane-not-found', `lane ${name} is not on this host`);
  }
  async function readPinned(name: string, pin: LanePin): Promise<LaneRead> {
    if (pin.name !== name) throw new Error('lane_pin name 不匹配');
    if (pin.source === 'workspace') {
      if (pin.version !== 0) throw new Error('lane_pin version 不匹配');
      const label = await versionLabelFor(name, pin.hash);
      let files: LaneFiles | null = null;
      try { files = await readContent(custom, pin.hash, name); } catch { /* fall through to local */ }
      if (files) {
        return makeRead(files, { name, source: 'workspace', version: 0 }, pin, {
          builtin: false, versionLabel: label,
        });
      }
      if (existsSync(customDir(name))) {
        let current: LaneFiles;
        try { current = await loadLane(customDir(name), name, custom); }
        catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
        return makeRead(current, { name, source: 'workspace', version: 0 }, pin, {
          builtin: false, versionLabel: label,
        });
      }
      throw new LaneError('lane-not-found', `lane_pin workspace 内容缺失：${name} ${pin.hash}`);
    }
    if (pin.source === 'factory') {
      if (!Number.isSafeInteger(pin.version) || pin.version < 1) throw new Error('lane_pin version 不匹配');
      let files = await readContent(custom, pin.hash, name).catch(() => null);
      if (!files) {
        const shipped = await readBuiltin(name).catch(() => undefined);
        if (shipped?.hash !== pin.hash) throw new LaneError('lane-not-found', `lane_pin factory 内容缺失：${name} ${pin.hash}`);
        files = shipped.files;
      }
      return makeRead(files, { name, source: 'factory', version: pin.version }, pin, { builtin: true, versionLabel: shortHash(pin.hash) });
    }
    if (pin.source === 'registry') {
      if (!Number.isSafeInteger(pin.version) || pin.version < 1) throw new Error('lane_pin version 不匹配');
      const files = await registryCall('读取注册表归档', () => registry!.archive(name, pin.version));
      return makeRead(files, { name, source: 'registry', version: pin.version }, pin, {
        builtin: false, versionLabel: String(pin.version),
      });
    }
    throw new Error('lane_pin source 不匹配');
  }
  async function read(name: string, pin?: LanePin): Promise<LaneRead> {
    laneName(name);
    if (pin) return readPinned(name, pin);
    return readUnpinned(name);
  }
  async function frozen(dir: string, pin: LanePin) {
    laneName(pin.name);
    const files = await loadLane(dir, pin.name);
    const row = makeRead(files, { name: pin.name, source: pin.source, version: pin.version }, pin, {
      builtin: pin.source === 'factory', versionLabel: shortHash(pin.hash),
    });
    return { header: row.header, pin: row.pin };
  }
  async function snapshot(name: string, destination: string, pinned?: LanePin) {
    const { files, header, pin } = await read(name, pinned);
    // A later claim of this ticket reads the same content, whatever the host package or the custom lane is by then.
    if (pin.source !== 'registry') await writeContent(custom, files);
    await saveSnapshot(destination, files);
    return { header, pin };
  }
  async function list(): Promise<LaneEntry[]> {
    const laneManifest = await readLaneManifest(custom);
    const entries = new Map<string, LaneEntry>();
    for (const name of await customDirNames(custom)) {
      const laneEntry = laneManifest?.lanes[name];
      try {
        const files = await loadLane(customDir(name), name, custom);
        const header = validateLaneFiles(name, files);
        const hash = contentHash(files);
        const latest = latestVersion(laneEntry);
        const pending = !!laneEntry && copyMetaExists(custom, laneEntry.id) && latest !== undefined && latest.hash !== hash;
        entries.set(name, entryFor(name, { source: 'workspace', version: 0, hash, builtin: false, readonly: false, versionLabel: pending ? '待完成保存' : versionLabelForHash(laneEntry, hash) ?? shortHash(hash), header, ...(laneEntry ? { id: laneEntry.id } : {}), ...(pending ? { pending: true } : {}) }));
      } catch (err) {
        entries.set(name, entryFor(name, { source: 'workspace', version: 0, builtin: false, readonly: false, error: errorText(err), ...(laneEntry ? { id: laneEntry.id } : {}) }));
      }
    }
    if (laneManifest) {
      for (const [name, entry] of Object.entries(laneManifest.lanes)) {
        if (entries.has(name) || isBuiltinName(factory, name) || !copyMetaExists(custom, entry.id)) continue;
        const latestHash = latestVersion(entry)?.hash;
        let header: LaneHeader | undefined;
        let hash: string | undefined = latestHash;
        try {
          const files = await readCopyFilesRaw(custom, entry.id);
          const parsed = parseCopyFiles(files);
          if (parsed.header) header = parsed.header;
          if (files['LANE.md'] !== undefined) hash = contentHash(files);
        } catch { /* the pending row still names the save */ }
        entries.set(name, entryFor(name, { source: 'workspace', version: 0, builtin: false, readonly: false, versionLabel: '待完成保存', pending: true, id: entry.id, ...(hash ? { hash } : {}), ...(header ? { header } : {}) }));
      }
    }
    for (const name of await builtinNames(factory)) {
      if (entries.has(name)) continue;
      const facts = { source: 'factory', version: 1, builtin: true, readonly: true } as const;
      try {
        const { hash, versionLabel, header } = await readBuiltin(name);
        entries.set(name, entryFor(name, { ...facts, hash, versionLabel, header }));
      } catch (err) { entries.set(name, entryFor(name, { ...facts, error: errorText(err) })); }
    }
    return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
  }
  async function remove(name: string, options: { ifHash: string }) {
    laneName(name);
    if (!options || typeof options.ifHash !== 'string' || !options.ifHash) {
      throw new LaneError('lane-conflict', `lane ${name} removal requires ifHash; refresh and retry`);
    }
    await withLaneWrite(custom, async () => {
      const laneManifest = await beginWrite();
      const target = customDir(name);
      const exists = existsSync(target);
      const doc = laneManifest ?? emptyLaneManifest();
      const laneEntry = doc.lanes[name];
      if (!exists && !laneEntry && isBuiltinName(factory, name)) throw new LaneError('lane-readonly', `built-in lane ${name} is read-only`);
      const id = laneEntry?.id;
      if (id) assertIdle(id);
      let oldFiles: LaneFiles | undefined;
      if (exists) {
        try { oldFiles = await loadLane(target, name, custom); }
        catch { throw new LaneError('lane-conflict', `lane ${name} is unreadable; refresh and retry`); }
        const oldHash = contentHash(oldFiles);
        if (options.ifHash !== oldHash) {
          throw new LaneError('lane-conflict', `lane ${name} changed since it was read; refresh and retry`);
        }
      } else {
        const latestHash = latestVersion(laneEntry)?.hash;
        let copyHash: string | undefined;
        if (id && copyMetaExists(custom, id)) {
          try {
            const files = await readCopyFilesRaw(custom, id);
            if (files['LANE.md'] !== undefined) copyHash = contentHash(files);
          } catch { /* the latest version hash can still authorize the pending delete */ }
        }
        const matches = options.ifHash === copyHash || options.ifHash === latestHash;
        if (!laneEntry || !matches) {
          throw new LaneError('lane-conflict', `lane ${name} is not on this host; refresh and retry`);
        }
      }
      let lastSavedName: string | undefined;
      if (id) {
        await sessions?.close(id);
        lastSavedName = (await readCopyMeta(custom, id))?.lastSavedName;
      }
      const oldNames = [...new Set([name, ...(lastSavedName ? [lastSavedName] : []), ...Object.keys(doc.lanes).filter(key => id && doc.lanes[key]?.id === id)])].filter(oldName => {
        try { laneName(oldName); } catch { return false; }
        return oldName === name || !doc.lanes[oldName] || doc.lanes[oldName]!.id === id;
      });
      if (oldFiles) await writeContent(custom, oldFiles);
      for (const oldName of oldNames) if (oldName !== name && existsSync(customDir(oldName))) try {
        await writeContent(custom, await loadLane(customDir(oldName), oldName, custom));
      } catch { /* unreadable residue is not archived */ }
      if (id) {
        await removeCopyMeta(custom, id);
        await removeCopyDir(custom, id);
      }
      for (const oldName of oldNames) await removeCustomDir(custom, oldName);
      const ownedKeys = Object.keys(doc.lanes).filter(key => key === name || (!!id && doc.lanes[key]?.id === id));
      if (ownedKeys.length) {
        for (const key of ownedKeys) delete doc.lanes[key];
        await writeLaneManifest(custom, doc);
      }
      if (id) await sessions?.archive(id);
    });
  }
  function checkedLaneName(value: unknown): string {
    if (typeof value !== 'string') throw new LaneError('lane-invalid', 'lane name must be a string');
    try { return laneName(value); } catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
  }
  async function listCopies(): Promise<LaneCopySummary[]> {
    const rows = await listCopyMetas(custom);
    const out: LaneCopySummary[] = [];
    for (const row of rows) {
      const { files, header: _header, hash, errors, ...summary } = await copyView(row.id, row.meta); out.push({ ...summary, ...(files['LANE.md'] !== undefined ? { hash } : {}), ...(errors.length ? { errors } : {}) });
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
    return withLaneWrite(custom, async () => {
      await beginWrite();
      assertIdle(id);
      const meta = await requireCopyMeta(custom, id);
      const files = await readCopyFilesRaw(custom, id);
      const currentHash = contentHash(files);
      if (input.ifHash !== undefined && input.ifHash !== currentHash) {
        throw new LaneError('lane-conflict', `workflow copy ${id} changed since it was read`);
      }
      files[input.path] = input.content;
      await writeAsync(join(copyDir(custom, id), input.path), Buffer.from(input.content), 0o644);
      return copyView(id, meta, files);
    });
  }
  async function openCopy(input: LaneOpenCopyInput): Promise<LaneCopyView> {
    if (!input || !['new', 'edit', 'clone'].includes(input.kind)) throw new LaneError('lane-invalid', 'copy kind is invalid');
    if (input.summary !== undefined && typeof input.summary !== 'string') throw new LaneError('lane-invalid', 'summary must be a string');
    return withLaneWrite(custom, async () => {
      const laneManifest = await beginWrite();
      const doc = laneManifest ?? emptyLaneManifest();
      const createdAt = new Date().toISOString();
      if (input.kind === 'new') {
        const name = checkedLaneName(input.name);
        await assertCopyNameFree(name, { lanes: doc });
        const header: LaneHeader = { format: 1, lane: name, summary: input.summary ?? '', steps: [] };
        const files: LaneFiles = { 'LANE.md': formatLane(header, '') };
        const id = newCopyId();
        const meta: LaneCopyMeta = { kind: 'new', baseHash: contentHash(files), createdAt };
        await writeCopyTree(custom, id, files, meta);
        return copyView(id, meta, files);
      }
      if (input.kind === 'edit') {
        const sourceName = checkedLaneName(input.source ?? input.name);
        let entry = doc.lanes[sourceName];
        if (entry && copyMetaExists(custom, entry.id)) return copyView(entry.id);
        if (!existsSync(customDir(sourceName))) {
          if (isBuiltinName(factory, sourceName)) throw new LaneError('lane-readonly', `built-in lane ${sourceName} is read-only`);
          throw new LaneError('lane-not-found', `lane ${sourceName} is not on this host`);
        }
        const files = await editableFiles(sourceName);
        if (!entry) {
          entry = { id: newCopyId(), source: { kind: 'workspace' }, versions: [] };
          doc.lanes[sourceName] = entry;
          await writeLaneManifest(custom, doc);
        }
        const meta: LaneCopyMeta = { kind: 'edit', baseHash: contentHash(files), lastSavedName: sourceName, createdAt };
        await writeCopyTree(custom, entry.id, files, meta);
        return copyView(entry.id, meta, files);
      }
      const target = checkedLaneName(input.name);
      if (typeof input.source !== 'string') throw new LaneError('lane-invalid', 'clone requires a source lane');
      const sourceName = checkedLaneName(input.source);
      const source = await readUnpinned(sourceName);
      await assertCopyNameFree(target, { lanes: doc });
      const body = splitLane(source.files['LANE.md']!).body;
      const header: LaneHeader = { ...source.header, lane: target, ...(input.summary !== undefined ? { summary: input.summary } : {}) };
      const files: LaneFiles = { ...source.files, 'LANE.md': formatLane(header, body) };
      const id = newCopyId();
      const meta: LaneCopyMeta = { kind: 'clone', baseHash: source.hash, createdAt };
      await writeCopyTree(custom, id, files, meta);
      return copyView(id, meta, files);
    });
  }
  async function discardCopy(id: string): Promise<void> {
    checkCopyId(id);
    await withLaneWrite(custom, async () => {
      const laneManifest = await beginWrite();
      assertIdle(id);
      const meta = await requireCopyMeta(custom, id);
      const doc = laneManifest ?? emptyLaneManifest();
      const entryKeys = findEntryKeys(doc, id);
      let formalName = entryKeys.length === 1 ? entryKeys[0] : undefined, formalFiles: LaneFiles | undefined;
      if (entryKeys.length) { const latest = formalName ? latestVersion(doc.lanes[formalName]) : undefined;
        if (formalName !== meta.lastSavedName || !formalName || !existsSync(customDir(formalName))) throw new LaneError('lane-conflict', `工作流副本 ${id} 待完成保存，请先重跑保存或删除`);
        formalFiles = await editableFiles(formalName);
        if (latest && latest.hash !== contentHash(formalFiles)) throw new LaneError('lane-conflict', `工作流副本 ${id} 待完成保存，请先重跑保存或删除`);
      } else if (meta.lastSavedName && existsSync(customDir(meta.lastSavedName))) { formalName = meta.lastSavedName; formalFiles = await editableFiles(formalName); }
      if (formalName && formalFiles) {
        await writeCopyTree(custom, id, formalFiles, { kind: meta.kind, baseHash: contentHash(formalFiles), lastSavedName: formalName, createdAt: meta.createdAt });
        return;
      }
      await sessions?.close(id);
      await removeCopyMeta(custom, id);
      await removeCopyDir(custom, id);
      await sessions?.archive(id);
    });
  }
  async function saveCopy(id: string): Promise<LaneRead> {
    checkCopyId(id);
    return withLaneWrite(custom, async () => {
      const laneManifest = await beginWrite();
      assertIdle(id);
      const meta = await requireCopyMeta(custom, id);
      const raw = await readCopyFilesRaw(custom, id), md = raw['LANE.md'];
      if (typeof md !== 'string') throw new LaneError('lane-invalid', 'LANE.md is missing');
      let header: LaneHeader;
      try { header = parseHeader(md); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      const name = header.lane;
      const files: LaneFiles = { 'LANE.md': md }; for (const { brief } of header.steps) if (brief && raw[brief] !== undefined) files[brief] = raw[brief]!;
      try { validateLaneFiles(name, files); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      const errors = authoringErrors(header);
      if (errors.length) throw new LaneError('lane-invalid', errors.join('；'));
      const doc = laneManifest ?? emptyLaneManifest();
      const staleKeys = findEntryKeys(doc, id);
      const oldNames = new Set<string>(staleKeys);
      if (meta.lastSavedName) oldNames.add(meta.lastSavedName);
      await assertCopyNameFree(name, { id, lanes: doc, allowedFormal: oldNames });
      const newHash = contentHash(files);
      await writeContent(custom, files);
      const oldEntry = staleKeys.length ? doc.lanes[staleKeys[0]!] : undefined;
      const updated: LaneManifestEntry = oldEntry
        ? { id, source: { kind: 'workspace' }, versions: [...oldEntry.versions] }
        : { id, source: { kind: 'workspace' }, versions: [] };
      for (const key of staleKeys) delete doc.lanes[key];
      putVersion(updated, newHash);
      doc.lanes[name] = updated;
      await writeLaneManifest(custom, doc);
      at('lane.version-appended');
      await writeCustomDir(custom, name, files);
      const renamed = [...oldNames].some(old => old !== name);
      if (renamed) at('lane.rename-published');
      for (const old of oldNames) {
        if (old === name) continue;
        try { laneName(old); } catch { continue; }
        if (doc.lanes[old] && doc.lanes[old]!.id !== id) continue;
        await removeCustomDir(custom, old);
      }
      await writeCopyMeta(custom, id, {
        kind: meta.kind, baseHash: contentHash(raw), lastSavedName: name, createdAt: meta.createdAt,
      });
      return makeRead(files, { name, source: 'workspace', version: 0 }, undefined, {
        builtin: false, versionLabel: versionLabelForHash(updated, newHash) ?? shortHash(newHash),
      });
    });
  }
  async function versions(name: string): Promise<LaneVersionView[]> {
    laneName(name);
    const manifest = await readLaneManifest(custom);
    const entry = manifest?.lanes[name];
    if (!entry) return [];
    let currentHash: string | undefined;
    if (existsSync(customDir(name))) {
      try { currentHash = contentHash(await loadLane(customDir(name), name, custom)); } catch { /* unreadable current lane marks no version */ }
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
  async function loadVersion(name: string, entry: LaneManifestEntry, key: string): Promise<{ version: LaneVersionRecord; files: LaneFiles; header: LaneHeader }> {
    if (typeof key !== 'string' || !key) throw new LaneError('lane-not-found', `lane ${name} has no such version`);
    const version = await findVersion(entry, key); if (!version) throw new LaneError('lane-not-found', `lane ${name} has no such version`);
    const files = await readContentFiles(custom, version.hash);
    if (!files || typeof files['LANE.md'] !== 'string') {
      throw new LaneError('lane-not-found', `lane ${name} version ${version.label} content is missing`);
    }
    if (contentHash(files) !== version.hash) throw new LaneError('lane-invalid', `lane ${name} version ${version.label} content hash mismatch`);
    let header: LaneHeader;
    try { header = parseHeader(files['LANE.md']); }
    catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
    return { version, files, header };
  }
  async function versionContent(name: string, key: string): Promise<LaneVersionContentView> {
    laneName(name);
    const entry = (await readLaneManifest(custom))?.lanes[name]; if (!entry) throw new LaneError('lane-not-found', `lane ${name} has no such version`);
    const { version, files, header } = await loadVersion(name, entry, key); return { ...version, files, header };
  }
  async function startFromVersion(name: string, key: string): Promise<LaneCopyView> {
    laneName(name);
    return withLaneWrite(custom, async () => {
      const laneManifest = await beginWrite();
      const doc = laneManifest ?? emptyLaneManifest();
      const entry = doc.lanes[name];
      if (!entry) throw new LaneError('lane-not-found', `lane ${name} has no such version`);
      assertIdle(entry.id);
      const { version, files: content, header } = await loadVersion(name, entry, key);
      const files: LaneFiles = header.lane === name
        ? { ...content }
        : { ...content, 'LANE.md': formatLane({ ...header, lane: name }, splitLane(content['LANE.md']).body) };
      try { validateLaneFiles(name, files); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      const existing = await readCopyMeta(custom, entry.id);
      const meta: LaneCopyMeta = {
        kind: 'edit', baseHash: version.hash, lastSavedName: name,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      };
      await writeCopyTree(custom, entry.id, files, meta);
      return copyView(entry.id, meta, files);
    });
  }
  async function reconcile(): Promise<void> {
    await withLaneWrite(custom, () => reconcileLanes(custom, sessions));
  }
  const stepHeader = async () => {
    const [principles, checklist] = await Promise.all(['principles.md', 'step-header.md'].map(name =>
      readFile(join(factory, '_shared', name), 'utf8').catch(() => '')));
    return [principles && `## 工作原则\n\n${principles}`, checklist].filter(Boolean).join('\n\n');
  };
  const handbook = {
    read: async (part: ButlerHandbookPart) => {
      const book = handbookFile(part);
      return await readFile(join(existsSync(join(custom, book)) ? custom : factory, book), 'utf8');
    },
    /** Whether this host has its own edited copy. */
    edited: (part: ButlerHandbookPart) => existsSync(join(custom, handbookFile(part))),
    write: async (part: ButlerHandbookPart, md: string) => {
      await writeAsync(join(custom, handbookFile(part)), Buffer.from(md), 0o644);
    },
    reset: async (part: ButlerHandbookPart) => {
      await rm(join(custom, handbookFile(part)), { force: true });
    },
  };
  return {
    lanes: {
      list, read, remove, snapshot, frozen, reconcile,
      listCopies, readCopy, writeCopy, openCopy, discardCopy, saveCopy, versions, versionContent, startFromVersion,
    },
    handbook,
    stepHeader,
  };
}
export * from './lanes.ts';
