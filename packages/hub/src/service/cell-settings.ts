// cell-settings.ts — the Cell lifecycle the settings page drives (placement P7, from the station's settings
// service): add, rotate-key, set-server and remove, each a locked config write followed by the engine's own
// confirmation — the registry's readback, a verified key, a drained switch or a removed record. The station injects
// its in-process pf calls (`post`, `reload`, `registry`, `engineDown`, `retry`); refusals are PfError (`HTTP-<status>`),
// the station's route maps them by code.

import { constants } from 'node:fs';
import { access, realpath } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hubNamePattern, type HubState } from '@polyforge/contract';
import { conflict, invalid, normalizeServer, save, text, valueOrUndefined } from '@polyforge/settings';
import type { ConfigFile } from '@polyforge/settings';
import { GoRawJSON, PfError } from '@polyforge/kernel';
import { defaultHubFacts, defaultHubIdentity, readBuiltinRecord } from '../host-aihub.ts';
import { count, hubRows, serverUrl } from '../cells.ts';
import { hubs } from './hub-settings.ts';

type Data = Record<string, unknown>;
function record(value: unknown): Data | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined;
}

/** The registry read the page shows as its AIHub list. */
export const registryUnavailable = '无法连接 Polyforge 服务，AIHub 列表不可用。';
/** The station and the host must share one writable AIHub configuration directory. */
export const configUnavailable = 'Polyforge 服务与主机须共享可写的 AIHub 配置目录。';

/** A public server address: an http(s) URL, no user, password, query or fragment. */
export function publicAddress(value: unknown): string | undefined {
  if (!text(value, 4096)) return;
  try {
    const url = new URL(serverUrl(value));
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && !url.search && !url.hash) return url.href;
  } catch { /* Invalid address. */ }
}

/** An origin exactly as the page may save it: http or https, a plain host or [IPv6], an optional in-range port. */
export function hubOrigin(value: unknown): string | undefined {
  if (!text(value, 512) || /\s/.test(value)) return;
  const match = /^https?:\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([1-9]\d{0,4}))?\/?$/i.exec(value);
  if (!match || (match[2] && Number(match[2]) > 65535)) return;
  const host = match[1].toLowerCase();
  if (host.startsWith('[')) {
    if (isIP(host.slice(1, -1)) !== 6) return;
  } else if (host.length > 253 || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return;
  try {
    const url = new URL(value);
    // Reject alternative IPv4 spellings that Go and WHATWG may resolve differently.
    if (host.startsWith('[') || url.hostname === host) return url.origin;
  } catch { /* Invalid origin. */ }
}

export type CellRow = {
  id: string; name: string; state: HubState; server: string | undefined; configPath: string | undefined;
  workspaces: string[]; machineId: string | undefined; running: number | undefined; pending: number | undefined;
  limit: number; effectiveLimit: number; draining: boolean; executionDisabled: boolean;
  executionDisabledReason?: 'engine-down' | 'no-workspace';
  heartbeat: 'ok' | 'error' | undefined;
};

/**
 * The registry's rows as the settings page's cells. Every row must be one this version reads; anything else reads as
 * no list. `disabledReason` classifies `execution_disabled`'s text — the station passes its engine-side reading.
 */
export function cellsFrom(doc: Data | undefined, disabledReason?: (value: unknown) => 'engine-down' | 'no-workspace' | undefined) {
  const rows = hubRows(doc);
  if (!rows || rows.length !== (doc!.profiles as unknown[]).length) return;
  const cells: CellRow[] = [];
  for (const { profile: id, state, row } of rows) {
    const workspaces = row.workspaces === null ? [] : row.workspaces;
    if (!Array.isArray(workspaces) || !workspaces.every(path => text(path, 4096))) return;
    cells.push({ id, name: id, state, server: publicAddress(row.server), configPath: valueOrUndefined(row.file, 4096),
      workspaces, machineId: valueOrUndefined(row.machine_id), running: count(row.running), pending: count(row.pending),
      limit: count(row.cell_max_concurrent_jobs) ?? 0, effectiveLimit: count(row.max_concurrent) ?? 0,
      draining: row.draining === true, executionDisabled: Boolean(row.execution_disabled),
      ...(disabledReason && { executionDisabledReason: disabledReason(row.execution_disabled) }),
      heartbeat: row.heartbeat === 'ok' ? 'ok' : text(row.heartbeat) ? 'error' : undefined });
  }
  return cells;
}

/** The outcome of one reload or apply answer, by its key. */
function outcome(doc: Data | undefined, key: string) {
  if (Array.isArray(doc?.outcomes)) return doc.outcomes.map(record).find(row => row?.key === key);
}

/** Why a new Cell cannot be added right now: the registry unreadable, or the configuration directory not shared. */
export async function cellsAddIssue(doc: Data | undefined, configPath: string): Promise<string | undefined> {
  if (!cellsFrom(doc)) return registryUnavailable;
  if (typeof doc?.dir !== 'string') return configUnavailable;
  const dir = dirname(configPath);
  try {
    if (dir !== doc.dir && await realpath(doc.dir) !== await realpath(dir)) return configUnavailable;
    await access(dir, constants.W_OK | constants.X_OK);
  } catch (error) {
    // The first section write creates the configuration directory.
    if (dir !== doc.dir || (error as NodeJS.ErrnoException).code !== 'ENOENT') return configUnavailable;
  }
}

/**
 * The Cell writes. `registry`: the registry's current rows (a fresh read; a failed one undefined). `post`: the
 * station's in-process pf POST (`secret` rides its refusals' redaction). `reload`: the profile's configuration
 * reload. `engineDown`/`retry`: the engine's state and its kick.
 */
export function cellSettings({ file, state, connections, registry, post, reload, engineDown, retry, configPath, disabledReason }: {
  file: ConfigFile;
  state: string;
  connections: ReturnType<typeof hubs>;
  registry: () => Promise<Data | undefined>;
  post: (path: string, body: Record<string, string>, signal?: AbortSignal, secret?: string) => Promise<Data | undefined>;
  reload: (profile: string) => Promise<Data | undefined>;
  engineDown: () => string | undefined;
  retry?: () => void;
  configPath: string;
  /** How the page classifies `execution_disabled`'s text (the station passes its engine-side reading). */
  disabledReason?: (value: unknown) => 'engine-down' | 'no-workspace' | undefined;
}) {
  const cellsOf = (doc: Data | undefined) => cellsFrom(doc, disabledReason);
  /** One connection with its CAS; a read that fails refuses 503. */
  const readConnection = (id: string) => {
    try { return connections.read(id); }
    catch { throw new PfError('HTTP-503', '无法读取主机配置。'); }
  };
  const listCells = () => registry();
  const apply = (profile: string) => post('/profiles', { profile });

  /** `{kind: cell-limit, id, limit, expected}` — a Cell's concurrent-job cap. */
  async function writeLimit(input: Data, verify: () => void) {
    const { id, limit, expected } = input;
    if (Object.keys(input).length !== 4 || !text(id) || !hubNamePattern.test(id) || typeof limit !== 'number' ||
        count(limit) === undefined || count(expected) === undefined || limit === expected) invalid('AIHub 或并发上限无效。');
    const cell = cellsOf(await listCells())?.find(row => row.id === id);
    verify();
    const current = readConnection(id);
    if (!cell || !['serving', 'degraded'].includes(cell.state) || !current.value) conflict('当前无法修改此 AIHub 配置。');
    if (cell.limit !== expected || (current.value.max_jobs ?? 0) !== expected) conflict('AIHub 并发上限已变化，请刷新后重试。');
    await save(() => connections.update(id, { max_jobs: limit || null }, current));
    await reload(id).catch(() => conflict('无法确认 AIHub 并发上限已应用，请刷新配置后核对。'));
    const confirmed = cellsOf(await listCells())?.find(row => row.id === id);
    if (!confirmed || confirmed.limit !== limit) conflict('无法确认 AIHub 并发上限已应用，请刷新配置后核对。');
    return { kind: 'cell-limit', cell: confirmed } as const;
  }

  /** `pf profiles`' add: the config write, then the engine's registration read back within its heartbeat. */
  async function addCell(id: string, server: string, api_key: string, verify: () => void) {
    const doc = await listCells();
    const issue = await cellsAddIssue(doc, configPath);
    verify();
    if (issue) throw new PfError('HTTP-503', issue);
    if (cellsOf(doc)?.some(row => row.state !== 'removed' && (row.id === id || row.server === `${server}/`)) || readConnection(id).value) {
      conflict('此 AIHub 名称或地址已在注册表中。');
    }
    await save(() => connections.add(id, { server, api_key }));
    if (engineDown()) retry?.();
    const receipt = await apply(id).catch(() => undefined);
    const deadline = performance.now() + 4000;
    do {
      verify();
      const readback = await listCells();
      const cell = cellsOf(readback)?.find(row => row.id === id);
      const observed = Array.isArray(readback?.profiles) && readback.profiles.map(record).find(row => row?.profile === id);
      if (outcome(receipt, `cell ${id}`)?.status === 'applied' && observed && observed.valid === true && readback?.dir === doc?.dir &&
          cell?.configPath === configPath && cell.server === `${server}/` && cell.machineId && cell.state === 'serving' && cell.heartbeat === 'ok') {
        return { kind: 'cell-add', cell } as const;
      }
      // A new runtime can appear before the first heartbeat completes.
      if (!receipt || !readback || cell?.state === 'invalid' || cell?.state === 'removed' || cell?.heartbeat === 'error' || performance.now() + 250 >= deadline) break;
      await delay(250);
    } while (performance.now() < deadline);
    if (readConnection(id).value) conflict('AIHub 配置已写入，但未能确认已在 AIHub 注册，请刷新并核对地址与密钥。');
    conflict('无法确认 AIHub 配置已写入，请刷新核对。');
  }

  /** `pf profiles`' rotate-key, set-server and remove, as the settings page writes them. */
  async function changeConnection(input: Data, verify: () => void, signal?: AbortSignal) {
    const { kind, id, apiKey } = input;
    if (!text(id) || !hubNamePattern.test(id)) invalid('AIHub 名称无效。');
    if (kind === 'cell-add' || kind === 'cell-rotate-key') {
      if (!text(apiKey, 512) || /[^A-Za-z0-9_.~+\/=-]/.test(apiKey)) invalid('AIHub 名称或 API 密钥无效。');
      if (kind === 'cell-add') {
        const origin = hubOrigin(input.server);
        if (Object.keys(input).length !== 4 || !origin || id === 'default') invalid('AIHub 名称、地址或 API 密钥无效。');
        return addCell(id, origin, apiKey, verify);
      }
      if (Object.keys(input).length !== 3) invalid();
      const current = readConnection(id);
      if (id === 'default' && defaultHubIdentity(readBuiltinRecord(state), defaultHubFacts(file)) === 'builtin') invalid('内置 AIHub 的密钥由主机管理，不能更换。');
      if (!current.value) conflict();
      const checked = await post(`/profiles/${id}/verify-key`, { api_key: apiKey }, signal);
      verify();
      if (!text(checked?.user)) throw new PfError('HTTP-502', '无法确认 AIHub 用户。');
      await save(() => connections.rotateKey(id, apiKey, current));
      const receipt = await post('/profiles', { profile: id }, undefined, apiKey);
      const row = outcome(receipt, 'api_key');
      return { kind: 'cell-rotate-key', id, status: valueOrUndefined(row?.status) ?? 'unchanged', detail: valueOrUndefined(row?.detail, 2000)?.replaceAll(apiKey, '[redacted]') ?? '' } as const;
    }
    if (kind === 'cell-server') {
      const origin = hubOrigin(input.server);
      if (Object.keys(input).length !== 3 || !origin) invalid('AIHub 名称或地址无效。');
      if (id === 'default') invalid('默认 AIHub 的地址由主机管理，不能修改。');
      const before = readConnection(id);
      if (!before.value) conflict();
      const checked = await post(`/profiles/${id}/prepare-server`, { server: origin }, signal);
      verify();
      if (!text(checked?.user) || checked?.server !== normalizeServer(origin)) throw new PfError('HTTP-502', '无法确认 AIHub 地址。');
      if (normalizeServer(before.value.server) === checked.server) return { kind: 'cell-server', id, status: 'unchanged' } as const;
      const saved = await save(() => connections.setServer(id, origin, before));
      try { await apply(id); }
      catch (error) {
        await save(() => connections.setServer(id, before.value!.server, saved));
        await apply(id).catch(() => undefined);
        throw error;
      }
      const deadline = performance.now() + 8000;
      do {
        verify();
        const cell = cellsOf(await listCells())?.find(row => row.id === id);
        if (cell?.server === `${origin}/` && cell.state === 'serving' && !cell.draining) return { kind: 'cell-server', id, status: 'switched' } as const;
        if (cell?.draining && cell.state === 'serving' && ((cell.running ?? 0) > 0 || (cell.pending ?? 0) > 0)) break;
        await delay(250);
      } while (performance.now() < deadline);
      return { kind: 'cell-server', id, status: 'pending' } as const;
    }
    if (Object.keys(input).length !== 2) invalid('AIHub 名称无效。');
    if (id === 'default') invalid('默认 AIHub 不能移除。');
    const cells = cellsOf(await listCells());
    verify();
    if (!cells || engineDown()) throw new PfError('HTTP-503', registryUnavailable);
    const cell = cells.find(row => row.id === id);
    const before = readConnection(id);
    if (!cell || !before.value) throw new PfError('HTTP-404', '未找到 AIHub。', new GoRawJSON(JSON.stringify({ source: 'pf', code: 'DAEMON-404' })));
    if (cell.running || cell.pending) conflict('AIHub 仍有工作，请先完成或取消。');
    if (Object.values(file.read().workspace).some(ws => Object.values(ws.project ?? {}).some(project => project.hub === id))) conflict('请先解除此 AIHub 的项目绑定。');
    const original = file.runtime().hub[id];
    const removed = await save(() => connections.remove(id, before));
    let result;
    try { result = await apply(id); }
    catch (error) {
      await save(() => file.update({ hub: id }, original, removed));
      throw error;
    }
    if (outcome(result, `cell ${id}`)?.status !== 'removed') throw new PfError('HTTP-502', '无法确认 AIHub 是否已移除，请刷新列表核对。');
    return { kind: 'cell-remove', id } as const;
  }

  return { writeLimit, changeConnection };
}
