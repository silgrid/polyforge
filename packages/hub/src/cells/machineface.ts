import type { api } from '../../../contract/index.ts';
import type { HubCore } from './core.ts';

export const MachineRoleInteractive = 'interactive';
export const MachineRoleRunner = 'runner';
export const LauncherClaude = 'claude';
export const LauncherPiWeb = 'pi-web';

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

export function roleFromLauncher(launcher: string): string {
  return launcher === LauncherClaude || launcher === LauncherPiWeb ? MachineRoleInteractive : MachineRoleRunner;
}

/** The persisted explicit choice, else the launcher's default. */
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

export const MachineFaceVersion = 3;
/** The first machine_face_version whose AIHub keeps the agent directory and carries agents' letters. */
export const AgentMailVersion = 2;
/** The first machine_face_version whose AIHub takes images in a chat message; an older one refuses the send. */
export const MessageImagesVersion = 3;

/**
 * The machine-face methods this station answers. AIHub checks progress.query and artifact.read before it relays a query
 * (internal/aihub/server/progress.go) and stores the card otherwise unread.
 */
export function fullCapability(): api.CapabilityCard {
  return { methods: ['progress.query', 'artifact.read'], version: MachineFaceVersion };
}

/** Consumes the one-shot force. */
export function faceHeartbeat(core: HubCore): { role: string; capability: api.CapabilityCard; force: boolean } {
  const role = core.face.desiredRole === '' ? MachineRoleRunner : core.face.desiredRole;
  const force = core.face.forceNext;
  core.face.forceNext = false;
  return { role, capability: fullCapability(), force };
}

/** Starts the query face the first time AIHub answers that it is available. */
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

/** GET /status's machine_face block; keys are written sorted. */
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

