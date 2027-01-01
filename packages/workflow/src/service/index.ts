import { existsSync } from 'node:fs';
import { readFile, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type {
  LaneCopySummary, LaneCopyView, LaneEntry, LaneFields, LaneFiles, LaneHeader, LaneOpenCopyInput, LanePin, LaneRead,
  LaneSaveOptions, LaneVersionContentView, LaneVersionRecord, LaneVersionView, SharedWorkflowContent,
  ShareMark, ShareOrigin,
} from '@polyforge/contract';
import { LANE_TRIAL_FILE, workedBySession } from '@polyforge/contract';
import { at, errorText, failure, writeAsync } from '@polyforge/kernel';
import { authoringErrors, formatLane, laneName, parseHeader, relativeFile, splitLane } from '../model/header.ts';
import {
  assertCopyHash, checkCopyId, copyDir, copyMetaExists, draftsRoot, isCopyId, listCopyMetas, newCopyId, parseCopyFiles,
  readCopyFilesRaw, readCopyMeta, removeCopyDir, removeCopyMeta, requireCopyMeta, writeCopyMeta, writeCopyTree, type LaneCopyMeta,
} from './copies.ts';
import { LaneError } from './errors.ts';
import {
  builtinNames, contentHash, customDirNames, emptyLaneManifest, isBuiltinName, isRecord, laneFiles, latestVersion, loadLane, loadTrial,
  nextVersionLabel, readContent, readContentFiles, readLaneManifest, readTreeFiles, recoverCustomDirs, removeCustomDir, resolveUsing, shortHash,
  validateLaneFiles, versionByLabel, versionLabelForHash, withTrial, writeContent, writeCustomDir, writeLaneManifest,
  type LaneManifest, type LaneManifestEntry, type LaneShareOrigin,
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

export type LaneRoots = { factory: string; custom: string };
export type WorkflowOptions = LaneRoots & {
  registry?: LaneRegistry; sessions?: LaneSessionPort; fields?: LaneFields; handbookParts?: readonly string[];
};
export type WorkflowSharePayload = {
  item: string;
  name: string;
  note: string;
  version: string;
  content: SharedWorkflowContent;
};
export type WorkflowShareInstall = {
  content: unknown;
  origin: ShareOrigin;
};

const originLabel = (origin: Pick<ShareOrigin, 'version'>) => `AIHub ${origin.version}`;

function publicOrigin(origin: LaneShareOrigin | undefined): ShareOrigin | undefined {
  if (!origin) return undefined;
  const { content: _, ...rest } = origin;
  return rest;
}

function shareMeta(entry: LaneManifestEntry | undefined): Pick<LaneEntry, 'origin' | 'shared'> {
  const origin = publicOrigin(entry?.origin);
  const shared = entry?.versions.flatMap(version => version.shared ?? []) ?? [];
  return {
    ...(origin ? { origin } : {}),
    ...(shared.length ? { shared } : {}),
  };
}

function prepareSharedFiles(targetName: string, content: unknown, fields?: LaneFields): { files: LaneFiles; header: LaneHeader } {
  if (!isRecord(content) || !isRecord(content.files) || typeof content.files['LANE.md'] !== 'string') {
    throw new LaneError('lane-invalid', 'shared workflow files are missing');
  }
  const raw = content.files as LaneFiles;
  try {
    const parsed = parseHeader(raw['LANE.md'], undefined, fields);
    const errors = authoringErrors(parsed, fields, raw['LANE.md']);
    if (errors.length) throw new Error(errors.join('；'));
    const nextHeader: LaneHeader = { ...parsed, lane: targetName };
    const renamed = parsed.lane === targetName
      ? raw
      : { ...raw, 'LANE.md': formatLane(nextHeader, splitLane(raw['LANE.md']).body) };
    const header = validateLaneFiles(targetName, renamed, parseHeader, fields);
    return { files: laneFiles(header, renamed), header };
  } catch (err) {
    throw new LaneError('lane-invalid', errorText(err), { cause: err });
  }
}

export interface LaneRegistry {
  archive(name: string, version: number): Promise<LaneFiles>;
}

export async function readLaneDirectory(path: string, fields?: LaneFields): Promise<LaneRead> {
  const dir = resolve(path), parent = dirname(dir);
  const draft = basename(parent) === '_drafts' && isCopyId(basename(dir));
  const name = draft ? parseHeader(await readFile(join(dir, 'LANE.md'), 'utf8'), undefined, fields).lane : laneName(basename(dir));
  const files = await loadLane(dir, name, draft ? dirname(parent) : parent, fields);
  const header = validateLaneFiles(name, files, parseHeader, fields);
  const hash = contentHash(files), trial = await loadTrial(dir);
  return {
    files, header, pin: draft ? { name, source: 'workspace', version: 0, hash } : { name, source: 'factory', version: 1, hash },
    hash, builtin: false, versionLabel: shortHash(hash), ...(trial !== undefined ? { trial } : {}),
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
  factory: string,
  custom: string,
  manifest: LaneManifest | null,
  sessions?: LaneSessionPort,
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
    if (hasDir || hasCopy || (isBuiltinName(factory, name) && entry.versions.length > 0)) continue;
    delete doc.lanes[name];
    changed = true;
    deletedIds.push(entry.id);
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

async function reconcileLocked(
  factory: string, custom: string, sessions?: LaneSessionPort, fields?: LaneFields,
): Promise<LaneManifest | null> {
  await recoverCustomDirs(custom, fields);
  return reconcileManifestLocked(factory, custom, await readLaneManifest(custom), sessions);
}

export function workflow({ factory, custom, registry, sessions, fields, handbookParts = ['common'] }: WorkflowOptions) {
  const readHeader = (md: string, name?: string) => parseHeader(md, name, fields);
  const readLane = (dir: string, name: string, shared?: string) => loadLane(dir, name, shared, fields);
  const checkFiles = (name: string, files: LaneFiles) => validateLaneFiles(name, files, parseHeader, fields);
  const copyParsed = (files: LaneFiles) => parseCopyFiles(files, fields);
  const checkErrors = (header: LaneHeader, md?: string) => authoringErrors(header, fields, md);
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
    const header = checkFiles(meta.name, files);
    const hash = contentHash(files);
    if (pin && pin.hash !== hash) throw new LaneError('lane-invalid', `lane_pin hash 不匹配：${meta.name}`);
    return {
      files, header, pin: pin ?? { ...meta, hash }, hash,
      builtin: extra.builtin,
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
    try {
      const files = await readLane(customDir(name), name, custom);
      return withTrial(files, await loadTrial(customDir(name)));
    } catch {
      return readTreeFiles(customDir(name));
    }
  }
  async function readManifestQuiet(): Promise<LaneManifest | null> {
    try { return await readLaneManifest(custom); } catch { return null; }
  }
  async function versionLabelFor(name: string, hash: string, manifest?: LaneManifest | null): Promise<string> {
    const doc = manifest !== undefined ? manifest : await readManifestQuiet();
    const entry = doc?.lanes[name];
    const active = resolveUsing(entry, hash);
    if (active && active.hash === hash) return active.label;
    if (entry?.origin && entry.using === undefined && entry.origin.content === hash) {
      return originLabel(entry.origin);
    }
    return versionLabelForHash(entry, hash) ?? shortHash(hash);
  }
  async function readStoredFiles(name: string, hash: string, label: string): Promise<{ files: LaneFiles; header: LaneHeader }> {
    const files = await readContentFiles(custom, hash);
    if (!files || typeof files['LANE.md'] !== 'string') {
      throw new LaneError('lane-not-found', `lane ${name} ${label} content is missing`);
    }
    let header: LaneHeader;
    try { header = readHeader(files['LANE.md']); }
    catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
    return { files, header };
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
    if (!fields?.builtinError || !isBuiltinName(factory, name)) return undefined;
    const official = await readBuiltin(name).catch(() => undefined);
    return official ? fields.builtinError(name, header, official.header) : undefined;
  }
  function createEntry(id = newCopyId()): LaneManifestEntry {
    return { id, source: { kind: 'workspace' }, versions: [] };
  }
  function assertIdle(id: string) {
    if (sessions?.busy(id)) throw new LaneError('lane-conflict', `lane ${id} has a running session; stop it before writing`);
  }
  function beginWrite(): Promise<LaneManifest | null> { return reconcileLocked(factory, custom, sessions, fields); }
  function findEntryKeys(manifest: LaneManifest, id: string) {
    return Object.keys(manifest.lanes).filter(name => manifest.lanes[name]!.id === id);
  }
  async function copyName(id: string): Promise<string | undefined> {
    const files = await readCopyFilesRaw(custom, id);
    return copyParsed(files).name;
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
      const header = readHeader(md);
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
      try { dirHash = contentHash(await readLane(customDir(formalName), formalName, custom)); } catch {}
    }
    const active = hasCustom ? resolveUsing(entry, dirHash) : undefined;
    const beganVersion = meta.began ? versionByLabel(entry, meta.began) : undefined;
    const canOverwrite = Boolean(
      meta.began && hasCustom && active?.label === meta.began && beganVersion && !beganVersion.shared?.length,
    );
    const rawHash = copyContentHash(raw);
    const pendingSame = Boolean(entry?.using && rawHash && versionByLabel(entry, entry.using)?.hash === rawHash);
    let moved = false;
    if (meta.kind === 'edit' && formalName && !pendingSame) {
      if (meta.began) moved = !hasCustom || active?.label !== meta.began;
      else if (builtin && hasCustom) moved = true;
      else if (entry?.origin && active) moved = true;
    }
    const nextVersion = nextVersionLabel(entry?.versions ?? []);
    return { formalName, entry, builtin, hasCustom, active, canOverwrite, moved, nextVersion };
  }
  async function copyView(id: string, meta?: LaneCopyMeta, files?: LaneFiles, manifest?: LaneManifest | null): Promise<LaneCopyView> {
    const info = meta ?? await requireCopyMeta(custom, id);
    const all = files ?? await readCopyFilesRaw(custom, id);
    const parsed = copyParsed(all);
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
      entry = createEntry();
      doc.lanes[name] = entry;
      changed = true;
    }
    const hash = contentHash(files);
    if (entry.origin && entry.using === undefined && entry.origin.content === hash) {
      return { entry, changed };
    }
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
    try { files = await readLane(join(factory, name), name, factory); }
    catch (err) { throw new LaneError('lane-invalid', `built-in lane ${name}: ${errorText(err)}`, { cause: err }); }
    return makeRead(files, { name, source: 'factory', version: 1 }, undefined, {
      builtin: true, versionLabel: shortHash(contentHash(files)), trial: await loadTrial(join(factory, name)),
    });
  }
  async function readUnpinned(name: string): Promise<LaneRead> {
    if (existsSync(customDir(name))) {
      let files: LaneFiles;
      try { files = await readLane(customDir(name), name, custom); }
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
      try { files = await readContent(custom, pin.hash, name, fields); } catch {}
      if (files) {
        return makeRead(files, { name, source: 'workspace', version: 0 }, pin, {
          builtin: false, versionLabel: label,
        });
      }
      if (existsSync(customDir(name))) {
        let current: LaneFiles;
        try { current = await readLane(customDir(name), name, custom); }
        catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
        return makeRead(current, { name, source: 'workspace', version: 0 }, pin, {
          builtin: false, versionLabel: label,
        });
      }
      throw new LaneError('lane-not-found', `lane_pin workspace 内容缺失：${name} ${pin.hash}`);
    }
    if (pin.source === 'factory') {
      if (!Number.isSafeInteger(pin.version) || pin.version < 1) throw new Error('lane_pin version 不匹配');
      let files = await readContent(custom, pin.hash, name, fields).catch(() => null);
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
    const files = await readLane(dir, pin.name);
    const row = makeRead(files, { name: pin.name, source: pin.source, version: pin.version }, pin, {
      builtin: pin.source === 'factory', versionLabel: shortHash(pin.hash),
    });
    return { header: row.header, pin: row.pin, versionLabel: row.versionLabel };
  }
  async function snapshot(name: string, destination: string, pinned?: LanePin) {
    const { files, header, pin, versionLabel } = await read(name, pinned);
    // A later run pinned to this version must read the same content, whatever the host package is by then.
    if (pin.source !== 'registry') await writeContent(custom, files);
    await saveSnapshot(destination, files);
    return { header, pin, versionLabel };
  }
  async function listWithText(): Promise<{ entry: LaneEntry; md?: string }[]> {
    const laneManifest = await readLaneManifest(custom);
    const entries = new Map<string, { entry: LaneEntry; md?: string }>();
    for (const name of await customDirNames(custom)) {
      const laneEntry = laneManifest?.lanes[name];
      const customized = isBuiltinName(factory, name);
      const news = customized ? await officialNews(name, laneEntry) : false;
      const base = {
        source: 'workspace', version: 0, builtin: false,
        ...(customized ? { customized: true } : {}),
        ...(news ? { news: true } : {}),
        ...(laneEntry ? { id: laneEntry.id } : {}),
        ...shareMeta(laneEntry),
      } as const;
      try {
        const files = await readLane(customDir(name), name, custom);
        const header = checkFiles(name, files);
        const hash = contentHash(files);
        const active = resolveUsing(laneEntry, hash);
        const pending = Boolean(laneEntry?.using && active && active.hash !== hash);
        const officialLabel = laneEntry?.origin && laneEntry.using === undefined
          ? (laneEntry.origin.content === hash ? originLabel(laneEntry.origin) : shortHash(hash))
          : undefined;
        const versionLabel = pending
          ? '待完成保存'
          : (active?.label ?? officialLabel ?? versionLabelForHash(laneEntry, hash) ?? shortHash(hash));
        const entry = entryFor(name, { ...base, hash, versionLabel, header, ...(pending ? { pending: true } : {}) });
        entries.set(name, { entry, md: files['LANE.md'] });
      } catch (err) {
        entries.set(name, { entry: entryFor(name, { ...base, error: errorText(err) }) });
      }
    }
    if (laneManifest) {
      for (const [name, entry] of Object.entries(laneManifest.lanes)) {
        if (entries.has(name) || isBuiltinName(factory, name) || !copyMetaExists(custom, entry.id)) continue;
        const files = await readCopyFilesRaw(custom, entry.id).catch(() => ({} as LaneFiles));
        const hash = files['LANE.md'] !== undefined ? contentHash(files) : latestVersion(entry)?.hash;
        const md = files['LANE.md'];
        let header: LaneHeader | undefined;
        try {
          header = copyParsed(files).header ?? undefined;
        } catch {}
        entries.set(name, {
          md,
          entry: entryFor(name, {
            source: 'workspace', version: 0, builtin: false, versionLabel: '待完成保存', pending: true,
            id: entry.id, ...shareMeta(entry), ...(hash ? { hash } : {}), ...(header ? { header } : {}),
          }),
        });
      }
    }
    for (const name of await builtinNames(factory)) {
      if (entries.has(name)) continue;
      const laneEntry = laneManifest?.lanes[name];
      const facts = {
        source: 'factory', version: 1, builtin: true,
        ...(laneEntry ? { id: laneEntry.id } : {}),
        ...shareMeta(laneEntry),
      } as const;
      try {
        const { files, hash, versionLabel, header } = await readBuiltin(name);
        entries.set(name, { entry: entryFor(name, { ...facts, hash, versionLabel, header }), md: files['LANE.md'] });
      } catch (err) { entries.set(name, { entry: entryFor(name, { ...facts, error: errorText(err) }) }); }
    }
    return [...entries.values()].sort((a, b) => a.entry.name.localeCompare(b.entry.name));
  }
  const list = async (): Promise<LaneEntry[]> => (await listWithText()).map(item => item.entry);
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
        try { oldFiles = await readLane(target, name, custom); }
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
        await writeContent(custom, await readLane(customDir(oldName), oldName, custom));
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
      assertCopyHash(id, files, input.ifHash);
      files[input.path] = input.content;
      await writeAsync(join(copyDir(custom, id), input.path), Buffer.from(input.content), 0o644);
      return copyView(id, meta, files);
    });
  }
  async function prepareEditLive(doc: LaneManifest, sourceName: string, hasCustom: boolean, isBuiltin: boolean) {
    let entry = doc.lanes[sourceName];
    let liveFiles: LaneFiles;
    let liveUsing: string | undefined;
    let pending = false;
    let manifestDirty = false;
    if (hasCustom) {
      liveFiles = await editableFiles(sourceName);
      let cleanFiles: LaneFiles | undefined;
      try {
        cleanFiles = await readLane(customDir(sourceName), sourceName, custom);
        checkFiles(sourceName, cleanFiles);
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
      }
    } else {
      const official = await readBuiltin(sourceName);
      liveFiles = withTrial(official.files, entry?.trial ?? official.trial);
    }
    if (!entry) {
      entry = createEntry();
      doc.lanes[sourceName] = entry;
      manifestDirty = true;
    }
    if (hasCustom && isBuiltin && !entry.seen) {
      await recordSeenOfficial(sourceName, entry);
      manifestDirty = true;
    }
    if (manifestDirty) await writeLaneManifest(custom, doc);
    return { entry, liveFiles, liveUsing, pending };
  }
  async function openEditCopy(doc: LaneManifest, sourceName: string, createdAt: string): Promise<LaneCopyView> {
    const hasCustom = existsSync(customDir(sourceName));
    const isBuiltin = isBuiltinName(factory, sourceName);
    const existingEntry = doc.lanes[sourceName];
    if (!hasCustom && !isBuiltin) {
      if (existingEntry && copyMetaExists(custom, existingEntry.id)) return copyView(existingEntry.id, undefined, undefined, doc);
      throw new LaneError('lane-not-found', `lane ${sourceName} is not on this host`);
    }
    const { entry, liveFiles, liveUsing, pending } = await prepareEditLive(doc, sourceName, hasCustom, isBuiltin);
    const liveHash = contentHash(liveFiles);
    const writeEditCopy = async (created: string) => {
      const meta: LaneCopyMeta = {
        kind: 'edit', baseHash: liveHash, lastSavedName: sourceName,
        ...(liveUsing ? { began: liveUsing } : {}), createdAt: created,
      };
      await writeCopyTree(custom, entry.id, liveFiles, meta);
      return copyView(entry.id, meta, liveFiles, doc);
    };
    const syncOfficialSeen = async () => {
      if (hasCustom) return;
      await recordSeenOfficial(sourceName, entry);
      await writeLaneManifest(custom, doc);
    };
    if (copyMetaExists(custom, entry.id)) {
      const existingMeta = await requireCopyMeta(custom, entry.id);
      const existingFiles = await readCopyFilesRaw(custom, entry.id);
      const untouched = contentHash(existingFiles) === existingMeta.baseHash;
      if (!pending && untouched) {
        await syncOfficialSeen();
        if (liveHash !== existingMeta.baseHash || existingMeta.began !== liveUsing) {
          assertIdle(entry.id);
          return writeEditCopy(existingMeta.createdAt);
        }
      }
      return copyView(entry.id, existingMeta, existingFiles, doc);
    }
    await syncOfficialSeen();
    return writeEditCopy(createdAt);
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
  async function dropCopy(id: string) {
    await sessions?.close(id);
    await removeCopyMeta(custom, id);
    await removeCopyDir(custom, id);
    await sessions?.archive(id);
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
      let resetName: string | undefined;
      let resetEntry: LaneManifestEntry | undefined;
      if (entryKeys.length) {
        const entry = formalName ? doc.lanes[formalName] : undefined;
        const hasCustom = !!formalName && existsSync(customDir(formalName));
        if (formalName && isBuiltinName(factory, formalName) && !hasCustom && !entry?.using) {
          if (entry && entry.versions.length === 0) {
            delete doc.lanes[formalName];
            await writeLaneManifest(custom, doc);
          }
          await dropCopy(id);
          return;
        }
        if (formalName !== meta.lastSavedName || !formalName || !hasCustom) {
          throw new LaneError('lane-conflict', `工作流副本 ${id} 待完成保存，请先重跑保存或删除`);
        }
        resetName = formalName;
        resetEntry = entry;
      } else if (meta.lastSavedName && existsSync(customDir(meta.lastSavedName))) {
        resetName = meta.lastSavedName;
      }
      if (!resetName) {
        await dropCopy(id);
        return;
      }
      const formalFiles = await editableFiles(resetName);
      const { [LANE_TRIAL_FILE]: _trial, ...content } = formalFiles;
      const dirHash = contentHash(content);
      const used = resetEntry?.using ? versionByLabel(resetEntry, resetEntry.using) : undefined;
      if (used && used.hash !== dirHash) {
        throw new LaneError('lane-conflict', `工作流副本 ${id} 待完成保存，请先重跑保存或删除`);
      }
      const began = resolveUsing(resetEntry, dirHash)?.label;
      await writeCopyTree(custom, id, formalFiles, {
        kind: meta.kind,
        baseHash: contentHash(formalFiles),
        lastSavedName: resetName,
        ...(began ? { began } : {}),
        createdAt: meta.createdAt,
      });
    });
  }
  async function nextManifestEntry(input: {
    doc: LaneManifest; id: string; name: string; staleKeys: string[];
    newHash: string; meta: LaneCopyMeta; active?: LaneVersionRecord; overwrite?: boolean;
  }): Promise<{ updated: LaneManifestEntry; customized: boolean }> {
    const { doc, id, name, staleKeys, newHash, meta, active, overwrite } = input;
    const oldEntry = staleKeys.length ? doc.lanes[staleKeys[0]!] : undefined;
    const updated: LaneManifestEntry = oldEntry
      ? {
        id,
        source: { kind: 'workspace' },
        versions: oldEntry.versions.map(version => ({ ...version })),
        ...(oldEntry.using !== undefined ? { using: oldEntry.using } : {}),
        ...(oldEntry.seen !== undefined ? { seen: oldEntry.seen } : {}),
        ...(oldEntry.origin ? { origin: oldEntry.origin } : {}),
      }
      : createEntry(id);
    for (const key of staleKeys) delete doc.lanes[key];
    if (overwrite) {
      const target = versionByLabel(updated, meta.began)!;
      target.hash = newHash;
      updated.using = target.label;
    } else {
      const current = versionByLabel(updated, updated.using) ?? active;
      if (!current || current.hash !== newHash) appendVersion(updated, newHash);
      else updated.using = current.label;
    }
    const customized = isBuiltinName(factory, name);
    if (customized && !updated.seen) await recordSeenOfficial(name, updated);
    doc.lanes[name] = updated;
    return { updated, customized };
  }
  async function saveCopy(id: string, options?: LaneSaveOptions): Promise<LaneRead> {
    checkCopyId(id);
    return withLaneWrite(custom, async () => {
      const laneManifest = await beginWrite();
      assertIdle(id);
      const meta = await requireCopyMeta(custom, id);
      const raw = await readCopyFilesRaw(custom, id), md = raw['LANE.md'];
      assertCopyHash(id, raw, options?.ifHash);
      if (typeof md !== 'string') throw new LaneError('lane-invalid', 'LANE.md is missing');
      let header: LaneHeader;
      try { header = readHeader(md); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      const name = header.lane;
      const files = laneFiles(header, raw);
      try { checkFiles(name, files); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      const errors = checkErrors(header, md);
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
      const formalOrigin = staleKeys.find(key => Boolean(doc.lanes[key]?.origin));
      const fixedOwner = builtinOwner ?? formalOrigin;
      if (fixedOwner && name !== fixedOwner) {
        const label = builtinOwner ? '内置工作流' : '来自 AIHub 的工作流';
        throw new LaneError('lane-name-conflict', `${label} ${fixedOwner} 不能改名`);
      }
      await assertCopyNameFree(name, { id, lanes: doc, allowedFormal: oldNames, allowBuiltin: Boolean(builtinOwner && name === builtinOwner) });
      const state = await resolveCopyState(id, meta, raw, doc);
      if (options?.overwrite && !state.canOverwrite) {
        throw new LaneError('lane-conflict', '当前不能覆盖，请存成新版本或重新编辑');
      }
      const newHash = contentHash(files);
      await writeContent(custom, files);
      const { updated, customized } = await nextManifestEntry({
        doc, id, name, staleKeys, newHash, meta, active: state.active, overwrite: options?.overwrite,
      });
      await writeLaneManifest(custom, doc);
      at('lane.version-appended');
      const trial = raw[LANE_TRIAL_FILE];
      await writeCustomDir(custom, name, withTrial(files, trial));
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
        const dirHash = contentHash(await readLane(customDir(name), name, custom));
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
    try { header = readHeader(files['LANE.md']); }
    catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
    return { version, files, header };
  }
  async function versionContent(name: string, key: string): Promise<LaneVersionContentView> {
    laneName(name);
    const entry = (await readLaneManifest(custom))?.lanes[name];
    if (key === 'official') {
      if (entry?.origin) {
        const { files, header } = await readStoredFiles(name, entry.origin.content, 'official');
        return { label: 'official', hash: entry.origin.content, savedAt: entry.origin.at, files, header };
      }
      if (!isBuiltinName(factory, name)) throw new LaneError('lane-not-found', `lane ${name} has no official version`);
      const official = await readBuiltin(name);
      return { label: 'official', hash: official.hash, savedAt: '', files: official.files, header: official.header };
    }
    if (key === 'seen') {
      if (!entry?.seen) throw new LaneError('lane-not-found', `lane ${name} has no recorded official version`);
      const { files, header } = await readStoredFiles(name, entry.seen, 'recorded official version');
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
          const dirHash = contentHash(await readLane(customDir(name), name, custom));
          began = resolveUsing(entry, dirHash)?.label;
        } catch {}
      } else {
        trial = entry.trial ?? (isBuiltinName(factory, name) ? await loadTrial(join(factory, name)) : undefined);
      }
      const files = withTrial(header.lane === name
        ? { ...content }
        : { ...content, 'LANE.md': formatLane({ ...header, lane: name }, splitLane(content['LANE.md']).body) }, trial);
      try { checkFiles(name, files); }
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
      files = await readLane(customDir(name), name, custom);
      checkFiles(name, files);
    } catch {
      throw new LaneError('lane-conflict', `工作流 ${name} 读不出来，请先点「编辑」修好再切换`);
    }
    return { files, trial: await loadTrial(customDir(name)) };
  }
  async function useOfficialVersion(doc: LaneManifest, name: string, entry: LaneManifestEntry | undefined): Promise<LaneRead> {
    if (entry?.origin) {
      const { files: officialFiles } = await readStoredFiles(name, entry.origin.content, 'official');
      let trial = entry.trial;
      if (existsSync(customDir(name))) {
        const current = await readSwitchableCustom(name);
        await ensureHistoryRecorded(doc, name, current.files);
        trial = current.trial;
      }
      delete entry.using;
      delete entry.trial;
      await writeLaneManifest(custom, doc);
      await writeCustomDir(custom, name, withTrial(officialFiles, trial));
      return makeRead(officialFiles, { name, source: 'workspace', version: 0 }, undefined, {
        builtin: false,
        versionLabel: originLabel(entry.origin),
        trial,
      });
    }
    if (!isBuiltinName(factory, name)) throw new LaneError('lane-not-found', `lane ${name} is not a built-in lane`);
    const official = await readBuiltin(name);
    if (existsSync(customDir(name))) {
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
  async function useVersion(name: string, key?: string): Promise<LaneRead> {
    laneName(name);
    return withLaneWrite(custom, async () => {
      const laneManifest = await beginWrite();
      const doc = laneManifest ?? emptyLaneManifest();
      const entry = doc.lanes[name];
      if (entry) assertIdle(entry.id);
      if (key === undefined) return useOfficialVersion(doc, name, entry);
      if (!entry) throw new LaneError('lane-not-found', `lane ${name} has no such version`);
      const { version: target, files: targetFiles, header: targetHeader } = await loadVersion(name, entry, key);
      if (targetHeader.lane !== name) {
        throw new LaneError('lane-invalid', `版本 ${target.label} 保存时的名称是 ${targetHeader.lane}，请使用「以此版本开始编辑」`);
      }
      try { checkFiles(name, targetFiles); }
      catch (err) { throw new LaneError('lane-invalid', errorText(err), { cause: err }); }
      const hasCustom = existsSync(customDir(name));
      const isBuiltin = isBuiltinName(factory, name);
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
      const entry = doc.lanes[name] ?? (doc.lanes[name] = createEntry());
      await recordSeenOfficial(name, entry);
      await writeLaneManifest(custom, doc);
    });
  }
  async function takeShare(name: string, version: string): Promise<WorkflowSharePayload> {
    laneName(name);
    const entry = (await readLaneManifest(custom))?.lanes[name];
    if (!entry) throw new LaneError('lane-not-found', `lane ${name} has no such version`);
    const { version: record, files: stored } = await loadVersion(name, entry, version);
    const { files, header } = prepareSharedFiles(name, { files: stored }, fields);
    return { item: name, name: header.lane, note: header.summary, version: record.label, content: { files } };
  }
  async function markShare(name: string, version: string, mark: ShareMark): Promise<void> {
    laneName(name);
    await withLaneWrite(custom, async () => {
      const doc = await beginWrite();
      const entry = doc?.lanes[name];
      const record = entry ? await findVersion(entry, version) : undefined;
      if (!doc || !entry || !record) throw new LaneError('lane-not-found', `lane ${name} has no such version`);
      const marks = record.shared ?? [];
      if (marks.some(item => item.hub === mark.hub && item.hash === mark.hash)) return;
      record.shared = [...marks, { hub: mark.hub, hash: mark.hash }];
      await writeLaneManifest(custom, doc);
    });
  }
  async function installShare(input: WorkflowShareInstall, as?: string): Promise<{ id: string }> {
    const targetName = checkedLaneName(as ?? input.origin.item);
    const { files } = prepareSharedFiles(targetName, input.content, fields);
    return withLaneWrite(custom, async () => {
      const doc = (await beginWrite()) ?? emptyLaneManifest();
      try {
        await assertCopyNameFree(targetName, { lanes: doc });
      } catch (err) {
        if (err instanceof LaneError && err.code === 'lane-name-conflict') {
          throw failure(409, err.message, { reason: 'taken' });
        }
        throw err;
      }
      const localHash = await writeContent(custom, files);
      doc.lanes[targetName] = { ...createEntry(), origin: { ...input.origin, content: localHash } };
      await writeLaneManifest(custom, doc);
      await writeCustomDir(custom, targetName, files);
      return { id: targetName };
    });
  }
  async function compareShare(name: string, content: unknown): Promise<SharedWorkflowContent> {
    laneName(name);
    const entry = (await readLaneManifest(custom))?.lanes[name];
    if (!entry?.origin) throw new LaneError('lane-not-found', `lane ${name} is not installed from AIHub`);
    const { files } = prepareSharedFiles(name, content, fields);
    return { files };
  }
  async function adoptShare(name: string, content: unknown, origin: ShareOrigin): Promise<void> {
    laneName(name);
    const { files } = prepareSharedFiles(name, content, fields);
    await withLaneWrite(custom, async () => {
      const doc = await beginWrite();
      const entry = doc?.lanes[name];
      if (!doc || !entry?.origin) throw new LaneError('lane-not-found', `lane ${name} is not installed from AIHub`);
      assertIdle(entry.id);
      const trial = existsSync(customDir(name)) ? await loadTrial(customDir(name)) : entry.trial;
      const localHash = await writeContent(custom, files);
      entry.origin = { ...origin, content: localHash };
      delete entry.using;
      delete entry.trial;
      await writeLaneManifest(custom, doc);
      await writeCustomDir(custom, name, withTrial(files, trial));
    });
  }
  async function keepShare(name: string, hash: string): Promise<void> {
    laneName(name);
    await withLaneWrite(custom, async () => {
      const doc = await beginWrite();
      const entry = doc?.lanes[name];
      if (!doc || !entry?.origin) throw new LaneError('lane-not-found', `lane ${name} is not installed from AIHub`);
      entry.origin.seen = hash;
      await writeLaneManifest(custom, doc);
    });
  }
  async function shareOrigin(name: string): Promise<ShareOrigin | undefined> {
    laneName(name);
    const entry = (await readLaneManifest(custom))?.lanes[name];
    return publicOrigin(entry?.origin);
  }
  async function reconcile(): Promise<void> {
    await withLaneWrite(custom, () => reconcileLocked(factory, custom, sessions, fields));
  }
  const runHandbook = () => readFile(join(factory, '_butler', 'run.md'), 'utf8');
  const stepHeader = async (name = 'step-header.md', lead?: string) => {
    const [principles, checklist] = await Promise.all(['principles.md', name].map(file =>
      readFile(join(factory, '_shared', file), 'utf8').catch(() => '')));
    const body = [lead, principles].filter(Boolean).join('\n\n');
    return [body && `## 工作原则\n\n${body}`, checklist].filter(Boolean).join('\n\n');
  };
  const handbook = {
    read: async (part: string) => {
      if (!handbookParts.includes(part)) throw new Error(`未知的启动智能体手册部分：${part}`);
      const book = `_butler/${part}.md`;
      return await readFile(join(existsSync(join(custom, book)) ? custom : factory, book), 'utf8');
    },
  };
  return {
    lanes: {
      list, inspect: listWithText, read, remove, snapshot, frozen, reconcile,
      listCopies, readCopy, writeCopy, openCopy, discardCopy, saveCopy,
      versions, versionContent, startFromVersion, useVersion, keepMine,
    },
    shares: {
      take: takeShare,
      mark: markShare,
      install: installShare,
      compare: compareShare,
      adopt: adoptShare,
      keep: keepShare,
      origin: shareOrigin,
    },
    handbook,
    runHandbook,
    stepHeader,
  };
}
export * from './lanes.ts';
export * from './dashboard.ts';
