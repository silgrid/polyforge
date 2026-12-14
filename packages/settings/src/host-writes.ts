// host-writes.ts — the host config sections' write business the settings page drives (placement P7, from the
// station's settings service): the default fallback chain (tiers), the run capacity and the step timeouts, each a
// locked CAS write with its validation, followed by the caller's reload of every profile. Refusals are PfError
// (`HTTP-<status>`); the station's route maps them by code.

import { readCandidate } from '@polyforge/contract';
import { durationNanos, PfError } from '@polyforge/kernel';
import { ConfigConflict, hostResources, resolveHost, type ConfigFile, type HostConfig, type Patch } from './index.ts';

type Data = Record<string, unknown>;

export const capacityKeys = ['max_jobs', 'max_tasks', 'heavy_slots', 'heavy_load_threshold'] as const;
type CapacityKey = typeof capacityKeys[number];

/** A one-line JSON string of at most `max` runes, no control characters; undefined for anything else. */
export function text(value: unknown, max = 256): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value);
}

export function valueOrUndefined(value: unknown, max?: number): string | undefined {
  return text(value, max) ? value : undefined;
}

export function capacityFrom(host: HostConfig) {
  const { cpus, memoryMiB } = hostResources();
  const defaults = resolveHost({});
  return { cpus, memoryMiB, rows: capacityKeys.map(key => ({ key, value: host[key] ?? null, default: defaults[key] })) };
}

export function validCapacity(key: CapacityKey, value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && value > 0 && value <= 100_000 &&
    (key === 'heavy_load_threshold' || Number.isSafeInteger(value)));
}

export function validChain(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 40 && value.every(item => text(item) && !/\s/.test(item) && readCandidate(item).ok) && new Set(value).size === value.length;
}

export function validTimeout(key: string, value: unknown): value is string | null {
  if (value === null) return true;
  if (!text(value, 64)) return false;
  const ns = durationNanos(value);
  return ns !== null && ns !== 0n && (key === 'stall_window' || ns > 0n);
}

export function sameDuration(a: string | null, b: string | null) {
  return a === null || b === null ? a === b : durationNanos(a) === durationNanos(b);
}

/** The page's conflict: the section changed since it was read. */
export function conflict(message = '配置已变化，请刷新后重试。'): never {
  throw new PfError('HTTP-409', message);
}

/** The page's invalid-input refusal. */
export function invalid(message = '配置字段或值无效。'): never {
  throw new PfError('HTTP-400', message);
}

/** A locked section write: the CAS conflict, an unwritable file and a schema field path each their refusal. */
export async function save<T>(operation: () => Promise<T>) {
  try { return await operation(); }
  catch (error) {
    if (error instanceof ConfigConflict) conflict();
    if ((error as NodeJS.ErrnoException).code) throw new PfError('HTTP-503', '无法写入主机配置。');
    // A write error can include credentials. Only the schema field path belongs in the response.
    if (error instanceof Error && 'key' in error && typeof error.key === 'string' && error.key.startsWith('config.workspace.')) {
      invalid(`配置字段或值无效：${error.key}`);
    }
    invalid();
  }
}

/** The host section with its CAS; a read that fails or a caller not yet configured refuses 503. */
export function readHost(file: ConfigFile) {
  try { return file.read('host'); }
  catch { throw new PfError('HTTP-503', '无法读取主机配置。'); }
}

/** The outcome of one reload answer, by its key. */
export function outcome(doc: Data | undefined, key: string) {
  if (Array.isArray(doc?.outcomes)) return doc.outcomes.map((row: unknown) => row && typeof row === 'object' && !Array.isArray(row) ? row as Data : undefined).find(row => row?.key === key);
}

/**
 * The host writes the settings page drives. `reload` re-reads a profile's configuration in the engine and answers its
 * receipt; the station passes its in-process pf call.
 */
export function hostWrites(file: ConfigFile, reload: (profile: string) => Promise<Data | undefined>) {
  const profiles = () => new Set(['default', ...Object.keys(file.read().hub)]);

  async function applyHost(patch: Patch<HostConfig>, cas: string, title?: string, key?: string) {
    await save(() => file.update('host', patch, { cas }));
    const rows = [...profiles()];
    const results = await Promise.allSettled(rows.map(id => reload(id)));
    if (results.some(result => result.status === 'rejected')) conflict(`无法确认${title ?? '主机配置'}的写入结果，请刷新配置后核对。`);
    const main = results[0];
    if (key && main.status === 'fulfilled' && outcome(main.value, key)?.status !== 'applied') conflict(`${title}已写入，但无法确认已生效。`);
    return readHost(file).value;
  }

  return {
    /** `{kind: tier | host-capacity | host-timeout, …}` — the chain, the capacity keys, the two timeouts. */
    async writeHost(input: Data) {
      const { kind, key, value, expected, candidates } = input;
      const { value: host, cas } = readHost(file);
      if (kind === 'tier') {
        if (Object.keys(input).length !== 4 || input.id !== 'default' || !(expected === null || (validChain(expected) && expected.length)) ||
            !validChain(candidates) || JSON.stringify(expected) === JSON.stringify(candidates)) invalid('主机默认回退链的候选列表无效。');
        if (!candidates.length && !expected) invalid('主机默认回退链至少需要一个模型。');
        if (JSON.stringify(host.default_models?.length ? host.default_models : null) !== JSON.stringify(expected)) conflict('主机默认回退链已变化，请刷新后重试。');
        const after = await applyHost({ default_models: candidates.length ? candidates : null }, cas, '主机默认回退链', 'default_models');
        if (JSON.stringify(after.default_models ?? []) !== JSON.stringify(candidates)) conflict();
        return { kind: 'tier', tier: { id: 'default', name: 'default', candidates } } as const;
      }
      if (kind === 'host-capacity') {
        const known = capacityKeys.find(k => k === key);
        if (Object.keys(input).length !== 4 || !known || !validCapacity(known, value) || !validCapacity(known, expected) || value === expected) {
          invalid(key === 'heavy_load_threshold' ? '负载闸门须为正数。' : '运行容量须为正整数。');
        }
        if ((host[known] ?? null) !== expected) conflict('运行容量已变化，请刷新后重试。');
        const after = await applyHost({ [known]: value }, cas, '运行容量', known === 'max_jobs' ? 'host.max_jobs' : known);
        if ((after[known] ?? null) !== value) conflict();
        return { kind: 'host-capacity', capacity: capacityFrom(after) } as const;
      }
      if (Object.keys(input).length !== 4 || (key !== 'step_timeout' && key !== 'stall_window') || !validTimeout(key, value) || !validTimeout(key, expected)) {
        invalid(key === 'step_timeout' ? '单步超时须为正时长，例如 45m 或 1h30m。' : '停滞／空闲超时须为非零时长，例如 10m；负值关闭停滞检测。');
      }
      if (sameDuration(value, expected)) invalid('时长未变化，无需保存。');
      if (!sameDuration(host[key] ?? null, expected)) conflict('主机超时设置已变化，请刷新后重试。');
      const after = await applyHost({ [key]: value }, cas, '主机超时设置', key);
      if (!sameDuration(after[key] ?? null, value)) conflict();
      return { kind: 'host-timeout', key, value } as const;
    },
    /** `{kind: host, patch, cas}` — any host field the three writes above do not own. */
    async editHost(input: Data) {
      const { kind, cas, patch } = input;
      const keys = Object.keys(patch ?? {});
      if (Object.keys(input).length !== 3 || !text(cas) || typeof patch !== 'object' || patch === null || !keys.length ||
          keys.some(k => ['default_models', 'step_timeout', 'stall_window', ...capacityKeys].includes(k))) invalid();
      await applyHost(patch as Patch<HostConfig>, cas);
      return { kind: 'host' } as const;
    },
  };
}
