import { join } from 'node:path';
import { claudeEfforts, isCandidateHarness as isHarness, piEfforts, providerLabel, sameModel } from '@polyforge/contract';
import type { Catalog, Harness, HarnessPicks, ModelRef } from '@polyforge/contract';
import { allowAll, sameAccess, permissionChoice, permissionPresets, permissionRefusal, postedAccess, storedAccess,
  type Access, type Adapter } from '@polyforge/session/service';
import { loadSessionDefaults, saveSessionDefaults } from '@polyforge/settings/service';
import { PfError } from '@polyforge/kernel';
import { HttpError } from '../http.ts';

type AccessCapability = Awaited<ReturnType<NonNullable<Adapter['accessCapability']>>>;
const harnesses = ['pi', 'claude'] as const;
const fileName = 'session-defaults.json';
const nativeChoice = { value: '', label: '沿用原生默认值' };
const effortLabels: Readonly<Record<string, string>> = {
  off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高',
};
type Defaults = { requested?: HarnessPicks; access?: Access };
type SavedDefaults = Partial<Record<Harness, Defaults>>;
type Stored = { saved: SavedDefaults; damaged: boolean };
type Field = 'model' | 'effort';
type Capability = { catalog: Catalog | null; access: AccessCapability | undefined };
const permissionNote = '仅作为新会话的请求，以运行时实际生效为准。';

// Model values are opaque to the client. Pi IDs can repeat across providers.
function modelValue(model: ModelRef): string {
  return model.provider === undefined ? model.id : JSON.stringify([model.provider, model.id]);
}

function supportedEfforts(harness: Harness, catalog: Catalog | null, model = catalog?.defaultModel): string[] {
  const levels = model && catalog?.models.find(row => sameModel(row, model))?.efforts;
  return (harness === 'pi' ? piEfforts : claudeEfforts).filter(level => levels?.includes(level));
}

function readCatalog(adapter: Adapter, cwd: string): Promise<Catalog | null> {
  return Promise.resolve().then(() => adapter.catalog?.(cwd) ?? null).catch(() => null);
}

function unsupportedEffort() {
  return new PfError('HTTP-409', '主机未报告当前模型支持此 Effort。');
}

function validateRuntimeEfforts(adapters: Record<Harness, Adapter>): Record<Harness, Adapter> {
  const { pi, claude } = adapters;
  return {
    pi: {
      ...pi,
      async start(input) {
        const { model, effort } = input.requested ?? {};
        if (!effort) return pi.start(input);
        // A native resume can select a transcript model instead of the catalog default.
        const runtime = await pi.start({ ...input, requested: model ? { model } : undefined });
        try {
          if (!runtime.configure) throw unsupportedEffort();
          // Pi refreshes its active model and supported levels after an options request.
          if (!runtime.options?.().efforts) await runtime.configure({});
          if (!piEfforts.includes(effort) || !runtime.options?.().efforts?.includes(effort)) throw unsupportedEffort();
          input.authorizePermissionApplication?.();
          await runtime.configure({ effort });
          return runtime;
        } catch (error) {
          runtime.close();
          throw error;
        }
      },
    },
    claude: {
      ...claude,
      async start(input) {
        const { model, effort } = input.requested ?? {};
        if (!effort) return claude.start(input);
        const catalog = await readCatalog(claude, input.cwd);
        const effectiveModel = model ?? catalog?.defaultModel;
        if (!effectiveModel || !supportedEfforts('claude', catalog, effectiveModel).includes(effort)) throw unsupportedEffort();
        input.authorizePermissionApplication?.();
        // Claude takes Effort at launch. Bind it to the verified model.
        return claude.start(model ? input : { ...input, requested: { model: effectiveModel, effort } });
      },
    },
  };
}

function project(harness: Harness, defaults: Defaults | undefined, { catalog, access }: Capability,
  piGatewayNames: ReadonlyMap<string, string>) {
  const selected = defaults?.requested?.model;
  const effort = defaults?.requested?.effort;
  const nativeModel = catalog?.models.find(row => sameModel(row, catalog.defaultModel));
  const modelLabel = ({ name, id, provider }: ModelRef & { name?: string }) => {
    const suffix = (harness === 'pi' ? providerLabel(provider, piGatewayNames) : undefined) ?? provider;
    return `${name ?? id}${suffix ? ` · ${suffix}` : ''}`;
  };
  const models = new Map((catalog?.models ?? []).map(row => [modelValue(row), { value: modelValue(row), label: modelLabel(row) }]));
  const model = selected ? modelValue(selected) : '';
  if (selected && !models.has(model)) models.set(model, { value: model, label: `${modelLabel(selected)}（已保存，目录未报告）` });
  const modelOptions = models.size ? [
    { ...nativeChoice, label: nativeModel ? `沿用原生默认值 · ${modelLabel(nativeModel)}` : nativeChoice.label }, ...models.values(),
  ] : [];
  const efforts = supportedEfforts(harness, catalog, selected);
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

function changeDefaults(harness: Harness, field: Field, value: string, before: Defaults | undefined, { catalog }: Capability): Defaults {
  const requested = { ...before?.requested };
  const access = before?.access;
  if (field === 'model') {
    const model = value ? catalog?.models.find(row => modelValue(row) === value) : undefined;
    if (value && !model) throw new HttpError(409, '主机的模型目录未报告此模型。');
    if (model) requested.model = { id: model.id, ...(model.provider ? { provider: model.provider } : {}) };
    else delete requested.model;
    if (requested.effort && !supportedEfforts(harness, catalog, requested.model).includes(requested.effort)) delete requested.effort;
  } else {
    if (value && !supportedEfforts(harness, catalog, requested.model).includes(value)) throw unsupportedEffort();
    if (value) requested.effort = value;
    else delete requested.effort;
  }
  return { requested: Object.keys(requested).length ? requested : undefined, ...(access ? { access } : {}) };
}

export function createSessionDefaults({ state, cwd, adapters, readPiGatewayNames }: {
  state: string;
  cwd: string;
  adapters: Record<Harness, Adapter>;
  readPiGatewayNames?: () => ReadonlyMap<string, string>;
}) {
  const path = join(state, fileName);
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
    return { harnessDefaults: harnesses.map((harness, i) => project(harness, saved[harness], caps[i], piGatewayNames)) };
  }
  // A damaged file is reported once, not on each new session, until a read finds the file whole again.
  let reported = false;
  function current(): Stored {
    const { saved: rows, damaged } = loadSessionDefaults(state);
    const saved: SavedDefaults = {};
    for (const harness of harnesses) {
      const row = rows[harness];
      if (!row) continue;
      const point = storedAccess(row.access);
      saved[harness] = { requested: row.requested, ...(point && !sameAccess(point, allowAll) ? { access: point } : {}) };
    }
    const stored = { saved, damaged };
    if (stored.damaged && !reported) {
      process.stderr.write(`Skipped unreadable session defaults in ${path}; the next save moves the file aside.\n`);
    }
    reported = stored.damaged;
    return stored;
  }
  return {
    adapters: validateRuntimeEfforts(adapters),
    async read(verify: () => void) {
      verify();
      const { saved } = current();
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
          typeof value !== 'string' || value.length > 2048)) throw new HttpError(400, '会话默认值请求无效。');
      if (!isHarness(harness)) throw new HttpError(400, '会话默认值请求无效。');
      verify();
      const result = writing.then(async () => {
        const { saved, damaged } = current();
        const caps = await capabilities(saved);
        verify();
        const index = harnesses.indexOf(harness);
        let next: Defaults;
        if (point) {
          const refusal = permissionRefusal(point, caps[index].access);
          if (refusal) throw new HttpError(409, refusal);
          const { access: _old, ...rest } = saved[harness] ?? {};
          next = { ...rest, ...(sameAccess(point, allowAll) ? {} : { access: point }) };
        } else {
          next = changeDefaults(harness, field as Field, value as string, saved[harness], caps[index]);
        }
        if (field === 'model' && next.access && adapters[harness].accessCapability) {
          const access = await permissionFor(harness, next.requested);
          verify();
          const refusal = permissionRefusal(next.access, access);
          if (refusal) throw new HttpError(409, refusal);
          caps[index] = { ...caps[index], access };
        }
        saved[harness] = next;
        saveSessionDefaults(state, saved, damaged);
        return { ...snapshot(saved, caps), saved: point ? { harness, access: next.access ?? allowAll } : { harness, field, value } };
      });
      writing = result.then(() => {}, () => {});
      return result;
    },
    initialOptions(harness: Harness): Defaults | undefined {
      return current().saved[harness];
    },
  };
}
