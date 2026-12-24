// The host's built-in AIHub as the station reads it (the host service's host-aihub.ts): its state and the default
// Cell's identity.

export type AihubState = 'running' | 'starting' | 'stopped' | 'failed' | 'disabled';
export type DefaultHubIdentity = 'builtin' | 'placeholder' | 'foreign';
