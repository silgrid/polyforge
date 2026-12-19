import { constants } from 'node:fs';
import { access, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { hubNamePattern, object as record, nameProviders, readCandidate, type Catalog } from '@polyforge/contract';
import { failureReport, PfRefusal, pfStatus, readFailure, settled, type Pf } from '@polyforge/contract/host';
import { engineTextPrefix } from '@polyforge/execution';
import { cellSettings, cellsAddIssue, cellsFrom, configUnavailable, hubs } from '@polyforge/hub';
import { readRegistry, registryTimeoutMs } from '@polyforge/hub/host';
import { capacityFrom, configFile, conflict, defaultConfigPath, hostWrites, save, text, valueOrUndefined } from '@polyforge/settings';
import { readPi } from '@polyforge/settings/service';
import { versionJSON } from '@polyforge/host';
import { defaultHubFacts, defaultHubIdentity, readBuiltinRecord } from '@polyforge/hub/host';
import { PfError } from '@polyforge/kernel';
import { piCatalog } from '@polyforge/session';
import { workspaces } from '@polyforge/workspace';
import { inspectLanes } from '@polyforge/workflow';
import { HttpError, type Data } from '../http.ts';
import { post, reload } from './reload.ts';

const maxBytes = 4 * 1024 * 1024;
const readTimeoutMs = 5000;

function executionDisabledReason(value: unknown) {
  if (typeof value !== 'string') return;
  if (value.startsWith(engineTextPrefix)) return 'engine-down' as const;
  if (value.startsWith('no workspace configured')) return 'no-workspace' as const;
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

/** Only the authenticated workstation operator can read these management projections. */
export function createSettingsService({ pf, cwd, selectPi, catalogClaude, catalogAgy, piConnectionNames, state, skillIssue, engineIssue, onCellsChanged }: {
  pf: Pf; cwd: string; selectPi: () => string | undefined;
  catalogClaude?: (cwd: string) => Promise<Catalog | null> | undefined;
  catalogAgy?: (cwd: string) => Promise<Catalog | null> | undefined; state?: string;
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

  // The moved business (placement P7): the host writes live in the settings package, the Cell lifecycle in the hub
  // package. Each takes this process's pf: a profile's configuration reload and the engine POSTs (reload.ts).
  const writes = hostWrites(file, (profile: string) => reload(pf, cwd, profile));
  const cellWrites = cellSettings({ file, state: state ?? '', connections, registry: listCells,
    post: (target: string, body: Record<string, string>, signal?: AbortSignal, secret?: string) => post(pf, cwd, '', target, body, signal, secret),
    reload: (profile: string) => reload(pf, cwd, profile),
    engineDown: () => pf.engineDown(), retry: pf.retry, configPath: path, disabledReason: executionDisabledReason });

  function snapshots() {
    if (!configured) return;
    try {
      const doc = file.read();
      return { host: file.read('host'),
        hub: Object.fromEntries(Object.keys(doc.hub).map(id => [id, connections.read(id)])),
        workspace: Object.fromEntries(Object.keys(doc.workspace).map(path => [path, spaces.read(path)])) };
    } catch { return undefined; }
  }

  function readConfigured<T>(load: () => T): T {
    try { if (configured) return load(); } catch { /* Never expose a parser diagnostic to the page. */ }
    throw new HttpError(503, '无法读取主机配置。');
  }

  async function read() {
    const [cellRead, versionRead, piResult, claudeResult, agyResult, piAuthorizations, skill] = await Promise.all([
      settled(registry()), settled(pfVersion()), readPi(cwd, selectPi()),
      Promise.resolve().then(() => catalogClaude?.(cwd) ?? null).catch(() => null),
      Promise.resolve().then(() => catalogAgy?.(cwd) ?? null).catch(() => null), readPiAuthorizations(), skillIssue?.(),
    ]);
    const doc = cellRead instanceof PfRefusal ? undefined : cellRead;
    const config = snapshots();
    const host = config?.host.value;
    const builtin = readBuiltinRecord(state);
    const cells = cellsFrom(doc, executionDisabledReason)?.map(cell => {
      const identity = cell.id === 'default' && config ? defaultHubIdentity(builtin, defaultHubFacts(file, cell.server)) : undefined;
      return { ...cell, ...(identity && identity !== 'foreign' ? { identity } : {}) };
    });
    const tiers = host && [{ id: 'default', name: 'default', candidates: host.default_models ?? [], builtin: true }];
    const capacity = host && capacityFrom(host);
    const version = versionRead instanceof PfRefusal ? undefined : valueOrUndefined(versionRead?.version);
    const catalog = nameProviders(piCatalog(piResult), piConnectionNames?.() ?? new Map());
    const piModels = catalog?.models;
    const claudeModels = publicClaudeModels(claudeResult);
    const agyModels = publicClaudeModels(agyResult);
    const harnessCatalogs = piModels || claudeModels || agyModels ? {
      ...(piModels && { pi: piModels }), ...(claudeModels && { claude: claudeModels }), ...(agyModels && { antigravity: agyModels }),
    } : undefined;
    const issues = {
      engine: engineIssue?.(), cells: cells ? undefined : '无法读取 AIHub 列表。',
      cellAdd: await cellsAddIssue(doc, path) ?? (config ? undefined : configUnavailable),
      tiers: tiers ? undefined : '无法读取主机默认回退链。', capacity: capacity ? undefined : '无法读取运行容量。',
      version: version ? undefined : '无法读取 Polyforge 版本。',
      models: piModels ? '模型来自 Pi 目录，可用性需单独核验。' : '无法读取 Pi 模型目录。',
      agyModels: agyModels ? undefined : '无法读取 Antigravity 模型目录。', skill,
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

  /** A hub or project section's locked write, with the reload that confirms it. */
  async function editSection(input: Data) {
    const { kind, cas, id, path, name } = input;
    const patch = record(input.patch);
    if (!patch || !Object.keys(patch).length || !text(cas)) throw new HttpError(400, '配置字段或值无效。');
    const keys = Object.keys(patch);
    let profile: string;
    if (kind === 'hub') {
      if (Object.keys(input).length !== 4 || !text(id) || !hubNamePattern.test(id) || keys.some(k => k !== 'heartbeat_every')) {
        throw new HttpError(400, '配置字段或值无效。');
      }
      if (!readConfigured(() => connections.read(id).value)) conflict();
      await save(() => connections.update(id, patch as Record<string, never>, { cas }));
      profile = id;
    } else {
      if (Object.keys(input).length !== 5 || !text(path, 4096) || !text(name) || keys.includes('hub')) {
        throw new HttpError(400, '配置字段或值无效。');
      }
      const ws = readConfigured(() => spaces.read(path));
      if (cas !== ws.cas || !ws.value?.project?.[name]) conflict();
      const saved = await save(() => spaces.updateProject(path, name, patch, { cas }));
      profile = saved.value!.project![name].hub;
    }
    await reload(pf, cwd, profile).catch(() => conflict('配置已写入，但无法确认已生效。'));
    return { kind: kind === 'hub' ? 'hub' : 'project' } as const;
  }

  let reading: ReturnType<typeof read> | undefined;
  let writing = false;
  return {
    async write(input: Data, authorize: () => void, signal?: AbortSignal) {
      try {
        if (writing) conflict('已有一项主机设置正在写入。');
        const verify = () => { signal?.throwIfAborted(); authorize(); };
        verify();
        writing = true;
        const { kind } = input;
        let result;
        if (kind === 'tier' || kind === 'host-capacity' || kind === 'host-timeout') result = await writes.writeHost(input);
        else if (kind === 'host') result = await writes.editHost(input);
        else if (kind === 'hub' || kind === 'project') result = await editSection(input);
        else if (kind === 'cell-limit') result = await cellWrites.writeLimit(input, verify);
        else if (kind === 'cell-add' || kind === 'cell-rotate-key' || kind === 'cell-server' || kind === 'cell-remove') {
          try { result = await cellWrites.changeConnection(input, verify, signal); }
          finally { onCellsChanged?.(); }
        } else throw new HttpError(400, '未提供可编辑的设置类型。');
        authorize();
        return result;
      } catch (error) {
        if (error instanceof PfRefusal) throw new HttpError(pfStatus(error), error.detail,
          { ...(input.kind !== 'cell-rotate-key' && { source: 'pf' }), ...(error.code && { code: error.code }) });
        // The moved business refuses with PfError; the page's answer keeps its status, detail and extra envelope.
        if (error instanceof PfError) {
          let extra: Data | undefined;
          if (error.extra) { try { extra = record(JSON.parse(error.extra.text)); } catch { extra = undefined; } }
          throw new HttpError(error.httpStatus, error.detail, extra);
        }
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
        const chain = file.read('host').value.default_models;
        return new Map(ids.map(id => {
          const names = (list?: string[]) => list?.some(candidate => {
            const read = readCandidate(candidate, { strict: false });
            return read.ok && read.harness === 'pi' && (read.model === `${provider}/${id}` || read.model === id);
          });
          const references = new Set<string>();
          if (names(chain)) references.add('主机默认回退链');
          for (const { name, header } of lanes) {
            if (!header) continue;
            for (const step of header.steps) {
              if (Object.values(ws?.projects ?? {}).some(p => names(p.step?.[step.id]?.models ?? p.models))) references.add(`Workflow ${name} · 步骤 ${step.id}`);
            }
          }
          return [id, [...references]] as const;
        }));
      } catch { return undefined; }
    },
  };
}
