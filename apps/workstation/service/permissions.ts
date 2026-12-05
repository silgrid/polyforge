import { allowAll, presets, sameAccess } from '@polyforge/harness/access';
import type { Access } from '@polyforge/harness/access';
import type { AccessCapability } from './adapters/types.ts';

export type PermissionProfile = 'confirm' | 'workspace' | 'read-only';
const profiles: readonly PermissionProfile[] = ['confirm', 'workspace', 'read-only'];

export function isPermissionProfile(value: unknown): value is PermissionProfile {
  return value === 'confirm' || value === 'workspace' || value === 'read-only';
}

// ---------------------------------------------------------------------------------------------------------------------
// The rollback bridge to dev.30 (auth-model §3.2, OD-AM10). dev.30 keeps a session's permission and a harness's
// new-session default as `permissionProfile`; dev.31 keeps the point itself (`access`) and writes beside it a profile
// dev.30 reads, the same or stricter there. Transitional, for the rollback to dev.30 only: delete these functions — and
// the `permissionProfile` key with them — when v0.3.0 (the release) ships; the old key is then an unknown key nobody reads.

// dev.30's Pi 按需确认: the isolated workspace file tools, each write asked first (OD-AM4 keeps the old sessions on it).
const piConfirm: Access = Object.freeze({ ...presets.workspace, autonomy: 'ask' });

/** T1: the point a dev.30 profile ran, exactly; undefined (no profile) is 全部放行. */
export function accessFromProfile(harness: 'pi' | 'claude', profile: PermissionProfile | undefined): Access | undefined {
  if (profile === undefined) return undefined;
  if (profile === 'confirm') return harness === 'pi' ? piConfirm : presets.ask;
  return presets[profile];
}

/**
 * T2: the dev.30 profile written beside `access`, the same or stricter there. Any soft point but 全部放行 → 按需确认
 * (dev.30 asks before every change; on Pi that is the isolated profile, which refuses to start on a model it does not
 * support — failing closed); a hard point → its isolated profile, Pi's asking one when the point asks.
 */
export function rollbackProfile(harness: 'pi' | 'claude', access: Access | undefined): PermissionProfile | undefined {
  if (access === undefined || sameAccess(access, allowAll)) return undefined;
  if (access.enforce === 'soft') return 'confirm';
  if (access.files !== 'workspace') return 'read-only';
  return harness === 'pi' && access.autonomy === 'ask' ? 'confirm' : 'workspace';
}

/**
 * T3: the point a stored record holds — its `access` while the profile beside it is still that point's projection;
 * otherwise dev.30 wrote the profile during a rollback (changed, cleared, or set where no point was), and the owner's
 * last choice is that profile, which T1 maps.
 */
export function storedAccess(harness: 'pi' | 'claude', access: Access | undefined, profile: PermissionProfile | undefined): Access | undefined {
  if (access !== undefined && rollbackProfile(harness, access) === profile) return access;
  return accessFromProfile(harness, profile);
}

/**
 * The dev.30 profiles `capability` lets start, with the reason the first one it refuses gives (the permission routes'
 * dev.30 shape until they carry points).
 */
export function profileCapability(harness: 'pi' | 'claude', capability: AccessCapability): { profiles: PermissionProfile[]; reason?: string } {
  const refusals = profiles.map(profile => [profile, capability.refusal(accessFromProfile(harness, profile)!)] as const);
  const reason = refusals.find(([, refusal]) => refusal !== undefined)?.[1];
  return { profiles: refusals.filter(([, refusal]) => refusal === undefined).map(([profile]) => profile), ...(reason ? { reason } : {}) };
}

/**
 * Whether a point is verified against the installed Harness at launch: a hard one, which runs the restricted profile
 * (adapters/claude-restricted.ts, pi-restricted.ts).
 */
export function needsAttestation(access: Access | undefined): boolean {
  return access?.enforce === 'hard';
}

/**
 * Why updating `harness` in place is refused, if it is. Pi's restricted profiles take any 1.x from 1.4.0 on and an update
 * stays within 1.x; Claude's need their one verified version, so the saved new-session default or an open session that
 * would resume with a hard point holds the update back. An archived one does not: restored after an update, its start
 * refuses that profile and says how to go on (claude-restricted.ts prepareRestrictedClaude).
 */
export function harnessUpdateBlock(harness: 'pi' | 'claude', defaultAccess: Access | undefined,
  sessions: Iterable<{ harness: 'pi' | 'claude'; access?: Access; archived?: boolean }>): string | undefined {
  if (harness === 'pi') return;
  if (needsAttestation(defaultAccess)) return 'Harness update would make the saved default permission profile unavailable.';
  for (const session of sessions) {
    if (session.harness === harness && !session.archived && needsAttestation(session.access)) {
      return 'Harness update would make an existing session’s saved permission profile unavailable for resume.';
    }
  }
}
