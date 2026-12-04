// machineface.ts — the Cell's cross-machine face state (polyforge#286 dev.29 E5). Go:
// internal/polyforge/daemon/machineface.go. The heartbeat negotiates the role; the first heartbeat carrying
// machine_face_version starts the query long-poll (E3 queryLoop, started by E6 through CellPorts.startQueries).
// Not ported: requestDesiredRole/writeChosenRole (their one caller, POST /machine/role, is cut-list D3) and the message
// long-poll (messaging.go, not ported): a persisted chosen role is still read at start.

import type { api } from '@polyforge/pf-core/contract';
import type { CellCore } from './core.ts';

/** Go api.MachineRoleInteractive / MachineRoleRunner. */
export const MachineRoleInteractive = 'interactive';
export const MachineRoleRunner = 'runner';
/** Go api.LauncherClaude / LauncherPiWeb. */
export const LauncherClaude = 'claude';
export const LauncherPiWeb = 'pi-web';

/** Go machineFaceState (the fields the ported half reads and writes). */
export interface MachineFaceState {
  available: boolean;
  version: number;
  role: string;
  desiredRole: string;
  roleChosen: boolean;
  forceNext: boolean;
  multiMachine: boolean;
  superseded: boolean;
  supersededBy: string;
  refused: string;
  unavailableLog: boolean;
  queryStarted: boolean;
}

/** Go roleFromLauncher. */
export function roleFromLauncher(launcher: string): string {
  void launcher;
  throw new Error('unimplemented: roleFromLauncher');
}

/** Go initialFace: the persisted explicit choice (readChosenRole's answer), else the launcher's default. */
export function initialFace(chosenRole: string, launcher: string): MachineFaceState {
  void chosenRole, launcher;
  throw new Error('unimplemented: initialFace');
}

/** Go api.FullCapability(). */
export function fullCapability(): api.CapabilityCard {
  throw new Error('unimplemented: fullCapability');
}

/** Go faceHeartbeat: the role, capability and one-shot force the heartbeat carries. */
export function faceHeartbeat(core: CellCore): { role: string; capability: api.CapabilityCard; force: boolean } {
  void core;
  throw new Error('unimplemented: faceHeartbeat');
}

/** Go applyHeartbeat: consumes the hub's coordination answer; starts the query face the first time it is available. */
export function applyHeartbeat(core: CellCore, res: api.MachineHeartbeatResult | null): void {
  void core, res;
  throw new Error('unimplemented: applyHeartbeat');
}

/** Go faceStatus: GET /status's machine_face block (keys in Go's map order: sorted). */
export function faceStatus(core: CellCore): Record<string, unknown> {
  void core;
  throw new Error('unimplemented: faceStatus');
}

/** Go faceAvailable (E3 WatchCell.faceAvailable). */
export function faceAvailable(core: CellCore): boolean {
  void core;
  throw new Error('unimplemented: faceAvailable');
}

/** Go faceRole. */
export function faceRole(core: CellCore): string {
  void core;
  throw new Error('unimplemented: faceRole');
}
