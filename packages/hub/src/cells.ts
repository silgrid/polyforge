import { isIP } from 'node:net';
import { hubNamePattern as profileName, type HubState } from '@polyforge/contract';
import { record, type Data } from './service/accounts.ts';
import { jsonOf, wireDoc } from '@polyforge/contract/host';
import type { CallContexts, Pf, PfCallOptions } from '@polyforge/contract/host';

export { projectsGet, projectsList } from './verbs/admin/ops.ts';
export { resolvePath } from './config/cellcfg.ts';

// The Host and Cell files as the settings, projects, workspaces and built-in AIHub faces read and write them through
// the station's pf: the Cell registry (`cell list`: GET /profiles), one Cell's or the Host's configuration (`config
// list`) and a configuration write (`config set|unset`). Opening Settings asks each read at once: a read asked for
// while the same one runs shares it, so the page makes one pf call per read instead of one per route. A read that
// starts after it ended runs anew, and a `fresh` one (the check before a write) never shares an older one: it starts
// its own, which later readers share. Each read answers its JSON document or rejects with pf's PfRefusal.

const hubStates: ReadonlySet<string> = new Set<HubState>(['serving', 'degraded', 'invalid', 'removed', 'pending']);
/** The time limit of a shared read: pf answers both from its own files and the engine in this process. */
export const registryTimeoutMs = 10_000;
type ConfigWriteInput = { set: boolean; key: string; value?: string; workspace?: string; expectHash?: string };
type HubConfigCalls = {
  reads: Map<string, Promise<Data>>;
  registry(cli: CallContexts['local']): Promise<unknown>;
  list(cli: CallContexts['local'], host: boolean): Promise<unknown>;
  write(cli: CallContexts['local'], host: boolean, input: ConfigWriteInput): Promise<unknown>;
};

declare module '@polyforge/contract/host' {
  interface Pf { hubConfigCalls?: HubConfigCalls }
}

/** The station supplies its own file access and offline registry, scoped to its Pf environment. */
export function bindHubConfig<Scope, Result>(pf: Pf, ops: {
  hubList(ctx: CallContexts['hub'], input: Record<string, never>): Promise<Uint8Array | null>;
  localRegistry(reason: string): string;
  configScope(cli: CallContexts['local'], selected: { host?: boolean }): Promise<Scope>;
  configList(cli: CallContexts['local'], scope: Scope): unknown;
  configWrite(cli: CallContexts['local'], scope: Scope, input: ConfigWriteInput): Promise<Result | null>;
  configWriteDoc(result: Result): unknown;
}): Pf {
  pf.hubConfigCalls = {
    reads: new Map(),
    async registry(cli) {
      const down = pf.engineDown();
      if (down !== undefined) return JSON.parse(ops.localRegistry(down));
      // Only the application build sees the concrete local call context.
      const local = cli as { hostContext(): CallContexts['hub'] };
      return jsonOf(await ops.hubList(local.hostContext(), {}));
    },
    async list(cli, host) {
      return wireDoc(ops.configList(cli, await ops.configScope(cli, host ? { host } : {})));
    },
    async write(cli, host, input) {
      const result = await ops.configWrite(cli, await ops.configScope(cli, { host }), input);
      return result ? wireDoc(ops.configWriteDoc(result)) : {};
    },
  };
  return pf;
}

function calls(pf: Pf): HubConfigCalls {
  if (!pf.hubConfigCalls) throw new Error('hub configuration is not assembled');
  return pf.hubConfigCalls;
}

function shared(pf: Pf, key: unknown[], fresh: boolean, read: () => Promise<unknown>): Promise<Data> {
  const mine = calls(pf).reads;
  const id = JSON.stringify(key);
  const running = fresh ? undefined : mine.get(id);
  if (running) return running;
  const started = read().then(value => record(value) ?? {});
  mine.set(id, started);
  void started.finally(() => { if (mine.get(id) === started) mine.delete(id); }).catch(() => {});
  return started;
}

/**
 * The Cell registry (cli.ProfilesResponse) in `cwd`; while no engine runs, as the Host and Cell files say it
 * (engine-state.ts localRegistry), so Settings can read and fix them.
 */
export function readRegistry(pf: Pf, cwd: string, fresh = false): Promise<Data> {
  return shared(pf, [cwd, 'cell list'], fresh, () => pf.local('cell list', { cwd }, calls(pf).registry, { timeoutMs: registryTimeoutMs }));
}

/** One Cell's configuration (`config list` of its file) in `cwd`. */
export function readHubConfig(pf: Pf, cwd: string, profile: string, fresh = false): Promise<Data> {
  return shared(pf, [cwd, 'config list', profile], fresh, () => pf.local('config list', { profile, cwd },
    cli => calls(pf).list(cli, false), { timeoutMs: registryTimeoutMs }));
}

/** The Host scope's configuration (`config list --host`: cli.toml's Host-only keys) in `cwd`. */
export function readHostConfig(pf: Pf, cwd: string, fresh = false): Promise<Data> {
  return shared(pf, [cwd, 'config list --host'], fresh, () => pf.local('config list', { cwd },
    cli => calls(pf).list(cli, true), { timeoutMs: registryTimeoutMs }));
}

/**
 * One configuration write in `cwd`: the Host scope (`host`), or the file of the Cell `profile` (a workspace's init
 * included, see workspaces.ts). Answers the write's --json document: the station's reload outcomes, `not-running` while
 * no engine runs; {} for a workspace step key, whose write reports nothing.
 */
export async function writeConfig(pf: Pf, at: { host: true; cwd: string } | { profile: string; cwd: string }, input: ConfigWriteInput,
  options: PfCallOptions = {}): Promise<Data> {
  const host = 'host' in at;
  const written = await pf.local(input.set ? 'config set' : 'config unset', { ...(host ? {} : { profile: at.profile }), cwd: at.cwd },
    cli => calls(pf).write(cli, host, input), options);
  return record(written) ?? {};
}

/** A count pf reports: a non-negative safe integer. */
export function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * The registry's rows with a valid Cell name seen once and a known state, `row` the whole entry; undefined when `doc`
 * lists no Cells. Other rows are left out: a reader that needs every row compares the counts.
 */
export function hubRows(doc: Data | undefined): { profile: string; state: HubState; row: Data }[] | undefined {
  if (!Array.isArray(doc?.profiles)) return;
  const seen = new Set<string>();
  return doc.profiles.flatMap(raw => {
    const row = record(raw);
    const profile = row?.profile;
    const state = row?.state;
    if (!row || typeof profile !== 'string' || !profileName.test(profile) || seen.has(profile) || typeof state !== 'string' ||
        !hubStates.has(state)) return [];
    seen.add(profile);
    return [{ profile, state: state as HubState, row }];
  });
}

/** A Cell file's hash as `pf config list` reports it, `absent` when there is no file; undefined when not reported. */
export function fileHash(doc: Data | undefined): string | undefined {
  const file = record(doc?.file);
  if (file?.exists === false) return 'absent';
  if (file?.exists === true && typeof file.sha256 === 'string' && /^[a-f0-9]{64}$/.test(file.sha256)) return file.sha256;
}

/** A registry server as a URL reads it: pf prints an IPv6 host without brackets (and always with a port). */
export function serverUrl(server: string): string {
  const ipv6 = /^(https?:\/\/)([0-9a-f:.]+):(\d+)$/.exec(server);
  return ipv6 && isIP(ipv6[2]) === 6 ? `${ipv6[1]}[${ipv6[2]}]:${ipv6[3]}` : server;
}
