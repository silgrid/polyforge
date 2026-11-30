type Profile = 'workspace' | 'read-only';
type WorkspaceRequest = { operation: 'read'; path: string } | { operation: 'write'; path: string; text: string };

export const workspaceServer: 'pf_workspace';
export function workspaceToolNames(profile: Profile): string[];
export function workspaceRequest(profile: Profile, name: string, input: unknown): WorkspaceRequest | undefined;
