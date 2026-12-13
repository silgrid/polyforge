import { isIP } from 'node:net';
import { hubNamePattern as profileName, type HubState } from '@polyforge/contract';
import { jsonOf, type CallContexts, type Pf } from '@polyforge/contract/host';
import { record, type Data } from './service/accounts.ts';

export { projectsGet, projectsList } from './verbs/admin/ops.ts';

const hubStates: ReadonlySet<string> = new Set<HubState>(['serving', 'degraded', 'invalid', 'removed', 'pending']);
export const registryTimeoutMs = 10_000;

declare module '@polyforge/contract/host' {
  interface Pf { registry?: (cwd: string, fresh: boolean) => Promise<Data> }
}

export function bindRegistry(pf: Pf, ops: {
  hubList(ctx: CallContexts['hub'], input: Record<string, never>): Promise<Uint8Array | null>;
  localRegistry(reason: string): string;
}): Pf {
  const reads = new Map<string, Promise<Data>>();
  pf.registry = (cwd, fresh) => {
    // Concurrent page reads can share a snapshot; a pre-write check must always start a new one.
    const running = reads.get(cwd);
    if (running && !fresh) return running;
    const started = pf.local('profiles', { cwd }, async cli => {
      const down = pf.engineDown();
      if (down !== undefined) return JSON.parse(ops.localRegistry(down));
      const local = cli as { hostContext(): CallContexts['hub'] };
      return jsonOf(await ops.hubList(local.hostContext(), {}));
    }, { timeoutMs: registryTimeoutMs }).then(value => record(value) ?? {});
    reads.set(cwd, started);
    const release = () => { if (reads.get(cwd) === started) reads.delete(cwd); };
    void started.then(release, release);
    return started;
  };
  return pf;
}

export function readRegistry(pf: Pf, cwd: string, fresh = false): Promise<Data> {
  if (!pf.registry) throw new Error('hub registry is not assembled');
  return pf.registry(cwd, fresh);
}

export function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** A writer comparing counts must be able to distinguish missing rows from an empty registry. */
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

/** Registry IPv6 hosts have a port but no brackets. */
export function serverUrl(server: string): string {
  const ipv6 = /^(https?:\/\/)([0-9a-f:.]+):(\d+)$/.exec(server);
  return ipv6 && isIP(ipv6[2]) === 6 ? `${ipv6[1]}[${ipv6[2]}]:${ipv6[3]}` : server;
}
