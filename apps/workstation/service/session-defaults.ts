import { join } from 'node:path';
import { claudeEfforts, piEfforts, providerLabel, readPicks, sameModel } from '@polyforge/shared';
import type { Catalog, HarnessPicks, ModelRef } from '@polyforge/shared';
import type { Adapter } from './adapters/types.ts';
import { HttpError, record } from './http.ts';
import type { Data } from './http.ts';
import { allowAll, normalize, sameAccess } from '@polyforge/harness/access';
import type { Access } from '@polyforge/harness/access';
import { accessFromProfile, isPermissionProfile, profileCapability, rollbackProfile, storedAccess } from './permissions.ts';
import type { PermissionProfile } from './permissions.ts';
import { moveAside, readSmallFile, writeFileAtomic } from './state-file.ts';
import { isHarness } from './store.ts';
import type { Harness, SessionInitialOptions } from './store.ts';

const harnesses = ['pi', 'claude'] as const;
const fileName = 'session-defaults.json';
const readFailure = '无法读取主机的会话默认值。';
const saveFailure = '无法保存主机的会话默认值。';
const nativeChoice = { value: '', label: '沿用原生默认值' };
const effortLabels: Readonly<Record<string, string>> = {
  off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高',
};
const permissionLabels: Record<PermissionProfile, string> = { confirm: '按需确认', workspace: '项目内授权', 'read-only': '只读' };
type Defaults = { requested?: HarnessPicks; access?: Access };
type SavedDefaults = Partial<Record<Harness, Defaults>>;
type Stored = { saved: SavedDefaults; damaged: boolean };
type Field = 'model' | 'effort' | 'permission';
type Capability = { catalog: Catalog | null; permissions: readonly PermissionProfile[]; permissionReason?: string };

// Model values are opaque to the client. Pi IDs can repeat across providers.
function modelValue(model: ModelRef): string {
  return model.provider === undefined ? model.id : JSON.stringify([model.provider, model.id]);
}

/** A stored point: undefined when absent, null when it does not read. */
function readAccess(value: unknown): Access | undefined | null {
  if (value === undefined) return undefined;
  try { return normalize(value); }
  catch { return null; }
}

/**
 * The file's bytes: each harness's row with its point and, beside it, the dev.30 profile that rolls back to the same
 * or stricter (permissions.ts T2). Transitional: the `permissionProfile` key goes when v0.3.0 (the release) ships.
 */
function defaultsFile(saved: SavedDefaults): string {
  const rows = Object.fromEntries(harnesses.flatMap(harness => {
    const row = saved[harness];
    return row ? [[harness, { ...row, permissionProfile: rollbackProfile(harness, row.access) }]] : [];
  }));
  return `${JSON.stringify(rows, null, 2)}\n`;
}

// A file that is not valid as a whole is still read harness by harness: a row this version cannot read (one a newer
// version wrote, say) counts as absent, and `damaged` asks the next write to move the file aside instead of overwriting it.
function load(path: string): Stored {
  const file = readSmallFile(path, 16 * 1024);
  if (file.kind === 'missing') return { saved: {}, damaged: false };
  if (file.kind === 'unopenable' || file.kind === 'not-file') throw new HttpError(503, readFailure);
  let data: Data | undefined;
  if (file.kind === 'file') {
    try { data = record(JSON.parse(file.bytes.toString('utf8'))); }
    catch { /* unreadable JSON */ }
  }
  if (!data) return { saved: {}, damaged: true };
  const saved: SavedDefaults = {};
  let damaged = false;
  for (const harness of harnesses) {
    if (!Object.hasOwn(data, harness)) continue;
    const row = record(data[harness]);
    const requested = row?.requested === undefined ? undefined : readPicks(row.requested, harness === 'pi');
    const access = readAccess(row?.access);
    if (!row || (row.requested !== undefined && !requested) || access === null ||
        (row.permissionProfile !== undefined && !isPermissionProfile(row.permissionProfile))) damaged = true;
    else {
      // The point, or the one a dev.30 rollback left in the profile (permissions.ts T3).
      const point = storedAccess(harness, access, row.permissionProfile as PermissionProfile | undefined);
      saved[harness] = { requested, ...(point && !sameAccess(point, allowAll) ? { access: point } : {}) };
    }
  }
  return { saved, damaged };
}

/** The model saved as a harness's new-session default, if any. Throws when the defaults file cannot be read at all. */
export function savedDefaultModel(state: string, harness: Harness): ModelRef | undefined {
  return load(join(state, fileName)).saved[harness]?.requested?.model;
}

function supportedEfforts(harness: Harness, catalog: Catalog | null, model = catalog?.defaultModel): string[] {
  const levels = model && catalog?.models.find(row => sameModel(row, model))?.efforts;
  return (harness === 'pi' ? piEfforts : claudeEfforts).filter(level => levels?.includes(level));
}

function readCatalog(adapter: Adapter, cwd: string): Promise<Catalog | null> {
  return Promise.resolve().then(() => adapter.catalog?.(cwd) ?? null).catch(() => null);
}

function unsupportedEffort() {
  return new HttpError(409, '主机未报告当前模型支持此 Effort。');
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

function project(harness: Harness, defaults: Defaults | undefined, { catalog, permissions, permissionReason }: Capability,
  piGatewayNames: ReadonlyMap<string, string>) {
  const selected = defaults?.requested?.model;
  const effort = defaults?.requested?.effort;
  const permission = rollbackProfile(harness, defaults?.access);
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
  const permissionOptions: { value: string; label: string }[] = permissions.map(value => ({ value, label: permissionLabels[value] }));
  if (permission && !permissions.includes(permission)) {
    permissionOptions.push({ value: permission, label: `${permissionLabels[permission]}（已保存，当前不可用）` });
  }
  if (permissionOptions.length) permissionOptions.unshift(nativeChoice);
  return {
    harness, model, modelOptions, effort: effort ?? '', effortOptions, permission: permission ?? '', permissionOptions,
    effortDescription: staleEffort ? '当前模型可能不支持已保存的 Effort，请更改或清除。'
      : efforts.length ? '仅作为新会话的请求，以运行时实际生效为准。'
      // Claude Code's catalog names no default model: with 沿用原生默认值 nothing says which levels the session gets.
      : !catalog ? '无法读取模型目录。' : !selected && !nativeModel ? '默认模型为「沿用原生默认值」时无法确定可选档位；在上方选定一个模型后即可设置。'
      : '目录未报告当前模型的可用 Effort。',
    permissionDescription: permissions.length ? '仅作为新会话的请求，以运行时实际生效为准。'
      : permissionReason ?? '运行时未报告可选的权限档。',
  };
}

function changeDefaults(harness: Harness, field: Field, value: string, before: Defaults | undefined, { catalog, permissions, permissionReason }: Capability): Defaults {
  const requested = { ...before?.requested };
  let access = before?.access;
  if (field === 'model') {
    const model = value ? catalog?.models.find(row => modelValue(row) === value) : undefined;
    if (value && !model) throw new HttpError(409, '主机的模型目录未报告此模型。');
    if (model) requested.model = { id: model.id, ...(model.provider ? { provider: model.provider } : {}) };
    else delete requested.model;
    if (requested.effort && !supportedEfforts(harness, catalog, requested.model).includes(requested.effort)) delete requested.effort;
  } else if (field === 'effort') {
    if (value && !supportedEfforts(harness, catalog, requested.model).includes(value)) throw unsupportedEffort();
    if (value) requested.effort = value;
    else delete requested.effort;
  } else {
    if (value && (!isPermissionProfile(value) || !permissions.includes(value))) {
      throw new HttpError(409, permissionReason ?? '运行时未报告此权限档。');
    }
    access = accessFromProfile(harness, isPermissionProfile(value) ? value : undefined);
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
  async function permissionFor(harness: Harness, requested?: HarnessPicks) {
    const adapter = adapters[harness];
    try {
      const capability = await adapter.accessCapability?.(cwd, requested);
      return capability ? profileCapability(harness, capability) : { profiles: [], reason: undefined };
    } catch { return { profiles: [], reason: undefined }; }
  }
  function capabilities(saved: SavedDefaults) {
    return Promise.all(harnesses.map(async harness => {
      const [catalog, permission] = await Promise.all([
        readCatalog(adapters[harness], cwd),
        permissionFor(harness, saved[harness]?.requested),
      ]);
      return { catalog, permissions: permission.profiles, permissionReason: permission.reason };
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
    const stored = load(path);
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
    async write(input: Record<string, unknown>, verify: () => void) {
      const { harness, field, value } = input;
      if (Object.keys(input).length !== 3 || !isHarness(harness) || (field !== 'model' && field !== 'effort' && field !== 'permission') ||
          typeof value !== 'string' || value.length > 2048) throw new HttpError(400, '会话默认值请求无效。');
      verify();
      const result = writing.then(async () => {
        const { saved, damaged } = current();
        const caps = await capabilities(saved);
        verify();
        const index = harnesses.indexOf(harness);
        const next = changeDefaults(harness, field, value, saved[harness], caps[index]);
        if (field === 'model' && adapters[harness].accessCapability) {
          const permission = await permissionFor(harness, next.requested);
          verify();
          const profile = rollbackProfile(harness, next.access);
          if (profile && !permission.profiles.includes(profile)) {
            throw new HttpError(409, permission.reason ?? '此模型与已保存的权限档不兼容。');
          }
          caps[index] = { ...caps[index], permissions: permission.profiles, permissionReason: permission.reason };
        }
        saved[harness] = next;
        try {
          // Keep the damaged bytes for inspection; the readable rows carry over into the new file.
          if (damaged) moveAside(path);
          writeFileAtomic(path, defaultsFile(saved));
        } catch { throw new HttpError(503, saveFailure); }
        return { ...snapshot(saved, caps), saved: { harness, field, value } };
      });
      writing = result.then(() => {}, () => {});
      return result;
    },
    initialOptions(harness: Harness): SessionInitialOptions | undefined {
      return current().saved[harness];
    },
  };
}
