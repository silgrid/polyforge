// The host's built-in AIHub as GET/POST /api/host/aihub answers (the host service's host-aihub.ts) and 设置 reads it
// (settings/aihub-client.ts).

export type AihubState = 'running' | 'starting' | 'stopped' | 'failed' | 'disabled';
export type DefaultCellIdentity = 'builtin' | 'placeholder' | 'foreign';
/** The built-in AIHub's administrator, as state.json and the supervisor record it (never its key). */
export type AihubAdmin = { userId: string; displayName: string; login?: string };
export type AihubSnapshot = { name: string; createdAt?: string; kind?: 'upgrade' | 'enable'; from?: string; to?: string };
/** `quarantineBytes`: what purging every quarantine entry frees (a file linked from data or a snapshot counts there). */
export type AihubUsage = { dataBytes?: number; snapshotBytes?: number; quarantineBytes?: number; measuredAt?: string };
/**
 * A store the supervisor moved aside, never deleted but by a purge (<state>/aihub/quarantine/<name>): when a revert or
 * a failed upgrade restored a snapshot, a restore from 设置, or a delete (launcher/hub.mjs listQuarantine). `createdAt` is
 * the UTC time its name starts with.
 */
export type AihubQuarantine = { name: string; createdAt?: string };
/** What POST /api/host/aihub asks the supervisor to do. */
export type AihubAction = 'start' | 'stop' | 'restore' | 'delete' | 'purge';
export type AihubRefusal = { action: AihubAction; code: string; running?: number; pending?: number };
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
  /** While starting: the store's check after a hub that did not stop cleanly (`pf aihub check`) is under way. */
  checking?: true;
  /** A remark on the last start that is no failure: `aihub-check-timeout` (the check outran 10 minutes; it started anyway). */
  notice?: string;
  /** An action the station still waits on (it answered 202). */
  pending?: AihubAction;
  /** How the last action that outlived its request ended, when the supervisor refused it. */
  refused?: AihubRefusal;
  /**
   * The quarantine entry the replaced store went to: in a restore's or delete's POST answer, and in the reads after one
   * that outlived its request (202), until the next action starts.
   */
  aside?: string;
};
