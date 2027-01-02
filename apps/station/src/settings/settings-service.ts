import { isAbsolute } from 'node:path';
import { object as record, nameProviders, type Catalog } from '@polyforge/contract';
import { failureReport, PfRefusal, pfStatus, readFailure, settled, type Pf } from '@polyforge/contract/host';
import { engineTextPrefix, modelReferences as stationModelReferences } from '@polyforge/execution';
import { cellSettings, cellsAddIssue, cellsFrom, configUnavailable, hubs } from '@polyforge/hub';
import { defaultHubFacts, defaultHubIdentity, editSection, readRegistry, registryTimeoutMs } from '@polyforge/hub/host';
import { capacityFrom, configFile, conflict, defaultConfigPath, hostWrites, valueOrUndefined } from '@polyforge/settings';
import { piSettings, readPi, readPiAuthorizations, readPublicSessions, savePublicSessions } from '@polyforge/settings/host';
import { versionJSON } from '@polyforge/host';
import { PfError } from '@polyforge/kernel';
import { piCatalog } from '@polyforge/session';
import { workspaces } from '@polyforge/workspace';
import { httpErrorOf } from '../faces/http.ts';
import { HttpError, type Data } from '../http.ts';
import { post, reload } from './reload.ts';

const readTimeoutMs = 5000;

function executionDisabledReason(value: unknown) {
  if (typeof value !== 'string') return;
  if (value.startsWith(engineTextPrefix)) return 'engine-down' as const;
  if (value.startsWith('no workspace configured')) return 'no-workspace' as const;
}

function publicClaudeModels(catalog: Catalog | null) {
  return catalog?.models.map(({ id, name, provider, efforts }) => ({ id, name,
    ...(provider === undefined ? {} : { provider }), ...(efforts === undefined ? {} : { efforts }) }));
}

export function createSettingsService({ pf, cwd, state, selectPi, catalogClaude, catalogAgy, catalogCodex, piConnectionNames, engineIssue, onCellsChanged, onSharingChanged }: {
  pf: Pf; cwd: string; state: string; selectPi: () => string | undefined;
  catalogClaude?: (cwd: string) => Promise<Catalog | null> | undefined;
  catalogAgy?: (cwd: string) => Promise<Catalog | null> | undefined;
  catalogCodex?: (cwd: string) => Promise<Catalog | null> | undefined;
  piConnectionNames?: () => ReadonlyMap<string, string>;
  engineIssue?: () => string | undefined;
  onCellsChanged?: () => void;
  onSharingChanged?: () => void;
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

  const writes = hostWrites(file, (profile: string) => reload(pf, cwd, profile));
  const cellWrites = cellSettings({ file, connections, registry: listCells,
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
    try { if (configured) return load(); } catch {}
    throw new HttpError(503, '无法读取主机配置。');
  }

  async function read() {
    const [cellRead, versionRead, piResult, claudeResult, agyResult, codexResult, piAuthorizations] = await Promise.all([
      settled(registry()), settled(pfVersion()), readPi(cwd, selectPi()),
      Promise.resolve().then(() => catalogClaude?.(cwd) ?? null).catch(() => null),
      Promise.resolve().then(() => catalogAgy?.(cwd) ?? null).catch(() => null),
      Promise.resolve().then(() => catalogCodex?.(cwd) ?? null).catch(() => null), readPiAuthorizations(),
    ]);
    const doc = cellRead instanceof PfRefusal ? undefined : cellRead;
    const config = snapshots();
    const host = config?.host.value;
    const cells = cellsFrom(doc, executionDisabledReason)?.map(cell => {
      const identity = cell.id === 'default' && config ? defaultHubIdentity(defaultHubFacts(file, cell.server)) : undefined;
      return { ...cell, ...(identity && identity !== 'foreign' ? { identity } : {}) };
    });
    const tiers = host && [{ id: 'default', name: 'default', candidates: host.default_models ?? [], builtin: true }];
    const capacity = host && capacityFrom(host);
    const version = versionRead instanceof PfRefusal ? undefined : valueOrUndefined(versionRead?.version);
    const catalog = nameProviders(piCatalog(piResult), piConnectionNames?.() ?? new Map());
    const piModels = catalog?.models;
    const claudeModels = publicClaudeModels(claudeResult);
    const agyModels = publicClaudeModels(agyResult);
    const codexModels = publicClaudeModels(codexResult);
    const harnessCatalogs = piModels || claudeModels || agyModels || codexModels ? {
      ...(piModels && { pi: piModels }), ...(claudeModels && { claude: claudeModels }), ...(agyModels && { antigravity: agyModels }),
      ...(codexModels && { codex: codexModels }),
    } : undefined;
    const issues = {
      engine: engineIssue?.(), cells: cells ? undefined : '无法读取 AIHub 列表。',
      cellAdd: await cellsAddIssue(doc, path) ?? (config ? undefined : configUnavailable),
      tiers: tiers ? undefined : '无法读取主机默认回退链。', capacity: capacity ? undefined : '无法读取运行容量。',
      version: version ? undefined : '无法读取 Polyforge 版本。',
      models: piModels ? '模型来自 Pi 目录，可用性需单独核验。' : '无法读取 Pi 模型目录。',
      agyModels: agyModels ? undefined : '无法读取 Antigravity 模型目录。',
      codexModels: codexModels ? undefined : '无法读取 Codex 模型目录。',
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
      publicSessions: readPublicSessions(state),
      ...(Object.keys(failures).length && { failures }), canWriteTiers: !!tiers, canWriteCapacity: !!capacity,
      canWriteCells: !!cells && !!config, canAddCells: !issues.cellAdd, ...piSettings(catalog, piResult?.state), harnessCatalogs, piAuthorizations };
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
        else if (kind === 'hub') {
          result = await editSection(input, { connections, readConfigured, reload: profile => reload(pf, cwd, profile) });
        }
        else if (kind === 'session-sharing') {
          if (typeof input.public !== 'boolean') throw new HttpError(400, '配置字段或值无效。');
          savePublicSessions(state, input.public);
          onSharingChanged?.();
          result = { kind: 'session-sharing' } as const;
        } else if (kind === 'cell-limit') result = await cellWrites.writeLimit(input, verify);
        else if (kind === 'cell-add' || kind === 'cell-rotate-key' || kind === 'cell-server' || kind === 'cell-remove') {
          try { result = await cellWrites.changeConnection(input, verify, signal); }
          finally { onCellsChanged?.(); }
        } else throw new HttpError(400, '未提供可编辑的设置类型。');
        authorize();
        return result;
      } catch (error) {
        if (error instanceof PfRefusal) throw new HttpError(pfStatus(error), error.detail,
          { ...(input.kind !== 'cell-rotate-key' && { source: 'pf' }), ...(error.code && { code: error.code }) });
        throw error instanceof PfError ? httpErrorOf(error) : error;
      } finally { writing = false; }
    },
    async read(verify: () => void) {
      reading ??= read().finally(() => { reading = undefined; });
      const result = await reading;
      verify();
      return result;
    },
    modelReferences(provider: string, ids: readonly string[]) {
      const laneRoots = () => ready(() => pf.local('workflows', { cwd }, cli => cli.laneRoots(), { timeoutMs: readTimeoutMs }));
      return stationModelReferences({ laneRoots, file, spaces, configPath: path }, provider, ids);
    },
  };
}
