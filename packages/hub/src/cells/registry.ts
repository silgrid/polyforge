// registry.ts — the Host's Cell registry (polyforge#286 dev.29 E5): E0's CellResolver. Go: cells.go — the cell entry,
// route/routeTo, sortedCells, machineIDs, cellPath, cellDataDir, mappingConflict, profileRow — and the lifecycle
// serializer Host.lifeMu. The Host's assembly, Run, start and shutdown are E6's: it fills the registry (install) and
// hands in CellLifecycle for the runtime add/repair the lifecycle routes do.

import { join } from 'node:path';
import { DefaultProfile, hubFileName, conflicts, unknownProfileDetail } from '../config/cellcfg.ts';
import { mappedWorkspaces, type HubConfig, type Plan } from '../../../settings/src/index.ts';
import { diagnosticString } from '@polyforge/kernel';

export const compareNames = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
import { ERROR_CODES, type cli } from '../../../contract/index.ts';
import { PfError } from '@polyforge/kernel';
import type { Hub, HubResolver } from '@polyforge/contract/host';
import type { HubCore } from './core.ts';
import { AsyncLock } from './lock.ts';
import { profileInfo } from './profiles.ts';
import { hubPlan } from './reload.ts';

/** Go cell: one registry entry. */
export interface HubEntry {
  readonly profile: string;
  /** the Cell's file */
  file: string;
  /** the serving Cell (null while invalid or removed) */
  hub: Hub | null;
  /** why the Cell has no runtime ("" = it has one) */
  invalid: string;
  /** removed at runtime (its state dir is kept) */
  removed: boolean;
}

/** The runtime half of a Cell's add or repair (E6: Go h.assembleNamed's New, h.startCell, d.Shutdown). */
export interface HubLifecycle {
  /** Go h.build + New for a named Cell valid on its own: rejects with the load failure (its message is the reason) */
  assemble(c: HubConfig): Promise<Hub>;
  /** Go h.startCell: runs the Cell and waits for its serving point; rejects when it ended first or exceeded its bound */
  start(hub: Hub): Promise<void>;
  /** Go d.Shutdown(cause) and the wait for its Run to return */
  stop(hub: Hub, cause: string): Promise<void>;
}

/** The registry's construction. */
export interface HubRegistryOptions {
  /** Go h.cfg.Set.HostPath: the Host file (cli.toml) */
  hostPath: string;
  /** Go h.cfg.Set.Dir: the configuration directory */
  configDir: string;
  /** Go h.cfg.DataDir: the Host data-dir root (cells live under cells/<profile>) */
  dataDir: string;
  /** a serving Cell's face state (E6 maps the Cell objects it assembled to their CellCore) */
  coreOf(hub: Hub): HubCore;
  lifecycle: HubLifecycle;
}

/** The Host's Cell registry (see the file header). */
export class HubRegistry implements HubResolver {
  readonly hostPath: string;
  readonly configDir: string;
  readonly dataDir: string;
  readonly coreOf: (hub: Hub) => HubCore;
  readonly lifecycle: HubLifecycle;
  /** Go Host.lifeMu: serializes the lifecycle operations (no reader takes it) */
  readonly lifeLock = new AsyncLock();

  readonly #hubs = new Map<string, HubEntry>();

  constructor(opts: HubRegistryOptions) {
    this.hostPath = opts.hostPath;
    this.configDir = opts.configDir;
    this.dataDir = opts.dataDir;
    this.coreOf = opts.coreOf;
    this.lifecycle = opts.lifecycle;
  }

  /** E0 CellResolver = Go routeTo: the serving Cell, else PfError DAEMON-404 (unknown profile / no live runtime). */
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

  /** Sets (adds or replaces) a profile's entry (E6 at assembly; the lifecycle at add/repair). */
  install(entry: HubEntry): void {
    this.#hubs.set(entry.profile, entry);
  }

  /** Go h.cell(profile) (undefined = no entry). */
  entry(profile: string): HubEntry | undefined {
    return this.#hubs.get(profile);
  }

  /** Go sortedCells: default first, then by profile. */
  sorted(): HubEntry[] {
    return [...this.#hubs.values()].sort((a, b) => {
      const da = a.profile === DefaultProfile;
      const db = b.profile === DefaultProfile;
      if (da !== db) return da ? -1 : 1;
      return compareNames(a.profile, b.profile);
    });
  }

  /** Go servingDaemons: the serving Cells in profile order. */
  serving(): Hub[] {
    const out: Hub[] = [];
    for (const e of this.sorted()) if (e.hub !== null) out.push(e.hub);
    return out;
  }

  /** Go machineIDs: every serving Cell's machine id. */
  machineIDs(): string[] {
    return this.serving().map((c) => this.coreOf(c).machineID);
  }

  /** Go cellPath: the file a profile's keys live in. */
  hubPath(profile: string): string {
    return join(this.configDir, hubFileName(profile));
  }

  /** Go cellDataDir: a Cell's state directory. */
  hubDataDir(profile: string): string {
    return join(this.dataDir, 'cells', profile);
  }

  /**
   * Go mappingConflict: why profile's proposed mapping conflicts with another serving Cell's live one ("" = none) —
   * judged against what the other Cells run, not their files.
   */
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

  /** Go profileRow: one entry's GET /profiles row (GET /status's cells block too). */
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
