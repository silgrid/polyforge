// The host's built-in AIHub as GET/POST /api/host/aihub answers (the host service's host-aihub.ts) and 设置 reads it
// (settings/aihub-client.ts).

export type AihubState = 'running' | 'starting' | 'stopped' | 'failed' | 'disabled';
export type DefaultCellIdentity = 'builtin' | 'placeholder' | 'foreign';
/** The built-in AIHub's administrator, as state.json and the supervisor record it (never its key). */
export type AihubAdmin = { userId: string; displayName: string; login?: string };
export type AihubSnapshot = { name: string; createdAt?: string; kind?: 'upgrade' | 'enable'; from?: string; to?: string };
export type AihubUsage = { dataBytes?: number; snapshotBytes?: number; measuredAt?: string };
/**
 * A store the supervisor moved aside, never deleted (<state>/aihub/quarantine/<name>): when a revert or a failed upgrade
 * restored a snapshot (launcher/hub.mjs listQuarantine). `createdAt` is the UTC time its name starts with.
 */
export type AihubQuarantine = { name: string; createdAt?: string };
export type AihubRefusal = { action: 'start' | 'stop'; code: string; running?: number; pending?: number };
/** GET /api/host/aihub. */
export type HostAihub = {
  /** Whether the station runs under the Bundle bootstrap: without it there is no built-in AIHub to start. */
  supported: boolean;
  /** The default Cell's identity; absent when pf's view of it could not be read. */
  identity?: DefaultCellIdentity;
  /** Where a `foreign` default Cell points. */
  defaultServer?: string;
  enabled: boolean;
  /** `unknown`: the supervisor did not answer (`reason` says why). */
  state: AihubState | 'unknown';
  reason?: string;
  admin?: AihubAdmin;
  address?: string;
  /** Where the hub's data lives on the machine that runs the container (PF_STATION_STATE_HOST/aihub/data); null unknown. */
  dataPath: string | null;
  usage?: AihubUsage;
  snapshots: AihubSnapshot[];
  /** The stores moved aside (oldest first, the newest 20), only when there is at least one: 设置 → AIHub says where they went. */
  quarantine?: AihubQuarantine[];
  log?: string[];
  /** A start or stop the station still waits on (it answered 202). */
  pending?: 'start' | 'stop';
  /** How the last start or stop that outlived its request ended, when the supervisor refused it. */
  refused?: AihubRefusal;
};
