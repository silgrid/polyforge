// machineface.ts — the Cell's cross-machine face state. Go:
// internal/polyforge/daemon/machineface.go. The heartbeat negotiates the role; the first heartbeat carrying
// machine_face_version starts the inbox long-poll (inboxLoop, started by E6 through CellPorts.startQueries).
// Not ported: requestDesiredRole/writeChosenRole (their one caller, POST /machine/role, is cut-list D3): a persisted
// chosen role is still read at start.

import type { api } from '../../../contract/index.ts';
import type { HubCore } from './core.ts';

/** Go api.MachineRoleInteractive / MachineRoleRunner. */
export const MachineRoleInteractive = 'interactive';
export const MachineRoleRunner = 'runner';
/** The launcher kinds a heartbeat reports. */
export const LauncherClaude = 'claude';
export const LauncherPiWeb = 'pi-web';

/** Go machineFaceState (the fields the ported half reads and writes). */
export interface MachineFaceState {
  available: boolean;
  /** The machine_face_version of the last heartbeat answer, 0 when it named none; null before the first one. */
  version: number | null;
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
    version: null,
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
export const MachineFaceVersion = 3;
/** The first machine_face_version whose AIHub keeps the agent directory and carries agents' letters. */
export const AgentMailVersion = 2;
/** The first machine_face_version whose AIHub takes images in a chat message; an older one refuses the send. */
export const MessageImagesVersion = 3;

/**
 * The capability card the heartbeat carries: the machine-face methods this station answers (Go api.FullCapability).
 * AIHub checks progress.query and artifact.read before it relays a query (internal/aihub/server/progress.go) and stores the
 * card otherwise unread.
 */
export function fullCapability(): api.CapabilityCard {
  return { methods: ['progress.query', 'artifact.read'], version: MachineFaceVersion };
}

/** Go faceHeartbeat: the role, capability and one-shot force the heartbeat carries. */
export function faceHeartbeat(core: HubCore): { role: string; capability: api.CapabilityCard; force: boolean } {
  const role = core.face.desiredRole === '' ? MachineRoleRunner : core.face.desiredRole;
  const force = core.face.forceNext;
  core.face.forceNext = false;
  return { role, capability: fullCapability(), force };
}

/** Go applyHeartbeat: consumes the hub's coordination answer; starts the query face the first time it is available. */
export function applyHeartbeat(core: HubCore, res: api.MachineHeartbeatResult | null): void {
  if (res === null) return;
  const face = core.face;
  const v = Number(res.machine_face_version ?? 0);
  face.version = v;
  if (v === 0) {
    face.available = false;
    if (!face.unavailableLog) {
      face.unavailableLog = true;
      core.ports.log('daemon: cross-machine face unavailable (the aihub heartbeat carries no machine_face_version); local execution continues');
    }
    return;
  }
  face.available = true;
  if ((res.role ?? '') !== '') face.role = res.role!;
  const wasSuperseded = face.superseded;
  face.multiMachine = res.multi_machine ?? false;
  face.superseded = res.superseded ?? false;
  face.supersededBy = res.superseded_by ?? '';
  face.refused = res.interactive_refused ?? '';
  if (face.superseded && face.role !== MachineRoleRunner) face.role = MachineRoleRunner;
  if (face.superseded && !wasSuperseded) {
    core.ports.log(`daemon: interactive role superseded by machine ${face.supersededBy}; queries, agents' letters and local execution continue`);
  }
  if (!face.queryStarted) {
    face.queryStarted = true;
    core.ports.startQueries();
  }
}

/** Go faceStatus: GET /status's machine_face block (a Go map: gojson writes its keys sorted). */
export function faceStatus(core: HubCore): Record<string, unknown> {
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

