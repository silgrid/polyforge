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
  return launcher === LauncherClaude || launcher === LauncherPiWeb ? MachineRoleInteractive : MachineRoleRunner;
}

/** Go initialFace: the persisted explicit choice (readChosenRole's answer), else the launcher's default. */
export function initialFace(chosenRole: string, launcher: string): MachineFaceState {
  const zero: MachineFaceState = {
    available: false,
    version: 0,
    role: '',
    desiredRole: '',
    roleChosen: false,
    forceNext: false,
    multiMachine: false,
    superseded: false,
    supersededBy: '',
    refused: '',
    unavailableLog: false,
    queryStarted: false,
  };
  if (chosenRole !== '') return { ...zero, desiredRole: chosenRole, roleChosen: true };
  return { ...zero, desiredRole: roleFromLauncher(launcher) };
}

/** Go api.MachineFaceVersion. */
export const MachineFaceVersion = 1;

/**
 * The capability card the heartbeat carries: the machine-face methods this station answers (Go api.FullCapability
 * less message.deliver — the message face is not ported, dev.30 D7). AIHub checks progress.query and artifact.read
 * before it relays a query (internal/aihub/server/progress.go) and stores the card otherwise unread.
 */
export function fullCapability(): api.CapabilityCard {
  return { methods: ['progress.query', 'artifact.read'], version: MachineFaceVersion };
}

/** Go faceHeartbeat: the role, capability and one-shot force the heartbeat carries. */
export function faceHeartbeat(core: CellCore): { role: string; capability: api.CapabilityCard; force: boolean } {
  const role = core.face.desiredRole === '' ? MachineRoleRunner : core.face.desiredRole;
  const force = core.face.forceNext;
  core.face.forceNext = false;
  return { role, capability: fullCapability(), force };
}

/** Go applyHeartbeat: consumes the hub's coordination answer; starts the query face the first time it is available. */
export function applyHeartbeat(core: CellCore, res: api.MachineHeartbeatResult | null): void {
  if (res === null) return;
  const face = core.face;
  const v = Number(res.machine_face_version ?? 0);
  if (v === 0) {
    face.available = false;
    if (!face.unavailableLog) {
      face.unavailableLog = true;
      core.ports.log('daemon: cross-machine face unavailable (the aihub heartbeat carries no machine_face_version); local execution continues');
    }
    return;
  }
  face.available = true;
  face.version = v;
  if ((res.role ?? '') !== '') face.role = res.role!;
  const wasSuperseded = face.superseded;
  face.multiMachine = res.multi_machine ?? false;
  face.superseded = res.superseded ?? false;
  face.supersededBy = res.superseded_by ?? '';
  face.refused = res.interactive_refused ?? '';
  if (face.superseded && face.role !== MachineRoleRunner) face.role = MachineRoleRunner;
  if (face.superseded && !wasSuperseded) {
    core.ports.log(`daemon: interactive role superseded by machine ${face.supersededBy}; query face and local execution continue, message face stops`);
  }
  if (!face.queryStarted) {
    face.queryStarted = true;
    core.ports.startQueries();
  }
}

/** Go faceStatus: GET /status's machine_face block (a Go map: gojson writes its keys sorted). */
export function faceStatus(core: CellCore): Record<string, unknown> {
  const f = core.face;
  return {
    available: f.available,
    role: f.role,
    multi_machine: f.multiMachine,
    superseded: f.superseded,
    superseded_by: f.supersededBy,
    interactive_refused: f.refused,
  };
}

/** Go faceAvailable (E3 WatchCell.faceAvailable). */
export function faceAvailable(core: CellCore): boolean {
  return core.face.available;
}

/** Go faceRole. */
export function faceRole(core: CellCore): string {
  return core.face.role;
}
