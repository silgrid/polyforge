import { existsSync } from 'node:fs';
import { readFile, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type { LaneCopySummary, LaneCopyView, LaneEntry, LaneFiles, LaneHeader, LaneOpenCopyInput, LanePin, LaneRead, LaneSaveOptions, LaneVersionContentView, LaneVersionRecord, LaneVersionView } from '@polyforge/contract';
import { LANE_TRIAL_FILE, workedBySession } from '@polyforge/contract';
import { at, errorText, writeAsync } from '@polyforge/kernel';
import { authoringErrors, formatLane, laneName, parseHeader, relativeFile, splitLane } from '../model/header.ts';
import {
  checkCopyId, copyDir, copyMetaExists, draftsRoot, isCopyId, listCopyMetas, newCopyId, parseCopyFiles, readCopyFilesRaw, readCopyMeta,
  removeCopyDir, removeCopyMeta, requireCopyMeta, writeCopyMeta, writeCopyTree, type LaneCopyMeta,
} from './copies.ts';
import { LaneError } from './errors.ts';
import {
  builtinNames, contentHash, customDirNames, emptyLaneManifest, isBuiltinName, laneFiles, latestVersion, loadLane, loadTrial, nextVersionLabel,
  readContent, readContentFiles, readLaneManifest, readTreeFiles, recoverCustomDirs, removeCustomDir, resolveUsing, shortHash, validateLaneFiles,
  versionByLabel, versionLabelForHash, withTrial, writeContent, writeCustomDir, writeLaneManifest, type LaneManifest, type LaneManifestEntry,
} from './installed.ts';
import { withLaneWrite } from './queue.ts';

export { LaneError, type LaneErrorCode } from './errors.ts';
export { withLaneWrite } from './queue.ts';
export { contentHash, customWorkflowsDir, shortHash } from './installed.ts';
export { copyMetaExists as laneCopyExists, copyDir as laneCopyDir, draftsRoot as laneDraftsDir } from './copies.ts';

export type LaneSessionPort = {
  busy(id: string): boolean;
  close(id: string): Promise<void> | void;
  archive(id: string): Promise<void> | void;
  list(): Promise<readonly string[]> | readonly string[];
};

export const butlerHandbookParts = ['common', 'ticket'] as const;
export type ButlerHandbookPart = (typeof butlerHandbookParts)[number];
export const butlerHandbookPreface: readonly ButlerHandbookPart[] = ['ticket', 'common'];
export function isButlerHandbookPart(value: unknown): value is ButlerHandbookPart {
  return typeof value === 'string' && (butlerHandbookParts as readonly string[]).includes(value);
}

function handbookFile(part: string): string {
  if (!isButlerHandbookPart(part)) throw new Error(`未知的管家手册部分：${part}`);
  return `_butler/${part}.md`;
}

export type LaneRoots = { factory: string; custom: string };
export type WorkflowOptions = LaneRoots & { registry?: LaneRegistry; sessions?: LaneSessionPort };

export interface LaneRegistry {
  archive(name: string, version: number): Promise<LaneFiles>;
}

export async function readLaneDirectory(path: string): Promise<LaneRead> {
  const dir = resolve(path), parent = dirname(dir);
  const draft = basename(parent) === '_drafts' && isCopyId(basename(dir));
  const name = draft ? parseHeader(await readFile(join(dir, 'LANE.md'), 'utf8')).lane : laneName(basename(dir));
  const files = await loadLane(dir, name, draft ? dirname(parent) : parent);
  const header = validateLaneFiles(name, files);
  const hash = contentHash(files), trial = await loadTrial(dir);
  return {
    files, header, pin: draft ? { name, source: 'workspace', version: 0, hash } : { name, source: 'factory', version: 1, hash },
    hash, builtin: false, readonly: false, versionLabel: shortHash(hash), ...(trial !== undefined ? { trial } : {}),
  };
}

async function saveSnapshot(dir: string, files: LaneFiles) {
  for (const path of Object.keys(files)) relativeFile(path);
  for (const path of Object.keys(files).sort((a, b) => Number(a === 'LANE.md') - Number(b === 'LANE.md'))) {
    if (path === 'LANE.md') at('lane.briefs-published');
    await writeAsync(join(dir, path), Buffer.from(files[path]), 0o644);
  }
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && !Object.hasOwn(files, relative(dir, path))) await rm(path);
  }
}

async function reconcileManifestLocked(
  custom: string,
  manifest: LaneManifest | null,
  sessions?: LaneSessionPort,
  factory?: string,
): Promise<LaneManifest | null> {
  const customDir = (name: string) => join(custom, name);
  const draftEntries = await readdir(draftsRoot(custom), { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => err.code === 'ENOENT' ? [] : Promise.reject(err));
  let changed = false;
  for (const entry of draftEntries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || copyMetaExists(custom, entry.name)) continue;
    await rm(join(draftsRoot(custom), entry.name), { recursive: true, force: true });
  }
  const doc = manifest ?? emptyLaneManifest();
  const deletedIds: string[] = [];
  for (const [name, entry] of Object.entries(doc.lanes)) {
    const hasDir = existsSync(customDir(name));
    const hasCopy = copyMetaExists(custom, entry.id);
    const keepBuiltinHistory = entry.versions.length > 0 && (factory ? isBuiltinName(factory, name) : entry.seen !== undefined);
    if (!hasDir && (hasCopy || keepBuiltinHistory)) continue;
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

async function reconcileLocked(custom: string, sessions?: LaneSessionPort, factory?: string): Promise<LaneManifest | null> {
  await recoverCustomDirs(custom);
  return reconcileManifestLocked(custom, await readLaneManifest(custom), sessions, factory);
}

export async function reconcileLanes(custom: string, sessions?: LaneSessionPort, factory?: string): Promise<void> {
  await reconcileLocked(custom, sessions, factory);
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
    builtin: boolean; customized?: boolean; news?: boolean; versionLabel: string; trial?: string;
  }): LaneRead {
    const header = validateLaneFiles(meta.name, files);
    const hash = contentHash(files);
    if (pin && pin.hash !== hash) throw new LaneError('lane-invalid', `lane_pin hash 不匹配：${meta.name}`);
    return {
      files, header, pin: pin ?? { ...meta, hash }, hash,
      builtin: extra.builtin, readonly: extra.builtin,
      ...(extra.customized ? { customized: true } : {}),
      ...(extra.news ? { news: true } : {}),
      versionLabel: extra.versionLabel,
      ...(extra.trial !== undefined ? { trial: extra.trial } : {}),
    };
  }
  function entryFor(name: string, fields: Omit<LaneEntry, 'name'>): LaneEntry { return { name, ...fields }; }
  function customDir(name: string) {
    return join(custom, name);
  }
  async function editableFiles(name: string): Promise<LaneFiles> {
    try { return withTrial(await loadLane(customDir(name), name, custom), await loadTrial(customDir(name))); } catch { return readTreeFiles(customDir(name)); }
  }
  async function readManifestQuiet(): Promise<LaneManifest | null> {
    try { return await readLaneManifest(custom); } catch { return null; }
  }
  async function versionLabelFor(name: string, hash: string, manifest?: LaneManifest | null): Promise<string> {
    const doc = manifest !== undefined ? manifest : await readManifestQuiet();
    const entry = doc?.lanes[name];
    const active = resolveUsing(entry, hash);
    if (active && active.hash === hash) return active.label;
    return versionLabelForHash(entry, hash) ?? shortHash(hash);
  }
  async function officialNews(name: string, entry: LaneManifestEntry | undefined): Promise<boolean> {
    if (!isBuiltinName(factory, name) || !entry?.seen || !existsSync(customDir(name))) return false;
    const official = await readBuiltin(name).catch(() => undefined);
    return Boolean(official && official.hash !== entry.seen);
  }
  async function recordSeenOfficial(name: string, entry: LaneManifestEntry): Promise<LaneRead> {
    const official = await readBuiltin(name);
    await writeContent(custom, official.files);
    entry.seen = official.hash;
    return official;
  }
  async function builtinHeaderError(name: string, header: LaneHeader): Promise<string | undefined> {
    if (!isBuiltinName(factory, name)) return undefined;
    const official = await readBuiltin(name).catch(() => undefined);
    if (official?.header.acceptance === 'none' && header.acceptance !== 'none') {
      return `内置工作流 ${name} 必须保留 acceptance: none，主机自动发起的运行没有验收，删掉会导致无法认领`;
    }
    return undefined;
  }
  function assertIdle(id: string) {
    if (sessions?.busy(id)) throw new LaneError('lane-conflict', `lane ${id} has a running session; stop it before writing`);
  }
  function beginWrite(): Promise<LaneManifest | null> { return reconcileLocked(custom, sessions, factory); }
  function findEntryKeys(manifest: LaneManifest, id: string) {
    return Object.keys(manifest.lanes).filter(name => manifest.lanes[name]!.id === id);
  }
  async function copyName(id: string): Promise<string | undefined> {
    const files = await readCopyFilesRaw(custom, id);
    return parseCopyFiles(files).name;
  }
  async function assertCopyNameFree(name: string, opts: {
    id?: string; lanes: LaneManifest; allowedFormal?: ReadonlySet<string>; allowBuiltin?: boolean;
  }) {
    for (const row of await listCopyMetas(custom)) {
      if (row.id === opts.id) continue;
      if (await copyName(row.id) === name) throw new LaneError('lane-name-conflict', `lane name ${name} is already used by another edit copy`);
    }
    if (workedBySession(name)) throw new LaneError('lane-name-conflict', `工作流名称 ${name} 是保留的，请改名`);
    if (!opts.allowBuiltin && isBuiltinName(factory, name)) {
      throw new LaneError('lane-name-conflict', `工作流名称 ${name} 与内置工作流同名，请改名`);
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
  function copyContentHash(raw: LaneFiles): string | undefined {
    const md = raw['LANE.md'];
    if (typeof md !== 'string') return undefined;
    try {
      const header = parseHeader(md);
      return contentHash(laneFiles(header, raw));
    } catch {
      return undefined;
    }
  }
  async function resolveCopyState(id: string, meta: LaneCopyMeta, raw: LaneFiles, doc: LaneManifest | null) {
    const staleKeys = doc ? findEntryKeys(doc, id) : [];
    const formalName = staleKeys[0] ?? meta.lastSavedName;
    const entry = formalName ? doc?.lanes[formalName] : undefined;
    const builtin = meta.kind === 'edit' && !!formalName && isBuiltinName(factory, formalName);
    const hasCustom = !!formalName && existsSync(customDir(formalName));
    let dirHash: string | undefined;
    if (hasCustom) {
      try { dirHash = contentHash(await loadLane(customDir(formalName), formalName, custom)); } catch {}
    }
    const active = hasCustom ? resolveUsing(entry, dirHash) : undefined;
    const canOverwrite = Boolean(meta.began && hasCustom && active?.label === meta.began && versionByLabel(entry, meta.began));
    const rawHash = copyContentHash(raw);
    const pendingSame = Boolean(entry?.using && rawHash && versionByLabel(entry, entry.using)?.hash === rawHash);
    let moved = false;
    if (meta.kind === 'edit' && formalName && !pendingSame) {
      if (meta.began) moved = !hasCustom || active?.label !== meta.began;
      else if (builtin && hasCustom) moved = true;
    }
    const nextVersion = nextVersionLabel(entry?.versions ?? []);
    return { formalName, entry, builtin, hasCustom, active, canOverwrite, moved, nextVersion };
  }
  async function copyView(id: string, meta?: LaneCopyMeta, files?: LaneFiles, manifest?: LaneManifest | null): Promise<LaneCopyView> {
    const info = meta ?? await requireCopyMeta(custom, id);
    const all = files ?? await readCopyFilesRaw(custom, id);
    const parsed = parseCopyFiles(all);
    const errors = [...parsed.errors];
    if (parsed.header) {
      const headerError = await builtinHeaderError(parsed.header.lane, parsed.header);
      if (headerError) errors.push(headerError);
    }
    const doc = manifest !== undefined ? manifest : await readManifestQuiet();
    const state = await resolveCopyState(id, info, all, doc);
    return {
      id,
      kind: info.kind,
      baseHash: info.baseHash,
      ...(info.lastSavedName !== undefined ? { lastSavedName: info.lastSavedName } : {}),
      ...(info.began !== undefined ? { began: info.began } : {}),
      ...(state.builtin ? { builtin: true } : {}),
      canOverwrite: state.canOverwrite,
      ...(state.canOverwrite && info.began ? { overwriteVersion: info.began } : {}),
      nextVersion: state.nextVersion,
      ...(state.moved ? { moved: true } : {}),
      createdAt: info.createdAt,
      files: all,
      header: parsed.header,
      errors,
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
      hash: contentHash(all),
    };
  }
  function appendVersion(entry: LaneManifestEntry, hash: string): LaneVersionRecord {
    const record: LaneVersionRecord = {
      label: nextVersionLabel(entry.versions),
      hash,
      savedAt: new Date().toISOString(),
    };
    entry.versions.push(record);
    entry.using = record.label;
    return record;
  }
  async function ensureHistoryRecorded(doc: LaneManifest, name: string, files: LaneFiles): Promise<{ entry: LaneManifestEntry; changed: boolean }> {
    let entry = doc.lanes[name];
    let changed = false;
    if (!entry) {
      entry = { id: newCopyId(), source: { kind: 'workspace' }, versions: [] };
      doc.lanes[name] = entry;
      changed = true;
    }
    const hash = contentHash(files);
    const current = versionByLabel(entry, entry.using);
    if (current && current.hash === hash) return { entry, changed };
    await writeContent(custom, files);
    const existingLabel = versionLabelForHash(entry, hash);
    if (existingLabel) {
      entry.using = existingLabel;
      return { entry, changed: true };
    }
    appendVersion(entry, hash);
    return { entry, changed: true };
  }
  async function readBuiltin(name: string): Promise<LaneRead> {
    let files: LaneFiles;
    try { files = await loadLane(join(factory, name), name, factory); }
    catch (err) { throw new LaneError('lane-invalid', `built-in lane ${name}: ${errorText(err)}`, { cause: err }); }
    return makeRead(files, { name, source: 'factory', version: 1 }, undefined, {
      builtin: true, versionLabel: shortHash(contentHash(files)), trial: await loadTrial(join(factory, name)),
    });
  }
  async function readUnpinned(name: string): Promise<LaneRead> {
    if (existsSync(customDir(name))) {
      let files: LaneFiles;
      try { files = await loadLane(customDir(name), name, custom); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      const hash = contentHash(files);
      const manifest = await readManifestQuiet();
      const entry = manifest?.lanes[name];
      const customized = isBuiltinName(factory, name);
      const news = customized ? await officialNews(name, entry) : false;
      return makeRead(files, { name, source: 'workspace', version: 0 }, undefined, {
        builtin: false,
        customized,
        news,
        versionLabel: await versionLabelFor(name, hash, manifest),
        trial: await loadTrial(customDir(name)),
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
      try { files = await readContent(custom, pin.hash, name); } catch {}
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
    // A later claim of this ticket must read the same content, whatever the host package is by then.
    if (pin.source !== 'registry') await writeContent(custom, files);
    await saveSnapshot(destination, files);
    return { header, pin };
  }
  async function list(): Promise<LaneEntry[]> {
    const laneManifest = await readLaneManifest(custom);
    const entries = new Map<string, LaneEntry>();
    for (const name of await customDirNames(custom)) {
      const laneEntry = laneManifest?.lanes[name];
      const customized = isBuiltinName(factory, name);
      const news = customized ? await officialNews(name, laneEntry) : false;
      try {
        const files = await loadLane(customDir(name), name, custom);
        const header = validateLaneFiles(name, files);
        const hash = contentHash(files);
        const active = resolveUsing(laneEntry, hash);
        const pending = Boolean(laneEntry?.using && active && active.hash !== hash);
        const label = pending ? '待完成保存' : (active?.label ?? versionLabelForHash(laneEntry, hash) ?? shortHash(hash));
        entries.set(name, entryFor(name, {
          source: 'workspace',
          version: 0,
          hash,
          builtin: false,
          readonly: false,
          ...(customized ? { customized: true } : {}),
          ...(news ? { news: true } : {}),
          versionLabel: label,
          header,
          ...(laneEntry ? { id: laneEntry.id } : {}),
          ...(pending ? { pending: true } : {}),
        }));
      } catch (err) {
        entries.set(name, entryFor(name, {
          source: 'workspace',
          version: 0,
          builtin: false,
          readonly: false,
          ...(customized ? { customized: true } : {}),
          ...(news ? { news: true } : {}),
          error: errorText(err),
          ...(laneEntry ? { id: laneEntry.id } : {}),
        }));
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
        } catch {}
        entries.set(name, entryFor(name, {
          source: 'workspace',
          version: 0,
          builtin: false,
          readonly: false,
          versionLabel: '待完成保存',
          pending: true,
          id: entry.id,
          ...(hash ? { hash } : {}),
          ...(header ? { header } : {}),
        }));
      }
    }
    for (const name of await builtinNames(factory)) {
      if (entries.has(name)) continue;
      const laneEntry = laneManifest?.lanes[name];
      const facts = { source: 'factory', version: 1, builtin: true, readonly: true, ...(laneEntry ? { id: laneEntry.id } : {}) } as const;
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
      if (isBuiltinName(factory, name)) throw new LaneError('lane-readonly', `built-in lane ${name} is read-only`);
      const target = customDir(name);
      const exists = existsSync(target);
      const doc = laneManifest ?? emptyLaneManifest();
      const laneEntry = doc.lanes[name];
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
          } catch {}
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
      } catch {}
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
    const doc = await readManifestQuiet();
    const out: LaneCopySummary[] = [];
    for (const row of rows) {
      const view = await copyView(row.id, row.meta, undefined, doc);
      out.push({
        id: view.id,
        kind: view.kind,
        baseHash: view.baseHash,
        ...(view.lastSavedName !== undefined ? { lastSavedName: view.lastSavedName } : {}),
        ...(view.began !== undefined ? { began: view.began } : {}),
        ...(view.builtin ? { builtin: true } : {}),
        createdAt: view.createdAt,
        ...(view.name !== undefined ? { name: view.name } : {}),
        ...(view.summary !== undefined ? { summary: view.summary } : {}),
        ...(view.files['LANE.md'] !== undefined && view.hash ? { hash: view.hash } : {}),
        ...(view.errors.length ? { errors: view.errors } : {}),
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
  async function prepareEditLive(doc: LaneManifest, sourceName: string) {
    const hasCustom = existsSync(customDir(sourceName));
    const isBuiltin = isBuiltinName(factory, sourceName);
    let entry = doc.lanes[sourceName];
    let liveFiles: LaneFiles;
    let liveUsing: string | undefined;
    let pending = false;
    let manifestDirty = false;
    if (hasCustom) {
      liveFiles = await editableFiles(sourceName);
      let cleanFiles: LaneFiles | undefined;
      try {
        cleanFiles = await loadLane(customDir(sourceName), sourceName, custom);
        validateLaneFiles(sourceName, cleanFiles);
      } catch {
        cleanFiles = undefined;
      }
      if (cleanFiles) {
        const cleanHash = contentHash(cleanFiles);
        const active = resolveUsing(entry, cleanHash);
        pending = Boolean(entry?.using && active && active.hash !== cleanHash);
        if (!pending) {
          const recorded = await ensureHistoryRecorded(doc, sourceName, cleanFiles);
          entry = recorded.entry;
          manifestDirty = recorded.changed;
          liveUsing = entry.using;
        }
      } else if (!entry) {
        entry = { id: newCopyId(), source: { kind: 'workspace' }, versions: [] };
        doc.lanes[sourceName] = entry;
        manifestDirty = true;
      }
      if (entry && isBuiltin && !entry.seen) {
        await recordSeenOfficial(sourceName, entry);
        manifestDirty = true;
      }
    } else {
      const official = await readBuiltin(sourceName);
      liveFiles = withTrial(official.files, official.trial);
      if (!entry) {
        await writeContent(custom, official.files);
        entry = { id: newCopyId(), source: { kind: 'workspace' }, versions: [], seen: official.hash };
        doc.lanes[sourceName] = entry;
        manifestDirty = true;
      } else if (!entry.seen) {
        await writeContent(custom, official.files);
        entry.seen = official.hash;
        manifestDirty = true;
      }
    }
    if (manifestDirty) await writeLaneManifest(custom, doc);
    return { entry: entry!, liveFiles, liveUsing, pending };
  }
  async function openEditCopy(doc: LaneManifest, sourceName: string, createdAt: string): Promise<LaneCopyView> {
    const hasCustom = existsSync(customDir(sourceName));
    const isBuiltin = isBuiltinName(factory, sourceName);
    const existingEntry = doc.lanes[sourceName];
    if (!hasCustom && !isBuiltin) {
      if (existingEntry && copyMetaExists(custom, existingEntry.id)) return copyView(existingEntry.id, undefined, undefined, doc);
      throw new LaneError('lane-not-found', `lane ${sourceName} is not on this host`);
    }
    const { entry, liveFiles, liveUsing, pending } = await prepareEditLive(doc, sourceName);
    if (copyMetaExists(custom, entry.id)) {
      const existingMeta = await requireCopyMeta(custom, entry.id);
      const existingFiles = await readCopyFilesRaw(custom, entry.id);
      const untouched = contentHash(existingFiles) === existingMeta.baseHash;
      const liveHash = contentHash(liveFiles);
      if (!pending && untouched && (liveHash !== existingMeta.baseHash || existingMeta.began !== liveUsing)) {
        assertIdle(entry.id);
        const refreshed: LaneCopyMeta = {
          kind: 'edit',
          baseHash: liveHash,
          lastSavedName: sourceName,
          ...(liveUsing ? { began: liveUsing } : {}),
          createdAt: existingMeta.createdAt,
        };
        await writeCopyTree(custom, entry.id, liveFiles, refreshed);
        return copyView(entry.id, refreshed, liveFiles, doc);
      }
      return copyView(entry.id, existingMeta, existingFiles, doc);
    }
    const meta: LaneCopyMeta = {
      kind: 'edit',
      baseHash: contentHash(liveFiles),
      lastSavedName: sourceName,
      ...(liveUsing ? { began: liveUsing } : {}),
      createdAt,
    };
    await writeCopyTree(custom, entry.id, liveFiles, meta);
    return copyView(entry.id, meta, liveFiles, doc);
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
        return openEditCopy(doc, checkedLaneName(input.source ?? input.name), createdAt);
      }
      const target = checkedLaneName(input.name);
      if (typeof input.source !== 'string') throw new LaneError('lane-invalid', 'clone requires a source lane');
      const sourceName = checkedLaneName(input.source);
      const source = await readUnpinned(sourceName);
      await assertCopyNameFree(target, { lanes: doc });
      const body = splitLane(source.files['LANE.md']!).body;
      const header: LaneHeader = { ...source.header, lane: target, ...(input.summary !== undefined ? { summary: input.summary } : {}) };
      const files: LaneFiles = withTrial({ ...source.files, 'LANE.md': formatLane(header, body) }, source.trial);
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
      const formalName = entryKeys.length === 1 ? entryKeys[0] : undefined;
      if (entryKeys.length) {
        const entry = formalName ? doc.lanes[formalName] : undefined;
        const hasCustom = !!formalName && existsSync(customDir(formalName));
        const isBuiltin = !!formalName && isBuiltinName(factory, formalName);
        if (isBuiltin && !hasCustom && !entry?.using) {
          await sessions?.close(id);
          await removeCopyMeta(custom, id);
          await removeCopyDir(custom, id);
          if (entry && entry.versions.length === 0) {
            delete doc.lanes[formalName!];
            await writeLaneManifest(custom, doc);
          }
          await sessions?.archive(id);
          return;
        }
        if (formalName !== meta.lastSavedName || !formalName || !hasCustom) {
          throw new LaneError('lane-conflict', `工作流副本 ${id} 待完成保存，请先重跑保存或删除`);
        }
        const formalFiles = await editableFiles(formalName);
        const { [LANE_TRIAL_FILE]: _trial, ...content } = formalFiles;
        const dirHash = contentHash(content);
        const used = entry?.using ? versionByLabel(entry, entry.using) : undefined;
        if (used && used.hash !== dirHash) {
          throw new LaneError('lane-conflict', `工作流副本 ${id} 待完成保存，请先重跑保存或删除`);
        }
        const began = resolveUsing(entry, dirHash)?.label;
        await writeCopyTree(custom, id, formalFiles, {
          kind: meta.kind,
          baseHash: contentHash(formalFiles),
          lastSavedName: formalName,
          ...(began ? { began } : {}),
          createdAt: meta.createdAt,
        });
        return;
      }
      if (meta.lastSavedName && existsSync(customDir(meta.lastSavedName))) {
        const formalFiles = await editableFiles(meta.lastSavedName);
        await writeCopyTree(custom, id, formalFiles, {
          kind: meta.kind,
          baseHash: contentHash(formalFiles),
          lastSavedName: meta.lastSavedName,
          createdAt: meta.createdAt,
        });
        return;
      }
      await sessions?.close(id);
      await removeCopyMeta(custom, id);
      await removeCopyDir(custom, id);
      await sessions?.archive(id);
    });
  }
  async function saveCopy(id: string, options?: LaneSaveOptions): Promise<LaneRead> {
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
      const files = laneFiles(header, raw);
      try { validateLaneFiles(name, files); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      const errors = authoringErrors(header);
      const builtinError = await builtinHeaderError(name, header);
      if (builtinError) errors.push(builtinError);
      if (errors.length) throw new LaneError('lane-invalid', errors.join('；'));
      const doc = laneManifest ?? emptyLaneManifest();
      const staleKeys = findEntryKeys(doc, id);
      const oldNames = new Set<string>(staleKeys);
      if (meta.lastSavedName) oldNames.add(meta.lastSavedName);
      const editingBuiltin = meta.kind === 'edit' && !!meta.lastSavedName && isBuiltinName(factory, meta.lastSavedName);
      const formalBuiltin = staleKeys.find(key => isBuiltinName(factory, key) && existsSync(customDir(key)));
      const builtinOwner = formalBuiltin ?? (editingBuiltin ? meta.lastSavedName : undefined);
      if (builtinOwner && name !== builtinOwner) {
        throw new LaneError('lane-name-conflict', `内置工作流 ${builtinOwner} 不能改名`);
      }
      const allowBuiltin = Boolean(builtinOwner && name === builtinOwner);
      await assertCopyNameFree(name, { id, lanes: doc, allowedFormal: oldNames, allowBuiltin });
      const state = await resolveCopyState(id, meta, raw, doc);
      if (options?.overwrite && !state.canOverwrite) {
        throw new LaneError('lane-conflict', '当前不能覆盖，请存成新版本或重新编辑');
      }
      const newHash = contentHash(files);
      await writeContent(custom, files);
      const oldEntry = staleKeys.length ? doc.lanes[staleKeys[0]!] : undefined;
      const updated: LaneManifestEntry = oldEntry
        ? {
          id,
          source: { kind: 'workspace' },
          versions: oldEntry.versions.map(version => ({ ...version })),
          ...(oldEntry.using !== undefined ? { using: oldEntry.using } : {}),
          ...(oldEntry.seen !== undefined ? { seen: oldEntry.seen } : {}),
          ...(oldEntry.trial !== undefined ? { trial: oldEntry.trial } : {}),
        }
        : { id, source: { kind: 'workspace' }, versions: [] };
      for (const key of staleKeys) delete doc.lanes[key];
      if (options?.overwrite) {
        const target = versionByLabel(updated, meta.began)!;
        target.hash = newHash;
        updated.using = target.label;
      } else {
        const current = versionByLabel(updated, updated.using);
        if (!current || current.hash !== newHash) appendVersion(updated, newHash);
      }
      const customized = isBuiltinName(factory, name);
      if (customized && !updated.seen) await recordSeenOfficial(name, updated);
      doc.lanes[name] = updated;
      await writeLaneManifest(custom, doc);
      at('lane.version-appended');
      const trial = raw[LANE_TRIAL_FILE];
      await writeCustomDir(custom, name, withTrial(files, trial));
      if (updated.trial !== undefined) {
        delete updated.trial;
        await writeLaneManifest(custom, doc);
      }
      const renamed = [...oldNames].some(old => old !== name);
      if (renamed) at('lane.rename-published');
      for (const old of oldNames) {
        if (old === name) continue;
        try { laneName(old); } catch { continue; }
        if (doc.lanes[old] && doc.lanes[old]!.id !== id) continue;
        await removeCustomDir(custom, old);
      }
      await writeCopyMeta(custom, id, {
        kind: meta.kind,
        baseHash: contentHash(raw),
        lastSavedName: name,
        ...(updated.using ? { began: updated.using } : {}),
        createdAt: meta.createdAt,
      });
      const news = customized ? await officialNews(name, updated) : false;
      return makeRead(files, { name, source: 'workspace', version: 0 }, undefined, {
        builtin: false,
        customized,
        news,
        versionLabel: updated.using ?? versionLabelForHash(updated, newHash) ?? shortHash(newHash),
        trial,
      });
    });
  }
  async function versions(name: string): Promise<LaneVersionView[]> {
    laneName(name);
    const manifest = await readLaneManifest(custom);
    const entry = manifest?.lanes[name];
    if (!entry) return [];
    let activeLabel: string | undefined;
    if (existsSync(customDir(name))) {
      try {
        const dirHash = contentHash(await loadLane(customDir(name), name, custom));
        const active = resolveUsing(entry, dirHash);
        if (active && active.hash === dirHash) activeLabel = active.label;
      } catch {}
    }
    return entry.versions.map(version => ({
      ...version,
      ...(activeLabel !== undefined && version.label === activeLabel ? { current: true } : {}),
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
    if (key === 'official') {
      if (!isBuiltinName(factory, name)) throw new LaneError('lane-not-found', `lane ${name} has no official version`);
      const official = await readBuiltin(name);
      return { label: 'official', hash: official.hash, savedAt: '', files: official.files, header: official.header };
    }
    const entry = (await readLaneManifest(custom))?.lanes[name];
    if (key === 'seen') {
      if (!entry?.seen) throw new LaneError('lane-not-found', `lane ${name} has no recorded official version`);
      let files = await readContentFiles(custom, entry.seen);
      if (!files && isBuiltinName(factory, name)) {
        const official = await readBuiltin(name).catch(() => undefined);
        if (official?.hash === entry.seen) files = official.files;
      }
      if (!files || typeof files['LANE.md'] !== 'string') {
        throw new LaneError('lane-not-found', `lane ${name} recorded official version content is missing`);
      }
      let header: LaneHeader;
      try { header = parseHeader(files['LANE.md']); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      return { label: 'seen', hash: entry.seen, savedAt: '', files, header };
    }
    if (!entry) throw new LaneError('lane-not-found', `lane ${name} has no such version`);
    const { version, files, header } = await loadVersion(name, entry, key);
    return { ...version, files, header };
  }
  async function startFromVersion(name: string, key: string): Promise<LaneCopyView> {
    laneName(name);
    return withLaneWrite(custom, async () => {
      const laneManifest = await beginWrite();
      const doc = laneManifest ?? emptyLaneManifest();
      const entry = doc.lanes[name];
      if (!entry) throw new LaneError('lane-not-found', `lane ${name} has no such version`);
      assertIdle(entry.id);
      const { files: content, header } = await loadVersion(name, entry, key);
      const hasCustom = existsSync(customDir(name));
      let began: string | undefined;
      let trial: string | undefined;
      if (hasCustom) {
        trial = await loadTrial(customDir(name));
        try {
          const dirHash = contentHash(await loadLane(customDir(name), name, custom));
          began = resolveUsing(entry, dirHash)?.label;
        } catch {}
      } else {
        trial = entry.trial ?? (isBuiltinName(factory, name) ? await loadTrial(join(factory, name)) : undefined);
      }
      const files = withTrial(header.lane === name
        ? { ...content }
        : { ...content, 'LANE.md': formatLane({ ...header, lane: name }, splitLane(content['LANE.md']).body) }, trial);
      try { validateLaneFiles(name, files); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      const existing = await readCopyMeta(custom, entry.id);
      const meta: LaneCopyMeta = {
        kind: 'edit',
        baseHash: contentHash(withTrial(content, trial)),
        lastSavedName: name,
        ...(began ? { began } : {}),
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      };
      await writeCopyTree(custom, entry.id, files, meta);
      return copyView(entry.id, meta, files, doc);
    });
  }
  async function readSwitchableCustom(name: string): Promise<{ files: LaneFiles; trial?: string }> {
    let files: LaneFiles;
    try {
      files = await loadLane(customDir(name), name, custom);
      validateLaneFiles(name, files);
    } catch {
      throw new LaneError('lane-conflict', `工作流 ${name} 读不出来，请先点「编辑」修好再切换`);
    }
    return { files, trial: await loadTrial(customDir(name)) };
  }
  async function useVersion(name: string, key?: string): Promise<LaneRead> {
    laneName(name);
    return withLaneWrite(custom, async () => {
      const laneManifest = await beginWrite();
      const doc = laneManifest ?? emptyLaneManifest();
      let entry = doc.lanes[name];
      if (entry) assertIdle(entry.id);
      const hasCustom = existsSync(customDir(name));
      const isBuiltin = isBuiltinName(factory, name);
      if (key === undefined) {
        if (!isBuiltin) throw new LaneError('lane-not-found', `lane ${name} is not a built-in lane`);
        const official = await readBuiltin(name);
        if (hasCustom) {
          const current = await readSwitchableCustom(name);
          const recorded = await ensureHistoryRecorded(doc, name, current.files);
          entry = recorded.entry;
          if (current.trial !== undefined) entry.trial = current.trial;
          else delete entry.trial;
        }
        await writeContent(custom, official.files);
        if (entry) {
          delete entry.using;
          entry.seen = official.hash;
          await writeLaneManifest(custom, doc);
        }
        await removeCustomDir(custom, name);
        return official;
      }
      if (!entry) throw new LaneError('lane-not-found', `lane ${name} has no such version`);
      const { version: target, files: targetFiles, header: targetHeader } = await loadVersion(name, entry, key);
      if (targetHeader.lane !== name) {
        throw new LaneError('lane-invalid', `版本 ${target.label} 保存时的名称是 ${targetHeader.lane}，请使用「以此版本开始编辑」`);
      }
      try { validateLaneFiles(name, targetFiles); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      let trial: string | undefined;
      if (hasCustom) {
        const current = await readSwitchableCustom(name);
        await ensureHistoryRecorded(doc, name, current.files);
        trial = current.trial;
      } else {
        trial = entry.trial;
      }
      if (isBuiltin && !entry.seen) await recordSeenOfficial(name, entry);
      entry.using = target.label;
      await writeLaneManifest(custom, doc);
      await writeCustomDir(custom, name, withTrial(targetFiles, trial));
      if (entry.trial !== undefined) {
        delete entry.trial;
        await writeLaneManifest(custom, doc);
      }
      const news = isBuiltin ? await officialNews(name, entry) : false;
      return makeRead(targetFiles, { name, source: 'workspace', version: 0 }, undefined, {
        builtin: false,
        customized: isBuiltin,
        news,
        versionLabel: target.label,
        trial,
      });
    });
  }
  async function keepMine(name: string): Promise<void> {
    laneName(name);
    await withLaneWrite(custom, async () => {
      if (!isBuiltinName(factory, name)) throw new LaneError('lane-not-found', `lane ${name} is not a built-in lane`);
      const laneManifest = await beginWrite();
      if (!existsSync(customDir(name))) throw new LaneError('lane-conflict', `工作流 ${name} 当前已在使用官方版本`);
      const doc = laneManifest ?? emptyLaneManifest();
      let entry = doc.lanes[name];
      if (!entry) {
        entry = { id: newCopyId(), source: { kind: 'workspace' }, versions: [] };
        doc.lanes[name] = entry;
      }
      await recordSeenOfficial(name, entry);
      await writeLaneManifest(custom, doc);
    });
  }
  async function reconcile(): Promise<void> {
    await withLaneWrite(custom, () => reconcileLanes(custom, sessions, factory));
  }
  const runHandbook = () => readFile(join(factory, '_butler', 'run.md'), 'utf8');
  const stepHeader = async (name = 'step-header.md') => {
    const [principles, checklist] = await Promise.all(['principles.md', name].map(name =>
      readFile(join(factory, '_shared', name), 'utf8').catch(() => '')));
    return [principles && `## 工作原则\n\n${principles}`, checklist].filter(Boolean).join('\n\n');
  };
  const handbook = {
    read: async (part: ButlerHandbookPart) => {
      const book = handbookFile(part);
      return await readFile(join(existsSync(join(custom, book)) ? custom : factory, book), 'utf8');
    },
  };
  return {
    lanes: {
      list, read, remove, snapshot, frozen, reconcile,
      listCopies, readCopy, writeCopy, openCopy, discardCopy, saveCopy,
      versions, versionContent, startFromVersion, useVersion, keepMine,
    },
    handbook,
    runHandbook,
    stepHeader,
  };
}
export * from './lanes.ts';
