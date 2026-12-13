import { constants } from 'node:fs';
import { access, open, realpath } from 'node:fs/promises';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hubNamePattern, object as record, readCandidate, nameProviders, type Catalog } from '@polyforge/contract';
import { failureReport, PfRefusal, pfStatus, readFailure, settled, type Pf } from '@polyforge/contract/host';
import { engineTextPrefix } from '@polyforge/execution';
import { hubs } from '@polyforge/hub';
import { count, defaultHubFacts, defaultHubIdentity, hubRows, readBuiltinRecord, readRegistry, registryTimeoutMs, serverUrl } from '@polyforge/hub/host';
import { durationNanos } from '@polyforge/kernel';
import { piCatalog } from '@polyforge/session';
import { configFile, ConfigConflict, defaultConfigPath, hostResources, normalizeServer, resolveHost, type HostConfig, type Patch } from '@polyforge/settings';
import { readPi } from '@polyforge/settings/service';
import { workspaces } from '@polyforge/workspace';
import { versionJSON } from '../../../pf/src/kernel/index.ts';
import { inspectLanes } from '../../../pf/src/shared/lanes.ts';
import { HttpError, type Data } from '../http.ts';
import { post, reload } from './reload.ts';

const maxBytes = 4 * 1024 * 1024;
const readTimeoutMs = 5000;
const registryUnavailable = '无法连接 Polyforge 服务，AIHub 列表不可用。';
const configUnavailable = 'Polyforge 服务与主机须共享可写的 AIHub 配置目录。';
const capacityKeys = ['max_jobs', 'max_tasks', 'heavy_slots', 'heavy_load_threshold'] as const;
type CapacityKey = typeof capacityKeys[number];

function capacityFrom(host: HostConfig) {
  const { cpus, memoryMiB } = hostResources();
  const defaults = resolveHost({});
  return { cpus, memoryMiB, rows: capacityKeys.map(key => ({ key, value: host[key] ?? null, default: defaults[key] })) };
}

function validCapacity(key: CapacityKey, value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && value > 0 && value <= 100_000 &&
    (key === 'heavy_load_threshold' || Number.isSafeInteger(value)));
}

function text(value: unknown, max = 256): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value);
}

function valueOrUndefined(value: unknown, max?: number): string | undefined {
  return text(value, max) ? value : undefined;
}

function validChain(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 40 && value.every(item => text(item) && !/\s/.test(item) && readCandidate(item).ok) && new Set(value).size === value.length;
}

function validTimeout(key: string, value: unknown): value is string | null {
  if (value === null) return true;
  if (!text(value, 64)) return false;
  const ns = durationNanos(value);
  return ns !== null && ns !== 0n && (key === 'stall_window' || ns > 0n);
}

function sameDuration(a: string | null, b: string | null) {
  return a === null || b === null ? a === b : durationNanos(a) === durationNanos(b);
}

function publicAddress(value: unknown): string | undefined {
  if (!text(value, 4096)) return;
  try {
    const url = new URL(serverUrl(value));
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && !url.search && !url.hash) return url.href;
  } catch { /* Invalid address. */ }
}

function hubOrigin(value: unknown): string | undefined {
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

function executionDisabledReason(value: unknown) {
  if (typeof value !== 'string') return;
  if (value.startsWith(engineTextPrefix)) return 'engine-down' as const;
  if (value.startsWith('no workspace configured')) return 'no-workspace' as const;
}

function cellsFrom(doc: Data | undefined) {
  const rows = hubRows(doc);
  if (!rows || rows.length !== (doc!.profiles as unknown[]).length) return;
  const cells = [];
  for (const { profile: id, state, row } of rows) {
    const workspaces = row.workspaces === null ? [] : row.workspaces;
    if (!Array.isArray(workspaces) || !workspaces.every(path => text(path, 4096))) return;
    cells.push({ id, name: id, state, server: publicAddress(row.server), configPath: valueOrUndefined(row.file, 4096),
      workspaces, machineId: valueOrUndefined(row.machine_id), running: count(row.running), pending: count(row.pending),
      limit: count(row.cell_max_concurrent_jobs) ?? 0, effectiveLimit: count(row.max_concurrent) ?? 0,
      draining: row.draining === true, executionDisabled: Boolean(row.execution_disabled),
      executionDisabledReason: executionDisabledReason(row.execution_disabled),
      heartbeat: row.heartbeat === 'ok' ? 'ok' : text(row.heartbeat) ? 'error' : undefined });
  }
  return cells;
}

function piSettings(catalog: ReturnType<typeof piCatalog>, state: unknown) {
  if (!catalog) return;
  type Model = Omit<(typeof catalog.models)[number], 'provider' | 'providerName'>;
  const groups = new Map<string, { name: string; models: Model[] }>();
  for (const { provider, providerName, ...row } of catalog.models) {
    const group = groups.get(provider) ?? { name: providerName ?? provider, models: [] };
    if (!groups.has(provider)) groups.set(provider, group);
    group.models.push(row);
  }
  const native = catalog.defaultModel;
  const model = native?.provider ? `${native.provider} / ${native.id}` : undefined;
  const modelOptions = [...groups].flatMap(([provider, { name, models }]) => models.map(row => ({ value: `${provider} / ${row.id}`,
    label: `${row.name} · ${name}` })));
  const effort = valueOrUndefined(record(state)?.thinkingLevel);
  return { harnessDefaults: [{ harness: 'pi' as const, model, modelOptions, effort, effortDescription: '可用档位由模型决定。' }] };
}

type PiAuthorization = { provider: string; method: 'api-key' | 'oauth' | 'unknown' };

function publicClaudeModels(catalog: Catalog | null) {
  return catalog?.models.map(({ id, name, provider, efforts }) => ({ id, name,
    ...(provider === undefined ? {} : { provider }), ...(efforts === undefined ? {} : { efforts }) }));
}

async function readPiAuthorizations(): Promise<PiAuthorization[] | undefined> {
  try {
    const target = await realpath(join(homedir(), '.pi', 'agent', 'auth.json'));
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.size > BigInt(maxBytes)) return;
      const bytes = Buffer.alloc(Number(before.size));
      for (let offset = 0; offset < bytes.length;) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) return;
        offset += bytesRead;
      }
      const after = await file.stat({ bigint: true });
      if (after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs || after.size !== before.size) return;
      const data = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
      if (!data) return;
      return Object.entries(data).flatMap(([provider, value]): PiAuthorization[] => {
        const entry = record(value);
        if (!entry || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(provider)) return [];
        const method = entry.type === 'api_key' ? 'api-key' : entry.type === 'oauth' ? 'oauth' : 'unknown';
        return [{ provider, method }];
      });
    } finally { await file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
  }
}

function outcome(doc: Data | undefined, key: string) {
  if (Array.isArray(doc?.outcomes)) return doc.outcomes.map(record).find(row => row?.key === key);
}

function conflict(message = '配置已变化，请刷新后重试。'): never {
  throw new HttpError(409, message);
}

function invalid(message = '配置字段或值无效。'): never {
  throw new HttpError(400, message);
}

async function save<T>(operation: () => Promise<T>) {
  try { return await operation(); }
  catch (error) {
    if (error instanceof ConfigConflict) conflict();
    if ((error as NodeJS.ErrnoException).code) throw new HttpError(503, '无法写入主机配置。');
    // A write error can include credentials. Only the schema field path belongs in the response.
    if (error instanceof Error && 'key' in error && typeof error.key === 'string' && error.key.startsWith('config.workspace.')) {
      invalid(`配置字段或值无效：${error.key}`);
    }
    invalid();
  }
}

/** Only the authenticated workstation operator can read these management projections. */
export function createSettingsService({ pf, cwd, selectPi, catalogClaude, piConnectionNames, state, skillIssue, engineIssue, onCellsChanged }: {
  pf: Pf; cwd: string; selectPi: () => string | undefined;
  catalogClaude?: (cwd: string) => Promise<Catalog | null> | undefined; state?: string;
  piConnectionNames?: () => ReadonlyMap<string, string>;
  skillIssue?: () => Promise<string | undefined>;
  engineIssue?: () => string | undefined;
  onCellsChanged?: () => void;
}) {
  const path = pf.configPath || defaultConfigPath();
  const file = configFile(path);
  const connections = hubs(file);
  const spaces = workspaces(file);
  const configured = isAbsolute(cwd) && !cwd.includes('\0');
  const ready = <R>(read: () => Promise<R>): Promise<R> => configured ? read()
    : Promise.reject(new PfRefusal('settings', { detail: 'pf 的工作目录无效。', declined: false }));
  const registry = (fresh = false) => ready(() => readRegistry(pf, cwd, fresh));
  const listCells = () => registry(true).catch(() => undefined);
  const pfVersion = () => ready(() => pf.local('version', { cwd }, async () => record(JSON.parse(versionJSON())), { timeoutMs: readTimeoutMs }));

  function snapshots() {
    if (!configured) return;
    try {
      const doc = file.read();
      return { host: file.read('host'),
        hub: Object.fromEntries(Object.keys(doc.hub).map(id => [id, connections.read(id)])),
        workspace: Object.fromEntries(Object.keys(doc.workspace).map(path => [path, spaces.read(path)])) };
    } catch { return undefined; }
  }

  async function addIssue(doc: Data | undefined) {
    if (!cellsFrom(doc)) return registryUnavailable;
    if (typeof doc?.dir !== 'string') return configUnavailable;
    const dir = dirname(path);
    try {
      if (dir !== doc.dir && await realpath(doc.dir) !== await realpath(dir)) return configUnavailable;
      await access(dir, constants.W_OK | constants.X_OK);
    } catch (error) {
      // The first section write creates the configuration directory.
      if (dir !== doc.dir || (error as NodeJS.ErrnoException).code !== 'ENOENT') return configUnavailable;
    }
  }

  async function read() {
    const [cellRead, versionRead, piResult, claudeResult, piAuthorizations, skill] = await Promise.all([
      settled(registry()), settled(pfVersion()), readPi(cwd, selectPi()),
      Promise.resolve().then(() => catalogClaude?.(cwd) ?? null).catch(() => null), readPiAuthorizations(), skillIssue?.(),
    ]);
    const doc = cellRead instanceof PfRefusal ? undefined : cellRead;
    const config = snapshots();
    const host = config?.host.value;
    const builtin = readBuiltinRecord(state);
    const cells = cellsFrom(doc)?.map(cell => {
      const identity = cell.id === 'default' && config ? defaultHubIdentity(builtin, defaultHubFacts(file, cell.server)) : undefined;
      return { ...cell, ...(identity && identity !== 'foreign' ? { identity } : {}) };
    });
    const tiers = host && [{ id: 'default', name: 'default', candidates: host.default_models ?? [], builtin: true }];
    const capacity = host && capacityFrom(host);
    const version = versionRead instanceof PfRefusal ? undefined : valueOrUndefined(versionRead?.version);
    const catalog = nameProviders(piCatalog(piResult), piConnectionNames?.() ?? new Map());
    const piModels = catalog?.models;
    const claudeModels = publicClaudeModels(claudeResult);
    const harnessCatalogs = piModels || claudeModels ? {
      ...(piModels && { pi: piModels }), ...(claudeModels && { claude: claudeModels }),
    } : undefined;
    const issues = {
      engine: engineIssue?.(), cells: cells ? undefined : '无法读取 AIHub 列表。',
      cellAdd: await addIssue(doc) ?? (config ? undefined : configUnavailable),
      tiers: tiers ? undefined : '无法读取主机默认回退链。', capacity: capacity ? undefined : '无法读取运行容量。',
      version: version ? undefined : '无法读取 Polyforge 版本。',
      models: piModels ? '模型来自 Pi 目录，可用性需单独核验。' : '无法读取 Pi 模型目录。', skill,
    };
    const failure = (what: string, read: unknown, op: string, timeout: number, shape: string) => {
      const { reason, detail } = failureReport([readFailure(what, `读取 ${what}`, op, { cwd }, timeout, read, shape)], `无法读取${what}。`, 'settings');
      return { reason: reason!, detail: detail! };
    };
    const failures = {
      ...(!cells && { cells: failure('AIHub 列表', cellRead, 'GET /profiles', registryTimeoutMs, '可读的 AIHub 列表（profiles）') }),
      ...(!tiers && { tiers: { reason: '无法读取主机默认回退链。', detail: '请检查 config.toml 格式及读取权限。' } }),
      ...(!version && { version: failure('Polyforge 版本', versionRead, 'version', readTimeoutMs, '版本号（version）') }),
    };
    return { config, cells, tiers, capacity, stepTimeout: host?.step_timeout ?? null, stallWindow: host?.stall_window ?? null, version, issues,
      ...(Object.keys(failures).length && { failures }), canWriteTiers: !!tiers, canWriteCapacity: !!capacity,
      canWriteCells: !!cells && !!config, canAddCells: !issues.cellAdd, ...piSettings(catalog, piResult?.state), harnessCatalogs, piAuthorizations };
  }

  function readConfig<T>(load: () => T) {
    try { if (configured) return load(); } catch { /* Never expose a parser diagnostic to the page. */ }
    throw new HttpError(503, '无法读取主机配置。');
  }

  async function applyHost(patch: Patch<HostConfig>, cas: string, title?: string, key?: string) {
    await save(() => file.update('host', patch, { cas }));
    const profiles = new Set(['default', ...connections.list().map(row => row.name)]);
    const results = await Promise.allSettled([...profiles].map(id => reload(pf, cwd, id)));
    if (results.some(result => result.status === 'rejected')) conflict(`无法确认${title ?? '主机配置'}的写入结果，请刷新配置后核对。`);
    const main = results[0];
    if (key && main.status === 'fulfilled' && outcome(main.value, key)?.status !== 'applied') conflict(`${title}已写入，但无法确认已生效。`);
    return readConfig(() => file.read('host').value);
  }

  async function writeHost(input: Data) {
    const { kind, key, value, expected, candidates } = input;
    const { value: host, cas } = readConfig(() => file.read('host'));
    if (kind === 'tier') {
      if (Object.keys(input).length !== 4 || input.id !== 'default' || !(expected === null || (validChain(expected) && expected.length)) ||
          !validChain(candidates) || JSON.stringify(expected) === JSON.stringify(candidates)) invalid('主机默认回退链的候选列表无效。');
      if (!candidates.length && !expected) invalid('主机默认回退链至少需要一个模型。');
      if (JSON.stringify(host.default_models?.length ? host.default_models : null) !== JSON.stringify(expected)) conflict('主机默认回退链已变化，请刷新后重试。');
      const after = await applyHost({ default_models: candidates.length ? candidates : null }, cas, '主机默认回退链', 'default_models');
      if (JSON.stringify(after.default_models ?? []) !== JSON.stringify(candidates)) conflict();
      return { kind, tier: { id: 'default', name: 'default', candidates } } as const;
    }
    if (kind === 'host-capacity') {
      const known = capacityKeys.find(k => k === key);
      if (Object.keys(input).length !== 4 || !known || !validCapacity(known, value) || !validCapacity(known, expected) || value === expected) {
        invalid(key === 'heavy_load_threshold' ? '负载闸门须为正数。' : '运行容量须为正整数。');
      }
      if ((host[known] ?? null) !== expected) conflict('运行容量已变化，请刷新后重试。');
      const after = await applyHost({ [known]: value }, cas, '运行容量', known === 'max_jobs' ? 'host.max_jobs' : known);
      if ((after[known] ?? null) !== value) conflict();
      return { kind, capacity: capacityFrom(after) } as const;
    }
    if (Object.keys(input).length !== 4 || (key !== 'step_timeout' && key !== 'stall_window') || !validTimeout(key, value) || !validTimeout(key, expected)) {
      invalid(key === 'step_timeout' ? '单步超时须为正时长，例如 45m 或 1h30m。' : '停滞／空闲超时须为非零时长，例如 10m；负值关闭停滞检测。');
    }
    if (sameDuration(value, expected)) invalid('时长未变化，无需保存。');
    if (!sameDuration(host[key] ?? null, expected)) conflict('主机超时设置已变化，请刷新后重试。');
    const after = await applyHost({ [key]: value }, cas, '主机超时设置', key);
    if (!sameDuration(after[key] ?? null, value)) conflict();
    return { kind: 'host-timeout', key, value } as const;
  }

  async function editSection(input: Data) {
    const { kind, cas, id, path, name } = input;
    const patch = record(input.patch);
    if (!patch || !Object.keys(patch).length || !text(cas)) invalid();
    const keys = Object.keys(patch);
    if (kind === 'host') {
      if (Object.keys(input).length !== 3 || keys.some(k => ['default_models', 'step_timeout', 'stall_window', ...capacityKeys].includes(k))) invalid();
      await applyHost(patch, cas);
      return { kind } as const;
    }
    let profile: string;
    if (kind === 'hub') {
      if (Object.keys(input).length !== 4 || !text(id) || !hubNamePattern.test(id) || keys.some(k => k !== 'heartbeat_every')) invalid();
      if (!readConfig(() => connections.read(id).value)) conflict();
      await save(() => connections.update(id, patch, { cas }));
      profile = id;
    } else {
      if (Object.keys(input).length !== 5 || !text(path, 4096) || !text(name) || keys.includes('hub')) invalid();
      const ws = readConfig(() => spaces.read(path));
      if (cas !== ws.cas || !ws.value?.project?.[name]) conflict();
      const saved = await save(() => spaces.updateProject(path, name, patch, { cas }));
      profile = saved.value!.project![name].hub;
    }
    await reload(pf, cwd, profile).catch(() => conflict('配置已写入，但无法确认已生效。'));
    return { kind: kind === 'hub' ? 'hub' : 'project' } as const;
  }

  async function writeLimit(input: Data, verify: () => void) {
    const { id, limit, expected } = input;
    if (Object.keys(input).length !== 4 || !text(id) || !hubNamePattern.test(id) || typeof limit !== 'number' ||
        count(limit) === undefined || count(expected) === undefined || limit === expected) invalid('AIHub 或并发上限无效。');
    const cell = cellsFrom(await listCells())?.find(row => row.id === id);
    verify();
    const current = readConfig(() => connections.read(id));
    if (!cell || !['serving', 'degraded'].includes(cell.state) || !current.value) conflict('当前无法修改此 AIHub 配置。');
    if (cell.limit !== expected || (current.value.max_jobs ?? 0) !== expected) conflict('AIHub 并发上限已变化，请刷新后重试。');
    await save(() => connections.update(id, { max_jobs: limit || null }, current));
    await reload(pf, cwd, id).catch(() => conflict('无法确认 AIHub 并发上限已应用，请刷新配置后核对。'));
    const confirmed = cellsFrom(await listCells())?.find(row => row.id === id);
    if (!confirmed || confirmed.limit !== limit) conflict('无法确认 AIHub 并发上限已应用，请刷新配置后核对。');
    return { kind: 'cell-limit', cell: confirmed } as const;
  }

  const apply = (profile: string) => post(pf, cwd, '', '/profiles', { profile });

  async function addCell(id: string, server: string, api_key: string, verify: () => void) {
    const doc = await listCells();
    const issue = await addIssue(doc);
    verify();
    if (issue) throw new HttpError(503, issue);
    if (cellsFrom(doc)?.some(row => row.state !== 'removed' && (row.id === id || row.server === `${server}/`)) || readConfig(() => connections.read(id).value)) {
      conflict('此 AIHub 名称或地址已在注册表中。');
    }
    await save(() => connections.add(id, { server, api_key }));
    if (pf.engineDown()) pf.retry?.();
    const receipt = await apply(id).catch(() => undefined);
    const deadline = performance.now() + 4000;
    do {
      verify();
      const readback = await listCells();
      const cell = cellsFrom(readback)?.find(row => row.id === id);
      const observed = Array.isArray(readback?.profiles) && readback.profiles.map(record).find(row => row?.profile === id);
      if (outcome(receipt, `cell ${id}`)?.status === 'applied' && observed && observed.valid === true && readback?.dir === doc?.dir &&
          cell?.configPath === path && cell.server === `${server}/` && cell.machineId && cell.state === 'serving' && cell.heartbeat === 'ok') {
        return { kind: 'cell-add', cell } as const;
      }
      // A new runtime can appear before the first heartbeat completes.
      if (!receipt || !readback || cell?.state === 'invalid' || cell?.state === 'removed' || cell?.heartbeat === 'error' || performance.now() + 250 >= deadline) break;
      await delay(250);
    } while (performance.now() < deadline);
    if (readConfig(() => connections.read(id).value)) conflict('AIHub 配置已写入，但未能确认已在 AIHub 注册，请刷新并核对地址与密钥。');
    conflict('无法确认 AIHub 配置已写入，请刷新核对。');
  }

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
      const current = readConfig(() => connections.read(id));
      if (id === 'default' && defaultHubIdentity(readBuiltinRecord(state), defaultHubFacts(file)) === 'builtin') invalid('内置 AIHub 的密钥由主机管理，不能更换。');
      if (!current.value) conflict();
      const checked = await post(pf, cwd, '', `/profiles/${id}/verify-key`, { api_key: apiKey }, signal);
      verify();
      if (!text(checked?.user)) throw new HttpError(502, '无法确认 AIHub 用户。');
      await save(() => connections.rotateKey(id, apiKey, current));
      const receipt = await post(pf, cwd, '', '/profiles', { profile: id }, undefined, apiKey);
      const row = outcome(receipt, 'api_key');
      return { kind, id, status: valueOrUndefined(row?.status) ?? 'unchanged', detail: valueOrUndefined(row?.detail, 2000)?.replaceAll(apiKey, '[redacted]') ?? '' } as const;
    }
    if (kind === 'cell-server') {
      const origin = hubOrigin(input.server);
      if (Object.keys(input).length !== 3 || !origin) invalid('AIHub 名称或地址无效。');
      if (id === 'default') invalid('默认 AIHub 的地址由主机管理，不能修改。');
      const before = readConfig(() => connections.read(id));
      if (!before.value) conflict();
      const checked = await post(pf, cwd, '', `/profiles/${id}/prepare-server`, { server: origin }, signal);
      verify();
      if (!text(checked?.user) || checked?.server !== normalizeServer(origin)) throw new HttpError(502, '无法确认 AIHub 地址。');
      if (normalizeServer(before.value.server) === checked.server) return { kind, id, status: 'unchanged' } as const;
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
        const cell = cellsFrom(await listCells())?.find(row => row.id === id);
        if (cell?.server === `${origin}/` && cell.state === 'serving' && !cell.draining) return { kind, id, status: 'switched' } as const;
        if (cell?.draining && cell.state === 'serving' && ((cell.running ?? 0) > 0 || (cell.pending ?? 0) > 0)) break;
        await delay(250);
      } while (performance.now() < deadline);
      return { kind, id, status: 'pending' } as const;
    }
    if (Object.keys(input).length !== 2) invalid('AIHub 名称无效。');
    if (id === 'default') invalid('默认 AIHub 不能移除。');
    const cells = cellsFrom(await listCells());
    verify();
    if (!cells || pf.engineDown()) throw new HttpError(503, registryUnavailable);
    const cell = cells.find(row => row.id === id);
    const before = readConfig(() => connections.read(id));
    if (!cell || !before.value) throw new HttpError(404, '未找到 AIHub。', { source: 'pf', code: 'DAEMON-404' });
    if (cell.running || cell.pending) conflict('AIHub 仍有工作，请先完成或取消。');
    if (spaces.list().some(ws => Object.values(ws.projects).some(project => project.hub === id))) conflict('请先解除此 AIHub 的项目绑定。');
    const original = file.runtime().hub[id];
    const removed = await save(() => connections.remove(id, before));
    let result;
    try { result = await apply(id); }
    catch (error) {
      await save(() => file.update({ hub: id }, original, removed));
      throw error;
    }
    if (outcome(result, `cell ${id}`)?.status !== 'removed') throw new HttpError(502, '无法确认 AIHub 是否已移除，请刷新列表核对。');
    return { kind: 'cell-remove', id } as const;
  }

  let reading: ReturnType<typeof read> | undefined;
  let writing = false;
  return {
    async write(input: Data, authorize: () => void, signal?: AbortSignal) {
      if (writing) conflict('已有一项主机设置正在写入。');
      const verify = () => { signal?.throwIfAborted(); authorize(); };
      verify();
      writing = true;
      try {
        const { kind } = input;
        let result;
        if (kind === 'tier' || kind === 'host-capacity' || kind === 'host-timeout') result = await writeHost(input);
        else if (kind === 'host' || kind === 'hub' || kind === 'project') result = await editSection(input);
        else if (kind === 'cell-limit') result = await writeLimit(input, verify);
        else if (kind === 'cell-add' || kind === 'cell-rotate-key' || kind === 'cell-server' || kind === 'cell-remove') {
          try { result = await changeConnection(input, verify, signal); }
          finally { onCellsChanged?.(); }
        } else invalid('未提供可编辑的设置类型。');
        authorize();
        return result;
      } catch (error) {
        if (error instanceof PfRefusal) throw new HttpError(pfStatus(error), error.detail,
          { ...(input.kind !== 'cell-rotate-key' && { source: 'pf' }), ...(error.code && { code: error.code }) });
        throw error;
      } finally { writing = false; }
    },
    async read(verify: () => void) {
      reading ??= read().finally(() => { reading = undefined; });
      const result = await reading;
      verify();
      return result;
    },
    async modelReferences(provider: string, ids: readonly string[]) {
      try {
        const factory = await ready(() => pf.local('workflows', { cwd }, cli => cli.workflowsDir(), { timeoutMs: readTimeoutMs }));
        if (!factory) return;
        const ws = spaces.resolve(cwd);
        const lanes = await inspectLanes(factory, ws?.path ?? '');
        if (lanes.some(row => !row.header)) return;
        const chain = file.read('host').value.default_models;
        return new Map(ids.map(id => {
          const names = (list?: string[]) => list?.some(candidate => {
            const read = readCandidate(candidate, { strict: false });
            return read.ok && read.harness === 'pi' && (read.model === `${provider}/${id}` || read.model === id);
          });
          const references = new Set<string>();
          if (names(chain)) references.add('主机默认回退链');
          for (const { name, header } of lanes) for (const step of header!.steps) {
            if (Object.values(ws?.projects ?? {}).some(p => names(p.step?.[step.id]?.models ?? p.models))) references.add(`Workflow ${name} · 步骤 ${step.id}`);
          }
          return [id, [...references]] as const;
        }));
      } catch { return undefined; }
    },
  };
}
