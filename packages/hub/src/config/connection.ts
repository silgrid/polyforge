import {
  conflicts, DefaultProfile, defaultServer, mappedWorkspaces, validateWorkspaceRoot, workspacePlan,
  type HubInput, type RuntimeConfig,
} from '@polyforge/settings';

/** An empty host still serves settings. Never let an absent named hub fall back to it. */
export function connection(file: RuntimeConfig, profile: string): HubInput {
  const hub = file.hub[profile];
  if (hub) return hub;
  if (profile === DefaultProfile) return { server: defaultServer };
  throw new Error(`missing [hub.${profile}] in config.toml`);
}

export function validateHub(file: RuntimeConfig, profile: string) {
  const hub = connection(file, profile);
  const mapping = workspacePlan(file, profile);
  for (const root of mapping.workspaces()) validateWorkspaceRoot(root);
  if (profile !== DefaultProfile) {
    if (!hub.api_key?.trim()) throw new Error(`[hub.${profile}]: api_key is not set`);
    const party = (name: string) => ({
      profile: name, server: connection(file, name).server, workspaces: mappedWorkspaces(workspacePlan(file, name)),
    });
    const others = Object.keys(file.hub).filter(name => name !== DefaultProfile).map(party);
    const reason = conflicts(party(DefaultProfile), others).get(profile);
    if (reason) throw new Error(reason);
  }
  return { hub, mapping };
}
