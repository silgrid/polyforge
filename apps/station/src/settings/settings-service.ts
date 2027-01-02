import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { hubNamePattern, LANE_AGENT_FILE, object as record, nameProviders, readCandidate, TICKET_LANE_FIELDS, type Catalog } from '@polyforge/contract';
import { failureReport, PfRefusal, pfStatus, readFailure, settled, type Pf } from '@polyforge/contract/host';
import { engineTextPrefix } from '@polyforge/execution';
import { cellSettings, cellsAddIssue, cellsFrom, configUnavailable, hubs } from '@polyforge/hub';
import { readRegistry, registryTimeoutMs } from '@polyforge/hub/host';
import { capacityFrom, configFile, conflict, defaultConfigPath, hostWrites, projectSettings, save, text, valueOrUndefined } from '@polyforge/settings';
import { readPi, readPublicSessions, savePublicSessions } from '@polyforge/settings/host';
import { versionJSON } from '@polyforge/host';
import { defaultHubFacts, defaultHubIdentity } from '@polyforge/hub/host';
import { PfError } from '@polyforge/kernel';
import { piCatalog } from '@polyforge/session';
import { workspaces } from '@polyforge/workspace';
import { parseAgent } from '@polyforge/workflow';
import { workflow } from '@polyforge/workflow/host';
import { httpErrorOf } from '../faces/http.ts';
import { HttpError, type Data } from '../http.ts';
import { post, reload } from './reload.ts';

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
    const data = record(JSON.parse(await readFile(join(homedir(), '.pi', 'agent', 'auth.json'), 'utf8')));
    if (!data) return;
    return Object.entries(data).flatMap(([provider, value]): PiAuthorization[] => {
      const entry = record(value);
      if (!entry || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(provider)) return [];
      const method = entry.type === 'api_key' ? 'api-key' : entry.type === 'oauth' ? 'oauth' : 'unknown';
      return [{ provider, method }];
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
  }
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

  async function editSection(input: Data) {
    const { kind, cas, id } = input;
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
      throw new HttpError(400, '配置字段或值无效。');
    }
    await reload(pf, cwd, profile).catch(() => conflict('配置已写入，但无法确认已生效。'));
    return { kind: 'hub' } as const;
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
        else if (kind === 'hub') result = await editSection(input);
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
    async modelReferences(provider: string, ids: readonly string[]) {
      try {
        const roots = await ready(() => pf.local('workflows', { cwd }, cli => cli.laneRoots(), { timeoutMs: readTimeoutMs }));
        if (!roots) return;
        const { lanes } = workflow({ ...roots, fields: TICKET_LANE_FIELDS });
        const installed = await Promise.all((await lanes.list()).filter(({ error }) => !error).map(async ({ name }) => {
          const { header, files } = await lanes.read(name);
          return { name, header, agent: parseAgent(files[LANE_AGENT_FILE]) };
        }));
        const chain = file.read('host').value.default_models;
        const pairs = new Map<string, { hub: string; project: string }>();
        for (const ws of spaces.list()) {
          for (const [project, { hub }] of Object.entries(ws.projects)) {
            pairs.set(`${hub}\0${project}`, { hub, project });
          }
        }
        const hubsByProject = new Map<string, Set<string>>();
        for (const { hub, project } of pairs.values()) {
          const set = hubsByProject.get(project) ?? new Set<string>();
          set.add(hub);
          hubsByProject.set(project, set);
        }
        const laneNames = installed.map(({ name }) => name);
        const projects = [...pairs.values()].map(({ hub, project }) => ({
          label: hubsByProject.get(project)!.size > 1 ? `${hub}/${project}` : project,
          settings: projectSettings(path, hub, project, laneNames),
        }));
        return new Map(ids.map(id => {
          const names = (list?: string[]) => list?.some(candidate => {
            const read = readCandidate(candidate, { strict: false });
            return read.ok && read.harness === 'pi' && (read.model === `${provider}/${id}` || read.model === id);
          });
          const references = new Map<string, { kind: 'chain' | 'workflow'; label: string }>();
          if (names(chain)) references.set('chain:主机默认回退链', { kind: 'chain', label: '主机默认回退链' });
          for (const { name, header, agent } of installed) {
            if (names(agent.models)) {
              const label = `Workflow ${name} · 启动智能体`;
              references.set(`wf:${label}`, { kind: 'workflow', label });
            }
            for (const project of projects) {
              const wf = project.settings.workflows?.[name];
              if (names(wf?.agent?.models)) {
                const label = `项目 ${project.label} · Workflow ${name} · 启动智能体`;
                references.set(`wf:${label}`, { kind: 'workflow', label });
              }
              for (const step of header.steps) {
                if (names(wf?.step?.[step.id]?.models)) {
                  const label = `项目 ${project.label} · Workflow ${name} · 步骤 ${step.id}`;
                  references.set(`wf:${label}`, { kind: 'workflow', label });
                }
              }
            }
          }
          return [id, [...references.values()]] as const;
        }));
      } catch { return undefined; }
    },
  };
}
