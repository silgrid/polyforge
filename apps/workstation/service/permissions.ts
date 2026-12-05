export type PermissionProfile = 'confirm' | 'workspace' | 'read-only';

export function isPermissionProfile(value: unknown): value is PermissionProfile {
  return value === 'confirm' || value === 'workspace' || value === 'read-only';
}

/** Whether a profile is verified against the installed Harness at launch: every Pi profile, Claude's other than confirm. */
export function needsAttestation(harness: 'pi' | 'claude', profile: PermissionProfile | undefined): boolean {
  return profile !== undefined && (harness === 'pi' || profile !== 'confirm');
}

/**
 * Why updating `harness` in place is refused, if it is. Pi's restricted profiles take any 1.x from 1.4.0 on and an update
 * stays within 1.x; Claude's need their one verified version, so the saved new-session default or an open session that
 * would resume with such a profile holds the update back. An archived one does not: restored after an update, its start
 * refuses that profile and says how to go on (claude-restricted.ts prepareRestrictedClaude).
 */
export function harnessUpdateBlock(harness: 'pi' | 'claude', defaultProfile: PermissionProfile | undefined,
  sessions: Iterable<{ harness: 'pi' | 'claude'; permissionProfile?: PermissionProfile; archived?: boolean }>): string | undefined {
  if (harness === 'pi') return;
  if (needsAttestation(harness, defaultProfile)) return 'Harness update would make the saved default permission profile unavailable.';
  for (const session of sessions) {
    if (session.harness === harness && !session.archived && needsAttestation(harness, session.permissionProfile)) {
      return 'Harness update would make an existing session’s saved permission profile unavailable for resume.';
    }
  }
}
