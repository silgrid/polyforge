// The host's built-in AIHub as the station reads it (the host service's host-aihub.ts): its state and the default
// Cell's identity.

export type AihubState = 'running' | 'starting' | 'stopped' | 'failed' | 'disabled';
export type DefaultCellIdentity = 'builtin' | 'placeholder' | 'foreign';
/** The built-in AIHub's administrator, as state.json records it (never its key). */
export type AihubAdmin = { userId: string; displayName: string; login?: string };
