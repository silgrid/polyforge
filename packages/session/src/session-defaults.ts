// session-defaults.ts — the 设置 → 会话 defaults service: each harness's new-session model, effort and permission
// point, read from and written to the settings package's session-defaults file, projected for the settings page.
// HttpError became PfError when this moved from the station (placement P7): the route maps by code.

import { candidateHarnesses, harnessFacts, isCandidateHarness as isHarness, providerLabel, sameModel } from '@polyforge/contract';
import type { Catalog, Harness, HarnessPicks, ModelRef } from '@polyforge/contract';
import { loadSessionDefaults, saveSessionDefaults } from '@polyforge/settings/service';
import { PfError } from '@polyforge/kernel';
import { allowAll, sameAccess } from './access/index.ts';
import type { Access } from './access/index.ts';
import { permissionChoice, permissionPresets, permissionRefusal, postedAccess, storedAccess } from './permissions.ts';
import type { Adapter } from './adapters/types.ts';
import type { HarnessFactsTable } from './harness/registry.ts';

type AccessCapability = Awaited<ReturnType<NonNullable<Adapter['accessCapability']>>>;
const harnesses = candidateHarnesses;
const nativeChoice = { value: '', label: '沿用原生默认值' };
const effortLabels: Readonly<Record<string, string>> = {
  off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高',
};
type Defaults = { requested?: HarnessPicks; access?: Access };
type SavedDefaults = Partial<Record<Harness, Defaults>>;
type Field = 'model' | 'effort';
type Capability = { catalog: Catalog | null; access: AccessCapability | undefined };
const permissionNote = '仅作为新会话的请求，以运行时实际生效为准。';

// Model values are opaque to the client. Pi IDs can repeat across providers.
function modelValue(model: ModelRef): string {
  return model.provider === undefined ? model.id : JSON.stringify([model.provider, model.id]);
}

function supportedEfforts(harness: Harness, catalog: Catalog | null, model = catalog?.defaultModel,
  facts: HarnessFactsTable = harnessFacts): string[] {
  const levels = model && catalog?.models.find(row => sameModel(row, model))?.efforts;
  return [...facts[harness].efforts].filter(level => levels?.includes(level));
}

function readCatalog(adapter: Adapter, cwd: string): Promise<Catalog | null> {
  return Promise.resolve().then(() => adapter.catalog?.(cwd) ?? null).catch(() => null);
}

function unsupportedEffort() {
  return new PfError('HTTP-409', '主机未报告当前模型支持此 Effort。');
}

function wrapEffort(harness: Harness, adapter: Adapter, facts: HarnessFactsTable): Adapter {
  const timing = facts[harness].model.effortTiming;
  switch (timing) {
    case 'runtime':
      return {
        ...adapter,
        async start(input) {
          const { model, effort } = input.requested ?? {};
          if (!effort) return adapter.start(input);
          // A native resume can select a transcript model instead of the catalog default.
          const runtime = await adapter.start({ ...input, requested: model ? { model } : undefined });
          try {
            if (!runtime.configure) throw unsupportedEffort();
            // The runtime refreshes its active model and supported levels after an options request.
            if (!runtime.options?.().efforts) await runtime.configure({});
            if (!facts[harness].efforts.includes(effort) || !runtime.options?.().efforts?.includes(effort)) throw unsupportedEffort();
            input.authorizePermissionApplication?.();
            await runtime.configure({ effort });
            return runtime;
          } catch (error) {
            runtime.close();
            throw error;
          }
        },
      };
    case 'catalog':
      return {
        ...adapter,
        async start(input) {
          const { model, effort } = input.requested ?? {};
          if (!effort) return adapter.start(input);
          const catalog = await readCatalog(adapter, input.cwd);
          const effectiveModel = model ?? catalog?.defaultModel;
          if (!effectiveModel || !supportedEfforts(harness, catalog, effectiveModel, facts).includes(effort)) throw unsupportedEffort();
          input.authorizePermissionApplication?.();
          // This harness takes Effort at launch. Bind it to the verified model.
          return adapter.start(model ? input : { ...input, requested: { model: effectiveModel, effort } });
        },
      };
    default: {
      const unhandled: never = timing;
      throw new Error(`Unhandled effort timing: ${String(unhandled)}`);
    }
  }
}

function validateRuntimeEfforts(adapters: Record<Harness, Adapter>, facts: HarnessFactsTable): Record<Harness, Adapter> {
  const out = {} as Record<Harness, Adapter>;
  for (const harness of harnesses) out[harness] = wrapEffort(harness, adapters[harness], facts);
  return out;
}

function project(harness: Harness, defaults: Defaults | undefined, { catalog, access }: Capability,
  piGatewayNames: ReadonlyMap<string, string>, facts: HarnessFactsTable) {
  const selected = defaults?.requested?.model;
  const effort = defaults?.requested?.effort;
  const nativeModel = catalog?.models.find(row => sameModel(row, catalog.defaultModel));
  const modelLabel = ({ name, id, provider }: ModelRef & { name?: string }) => {
    const suffix = (facts[harness].model.requiresProvider ? providerLabel(provider, piGatewayNames) : undefined) ?? provider;
    return `${name ?? id}${suffix ? ` · ${suffix}` : ''}`;
  };
  const models = new Map((catalog?.models ?? []).map(row => [modelValue(row), { value: modelValue(row), label: modelLabel(row) }]));
  const model = selected ? modelValue(selected) : '';
  if (selected && !models.has(model)) models.set(model, { value: model, label: `${modelLabel(selected)}（已保存，目录未报告）` });
  const modelOptions = models.size ? [
    { ...nativeChoice, label: nativeModel ? `沿用原生默认值 · ${modelLabel(nativeModel)}` : nativeChoice.label }, ...models.values(),
  ] : [];
  const efforts = supportedEfforts(harness, catalog, selected, facts);
  const staleEffort = effort !== undefined && !efforts.includes(effort);
  const effortOptions = efforts.map(value => ({ value, label: effortLabels[value] ?? value }));
  if (effort && staleEffort) {
    effortOptions.push({ value: effort, label: `${effortLabels[effort] ?? effort}（已保存，当前不可用）` });
  }
  if (effortOptions.length) effortOptions.unshift(nativeChoice);
  // The same preset table as a session's chip (host.ts), for the point a new session of this harness requests.
  const requested = defaults?.access ?? allowAll;
  const refusal = permissionRefusal(requested, access);
  return {
    harness, model, modelOptions, effort: effort ?? '', effortOptions,
    permission: {
      requested: permissionChoice(harness, requested), presets: permissionPresets(harness, access),
      description: refusal ? `已保存的权限当前不可用：${refusal}` : permissionNote,
    },
    effortDescription: staleEffort ? '当前模型可能不支持已保存的 Effort，请更改或清除。'
      : efforts.length ? '仅作为新会话的请求，以运行时实际生效为准。'
      // Claude Code's catalog names no default model: with 沿用原生默认值 nothing says which levels the session gets.
      : !catalog ? '无法读取模型目录。' : !selected && !nativeModel ? '默认模型为「沿用原生默认值」时无法确定可选档位；在上方选定一个模型后即可设置。'
      : '目录未报告当前模型的可用 Effort。',
  };
}

function changeDefaults(harness: Harness, field: Field, value: string, before: Defaults | undefined, { catalog }: Capability,
  facts: HarnessFactsTable): Defaults {
  const requested = { ...before?.requested };
  const access = before?.access;
  if (field === 'model') {
    const model = value ? catalog?.models.find(row => modelValue(row) === value) : undefined;
    if (value && !model) throw new PfError('HTTP-409', '主机的模型目录未报告此模型。');
    if (model) requested.model = { id: model.id, ...(model.provider ? { provider: model.provider } : {}) };
    else delete requested.model;
    if (requested.effort && !supportedEfforts(harness, catalog, requested.model, facts).includes(requested.effort)) delete requested.effort;
  } else {
    if (value && !supportedEfforts(harness, catalog, requested.model, facts).includes(value)) throw unsupportedEffort();
    if (value) requested.effort = value;
    else delete requested.effort;
  }
  return { requested: Object.keys(requested).length ? requested : undefined, ...(access ? { access } : {}) };
}

const unavailableAdapter: Adapter = { available: async () => false,
  start: async () => { throw new PfError('', 'Harness adapter is unavailable.'); } };

export function createSessionDefaults({ state, cwd, adapters: given, readPiGatewayNames, facts }: {
  state: string;
  cwd: string;
  adapters: Partial<Record<Harness, Adapter>> & { pi: Adapter; claude: Adapter };
  readPiGatewayNames?: () => ReadonlyMap<string, string>;
  /** Test-injected harness facts table; the production table is the closed set from @polyforge/contract. */
  facts?: HarnessFactsTable;
}) {
  const factsTable = facts ?? harnessFacts;
  const adapters = Object.fromEntries(harnesses.map(harness => [harness, given[harness] ?? unavailableAdapter])) as Record<Harness, Adapter>;
  let writing = Promise.resolve();
  async function permissionFor(harness: Harness, requested?: HarnessPicks): Promise<AccessCapability | undefined> {
    try { return await adapters[harness].accessCapability?.(cwd, requested); }
    catch { return undefined; }
  }
  function capabilities(saved: SavedDefaults) {
    return Promise.all(harnesses.map(async harness => {
      const [catalog, access] = await Promise.all([
        readCatalog(adapters[harness], cwd),
        permissionFor(harness, saved[harness]?.requested),
      ]);
      return { catalog, access };
    }));
  }
  function snapshot(saved: SavedDefaults, caps: Capability[]) {
    let piGatewayNames: ReadonlyMap<string, string> = new Map();
    try { piGatewayNames = readPiGatewayNames?.() ?? piGatewayNames; }
    catch { /* Connection metadata is optional for the defaults API. */ }
    return { harnessDefaults: harnesses.map((harness, i) => project(harness, saved[harness], caps[i], piGatewayNames, factsTable)) };
  }
  // A file this version cannot read reads as empty here (the settings model's own rule); the next save replaces it.
  function current(): SavedDefaults {
    const rows = loadSessionDefaults(state);
    const saved: SavedDefaults = {};
    for (const harness of harnesses) {
      const row = rows[harness];
      if (!row) continue;
      const point = storedAccess(row.access);
      saved[harness] = { requested: row.requested, ...(point && !sameAccess(point, allowAll) ? { access: point } : {}) };
    }
    return saved;
  }
  return {
    adapters: validateRuntimeEfforts(adapters, factsTable),
    async read(verify: () => void) {
      verify();
      const saved = current();
      const caps = await capabilities(saved);
      verify();
      return snapshot(saved, caps);
    },
    /**
     * `{harness, field: 'model' | 'effort', value}`, or `{harness, access: <point> | null}` for the new-session point
     * (null: 全部放行). Only the host login cookie reaches the route (station.ts); a step agent holds none.
     */
    async write(input: Record<string, unknown>, verify: () => void) {
      const { harness, field, value } = input;
      const point = isHarness(harness) && Object.hasOwn(input, 'access') ? postedAccess(input, ['harness', 'access']) : undefined;
      if (!point && (Object.keys(input).length !== 3 || !isHarness(harness) || (field !== 'model' && field !== 'effort') ||
          typeof value !== 'string' || value.length > 2048)) throw new PfError('HTTP-400', '会话默认值请求无效。');
      if (!isHarness(harness)) throw new PfError('HTTP-400', '会话默认值请求无效。');
      verify();
      const result = writing.then(async () => {
        const saved = current();
        const caps = await capabilities(saved);
        verify();
        const index = harnesses.indexOf(harness);
        let next: Defaults;
        if (point) {
          const refusal = permissionRefusal(point, caps[index].access);
          if (refusal) throw new PfError('HTTP-409', refusal);
          const { access: _old, ...rest } = saved[harness] ?? {};
          next = { ...rest, ...(sameAccess(point, allowAll) ? {} : { access: point }) };
        } else {
          next = changeDefaults(harness, field as Field, value as string, saved[harness], caps[index], factsTable);
        }
        if (field === 'model' && next.access && adapters[harness].accessCapability) {
          const access = await permissionFor(harness, next.requested);
          verify();
          const refusal = permissionRefusal(next.access, access);
          if (refusal) throw new PfError('HTTP-409', refusal);
          caps[index] = { ...caps[index], access };
        }
        saved[harness] = next;
        saveSessionDefaults(state, saved);
        return { ...snapshot(saved, caps), saved: point ? { harness, access: next.access ?? allowAll } : { harness, field, value } };
      });
      writing = result.then(() => {}, () => {});
      return result;
    },
    initialOptions(harness: Harness): Defaults | undefined {
      return current()[harness];
    },
  };
}
