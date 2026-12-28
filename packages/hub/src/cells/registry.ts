import { join } from 'node:path';
import { DefaultProfile, conflicts, unknownProfileDetail, mappedWorkspaces, type RuntimeConfig, type Plan } from '@polyforge/settings';
import { diagnosticString } from '@polyforge/kernel';

export const compareNames = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
import { ERROR_CODES, type cli } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import type { Hub, HubResolver } from '@polyforge/contract/host';
import type { HubCore } from './core.ts';
import { AsyncLock } from './lock.ts';
import { profileInfo } from './profiles.ts';
import { hubPlan } from './reload.ts';

export interface HubEntry {
  readonly profile: string;
  file: string;
  hub: Hub | null;
  invalid: string;
  removed: boolean;
}

export interface HubLifecycle {
  assemble(c: { profile: string; file: RuntimeConfig }): Promise<Hub>;
  start(hub: Hub): Promise<void>;
  stop(hub: Hub, cause: string): Promise<void>;
}

export interface HubRegistryOptions {
  hostPath: string;
  configDir: string;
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
  readonly lifeLock = new AsyncLock();

  readonly #hubs = new Map<string, HubEntry>();

  constructor(opts: HubRegistryOptions) {
    this.hostPath = opts.hostPath;
    this.configDir = opts.configDir;
    this.dataDir = opts.dataDir;
    this.coreOf = opts.coreOf;
    this.lifecycle = opts.lifecycle;
  }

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

  install(entry: HubEntry): void {
    this.#hubs.set(entry.profile, entry);
  }

  entry(profile: string): HubEntry | undefined {
    return this.#hubs.get(profile);
  }

  sorted(): HubEntry[] {
    return [...this.#hubs.values()].sort((a, b) => {
      const da = a.profile === DefaultProfile;
      const db = b.profile === DefaultProfile;
      if (da !== db) return da ? -1 : 1;
      return compareNames(a.profile, b.profile);
    });
  }

  serving(): Hub[] {
    const out: Hub[] = [];
    for (const e of this.sorted()) if (e.hub !== null) out.push(e.hub);
    return out;
  }

  hubDataDir(profile: string): string {
    return join(this.dataDir, 'cells', profile);
  }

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
