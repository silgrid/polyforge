export type PermissionProfile = 'confirm' | 'workspace' | 'read-only';

export function isPermissionProfile(value: unknown): value is PermissionProfile {
  return value === 'confirm' || value === 'workspace' || value === 'read-only';
}
