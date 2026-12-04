// registry.ts — the Host's Cell registry (polyforge#286 dev.29 E5): E0's CellResolver. Go: cells.go — the cell entry,
// route/routeTo, sortedCells, machineIDs, cellPath, cellDataDir, mappingConflict, profileRow — and the lifecycle
// serializer Host.lifeMu. The Host's assembly, Run, start and shutdown are E6's: it fills the registry (install) and
// hands in CellLifecycle for the runtime add/repair the lifecycle routes do.

import type { CellConfig, Plan } from '@polyforge/pf-core/config';
import type { cli } from '@polyforge/pf-core/contract';
import type { Cell, CellResolver } from '../routes/index.ts';
import type { CellCore } from './core.ts';
import { AsyncLock } from './lock.ts';

/** Go cell: one registry entry. */
export interface CellEntry {
  readonly profile: string;
  /** the Cell's file */
  file: string;
  /** the serving Cell (null while invalid or removed) */
  cell: Cell | null;
  /** why the Cell has no runtime ("" = it has one) */
  invalid: string;
  /** removed at runtime (its state dir is kept) */
  removed: boolean;
}

/** The runtime half of a Cell's add or repair (E6: Go h.assembleNamed's New, h.startCell, d.Shutdown). */
export interface CellLifecycle {
  /** Go h.build + New for a named Cell valid on its own: rejects with the load failure (its message is the reason) */
  assemble(c: CellConfig): Promise<Cell>;
  /** Go h.startCell: runs the Cell and waits for its serving point; rejects when it ended first or exceeded its bound */
  start(cell: Cell): Promise<void>;
  /** Go d.Shutdown(cause) and the wait for its Run to return */
  stop(cell: Cell, cause: string): Promise<void>;
}

/** The registry's construction. */
export interface CellRegistryOptions {
  /** Go h.cfg.Set.HostPath: the Host file (cli.toml) */
  hostPath: string;
  /** Go h.cfg.Set.Dir: the configuration directory */
  configDir: string;
  /** Go h.cfg.DataDir: the Host data-dir root (cells live under cells/<profile>) */
  dataDir: string;
  /** a serving Cell's face state (E6 maps the Cell objects it assembled to their CellCore) */
  coreOf(cell: Cell): CellCore;
  lifecycle: CellLifecycle;
}

/** The Host's Cell registry (see the file header). */
export class CellRegistry implements CellResolver {
  readonly hostPath: string;
  readonly configDir: string;
  readonly dataDir: string;
  readonly coreOf: (cell: Cell) => CellCore;
  readonly lifecycle: CellLifecycle;
  /** Go Host.lifeMu: serializes the lifecycle operations (no reader takes it) */
  readonly lifeLock = new AsyncLock();

  constructor(opts: CellRegistryOptions) {
    void opts;
    throw new Error('unimplemented: CellRegistry');
  }

  /** E0 CellResolver = Go routeTo: the serving Cell, else PfError DAEMON-404 (unknown profile / no live runtime). */
  resolve(profile: string): Cell {
    void profile;
    throw new Error('unimplemented: CellRegistry.resolve');
  }

  /** Sets (adds or replaces) a profile's entry (E6 at assembly; the lifecycle at add/repair). */
  install(entry: CellEntry): void {
    void entry;
    throw new Error('unimplemented: CellRegistry.install');
  }

  /** Go h.cell(profile) (undefined = no entry). */
  entry(profile: string): CellEntry | undefined {
    void profile;
    throw new Error('unimplemented: CellRegistry.entry');
  }

  /** Go sortedCells: default first, then by profile. */
  sorted(): CellEntry[] {
    throw new Error('unimplemented: CellRegistry.sorted');
  }

  /** Go servingDaemons: the serving Cells in profile order. */
  serving(): Cell[] {
    throw new Error('unimplemented: CellRegistry.serving');
  }

  /** Go machineIDs: every serving Cell's machine id. */
  machineIDs(): string[] {
    throw new Error('unimplemented: CellRegistry.machineIDs');
  }

  /** Go cellPath: the file a profile's keys live in. */
  cellPath(profile: string): string {
    void profile;
    throw new Error('unimplemented: CellRegistry.cellPath');
  }

  /** Go cellDataDir: a Cell's state directory. */
  cellDataDir(profile: string): string {
    void profile;
    throw new Error('unimplemented: CellRegistry.cellDataDir');
  }

  /** Go mappingConflict: why profile's proposed mapping conflicts with another serving Cell's live one ("" = none). */
  mappingConflict(profile: string, proposed: Plan): string {
    void profile, proposed;
    throw new Error('unimplemented: CellRegistry.mappingConflict');
  }

  /** Go profileRow: one entry's GET /profiles row (GET /status's cells block too). */
  profileRow(e: CellEntry): cli.ProfileInfo {
    void e;
    throw new Error('unimplemented: CellRegistry.profileRow');
  }
}
