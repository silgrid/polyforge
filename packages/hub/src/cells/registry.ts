import { join } from 'node:path';
import { DefaultProfile, conflicts, unknownProfileDetail, mappedWorkspaces, type RuntimeConfig, type Plan } from '@polyforge/settings';
import { diagnosticString } from '@polyforge/kernel';

export const compareNames = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
import { ERROR_CODES, type cli } from '../../../contract/index.ts';
import { PfError } from '@polyforge/kernel';
import type { Hub, HubResolver } from '@polyforge/contract/host';
import type { HubCore } from './core.ts';
import { AsyncLock } from './lock.ts';
import { profileInfo } from './profiles.ts';
import { hubPlan } from './reload.ts';

export interface HubEntry {
  readonly profile: string;
  file: string;
  /** null while invalid or removed */
  hub: Hub | null;
  /** "" = it has one */
  invalid: string;
  /** its state dir is kept */
  removed: boolean;
}

/** The runtime half of a Cell's add or repair. */
export interface HubLifecycle {
  /** rejects with the load failure; its message is the reason */
  assemble(c: { profile: string; file: RuntimeConfig }): Promise<Hub>;
  /** resolves at the Cell's serving point; rejects when it ended first or exceeded its bound */
  start(hub: Hub): Promise<void>;
  /** resolves once its run returned */
  stop(hub: Hub, cause: string): Promise<void>;
}

export interface HubRegistryOptions {
  /** All profiles share the host's config.toml. */
  hostPath: string;
  configDir: string;
  /** Cells live under cells/<profile>. */
  dataDir: string;
  coreOf(hub: Hub): HubCore;
  lifecycle: HubLifecycle;
}

export class HubRegistry implements HubResolver {
  readonly hostPath: string;
  readonly configDir: string;
  readonly dataDir: string;
  readonly coreOf: (hub: Hub) => HubCore;
  readonly lifecycle: HubLifecycle;
  /** serializes the lifecycle operations; no reader takes it */
  readonly lifeLock = new AsyncLock();

  readonly #hubs = new Map<string, HubEntry>();

  constructor(opts: HubRegistryOptions) {
    this.hostPath = opts.hostPath;
    this.configDir = opts.configDir;
    this.dataDir = opts.dataDir;
    this.coreOf = opts.coreOf;
    this.lifecycle = opts.lifecycle;
  }

  /** Refuses DAEMON-404 for an unknown profile or a Cell with no live runtime. */
  resolve(profile: string): Hub {
    const e = this.#hubs.get(profile);
    if (e === undefined) throw new PfError(ERROR_CODES.ErrDaemonNotFound, unknownProfileDetail(profile, this.configDir));
    if (e.hub === null) {
      throw new PfError(
        ERROR_CODES.ErrDaemonNotFound,
        `Cell ${diagnosticString(profile)} has no live runtime: ${e.invalid} — nothing was sent to any other Cell`,
      );
    }
    return e.hub;
  }

  /** Adds or replaces. */
  install(entry: HubEntry): void {
    this.#hubs.set(entry.profile, entry);
  }

  entry(profile: string): HubEntry | undefined {
    return this.#hubs.get(profile);
  }

  /** default first, then by profile */
  sorted(): HubEntry[] {
    return [...this.#hubs.values()].sort((a, b) => {
      const da = a.profile === DefaultProfile;
      const db = b.profile === DefaultProfile;
      if (da !== db) return da ? -1 : 1;
      return compareNames(a.profile, b.profile);
    });
  }

  /** In profile order. */
  serving(): Hub[] {
    const out: Hub[] = [];
    for (const e of this.sorted()) if (e.hub !== null) out.push(e.hub);
    return out;
  }

  hubDataDir(profile: string): string {
    return join(this.dataDir, 'cells', profile);
  }

  /** "" = no conflict. Judged against the mappings the other Cells run, not their files. */
  mappingConflict(profile: string, proposed: Plan): string {
    const others = this.sorted().filter((e) => e.profile !== profile && e.hub !== null);
    others.sort((a, b) => compareNames(a.profile, b.profile));
    const self = { profile, server: '', workspaces: mappedWorkspaces(proposed) };
    const why: string[] = [];
    for (const e of others) {
      const party = { profile: e.profile, server: '', workspaces: mappedWorkspaces(hubPlan(this.coreOf(e.hub!))) };
      const reason = conflicts(self, [party]).get(e.profile);
      if (reason !== undefined && reason !== '') {
        const prefix = 'conflicts with the default Cell: ';
        why.push(`Cell ${e.profile}: ${reason.startsWith(prefix) ? reason.slice(prefix.length) : reason}`);
      }
    }
    return why.join('; ');
  }

  profileRow(e: HubEntry): cli.ProfileInfo {
    if (e.hub === null) {
      return {
        profile: e.profile,
        file: e.file,
        state: e.removed ? 'removed' : 'invalid',
        valid: false,
        reason: e.invalid,
        workspaces: [],
        data_dir: this.hubDataDir(e.profile),
        running: 0,
        pending: 0,
        pending_change: '',
      };
    }
    return profileInfo(this.coreOf(e.hub), e.profile, e.file);
  }
}
