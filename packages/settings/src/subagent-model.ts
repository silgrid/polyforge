import { join } from 'node:path';
import { isCandidateHarness as isHarness, managedPiProvider, object as record, readCandidate, type Catalog, type Harness } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';
import { moveAside, readSmallFile, writeFileAtomic } from './state-file.ts';

type Data = Record<string, unknown>;
const fileName = 'subagent-settings.json';
const readFailure = '无法读取主机的子代理设置。';
const saveFailure = '无法保存主机的子代理设置。';
type Stored = { rows: Partial<Record<Harness, Data>>; damaged: boolean };
export type PiModelChoice = 'parent' | 'default';
export type PiSubagentValues = { enabled: boolean; limit: number; model: PiModelChoice };
type Effective =
  | { kind: 'parent' }
  | { kind: 'chain'; model: string; label: string; thinking?: string }
  | { kind: 'fallback'; reason: string };

export function loadSubagentSettings(state: string): Stored {
  const path = join(state, fileName);
  const file = readSmallFile(path, 64 * 1024);
  if (file.kind === 'missing') return { rows: {}, damaged: false };
  if (file.kind !== 'file' && file.kind !== 'too-large') throw new PfError('HTTP-503', readFailure);
  let data: Data | undefined;
  if (file.kind === 'file') {
    try { data = record(JSON.parse(file.bytes.toString('utf8'))); } catch { /* not JSON */ }
  }
  if (!data) return { rows: {}, damaged: true };
  const rows: Stored['rows'] = {};
  for (const [key, value] of Object.entries(data)) {
    // Every key is kept; a harness key this version knows must hold an object.
    if (isHarness(key)) {
      const row = record(value);
      if (row) rows[key] = row;
    } else (rows as Record<string, Data>)[key] = value as Data;
  }
  return { rows, damaged: false };
}

export function saveSubagentSettings(state: string, rows: Stored['rows'], damaged: boolean) {
  const path = join(state, fileName);
  try {
    if (damaged) moveAside(path);
    writeFileAtomic(path, `${JSON.stringify(rows, null, 2)}\n`);
  } catch { throw new PfError('HTTP-503', saveFailure); }
}

/** `pi:<provider>/<model>[:<effort>]` as pf splits it, a model Pi takes as one argument; undefined for another harness. */
export function piCandidate(candidate: string): { model: string; thinking?: string } | undefined {
  const read = readCandidate(candidate, { strict: false });
  if (!read.ok || read.harness !== 'pi' || /\s/.test(read.model) || read.model.startsWith('-')) return;
  return { model: read.model, ...(read.effort ? { thinking: read.effort } : {}) };
}

/** How a model reads in the page: its name and its connection, never a managed connection's internal key. */
function modelLabel(model: string, catalog: Catalog | null): { found: boolean; label: string } {
  const slash = model.indexOf('/');
  const provider = slash > 0 ? model.slice(0, slash) : undefined;
  const id = slash > 0 ? model.slice(slash + 1) : model;
  const row = catalog?.models.find(entry => entry.id === id && (provider === undefined || entry.provider === provider));
  if (!row) return { found: false, label: provider && managedPiProvider.test(provider) ? `${id} · 第三方网关` : model };
  const connection = row.providerName ?? (row.provider && !managedPiProvider.test(row.provider) ? row.provider : row.provider ? '第三方网关' : undefined);
  return { found: true, label: `${row.name || row.id}${connection ? ` · ${connection}` : ''}` };
}

/**
 * What `choice` means now: the parent's model, the host default chain's first usable Pi model (`chain`: that row's
 * candidates, undefined when pf cannot be read), or the fallback with why.
 */
export function resolvePiModel(choice: PiModelChoice, chain: readonly string[] | undefined, catalog: Catalog | null): Effective {
  if (choice === 'parent') return { kind: 'parent' };
  if (!chain) return { kind: 'fallback', reason: '无法读取主机默认回退链，子代理沿用父会话的模型。' };
  if (!chain.length) return { kind: 'fallback', reason: '主机默认回退链未配置，子代理沿用父会话的模型。' };
  const pi = chain.map(piCandidate).filter(candidate => candidate !== undefined);
  if (!pi.length) return { kind: 'fallback', reason: '主机默认回退链里没有 Pi 模型，子代理沿用父会话的模型。' };
  for (const candidate of pi) {
    const { found, label } = modelLabel(candidate.model, catalog);
    // Without a catalog nothing can be checked: the first Pi candidate goes, as pf's own chain would try it first.
    if (found || !catalog) return { kind: 'chain', model: candidate.model, label, ...(candidate.thinking ? { thinking: candidate.thinking } : {}) };
  }
  return { kind: 'fallback', reason: '主机默认回退链里的 Pi 模型都不在 Pi 的模型目录里，子代理沿用父会话的模型。' };
}

export function publishedModel(effective: Effective) {
  return effective.kind === 'chain' ? { model: effective.model, ...(effective.thinking ? { thinking: effective.thinking } : {}) } : null;
}
